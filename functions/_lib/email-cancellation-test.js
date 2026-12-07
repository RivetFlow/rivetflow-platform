const TEST_CASES = [
  {
    name: "cancelApprovedEmail",
    status: "approved",
    expectedStatus: "cancelled"
  },
  {
    name: "cancelBeforeProviderRequest",
    status: "processing",
    expectedStatus: "cancelled"
  },
  {
    name: "cancelAfterProviderRequest",
    status: "processing",
    providerStarted: true,
    expectedStatus: "processing"
  },
  {
    name: "cancelUncertainDelivery",
    status: "delivery_unknown",
    providerStarted: true,
    expectedStatus: "delivery_unknown"
  },
  {
    name: "cancelFutureFollowUps",
    status: "approved",
    futureEmail: true,
    expectedStatus: "cancelled"
  },
  {
    name: "duplicateCancellation",
    status: "approved",
    repeatCancellation: true,
    expectedStatus: "cancelled"
  },
  {
    name: "reclaimCancelledEmail",
    status: "approved",
    testReclaim: true,
    expectedStatus: "cancelled"
  },
  {
    name: "crossTenantCancellation",
    status: "approved",
    crossTenant: true,
    expectedStatus: "approved"
  }
];

const FIXTURE_MESSAGE =
  "Synthetic cancellation test fixture only.";

const TEST_PREFIX =
  "cancellation-test-";


// ========================================
// SAFETY CONTROLS
// ========================================

export function cancellationTestingEnabled(env) {

  return (
    env.EMAIL_PROCESSOR_ENABLED === "false" &&
    env.EMAIL_DELIVERY_ENABLED === "false"
  );

}

function requireSafety(env) {

  if (!cancellationTestingEnabled(env)) {

    throw new Error(
      "Both automation switches must be disabled."
    );

  }

  if (!env.DB) {

    throw new Error(
      "Database unavailable."
    );

  }

}

function validId(value) {

  return (
    typeof value === "string" &&
    /^[a-zA-Z0-9_-]{1,128}$/.test(value)
  );

}

function requireId(value) {

  if (!validId(value)) {

    throw new Error(
      "Invalid test identifier."
    );

  }

}

export function getCancellationTestCases() {

  return TEST_CASES.map(
    item => ({ ...item })
  );

}


// ========================================
// VERIFY TEST WORKSPACE
// ========================================

async function verifyOwner(
  db,
  tenantId,
  ownerId
) {

  const owner = await db.prepare(`
    SELECT
      tm.user_id,
      tm.tenant_id

    FROM tenant_members tm

    JOIN tenants t
      ON t.id = tm.tenant_id

    WHERE tm.tenant_id = ?
      AND tm.user_id = ?
      AND tm.role = 'owner'

    LIMIT 1
  `).bind(
    tenantId,
    ownerId
  ).first();

  return Boolean(owner);

}


// ========================================
// CREATE SYNTHETIC TEST FIXTURE
// ========================================

