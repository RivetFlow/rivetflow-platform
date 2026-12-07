import {
  requireTenant
} from "../_lib/tenant.js";

import {
  onRequest as approvalRequest
} from "./email-automation-approval.js";

import {
  claimDeliveryJob,
  releaseDeliveryClaim,
  validateDeliveryJob
} from "../_lib/email-automation-delivery.js";

import {
  getVerifiedSender
} from "../_lib/email-delivery.js";

const TEST_TENANT_ID =
  "75367c65-ad62-4e1f-8bf5-a270c23b081c";

const FIXTURE_MESSAGE =
  "Synthetic eligible reclaim test only.";

const CONSENT_SOURCE =
  "internal_reclaim_test";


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

    reclaimTestExecuted: false,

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

function requireSafety(env) {

  if (!testingEnabled(env)) {

    throw new Error(
      "AUTOMATION_SWITCHES_MUST_BE_DISABLED"
    );

  }

  if (!env.DB) {

    throw new Error(
      "DATABASE_UNAVAILABLE"
    );

  }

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
// CREATE ELIGIBLE SYNTHETIC FIXTURE
// ========================================

async function createFixture(env, tenant) {

  requireSafety(env);

  if (

    tenant.tenantId !== TEST_TENANT_ID ||

    tenant.role !== "owner" ||

    !tenant.user?.id

  ) {

    throw new Error(
      "INVALID_TEST_WORKSPACE"
    );

  }

  const sender = await getVerifiedSender(

    env.DB,

    TEST_TENANT_ID

  );

  if (!sender.ok) {

    throw new Error(
      "VERIFIED_SENDER_REQUIRED"
    );

  }

  const leadId = crypto.randomUUID();

  const sequenceId = crypto.randomUUID();

  const queueId = crypto.randomUUID();

  const consentId = crypto.randomUUID();

  const recipientEmail =

    "reclaim-" +

    queueId +

    "@rivetflow.invalid";

  const idempotencyKey =

    "reclaim-test-" + queueId;

  const now =
    new Date().toISOString();

  const expiresAt =

    new Date(

      Date.now() + 86400000

    ).toISOString();

  const fixture = {

    tenantId: TEST_TENANT_ID,

    ownerId: tenant.user.id,

    leadId,

    sequenceId,

    queueId,

    consentId,

    recipientEmail,

    idempotencyKey,

    senderEmail: sender.senderEmail,

    createdAt: now,

    consentExpiresAt: expiresAt

  };

  requireSafety(env);

  const results = await env.DB.batch([

    // Synthetic lead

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

      TEST_TENANT_ID,

      "Eligible Reclaim Test",

      recipientEmail,

      "Internal delivery testing",

      FIXTURE_MESSAGE,

      now

    ),


    // Synthetic consent

    env.DB.prepare(`

      INSERT INTO customer_email_permissions (

        id,

        tenant_id,

        email,

        consent_status,

        consent_source,

        consent_evidence,

        consent_granted_at,

        consent_expires_at,

        created_at,

        updated_at

      )

      VALUES (

        ?, ?, ?,

        'granted',

        ?, ?, ?, ?, ?, ?

      )

    `).bind(

      consentId,

      TEST_TENANT_ID,

      recipientEmail,

      CONSENT_SOURCE,

      "Synthetic permission for non-delivery testing only.",

      now,

      expiresAt,

      now,

      now

    ),


    // Active sequence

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

      TEST_TENANT_ID,

      leadId,

      recipientEmail,

      now,

      now,

      now,

      now

    ),


    // Approved synthetic email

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

        approved_at,

        approved_by,

        generated_at,

        generation_attempt_count,

        attempt_count,

        provider,

        idempotency_key,

        created_at,

        updated_at

      )

      VALUES (

        ?, ?, ?, ?,

        1,

        ?, ?, ?, ?,

        'approved',

        ?, ?, ?, ?,

        1,

        0,

        'resend',

        ?, ?, ?

      )

    `).bind(

      queueId,

      TEST_TENANT_ID,

      leadId,

      sequenceId,

      recipientEmail,

      sender.senderEmail,

      "Synthetic eligible reclaim test",

      "This synthetic email must never be sent.",

      now,

      now,

      tenant.user.id,

      now,

      idempotencyKey,

      now,

      now

    )

  ]);

  if (

    results.length !== 4 ||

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
// READ FIXTURE STATE
// ========================================

async function readFixture(env, fixture) {

  requireSafety(env);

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

  const consent = await env.DB.prepare(`

    SELECT *

    FROM customer_email_permissions

    WHERE id = ?

      AND tenant_id = ?

      AND email = ?

      AND consent_source = ?

    LIMIT 1

  `).bind(

    fixture.consentId,

    fixture.tenantId,

    fixture.recipientEmail,

    CONSENT_SOURCE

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

    consent,

    sequence,

    queue

  };

}


// ========================================
// VERIFY FIXTURE IDENTITY
// ========================================

function fixtureValid(fixture, state) {

  if (

    !state?.lead ||

    !state?.consent ||

    !state?.sequence ||

    !state?.queue

  ) {

    return false;

  }

  return Boolean(

    fixture.tenantId === TEST_TENANT_ID &&

    fixture.recipientEmail ===

      "reclaim-" +

      fixture.queueId +

      "@rivetflow.invalid" &&

    fixture.idempotencyKey ===

      "reclaim-test-" + fixture.queueId &&

    state.lead.id === fixture.leadId &&

    state.lead.tenant_id === fixture.tenantId &&

    state.lead.email === fixture.recipientEmail &&

    state.lead.message === FIXTURE_MESSAGE &&

    state.consent.id === fixture.consentId &&

    state.consent.tenant_id === fixture.tenantId &&

    state.consent.email === fixture.recipientEmail &&

    state.consent.consent_source === CONSENT_SOURCE &&

    state.sequence.id === fixture.sequenceId &&

    state.sequence.tenant_id === fixture.tenantId &&

    state.sequence.lead_id === fixture.leadId &&

    state.sequence.recipient_email ===

      fixture.recipientEmail &&

    state.queue.id === fixture.queueId &&

    state.queue.tenant_id === fixture.tenantId &&

    state.queue.lead_id === fixture.leadId &&

    state.queue.sequence_id === fixture.sequenceId &&

    state.queue.recipient_email ===

      fixture.recipientEmail &&

    state.queue.idempotency_key ===

      fixture.idempotencyKey &&

    state.queue.sender_email ===

      fixture.senderEmail &&

    state.queue.approved_by === fixture.ownerId

  );

}


// ========================================
// VERIFY ZERO PROVIDER ACTIVITY
// ========================================

function noProviderActivity(state) {

  const queue = state?.queue;

  return Boolean(

    queue &&

    queue.attempt_count === 0 &&

    queue.communication_id === null &&

    queue.provider_message_id === null &&

    queue.provider_request_started_at === null &&

    queue.delivery_unknown_at === null &&

    queue.sent_at === null

  );

}

function noActiveClaim(state) {

  const queue = state?.queue;

  return Boolean(

    queue &&

    queue.delivery_claim_token === null &&

    queue.generation_claim_token === null &&

    queue.processing_started_at === null

  );

}


// ========================================
// VERIFY APPROVED STATE
// ========================================

function approvedStateValid(fixture, state) {

  return Boolean(

    fixtureValid(fixture, state) &&

    noProviderActivity(state) &&

    noActiveClaim(state) &&

    state.lead.follow_up_completed === 0 &&

    state.consent.consent_status === "granted" &&

    state.consent.opted_out_at === null &&

    state.sequence.status === "active" &&

    state.sequence.current_step === 0 &&

    state.sequence.stopped_at === null &&

    state.queue.status === "approved" &&

    state.queue.approved_at &&

    state.queue.generated_at &&

    state.queue.cancelled_at === null &&

    state.queue.cancellation_reason === null &&

    state.queue.generation_attempt_count === 1

  );

}


// ========================================
// VERIFY CANCELLED STATE
// ========================================

function cancelledStateValid(fixture, state) {

  return Boolean(

    fixtureValid(fixture, state) &&

    noProviderActivity(state) &&

    noActiveClaim(state) &&

    state.queue.status === "cancelled" &&

    state.queue.cancelled_at &&

    state.queue.cancellation_reason ===

      "OWNER_CANCELLED" &&

    state.queue.next_retry_at === null &&

    state.sequence.status === "stopped" &&

    state.sequence.current_step === 0 &&

    state.sequence.next_send_at === null &&

    state.sequence.stopped_at &&

    state.sequence.stop_reason ===

      "OWNER_CANCELLED"

  );

}


// ========================================
// CALL REAL CANCELLATION API
// ========================================

async function cancelThroughApprovalAPI(

  request,

  env,

  queueId

) {

  requireSafety(env);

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

    status:

      typeof data.status === "string"

        ? data.status

        : null,

    sequenceStopped:

      data.sequenceStopped === true,

    cancelledEmails:

      Number.isFinite(data.cancelledEmails)

        ? data.cancelledEmails

        : null,

    reconciliationRequired:

      typeof data.reconciliationRequired === "boolean"

        ? data.reconciliationRequired

        : null,

    emailSent:

      typeof data.emailSent === "boolean"

        ? data.emailSent

        : null

  };

}


// ========================================
// SAFE FIXTURE CLEANUP
// ========================================

async function cleanupFixture(env, fixture) {

  requireSafety(env);

  const state = await readFixture(

    env,

    fixture

  );

  if (

    !fixtureValid(fixture, state) ||

    !noProviderActivity(state) ||

    !noActiveClaim(state) ||

    !["approved", "cancelled"].includes(

      state.queue.status

    )

  ) {

    return {

      success: false,

      code: "FIXTURE_REQUIRES_MANUAL_REVIEW"

    };

  }

  const results = await env.DB.batch([

    // Remove synthetic queue entry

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


    // Remove synthetic sequence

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


    // Remove synthetic lead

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

    ),


    // Remove synthetic consent

    env.DB.prepare(`

      DELETE FROM customer_email_permissions

      WHERE id = ?

        AND tenant_id = ?

        AND email = ?

        AND consent_source = ?

        AND NOT EXISTS (

          SELECT 1

          FROM leads

          WHERE tenant_id = ?

            AND email = ?

        )

        AND NOT EXISTS (

          SELECT 1

          FROM email_delivery_queue

          WHERE tenant_id = ?

            AND recipient_email = ?

        )

    `).bind(

      fixture.consentId,

      fixture.tenantId,

      fixture.recipientEmail,

      CONSENT_SOURCE,

      fixture.tenantId,

      fixture.recipientEmail,

      fixture.tenantId,

      fixture.recipientEmail

    )

  ]);

  const success =

    results.length === 4 &&

    results.every(

      item => item.meta?.changes === 1

    );

  return {

    success,

    code: success

      ? "RECLAIM_FIXTURE_REMOVED"

      : "FIXTURE_CLEANUP_REQUIRES_REVIEW"

  };

}


// ========================================
// EXECUTE ELIGIBLE RECLAIM TEST
// ========================================

async function runReclaimTest(

  request,

  env,

  tenant

) {

  let fixture = null;

  let activeClaimToken = null;

  let claimJob = null;

  let unexpectedReclaim = false;

  const report = {

    success: false,

    code: "ELIGIBLE_RECLAIM_TEST_FAILED",

    testMode: true,

    reclaimTestExecuted: true,

    startedAt: new Date().toISOString(),

    tenantId: tenant.tenantId,

    processorEnabled: false,

    deliveryEnabled: false,

    initialStateVerified: false,

    initialEligibilityVerified: false,

    initialClaimSucceeded: false,

    initialClaimOwnershipVerified: false,

    initialReleaseSucceeded: false,

    approvedStateRestored: false,

    eligibilityBeforeCancellationVerified: false,

    cancellationSucceeded: false,

    cancelledStateVerified: false,

    staleSnapshotReclaimRejected: false,

    freshSnapshotReclaimRejected: false,

    cancelledStateUnchanged: false,

    consentUnchanged: false,

    leadUnchanged: false,

    zeroProviderActivity: false,

    cleanupSuccessful: false,

    manualReviewRequired: true,

    emailsSent: 0,

    error: null

  };

  try {

    requireSafety(env);

    fixture = await createFixture(

      env,

      tenant

    );

    report.fixture = {

      leadId: fixture.leadId,

      consentId: fixture.consentId,

      sequenceId: fixture.sequenceId,

      queueId: fixture.queueId

    };


    // ====================================
    // VERIFY INITIAL APPROVED STATE
    // ====================================

    const initial = await readFixture(

      env,

      fixture

    );

    report.initialStateVerified =

      approvedStateValid(

        fixture,

        initial

      );

    if (!report.initialStateVerified) {

      throw new Error(

        "INITIAL_FIXTURE_STATE_INVALID"

      );

    }


    // ====================================
    // POSITIVE ELIGIBILITY CONTROL
    // ====================================

    const validation = await validateDeliveryJob(

      env,

      initial.queue

    );

    report.initialValidationCode =

      validation.code;

    report.initialEligibilityVerified =

      validation.success === true &&

      validation.senderEmail ===

        fixture.senderEmail &&

      validation.recipientEmail ===

        fixture.recipientEmail;

    if (!report.initialEligibilityVerified) {

      throw new Error(

        "INITIAL_ELIGIBILITY_FAILED"

      );

    }


    // ====================================
    // PROVE THE EMAIL CAN BE CLAIMED
    // ====================================

    requireSafety(env);

    claimJob = initial.queue;

    activeClaimToken = crypto.randomUUID();

    const claimed = await claimDeliveryJob(

      env.DB,

      claimJob,

      activeClaimToken

    );

    report.initialClaimSucceeded =

      claimed === true;

    if (!claimed) {

      activeClaimToken = null;

      throw new Error(

        "INITIAL_DELIVERY_CLAIM_FAILED"

      );

    }

    const claimedState = await readFixture(

      env,

      fixture

    );

    report.initialClaimOwnershipVerified =

      fixtureValid(fixture, claimedState) &&

      noProviderActivity(claimedState) &&

      claimedState.queue.status ===

        "processing" &&

      claimedState.queue.delivery_claim_token ===

        activeClaimToken &&

      Boolean(

        claimedState.queue.processing_started_at

      );

    if (!report.initialClaimOwnershipVerified) {

      throw new Error(

        "INITIAL_CLAIM_OWNERSHIP_INVALID"

      );

    }


    // ====================================
    // RELEASE BACK TO APPROVED
    // ====================================

    requireSafety(env);

    const released = await releaseDeliveryClaim(

      env.DB,

      claimJob,

      activeClaimToken,

      "Eligible reclaim positive control completed."

    );

    report.initialReleaseSucceeded =

      released === true;

    if (!released) {

      throw new Error(

        "INITIAL_CLAIM_RELEASE_FAILED"

      );

    }

    activeClaimToken = null;

    const beforeCancellation =

      await readFixture(

        env,

        fixture

      );

    report.approvedStateRestored =

      approvedStateValid(

        fixture,

        beforeCancellation

      );

    if (!report.approvedStateRestored) {

      throw new Error(

        "APPROVED_STATE_NOT_RESTORED"

      );

    }


    // ====================================
    // REVALIDATE BEFORE CANCELLATION
    // ====================================

    const secondValidation =

      await validateDeliveryJob(

        env,

        beforeCancellation.queue

      );

    report.preCancellationValidationCode =

      secondValidation.code;

    report.eligibilityBeforeCancellationVerified =

      secondValidation.success === true &&

      secondValidation.senderEmail ===

        fixture.senderEmail &&

      secondValidation.recipientEmail ===

        fixture.recipientEmail;

    if (

      !report.eligibilityBeforeCancellationVerified

    ) {

      throw new Error(

        "PRE_CANCELLATION_ELIGIBILITY_FAILED"

      );

    }


    // ====================================
    // CANCEL THROUGH ACTUAL APPROVAL API
    // ====================================

    const cancellation =

      await cancelThroughApprovalAPI(

        request,

        env,

        fixture.queueId

      );

    report.cancellationResponse =

      cancellation;

    report.cancellationSucceeded =

      cancellation.httpStatus === 200 &&

      cancellation.success === true &&

      cancellation.code === "EMAIL_CANCELLED" &&

      cancellation.status === "cancelled" &&

      cancellation.sequenceStopped === true &&

      cancellation.cancelledEmails === 1 &&

      cancellation.reconciliationRequired === false &&

      cancellation.emailSent === false;

    if (!report.cancellationSucceeded) {

      throw new Error(

        "CANCELLATION_API_FAILED"

      );

    }

    const cancelled = await readFixture(

      env,

      fixture

    );

    report.cancelledStateVerified =

      cancelledStateValid(

        fixture,

        cancelled

      );

    if (!report.cancelledStateVerified) {

      throw new Error(

        "CANCELLED_STATE_INVALID"

      );

    }


    // ====================================
    // RECLAIM USING PRE-CANCELLATION DATA
    // ====================================

    requireSafety(env);

    const staleToken = crypto.randomUUID();

    const staleClaim = await claimDeliveryJob(

      env.DB,

      beforeCancellation.queue,

      staleToken

    );

    report.staleSnapshotReclaimRejected =

      staleClaim === false;

    if (staleClaim !== false) {

      unexpectedReclaim = true;

      throw new Error(

        "CANCELLED_EMAIL_RECLAIMED_STALE_SNAPSHOT"

      );

    }


    // ====================================
    // RECLAIM USING CURRENT DATABASE DATA
    // ====================================

    requireSafety(env);

    const freshToken = crypto.randomUUID();

    const freshClaim = await claimDeliveryJob(

      env.DB,

      cancelled.queue,

      freshToken

    );

    report.freshSnapshotReclaimRejected =

      freshClaim === false;

    if (freshClaim !== false) {

      unexpectedReclaim = true;

      throw new Error(

        "CANCELLED_EMAIL_RECLAIMED_FRESH_SNAPSHOT"

      );

    }


    // ====================================
    // VERIFY NOTHING CHANGED
    // ====================================

    const finalState = await readFixture(

      env,

      fixture

    );

    report.cancelledStateUnchanged =

      cancelledStateValid(

        fixture,

        finalState

      ) &&

      JSON.stringify(cancelled.queue) ===

        JSON.stringify(finalState.queue) &&

      JSON.stringify(cancelled.sequence) ===

        JSON.stringify(finalState.sequence);

    report.consentUnchanged =

      JSON.stringify(initial.consent) ===

        JSON.stringify(finalState.consent);

    report.leadUnchanged =

      JSON.stringify(initial.lead) ===

        JSON.stringify(finalState.lead);

    report.zeroProviderActivity =

      noProviderActivity(finalState);

    report.finalQueueStatus =

      finalState.queue?.status || null;

    report.finalSequenceStatus =

      finalState.sequence?.status || null;

    if (

      !report.cancelledStateUnchanged ||

      !report.consentUnchanged ||

      !report.leadUnchanged ||

      !report.zeroProviderActivity

    ) {

      throw new Error(

        "FINAL_RECLAIM_VERIFICATION_FAILED"

      );

    }

  } catch (error) {

    if (!fixture && error?.fixture) {

      fixture = error.fixture;

      report.fixture = {

        leadId: fixture.leadId,

        consentId: fixture.consentId,

        sequenceId: fixture.sequenceId,

        queueId: fixture.queueId

      };

    }

    report.error = String(

      error?.message ||

      "RECLAIM_TEST_FAILED"

    ).slice(0, 200);

  } finally {

    // Release only the original test claim
    // if it is still owned by this test.

    if (

      activeClaimToken &&

      claimJob &&

      fixture &&

      !unexpectedReclaim

    ) {

      try {

        requireSafety(env);

        report.emergencyReleaseSucceeded =

          await releaseDeliveryClaim(

            env.DB,

            claimJob,

            activeClaimToken,

            "Reclaim test interrupted before cancellation."

          );

      } catch {

        report.emergencyReleaseSucceeded = false;

      }

    }

    // Preserve evidence if cancellation
    // protection unexpectedly failed.

    if (unexpectedReclaim) {

      report.cleanupSuccessful = false;

      report.cleanupCode =

        "UNEXPECTED_RECLAIM_MANUAL_REVIEW_REQUIRED";

    } else if (fixture) {

      try {

        const cleanup =

          await cleanupFixture(

            env,

            fixture

          );

        report.cleanupSuccessful =

          cleanup.success === true;

        report.cleanupCode = cleanup.code;

      } catch {

        report.cleanupSuccessful = false;

        report.cleanupCode =

          "FIXTURE_CLEANUP_FAILED";

      }

    }

  }

  report.success =

    report.initialStateVerified &&

    report.initialEligibilityVerified &&

    report.initialClaimSucceeded &&

    report.initialClaimOwnershipVerified &&

    report.initialReleaseSucceeded &&

    report.approvedStateRestored &&

    report.eligibilityBeforeCancellationVerified &&

    report.cancellationSucceeded &&

    report.cancelledStateVerified &&

    report.staleSnapshotReclaimRejected &&

    report.freshSnapshotReclaimRejected &&

    report.cancelledStateUnchanged &&

    report.consentUnchanged &&

    report.leadUnchanged &&

    report.zeroProviderActivity &&

    report.cleanupSuccessful &&

    report.error === null;

  report.code = report.success

    ? "ELIGIBLE_RECLAIM_TEST_PASSED"

    : "ELIGIBLE_RECLAIM_TEST_FAILED";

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

      "confirmReclaimTest"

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

      data.confirmReclaimTest !== true

    ) {

      return failure(

        "TEST_CONFIRMATION_REQUIRED",

        400

      );

    }


    // ====================================
    // VERIFY AUTHENTICATED BUSINESS OWNER
    // ====================================

    const tenant = await requireTenant(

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

    if (tenant.tenantId !== TEST_TENANT_ID) {

      return failure(

        "TEST_WORKSPACE_REQUIRED",

        403

      );

    }


    // ====================================
    // CHECK FOR LEFTOVER SYNTHETIC RECORDS
    // ====================================

    const existing = await env.DB.prepare(`

      SELECT

        (

          SELECT COUNT(*)

          FROM leads

          WHERE tenant_id = ?

            AND (

              message = ?

              OR email LIKE

                'reclaim-%@rivetflow.invalid'

            )

        )

        +

        (

          SELECT COUNT(*)

          FROM customer_email_permissions

          WHERE tenant_id = ?

            AND (

              consent_source = ?

              OR email LIKE

                'reclaim-%@rivetflow.invalid'

            )

        )

        +

        (

          SELECT COUNT(*)

          FROM email_follow_up_sequences

          WHERE tenant_id = ?

            AND recipient_email LIKE

              'reclaim-%@rivetflow.invalid'

        )

        +

        (

          SELECT COUNT(*)

          FROM email_delivery_queue

          WHERE tenant_id = ?

            AND (

              idempotency_key LIKE

                'reclaim-test-%'

              OR recipient_email LIKE

                'reclaim-%@rivetflow.invalid'

            )

        )

        AS total

    `).bind(

      TEST_TENANT_ID,

      FIXTURE_MESSAGE,

      TEST_TENANT_ID,

      CONSENT_SOURCE,

      TEST_TENANT_ID,

      TEST_TENANT_ID

    ).first();

    if (Number(existing?.total || 0) > 0) {

      return failure(

        "EXISTING_TEST_FIXTURES_REQUIRE_REVIEW",

        409

      );

    }

    requireSafety(env);


    // ====================================
    // EXECUTE CONTROLLED RECLAIM TEST
    // ====================================

    executionStarted = true;

    const report = await runReclaimTest(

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

      "Eligible reclaim test failed:",

      error?.name || "UnknownError"

    );

    return jsonResponse({

      success: false,

      code: "RECLAIM_TEST_EXECUTION_ERROR",

      testMode: true,

      reclaimTestExecuted: executionStarted,

      manualReviewRequired: executionStarted,

      emailsSent: 0

    }, 500);

  }

}
