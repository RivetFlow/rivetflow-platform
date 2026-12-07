
import {
  requireTenant
} from "../_lib/tenant.js";

import {
  runPreflightContentionTests
} from "../_lib/email-preflight-contention-test.js";


// ========================================
// CONFIGURATION
// ========================================

const PRIVATE_TENANT_ID =
  "75367c65-ad62-4e1f-8bf5-a270c23b081c";

const EXPECTED_TEST_COUNT = 8;
const MAX_REQUEST_BYTES = 4096;

let testRunning = false;


// ========================================
// RESPONSE HELPERS
// ========================================

function jsonResponse(data, status = 200) {
  return Response.json(data, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "X-Frame-Options": "DENY"
    }
  });
}

function failure(
  code,
  status,
  extra = {}
) {
  return jsonResponse({
    success: false,
    code,
    testMode: true,
    contentionTestExecuted: false,
    providerRequestsMade: 0,
    emailsSent: 0,
    ...extra
  }, status);
}

function switchesDisabled(env) {
  return (
    env?.EMAIL_PROCESSOR_ENABLED === "false" &&
    env?.EMAIL_DELIVERY_ENABLED === "false"
  );
}

function safeCode(value) {
  return (
    typeof value === "string" &&
    /^[A-Z][A-Z0-9_]{0,149}$/.test(value)
  )
    ? value
    : null;
}

function safeId(value) {
  return (
    typeof value === "string" &&
    /^[a-zA-Z0-9_-]{1,128}$/.test(value)
  )
    ? value
    : null;
}

function safeCount(value) {
  return (
    Number.isSafeInteger(value) &&
    value >= 0
  )
    ? value
    : null;
}

function safeTimestamp(value) {
  return (
    typeof value === "string" &&
    value.length <= 40 &&
    Number.isFinite(Date.parse(value))
  )
    ? value
    : null;
}


// ========================================
// SECRET AUTHENTICATION
// ========================================

function validSecret(value) {
  return (
    typeof value === "string" &&
    /^[\x21-\x7E]{32,512}$/.test(value)
  );
}

async function secureEqual(first, second) {
  if (
    !validSecret(first) ||
    !validSecret(second)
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

  for (
    let i = 0;
    i < firstHash.length;
    i++
  ) {
    difference |=
      firstHash[i] ^ secondHash[i];
  }

  return difference === 0;
}

async function authorized(request, env) {
  const configuredSecret =
    env?.EMAIL_DELIVERY_SECRET;

  if (!validSecret(configuredSecret)) {
    return false;
  }

  const authorization =
    request.headers.get("Authorization") || "";

  const match = authorization.match(
    /^Bearer ([\x21-\x7E]{32,512})$/
  );

  if (!match) {
    return false;
  }

  return secureEqual(
    match[1],
    configuredSecret
  );
}


// ========================================
// REQUEST VALIDATION
// ========================================

function sameOrigin(request) {
  const origin =
    request.headers.get("Origin");

  if (!origin) {
    return false;
  }

  return origin ===
    new URL(request.url).origin;
}

function validContentType(request) {
  const contentType =
    request.headers.get("Content-Type") || "";

  return (
    contentType
      .split(";")[0]
      .trim()
      .toLowerCase() === "application/json"
  );
}

async function readRequestBody(request) {
  const declaredLength =
    request.headers.get("Content-Length");

  if (
    declaredLength !== null &&
    Number(declaredLength) > MAX_REQUEST_BYTES
  ) {
    return {
      ok: false,
      code: "REQUEST_TOO_LARGE",
      status: 413
    };
  }

  if (!request.body) {
    return {
      ok: false,
      code: "INVALID_JSON",
      status: 400
    };
  }

  const reader = request.body.getReader();

  const chunks = [];
  let totalBytes = 0;

  try {

    while (true) {

      const { done, value } =
        await reader.read();

      if (done) {
        break;
      }

      totalBytes += value.byteLength;

      if (totalBytes > MAX_REQUEST_BYTES) {

        await reader.cancel();

        return {
          ok: false,
          code: "REQUEST_TOO_LARGE",
          status: 413
        };
      }

      chunks.push(value);
    }

    const bytes = new Uint8Array(totalBytes);

    let offset = 0;

    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }

    const raw = new TextDecoder(
      "utf-8",
      { fatal: true }
    ).decode(bytes);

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
      "confirmContentionTest"
    ]);

    if (
      Object.keys(body).some(
        key => !allowedFields.has(key)
      )
    ) {
      return {
        ok: false,
        code: "UNSUPPORTED_REQUEST_FIELD",
        status: 400
      };
    }

    if (
      body.testMode !== true ||
      body.confirmContentionTest !== true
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

  } catch {

    return {
      ok: false,
      code: "INVALID_JSON",
      status: 400
    };

  } finally {

    reader.releaseLock();

  }
}


