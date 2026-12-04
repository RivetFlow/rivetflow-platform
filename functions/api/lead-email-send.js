
import { requireTenant } from "../_lib/tenant.js";

import {
  hasPaidSubscriptionAccess
} from "../_lib/email-ai.js";

import {
  getVerifiedSender,
  getBusinessReplyAddress,
  sendEmailWithResend
} from "../_lib/email-delivery.js";


function jsonResponse(data, status = 200) {

  return Response.json(data, {

    status,

    headers: {
      "Cache-Control": "no-store"
    }

  });

}


function normalizeEmail(value) {

  return typeof value === "string"

    ? value.trim().toLowerCase()

    : "";

}


function validEmail(value) {

  return (

    typeof value === "string" &&

    value.length <= 254 &&

    /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(value)

  );

}


function isTestEmail(email) {

  const domain =
    email.split("@")[1]?.toLowerCase() || "";

  return (

    domain === "invalid" ||

    domain.endsWith(".invalid") ||

    domain === "example.com" ||

    domain === "example.org" ||

    domain === "example.net"

  );

}


export async function onRequestOptions() {

  return new Response(null, {
    status: 204
  });

}


export async function onRequestPost({
  request,
  env
}) {

  try {

    // ====================================
    // SERVICE AVAILABILITY
    // ====================================

    if (!env.DB) {

      return jsonResponse({

        success: false,

        error: "Database unavailable."

      }, 500);

    }

    if (

      typeof env.RESEND_API_KEY !== "string" ||

      !env.RESEND_API_KEY.trim()

    ) {

      return jsonResponse({

        success: false,

        error: "Email sending is not configured."

      }, 500);

    }


    // ====================================
    // AUTHENTICATION
    // ====================================

    const access = await requireTenant(
      request,
      env
    );

    if (!access?.ok) {

      return access?.response || jsonResponse({

        success: false,

        error: "Authentication required."

      }, 401);

    }

    if (access.role !== "owner") {

      return jsonResponse({

        success: false,

        error: "Owner access required."

      }, 403);

    }

    const tenantId = access.tenantId;


    // ====================================
    // SAME-ORIGIN SECURITY
    // ====================================

    const origin =
      request.headers.get("Origin");

    if (

      !origin ||

      origin !== new URL(request.url).origin

    ) {

      return jsonResponse({

        success: false,

        code: "INVALID_ORIGIN",

        error: "Request origin is not permitted."

      }, 403);

    }


    // ====================================
    // REQUEST VALIDATION
    // ====================================

    const contentType =
      request.headers.get("Content-Type") || "";

    if (
      contentType.split(";")[0]
        .trim().toLowerCase()
        !== "application/json"
    ) {

      return jsonResponse({

        success: false,

        error: "JSON content is required."

      }, 415);

    }

    let body;

    try {

      body = await request.json();

    } catch {

      return jsonResponse({

        success: false,

        error: "Invalid JSON request."

      }, 400);

    }

    if (

      !body ||

      typeof body !== "object" ||

      Array.isArray(body)

    ) {

      return jsonResponse({

        success: false,

        error: "Invalid request."

      }, 400);

    }

    const communicationId =

      typeof body.communicationId === "string"

        ? body.communicationId.trim()

        : "";

    if (
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
        .test(communicationId)
    ) {

      return jsonResponse({

        success: false,

        error: "A valid saved email draft ID is required."

      }, 400);

    }


    // ====================================
    // SUBSCRIPTION PROTECTION
    // ====================================

    const hasAccess =
      await hasPaidSubscriptionAccess(
        env.DB,
        tenantId
      );

    if (!hasAccess) {

      return jsonResponse({

        success: false,

        code: "SUBSCRIPTION_REQUIRED",

        error:
          "An active paid subscription is required to send emails."

      }, 403);

    }


    // ====================================
    // VERIFIED BUSINESS SENDER
    // ====================================

    const sender = await getVerifiedSender(
      env.DB,
      tenantId
    );

    if (!sender.ok) {

      return jsonResponse({

        success: false,

        code: "SENDER_NOT_VERIFIED",

        error: sender.error

      }, 403);

    }


    // ====================================
    // BUSINESS INBOX REPLY ROUTING
    // ====================================

    const inbox = await getBusinessReplyAddress(
      env.DB,
      tenantId
    );

    if (!inbox.ok) {

      return jsonResponse({

        success: false,

        code: "INBOX_NOT_CONFIGURED",

        error: inbox.error

      }, 409);

    }


    // ====================================
    // LOAD SAVED COMMUNICATION
    // ====================================

    const draft = await env.DB.prepare(`
      SELECT
        id,
        lead_id,
        recipient_email,
        subject,
        body,
        status,
        idempotency_key
      FROM lead_communications
      WHERE id = ?
        AND tenant_id = ?
        AND channel = 'email'
        AND direction = 'outbound'
      LIMIT 1
    `).bind(

      communicationId,

      tenantId

    ).first();

    if (!draft) {

      return jsonResponse({

        success: false,

        error: "Email draft not found."

      }, 404);

    }

    if (

      draft.status === "delivery_unknown" ||

      draft.status === "sending"

    ) {

      return jsonResponse({

        success: false,

        code: "DELIVERY_UNCERTAIN",

        error:
          "Delivery is pending or uncertain. Verify the original delivery before attempting another email."

      }, 409);

    }

    if (
      draft.status !== "draft" ||
      draft.idempotency_key
    ) {

      return jsonResponse({

        success: false,

        error:
          "This email is not an unused draft and cannot be sent again."

      }, 409);

    }


    // ====================================
    // PREVENT AUTOMATION APPROVAL BYPASS
    // ====================================

    const automationRecord =
      await env.DB.prepare(`
        SELECT id
        FROM email_delivery_queue
        WHERE communication_id = ?
        LIMIT 1
      `).bind(communicationId).first();

    if (automationRecord) {

      return jsonResponse({

        success: false,

        code: "AUTOMATION_MANAGED_EMAIL",

        error:
          "This email belongs to an automated sequence and must be managed through its approval workflow."

      }, 409);

    }


    // ====================================
    // VERIFY CURRENT CUSTOMER ADDRESS
    // ====================================

    const lead = await env.DB.prepare(`
      SELECT id, email
      FROM leads
      WHERE id = ?
        AND tenant_id = ?
      LIMIT 1
    `).bind(

      draft.lead_id,

      tenantId

    ).first();

    if (!lead) {

      return jsonResponse({

        success: false,

        error: "The associated lead was not found."

      }, 404);

    }

    const recipientEmail =
      normalizeEmail(draft.recipient_email);

    if (

      !validEmail(recipientEmail) ||

      recipientEmail !== normalizeEmail(lead.email)

    ) {

      return jsonResponse({

        success: false,

        code: "RECIPIENT_CHANGED",

        error:
          "The recipient address is invalid or has changed. Create a new draft."

      }, 409);

    }

    if (isTestEmail(recipientEmail)) {

      return jsonResponse({

        success: false,

        code: "TEST_RECIPIENT_BLOCKED",

        error:
          "Reserved test email addresses cannot receive emails."

      }, 400);

    }


    // ====================================
    // CUSTOMER OPT-OUT PROTECTION
    // ====================================

    const permission = await env.DB.prepare(`
      SELECT
        consent_status,
        opted_out_at
      FROM customer_email_permissions
      WHERE tenant_id = ?
        AND email = ? COLLATE NOCASE
      LIMIT 1
    `).bind(

      tenantId,

      recipientEmail

    ).first();

    if (

      permission?.opted_out_at ||

      permission?.consent_status === "withdrawn"

    ) {

      return jsonResponse({

        success: false,

        code: "CUSTOMER_OPTED_OUT",

        error:
          "This customer has opted out of email communication."

      }, 409);

    }


    // ====================================
    // MESSAGE VALIDATION
    // ====================================

    if (

      typeof draft.subject !== "string" ||

      !draft.subject.trim() ||

      draft.subject.length > 250 ||

      /[\r\n]/.test(draft.subject) ||

      typeof draft.body !== "string" ||

      !draft.body.trim() ||

      draft.body.length > 20000

    ) {

      return jsonResponse({

        success: false,

        error:
          "The email draft requires a valid subject and message."

      }, 400);

    }


    // ====================================
    // PERSISTENT DELIVERY IDENTIFIER
    // ====================================

    const idempotencyKey =
      `rivetflow-manual-${communicationId}`;

    const startedAt =
      new Date().toISOString();


    // ====================================
    // ATOMIC DRAFT CLAIM
    // ====================================

    const claim = await env.DB.prepare(`
      UPDATE lead_communications
      SET
        status = 'sending',
        sender_email = ?1,
        provider = 'resend',
        idempotency_key = ?2,
        sending_started_at = ?3,
        delivery_unknown_at = NULL,
        error_message = NULL,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?4
        AND tenant_id = ?5
        AND lead_id = ?6
        AND status = 'draft'
        AND channel = 'email'
        AND direction = 'outbound'
        AND idempotency_key IS NULL
        AND LOWER(TRIM(recipient_email)) = ?7
        AND subject = ?8
        AND body = ?9

        AND EXISTS (
          SELECT 1
          FROM leads l
          WHERE l.id = ?6
            AND l.tenant_id = ?5
            AND LOWER(TRIM(l.email)) = ?7
        )

        AND EXISTS (
          SELECT 1
          FROM tenant_subscriptions s
          WHERE s.tenant_id = ?5
            AND (
              (
                s.status = 'active'
                AND julianday(s.current_period_end)
                  > julianday('now')
              )
              OR
              (
                s.status = 'past_due'
                AND julianday(s.grace_period_ends_at)
                  > julianday('now')
              )
            )
        )

        AND EXISTS (
          SELECT 1
          FROM tenant_email_settings e
          WHERE e.tenant_id = ?5
            AND e.verification_status = 'verified'
            AND LOWER(TRIM(e.sender_email)) = ?1
            AND TRIM(e.sender_name) = ?10
            AND LENGTH(
              TRIM(COALESCE(e.resend_domain_id, ''))
            ) > 0
            AND LOWER(TRIM(e.domain))
              = SUBSTR(?1, INSTR(?1, '@') + 1)
        )

        AND EXISTS (
          SELECT 1
          FROM tenant_inboxes i
          WHERE i.tenant_id = ?5
            AND i.is_active = 1
            AND LOWER(TRIM(i.recipient_email)) = ?11
        )

        AND (
          SELECT COUNT(*)
          FROM tenant_inboxes i
          WHERE i.tenant_id = ?5
            AND i.is_active = 1
        ) = 1

        AND NOT EXISTS (
          SELECT 1
          FROM customer_email_permissions p
          WHERE p.tenant_id = ?5
            AND p.email = ?7 COLLATE NOCASE
            AND (
              p.opted_out_at IS NOT NULL
              OR p.consent_status = 'withdrawn'
            )
        )

        AND NOT EXISTS (
          SELECT 1
          FROM email_delivery_queue q
          WHERE q.communication_id = ?4
        )
    `).bind(

      sender.senderEmail,

      idempotencyKey,

      startedAt,

      communicationId,

      tenantId,

      draft.lead_id,

      recipientEmail,

      draft.subject,

      draft.body,

      sender.senderName,

      inbox.replyTo

    ).run();

    if (claim.meta?.changes !== 1) {

      return jsonResponse({

        success: false,

        code: "DELIVERY_CLAIM_REJECTED",

        error:
          "The draft or sending eligibility changed. Refresh the communication history before trying again."

      }, 409);

    }


    // ====================================
    // SHARED EMAIL DELIVERY ENGINE
    // ====================================

    let delivery;

    try {

      delivery = await sendEmailWithResend(

        env,

        {

          senderEmail:
            sender.senderEmail,

          senderName:
            sender.senderName,

          recipientEmail,

          subject:
            draft.subject,

          body:
            draft.body,

          replyTo:
            inbox.replyTo,

          idempotencyKey

        }

      );

    } catch {

      delivery = {

        success: false,

        status: "delivery_unknown",

        code: "UNEXPECTED_DELIVERY_ERROR"

      };

    }


    // ====================================
    // CONFIRMED PROVIDER ACCEPTANCE
    // ====================================

    if (

      delivery.success === true &&

      delivery.status === "accepted" &&

      typeof delivery.providerMessageId === "string" &&

      delivery.providerMessageId.trim()

    ) {

      const saved = await env.DB.prepare(`
        UPDATE lead_communications
        SET
          status = 'sent',
          provider = 'resend',
          provider_message_id = ?,
          sent_at = CURRENT_TIMESTAMP,
          error_message = NULL,
          delivery_unknown_at = NULL,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
          AND tenant_id = ?
          AND status = 'sending'
          AND idempotency_key = ?
      `).bind(

        delivery.providerMessageId,

        communicationId,

        tenantId,

        idempotencyKey

      ).run();

      if (saved.meta?.changes !== 1) {

        return jsonResponse({

          success: false,

          code: "DELIVERY_RECONCILIATION_REQUIRED",

          error:
            "Resend accepted the email, but its history could not be confirmed. Do not resend."

        }, 500);

      }

      return jsonResponse({

        success: true,

        message:
          "Email accepted by Resend successfully.",

        communication: {

          id: communicationId,

          leadId: draft.lead_id,

          recipientEmail,

          senderEmail: sender.senderEmail,

          subject: draft.subject,

          status: "sent",

          provider: "resend",

          providerMessageId:
            delivery.providerMessageId

        }

      });

    }


    // ====================================
    // CONFIRMED DELIVERY REJECTION
    // ====================================

    if (delivery.status === "rejected") {

      const saved = await env.DB.prepare(`
        UPDATE lead_communications
        SET
          status = 'failed',
          error_message = ?,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
          AND tenant_id = ?
          AND status = 'sending'
          AND idempotency_key = ?
      `).bind(

        delivery.reason ||
          "The email provider rejected the request.",

        communicationId,

        tenantId,

        idempotencyKey

      ).run();

      if (saved.meta?.changes !== 1) {

        return jsonResponse({

          success: false,

          code: "DELIVERY_RECONCILIATION_REQUIRED",

          error:
            "Delivery history could not be confirmed. Review the original message before retrying."

        }, 500);

      }

      return jsonResponse({

        success: false,

        code: delivery.code,

        error:
          delivery.reason ||
          "The email was rejected.",

        communication: {

          id: communicationId,

          status: "failed"

        }

      }, 502);

    }


    // ====================================
    // UNCERTAIN DELIVERY OUTCOME
    // ====================================

    const saved = await env.DB.prepare(`
      UPDATE lead_communications
      SET
        status = 'delivery_unknown',
        delivery_unknown_at = CURRENT_TIMESTAMP,
        error_message = ?,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
        AND tenant_id = ?
        AND status = 'sending'
        AND idempotency_key = ?
    `).bind(

      "Provider acceptance could not be confirmed. Do not automatically resend.",

      communicationId,

      tenantId,

      idempotencyKey

    ).run();

    return jsonResponse({

      success: false,

      code: saved.meta?.changes === 1
        ? "DELIVERY_UNKNOWN"
        : "DELIVERY_RECONCILIATION_REQUIRED",

      error:
        "Email acceptance could not be confirmed. Verify the original delivery before attempting another email.",

      communication: {

        id: communicationId,

        status: "delivery_unknown"

      }

    }, 502);

  } catch (error) {

    console.error(

      "Lead email delivery failed:",

      error?.message || "Unknown error"

    );

    return jsonResponse({

      success: false,

      code: "DELIVERY_ERROR",

      error:
        "Unable to confirm the email operation. Check the communication history before attempting another send."

    }, 500);

  }

}
