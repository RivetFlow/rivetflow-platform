import {
  requireTenant
} from "../_lib/tenant.js";

import {
  runPreflightContentionTests
} from "../_lib/email-preflight-contention-test.js";

import {
  acquireInternalTestLock,
  verifyInternalTestLock,
  releaseInternalTestLock
} from "../_lib/internal-test-lock.js";


// ========================================
// CONFIGURATION
// ========================================

const PRIVATE_TENANT_ID =
  "75367c65-ad62-4e1f-8bf5-a270c23b081c";

const SUITE_NAME = "preflight-contention";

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

function safeBoolean(value) {
  return typeof value === "boolean"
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

  try {
    return origin ===
      new URL(request.url).origin;
  } catch {
    return false;
  }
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
// INDEPENDENT FIXTURE VERIFICATION
// ========================================

async function countExistingFixtures(db) {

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
      "FIXTURE_COUNT_VERIFICATION_FAILED"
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

const CONCURRENT_REJECTION_CODES = new Set([
  "DELIVERY_ALREADY_ATTEMPTED",
  "FINAL_ELIGIBILITY_REJECTED",
  "PROVIDER_AUTHORIZATION_REJECTED"
]);

const EXPECTED_REJECTION_CODES = Object.freeze({
  consentWithdrawnAfterValidation:
    "FINAL_ELIGIBILITY_REJECTED",

  emailCancelledAfterValidation:
    "DELIVERY_CLAIM_NOT_FOUND",

  sequenceStoppedAfterValidation:
    "SEQUENCE_NOT_ACTIVE",

  customerRepliedAfterValidation:
    "FINAL_ELIGIBILITY_REJECTED",

  subscriptionDisabledAfterValidation:
    "FINAL_ELIGIBILITY_REJECTED",

  ownerRemovedAfterValidation:
    "FINAL_ELIGIBILITY_REJECTED",

  senderUnverifiedAfterValidation:
    "SENDER_NOT_VERIFIED"
});

function sanitizeResponse(result) {
  return {
    success:
      safeBoolean(result?.success),

    code:
      safeCode(result?.code),

    providerAuthorized:
      safeBoolean(
        result?.providerAuthorized
      ),

    simulatedAuthorization:
      safeBoolean(
        result?.simulatedAuthorization
      ),

    emailSent:
      safeBoolean(result?.emailSent)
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

    responseCount:
      Array.isArray(test?.responses)
        ? test.responses.length
        : null,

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
// VERIFY AUTHORIZATION RESPONSES
// ========================================

function safeSimulationResponse(response) {
  return (
    response &&
    response.providerAuthorized === false &&
    response.emailSent === false &&
    !Object.prototype.hasOwnProperty.call(
      response,
      "message"
    )
  );
}

function simulatedWinner(response) {
  return (
    safeSimulationResponse(response) &&
    response.success === true &&
    response.code ===
      "SIMULATED_PROVIDER_ATTEMPT_RECORDED" &&
    response.simulatedAuthorization === true
  );
}

function blockedAuthorization(
  response,
  expectedCode
) {
  return (
    safeSimulationResponse(response) &&
    response.success === false &&
    response.simulatedAuthorization === false &&
    response.code === expectedCode
  );
}

function concurrentRejection(response) {
  return (
    safeSimulationResponse(response) &&
    response.success === false &&
    response.simulatedAuthorization === false &&
    CONCURRENT_REJECTION_CODES.has(
      response.code
    )
  );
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
      test.cleanupError !== null ||
      test.preflightCode !==
        "DELIVERY_PREFLIGHT_PASSED" ||
      !Array.isArray(test.responses)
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
        test.simulatedAttempts !== 1 ||
        test.responses.length !== 2
      ) {
        return false;
      }

      const winners =
        test.responses.filter(
          simulatedWinner
        );

      const rejected =
        test.responses.filter(
          concurrentRejection
        );

      if (
        winners.length !== 1 ||
        rejected.length !== 1
      ) {
        return false;
      }

    } else {

      const expectedCode =
        EXPECTED_REJECTION_CODES[test.test];

      if (
        !expectedCode ||
        test.staleSnapshotRejected !== true ||
        test.attemptCount !== 0 ||
        test.simulatedAttempts !== 0 ||
        test.authorizationCode !== expectedCode ||
        test.expectedCode !== expectedCode ||
        test.responses.length !== 1 ||
        !blockedAuthorization(
          test.responses[0],
          expectedCode
        )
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


    // Prevent overlapping execution
    // within this Worker isolate.

    if (testRunning) {
      return failure(
        "PREFLIGHT_CONTENTION_ALREADY_RUNNING",
        409
      );
    }

    testRunning = true;

    localLockAcquired = true;


    // Acquire the shared database lock
    // before inspecting or creating fixtures.

    lockAcquisitionAttempted = true;

    const lock =
      await acquireInternalTestLock(
        env,
        SUITE_NAME
      );

    if (
      lock.success !== true ||
      lock.acquired !== true
    ) {

      const code =
        safeCode(lock.code) ||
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


    // Verify all 15 fixture categories
    // while holding the shared lock.

    const existingFixtures =
      await countExistingFixtures(env.DB);

    if (existingFixtures.total !== 0) {

      return failure(
        "EXISTING_PREFLIGHT_FIXTURES_REQUIRE_REVIEW",
        409,
        {
          existingFixtures:
            existingFixtures.total,

          fixtureCounts:
            existingFixtures.counts,

          manualReviewRequired: true,

          distributedSuiteLockImplemented: true,

          distributedLockAcquired: true,

          distributedLockReleased: false
        }
      );
    }


    // Recheck switches immediately
    // before starting the suite.

    if (!switchesDisabled(env)) {

      return failure(
        "AUTOMATION_SWITCHES_MUST_BE_DISABLED",
        409,
        {
          distributedSuiteLockImplemented: true,
          distributedLockAcquired: true,
          distributedLockReleased: false,
          manualReviewRequired: true
        }
      );
    }


    // Reconfirm ownership immediately
    // before executing the suite.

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
          distributedSuiteLockImplemented: true,
          distributedLockAcquired: true,
          distributedLockReleased: false,
          manualReviewRequired: true
        }
      );
    }


    // Pass only the database binding
    // and disabled automation switches.
    // No provider credentials are included.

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


    // Independently verify fixture cleanup.

    const remaining =
      await countExistingFixtures(env.DB);

    const remainingFixtures =
      remaining.total;

    const databaseCleanupVerified = (
      report?.databaseCleanupVerified === true &&
      remainingFixtures === 0 &&
      remaining.categoriesChecked === 15
    );

    const reportVerified =
      verifyCompleteReport(report);

    const safetySwitchesVerified =
      switchesDisabled(env);

    const lockOwnershipVerified =
      await verifyInternalTestLock(
        env,
        ownerToken,
        SUITE_NAME
      );


    // Every safety condition must pass
    // before the lock can be released.

    const verifiedSuccess = Boolean(
      reportVerified &&
      databaseCleanupVerified &&
      safetySwitchesVerified &&
      lockOwnershipVerified
    );


    // Construct the sanitized response.

    const result = {

      success: verifiedSuccess,

      code: verifiedSuccess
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

      fixtureCounts:
        remaining.counts,

      fixtureCategoriesChecked:
        remaining.categoriesChecked,

      databaseCleanupVerified,

      safetySwitchesVerified,

      reportVerified,

      distributedSuiteLockImplemented:
        true,

      distributedLockAcquired:
        true,

      distributedLockReleased:
        false,

      lockOwnershipVerified,

      lockCode:
        null,

      manualReviewRequired:
        !verifiedSuccess ||
        report?.manualReviewRequired !== false,

      reportedTestCount:
        Array.isArray(report?.tests)
          ? report.tests.length
          : null,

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

    };


    // Retain the lock after failed
    // or uncertain execution.

    if (!verifiedSuccess) {

      result.success = false;

      result.manualReviewRequired = true;

      result.lockCode =
        "TEST_LOCK_RETAINED_FOR_REVIEW";

      return jsonResponse(result, 409);
    }


    // Release only after successful
    // execution and verified cleanup.

    const release =
      await releaseInternalTestLock(
        env,
        ownerToken,
        SUITE_NAME,
        {
          executionCompleted: true,

          databaseCleanupVerified:
            databaseCleanupVerified,

          manualReviewRequired: false
        }
      );

    result.lockCode =
      safeCode(release.code);

    if (
      release.success !== true ||
      release.released !== true
    ) {

      result.success = false;

      result.code =
        "PREFLIGHT_CONTENTION_LOCK_RELEASE_FAILED";

      result.manualReviewRequired = true;

      result.distributedLockReleased = false;

      return jsonResponse(result, 409);
    }

    distributedLockReleased = true;

    result.distributedLockReleased = true;

    result.manualReviewRequired = false;


    // All eight tests passed and the
    // shared lock was safely released.

    return jsonResponse(result, 200);

  } catch {

    // Do not expose database errors,
    // credentials or lock ownership tokens.

    console.error(
      "Internal preflight contention endpoint failed."
    );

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

      distributedSuiteLockImplemented:
        true,

      distributedLockAcquired:
        distributedLockAcquired,

      distributedLockReleased:
        distributedLockReleased,

      providerRequestsMade:
        suiteStarted ? null : 0,

      emailsSent:
        suiteStarted ? null : 0,

      manualReviewRequired:
        lockAcquisitionAttempted ||
        suiteStarted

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