// ========================================
// EXISTING FIXTURE CHECK
// ========================================

async function countExistingFixtures(db) {
  const result = await db.prepare(`
    SELECT
      (
        SELECT COUNT(*)
        FROM tenants
        WHERE id LIKE 'preflight-test-%'
      ) +
      (
        SELECT COUNT(*)
        FROM "user"
        WHERE id LIKE 'preflight-test-%'
      ) +
      (
        SELECT COUNT(*)
        FROM email_delivery_queue
        WHERE idempotency_key
          LIKE 'preflight-test-%'
      ) AS total
  `).first();

  const total = Number(result?.total);

  if (
    !Number.isSafeInteger(total) ||
    total < 0
  ) {
    throw new Error(
      "FIXTURE_COUNT_VERIFICATION_FAILED"
    );
  }

  return total;
}


// ========================================
// REPORT SANITIZATION
// ========================================

const ALLOWED_TEST_NAMES = new Set([
  "concurrentAuthorization",
  "consentWithdrawnAfterValidation",
  "emailCancelledAfterValidation",
  "sequenceStoppedAfterValidation",
  "customerRepliedAfterValidation",
  "subscriptionDisabledAfterValidation",
  "ownerRemovedAfterValidation",
  "senderUnverifiedAfterValidation"
]);

function sanitizeResponse(result) {
  return {
    success: result?.success === true,

    code: safeCode(result?.code),

    providerAuthorized:
      result?.providerAuthorized === true,

    simulatedAuthorization:
      result?.simulatedAuthorization === true,

    emailSent:
      result?.emailSent === true
  };
}

function sanitizeTest(test) {
  return {

    test: ALLOWED_TEST_NAMES.has(test?.test)
      ? test.test
      : null,

    success:
      test?.success === true,

    startedAt:
      safeTimestamp(test?.startedAt),

    completedAt:
      safeTimestamp(test?.completedAt),

    initialStateVerified:
      test?.initialStateVerified === true,

    productionDeliveryBlocked:
      test?.productionDeliveryBlocked === true,

    positiveControlPassed:
      test?.positiveControlPassed === true,

    scenarioApplied:
      test?.scenarioApplied === true,

    exactlyOneWinner:
      test?.exactlyOneWinner === true,

    singleAttemptVerified:
      test?.singleAttemptVerified === true,

    retryRejected:
      test?.retryRejected === true,

    staleSnapshotRejected:
      test?.staleSnapshotRejected === true,

    expectedOutcomeVerified:
      test?.expectedOutcomeVerified === true,

    databaseStateVerified:
      test?.databaseStateVerified === true,

    zeroExternalProviderActivity:
      test?.zeroExternalProviderActivity === true,

    cleanupSuccessful:
      test?.cleanupSuccessful === true,

    manualReviewRequired:
      test?.manualReviewRequired !== false,

    concurrentRequests:
      safeCount(test?.concurrentRequests),

    successfulAuthorizations:
      safeCount(test?.successfulAuthorizations),

    rejectedAuthorizations:
      safeCount(test?.rejectedAuthorizations),

    attemptCount:
      safeCount(test?.attemptCount),

    simulatedAttempts:
      safeCount(test?.simulatedAttempts),

    providerRequestsMade:
      safeCount(test?.providerRequestsMade),

    emailsSent:
      safeCount(test?.emailsSent),

    preflightCode:
      safeCode(test?.preflightCode),

    authorizationCode:
      safeCode(test?.authorizationCode),

    retryCode:
      safeCode(test?.retryCode),

    expectedCode:
      safeCode(test?.expectedCode),

    responses:
      Array.isArray(test?.responses)
        ? test.responses
            .slice(0, 3)
            .map(sanitizeResponse)
        : [],

    error:
      test?.error == null
        ? null
        : safeCode(test.error) ||
          "UNRECOGNIZED_TEST_ERROR",

    cleanupError:
      test?.cleanupError == null
        ? null
        : safeCode(test.cleanupError) ||
          "UNRECOGNIZED_CLEANUP_ERROR",

    fixture: {
      tenantId:
        safeId(test?.fixture?.tenantId),

      leadId:
        safeId(test?.fixture?.leadId),

      sequenceId:
        safeId(test?.fixture?.sequenceId),

      queueId:
        safeId(test?.fixture?.queueId)
    }

  };
}


