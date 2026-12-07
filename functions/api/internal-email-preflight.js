import { requireTenant } from "../_lib/tenant.js";

import {
  runPreflightSafetyTests
} from "../_lib/email-delivery-preflight-test.js";

const ALLOWED_TENANT =
  "75367c65-ad62-4e1f-8bf5-a270c23b081c";

const MAX_REQUEST_LENGTH = 4096;

let testRunning = false;


// ========================================
// STANDARD JSON RESPONSE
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
// STANDARD FAILURE RESPONSE
// ========================================

function failure(code, status = 400) {
  return jsonResponse({
    success: false,
    code,
    testMode: true,
    preflightTestExecuted: false,
    providerRequestsMade: 0,
    emailsSent: 0
  }, status);
}


// ========================================
// AUTOMATION SAFETY SWITCHES
// ========================================

function switchesDisabled(env) {
  return (
    env?.EMAIL_PROCESSOR_ENABLED === "false" &&
    env?.EMAIL_DELIVERY_ENABLED === "false"
  );
}


// ========================================
// SECRET VALIDATION
// ========================================

function validSecret(value) {
  return (
    typeof value === "string" &&
    value.length >= 32 &&
    value.length <= 512 &&
    /^[\x21-\x7E]+$/.test(value)
  );
}

async function hashSecret(value) {
  const bytes = new TextEncoder().encode(value);

  const digest = await crypto.subtle.digest(
    "SHA-256",
    bytes
  );

  return new Uint8Array(digest);
}

async function secretsMatch(first, second) {
  if (
    !validSecret(first) ||
    !validSecret(second)
  ) {
    return false;
  }

  const [firstHash, secondHash] =
    await Promise.all([
      hashSecret(first),
      hashSecret(second)
    ]);

  let difference = 0;

  for (let i = 0; i < firstHash.length; i++) {
    difference |= firstHash[i] ^ secondHash[i];
  }

  return difference === 0;
}

async function authorizedRequest(request, env) {
  const configuredSecret =
    env?.EMAIL_DELIVERY_SECRET;

  if (!validSecret(configuredSecret)) {
    return false;
  }

  const authorization =
    request.headers.get("Authorization") || "";

  if (!authorization.startsWith("Bearer ")) {
    return false;
  }

  const suppliedSecret =
    authorization.slice(7);

  return secretsMatch(
    suppliedSecret,
    configuredSecret
  );
}


// ========================================
// SAME-ORIGIN VALIDATION
// ========================================

function sameOrigin(request) {
  const origin = request.headers.get("Origin");

  if (!origin) {
    return false;
  }

  try {
    return origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}


// ========================================
// REQUEST BODY VALIDATION
// ========================================

async function readRequestBody(request) {
  const contentType = (
    request.headers.get("Content-Type") || ""
  ).split(";")[0].trim().toLowerCase();

  if (contentType !== "application/json") {
    return {
      ok: false,
      code: "INVALID_CONTENT_TYPE",
      status: 415
    };
  }

  const contentLength = Number(
    request.headers.get("Content-Length") || 0
  );

  if (contentLength > MAX_REQUEST_LENGTH) {
    return {
      ok: false,
      code: "REQUEST_TOO_LARGE",
      status: 413
    };
  }

  let raw;

  try {
    raw = await request.text();
  } catch {
    return {
      ok: false,
      code: "INVALID_REQUEST_BODY",
      status: 400
    };
  }

  if (
    new TextEncoder().encode(raw).length >
    MAX_REQUEST_LENGTH
  ) {
    return {
      ok: false,
      code: "REQUEST_TOO_LARGE",
      status: 413
    };
  }

  let body;

  try {
    body = JSON.parse(raw);
  } catch {
    return {
      ok: false,
      code: "INVALID_JSON",
      status: 400
    };
  }

  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body)
  ) {
    return {
      ok: false,
      code: "INVALID_REQUEST_BODY",
      status: 400
    };
  }

  const allowedFields = new Set([
    "testMode",
    "confirmPreflightTest"
  ]);

  for (const key of Object.keys(body)) {
    if (!allowedFields.has(key)) {
      return {
        ok: false,
        code: "UNSUPPORTED_REQUEST_FIELD",
        status: 400
      };
    }
  }

  if (
    body.testMode !== true ||
    body.confirmPreflightTest !== true
  ) {
    return {
      ok: false,
      code: "TEST_CONFIRMATION_REQUIRED",
      status: 400
    };
  }

  return {
    ok: true,
    body
  };
}