export async function createCancellationFixture(
  env,
  tenantId,
  ownerId,
  testName
) {

  requireSafety(env);
  requireId(tenantId);
  requireId(ownerId);

  const testCase = TEST_CASES.find(
    item => item.name === testName
  );

  if (!testCase) {

    throw new Error(
      "Unknown cancellation test."
    );

  }

  if (
    !await verifyOwner(
      env.DB,
      tenantId,
      ownerId
    )
  ) {

    throw new Error(
      "Test workspace owner could not be verified."
    );

  }

  const leadId = crypto.randomUUID();

  const sequenceId = crypto.randomUUID();

  const queueId = crypto.randomUUID();

  const claimToken = crypto.randomUUID();

  const futureQueueId = testCase.futureEmail
    ? crypto.randomUUID()
    : null;

  const recipientEmail =
    `cancellation-${queueId}@rivetflow.invalid`;

  const now =
    new Date().toISOString();

  const futureDate =
    new Date(
      Date.now() + 86400000
    ).toISOString();

  const processingStartedAt =
    testCase.status === "processing"
      ? now
      : null;

  const deliveryClaimToken =
    testCase.status === "processing"
      ? claimToken
      : null;

  const providerRequestStartedAt =
    testCase.providerStarted
      ? now
      : null;

  const deliveryUnknownAt =
    testCase.status === "delivery_unknown"
      ? now
      : null;

  const attemptCount =
    testCase.providerStarted ? 1 : 0;

  const fixture = {

    testName,

    tenantId,

    ownerId,

    leadId,

    sequenceId,

    queueId,

    futureQueueId,

    recipientEmail,

    initialStatus: testCase.status,

    expectedStatus: testCase.expectedStatus,

    deliveryClaimToken,

    processingStartedAt,

    providerRequestStartedAt,

    deliveryUnknownAt,

    attemptCount,

    createdAt: now

  };


  // ======================================
  // SYNTHETIC LEAD
  // ======================================

  const createLead = env.DB.prepare(`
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
      ?1,
      ?2,
      ?3,
      ?4,
      'Cancellation testing',
      ?5,
      'new',
      'normal',
      'general',
      0,
      ?6
    )
  `).bind(
    leadId,
    tenantId,
    `Cancellation Test ${testName}`,
    recipientEmail,
    FIXTURE_MESSAGE,
    now
  );


  // ======================================
  // SYNTHETIC SEQUENCE
  // ======================================

  const createSequence = env.DB.prepare(`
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
      ?1,
      ?2,
      ?3,
      ?4,
      'active',
      0,
      ?5,
      ?5,
      ?5,
      ?5
    )
  `).bind(
    sequenceId,
    tenantId,
    leadId,
    recipientEmail,
    now
  );


  // ======================================
  // SYNTHETIC DELIVERY QUEUE ITEM
  // ======================================

  const createQueue = env.DB.prepare(`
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
      delivery_unknown_at,
      provider,
      idempotency_key,
      created_at,
      updated_at
    )

    VALUES (
      ?1,
      ?2,
      ?3,
      ?4,
      1,
      ?5,
      'cancellation@rivetflow.invalid',
      'Synthetic cancellation test',
      'This email must never be sent.',
      ?6,
      ?7,
      ?7,
      ?8,
      ?7,
      1,
      ?9,
      ?10,
      ?11,
      ?12,
      ?13,
      'resend',
      ?14,
      ?7,
      ?7
    )
  `).bind(
    queueId,
    tenantId,
    leadId,
    sequenceId,
    recipientEmail,
    testCase.status,
    now,
    ownerId,
    attemptCount,
    deliveryClaimToken,
    processingStartedAt,
    providerRequestStartedAt,
    deliveryUnknownAt,
    `${TEST_PREFIX}${queueId}`
  );

  const statements = [
    createLead,
    createSequence,
    createQueue
  ];


  // ======================================
  // OPTIONAL FUTURE FOLLOW-UP
  // ======================================

  if (futureQueueId) {

    statements.push(
      env.DB.prepare(`
        INSERT INTO email_delivery_queue (
          id,
          tenant_id,
          lead_id,
          sequence_id,
          step_number,
          recipient_email,
          sender_email,
          status,
          scheduled_at,
          generation_attempt_count,
          attempt_count,
          provider,
          idempotency_key,
          created_at,
          updated_at
        )

        VALUES (
          ?1,
          ?2,
          ?3,
          ?4,
          2,
          ?5,
          'cancellation@rivetflow.invalid',
          'pending',
          ?6,
          0,
          0,
          'resend',
          ?7,
          ?8,
          ?8
        )
      `).bind(
        futureQueueId,
        tenantId,
        leadId,
        sequenceId,
        recipientEmail,
        futureDate,
        `${TEST_PREFIX}${futureQueueId}`,
        now
      )
    );

  }

  requireSafety(env);

  const results =
    await env.DB.batch(statements);

  if (
    results.length !== statements.length ||

    !results.every(
      result => result.meta?.changes === 1
    )
  ) {

    throw new Error(
      "Synthetic fixture creation requires review."
    );

  }

  return fixture;

}


// ========================================
// READ SYNTHETIC FIXTURE STATE
// ========================================

export async function readCancellationFixture(
  env,
  fixture
) {

  requireSafety(env);

  requireId(fixture.tenantId);
  requireId(fixture.leadId);
  requireId(fixture.sequenceId);
  requireId(fixture.queueId);

  const result = await env.DB.prepare(`
    SELECT
      q.*,

      s.status AS sequence_status,

      s.current_step,

      s.next_send_at,

      s.stopped_at,

      s.stop_reason,

      l.message AS fixture_message,

      l.email AS fixture_email

    FROM email_delivery_queue q

    JOIN email_follow_up_sequences s
      ON s.id = q.sequence_id
      AND s.tenant_id = q.tenant_id
      AND s.lead_id = q.lead_id

    JOIN leads l
      ON l.id = q.lead_id
      AND l.tenant_id = q.tenant_id

    WHERE q.tenant_id = ?1
      AND q.lead_id = ?2
      AND q.sequence_id = ?3
      AND q.recipient_email = ?4

      AND l.message = ?5
      AND l.email = ?4

    ORDER BY q.step_number ASC
  `).bind(
    fixture.tenantId,
    fixture.leadId,
    fixture.sequenceId,
    fixture.recipientEmail,
    FIXTURE_MESSAGE
  ).all();

  return result.results || [];

}


// ========================================
// VERIFY FIXTURE IDENTITY
// ========================================