// ========================================
// VERIFY COMPLETE TEST REPORT
// ========================================

function verifyCompleteReport(report) {
  if (
    !report ||
    report.success !== true ||
    report.code !==
      "PREFLIGHT_CONTENTION_TESTS_PASSED" ||
    report.version !== 1 ||
    report.testMode !== true ||
    report.totalTests !== EXPECTED_TEST_COUNT ||
    report.completedTests !== EXPECTED_TEST_COUNT ||
    report.passedTests !== EXPECTED_TEST_COUNT ||
    report.failedTests !== 0 ||
    report.cleanupFailures !== 0 ||
    report.simulatedAttempts !== 1 ||
    report.providerRequestsMade !== 0 ||
    report.emailsSent !== 0 ||
    report.processorEnabled !== false ||
    report.deliveryEnabled !== false ||
    report.databaseCleanupVerified !== true ||
    report.safetySwitchesVerified !== true ||
    report.manualReviewRequired !== false ||
    report.error !== null ||
    !Array.isArray(report.tests) ||
    report.tests.length !== EXPECTED_TEST_COUNT
  ) {
    return false;
  }

  const names = new Set();

  for (const test of report.tests) {

    if (
      !ALLOWED_TEST_NAMES.has(test?.test) ||
      names.has(test.test)
    ) {
      return false;
    }

    names.add(test.test);

    if (
      test.success !== true ||
      test.initialStateVerified !== true ||
      test.productionDeliveryBlocked !== true ||
      test.positiveControlPassed !== true ||
      test.scenarioApplied !== true ||
      test.expectedOutcomeVerified !== true ||
      test.databaseStateVerified !== true ||
      test.zeroExternalProviderActivity !== true ||
      test.cleanupSuccessful !== true ||
      test.manualReviewRequired !== false ||
      test.providerRequestsMade !== 0 ||
      test.emailsSent !== 0 ||
      test.error !== null ||
      test.cleanupError !== null
    ) {
      return false;
    }

    if (
      test.test === "concurrentAuthorization"
    ) {

      if (
        test.concurrentRequests !== 2 ||
        test.successfulAuthorizations !== 1 ||
        test.rejectedAuthorizations !== 1 ||
        test.exactlyOneWinner !== true ||
        test.singleAttemptVerified !== true ||
        test.retryRejected !== true ||
        test.retryCode !==
          "DELIVERY_ALREADY_ATTEMPTED" ||
        test.attemptCount !== 1 ||
        test.simulatedAttempts !== 1
      ) {
        return false;
      }

    } else {

      if (
        test.staleSnapshotRejected !== true ||
        test.attemptCount !== 0 ||
        test.simulatedAttempts !== 0 ||
        test.authorizationCode !==
          test.expectedCode
      ) {
        return false;
      }

    }

  }

  return names.size === EXPECTED_TEST_COUNT;
}


