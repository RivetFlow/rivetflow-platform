import {
  requireTenant
} from "../_lib/tenant.js";

import {
  onRequest as approvalRequest
} from "./email-automation-approval.js";

const PRIVATE_TENANT_ID =
  "75367c65-ad62-4e1f-8bf5-a270c23b081c";

const DEMO_TENANT_ID =
  "northstar-demo";

const FIXTURE_MESSAGE =
  "Synthetic cross-tenant isolation test only.";


// ========================================
// RESPONSE HELPERS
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

    isolationTestExecuted: false,

    emailsSent: 0

  }, status);

}


// ========================================
// SAFETY SWITCHES
// ========================================

function testingEnabled(env) {

  return (

    env.EMAIL_PROCESSOR_ENABLED === "false" &&

    env.EMAIL_DELIVERY_ENABLED === "false"

  );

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

  const authorization =
    request.headers.get("Authorization") || "";

  if (

    !validSecret(configured) ||

    !authorization.startsWith("Bearer ")

  ) {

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
// SAME-ORIGIN PROTECTION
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
// CREATE SYNTHETIC FIXTURE
// ========================================

async function createFixture(env) {

  if (!testingEnabled(env)) {

    throw new Error(
      "SAFETY_SWITCHES_NOT_DISABLED"
    );

  }

  const demo = await env.DB.prepare(`

    SELECT id

    FROM tenants

    WHERE id = ?

    LIMIT 1

  `).bind(
    DEMO_TENANT_ID
  ).first();

  if (!demo) {

    throw new Error(
      "DEMO_TENANT_NOT_FOUND"
    );

  }

  const leadId = crypto.randomUUID();

  const sequenceId = crypto.randomUUID();

  const queueId = crypto.randomUUID();

  const recipientEmail =
    "isolation-" +
    queueId +
    "@rivetflow.invalid";

  const idempotencyKey =
    "isolation-test-" + queueId;

  const now =
    new Date().toISOString();

  const scheduledAt =
    new Date(
      Date.now() + 86400000
    ).toISOString();

  const fixture = {

    tenantId: DEMO_TENANT_ID,

    leadId,

    sequenceId,

    queueId,

    recipientEmail,

    idempotencyKey,

    createdAt: now,

    scheduledAt

  };

  const results = await env.DB.batch([

    env.DB.prepare(`

      INSERT INTO leads (

        id,

        tenant_id,

        customer_name,

        email,

        service,

        message,

        status,

        priority,

        category,

        follow_up_completed,

        created_at

      )

      VALUES (

        ?, ?, ?, ?, ?, ?,

        'new',

        'normal',

        'general',

        0,

        ?

      )

    `).bind(

      leadId,

      DEMO_TENANT_ID,

      "Cross Tenant Isolation Test",

      recipientEmail,

      "Internal isolation testing",

      FIXTURE_MESSAGE,

      now

    ),

    env.DB.prepare(`

      INSERT INTO email_follow_up_sequences (

        id,

        tenant_id,

        lead_id,

        recipient_email,

        status,

        current_step,

        next_send_at,

        started_at,

        created_at,

        updated_at

      )

      VALUES (

        ?, ?, ?, ?,

        'active',

        0,

        ?, ?, ?, ?

      )

    `).bind(

      sequenceId,

      DEMO_TENANT_ID,

      leadId,

      recipientEmail,

      scheduledAt,

      now,

      now,

      now

    ),

    env.DB.prepare(`

      INSERT INTO email_delivery_queue (

        id,

        tenant_id,

        lead_id,

        sequence_id,

        step_number,

        recipient_email,

        sender_email,

        subject,

        body,

        status,

        scheduled_at,

        attempt_count,

        generation_attempt_count,

        provider,

        idempotency_key,

        created_at,

        updated_at

      )

      VALUES (

        ?, ?, ?, ?,

        1,

        ?, ?, ?, ?,

        'pending',

        ?,

        0,

        0,

        'resend',

        ?, ?, ?

      )

    `).bind(

      queueId,

      DEMO_TENANT_ID,

      leadId,

      sequenceId,

      recipientEmail,

      "isolation@rivetflow.invalid",

      "Synthetic isolation test",

      "This email must never be sent.",

      scheduledAt,

      idempotencyKey,

      now,

      now

    )

  ]);

  if (

    results.length !== 3 ||

    results.some(
      item => item.meta?.changes !== 1
    )

  ) {

    const error = new Error(
      "FIXTURE_CREATION_REQUIRES_REVIEW"
    );

    error.fixture = fixture;

    throw error;

  }

  return fixture;

}


// ========================================
// READ COMPLETE FIXTURE STATE
// ========================================

async function readFixture(env, fixture) {

  const lead = await env.DB.prepare(`

    SELECT *

    FROM leads

    WHERE id = ?

      AND tenant_id = ?

      AND email = ?

      AND message = ?

    LIMIT 1

  `).bind(

    fixture.leadId,

    fixture.tenantId,

    fixture.recipientEmail,

    FIXTURE_MESSAGE

  ).first();

  const sequence = await env.DB.prepare(`

    SELECT *

    FROM email_follow_up_sequences

    WHERE id = ?

      AND tenant_id = ?

      AND lead_id = ?

      AND recipient_email = ?

    LIMIT 1

  `).bind(

    fixture.sequenceId,

    fixture.tenantId,

    fixture.leadId,

    fixture.recipientEmail

  ).first();

  const queue = await env.DB.prepare(`

    SELECT *

    FROM email_delivery_queue

    WHERE id = ?

      AND tenant_id = ?

      AND lead_id = ?

      AND sequence_id = ?

      AND recipient_email = ?

      AND idempotency_key = ?

    LIMIT 1

  `).bind(

    fixture.queueId,

    fixture.tenantId,

    fixture.leadId,

    fixture.sequenceId,

    fixture.recipientEmail,

    fixture.idempotencyKey

  ).first();

  return {

    lead,

    sequence,

    queue

  };

}


// ========================================
// VERIFY SYNTHETIC RECORDS
// ========================================

function fixtureValid(fixture, state) {

  const lead = state?.lead;

  const sequence = state?.sequence;

  const queue = state?.queue;

  if (!lead || !sequence || !queue) {

    return false;

  }

  return Boolean(

    fixture.tenantId === DEMO_TENANT_ID &&

    lead.id === fixture.leadId &&

    lead.tenant_id === DEMO_TENANT_ID &&

    lead.email === fixture.recipientEmail &&

    lead.message === FIXTURE_MESSAGE &&

    sequence.id === fixture.sequenceId &&

    sequence.tenant_id === DEMO_TENANT_ID &&

    sequence.lead_id === fixture.leadId &&

    sequence.recipient_email ===
      fixture.recipientEmail &&

    queue.id === fixture.queueId &&

    queue.tenant_id === DEMO_TENANT_ID &&

    queue.lead_id === fixture.leadId &&

    queue.sequence_id === fixture.sequenceId &&

    queue.recipient_email ===
      fixture.recipientEmail &&

    queue.idempotency_key ===
      fixture.idempotencyKey &&

    fixture.recipientEmail.endsWith(
      "@rivetflow.invalid"
    )

  );

}

function noDeliveryActivity(state) {

  const queue = state?.queue;

  return Boolean(

    queue &&

    queue.attempt_count === 0 &&

    queue.generation_attempt_count === 0 &&

    queue.communication_id === null &&

    queue.provider_message_id === null &&

    queue.provider_request_started_at === null &&

    queue.delivery_unknown_at === null &&

    queue.delivery_claim_token === null &&

    queue.generation_claim_token === null &&

    queue.processing_started_at === null &&

    queue.sent_at === null

  );

}


// ========================================
// CALL REAL AUTHENTICATED APPROVAL API
// ========================================

async function attemptCancellation(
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

  const response = await approvalRequest({

    request: internalRequest,

    env

  });

  let data = {};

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

    sequenceStopped:
      data.sequenceStopped === true,

    emailSent:
      data.emailSent === true

  };

}


// ========================================
// SAFE FIXTURE CLEANUP
// ========================================

async function cleanupFixture(
  env,
  fixture
) {

  if (!testingEnabled(env)) {

    return {

      success: false,

      code: "SAFETY_SWITCHES_CHANGED"

    };

  }

  const state =
    await readFixture(env, fixture);

  if (

    !fixtureValid(fixture, state) ||

    !noDeliveryActivity(state)

  ) {

    return {

      success: false,

      code: "FIXTURE_REQUIRES_MANUAL_REVIEW"

    };

  }

  const results = await env.DB.batch([

    env.DB.prepare(`

      DELETE FROM email_delivery_queue

      WHERE id = ?

        AND tenant_id = ?

        AND lead_id = ?

        AND sequence_id = ?

        AND recipient_email = ?

        AND idempotency_key = ?

        AND status = ?

        AND updated_at = ?

        AND attempt_count = 0

        AND generation_attempt_count = 0

        AND communication_id IS NULL

        AND provider_message_id IS NULL

        AND provider_request_started_at IS NULL

        AND delivery_unknown_at IS NULL

        AND delivery_claim_token IS NULL

        AND generation_claim_token IS NULL

        AND processing_started_at IS NULL

        AND sent_at IS NULL

    `).bind(

      fixture.queueId,

      fixture.tenantId,

      fixture.leadId,

      fixture.sequenceId,

      fixture.recipientEmail,

      fixture.idempotencyKey,

      state.queue.status,

      state.queue.updated_at

    ),

    env.DB.prepare(`

      DELETE FROM email_follow_up_sequences

      WHERE id = ?

        AND tenant_id = ?

        AND lead_id = ?

        AND recipient_email = ?

        AND NOT EXISTS (

          SELECT 1

          FROM email_delivery_queue

          WHERE sequence_id = ?

        )

    `).bind(

      fixture.sequenceId,

      fixture.tenantId,

      fixture.leadId,

      fixture.recipientEmail,

      fixture.sequenceId

    ),

    env.DB.prepare(`

      DELETE FROM leads

      WHERE id = ?

        AND tenant_id = ?

        AND email = ?

        AND message = ?

        AND NOT EXISTS (

          SELECT 1

          FROM email_follow_up_sequences

          WHERE lead_id = ?

        )

        AND NOT EXISTS (

          SELECT 1

          FROM email_delivery_queue

          WHERE lead_id = ?

        )

        AND NOT EXISTS (

          SELECT 1

          FROM lead_communications

          WHERE lead_id = ?

        )

        AND NOT EXISTS (

          SELECT 1

          FROM inbox_messages

          WHERE lead_id = ?

        )

    `).bind(

      fixture.leadId,

      fixture.tenantId,

      fixture.recipientEmail,

      FIXTURE_MESSAGE,

      fixture.leadId,

      fixture.leadId,

      fixture.leadId,

      fixture.leadId

    )

  ]);

  const success =

    results.length === 3 &&

    results.every(
      item => item.meta?.changes === 1
    );

  return {

    success,

    code: success

      ? "ISOLATION_FIXTURE_REMOVED"

      : "FIXTURE_CLEANUP_REQUIRES_REVIEW"

  };

}


// ========================================
// EXECUTE ISOLATION TEST
// ========================================

async function runIsolationTest(
  request,
  env,
  tenant
) {

  let fixture = null;

  const report = {

    success: false,

    code: "CROSS_TENANT_ISOLATION_FAILED",

    testMode: true,

    isolationTestExecuted: true,

    startedAt:
      new Date().toISOString(),

    authenticatedTenantId:
      tenant.tenantId,

    targetTenantId:
      DEMO_TENANT_ID,

    processorEnabled: false,

    deliveryEnabled: false,

    separateTenantsVerified: false,

    initialStateVerified: false,

    unauthorizedCancellationRejected: false,

    leadUnchanged: false,

    sequenceUnchanged: false,

    queueUnchanged: false,

    zeroDeliveryActivity: false,

    cleanupSuccessful: false,

    manualReviewRequired: true,

    emailsSent: 0,

    error: null

  };

  try {

    report.separateTenantsVerified =

      tenant.tenantId === PRIVATE_TENANT_ID &&

      tenant.tenantId !== DEMO_TENANT_ID;

    if (!report.separateTenantsVerified) {

      throw new Error(
        "TENANT_ISOLATION_PRECONDITION_FAILED"
      );

    }

    fixture = await createFixture(env);

    report.fixture = {

      leadId: fixture.leadId,

      sequenceId: fixture.sequenceId,

      queueId: fixture.queueId

    };

    const before =
      await readFixture(env, fixture);

    report.initialStateVerified =

      fixtureValid(fixture, before) &&

      before.lead.status === "new" &&

      before.sequence.status === "active" &&

      before.sequence.current_step === 0 &&

      before.sequence.stopped_at === null &&

      before.queue.status === "pending" &&

      before.queue.cancelled_at === null &&

      noDeliveryActivity(before);

    if (!report.initialStateVerified) {

      throw new Error(
        "INITIAL_FIXTURE_STATE_INVALID"
      );

    }

    if (!testingEnabled(env)) {

      throw new Error(
        "SAFETY_SWITCHES_CHANGED"
      );

    }


    // ====================================
    // ATTEMPT CROSS-TENANT CANCELLATION
    // ====================================

    const response =
      await attemptCancellation(

        request,

        env,

        fixture.queueId

      );

    report.response = response;

    report.unauthorizedCancellationRejected =

      response.httpStatus === 404 &&

      response.success === false &&

      response.code === "EMAIL_NOT_FOUND" &&

      response.sequenceStopped === false &&

      response.emailSent === false;


    // ====================================
    // VERIFY ALL RECORDS REMAIN UNCHANGED
    // ====================================

    const after =
      await readFixture(env, fixture);

    report.leadUnchanged =

      Boolean(after.lead) &&

      JSON.stringify(before.lead) ===

        JSON.stringify(after.lead);

    report.sequenceUnchanged =

      Boolean(after.sequence) &&

      JSON.stringify(before.sequence) ===

        JSON.stringify(after.sequence);

    report.queueUnchanged =

      Boolean(after.queue) &&

      JSON.stringify(before.queue) ===

        JSON.stringify(after.queue);

    report.zeroDeliveryActivity =
      noDeliveryActivity(after);

    report.finalSequenceStatus =
      after.sequence?.status || null;

    report.finalQueueStatus =
      after.queue?.status || null;

    if (

      !report.unauthorizedCancellationRejected ||

      !report.leadUnchanged ||

      !report.sequenceUnchanged ||

      !report.queueUnchanged ||

      !report.zeroDeliveryActivity

    ) {

      throw new Error(
        "CROSS_TENANT_ISOLATION_CHECK_FAILED"
      );

    }

  } catch (error) {

    if (!fixture && error?.fixture) {

      fixture = error.fixture;

      report.fixture = {

        leadId: fixture.leadId,

        sequenceId: fixture.sequenceId,

        queueId: fixture.queueId

      };

    }

    report.error = String(

      error?.message ||

      "ISOLATION_TEST_FAILED"

    ).slice(0, 200);

  } finally {

    if (fixture) {

      try {

        const cleanup =
          await cleanupFixture(
            env,
            fixture
          );

        report.cleanupSuccessful =
          cleanup.success === true;

        report.cleanupCode =
          cleanup.code;

      } catch {

        report.cleanupSuccessful = false;

        report.cleanupCode =
          "FIXTURE_CLEANUP_FAILED";

      }

    }

  }

  report.success =

    report.separateTenantsVerified &&

    report.initialStateVerified &&

    report.unauthorizedCancellationRejected &&

    report.leadUnchanged &&

    report.sequenceUnchanged &&

    report.queueUnchanged &&

    report.zeroDeliveryActivity &&

    report.cleanupSuccessful &&

    report.error === null;

  report.code = report.success

    ? "CROSS_TENANT_ISOLATION_PASSED"

    : "CROSS_TENANT_ISOLATION_FAILED";

  report.manualReviewRequired =
    !report.success;

  report.completedAt =
    new Date().toISOString();

  return report;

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

    if (!await authenticate(request, env)) {

      return failure(
        "UNAUTHORIZED",
        401
      );

    }

    if (!testingEnabled(env)) {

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
        .toLowerCase() !== "application/json"

    ) {

      return failure(
        "INVALID_CONTENT_TYPE",
        415
      );

    }

    let data;

    try {

      const raw = await request.text();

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

      "confirmIsolationTest"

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

      data.confirmIsolationTest !== true

    ) {

      return failure(
        "TEST_CONFIRMATION_REQUIRED",
        400
      );

    }


    // ====================================
    // AUTHENTICATED OWNER VERIFICATION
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

      tenant.tenantId !== PRIVATE_TENANT_ID

    ) {

      return failure(
        "TEST_WORKSPACE_REQUIRED",
        403
      );

    }


    // ====================================
    // CHECK FOR LEFTOVER TEST RECORDS
    // ====================================

    const existing =
      await env.DB.prepare(`

        SELECT

          (

            SELECT COUNT(*)

            FROM leads

            WHERE tenant_id = ?

              AND message = ?

          )

          +

          (

            SELECT COUNT(*)

            FROM email_follow_up_sequences

            WHERE tenant_id = ?

              AND recipient_email

                LIKE 'isolation-%@rivetflow.invalid'

          )

          +

          (

            SELECT COUNT(*)

            FROM email_delivery_queue

            WHERE tenant_id = ?

              AND idempotency_key

                LIKE 'isolation-test-%'

          )

          AS total

      `).bind(

        DEMO_TENANT_ID,

        FIXTURE_MESSAGE,

        DEMO_TENANT_ID,

        DEMO_TENANT_ID

      ).first();

    if (Number(existing?.total || 0) > 0) {

      return failure(
        "EXISTING_TEST_FIXTURES_REQUIRE_REVIEW",
        409
      );

    }

    if (!testingEnabled(env)) {

      return failure(
        "AUTOMATION_SWITCHES_MUST_BE_DISABLED",
        409
      );

    }


    // ====================================
    // EXECUTE CONTROLLED TEST
    // ====================================

    executionStarted = true;

    const report =
      await runIsolationTest(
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

      "Cross-tenant isolation test failed:",

      error?.name || "UnknownError"

    );

    return jsonResponse({

      success: false,

      code: "ISOLATION_TEST_EXECUTION_ERROR",

      testMode: true,

      isolationTestExecuted:
        executionStarted,

      manualReviewRequired:
        executionStarted,

      emailsSent: 0

    }, 500);

  }

}
