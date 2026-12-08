import { requireTenant } from "../_lib/tenant.js";

import {
  runPreflightSafetyTests
} from "../_lib/email-delivery-preflight-test.js";

import {
  acquireInternalTestLock,
  verifyInternalTestLock,
  releaseInternalTestLock
} from "../_lib/internal-test-lock.js";

const ALLOWED_TENANT =
  "75367c65-ad62-4e1f-8bf5-a270c23b081c";

const SUITE_NAME = "preflight-safety";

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

function failure(
  code,
  status = 400,
  extra = {}
) {
  return jsonResponse({
    success: false,
    code,
    testMode: true,
    preflightTestExecuted: false,
    providerRequestsMade: 0,
    emailsSent: 0,
    ...extra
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

  if (!request.body) {
    return {
      ok: false,
      code: "INVALID_REQUEST_BODY",
      status: 400
    };
  }

  const reader = request.body.getReader();

  const chunks = [];
  let total = 0;
  let raw;

  try {

    while (true) {

      const { done, value } =
        await reader.read();

      if (done) break;

      total += value.byteLength;

      if (total > MAX_REQUEST_LENGTH) {

        try {
          await reader.cancel();
        } catch {}

        return {
          ok: false,
          code: "REQUEST_TOO_LARGE",
          status: 413
        };
      }

      chunks.push(value);
    }

    const bytes = new Uint8Array(total);

    let offset = 0;

    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }

    raw = new TextDecoder(
      "utf-8",
      { fatal: true }
    ).decode(bytes);

  } catch {

    return {
      ok: false,
      code: "INVALID_REQUEST_BODY",
      status: 400
    };

  } finally {

    reader.releaseLock();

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
// INDEPENDENT FIXTURE VERIFICATION
// ========================================

async function existingFixtures(db) {

  const result = await db.prepare(`
    SELECT

      (SELECT COUNT(*) FROM tenants
        WHERE id LIKE 'preflight-test-%'
      ) AS tenants,

      (SELECT COUNT(*) FROM "user"
        WHERE id LIKE 'preflight-test-%'
      ) AS users,

      (SELECT COUNT(*) FROM tenant_members
        WHERE tenant_id LIKE 'preflight-test-%'
        OR user_id LIKE 'preflight-test-%'
      ) AS memberships,

      (SELECT COUNT(*) FROM tenant_subscriptions
        WHERE tenant_id LIKE 'preflight-test-%'
      ) AS subscriptions,

      (SELECT COUNT(*) FROM tenant_email_settings
        WHERE tenant_id LIKE 'preflight-test-%'
      ) AS email_settings,

      (SELECT COUNT(*) FROM tenant_inboxes
        WHERE tenant_id LIKE 'preflight-test-%'
      ) AS inboxes,

      (SELECT COUNT(*) FROM tenant_email_automation_settings
        WHERE tenant_id LIKE 'preflight-test-%'
      ) AS automation_settings,

      (SELECT COUNT(*) FROM leads
        WHERE tenant_id LIKE 'preflight-test-%'
      ) AS leads,

      (SELECT COUNT(*) FROM customer_email_permissions
        WHERE tenant_id LIKE 'preflight-test-%'
      ) AS permissions,

      (SELECT COUNT(*) FROM email_follow_up_sequences
        WHERE tenant_id LIKE 'preflight-test-%'
      ) AS sequences,

      (SELECT COUNT(*) FROM email_delivery_queue
        WHERE tenant_id LIKE 'preflight-test-%'
        OR idempotency_key LIKE 'preflight-test-%'
      ) AS delivery_queue,

      (SELECT COUNT(*) FROM inbox_messages
        WHERE tenant_id LIKE 'preflight-test-%'
      ) AS inbox_messages,

      (SELECT COUNT(*) FROM lead_communications
        WHERE tenant_id LIKE 'preflight-test-%'
      ) AS communications,

      (SELECT COUNT(*) FROM account
        WHERE userId LIKE 'preflight-test-%'
      ) AS accounts,

      (SELECT COUNT(*) FROM session
        WHERE userId LIKE 'preflight-test-%'
      ) AS sessions

  `).first();

  const fields = [
    "tenants",
    "users",
    "memberships",
    "subscriptions",
    "email_settings",
    "inboxes",
    "automation_settings",
    "leads",
    "permissions",
    "sequences",
    "delivery_queue",
    "inbox_messages",
    "communications",
    "accounts",
    "sessions"
  ];

  if (!result) {
    throw new Error(
      "FIXTURE_VERIFICATION_FAILED"
    );
  }

  let total = 0;

  const counts = {};

  for (const field of fields) {

    const count = result[field];

    if (
      !Number.isSafeInteger(count) ||
      count < 0
    ) {
      throw new Error(
        "INVALID_FIXTURE_COUNT"
      );
    }

    counts[field] = count;

    total += count;
  }

  return {
    total,
    counts,
    categoriesChecked: fields.length
  };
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

function sanitizeCount(value) {
  return (
    Number.isSafeInteger(value) &&
    value >= 0
  ) ? value : null;
}

function sanitizeBoolean(value) {
  return typeof value === "boolean"
    ? value
    : null;
}

function sanitizeTimestamp(value) {
  return (
    typeof value === "string" &&
    value.length <= 40 &&
    Number.isFinite(Date.parse(value))
  ) ? value : null;
}

function sanitizeError(value) {
  return value === null
    ? null
    : sanitizeCode(value) ||
      "UNRECOGNIZED_TEST_ERROR";
}

function sanitizeTest(test) {
  return {
    test:
      sanitizeId(test?.test),

    expected:
      sanitizeId(test?.expected),

    expectedCode:
      sanitizeCode(test?.expectedCode),

    startedAt:
      sanitizeTimestamp(test?.startedAt),

    completedAt:
      sanitizeTimestamp(test?.completedAt),

    success:
      sanitizeBoolean(test?.success),

    initialStateVerified:
      sanitizeBoolean(
        test?.initialStateVerified
      ),

    productionDeliveryBlocked:
      sanitizeBoolean(
        test?.productionDeliveryBlocked
      ),

    positiveControlPassed:
      sanitizeBoolean(
        test?.positiveControlPassed
      ),

    scenarioApplied:
      sanitizeBoolean(test?.scenarioApplied),

    preflightCode:
      sanitizeCode(test?.preflightCode),

    authorizationCode:
      sanitizeCode(test?.authorizationCode),

    duplicateAuthorizationCode:
      sanitizeCode(
        test?.duplicateAuthorizationCode
      ),

    expectedOutcomeVerified:
      sanitizeBoolean(
        test?.expectedOutcomeVerified
      ),

    databaseStateVerified:
      sanitizeBoolean(
        test?.databaseStateVerified
      ),

    zeroExternalProviderActivity:
      sanitizeBoolean(
        test?.zeroExternalProviderActivity
      ),

    cleanupSuccessful:
      sanitizeBoolean(
        test?.cleanupSuccessful
      ),

    manualReviewRequired:
      sanitizeBoolean(
        test?.manualReviewRequired
      ),

    simulatedAttempts:
      sanitizeCount(
        test?.simulatedAttempts
      ),

    providerRequestsMade:
      sanitizeCount(
        test?.providerRequestsMade
      ),

    emailsSent:
      sanitizeCount(test?.emailsSent),

    error:
      sanitizeError(test?.error),

    cleanupError:
      test?.cleanupError === undefined
        ? null
        : sanitizeError(test.cleanupError),

    fixture: {
      tenantId:
        sanitizeId(test?.fixture?.tenantId),

      leadId:
        sanitizeId(test?.fixture?.leadId),

      sequenceId:
        sanitizeId(test?.fixture?.sequenceId),

      queueId:
        sanitizeId(test?.fixture?.queueId)
    }
  };
}

function sanitizeReport(report) {
  return {
    success:
      report?.success === true,

    code:
      sanitizeCode(report?.code) ||
      "PREFLIGHT_TEST_UNKNOWN_RESULT",

    version:
      sanitizeCount(report?.version),

    testMode: true,

    preflightTestExecuted: true,

    startedAt:
      sanitizeTimestamp(report?.startedAt),

    completedAt:
      sanitizeTimestamp(report?.completedAt),

    processorEnabled:
      sanitizeBoolean(report?.processorEnabled),

    deliveryEnabled:
      sanitizeBoolean(report?.deliveryEnabled),

    totalTests:
      sanitizeCount(report?.totalTests),

    completedTests:
      sanitizeCount(report?.completedTests),

    passedTests:
      sanitizeCount(report?.passedTests),

    failedTests:
      sanitizeCount(report?.failedTests),

    cleanupFailures:
      sanitizeCount(report?.cleanupFailures),

    simulatedAttempts:
      sanitizeCount(report?.simulatedAttempts),

    manualReviewRequired:
      sanitizeBoolean(
        report?.manualReviewRequired
      ),

    providerRequestsMade:
      sanitizeCount(report?.providerRequestsMade),

    emailsSent:
      sanitizeCount(report?.emailsSent),

    error:
      sanitizeError(report?.error),

    reportedTestCount:
      Array.isArray(report?.tests)
        ? report.tests.length
        : null,

    tests:
      Array.isArray(report?.tests)
        ? report.tests
            .slice(0, 14)
            .map(sanitizeTest)
        : []
  };
}


// ========================================
// COMPLETE SAFETY REPORT VERIFICATION
// ========================================

const EXPECTED_TESTS = new Set([
  "validDeliveryClaim",
  "incorrectClaimToken",
  "expiredDeliveryClaim",
  "cancelledEmail",
  "stoppedSequence",
  "withdrawnConsent",
  "expiredConsent",
  "customerAlreadyReplied",
  "inactiveSubscription",
  "unverifiedSender",
  "removedApprovingOwner",
  "dailyLimitExceeded",
  "duplicateProviderAuthorization",
  "reservedRecipientAddress"
]);

function verifyCompleteReport(result) {

  if (
    result.success !== true ||
    result.code !==
      "PREFLIGHT_SAFETY_TESTS_PASSED" ||
    result.version !== 2 ||
    result.totalTests !== 14 ||
    result.completedTests !== 14 ||
    result.passedTests !== 14 ||
    result.failedTests !== 0 ||
    result.cleanupFailures !== 0 ||
    result.simulatedAttempts !== 2 ||
    result.manualReviewRequired !== false ||
    result.providerRequestsMade !== 0 ||
    result.emailsSent !== 0 ||
    result.processorEnabled !== false ||
    result.deliveryEnabled !== false ||
    result.databaseCleanupVerified !== true ||
    result.safetySwitchesVerified !== true ||
    result.error !== null ||
    result.reportedTestCount !== 14 ||
    !Array.isArray(result.tests) ||
    result.tests.length !== 14
  ) {
    return false;
  }

  const seen = new Set();

  for (const test of result.tests) {

    if (
      !EXPECTED_TESTS.has(test.test) ||
      seen.has(test.test) ||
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

    seen.add(test.test);

    const expectedAttempts = (
      test.test === "validDeliveryClaim" ||
      test.test === "duplicateProviderAuthorization"
    ) ? 1 : 0;

    if (
      test.simulatedAttempts !== expectedAttempts
    ) {
      return false;
    }
  }

  return seen.size === 14;
}


// ========================================
// MAIN API ENDPOINT
// ========================================

export async function onRequest(context) {

  const { request, env } = context;

  let localLockAcquired = false;

  let distributedLockAcquired = false;

  let distributedLockReleased = false;

  let lockAcquisitionAttempted = false;

  let ownerToken = null;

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


    // Require both safety switches disabled.

    if (!switchesDisabled(env)) {
      return failure(
        "AUTOMATION_SWITCHES_MUST_BE_DISABLED",
        409
      );
    }


    // Require database binding.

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


    // Validate explicit confirmation.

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


    // Restrict to the designated workspace.

    if (access.tenantId !== ALLOWED_TENANT) {
      return failure(
        "TEST_TENANT_NOT_ALLOWED",
        403
      );
    }


    // Local Worker isolate protection.

    if (testRunning) {
      return failure(
        "PREFLIGHT_TEST_ALREADY_RUNNING",
        409
      );
    }

    testRunning = true;
    localLockAcquired = true;


    // Acquire the database-backed shared lock
    // before inspecting or creating fixtures.

    lockAcquisitionAttempted = true;

    const lock = await acquireInternalTestLock(
      env,
      SUITE_NAME
    );

    if (
      lock.success !== true ||
      lock.acquired !== true
    ) {

      const code =
        sanitizeCode(lock.code) ||
        "TEST_LOCK_ACQUISITION_ERROR";

      return failure(
        code,
        code === "INTERNAL_TEST_LOCK_HELD"
          ? 409
          : 503,
        {
          distributedSuiteLockImplemented: true,

          distributedLockAcquired: false,

          distributedLockReleased: false,

          manualReviewRequired:
            lock.manualReviewRequired === true
        }
      );
    }

    distributedLockAcquired = true;

    ownerToken = lock.ownerToken;


    // Verify ownership before proceeding.

    const ownershipVerified =
      await verifyInternalTestLock(
        env,
        ownerToken,
        SUITE_NAME
      );

    if (!ownershipVerified) {

      return failure(
        "TEST_LOCK_OWNERSHIP_REJECTED",
        409,
        {
          distributedSuiteLockImplemented: true,
          distributedLockAcquired: true,
          distributedLockReleased: false,
          manualReviewRequired: true
        }
      );
    }


    // Check all 15 fixture categories while
    // holding the distributed lock.

    const remainingBefore =
      await existingFixtures(env.DB);

    if (remainingBefore.total !== 0) {

      return failure(
        "EXISTING_PREFLIGHT_FIXTURES_REQUIRE_REVIEW",
        409,
        {
          manualReviewRequired: true,

          remainingFixtures:
            remainingBefore.total,

          fixtureCounts:
            remainingBefore.counts,

          distributedSuiteLockImplemented: true,

          distributedLockAcquired: true,

          distributedLockReleased: false
        }
      );
    }


    // Final safety and ownership verification
    // immediately before execution.

    if (!switchesDisabled(env)) {

      return failure(
        "AUTOMATION_SWITCHES_MUST_BE_DISABLED",
        409,
        {
          manualReviewRequired: true,
          distributedSuiteLockImplemented: true,
          distributedLockAcquired: true,
          distributedLockReleased: false
        }
      );
    }

    const executionOwnershipVerified =
      await verifyInternalTestLock(
        env,
        ownerToken,
        SUITE_NAME
      );

    if (!executionOwnershipVerified) {

      return failure(
        "TEST_LOCK_OWNERSHIP_REJECTED",
        409,
        {
          manualReviewRequired: true,
          distributedSuiteLockImplemented: true,
          distributedLockAcquired: true,
          distributedLockReleased: false
        }
      );
    }


    // Execute synthetic safety tests.
    // Never provide provider credentials
    // or AI bindings to the test suite.

    const testEnv = Object.freeze({
      DB: env.DB,
      EMAIL_PROCESSOR_ENABLED: "false",
      EMAIL_DELIVERY_ENABLED: "false"
    });

    suiteStarted = true;

    const report = await runPreflightSafetyTests(
      testEnv,
      {
        testMode: true,
        confirmPreflightTest: true,
        tenantId: access.tenantId,
        ownerId: access.user.id
      }
    );


    // Sanitize the report.

    const result = sanitizeReport(report);


    // Independently verify fixture cleanup.

    const remainingAfter =
      await existingFixtures(env.DB);

    result.remainingFixtures =
      remainingAfter.total;

    result.fixtureCounts =
      remainingAfter.counts;

    result.fixtureCategoriesChecked =
      remainingAfter.categoriesChecked;

    result.databaseCleanupVerified =
      remainingAfter.total === 0 &&
      remainingAfter.categoriesChecked === 15;

    result.safetySwitchesVerified =
      switchesDisabled(env);

    result.distributedSuiteLockImplemented =
      true;

    result.distributedLockAcquired =
      true;

    result.distributedLockReleased =
      false;

    result.lockOwnershipVerified =
      await verifyInternalTestLock(
        env,
        ownerToken,
        SUITE_NAME
      );


    // Verify the complete report before
    // permitting distributed lock release.

    result.reportVerified =
      verifyCompleteReport(result);

    const finalSuccess = (
      result.reportVerified === true &&
      result.lockOwnershipVerified === true
    );


    // Preserve the lock after any failed
    // or uncertain execution.

    if (!finalSuccess) {

      result.success = false;

      result.manualReviewRequired = true;

      result.lockCode =
        "TEST_LOCK_RETAINED_FOR_REVIEW";

      if (
        result.code ===
        "PREFLIGHT_SAFETY_TESTS_PASSED"
      ) {
        result.code =
          "FINAL_SAFETY_VERIFICATION_FAILED";
      }

      return jsonResponse(result, 409);
    }


    // Release only after verified completion,
    // verified cleanup and safe execution.

    const release =
      await releaseInternalTestLock(
        env,
        ownerToken,
        SUITE_NAME,
        {
          executionCompleted: true,

          databaseCleanupVerified:
            result.databaseCleanupVerified,

          manualReviewRequired: false
        }
      );

    result.lockCode =
      sanitizeCode(release.code);

    if (
      release.success !== true ||
      release.released !== true
    ) {

      result.success = false;

      result.code =
        "PREFLIGHT_TEST_LOCK_RELEASE_FAILED";

      result.manualReviewRequired = true;

      result.distributedLockReleased = false;

      return jsonResponse(result, 409);
    }

    distributedLockReleased = true;

    result.distributedLockReleased = true;

    result.manualReviewRequired = false;


    // All fourteen tests passed and the
    // distributed lock was safely released.

    return jsonResponse(result, 200);

  } catch {

    // Never expose database errors,
    // credentials or lock ownership tokens.

    console.error(
      "Internal preflight test endpoint failed."
    );

    return jsonResponse({
      success: false,

      code:
        "PREFLIGHT_TEST_ENDPOINT_ERROR",

      testMode: true,

      preflightTestExecuted:
        suiteStarted,

      distributedSuiteLockImplemented:
        true,

      distributedLockAcquired:
        distributedLockAcquired,

      distributedLockReleased:
        distributedLockReleased,

      manualReviewRequired:
        lockAcquisitionAttempted ||
        suiteStarted,

      providerRequestsMade:
        suiteStarted ? null : 0,

      emailsSent:
        suiteStarted ? null : 0

    }, 500);

  } finally {

    // Clear only the local isolate lock.
    // Never automatically release the
    // distributed lock from finally.

    if (localLockAcquired) {
      testRunning = false;
    }

    ownerToken = null;

  }
}
