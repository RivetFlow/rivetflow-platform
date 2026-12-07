import {
  runDeliveryRecoveryTests
} from "../_lib/email-delivery-recovery-test.js";

const TEST_TENANT_ID =
  "75367c65-ad62-4e1f-8bf5-a270c23b081c";

const MAX_REQUEST_SIZE = 4096;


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

function failure(code, status = 400) {

  return jsonResponse({

    success: false,

    code,

    testMode: true,

    recoveryTestExecuted: false,

    emailsSent: 0

  }, status);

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
// AUTHENTICATE RECOVERY REQUEST
// ========================================

async function authenticateRecovery(
  request,
  env
) {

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
    authorization.slice(7);

  if (

    suppliedSecret.length < 32 ||

    suppliedSecret.length > 512 ||

    !/^[\x21-\x7E]+$/.test(suppliedSecret)

  ) {

    return false;

  }

  return secureCompare(

    configuredSecret,

    suppliedSecret

  );

}


// ========================================
// VERIFY AUTOMATION SAFETY SWITCHES
// ========================================

function recoverySafetyEnabled(env) {

  return (

    env?.EMAIL_PROCESSOR_ENABLED === "false" &&

    env?.EMAIL_DELIVERY_ENABLED === "false"

  );

}


// ========================================
// SANITIZE TEST REPORT
// ========================================

function safeId(value) {

  return (

    typeof value === "string" &&

    /^[a-zA-Z0-9_-]{1,128}$/.test(value)

  ) ? value : null;

}

function safeCount(value) {

  return Number.isSafeInteger(value) &&
    value >= 0

    ? value

    : 0;

}

function safeStatus(value) {

  const allowedStatuses = [

    "approved",

    "processing",

    "cancelled",

    "delivery_unknown",

    "failed",

    "pending",

    "generating",

    "awaiting_approval",

    "scheduled",

    "sent"

  ];

  return allowedStatuses.includes(value)

    ? value

    : null;

}

function sanitizeTestResult(result) {

  return {

    name: String(
      result?.name || "unknown"
    ).slice(0, 100),

    queueId: safeId(result?.queueId),

    leadId: safeId(result?.leadId),

    sequenceId: safeId(result?.sequenceId),

    expectedStatus:
      safeStatus(result?.expectedStatus),

    actualStatus:
      safeStatus(result?.actualStatus),

    recoveredRows:
      safeCount(result?.recoveredRows),

    repeatedRecoveryRows:

      result?.repeatedRecoveryRows === null ||
      result?.repeatedRecoveryRows === undefined

        ? null

        : safeCount(
            result.repeatedRecoveryRows
          ),

    fixtureVerified:
      result?.fixtureVerified === true,

    statusVerified:
      result?.statusVerified === true,

    claimStateVerified:
      result?.claimStateVerified === true,

    deliveryEvidencePreserved:
      result?.deliveryEvidencePreserved === true,

    sequenceStatePreserved:
      result?.sequenceStatePreserved === true,

    recoveryMetadataVerified:
      result?.recoveryMetadataVerified === true,

    cleanupSuccessful:
      result?.cleanupSuccessful === true,

    success:
      result?.success === true,

    error: result?.error

      ? "RECOVERY_CASE_FAILED"

      : null,

    emailsSent: 0

  };

}


// ========================================
// MAIN RECOVERY TEST ENDPOINT
// ========================================

export async function onRequest({
  request,
  env
}) {

  let recoveryTestExecuted = false;

  try {


    // ====================================
    // POST REQUESTS ONLY
    // ====================================

    if (request.method !== "POST") {

      return failure(

        "METHOD_NOT_ALLOWED",

        405

      );

    }


    // ====================================
    // REQUIRE VALID AUTHORIZATION
    // ====================================

    const authorized =
      await authenticateRecovery(

        request,

        env

      );

    if (!authorized) {

      return failure(

        "UNAUTHORIZED",

        401

      );

    }


    // ====================================
    // REQUIRE BOTH SWITCHES DISABLED
    // ====================================

    if (!recoverySafetyEnabled(env)) {

      return failure(

        "AUTOMATION_SWITCHES_MUST_BE_DISABLED",

        409

      );

    }


    // ====================================
    // REQUIRE DATABASE BINDING
    // ====================================

    if (!env?.DB) {

      return failure(

        "RECOVERY_TEST_NOT_CONFIGURED",

        503

      );

    }


    // ====================================
    // VALIDATE REQUEST CONTENT TYPE
    // ====================================

    const contentType =

      request.headers.get("Content-Type") || "";

    if (

      contentType.split(";")[0]
        .trim()
        .toLowerCase()

        !== "application/json"

    ) {

      return failure(

        "INVALID_CONTENT_TYPE",

        415

      );

    }


    // ====================================
    // VALIDATE REQUEST BODY
    // ====================================

    let data;

    try {

      const rawBody = await request.text();

      if (rawBody.length > MAX_REQUEST_SIZE) {

        return failure(

          "REQUEST_TOO_LARGE",

          413

        );

      }

      data = JSON.parse(rawBody);

    } catch {

      return failure(

        "INVALID_JSON",

        400

      );

    }

    if (

      !data ||

      typeof data !== "object" ||

      Array.isArray(data)

    ) {

      return failure(

        "INVALID_REQUEST",

        400

      );

    }


    // ====================================
    // BLOCK UNSUPPORTED REQUEST FIELDS
    // ====================================

    const allowedFields = new Set([

      "testMode",

      "confirmRecoveryTest"

    ]);

    if (

      Object.keys(data).some(

        key => !allowedFields.has(key)

      )

    ) {

      return failure(

        "UNSUPPORTED_REQUEST_FIELD",

        400

      );

    }


    // ====================================
    // REQUIRE EXPLICIT TEST CONFIRMATION
    // ====================================

    if (

      data.testMode !== true ||

      data.confirmRecoveryTest !== true

    ) {

      return failure(

        "TEST_CONFIRMATION_REQUIRED",

        400

      );

    }


    // ====================================
    // VERIFY DESIGNATED TEST WORKSPACE
    // ====================================

    const tenant = await env.DB.prepare(`
      SELECT id

      FROM tenants

      WHERE id = ?

      LIMIT 1
    `).bind(

      TEST_TENANT_ID

    ).first();

    if (!tenant?.id) {

      return failure(

        "RECOVERY_TEST_TENANT_NOT_FOUND",

        404

      );

    }


    // ====================================
    // FINAL SAFETY CHECK
    // ====================================

    if (!recoverySafetyEnabled(env)) {

      return failure(

        "AUTOMATION_SWITCHES_MUST_BE_DISABLED",

        409

      );

    }


    // ====================================
    // EXECUTE CONTROLLED RECOVERY TESTS
    // ====================================

    recoveryTestExecuted = true;

    const report =
      await runDeliveryRecoveryTests(

        env,

        TEST_TENANT_ID

      );


    // ====================================
    // SANITIZE RECOVERY REPORT
    // ====================================

    const results = Array.isArray(
      report?.results
    )

      ? report.results
          .slice(0, 9)
          .map(sanitizeTestResult)

      : [];

    const allTestsPassed = (

      report?.success === true &&

      report?.expectedTests === 9 &&

      report?.testsExecuted === 9 &&

      report?.passedTests === 9 &&

      report?.failedTests === 0 &&

      report?.cleanupFailures === 0 &&

      results.length === 9 &&

      results.every(

        result =>

          result.success === true &&

          result.cleanupSuccessful === true

      )

    );


    // ====================================
    // RETURN STRUCTURED TEST RESULTS
    // ====================================

    return jsonResponse({

      success: allTestsPassed,

      code: allTestsPassed

        ? "DELIVERY_RECOVERY_TESTS_PASSED"

        : "DELIVERY_RECOVERY_TESTS_FAILED",

      testMode: true,

      recoveryTestExecuted: true,

      processorEnabled: false,

      deliveryEnabled: false,

      tenantVerified:
        report?.tenantVerified === true,

      startedAt:
        report?.startedAt || null,

      completedAt:
        report?.completedAt || null,

      expectedTests: 9,

      testsExecuted:
        safeCount(report?.testsExecuted),

      passedTests:
        safeCount(report?.passedTests),

      failedTests:
        safeCount(report?.failedTests),

      cleanupFailures:
        safeCount(report?.cleanupFailures),

      manualReviewRequired:
        !allTestsPassed,

      emailsSent: 0,

      results

    }, allTestsPassed ? 200 : 409);

  } catch (error) {

    console.error(

      "Recovery test endpoint failed:",

      error?.name || "UnknownError"

    );

    return jsonResponse({

      success: false,

      code: "RECOVERY_TEST_EXECUTION_ERROR",

      testMode: true,

      recoveryTestExecuted,

      manualReviewRequired:
        recoveryTestExecuted,

      emailsSent: 0

    }, 500);

  }

}
