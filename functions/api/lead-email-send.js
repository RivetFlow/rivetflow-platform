
import { requireTenant } from "../_lib/tenant.js";

const RESEND_ENDPOINT = "https://api.resend.com/emails";
const SENDER_EMAIL = "notifications@rivetflowtechnologies.com";
const SENDER_NAME = "RivetFlow";

function jsonResponse(data, status = 200) {
  return Response.json(data, {
    status,
    headers: {
      "Cache-Control": "no-store",
    },
  });
}

async function hasPaidSubscriptionAccess(db, tenantId) {
  const subscription = await db.prepare(`
    SELECT status, current_period_end, grace_period_ends_at
    FROM tenant_subscriptions
    WHERE tenant_id = ?
    LIMIT 1
  `).bind(tenantId).first();

  if (!subscription) return false;

  const now = Date.now();

  if (subscription.status === "active") {
    const end = Date.parse(subscription.current_period_end || "");
    return Number.isFinite(end) && end > now;
  }

  if (subscription.status === "past_due") {
    const end = Date.parse(subscription.grace_period_ends_at || "");
    return Number.isFinite(end) && end > now;
  }

  return false;
}

export async function onRequestOptions() {
  return new Response(null, { status: 204 });
}

export async function onRequestPost({ request, env }) {
  try {
    if (!env.DB) {
      return jsonResponse({
        success: false,
        error: "Database unavailable.",
      }, 500);
    }

    if (!env.RESEND_API_KEY) {
      return jsonResponse({
        success: false,
        error: "Email sending is not configured.",
      }, 500);
    }

    const access = await requireTenant(request, env);

    if (!access || !access.ok) {
      return access?.response || jsonResponse({
        success: false,
        error: "Authentication required.",
      }, 401);
    }

    if (access.role !== "owner") {
      return jsonResponse({
        success: false,
        error: "Owner access required.",
      }, 403);
    }

    let body;

    try {
      body = await request.json();
    } catch {
      return jsonResponse({
        success: false,
        error: "Invalid JSON request.",
      }, 400);
    }

    const communicationId =
      typeof body?.communicationId === "string"
        ? body.communicationId.trim().slice(0, 128)
        : "";

    if (!communicationId) {
      return jsonResponse({
        success: false,
        error: "A saved email draft ID is required.",
      }, 400);
    }

    const hasAccess = await hasPaidSubscriptionAccess(
      env.DB,
      access.tenantId
    );

    if (!hasAccess) {
      return jsonResponse({
        success: false,
        code: "SUBSCRIPTION_REQUIRED",
        error: "An active paid subscription is required to send emails.",
      }, 403);
    }

    const draft = await env.DB.prepare(`
      SELECT
        id,
        lead_id,
        recipient_email,
        subject,
        body,
        status
      FROM lead_communications
      WHERE id = ?
        AND tenant_id = ?
        AND channel = 'email'
        AND direction = 'outbound'
      LIMIT 1
    `).bind(
      communicationId,
      access.tenantId
    ).first();

    if (!draft) {
      return jsonResponse({
        success: false,
        error: "Email draft not found.",
      }, 404);
    }

    if (draft.status !== "draft") {
      return jsonResponse({
        success: false,
        error: "This email is not an unsent draft. It cannot be sent again.",
      }, 409);
    }

    const lead = await env.DB.prepare(`
      SELECT id
      FROM leads
      WHERE id = ?
        AND tenant_id = ?
      LIMIT 1
    `).bind(
      draft.lead_id,
      access.tenantId
    ).first();

    if (!lead) {
      return jsonResponse({
        success: false,
        error: "The associated lead could not be found.",
      }, 404);
    }

    if (
      !draft.recipient_email ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(draft.recipient_email)
    ) {
      return jsonResponse({
        success: false,
        error: "The recipient email address is invalid.",
      }, 400);
    }

    if (!draft.subject?.trim() || !draft.body?.trim()) {
      return jsonResponse({
        success: false,
        error: "The email draft needs a subject and message.",
      }, 400);
    }

    // Claim the draft before contacting Resend.
    // This prevents two simultaneous requests from sending it twice.
    const claim = await env.DB.prepare(`
      UPDATE lead_communications
      SET
        status = 'sending',
        sender_email = ?,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
        AND tenant_id = ?
        AND status = 'draft'
    `).bind(
      SENDER_EMAIL,
      communicationId,
      access.tenantId
    ).run();

    if (claim.meta?.changes !== 1) {
      return jsonResponse({
        success: false,
        error: "This draft has already been claimed for sending. Refresh its history before trying again.",
      }, 409);
    }

    let resendResponse;

    try {
      resendResponse = await fetch(RESEND_ENDPOINT, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${env.RESEND_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: `${SENDER_NAME} <${SENDER_EMAIL}>`,
          to: [draft.recipient_email],
          subject: draft.subject,
          text: draft.body,
        }),
      });
    } catch (error) {
      console.error("Resend connection failed:", error);

      await env.DB.prepare(`
        UPDATE lead_communications
        SET
          status = 'failed',
          error_message = ?,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
          AND tenant_id = ?
          AND status = 'sending'
      `).bind(
        "Unable to connect to the email provider.",
        communicationId,
        access.tenantId
      ).run();

      return jsonResponse({
        success: false,
        error: "Unable to connect to the email provider. The draft was not confirmed as sent.",
      }, 502);
    }

    let resendData = {};

    try {
      resendData = await resendResponse.json();
    } catch {
      resendData = {};
    }

    if (!resendResponse.ok || !resendData.id) {
      const providerError =
        typeof resendData.message === "string"
          ? resendData.message.slice(0, 1000)
          : "The email provider rejected the request.";

      await env.DB.prepare(`
        UPDATE lead_communications
        SET
          status = 'failed',
          error_message = ?,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
          AND tenant_id = ?
          AND status = 'sending'
      `).bind(
        providerError,
        communicationId,
        access.tenantId
      ).run();

      console.error("Resend rejected email:", resendResponse.status, providerError);

      return jsonResponse({
        success: false,
        error: "The email provider could not send this message. Your draft has been retained.",
      }, 502);
    }

    await env.DB.prepare(`
      UPDATE lead_communications
      SET
        status = 'sent',
        provider = 'resend',
        provider_message_id = ?,
        sent_at = CURRENT_TIMESTAMP,
        error_message = NULL,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
        AND tenant_id = ?
        AND status = 'sending'
    `).bind(
      resendData.id,
      communicationId,
      access.tenantId
    ).run();

    return jsonResponse({
      success: true,
      message: "Email accepted by Resend successfully.",
      communication: {
        id: communicationId,
        leadId: draft.lead_id,
        recipientEmail: draft.recipient_email,
        senderEmail: SENDER_EMAIL,
        subject: draft.subject,
        status: "sent",
        provider: "resend",
        providerMessageId: resendData.id,
      },
    });

  } catch (error) {
    console.error("Lead email sending failed:", error);

    return jsonResponse({
      success: false,
      error: "Unable to send the email. Please check the communication history.",
    }, 500);
  }
}
