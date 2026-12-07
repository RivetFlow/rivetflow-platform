import {
  requireTenant
} from "../_lib/tenant.js";

import {
  onRequest as approvalRequest
} from "./email-automation-approval.js";

import {
  claimDeliveryJob
} from "../_lib/email-automation-delivery.js";

import {
  cancellationTestingEnabled,
  getCancellationTestCases,
  createCancellationFixture,
  readCancellationFixture,
  verifyCancellationFixture,
  cleanupCancellationFixture
} from "../_lib/email-cancellation-test.js";

const TEST_TENANT_ID =
  "75367c65-ad62-4e1f-8bf5-a270c23b081c";


// ========================================
// SECURE RESPONSE HELPERS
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
    cancellationTestExecuted: false,
    emailsSent: 0
  }, status);

}


// ========================================
// SECRET AUTHENTICATION
// ========================================

function validSecret(value) {

  return (
    typeof value === "string" &&
    value.length >= 32 &&
    value.length <= 512 &&
    /^[\x21-\x7E]+$/.test(value)
  );

}

async function secureCompare(a, b) {

  const encoder = new TextEncoder();

  const first = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      encoder.encode(a)
    )
  );

  const second = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      encoder.encode(b)
    )
  );

  let difference = 0;

  for (let i = 0; i < first.length; i++) {

    difference |= first[i] ^ second[i];

  }

  return difference === 0;

}

async function authenticate(request, env) {

  const configured =
    env.EMAIL_DELIVERY_SECRET;

  if (!validSecret(configured)) {

    return false;

  }

  const authorization =
    request.headers.get("Authorization") || "";

  if (!authorization.startsWith("Bearer ")) {

    return false;

  }

  const supplied =
    authorization.slice(7);

  if (!validSecret(supplied)) {

    return false;

  }

  return secureCompare(
    configured,
    supplied
  );

}


// ========================================
// SAME ORIGIN PROTECTION
// ========================================

function validOrigin(request) {

  const origin =
    request.headers.get("Origin");

  if (!origin) {

    return false;

  }

  try {

    return (
      new URL(origin).origin ===
      new URL(request.url).origin
    );

  } catch {

    return false;

  }

}


// ========================================
// CALL REAL APPROVAL API
// ========================================

async function cancelThroughApprovalAPI(
  request,
  env,
  queueId
) {

  const url = new URL(
    "/api/email-automation-approval",
    request.url
  );

  const headers = new Headers({

    "Content-Type": "application/json",

    "Origin": url.origin

  });

  const cookie =
    request.headers.get("Cookie");

  if (cookie) {

    headers.set("Cookie", cookie);

  }

  const internalRequest = new Request(
    url.toString(),
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        action: "cancel",
        queueId
      })
    }
  );

  const response =
    await approvalRequest({
      request: internalRequest,
      env
    });

  let data;

  try {

    data = await response.json();

  } catch {

    data = {};

  }

  return {

    httpStatus: response.status,

    success: data.success === true,

    code:
      typeof data.code === "string"
        ? data.code
        : null,

    status:
      typeof data.status === "string"
        ? data.status
        : null,

    sequenceStopped:
      data.sequenceStopped === true,

    reconciliationRequired:
      data.reconciliationRequired === true,

    cancelledEmails:
      Number(data.cancelledEmails || 0),

    emailSent:
      data.emailSent === true
        ? true
        : data.emailSent === false
          ? false
          : null

  };

}


// ========================================
// VERIFY INITIAL SYNTHETIC STATE
// ========================================