// ========================================
// CHECK FOR EXISTING TEST FIXTURES
// ========================================

async function existingFixtures(db) {
  const result = await db.prepare(`
    SELECT COUNT(*) AS total
    FROM tenants
    WHERE id LIKE 'preflight-test-%'
  `).first();

  return Number(result?.total || 0);
}


// ========================================
// SANITIZE TEST REPORT
// ========================================

function sanitizeCode(value) {
  if (
    typeof value === "string" &&
    /^[A-Z][A-Z0-9_]{0,149}$/.test(value)
  ) {
    return value;
  }

  return null;
}

function sanitizeId(value) {
  if (
    typeof value === "string" &&
    /^[a-zA-Z0-9_-]{1,128}$/.test(value)
  ) {
    return value;
  }

  return null;
}

function sanitizeTest(test) {
  return {
    test: test.test,
    expected: test.expected,

    startedAt: test.startedAt || null,
    completedAt: test.completedAt || null,

    success: test.success === true,

    initialStateVerified:
      test.initialStateVerified === true,

    positiveControlPassed:
      test.positiveControlPassed === true,

    scenarioApplied:
      test.scenarioApplied === true,

    preflightCode:
      sanitizeCode(test.preflightCode),

    authorizationCode:
      sanitizeCode(test.authorizationCode),

    duplicateAuthorizationCode:
      sanitizeCode(test.duplicateAuthorizationCode),

    expectedOutcomeVerified:
      test.expectedOutcomeVerified === true,

    databaseStateVerified:
      test.databaseStateVerified === true,

    zeroExternalProviderActivity:
      test.zeroExternalProviderActivity === true,

    cleanupSuccessful:
      test.cleanupSuccessful === true,

    manualReviewRequired:
      test.manualReviewRequired === true,

    providerRequestsMade:
      Number(test.providerRequestsMade || 0),

    emailsSent:
      Number(test.emailsSent || 0),

    error:
      sanitizeCode(test.error),

    cleanupError:
      sanitizeCode(test.cleanupError),

    fixture: {
      tenantId:
        sanitizeId(test.fixture?.tenantId),

      leadId:
        sanitizeId(test.fixture?.leadId),

      sequenceId:
        sanitizeId(test.fixture?.sequenceId),

      queueId:
        sanitizeId(test.fixture?.queueId)
    }
  };
}

function sanitizeReport(report) {
  return {
    success: report.success === true,

    code:
      sanitizeCode(report.code) ||
      "PREFLIGHT_TEST_UNKNOWN_RESULT",

    testMode: true,

    preflightTestExecuted: true,

    startedAt:
      report.startedAt || null,

    completedAt:
      report.completedAt || null,

    processorEnabled:
      report.processorEnabled === true,

    deliveryEnabled:
      report.deliveryEnabled === true,

    totalTests:
      Number(report.totalTests || 0),

    completedTests:
      Number(report.completedTests || 0),

    passedTests:
      Number(report.passedTests || 0),

    failedTests:
      Number(report.failedTests || 0),

    cleanupFailures:
      Number(report.cleanupFailures || 0),

    manualReviewRequired:
      report.manualReviewRequired === true,

    providerRequestsMade:
      Number(report.providerRequestsMade || 0),

    emailsSent:
      Number(report.emailsSent || 0),

    error:
      sanitizeCode(report.error),

    tests: Array.isArray(report.tests)
      ? report.tests.map(sanitizeTest)
      : []
  };
}


// ========================================
// MAIN API ENDPOINT
// ========================================