// ========================================
// MAIN INTERNAL ENDPOINT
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

    if (!(await authorized(request, env))) {
      return failure(
        "UNAUTHORIZED",
        401
      );
    }

    // Both automation switches must
    // explicitly remain disabled.

    if (!switchesDisabled(env)) {
      return failure(
        "AUTOMATION_SWITCHES_MUST_BE_DISABLED",
        409
      );
    }

    if (!env?.DB) {
      return failure(
        "DATABASE_UNAVAILABLE",
        503
      );
    }

    // Restrict execution to same-origin
    // requests from the private platform.

    if (!sameOrigin(request)) {
      return failure(
        "ORIGIN_NOT_ALLOWED",
        403
      );
    }

    if (!validContentType(request)) {
      return failure(
        "INVALID_CONTENT_TYPE",
        415
      );
    }

    const parsed =
      await readRequestBody(request);

    if (!parsed.ok) {
      return failure(
        parsed.code,
        parsed.status
      );
    }

    // Require an authenticated owner.

    const access =
      await requireTenant(request, env);

    if (!access?.ok) {
      return failure(
        "AUTHENTICATION_REQUIRED",
        401
      );
    }

    if (
      access.role !== "owner" ||
      !access.user?.id ||
      access.tenantId !== PRIVATE_TENANT_ID
    ) {
      return failure(
        "PRIVATE_WORKSPACE_OWNER_REQUIRED",
        403
      );
    }

    // Prevent overlapping executions
    // inside this Worker isolate.

    if (testRunning) {
      return failure(
        "PREFLIGHT_CONTENTION_ALREADY_RUNNING",
        409
      );
    }

    testRunning = true;
    lockAcquired = true;

    // Refuse execution if any previous
    // preflight fixtures remain.

    const existingFixtures =
      await countExistingFixtures(env.DB);

    if (existingFixtures !== 0) {
      return failure(
        "EXISTING_PREFLIGHT_FIXTURES_REQUIRE_REVIEW",
        409,
        {
          existingFixtures,
          manualReviewRequired: true
        }
      );
    }

    // Recheck switches immediately
    // before starting the suite.

    if (!switchesDisabled(env)) {
      return failure(
        "AUTOMATION_SWITCHES_MUST_BE_DISABLED",
        409
      );
    }

    // Pass only the database binding
    // and disabled automation switches.
    // No provider secrets are included.

    const restrictedEnv = Object.freeze({
      DB: env.DB,
      EMAIL_PROCESSOR_ENABLED: "false",
      EMAIL_DELIVERY_ENABLED: "false"
    });

    suiteStarted = true;

    const report =
      await runPreflightContentionTests(
        restrictedEnv,
        {
          testMode: true,
          confirmContentionTest: true,
          tenantId: access.tenantId,
          ownerId: access.user.id
        }
      );

    // Independently check fixture cleanup
    // after the suite has finished.

    const remainingFixtures =
      await countExistingFixtures(env.DB);

    const reportVerified =
      verifyCompleteReport(report);

    const safetySwitchesVerified =
      switchesDisabled(env);

    const success = Boolean(
      reportVerified &&
      remainingFixtures === 0 &&
      safetySwitchesVerified
    );

    return jsonResponse({

      success,

      code: success
        ? "PREFLIGHT_CONTENTION_TESTS_PASSED"
        : "PREFLIGHT_CONTENTION_TESTS_FAILED",

      suiteCode:
        safeCode(report?.code),

      version:
        safeCount(report?.version),

      testMode: true,

      contentionTestExecuted: true,

      startedAt:
        safeTimestamp(report?.startedAt),

      completedAt:
        safeTimestamp(report?.completedAt),

      processorEnabled:
        env.EMAIL_PROCESSOR_ENABLED === "true",

      deliveryEnabled:
        env.EMAIL_DELIVERY_ENABLED === "true",

      totalTests:
        safeCount(report?.totalTests),

      completedTests:
        safeCount(report?.completedTests),

      passedTests:
        safeCount(report?.passedTests),

      failedTests:
        safeCount(report?.failedTests),

      cleanupFailures:
        safeCount(report?.cleanupFailures),

      simulatedAttempts:
        safeCount(report?.simulatedAttempts),

      providerRequestsMade:
        safeCount(report?.providerRequestsMade),

      emailsSent:
        safeCount(report?.emailsSent),

      remainingFixtures,

      databaseCleanupVerified:
        report?.databaseCleanupVerified === true &&
        remainingFixtures === 0,

      safetySwitchesVerified,

      reportVerified,

      distributedSuiteLockImplemented: false,

      manualReviewRequired:
        !success ||
        report?.manualReviewRequired !== false,

      tests:
        Array.isArray(report?.tests)
          ? report.tests
              .slice(0, EXPECTED_TEST_COUNT)
              .map(sanitizeTest)
          : [],

      error:
        report?.error == null
          ? null
          : safeCode(report.error) ||
            "UNRECOGNIZED_SUITE_ERROR"

    }, success ? 200 : 409);

  } catch {

    // Do not expose database errors,
    // credentials or internal stack traces.

    return jsonResponse({

      success: false,

      code:
        "PREFLIGHT_CONTENTION_ENDPOINT_ERROR",

      testMode: true,

      contentionTestExecuted:
        suiteStarted,

      processorEnabled:
        env?.EMAIL_PROCESSOR_ENABLED === "true",

      deliveryEnabled:
        env?.EMAIL_DELIVERY_ENABLED === "true",

      providerRequestsMade:
        suiteStarted ? null : 0,

      emailsSent:
        suiteStarted ? null : 0,

      manualReviewRequired:
        suiteStarted

    }, 500);

  } finally {

    if (lockAcquired) {
      testRunning = false;
    }

  }
}