function initialStateValid(
  fixture,
  rows
) {

  const current = rows.find(
    row => row.id === fixture.queueId
  );

  if (!current) {

    return false;

  }

  return Boolean(

    current.tenant_id === fixture.tenantId &&

    current.lead_id === fixture.leadId &&

    current.sequence_id === fixture.sequenceId &&

    current.recipient_email ===
      fixture.recipientEmail &&

    current.status === fixture.initialStatus &&

    current.sequence_status === "active" &&

    current.current_step === 0 &&

    current.attempt_count ===
      fixture.attemptCount &&

    current.delivery_claim_token ===
      fixture.deliveryClaimToken &&

    current.processing_started_at ===
      fixture.processingStartedAt &&

    current.provider_request_started_at ===
      fixture.providerRequestStartedAt &&

    current.delivery_unknown_at ===
      fixture.deliveryUnknownAt &&

    current.provider_message_id === null &&

    current.communication_id === null &&

    current.sent_at === null &&

    rows.length === (
      fixture.futureQueueId ? 2 : 1
    )

  );

}


// ========================================
// VERIFY CANCELLATION RESPONSE
// ========================================

function cancellationResponseValid(
  testCase,
  response
) {

  if (

    response.httpStatus !== 200 ||

    !response.success ||

    !response.sequenceStopped

  ) {

    return false;

  }

  if (
    testCase.expectedStatus === "cancelled"
  ) {

    return (

      response.code === "EMAIL_CANCELLED" &&

      response.status === "cancelled" &&

      response.emailSent === false &&

      response.reconciliationRequired === false &&

      response.cancelledEmails === (
        testCase.futureEmail ? 2 : 1
      )

    );

  }

  return (

    response.code ===
      "SEQUENCE_STOPPED_DELIVERY_UNCERTAIN" &&

    response.status ===
      testCase.expectedStatus &&

    response.reconciliationRequired === true &&

    response.emailSent === null &&

    response.cancelledEmails === 0

  );

}


// ========================================
// EXECUTE ONE CANCELLATION TEST
// ========================================

