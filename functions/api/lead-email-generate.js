
import { requireTenant } from "../_lib/tenant.js";

import {
  hasPaidSubscriptionAccess,
  loadEmailBusiness,
  loadEmailLead,
  generateEmail
} from "../_lib/email-ai.js";


function jsonResponse(data, status = 200) {

  return Response.json(data, {

    status,

    headers: {
      "Cache-Control": "no-store"
    }

  });

}


function cleanText(value, maxLength = 1000) {

  return typeof value === "string"
    ? value.trim().slice(0, maxLength)
    : "";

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

    if (!env.DB) {

      return jsonResponse({

        success: false,

        error: "Database is unavailable."

      }, 500);

    }

    if (!env.AI) {

      return jsonResponse({

        success: false,

        error: "AI service is not configured."

      }, 500);

    }


    // ====================================
    // AUTHENTICATION AND AUTHORIZATION
    // ====================================

    const access = await requireTenant(
      request,
      env
    );

    if (!access.ok) {

      return access.response;

    }

    if (access.role !== "owner") {

      return jsonResponse({

        success: false,

        error:
          "Business owner access is required."

      }, 403);

    }


    // ====================================
    // REQUEST VALIDATION
    // ====================================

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

    const leadId = cleanText(
      body.leadId,
      128
    );

    const purpose = cleanText(

      body.purpose ||
      "Follow up on the customer's enquiry",

      500

    ) || "Follow up on the customer's enquiry";

    if (!leadId) {

      return jsonResponse({

        success: false,

        error: "A lead ID is required."

      }, 400);

    }


    // ====================================
    // SUBSCRIPTION ENFORCEMENT
    // ====================================

    const hasAccess =
      await hasPaidSubscriptionAccess(

        env.DB,

        access.tenantId

      );

    if (!hasAccess) {

      return jsonResponse({

        success: false,

        error:
          "An active paid subscription is required to generate AI emails.",

        code: "SUBSCRIPTION_REQUIRED"

      }, 403);

    }


    // ====================================
    // LOAD TENANT-SCOPED CUSTOMER
    // ====================================

    const lead = await loadEmailLead(

      env.DB,

      access.tenantId,

      leadId

    );

    if (!lead) {

      return jsonResponse({

        success: false,

        error: "Lead not found."

      }, 404);

    }

    const recipientEmail = cleanText(
      lead.email,
      254
    );

    if (!recipientEmail) {

      return jsonResponse({

        success: false,

        error:
          "This lead does not have an email address."

      }, 400);

    }

    if (
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(
        recipientEmail
      )
    ) {

      return jsonResponse({

        success: false,

        error:
          "This lead has an invalid email address."

      }, 400);

    }


    // ====================================
    // LOAD BUSINESS CONTEXT
    // ====================================

    const business = await loadEmailBusiness(

      env.DB,

      access.tenantId

    );


    // ====================================
    // GENERATE EMAIL USING SHARED ENGINE
    // ====================================

    const email = await generateEmail(

      env,

      business,

      lead,

      purpose,

      {
        automated: false
      }

    );


    // ====================================
    // SAVE GENERATED EMAIL AS DRAFT
    // ====================================

    const communicationId =
      crypto.randomUUID();

    const result = await env.DB.prepare(`
      INSERT INTO lead_communications (
        id,
        tenant_id,
        lead_id,
        channel,
        direction,
        recipient_email,
        sender_email,
        subject,
        body,
        status,
        provider
      )
      SELECT
        ?,
        l.tenant_id,
        l.id,
        'email',
        'outbound',
        ?,
        NULL,
        ?,
        ?,
        'draft',
        NULL
      FROM leads l
      WHERE l.id = ?
        AND l.tenant_id = ?
        AND TRIM(l.email) = ?
    `).bind(

      communicationId,

      recipientEmail,

      email.subject,

      email.body,

      leadId,

      access.tenantId,

      recipientEmail

    ).run();

    if (!result.meta?.changes) {

      return jsonResponse({

        success: false,

        error:
          "The customer record changed during email generation. Please try again."

      }, 409);

    }


    // ====================================
    // SUCCESS RESPONSE
    // ====================================

    return jsonResponse({

      success: true,

      message:
        "AI email generated and saved as a draft.",

      communication: {

        id: communicationId,

        leadId,

        recipientEmail,

        subject: email.subject,

        body: email.body,

        status: "draft"

      }

    }, 201);

  } catch (error) {

    console.error(

      "Lead email generation failed:",

      error.message

    );

    return jsonResponse({

      success: false,

      error:
        "Unable to generate the email. Please try again."

    }, 500);

  }

}
