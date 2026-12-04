
import { requireTenant } from "../_lib/tenant.js";

import {
  enrollEmailSequence
} from "../_lib/email-automation-enrollment.js";

import {
  checkAutomationEligibility
} from "../_lib/email-automation-eligibility.js";


function jsonResponse(data, status = 200) {

  return Response.json(data, {

    status,

    headers: {
      "Cache-Control": "no-store"
    }

  });

}


function validLeadId(value) {

  return (
    typeof value === "string" &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(
      value
    )
  );

}


export async function onRequestPost({
  request,
  env
}) {

  try {

    if (!env.DB) {

      return jsonResponse({

        success: false,

        code: "DATABASE_UNAVAILABLE",

        error: "Database is unavailable."

      }, 500);

    }


    // ====================================
    // AUTHENTICATION
    // ====================================

    const access = await requireTenant(
      request,
      env
    );

    if (!access.ok) {

      return access.response;

    }


    // ====================================
    // OWNER AUTHORIZATION
    // ====================================

    if (access.role !== "owner") {

      return jsonResponse({

        success: false,

        code: "OWNER_REQUIRED",

        error:
          "Business owner access is required."

      }, 403);

    }


    // ====================================
    // SAME-ORIGIN PROTECTION
    // ====================================

    const requestOrigin =
      request.headers.get("Origin");

    const applicationOrigin =
      new URL(request.url).origin;

    if (
      !requestOrigin ||
      requestOrigin !== applicationOrigin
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

        code: "INVALID_CONTENT_TYPE",

        error: "JSON content is required."

      }, 415);

    }

    let body;

    try {

      body = await request.json();

    } catch {

      return jsonResponse({

        success: false,

        code: "INVALID_JSON",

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


    // Never accept a workspace identifier
    // from the request body.

    if (
      Object.hasOwn(body, "tenantId") ||
      Object.hasOwn(body, "tenant_id")
    ) {

      return jsonResponse({

        success: false,

        code: "TENANT_OVERRIDE_FORBIDDEN",

        error:
          "The workspace is determined by your authenticated account."

      }, 400);

    }

    const leadId =
      typeof body.leadId === "string"
        ? body.leadId.trim()
        : "";

    if (!validLeadId(leadId)) {

      return jsonResponse({

        success: false,

        code: "INVALID_LEAD_ID",

        error: "A valid lead ID is required."

      }, 400);

    }

    const action = body.action;

    if (
      action !== "check" &&
      action !== "enroll"
    ) {

      return jsonResponse({

        success: false,

        code: "INVALID_ACTION",

        error:
          "The action must be check or enroll."

      }, 400);

    }


    // ====================================
    // VERIFY LEAD OWNERSHIP
    // ====================================

    const lead = await env.DB.prepare(`
      SELECT id
      FROM leads
      WHERE id = ?
        AND tenant_id = ?
      LIMIT 1
    `).bind(

      leadId,

      access.tenantId

    ).first();

    if (!lead) {

      return jsonResponse({

        success: false,

        code: "LEAD_NOT_FOUND",

        error: "Lead not found."

      }, 404);

    }


    // ====================================
    // READ-ONLY ELIGIBILITY CHECK
    // ====================================

    if (action === "check") {

      const eligibility =
        await checkAutomationEligibility(

          env,

          access.tenantId,

          leadId

        );

      return jsonResponse({

        success: true,

        eligible:
          eligibility.eligible,

        code:
          eligibility.code,

        reason:
          eligibility.reason || null,

        requiresApproval:
          eligibility.requiresApproval ?? null,

        schedule:
          eligibility.schedule || null,

        emailSent: false,

        sequenceCreated: false

      });

    }


    // ====================================
    // EXPLICIT ENROLLMENT CONFIRMATION
    // ====================================

    if (body.confirmEnrollment !== true) {

      return jsonResponse({

        success: false,

        code: "CONFIRMATION_REQUIRED",

        error:
          "Explicit enrollment confirmation is required."

      }, 400);

    }


    // ====================================
    // SECURE SEQUENCE ENROLLMENT
    // ====================================

    const result = await enrollEmailSequence(

      env,

      access.tenantId,

      leadId

    );

    if (!result.success) {

      const statusMap = {

        AUTOMATION_DISABLED: 409,

        SUBSCRIPTION_REQUIRED: 403,

        SENDER_NOT_VERIFIED: 409,

        CONSENT_REQUIRED: 409,

        CUSTOMER_OPTED_OUT: 409,

        CONSENT_EXPIRED: 409,

        FOLLOW_UP_COMPLETED: 409,

        CUSTOMER_REPLIED: 409,

        DUPLICATE_SEQUENCE: 409,

        ENROLLMENT_REJECTED: 409,

        DAILY_LIMIT_REACHED: 429,

        LEAD_NOT_FOUND: 404,

        ENROLLMENT_ERROR: 500

      };

      return jsonResponse({

        success: false,

        code: result.code,

        error: result.reason,

        emailSent: false

      },

      statusMap[result.code] || 409

      );

    }

    return jsonResponse({

      ...result,

      emailSent: false

    }, 201);

  } catch (error) {

    console.error(

      "Email automation enrollment API failed:",

      error?.message || "Unknown error"

    );

    return jsonResponse({

      success: false,

      code: "INTERNAL_ERROR",

      error:
        "Unable to process the automation request."

    }, 500);

  }

}
