
import { requireTenant } from "../_lib/tenant.js";

function jsonResponse(data, status = 200) {
  return Response.json(data, {
    status,
    headers: {
      "Cache-Control": "no-store",
    },
  });
}

function cleanText(value, maxLength = 5000) {
  if (typeof value !== "string") return null;

  const cleaned = value.trim().slice(0, maxLength);
  return cleaned || null;
}

function isValidEmail(value) {
  if (typeof value !== "string" || value.length > 254) {
    return false;
  }

  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

async function getAuthorizedTenant(request, env) {
  if (!env.DB) {
    return {
      error: jsonResponse(
        { success: false, error: "Database unavailable." },
        500
      ),
    };
  }

  const access = await requireTenant(request, env);

  if (!access || !access.ok) {
    return {
      error: access?.response || jsonResponse(
        { success: false, error: "Authentication required." },
        401
      ),
    };
  }

  if (access.role !== "owner") {
    return {
      error: jsonResponse(
        { success: false, error: "Owner access required." },
        403
      ),
    };
  }

  return {
    tenantId: access.tenantId,
  };
}

async function confirmLeadOwnership(env, tenantId, leadId) {
  return await env.DB.prepare(
    `SELECT id
     FROM leads
     WHERE id = ?
       AND tenant_id = ?
     LIMIT 1`
  )
    .bind(leadId, tenantId)
    .first();
}

export async function onRequestOptions() {
  return new Response(null, {
    status: 204,
  });
}

export async function onRequestGet({ request, env }) {
  try {
    const access = await getAuthorizedTenant(request, env);

    if (access.error) return access.error;

    const url = new URL(request.url);
    const leadId = cleanText(url.searchParams.get("leadId"), 128);

    if (!leadId) {
      return jsonResponse(
        {
          success: false,
          error: "A lead ID is required.",
        },
        400
      );
    }

    const lead = await confirmLeadOwnership(
      env,
      access.tenantId,
      leadId
    );

    if (!lead) {
      return jsonResponse(
        {
          success: false,
          error: "Lead not found.",
        },
        404
      );
    }

    const result = await env.DB.prepare(
      `SELECT
         id,
         lead_id,
         channel,
         direction,
         recipient_email,
         sender_email,
         subject,
         body,
         status,
         provider,
         provider_message_id,
         error_message,
         sent_at,
         created_at,
         updated_at
       FROM lead_communications
       WHERE tenant_id = ?
         AND lead_id = ?
       ORDER BY created_at DESC
       LIMIT 100`
    )
      .bind(access.tenantId, leadId)
      .all();

    return jsonResponse({
      success: true,
      communications: result.results || [],
    });
  } catch (error) {
    console.error("Lead communications GET failed:", error);

    return jsonResponse(
      {
        success: false,
        error: "Unable to load lead communications.",
      },
      500
    );
  }
}

export async function onRequestPost({ request, env }) {
  try {
    const access = await getAuthorizedTenant(request, env);

    if (access.error) return access.error;

    let body;

    try {
      body = await request.json();
    } catch {
      return jsonResponse(
        {
          success: false,
          error: "Invalid JSON request.",
        },
        400
      );
    }

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return jsonResponse(
        {
          success: false,
          error: "Invalid request body.",
        },
        400
      );
    }

    const leadId = cleanText(body.leadId, 128);
    const recipientEmail = cleanText(body.recipientEmail, 254);
    const senderEmail = cleanText(body.senderEmail, 254);
    const subject = cleanText(body.subject, 500);
    const messageBody = cleanText(body.body, 20000);

    if (!leadId) {
      return jsonResponse(
        { success: false, error: "A lead ID is required." },
        400
      );
    }

    if (!recipientEmail || !isValidEmail(recipientEmail)) {
      return jsonResponse(
        { success: false, error: "A valid recipient email is required." },
        400
      );
    }

    if (senderEmail && !isValidEmail(senderEmail)) {
      return jsonResponse(
        { success: false, error: "The sender email is invalid." },
        400
      );
    }

    if (!subject) {
      return jsonResponse(
        { success: false, error: "An email subject is required." },
        400
      );
    }

    if (!messageBody) {
      return jsonResponse(
        { success: false, error: "An email message is required." },
        400
      );
    }

    const lead = await confirmLeadOwnership(
      env,
      access.tenantId,
      leadId
    );

    if (!lead) {
      return jsonResponse(
        { success: false, error: "Lead not found." },
        404
      );
    }

    const id = crypto.randomUUID();

    await env.DB.prepare(
      `INSERT INTO lead_communications (
         id,
         tenant_id,
         lead_id,
         channel,
         direction,
         recipient_email,
         sender_email,
         subject,
         body,
         status
       )
       VALUES (?, ?, ?, 'email', 'outbound', ?, ?, ?, ?, 'draft')`
    )
      .bind(
        id,
        access.tenantId,
        leadId,
        recipientEmail,
        senderEmail,
        subject,
        messageBody
      )
      .run();

    const communication = await env.DB.prepare(
      `SELECT
         id,
         lead_id,
         channel,
         direction,
         recipient_email,
         sender_email,
         subject,
         body,
         status,
         created_at
       FROM lead_communications
       WHERE id = ?
         AND tenant_id = ?
       LIMIT 1`
    )
      .bind(id, access.tenantId)
      .first();

    return jsonResponse(
      {
        success: true,
        message: "Email draft saved successfully.",
        communication,
      },
      201
    );
  } catch (error) {
    console.error("Lead communications POST failed:", error);

    return jsonResponse(
      {
        success: false,
        error: "Unable to save the email draft.",
      },
      500
    );
  }
}