function fixtureMatches(
  fixture,
  row
) {

  return Boolean(

    row &&

    row.id === fixture.queueId &&

    row.tenant_id === fixture.tenantId &&

    row.lead_id === fixture.leadId &&

    row.sequence_id === fixture.sequenceId &&

    row.recipient_email ===
      fixture.recipientEmail &&

    row.recipient_email ===
      `cancellation-${fixture.queueId}@rivetflow.invalid` &&

    row.idempotency_key ===
      `${TEST_PREFIX}${fixture.queueId}` &&

    row.fixture_message === FIXTURE_MESSAGE &&

    row.fixture_email === fixture.recipientEmail

  );

}


// ========================================
// VERIFY DELIVERY EVIDENCE
// ========================================

function evidencePreserved(
  fixture,
  row
) {

  return Boolean(

    row &&

    row.attempt_count ===
      fixture.attemptCount &&

    row.provider_request_started_at ===
      fixture.providerRequestStartedAt &&

    row.delivery_unknown_at ===
      fixture.deliveryUnknownAt &&

    row.provider_message_id === null &&

    row.communication_id === null &&

    row.sent_at === null

  );

}


// ========================================
// VERIFY CANCELLATION OUTCOME
// ========================================

export async function verifyCancellationFixture(
  env,
  fixture
) {

  requireSafety(env);

  const testCase = TEST_CASES.find(
    item => item.name === fixture.testName
  );

  if (!testCase) {

    throw new Error(
      "Unknown cancellation test."
    );

  }

  const rows =
    await readCancellationFixture(
      env,
      fixture
    );

  const current = rows.find(
    row => row.id === fixture.queueId
  );

  const future = rows.find(
    row => row.id === fixture.futureQueueId
  );

  const fixtureVerified =
    fixtureMatches(fixture, current) &&

    rows.length === (
      fixture.futureQueueId ? 2 : 1
    );

  const statusVerified =
    current?.status ===
      testCase.expectedStatus;

  const deliveryEvidencePreserved =
    evidencePreserved(
      fixture,
      current
    );

  const sequenceStateVerified =
    testCase.crossTenant

      ? (
        current?.sequence_status === "active" &&
        current?.current_step === 0 &&
        current?.next_send_at === fixture.createdAt &&
        current?.stopped_at === null &&
        current?.stop_reason === null
      )

      : (
        current?.sequence_status === "stopped" &&
        current?.current_step === 0 &&
        current?.next_send_at === null &&
        Boolean(current?.stopped_at) &&
        current?.stop_reason === "OWNER_CANCELLED"
      );

  let claimStateVerified = false;

  let cancellationMetadataVerified = false;

  if (testCase.expectedStatus === "cancelled") {

    claimStateVerified =

      current?.delivery_claim_token === null &&

      current?.processing_started_at === null &&

      current?.generation_claim_token === null &&

      current?.next_retry_at === null;

    cancellationMetadataVerified =

      Boolean(current?.cancelled_at) &&

      current?.cancellation_reason ===
        "OWNER_CANCELLED";

  } else {

    claimStateVerified =

      current?.delivery_claim_token ===
        fixture.deliveryClaimToken &&

      current?.processing_started_at ===
        fixture.processingStartedAt;

    cancellationMetadataVerified =

      current?.cancelled_at === null &&

      current?.cancellation_reason === null;

  }

  const futureEmailsVerified =

    !testCase.futureEmail ||

    Boolean(

      future &&

      future.id === fixture.futureQueueId &&

      future.step_number === 2 &&

      future.idempotency_key ===
        `${TEST_PREFIX}${fixture.futureQueueId}` &&

      future.status === "cancelled" &&

      future.cancellation_reason ===
        "OWNER_CANCELLED" &&

      future.cancelled_at &&

      future.attempt_count === 0 &&

      future.delivery_claim_token === null &&

      future.processing_started_at === null &&

      future.provider_request_started_at === null &&

      future.delivery_unknown_at === null &&

      future.provider_message_id === null &&

      future.communication_id === null &&

      future.sent_at === null

    );

  const zeroActualDeliveryActivity =

    rows.length > 0 &&

    rows.every(row =>

      row.provider_message_id === null &&

      row.communication_id === null &&

      row.sent_at === null

    );

  const success = [

    fixtureVerified,

    statusVerified,

    sequenceStateVerified,

    claimStateVerified,

    cancellationMetadataVerified,

    deliveryEvidencePreserved,

    futureEmailsVerified,

    zeroActualDeliveryActivity

  ].every(Boolean);

  return {

    success,

    testName: fixture.testName,

    queueId: fixture.queueId,

    expectedStatus:
      testCase.expectedStatus,

    actualStatus:
      current?.status || null,

    sequenceStatus:
      current?.sequence_status || null,

    fixtureVerified,

    statusVerified,

    sequenceStateVerified,

    claimStateVerified,

    cancellationMetadataVerified,

    deliveryEvidencePreserved,

    futureEmailsVerified,

    zeroActualDeliveryActivity,

    requiresRepeatAction:
      testCase.repeatCancellation === true,

    requiresReclaimTest:
      testCase.testReclaim === true,

    requiresCrossTenantRequest:
      testCase.crossTenant === true,

    emailsSent: 0

  };

}


