import {
  recoverDeliveryJobs
} from "./email-automation-delivery.js";

const TEST_RECIPIENT_DOMAIN = "rivetflow.invalid";

const TEST_CASES = [

  {
    name: "staleClaimBeforeSending",
    sequenceStatus: "active",
    expectedStatus: "approved"
  },

  {
    name: "staleClaimAfterProviderRequest",
    sequenceStatus: "active",
    providerStarted: true,
    expectedStatus: "delivery_unknown"
  },

  {
    name: "freshProcessingClaim",
    sequenceStatus: "active",
    freshClaim: true,
    expectedStatus: "processing"
  },

  {
    name: "stoppedSequence",
    sequenceStatus: "stopped",
    expectedStatus: "cancelled"
  },

  {
    name: "pausedSequence",
    sequenceStatus: "paused",
    expectedStatus: "approved"
  },

  {
    name: "incorrectTenantScope",
    sequenceStatus: "active",
    incorrectTenant: true,
    expectedStatus: "processing"
  },

  {
    name: "repeatedRecovery",
    sequenceStatus: "active",
    repeatRecovery: true,
    expectedStatus: "approved"
  },

  {
    name: "existingDeliveryEvidence",
    sequenceStatus: "active",
    deliveryEvidence: true,
    expectedStatus: "delivery_unknown"
  },

  {
    name: "stoppedSequenceWithProviderActivity",
    sequenceStatus: "stopped",
    providerStarted: true,
    expectedStatus: "delivery_unknown"
  }

];


// ========================================
// TEST SAFETY CONFIGURATION
// ========================================

function safetyEnabled(env) {

  return (

    env?.EMAIL_PROCESSOR_ENABLED === "false" &&

    env?.EMAIL_DELIVERY_ENABLED === "false"

  );

}

function validId(value) {

  return (

    typeof value === "string" &&

    /^[a-zA-Z0-9_-]{1,128}$/.test(value)

  );

}


// ========================================
// VERIFY TEST TENANT
// ========================================

async function verifyTestTenant(
  db,
  tenantId
) {

  const tenant = await db.prepare(`
    SELECT id

    FROM tenants

    WHERE id = ?

    LIMIT 1
  `).bind(
    tenantId
  ).first();

  return Boolean(tenant?.id);

}


// ========================================
// CREATE ISOLATED TEST FIXTURE
// ========================================

async function createFixture(
  db,
  tenantId,
  testCase
) {

  const leadId = crypto.randomUUID();

  const sequenceId = crypto.randomUUID();

  const queueId = crypto.randomUUID();

  const claimToken = crypto.randomUUID();

  const recipient =
    `recovery-${queueId}@${TEST_RECIPIENT_DOMAIN}`;

  const now = new Date().toISOString();

  const staleTime = new Date(
    Date.now() - 30 * 60 * 1000
  ).toISOString();

  const processingStartedAt =
    testCase.freshClaim
      ? now
      : staleTime;

  const providerRequestStartedAt =
    testCase.providerStarted
      ? staleTime
      : null;

  const providerMessageId =
    testCase.deliveryEvidence
      ? `synthetic-${queueId}`
      : null;

  const attemptCount =
    testCase.providerStarted ||
    testCase.deliveryEvidence
      ? 1
      : 0;

  const fixture = {

    tenantId,

    leadId,

    sequenceId,

    queueId,

    claimToken,

    recipient,

    processingStartedAt,

    providerRequestStartedAt,

    providerMessageId,

    attemptCount

  };

  const createLead = db.prepare(`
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

    ) VALUES (

      ?1,
      ?2,
      ?3,
      ?4,
      'Recovery testing',
      'Synthetic recovery test fixture only.',
      'new',
      'normal',
      'general',
      0,
      ?5

    )
  `).bind(

    leadId,

    tenantId,

    `Recovery Test ${testCase.name}`,

    recipient,

    now

  );

  const createSequence = db.prepare(`
    INSERT INTO email_follow_up_sequences (

      id,
      tenant_id,
      lead_id,
      recipient_email,
      status,
      current_step,
      next_send_at,
      started_at,
      stopped_at,
      stop_reason,
      created_at,
      updated_at

    ) VALUES (

      ?1,
      ?2,
      ?3,
      ?4,
      ?5,
      0,
      ?6,
      ?7,
      ?8,
      ?9,
      ?7,
      ?7

    )
  `).bind(

    sequenceId,

    tenantId,

    leadId,

    recipient,

    testCase.sequenceStatus,

    testCase.sequenceStatus === "stopped"
      ? null
      : now,

    now,

    testCase.sequenceStatus === "stopped"
      ? now
      : null,

    testCase.sequenceStatus === "stopped"
      ? "SYNTHETIC_TEST_STOP"
      : null

  );

  const createQueue = db.prepare(`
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
      delivery_claim_token,
      processing_started_at,
      provider_request_started_at,
      provider_message_id,
      provider,
      idempotency_key,
      created_at,
      updated_at

    ) VALUES (

      ?1,
      ?2,
      ?3,
      ?4,
      1,
      ?5,
      'recovery@rivetflow.invalid',
      'Synthetic recovery test',
      'This email must never be sent.',
      'processing',
      ?6,
      ?6,
      'internal-recovery-test',
      ?6,
      1,
      ?7,
      ?8,
      ?9,
      ?10,
      ?11,
      'resend',
      ?12,
      ?6,
      ?6

    )
  `).bind(

    queueId,

    tenantId,

    leadId,

    sequenceId,

    recipient,

    now,

    attemptCount,

    claimToken,

    processingStartedAt,

    providerRequestStartedAt,

    providerMessageId,

    `recovery-test-${queueId}`

  );

  const results = await db.batch([

    createLead,

    createSequence,

    createQueue

  ]);

  if (

    results.length !== 3 ||

    results.some(
      result => result.meta?.changes !== 1
    )

  ) {

    throw new Error(
      "RECOVERY_FIXTURE_CREATION_FAILED"
    );

  }

  return fixture;

}


