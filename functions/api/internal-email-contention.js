import {
  isDeliveryEnabled
} from "../_lib/email-automation-delivery.js";

import {
  runDeliveryContentionTest
} from "../_lib/email-delivery-contention.js";


// ========================================
// JSON RESPONSE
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

async function secureCompare(a, b) {

  if (

    typeof a !== "string" ||

    typeof b !== "string" ||

    a.length > 512 ||

    b.length > 512

  ) {

    return false;

  }

  const encoder = new TextEncoder();

  const [hashA, hashB] = await Promise.all([

    crypto.subtle.digest(

      "SHA-256",

      encoder.encode(a)

    ),

    crypto.subtle.digest(

      "SHA-256",

      encoder.encode(b)

    )

  ]);

  const bytesA = new Uint8Array(hashA);

  const bytesB = new Uint8Array(hashB);

  let difference = 0;

  for (let i = 0; i < bytesA.length; i++) {

    difference |= bytesA[i] ^ bytesB[i];

  }

  return difference === 0;

}


// ========================================
// AUTHENTICATION
// ========================================

async function authenticateRequest(
  request,
  env
) {

  const expectedSecret =
    env?.EMAIL_DELIVERY_SECRET;

  if (

    typeof expectedSecret !== "string" ||

    expectedSecret.length < 32 ||

    expectedSecret.length > 512 ||

    !/^[\x21-\x7E]+$/.test(expectedSecret)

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

    suppliedSecret.length > 512 ||

    !/^[\x21-\x7E]+$/.test(suppliedSecret)

  ) {

    return false;

  }

  return secureCompare(

    suppliedSecret,

    expectedSecret

  );

}


// ========================================
// ERROR RESPONSE
// ========================================

function errorResponse(code, status) {

  return jsonResponse({

    success: false,

    code,

    testMode: true,

    emailsSent: 0

  }, status);

}


// ========================================
// CONTENTION TEST ENDPOINT
// ========================================

export async function onRequest(context) {

  const { request, env } = context;

  try {

    // ====================================
    // 1. REQUIRE POST
    // ====================================

    if (request.method !== "POST") {

      return errorResponse(

        "METHOD_NOT_ALLOWED",

        405

      );

    }


    // ====================================
    // 2. REQUIRE SECRET AUTHENTICATION
    // ====================================

    const authenticated =

      await authenticateRequest(

        request,

        env

      );

    if (!authenticated) {

      return errorResponse(

        "UNAUTHORIZED",

        401

      );

    }


    // ====================================
    // 3. REQUIRE DELIVERY SAFETY SWITCH
    // ====================================

    if (!isDeliveryEnabled(env)) {

      return jsonResponse({

        success: true,

        code: "DELIVERY_DISABLED",

        deliveryEnabled: false,

        testMode: true,

        contentionTestExecuted: false,

        emailsSent: 0

      });

    }


    // ====================================
    // 4. REQUIRE DATABASE CONNECTION
    // ====================================

    if (!env.DB) {

      return errorResponse(

        "DATABASE_NOT_CONFIGURED",

        503

      );

    }


    // ====================================
    // 5. REQUIRE JSON CONTENT
    // ====================================

    const contentType =

      request.headers.get("Content-Type") || "";

    const mediaType =

      contentType.split(";")[0]
        .trim()
        .toLowerCase();

    if (mediaType !== "application/json") {

      return errorResponse(

        "UNSUPPORTED_CONTENT_TYPE",

        415

      );

    }


    // ====================================
    // 6. PARSE REQUEST BODY
    // ====================================

    let body;

    try {

      const rawBody = await request.text();

      if (rawBody.length > 4096) {

        return errorResponse(

          "REQUEST_TOO_LARGE",

          413

        );

      }

      body = JSON.parse(rawBody);

    } catch {

      return errorResponse(

        "INVALID_JSON",

        400

      );

    }

    if (

      !body ||

      typeof body !== "object" ||

      Array.isArray(body)

    ) {

      return errorResponse(

        "INVALID_REQUEST_BODY",

        400

      );

    }


    // ====================================
    // 7. REJECT UNSUPPORTED FIELDS
    // ====================================

    const allowedFields = new Set([

      "testMode",

      "confirmContentionTest"

    ]);

    const unsupportedFields =

      Object.keys(body).some(

        key => !allowedFields.has(key)

      );

    if (unsupportedFields) {

      return errorResponse(

        "UNSUPPORTED_REQUEST_FIELD",

        400

      );

    }


    // ====================================
    // 8. REQUIRE EXPLICIT TEST CONFIRMATION
    // ====================================

    if (

      body.testMode !== true ||

      body.confirmContentionTest !== true

    ) {

      return errorResponse(

        "TEST_CONFIRMATION_REQUIRED",

        400

      );

    }


    // ====================================
    // 9. RUN SYNTHETIC CONTENTION TEST
    // ====================================

    const result =

      await runDeliveryContentionTest(env);


    // ====================================
    // 10. SANITIZE TEST RESULTS
    // ====================================

    const allowedTests = [

      "syntheticJobVerified",

      "eligibilityVerified",

      "initialStateVerified",

      "exactlyOneClaimAcquired",

      "exclusiveOwnershipVerified",

      "secondClaimRejected",

      "incorrectTokenRejected",

      "ownershipPreserved",

      "legitimateReleaseSuccessful",

      "finalStateVerified",

      "zeroDeliveryActivity"

    ];

    const tests = {};

    for (const name of allowedTests) {

      tests[name] =

        result.tests?.[name] === true;

    }

    const safeCode =

      typeof result.code === "string" &&

      /^[A-Z0-9_]{1,100}$/.test(result.code)

        ? result.code

        : "CONTENTION_TEST_ERROR";

    const safeQueueId =

      typeof result.queueId === "string" &&

      /^[a-fA-F0-9-]{36}$/.test(result.queueId)

        ? result.queueId

        : null;

    const safeWinner =

      result.winningProcessor === "A" ||

      result.winningProcessor === "B"

        ? result.winningProcessor

        : null;

    const response = {

      success: result.success === true,

      code: safeCode,

      deliveryEnabled: true,

      testMode: true,

      contentionTestExecuted: true,

      startedAt: result.startedAt || null,

      completedAt: result.completedAt || null,

      queueId: safeQueueId,

      processorAClaimed:

        result.processorAClaimed === true,

      processorBClaimed:

        result.processorBClaimed === true,

      winningProcessor: safeWinner,

      tests,

      safelyReleased:

        result.safelyReleased === true,

      manualReviewRequired:

        result.success !== true ||

        result.safelyReleased !== true ||

        result.manualReviewRequired === true,

      deliveryAttempts:

        Number.isInteger(result.deliveryAttempts)

          ? result.deliveryAttempts

          : null,

      emailsSent: 0

    };

    return jsonResponse(

      response,

      response.success ? 200 : 409

    );

  } catch (error) {

    console.error(

      "Delivery contention endpoint error:",

      error?.name || "UnknownError"

    );

    return errorResponse(

      "CONTENTION_PROCESSING_ERROR",

      500

    );

  }

}