// ========================================
// CLEAN UP SYNTHETIC FIXTURE
// ========================================

export async function cleanupCancellationFixture(
  env,
  fixture
) {

  requireSafety(env);

  const rows =
    await readCancellationFixture(
      env,
      fixture
    );

  const current = rows.find(
    row => row.id === fixture.queueId
  );

  if (
    !fixtureMatches(fixture, current) ||

    !evidencePreserved(fixture, current)
  ) {

    return {
      success: false,
      code: "FIXTURE_CLEANUP_REQUIRES_REVIEW"
    };

  }

  const expectedIds = [
    fixture.queueId
  ];

  if (fixture.futureQueueId) {

    expectedIds.push(
      fixture.futureQueueId
    );

  }

  if (
    rows.length !== expectedIds.length ||

    !rows.every(row =>

      expectedIds.includes(row.id) &&

      row.idempotency_key ===
        `${TEST_PREFIX}${row.id}` &&

      row.provider_message_id === null &&

      row.communication_id === null &&

      row.sent_at === null

    )
  ) {

    return {
      success: false,
      code: "UNEXPECTED_FIXTURE_STATE"
    };

  }

  const statements = rows.map(row =>

    env.DB.prepare(`
      DELETE FROM email_delivery_queue

      WHERE id = ?1
        AND tenant_id = ?2
        AND lead_id = ?3
        AND sequence_id = ?4
        AND recipient_email = ?5
        AND idempotency_key = ?6

        AND provider_message_id IS NULL
        AND communication_id IS NULL
        AND sent_at IS NULL

        AND attempt_count = ?7

        AND provider_request_started_at IS ?8

        AND delivery_unknown_at IS ?9

        AND status = ?10

        AND updated_at IS ?11
    `).bind(
      row.id,
      fixture.tenantId,
      fixture.leadId,
      fixture.sequenceId,
      fixture.recipientEmail,
      `${TEST_PREFIX}${row.id}`,
      row.attempt_count,
      row.provider_request_started_at,
      row.delivery_unknown_at,
      row.status,
      row.updated_at
    )

  );


  // ======================================
  // REMOVE EMPTY SYNTHETIC SEQUENCE
  // ======================================

  statements.push(

    env.DB.prepare(`
      DELETE FROM email_follow_up_sequences

      WHERE id = ?1
        AND tenant_id = ?2
        AND lead_id = ?3
        AND recipient_email = ?4

        AND NOT EXISTS (
          SELECT 1

          FROM email_delivery_queue q

          WHERE q.sequence_id = ?1
        )
    `).bind(
      fixture.sequenceId,
      fixture.tenantId,
      fixture.leadId,
      fixture.recipientEmail
    )

  );


  // ======================================
  // REMOVE EMPTY SYNTHETIC LEAD
  // ======================================

  statements.push(

    env.DB.prepare(`
      DELETE FROM leads

      WHERE id = ?1
        AND tenant_id = ?2
        AND email = ?3
        AND message = ?4

        AND NOT EXISTS (
          SELECT 1

          FROM email_follow_up_sequences s

          WHERE s.lead_id = ?1
        )

        AND NOT EXISTS (
          SELECT 1

          FROM email_delivery_queue q

          WHERE q.lead_id = ?1
        )

        AND NOT EXISTS (
          SELECT 1

          FROM lead_communications c

          WHERE c.lead_id = ?1
        )

        AND NOT EXISTS (
          SELECT 1

          FROM inbox_messages m

          WHERE m.lead_id = ?1
        )
    `).bind(
      fixture.leadId,
      fixture.tenantId,
      fixture.recipientEmail,
      FIXTURE_MESSAGE
    )

  );

  requireSafety(env);

  const results =
    await env.DB.batch(statements);

  const success =

    results.length === statements.length &&

    results.every(
      result => result.meta?.changes === 1
    );

  return {

    success,

    code: success

      ? "CANCELLATION_FIXTURE_REMOVED"

      : "FIXTURE_CLEANUP_REQUIRES_REVIEW",

    removedQueueEntries:

      results
        .slice(0, rows.length)
        .reduce(
          (total, result) =>
            total + Number(
              result.meta?.changes || 0
            ),
          0
        ),

    emailsSent: 0

  };

}