// ========================================
// READ TEST FIXTURE STATE
// ========================================

async function readFixture(
  db,
  fixture
) {

  return db.prepare(`
    SELECT

      q.id,
      q.tenant_id,
      q.lead_id,
      q.sequence_id,
      q.recipient_email,
      q.status,
      q.attempt_count,
      q.delivery_claim_token,
      q.processing_started_at,
      q.provider_request_started_at,
      q.delivery_unknown_at,
      q.provider_message_id,
      q.communication_id,
      q.sent_at,
      q.cancelled_at,
      q.cancellation_reason,
      q.last_error,
      q.updated_at,

      s.status AS sequence_status,

      s.current_step

    FROM email_delivery_queue q

    JOIN email_follow_up_sequences s

      ON s.id = q.sequence_id

      AND s.tenant_id = q.tenant_id

      AND s.lead_id = q.lead_id

    WHERE q.id = ?1

      AND q.tenant_id = ?2

      AND q.lead_id = ?3

      AND q.sequence_id = ?4

      AND q.recipient_email = ?5

    LIMIT 1
  `).bind(

    fixture.queueId,

    fixture.tenantId,

    fixture.leadId,

    fixture.sequenceId,

    fixture.recipient

  ).first();

}


// ========================================
// VERIFY FIXTURE OWNERSHIP
// ========================================

function fixtureMatches(
  state,
  fixture
) {

  return Boolean(

    state &&

    state.id === fixture.queueId &&

    state.tenant_id === fixture.tenantId &&

    state.lead_id === fixture.leadId &&

    state.sequence_id === fixture.sequenceId &&

    state.recipient_email === fixture.recipient &&

    fixture.recipient ===
      `recovery-${fixture.queueId}@${TEST_RECIPIENT_DOMAIN}`

  );

}


// ========================================
// VERIFY DELIVERY EVIDENCE PRESERVED
// ========================================

function evidencePreserved(
  state,
  fixture
) {

  return Boolean(

    state &&

    Number(state.attempt_count) ===
      fixture.attemptCount &&

    state.provider_request_started_at ===
      fixture.providerRequestStartedAt &&

    state.provider_message_id ===
      fixture.providerMessageId &&

    state.communication_id === null &&

    state.sent_at === null

  );

}


// ========================================
// REMOVE SYNTHETIC FIXTURE
// ========================================

