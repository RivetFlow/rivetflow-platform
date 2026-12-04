
import {
  processDueEmailJobs
} from "../_lib/email-automation-processor.js";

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
// SECURE SECRET COMPARISON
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
// INTERNAL WORKER AUTHENTICATION
// ========================================

async function authenticateWorker(
  request,
  env
) {

  const configuredSecret =

    typeof env.EMAIL_PROCESSOR_SECRET === "string"

      ? env.EMAIL_PROCESSOR_SECRET.trim()

      : "";

  if (

    configuredSecret.length < 32 ||

    configuredSecret.length > 512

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

  if (!suppliedSecret) {

    return false;

  }

  return secureCompare(

    suppliedSecret,

    configuredSecret

  );

}


// ========================================
// INTERNAL PROCESSING ENDPOINT
// ========================================

export async function onRequest({
  request,
  env
}) {

  try {

    // Only POST requests are permitted.

    if (request.method !== "POST") {

      return jsonResponse({

        success: false,

        code: "METHOD_NOT_ALLOWED",

        error: "Method not allowed."

      }, 405);

    }


    // Authenticate the internal Worker.

    const authorized = await authenticateWorker(

      request,

      env

    );

    if (!authorized) {

      return jsonResponse({

        success: false,

        code: "UNAUTHORIZED",

        error: "Unauthorized request."

      }, 401);

    }


    // ====================================
    // GLOBAL PROCESSING SAFETY SWITCH
    // ====================================

    if (

      env.EMAIL_PROCESSOR_ENABLED !== "true"

    ) {

      return jsonResponse({

        success: true,

        code: "PROCESSING_DISABLED",

        processingEnabled: false,

        jobsFound: 0,

        generated: 0,

        emailsSent: 0

      });

    }


    // ====================================
    // VERIFY REQUIRED SERVICE BINDINGS
    // ====================================

    if (!env.DB || !env.AI) {

      return jsonResponse({

        success: false,

        code: "PROCESSOR_NOT_CONFIGURED",

        error:
          "Email processing services are unavailable.",

        emailsSent: 0

      }, 503);

    }


    // ====================================
    // PROCESS DUE GENERATION JOBS
    // ====================================

    const startedAt =
      new Date().toISOString();

    const result = await processDueEmailJobs(

      env,

      MAX_BATCH_SIZE

    );

    if (!result.success) {

      return jsonResponse({

        success: false,

        code:
          result.code || "PROCESSING_FAILED",

        emailsSent: 0

      }, 503);

    }


    // Return aggregate information only.
    // Customer details and email contents
    // are never returned by this endpoint.

    return jsonResponse({

      success: true,

      code: "PROCESSING_COMPLETE",

      processingEnabled: true,

      startedAt,

      completedAt:
        new Date().toISOString(),

      recovered:
        Number(result.recovered || 0),

      jobsFound:
        Number(result.jobsFound || 0),

      generated:
        Number(result.generated || 0),

      notGenerated:
        Number(result.notGenerated || 0),

      emailsSent: 0

    });

  } catch (error) {

    console.error(

      "Internal email processing failed:",

      error?.message || "Unknown error"

    );

    return jsonResponse({

      success: false,

      code: "PROCESSING_ERROR",

      error:
        "Internal email processing failed.",

      emailsSent: 0

    }, 500);

  }

}