async function runCancellationCase(
  request,
  env,
  tenant,
  testCase
) {

  let fixture = null;

  const result = {

    name: testCase.name,

    success: false,

    expectedStatus:
      testCase.expectedStatus,

    actualStatus: null,

    initialStateVerified: false,

    apiResponseVerified: false,

    databaseStateVerified: false,

    duplicateCancellationVerified: null,

    reclaimRejected: null,

    cleanupSuccessful: false,

    emailsSent: 0,

    error: null

  };

  try {

    if (!cancellationTestingEnabled(env)) {

      throw new Error(
        "AUTOMATION_SWITCHES_MUST_BE_DISABLED"
      );

    }

    fixture =
      await createCancellationFixture(
        env,
        tenant.tenantId,
        tenant.user.id,
        testCase.name
      );

    result.queueId =
      fixture.queueId;

    result.leadId =
      fixture.leadId;

    result.sequenceId =
      fixture.sequenceId;

    const before =
      await readCancellationFixture(
        env,
        fixture
      );

    result.initialStateVerified =
      initialStateValid(
        fixture,
        before
      );

    if (!result.initialStateVerified) {

      throw new Error(
        "INITIAL_FIXTURE_STATE_INVALID"
      );

    }

    const originalJob = before.find(
      row => row.id === fixture.queueId
    );


    // ====================================
    // EXECUTE AUTHENTICATED CANCELLATION
    // ====================================

    const response =
      await cancelThroughApprovalAPI(
        request,
        env,
        fixture.queueId
      );

    result.response = response;

    result.apiResponseVerified =
      cancellationResponseValid(
        testCase,
        response
      );

    if (!result.apiResponseVerified) {

      throw new Error(
        "CANCELLATION_RESPONSE_INVALID"
      );

    }


    // ====================================
    // VERIFY DATABASE STATE
    // ====================================

    const verification =
      await verifyCancellationFixture(
        env,
        fixture
      );

    result.verification =
      verification;

    result.actualStatus =
      verification.actualStatus;

    result.databaseStateVerified =
      verification.success === true;

    if (!result.databaseStateVerified) {

      throw new Error(
        "CANCELLATION_DATABASE_STATE_INVALID"
      );

    }


    // ====================================
    // DUPLICATE CANCELLATION TEST
    // ====================================

    if (testCase.repeatCancellation) {

      const stateBeforeRepeat =
        await readCancellationFixture(
          env,
          fixture
        );

      const repeated =
        await cancelThroughApprovalAPI(
          request,
          env,
          fixture.queueId
        );

      const stateAfterRepeat =
        await readCancellationFixture(
          env,
          fixture
        );

      result.repeatResponse =
        repeated;

      result.duplicateCancellationVerified =

        repeated.httpStatus === 200 &&

        repeated.success === true &&

        repeated.code ===
          "ALREADY_CANCELLED" &&

        repeated.status === "cancelled" &&

        repeated.sequenceStopped === true &&

        repeated.cancelledEmails === 0 &&

        repeated.emailSent === false &&

        JSON.stringify(stateBeforeRepeat) ===
          JSON.stringify(stateAfterRepeat);

      if (!result.duplicateCancellationVerified) {

        throw new Error(
          "DUPLICATE_CANCELLATION_FAILED"
        );

      }

    }


    // ====================================
    // RECLAIM CANCELLED EMAIL TEST
    // ====================================

    if (testCase.testReclaim) {

      const claimed =
        await claimDeliveryJob(
          env.DB,
          originalJob,
          crypto.randomUUID()
        );

      const afterReclaim =
        await verifyCancellationFixture(
          env,
          fixture
        );

      result.reclaimRejected =

        claimed === false &&

        afterReclaim.success === true;

      if (!result.reclaimRejected) {

        throw new Error(
          "CANCELLED_EMAIL_RECLAIM_FAILED"
        );

      }

    }

  } catch (error) {

    result.error =
      String(
        error?.message ||
        "CANCELLATION_CASE_FAILED"
      ).slice(0, 250);

  } finally {

    if (fixture) {

      try {

        const cleanup =
          await cleanupCancellationFixture(
            env,
            fixture
          );

        result.cleanupSuccessful =
          cleanup.success === true;

        result.cleanupCode =
          cleanup.code;

      } catch {

        result.cleanupSuccessful = false;

        result.cleanupCode =
          "FIXTURE_CLEANUP_FAILED";

      }

    }

  }

  result.success =

    result.initialStateVerified &&

    result.apiResponseVerified &&

    result.databaseStateVerified &&

    result.cleanupSuccessful &&

    result.duplicateCancellationVerified !== false &&

    result.reclaimRejected !== false &&

    result.error === null;

  return result;

}


// ========================================
// RUN CANCELLATION TEST SUITE
// ========================================

async function runCancellationSuite(
  request,
  env,
  tenant
) {

  const startedAt =
    new Date().toISOString();

  const testCases =
    getCancellationTestCases();

  const results = [];

  // Cross-tenant testing requires a separate
  // verified tenant identity. Do not simulate
  // a successful isolation test.

  const executableCases =
    testCases.filter(
      item => !item.crossTenant
    );

  for (const testCase of executableCases) {

    if (!cancellationTestingEnabled(env)) {

      break;

    }

    const result =
      await runCancellationCase(
        request,
        env,
        tenant,
        testCase
      );

    results.push(result);

    // Stop immediately after any failure.

    if (!result.success) {

      break;

    }

  }

  const passedTests =
    results.filter(
      item => item.success
    ).length;

  const failedTests =
    results.filter(
      item => !item.success
    ).length;

  const cleanupFailures =
    results.filter(
      item => !item.cleanupSuccessful
    ).length;

  const success =

    results.length === executableCases.length &&

    passedTests === executableCases.length &&

    failedTests === 0 &&

    cleanupFailures === 0;

  return {

    success,

    code: success

      ? "CANCELLATION_TESTS_PASSED"

      : "CANCELLATION_TESTS_FAILED",

    testMode: true,

    cancellationTestExecuted: true,

    processorEnabled: false,

    deliveryEnabled: false,

    tenantVerified: true,

    startedAt,

    completedAt:
      new Date().toISOString(),

    expectedTests:
      executableCases.length,

    totalPlannedTests:
      testCases.length,

    testsExecuted:
      results.length,

    passedTests,

    failedTests,

    cleanupFailures,

    deferredTests: [
      {
        name: "crossTenantCancellation",
        status: "NOT_TESTED",
        reason:
          "Requires an independently verified second tenant."
      }
    ],

    manualReviewRequired:
      !success,

    emailsSent: 0,

    results

  };

}