async function cleanupFixture(
  db,
  fixture
) {

  const current = await readFixture(
    db,
    fixture
  );

  if (

    !fixtureMatches(current, fixture) ||

    !evidencePreserved(current, fixture)

  ) {

    return false;

  }

  const deleteQueue = db.prepare(`
    DELETE FROM email_delivery_queue

    WHERE id = ?1

      AND tenant_id = ?2

      AND lead_id = ?3

      AND sequence_id = ?4

      AND recipient_email = ?5

      AND idempotency_key = ?6

      AND communication_id IS NULL

      AND sent_at IS NULL

      AND provider_message_id IS ?7

      AND provider_request_started_at IS ?8

      AND attempt_count = ?9
  `).bind(

    fixture.queueId,

    fixture.tenantId,

    fixture.leadId,

    fixture.sequenceId,

    fixture.recipient,

    `recovery-test-${fixture.queueId}`,

    fixture.providerMessageId,

    fixture.providerRequestStartedAt,

    fixture.attemptCount

  );

  const deleteSequence = db.prepare(`
    DELETE FROM email_follow_up_sequences

    WHERE id = ?1

      AND tenant_id = ?2

      AND lead_id = ?3

      AND recipient_email = ?4

      AND NOT EXISTS (

        SELECT 1

        FROM email_delivery_queue q

        WHERE q.sequence_id = ?1

          AND q.tenant_id = ?2

      )
  `).bind(

    fixture.sequenceId,

    fixture.tenantId,

    fixture.leadId,

    fixture.recipient

  );

  const deleteLead = db.prepare(`
    DELETE FROM leads

    WHERE id = ?1

      AND tenant_id = ?2

      AND email = ?3

      AND message =
        'Synthetic recovery test fixture only.'

      AND NOT EXISTS (

        SELECT 1

        FROM email_follow_up_sequences s

        WHERE s.lead_id = ?1

          AND s.tenant_id = ?2

      )

      AND NOT EXISTS (

        SELECT 1

        FROM lead_communications c

        WHERE c.lead_id = ?1

          AND c.tenant_id = ?2

      )

      AND NOT EXISTS (

        SELECT 1

        FROM inbox_messages m

        WHERE m.lead_id = ?1

          AND m.tenant_id = ?2

      )
  `).bind(

    fixture.leadId,

    fixture.tenantId,

    fixture.recipient

  );

  const results = await db.batch([

    deleteQueue,

    deleteSequence,

    deleteLead

  ]);

  return (

    results.length === 3 &&

    results.every(
      result => result.meta?.changes === 1
    )

  );

}


// ========================================
// EXECUTE INDIVIDUAL RECOVERY TEST
// ========================================

async function runRecoveryCase(
  env,
  tenantId,
  testCase
) {

  let fixture = null;

  const result = {

    name: testCase.name,

    expectedStatus: testCase.expectedStatus,

    actualStatus: null,

    recoveredRows: 0,

    repeatedRecoveryRows: null,

    fixtureVerified: false,

    statusVerified: false,

    claimStateVerified: false,

    deliveryEvidencePreserved: false,

    sequenceStatePreserved: false,

    recoveryMetadataVerified: false,

    cleanupSuccessful: false,

    success: false,

    emailsSent: 0,

    error: null

  };

  try {

    if (!safetyEnabled(env)) {

      throw new Error(
        "AUTOMATION_SWITCHES_MUST_BE_DISABLED"
      );

    }

    fixture = await createFixture(

      env.DB,

      tenantId,

      testCase

    );

    result.queueId = fixture.queueId;

    result.leadId = fixture.leadId;

    result.sequenceId = fixture.sequenceId;

    const before = await readFixture(

      env.DB,

      fixture

    );

    result.fixtureVerified = Boolean(

      fixtureMatches(before, fixture) &&

      before.status === "processing" &&

      before.delivery_claim_token ===
        fixture.claimToken &&

      before.sequence_status ===
        testCase.sequenceStatus &&

      evidencePreserved(before, fixture)

    );

    if (!result.fixtureVerified) {

      throw new Error(
        "RECOVERY_FIXTURE_VERIFICATION_FAILED"
      );

    }

    const recoveryTenantId =
      testCase.incorrectTenant

        ? crypto.randomUUID()

        : tenantId;

    result.recoveredRows =
      await recoverDeliveryJobs(

        env.DB,

        {

          tenantId: recoveryTenantId,

          queueId: fixture.queueId

        }

      );

    const after = await readFixture(

      env.DB,

      fixture

    );

    if (!fixtureMatches(after, fixture)) {

      throw new Error(
        "RECOVERY_FIXTURE_NOT_FOUND"
      );

    }

    result.actualStatus = after.status;

    const expectedChanges =

      testCase.freshClaim ||

      testCase.incorrectTenant

        ? 0

        : 1;

    result.statusVerified = (

      after.status === testCase.expectedStatus &&

      result.recoveredRows === expectedChanges

    );

    if (testCase.expectedStatus === "processing") {

      result.claimStateVerified = (

        after.delivery_claim_token ===
          fixture.claimToken &&

        after.processing_started_at ===
          fixture.processingStartedAt &&

        after.updated_at === before.updated_at

      );

    } else {

      result.claimStateVerified = (

        after.delivery_claim_token === null &&

        after.processing_started_at === null

      );

    }

    result.deliveryEvidencePreserved =
      evidencePreserved(after, fixture);

    result.sequenceStatePreserved = (

      after.sequence_status ===
        testCase.sequenceStatus &&

      Number(after.current_step) === 0

    );

    if (
      testCase.expectedStatus === "delivery_unknown"
    ) {

      result.recoveryMetadataVerified = Boolean(

        after.delivery_unknown_at &&

        after.last_error &&

        after.cancelled_at === null

      );

    } else if (
      testCase.expectedStatus === "cancelled"
    ) {

      result.recoveryMetadataVerified = Boolean(

        after.cancelled_at &&

        after.cancellation_reason &&

        after.delivery_unknown_at === null

      );

    } else if (
      testCase.expectedStatus === "approved"
    ) {

      result.recoveryMetadataVerified = Boolean(

        after.last_error &&

        after.cancelled_at === null &&

        after.delivery_unknown_at === null

      );

    } else {

      result.recoveryMetadataVerified = (

        after.delivery_unknown_at ===
          before.delivery_unknown_at &&

        after.cancelled_at ===
          before.cancelled_at &&

        after.last_error ===
          before.last_error

      );

    }

    if (testCase.repeatRecovery) {

      result.repeatedRecoveryRows =
        await recoverDeliveryJobs(

          env.DB,

          {

            tenantId,

            queueId: fixture.queueId

          }

        );

      const repeated = await readFixture(

        env.DB,

        fixture

      );

      result.statusVerified = (

        result.statusVerified &&

        result.repeatedRecoveryRows === 0 &&

        fixtureMatches(repeated, fixture) &&

        repeated.status === after.status &&

        repeated.updated_at === after.updated_at &&

        repeated.last_error === after.last_error &&

        repeated.delivery_claim_token === null &&

        evidencePreserved(repeated, fixture)

      );

    }

  } catch (error) {

    result.error = String(

      error?.message ||

      "RECOVERY_TEST_FAILED"

    ).slice(0, 250);

  } finally {

    if (fixture) {

      try {

        result.cleanupSuccessful =
          await cleanupFixture(

            env.DB,

            fixture

          );

      } catch {

        result.cleanupSuccessful = false;

        if (!result.error) {

          result.error =
            "RECOVERY_FIXTURE_CLEANUP_FAILED";

        }

      }

    }

  }

  result.success = Boolean(

    !result.error &&

    result.fixtureVerified &&

    result.statusVerified &&

    result.claimStateVerified &&

    result.deliveryEvidencePreserved &&

    result.sequenceStatePreserved &&

    result.recoveryMetadataVerified &&

    result.cleanupSuccessful

  );

  return result;

}


