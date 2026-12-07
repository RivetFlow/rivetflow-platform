import {
  isDeliveryEnabled,
  processDueDeliveryJobs
} from "../_lib/email-automation-delivery.js";

const MAX_BATCH_SIZE = 5;


// ========================================
// SECURE JSON RESPONSE
// ========================================

function jsonResponse(data, status = 200) {

  return Response.json(data, {

    status,

    headers: {

      "Cache-Control": "no-store",

      "X-Content-Type-Options": "nosniff"

    }

  });

}


// ========================================
// CONSTANT-TIME SECRET COMPARISON
// ========================================

async function secureCompare(first, second) {

  if (

    typeof first !== "string" ||

    typeof second !== "string" ||

    first.length > 512 ||

    second.length > 512

  ) {

    return false;

  }

  const encoder = new TextEncoder();

  const firstHash = new Uint8Array(

    await crypto.subtle.digest(
      "SHA-256",
      encoder.encode(first)
    )

  );

  const secondHash = new Uint8Array(

    await crypto.subtle.digest(
      "SHA-256",
      encoder.encode(second)
    )

  );

  let difference = 0;

  for (let i = 0; i < firstHash.length; i++) {

    difference |= firstHash[i] ^ secondHash[i];

  }

  return difference === 0;

}


// ========================================
// AUTHENTICATE DELIVERY PROCESSOR
// ========================================

async function authenticateDelivery(request, env) {

  const configuredSecret =
    env?.EMAIL_DELIVERY_SECRET;

  if (

    typeof configuredSecret !== "string" ||

    configuredSecret.length < 32 ||

    configuredSecret.length > 512 ||

    !/^[\x21-\x7E]+$/.test(configuredSecret)

  ) {

    return false;

  }

  const authorization =
    request.headers.get("Authorization") || "";

  if (!authorization.startsWith("Bearer ")) {

    return false;

  }

  const suppliedSecret =
    authorization.slice(7).trim();

  if (

    suppliedSecret.length < 32 ||

    suppliedSecret.length > 512

  ) {

    return false;

  }

  return secureCompare(

    configuredSecret,

    suppliedSecret

  );

}


// ========================================
// INTERNAL DELIVERY ENDPOINT
// ========================================

export async function onRequest(context) {

  const { request, env } = context;


  // Only POST requests are permitted.

  if (request.method !== "POST") {

    return jsonResponse({

      success: false,

      code: "METHOD_NOT_ALLOWED",

      error: "Only POST requests are permitted.",

      emailsSent: 0

    }, 405);

  }


  // Authenticate before revealing system state.

  const authorized = await authenticateDelivery(

    request,

    env

  );

  if (!authorized) {

    return jsonResponse({

      success: false,

      code: "UNAUTHORIZED",

      error: "Delivery processor authorization required.",

      emailsSent: 0

    }, 401);

  }


  // Independent delivery safety switch.

  if (!isDeliveryEnabled(env)) {

    return jsonResponse({

      success: true,

      code: "DELIVERY_DISABLED",

      deliveryEnabled: false,

      testMode: true,

      jobsFound: 0,

      claimsTested: 0,

      emailsSent: 0

    });

  }


  // Verify required database binding.

  if (!env.DB) {

    return jsonResponse({

      success: false,

      code: "DELIVERY_NOT_CONFIGURED",

      error: "Delivery processor database is unavailable.",

      emailsSent: 0

    }, 503);

  }


  // Require a JSON request.

  const contentType =

    request.headers.get("Content-Type") || "";

  if (

    contentType.split(";")[0]
      .trim().toLowerCase() !== "application/json"

  ) {

    return jsonResponse({

      success: false,

      code: "INVALID_CONTENT_TYPE",

      error: "An application/json request is required.",

      emailsSent: 0

    }, 415);

  }


  // Parse and validate request body.

  let body;

  try {

    body = await request.json();

  } catch {

    return jsonResponse({

      success: false,

      code: "INVALID_JSON",

      error: "Invalid JSON request.",

      emailsSent: 0

    }, 400);

  }

  if (

    !body ||

    typeof body !== "object" ||

    Array.isArray(body)

  ) {

    return jsonResponse({

      success: false,

      code: "INVALID_REQUEST",

      emailsSent: 0

    }, 400);

  }


  // Reject unsupported request parameters.

  const allowedFields = new Set([

    "limit",

    "testMode"

  ]);

  if (

    Object.keys(body).some(

      key => !allowedFields.has(key)

    )

  ) {

    return jsonResponse({

      success: false,

      code: "UNSUPPORTED_REQUEST_FIELD",

      emailsSent: 0

    }, 400);

  }


  // Explicit test confirmation is mandatory.

  if (body.testMode !== true) {

    return jsonResponse({

      success: false,

      code: "TEST_CONFIRMATION_REQUIRED",

      error: "Explicit test mode confirmation is required.",

      emailsSent: 0

    }, 400);

  }


  // Restrict batch size.

  const limit = body.limit ?? 1;

  if (

    !Number.isInteger(limit) ||

    limit < 1 ||

    limit > MAX_BATCH_SIZE

  ) {

    return jsonResponse({

      success: false,

      code: "INVALID_BATCH_SIZE",

      error: "Batch size must be between 1 and 5.",

      emailsSent: 0

    }, 400);

  }


  // ======================================
  // EXECUTE CONTROLLED DELIVERY TEST
  // ======================================

  const startedAt = new Date().toISOString();

  try {

    const result = await processDueDeliveryJobs(

      env,

      limit

    );

    return jsonResponse({

      success: result.success === true,

      code: result.code,

      deliveryEnabled:
        result.deliveryEnabled === true,

      testMode: true,

      startedAt,

      completedAt: new Date().toISOString(),

      jobsFound:
        Number(result.jobsFound || 0),

      claimsTested:
        Number(result.claimsTested || 0),

      claimsNotCompleted:

        Math.max(

          0,

          Number(result.jobsFound || 0) -

          Number(result.claimsTested || 0)

        ),

      emailsSent: 0,

      results: Array.isArray(result.results)

        ? result.results.map(item => ({

            queueId: item.queueId || null,

            success: item.success === true,

            code: item.code || "UNKNOWN_RESULT",

            claimed: item.claimed === true,

            released: item.released === true,

            emailSent: false

          }))

        : []

    }, result.success ? 200 : 503);

  } catch (error) {

    console.error(

      "Controlled delivery processor failed:",

      error?.name || "Unknown error"

    );

    return jsonResponse({

      success: false,

      code: "DELIVERY_PROCESSING_ERROR",

      error: "The controlled delivery test failed.",

      testMode: true,

      emailsSent: 0

    }, 500);

  }

}