export async function onRequest(context) {
  const { request, env } = context;

  let lockAcquired = false;
  let suiteStarted = false;

  try {

    // POST requests only.

    if (request.method !== "POST") {
      return failure(
        "METHOD_NOT_ALLOWED",
        405
      );
    }


    // Require the existing delivery secret.

    const authorized = await authorizedRequest(
      request,
      env
    );

    if (!authorized) {
      return failure(
        "UNAUTHORIZED",
        401
      );
    }


    // Both real automation switches must
    // remain explicitly disabled.

    if (!switchesDisabled(env)) {
      return failure(
        "AUTOMATION_SWITCHES_MUST_BE_DISABLED",
        409
      );
    }


    // Require the production database binding.

    if (!env?.DB) {
      return failure(
        "DATABASE_UNAVAILABLE",
        503
      );
    }


    // Reject cross-origin requests.

    if (!sameOrigin(request)) {
      return failure(
        "INVALID_ORIGIN",
        403
      );
    }


    // Validate the explicit test confirmation.

    const input = await readRequestBody(request);

    if (!input.ok) {
      return failure(
        input.code,
        input.status
      );
    }


    // Require an authenticated business owner.

    const access = await requireTenant(
      request,
      env
    );

    if (!access?.ok) {
      return failure(
        "AUTHENTICATION_REQUIRED",
        401
      );
    }

    if (
      access.role !== "owner" ||
      !access.user?.id
    ) {
      return failure(
        "OWNER_ACCESS_REQUIRED",
        403
      );
    }


    // Restrict testing to the designated
    // private RivetFlow workspace.

    if (access.tenantId !== ALLOWED_TENANT) {
      return failure(
        "TEST_TENANT_NOT_ALLOWED",
        403
      );
    }


    // Prevent overlapping execution within
    // the current Worker isolate.

    if (testRunning) {
      return failure(
        "PREFLIGHT_TEST_ALREADY_RUNNING",
        409
      );
    }

    testRunning = true;
    lockAcquired = true;


    // Refuse execution if previous synthetic
    // test tenants remain in the database.

    const remainingBefore =
      await existingFixtures(env.DB);

    if (remainingBefore !== 0) {
      return jsonResponse({
        success: false,
        code: "EXISTING_PREFLIGHT_FIXTURES_REQUIRE_REVIEW",
        testMode: true,
        preflightTestExecuted: false,
        manualReviewRequired: true,
        remainingFixtures: remainingBefore,
        providerRequestsMade: 0,
        emailsSent: 0
      }, 409);
    }


    // Recheck the safety switches immediately
    // before executing the test suite.

    if (!switchesDisabled(env)) {
      return failure(
        "AUTOMATION_SWITCHES_MUST_BE_DISABLED",
        409
      );
    }


    // Execute the synthetic safety tests.
    // Tenant and owner identifiers are taken
    // from the authenticated session only.

    suiteStarted = true;

    const report = await runPreflightSafetyTests(
      env,
      {
        testMode: true,
        confirmPreflightTest: true,
        tenantId: access.tenantId,
        ownerId: access.user.id
      }
    );


    // Sanitize the response before returning it.

    const result = sanitizeReport(report);


    // Independently verify that all synthetic
    // test tenants were removed.

    const remainingAfter =
      await existingFixtures(env.DB);

    result.remainingFixtures = remainingAfter;

    result.databaseCleanupVerified =
      remainingAfter === 0;

    result.safetySwitchesVerified =
      switchesDisabled(env);


    // A successful test must satisfy every
    // final safety condition.

    const finalSuccess = (
      result.success === true &&
      result.totalTests === 14 &&
      result.completedTests === 14 &&
      result.passedTests === 14 &&
      result.failedTests === 0 &&
      result.cleanupFailures === 0 &&
      result.manualReviewRequired === false &&
      result.providerRequestsMade === 0 &&
      result.emailsSent === 0 &&
      result.processorEnabled === false &&
      result.deliveryEnabled === false &&
      result.databaseCleanupVerified === true &&
      result.safetySwitchesVerified === true
    );

    if (!finalSuccess) {
      result.success = false;

      if (
        result.code ===
        "PREFLIGHT_SAFETY_TESTS_PASSED"
      ) {
        result.code =
          "FINAL_SAFETY_VERIFICATION_FAILED";
      }

      if (
        remainingAfter !== 0 ||
        !result.safetySwitchesVerified ||
        result.providerRequestsMade !== 0 ||
        result.emailsSent !== 0
      ) {
        result.manualReviewRequired = true;
      }

      return jsonResponse(result, 409);
    }


    // All fourteen tests passed.

    return jsonResponse(result, 200);

  } catch (error) {

    // Do not expose database errors,
    // secrets or internal stack traces.

    console.error(
      "Internal preflight test endpoint failed."
    );

    return jsonResponse({
      success: false,
      code: "PREFLIGHT_TEST_ENDPOINT_ERROR",
      testMode: true,
      preflightTestExecuted: suiteStarted,
      manualReviewRequired: suiteStarted,
      providerRequestsMade: 0,
      emailsSent: 0
    }, 500);

  } finally {

    if (lockAcquired) {
      testRunning = false;
    }

  }
}