export async function onRequestPatch({ request, env }) {
  try {
    const access = await getAuthorizedTenant(request, env);

    if (access.error) return access.error;

    let body;

    try {
      body = await request.json();
    } catch {
      return jsonResponse(
        {
          success: false,
          error: "Invalid JSON request.",
        },
        400
      );
    }

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return jsonResponse(
        {
          success: false,
          error: "Invalid request body.",
        },
        400
      );
    }

    const communicationId = cleanText(body.communicationId, 128);
    const recipientEmail = cleanText(body.recipientEmail, 254);
    const subject = cleanText(body.subject, 500);
    const messageBody = cleanText(body.body, 20000);

    if (!communicationId) {
      return jsonResponse(
        {
          success: false,
          error: "A draft ID is required.",
        },
        400
      );
    }

    if (!recipientEmail || !isValidEmail(recipientEmail)) {
      return jsonResponse(
        {
          success: false,
          error: "A valid recipient email is required.",
        },
        400
      );
    }

    if (!subject) {
      return jsonResponse(
        {
          success: false,
          error: "An email subject is required.",
        },
        400
      );
    }

    if (!messageBody) {
      return jsonResponse(
        {
          success: false,
          error: "An email message is required.",
        },
        400
      );
    }

    const existing = await env.DB.prepare(
      `SELECT id, lead_id
       FROM lead_communications
       WHERE id = ?
         AND tenant_id = ?
         AND channel = 'email'
         AND direction = 'outbound'
         AND status = 'draft'
       LIMIT 1`
    )
      .bind(communicationId, access.tenantId)
      .first();

    if (!existing) {
      return jsonResponse(
        {
          success: false,
          error: "This draft could not be found or is no longer editable.",
        },
        404
      );
    }

    const lead = await confirmLeadOwnership(
      env,
      access.tenantId,
      existing.lead_id
    );

    if (!lead) {
      return jsonResponse(
        {
          success: false,
          error: "Lead not found.",
        },
        404
      );
    }

    const result = await env.DB.prepare(
      `UPDATE lead_communications
       SET
         recipient_email = ?,
         subject = ?,
         body = ?,
         updated_at = CURRENT_TIMESTAMP
       WHERE id = ?
         AND tenant_id = ?
         AND status = 'draft'`
    )
      .bind(
        recipientEmail,
        subject,
        messageBody,
        communicationId,
        access.tenantId
      )
      .run();

    if (!result.meta?.changes) {
      return jsonResponse(
        {
          success: false,
          error: "This draft could not be updated. It may have already been sent.",
        },
        409
      );
    }

    const communication = await env.DB.prepare(
      `SELECT
         id,
         lead_id,
         recipient_email,
         sender_email,
         subject,
         body,
         status,
         created_at,
         updated_at
       FROM lead_communications
       WHERE id = ?
         AND tenant_id = ?
       LIMIT 1`
    )
      .bind(communicationId, access.tenantId)
      .first();

    return jsonResponse({
      success: true,
      message: "Email draft updated successfully.",
      communication,
    });
  } catch (error) {
    console.error("Lead communications PATCH failed:", error);

    return jsonResponse(
      {
        success: false,
        error: "Unable to update the email draft.",
      },
      500
    );
  }
}