// ========================================
// MAIN RECOVERY TEST SUITE
// ========================================

export async function runDeliveryRecoveryTests(
  env,
  tenantId
) {

  const startedAt = new Date().toISOString();

  if (!safetyEnabled(env)) {

    return {

      success: false,

      code: "AUTOMATION_SWITCHES_MUST_BE_DISABLED",

      testMode: true,

      testsExecuted: 0,

      emailsSent: 0

    };

  }

  if (!env?.DB || !validId(tenantId)) {

    return {

      success: false,

      code: "RECOVERY_TEST_NOT_CONFIGURED",

      testMode: true,

      testsExecuted: 0,

      emailsSent: 0

    };

  }

  const tenantVerified =
    await verifyTestTenant(

      env.DB,

      tenantId

    );

  if (!tenantVerified) {

    return {

      success: false,

      code: "RECOVERY_TEST_TENANT_NOT_FOUND",

      testMode: true,

      testsExecuted: 0,

      emailsSent: 0

    };

  }

  const results = [];

  for (const testCase of TEST_CASES) {

    const result = await runRecoveryCase(

      env,

      tenantId,

      testCase

    );

    results.push(result);

    // Stop immediately if a test fails.
    // Do not create additional fixtures
    // until the failure is investigated.

    if (!result.success) {

      break;

    }

  }

  const passedTests = results.filter(

    result => result.success

  ).length;

  const failedTests = results.filter(

    result => !result.success

  ).length;

  const cleanupFailures = results.filter(

    result => !result.cleanupSuccessful

  ).length;

  const allTestsPassed = (

    results.length === TEST_CASES.length &&

    passedTests === TEST_CASES.length &&

    cleanupFailures === 0

  );

  return {

    success: allTestsPassed,

    code: allTestsPassed

      ? "DELIVERY_RECOVERY_TESTS_PASSED"

      : "DELIVERY_RECOVERY_TESTS_FAILED",

    testMode: true,

    startedAt,

    completedAt: new Date().toISOString(),

    tenantVerified,

    expectedTests: TEST_CASES.length,

    testsExecuted: results.length,

    passedTests,

    failedTests,

    cleanupFailures,

    manualReviewRequired: !allTestsPassed,

    emailsSent: 0,

    results

  };

}