// ========================================
// MAIN SECURE ENDPOINT
// ========================================

export async function onRequest({
  request,
  env
}) {

  let executionStarted = false;

  try {

    if (request.method !== "POST") {

      return failure(
        "METHOD_NOT_ALLOWED",
        405
      );

    }

    if (
      !await authenticate(request, env)
    ) {

      return failure(
        "UNAUTHORIZED",
        401
      );

    }

    if (!cancellationTestingEnabled(env)) {

      return failure(
        "AUTOMATION_SWITCHES_MUST_BE_DISABLED",
        409
      );

    }

    if (!env.DB) {

      return failure(
        "DATABASE_UNAVAILABLE",
        503
      );

    }

    if (!validOrigin(request)) {

      return failure(
        "INVALID_ORIGIN",
        403
      );

    }

    const contentType =
      request.headers.get("Content-Type") || "";

    if (

      contentType.split(";")[0]
        .trim()
        .toLowerCase() !==
          "application/json"

    ) {

      return failure(
        "INVALID_CONTENT_TYPE",
        415
      );

    }

    let data;

    try {

      const raw =
        await request.text();

      if (raw.length > 4096) {

        return failure(
          "REQUEST_TOO_LARGE",
          413
        );

      }

      data = JSON.parse(raw);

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

    const allowedFields = new Set([

      "testMode",

      "confirmCancellationTest"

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

    if (

      data.testMode !== true ||

      data.confirmCancellationTest !== true

    ) {

      return failure(
        "TEST_CONFIRMATION_REQUIRED",
        400
      );

    }


    // ====================================
    // VERIFY AUTHENTICATED BUSINESS OWNER
    // ====================================

    const tenant =
      await requireTenant(
        request,
        env
      );

    if (!tenant.ok) {

      return tenant.response;

    }

    if (

      tenant.role !== "owner" ||

      !tenant.user?.id

    ) {

      return failure(
        "OWNER_REQUIRED",
        403
      );

    }

    if (
      tenant.tenantId !== TEST_TENANT_ID
    ) {

      return failure(
        "TEST_WORKSPACE_REQUIRED",
        403
      );

    }

    if (!cancellationTestingEnabled(env)) {

      return failure(
        "AUTOMATION_SWITCHES_MUST_BE_DISABLED",
        409
      );

    }


    // ====================================
    // CHECK FOR LEFTOVER TEST FIXTURES
    // ====================================

    const existing =
      await env.DB.prepare(`
        SELECT COUNT(*) AS total

        FROM email_delivery_queue

        WHERE tenant_id = ?

          AND idempotency_key
            LIKE 'cancellation-test-%'
      `).bind(
        tenant.tenantId
      ).first();

    if (Number(existing?.total || 0) > 0) {

      return failure(
        "EXISTING_TEST_FIXTURES_REQUIRE_REVIEW",
        409
      );

    }


    // ====================================
    // EXECUTE CONTROLLED TEST SUITE
    // ====================================

    executionStarted = true;

    const report =
      await runCancellationSuite(
        request,
        env,
        tenant
      );

    return jsonResponse(
      report,
      report.success ? 200 : 409
    );

  } catch (error) {

    console.error(
      "Cancellation test runner failed:",
      error?.name || "UnknownError"
    );

    return jsonResponse({

      success: false,

      code:
        "CANCELLATION_TEST_EXECUTION_ERROR",

      testMode: true,

      cancellationTestExecuted:
        executionStarted,

      manualReviewRequired:
        executionStarted,

      emailsSent: 0

    }, 500);

  }

}
