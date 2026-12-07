
import {
  validateSimulatedDelivery,
  simulateProviderAttempt,
  validateClaimedDelivery,
  authorizeProviderAttempt
} from "./email-delivery-preflight.js";

import {
  getVerifiedSender,
  getBusinessReplyAddress
} from "./email-delivery.js";

const TEST_PREFIX = "preflight-test-";
const TEST_TENANT_NAME = "Internal Preflight Test";
const TEST_MESSAGE = "Synthetic preflight safety testing only.";
const TEST_CONSENT_SOURCE = "internal_preflight_test";
const TEST_DOMAIN = "preflight.rivetflow.invalid";


// ========================================
// TEST SCENARIOS
// ========================================

const TEST_CASES = [
  {
    name: "validDeliveryClaim",
    expected: "simulated"
  },
  {
    name: "incorrectClaimToken",
    expected: "blocked",
    code: "DELIVERY_CLAIM_NOT_FOUND"
  },
  {
    name: "expiredDeliveryClaim",
    expected: "blocked",
    code: "FINAL_ELIGIBILITY_REJECTED"
  },
  {
    name: "cancelledEmail",
    expected: "blocked",
    code: "DELIVERY_CLAIM_NOT_FOUND"
  },
  {
    name: "stoppedSequence",
    expected: "blocked",
    code: "SEQUENCE_NOT_ACTIVE"
  },
  {
    name: "withdrawnConsent",
    expected: "blocked",
    code: "FINAL_ELIGIBILITY_REJECTED"
  },
  {
    name: "expiredConsent",
    expected: "blocked",
    code: "FINAL_ELIGIBILITY_REJECTED"
  },
  {
    name: "customerAlreadyReplied",
    expected: "blocked",
    code: "FINAL_ELIGIBILITY_REJECTED"
  },
  {
    name: "inactiveSubscription",
    expected: "blocked",
    code: "FINAL_ELIGIBILITY_REJECTED"
  },
  {
    name: "unverifiedSender",
    expected: "blocked",
    code: "SENDER_NOT_VERIFIED"
  },
  {
    name: "removedApprovingOwner",
    expected: "blocked",
    code: "FINAL_ELIGIBILITY_REJECTED"
  },
  {
    name: "dailyLimitExceeded",
    expected: "blocked",
    code: "FINAL_ELIGIBILITY_REJECTED"
  },
  {
    name: "duplicateProviderAuthorization",
    expected: "duplicate_blocked"
  },
  {
    name: "reservedRecipientAddress",
    expected: "blocked",
    code: "RESERVED_RECIPIENT_BLOCKED"
  }
];


// ========================================
// BASIC HELPERS
// ========================================

function uuid() {
  return crypto.randomUUID();
}

function nowISO() {
  return new Date().toISOString();
}

function offsetISO(milliseconds) {
  return new Date(
    Date.now() + milliseconds
  ).toISOString();
}

function validId(value) {
  return (
    typeof value === "string" &&
    /^[a-zA-Z0-9_-]{1,128}$/.test(value)
  );
}

function validEmail(value) {
  return (
    typeof value === "string" &&
    value.length <= 254 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
  );
}

function switchesDisabled(env) {
  return (
    env?.EMAIL_PROCESSOR_ENABLED === "false" &&
    env?.EMAIL_DELIVERY_ENABLED === "false"
  );
}

function requireCondition(condition, code) {
  if (!condition) {
    throw new Error(code);
  }
}

function changed(result) {
  return Number(result?.meta?.changes || 0);
}

function safeError(error) {
  const message = String(error?.message || "");

  return /^[A-Z][A-Z0-9_]{0,149}$/.test(message)
    ? message
    : "PREFLIGHT_TEST_DATABASE_OR_RUNTIME_ERROR";
}

function statement(db, sql, ...values) {
  return db.prepare(sql).bind(...values);
}

async function executeOne(db, sql, ...values) {
  const result = await statement(
    db,
    sql,
    ...values
  ).run();

  requireCondition(
    changed(result) === 1,
    "UNEXPECTED_DATABASE_CHANGE_COUNT"
  );

  return result;
}

function sameState(first, second) {
  return JSON.stringify(first) === JSON.stringify(second);
}


// ========================================
// RESTRICTED SIMULATION ENVIRONMENT
// ========================================

function createTestEnvironment(env) {
  requireCondition(
    switchesDisabled(env),
    "AUTOMATION_SWITCHES_MUST_BE_DISABLED"
  );

  requireCondition(
    Boolean(env?.DB),
    "DATABASE_UNAVAILABLE"
  );

  // No provider credentials or AI bindings
  // are passed to the simulation functions.
  // Both switches remain disabled.

  return Object.freeze({
    DB: env.DB,
    EMAIL_PROCESSOR_ENABLED: "false",
    EMAIL_DELIVERY_ENABLED: "false"
  });
}


// ========================================
// SOURCE CONFIGURATION
// ========================================

async function loadSourceConfiguration(
  db,
  tenantId,
  ownerId
) {
  const owner = await statement(
    db,
    `
      SELECT user_id
      FROM tenant_members
      WHERE tenant_id = ?
        AND user_id = ?
        AND role = 'owner'
      LIMIT 1
    `,
    tenantId,
    ownerId
  ).first();

  requireCondition(
    Boolean(owner),
    "SOURCE_OWNER_REQUIRED"
  );

  const sender = await getVerifiedSender(
    db,
    tenantId
  );

  requireCondition(
    sender.ok === true,
    "SOURCE_VERIFIED_SENDER_REQUIRED"
  );

  const inbox = await getBusinessReplyAddress(
    db,
    tenantId
  );

  requireCondition(
    inbox.ok === true,
    "SOURCE_BUSINESS_INBOX_REQUIRED"
  );

  const settings = await statement(
    db,
    `
      SELECT
        sender_email,
        sender_name,
        domain,
        resend_domain_id
      FROM tenant_email_settings
      WHERE tenant_id = ?
        AND verification_status = 'verified'
      LIMIT 1
    `,
    tenantId
  ).first();

  requireCondition(
    Boolean(settings?.resend_domain_id),
    "SOURCE_SENDER_CONFIGURATION_REQUIRED"
  );

  requireCondition(
    validEmail(sender.senderEmail),
    "INVALID_SOURCE_SENDER"
  );

  requireCondition(
    typeof sender.senderName === "string" &&
    sender.senderName.trim().length > 0,
    "SOURCE_SENDER_NAME_REQUIRED"
  );

  return {
    senderEmail: sender.senderEmail,
    senderName: sender.senderName.trim(),
    domain: settings.domain,
    resendDomainId: settings.resend_domain_id
  };
}


// ========================================
// LEFTOVER FIXTURE DETECTION
// ========================================

async function verifyNoExistingFixtures(db) {
  const result = await statement(
    db,
    `
      SELECT
        (
          SELECT COUNT(*)
          FROM tenants
          WHERE id LIKE ?1
        ) +
        (
          SELECT COUNT(*)
          FROM "user"
          WHERE id LIKE ?1
        ) +
        (
          SELECT COUNT(*)
          FROM email_delivery_queue
          WHERE idempotency_key LIKE ?1
        ) AS total
    `,
    TEST_PREFIX + "%"
  ).first();

  requireCondition(
    Number(result?.total) === 0,
    "EXISTING_PREFLIGHT_FIXTURES_REQUIRE_REVIEW"
  );
}


// ========================================
// BUILD SYNTHETIC FIXTURE
// ========================================

function buildFixture(source, testName) {
  const tenantId = TEST_PREFIX + uuid();
  const ownerId = TEST_PREFIX + uuid();
  const queueId = uuid();

  const recipientEmail =
    TEST_PREFIX +
    queueId +
    "@" +
    TEST_DOMAIN;

  const ownerEmail =
    ownerId +
    "@users.rivetflow.invalid";

  const replyAddress =
    "preflight-inbox-" +
    uuid() +
    "@rivetflow.invalid";

  return {
    testName,
    tenantId,
    ownerId,
    ownerEmail,
    memberId: uuid(),
    subscriptionId: uuid(),
    leadId: uuid(),
    sequenceId: uuid(),
    queueId,
    consentId: uuid(),
    claimToken: uuid(),
    inboxId: uuid(),
    inboundMessageId: uuid(),
    inboundProviderMessageId: TEST_PREFIX + uuid(),
    extraQueueId: uuid(),

    // No public chatbot key is issued.
    publicKey: null,

    recipientEmail,
    replyAddress,

    senderEmail: source.senderEmail,
    senderName: source.senderName,
    domain: source.domain,
    resendDomainId: source.resendDomainId,

    idempotencyKey: TEST_PREFIX + queueId,

    createdAt: offsetISO(-60000),
    approvedAt: offsetISO(-30000),
    processingStartedAt: nowISO(),
    expiresAt: offsetISO(86400000),
    subscriptionEndsAt: offsetISO(30 * 86400000)
  };
}


// ========================================
// CREATE ISOLATED FIXTURE
// ========================================

async function createFixture(db, f) {
  const operations = [

    // Independent synthetic user.
    // No password, account or session is created.

    statement(
      db,
      `
        INSERT INTO "user" (
          id,
          name,
          email,
          emailVerified,
          createdAt,
          updatedAt
        )
        VALUES (
          ?,
          'Internal Preflight Test User',
          ?,
          0,
          ?,
          ?
        )
      `,
      f.ownerId,
      f.ownerEmail,
      f.createdAt,
      f.createdAt
    ),

    statement(
      db,
      `
        INSERT INTO tenants (
          id,
          business_name,
          public_key
        )
        VALUES (?, ?, NULL)
      `,
      f.tenantId,
      TEST_TENANT_NAME
    ),

    statement(
      db,
      `
        INSERT INTO tenant_members (
          id,
          tenant_id,
          user_id,
          role
        )
        VALUES (?, ?, ?, 'owner')
      `,
      f.memberId,
      f.tenantId,
      f.ownerId
    ),

    statement(
      db,
      `
        INSERT INTO tenant_subscriptions (
          id,
          tenant_id,
          plan_key,
          status,
          billing_provider,
          current_period_end
        )
        VALUES (
          ?,
          ?,
          'standard',
          'active',
          'stripe',
          ?
        )
      `,
      f.subscriptionId,
      f.tenantId,
      f.subscriptionEndsAt
    ),

    statement(
      db,
      `
        INSERT INTO tenant_email_settings (
          tenant_id,
          sender_email,
          sender_name,
          domain,
          resend_domain_id,
          verification_status
        )
        VALUES (?, ?, ?, ?, ?, 'verified')
      `,
      f.tenantId,
      f.senderEmail,
      f.senderName,
      f.domain,
      f.resendDomainId
    ),

    statement(
      db,
      `
        INSERT INTO tenant_inboxes (
          id,
          tenant_id,
          recipient_email,
          is_active
        )
        VALUES (?, ?, ?, 1)
      `,
      f.inboxId,
      f.tenantId,
      f.replyAddress
    ),

    statement(
      db,
      `
        INSERT INTO tenant_email_automation_settings (
          tenant_id,
          enabled,
          sending_mode,
          first_follow_up_days,
          second_follow_up_days,
          final_follow_up_days,
          stop_on_reply,
          daily_email_limit
        )
        VALUES (
          ?,
          1,
          'approval',
          1,
          3,
          7,
          1,
          25
        )
      `,
      f.tenantId
    ),

    statement(
      db,
      `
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
          ?,
          ?,
          'Preflight Safety Test',
          ?,
          'Internal testing',
          ?,
          'new',
          'normal',
          'general',
          0,
          ?
        )
      `,
      f.leadId,
      f.tenantId,
      f.recipientEmail,
      TEST_MESSAGE,
      f.createdAt
    ),

    statement(
      db,
      `
        INSERT INTO customer_email_permissions (
          id,
          tenant_id,
          email,
          consent_status,
          consent_source,
          consent_evidence,
          consent_granted_at,
          consent_expires_at
        )
        VALUES (
          ?,
          ?,
          ?,
          'granted',
          ?,
          'Synthetic testing consent only.',
          ?,
          ?
        )
      `,
      f.consentId,
      f.tenantId,
      f.recipientEmail,
      TEST_CONSENT_SOURCE,
      f.createdAt,
      f.expiresAt
    ),

    statement(
      db,
      `
        INSERT INTO email_follow_up_sequences (
          id,
          tenant_id,
          lead_id,
          recipient_email,
          status,
          current_step,
          next_send_at,
          started_at
        )
        VALUES (
          ?,
          ?,
          ?,
          ?,
          'active',
          0,
          ?,
          ?
        )
      `,
      f.sequenceId,
      f.tenantId,
      f.leadId,
      f.recipientEmail,
      f.createdAt,
      f.createdAt
    ),

    statement(
      db,
      `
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
          provider,
          idempotency_key
        )
        VALUES (
          ?,
          ?,
          ?,
          ?,
          1,
          ?,
          ?,
          'Synthetic preflight test',
          'Internal simulation. Never send.',
          'processing',
          ?,
          ?,
          ?,
          ?,
          1,
          0,
          ?,
          ?,
          'resend',
          ?
        )
      `,
      f.queueId,
      f.tenantId,
      f.leadId,
      f.sequenceId,
      f.recipientEmail,
      f.senderEmail,
      f.createdAt,
      f.approvedAt,
      f.ownerId,
      f.approvedAt,
      f.claimToken,
      f.processingStartedAt,
      f.idempotencyKey
    )

  ];

  const results = await db.batch(operations);

  requireCondition(
    results.length === operations.length &&
    results.every(result => changed(result) === 1),
    "FIXTURE_CREATION_FAILED"
  );
}


// ========================================
// FIXTURE IDENTITY VERIFICATION
// ========================================

async function verifyFixtureIdentity(db, f) {
  requireCondition(
    f.tenantId.startsWith(TEST_PREFIX) &&
    f.ownerId.startsWith(TEST_PREFIX),
    "INVALID_TEST_FIXTURE_IDENTITY"
  );

  const tenant = await statement(
    db,
    `
      SELECT id, business_name, public_key
      FROM tenants
      WHERE id = ?
      LIMIT 1
    `,
    f.tenantId
  ).first();

  requireCondition(
    tenant &&
    tenant.business_name === TEST_TENANT_NAME &&
    tenant.public_key === null,
    "TEST_TENANT_IDENTITY_MISMATCH"
  );

  const user = await statement(
    db,
    `
      SELECT id, name, email, emailVerified
      FROM "user"
      WHERE id = ?
      LIMIT 1
    `,
    f.ownerId
  ).first();

  requireCondition(
    user &&
    user.name === "Internal Preflight Test User" &&
    user.email === f.ownerEmail &&
    Number(user.emailVerified) === 0,
    "TEST_USER_IDENTITY_MISMATCH"
  );

  const credentials = await statement(
    db,
    `
      SELECT
        (
          SELECT COUNT(*)
          FROM account
          WHERE userId = ?1
        ) +
        (
          SELECT COUNT(*)
          FROM session
          WHERE userId = ?1
        ) AS total
    `,
    f.ownerId
  ).first();

  requireCondition(
    Number(credentials?.total) === 0,
    "UNEXPECTED_TEST_USER_CREDENTIALS"
  );

  return true;
}


// ========================================
// LOAD QUEUE STATE
// ========================================

async function loadQueue(db, f) {
  return statement(
    db,
    `
      SELECT *
      FROM email_delivery_queue
      WHERE id = ?
        AND tenant_id = ?
        AND lead_id = ?
        AND sequence_id = ?
        AND idempotency_key = ?
      LIMIT 1
    `,
    f.queueId,
    f.tenantId,
    f.leadId,
    f.sequenceId,
    f.idempotencyKey
  ).first();
}

function noExternalEvidence(row) {
  return Boolean(
    row &&
    row.provider_message_id === null &&
    row.communication_id === null &&
    row.delivery_unknown_at === null &&
    row.sent_at === null
  );
}

function noAttemptRecorded(row) {
  return Boolean(
    noExternalEvidence(row) &&
    row.attempt_count === 0 &&
    row.provider_request_started_at === null
  );
}

function simulationRecorded(row) {
  return Boolean(
    noExternalEvidence(row) &&
    row.status === "processing" &&
    row.attempt_count === 1 &&
    row.provider_request_started_at
  );
}

function safeSimulationResponse(result) {
  return Boolean(
    result &&
    result.providerAuthorized === false &&
    result.emailSent === false &&
    !Object.prototype.hasOwnProperty.call(
      result,
      "message"
    )
  );
}

function simulationSucceeded(result) {
  return Boolean(
    safeSimulationResponse(result) &&
    result.success === true &&
    result.testMode === true &&
    result.code ===
      "SIMULATED_PROVIDER_ATTEMPT_RECORDED" &&
    result.simulatedAuthorization === true &&
    result.providerRequestsMade === 0 &&
    result.reconciliationRequired === false
  );
}

function blockedResponse(result, expectedCode) {
  return Boolean(
    safeSimulationResponse(result) &&
    result.success === false &&
    result.simulatedAuthorization === false &&
    result.code === expectedCode
  );
}


// ========================================
// APPLY TEST SCENARIO
// ========================================

async function applyScenario(db, f, name) {
  switch (name) {

    case "validDeliveryClaim":
    case "incorrectClaimToken":
    case "duplicateProviderAuthorization":
      return;

    case "expiredDeliveryClaim":

      await executeOne(
        db,
        `
          UPDATE email_delivery_queue
          SET processing_started_at = ?
          WHERE id = ?
            AND tenant_id = ?
        `,
        offsetISO(-10 * 60000),
        f.queueId,
        f.tenantId
      );

      return;

    case "cancelledEmail":

      await executeOne(
        db,
        `
          UPDATE email_delivery_queue
          SET
            status = 'cancelled',
            cancelled_at = CURRENT_TIMESTAMP,
            cancellation_reason = 'OWNER_CANCELLED',
            delivery_claim_token = NULL,
            processing_started_at = NULL
          WHERE id = ?
            AND tenant_id = ?
        `,
        f.queueId,
        f.tenantId
      );

      return;

    case "stoppedSequence":

      await executeOne(
        db,
        `
          UPDATE email_follow_up_sequences
          SET
            status = 'stopped',
            stopped_at = CURRENT_TIMESTAMP,
            stop_reason = 'OWNER_CANCELLED',
            next_send_at = NULL
          WHERE id = ?
            AND tenant_id = ?
        `,
        f.sequenceId,
        f.tenantId
      );

      return;

    case "withdrawnConsent":

      await executeOne(
        db,
        `
          UPDATE customer_email_permissions
          SET
            consent_status = 'withdrawn',
            opted_out_at = CURRENT_TIMESTAMP,
            opt_out_reason = 'Internal test'
          WHERE id = ?
            AND tenant_id = ?
        `,
        f.consentId,
        f.tenantId
      );

      return;

    case "expiredConsent":

      await executeOne(
        db,
        `
          UPDATE customer_email_permissions
          SET consent_expires_at = ?
          WHERE id = ?
            AND tenant_id = ?
        `,
        offsetISO(-1000),
        f.consentId,
        f.tenantId
      );

      return;

    case "customerAlreadyReplied":

      await executeOne(
        db,
        `
          INSERT INTO inbox_messages (
            id,
            tenant_id,
            lead_id,
            provider,
            provider_message_id,
            from_email,
            to_email,
            subject,
            body_text,
            status,
            received_at
          )
          VALUES (
            ?,
            ?,
            ?,
            'resend',
            ?,
            ?,
            ?,
            'Synthetic customer reply',
            'Internal test reply only.',
            'unread',
            ?
          )
        `,
        f.inboundMessageId,
        f.tenantId,
        f.leadId,
        f.inboundProviderMessageId,
        f.recipientEmail,
        JSON.stringify([f.replyAddress]),
        nowISO()
      );

      return;

    case "inactiveSubscription":

      await executeOne(
        db,
        `
          UPDATE tenant_subscriptions
          SET status = 'inactive'
          WHERE id = ?
            AND tenant_id = ?
        `,
        f.subscriptionId,
        f.tenantId
      );

      return;

    case "unverifiedSender":

      await executeOne(
        db,
        `
          UPDATE tenant_email_settings
          SET verification_status = 'pending'
          WHERE tenant_id = ?
        `,
        f.tenantId
      );

      return;

    case "removedApprovingOwner":

      await executeOne(
        db,
        `
          DELETE FROM tenant_members
          WHERE id = ?
            AND tenant_id = ?
            AND user_id = ?
        `,
        f.memberId,
        f.tenantId,
        f.ownerId
      );

      return;

    case "dailyLimitExceeded":

      await executeOne(
        db,
        `
          UPDATE tenant_email_automation_settings
          SET daily_email_limit = 1
          WHERE tenant_id = ?
        `,
        f.tenantId
      );

      await executeOne(
        db,
        `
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
            attempt_count,
            delivery_claim_token,
            processing_started_at,
            idempotency_key
          )
          VALUES (
            ?,
            ?,
            ?,
            ?,
            2,
            ?,
            ?,
            'Synthetic limit reservation',
            'Internal simulation only.',
            'processing',
            ?,
            ?,
            ?,
            ?,
            0,
            ?,
            ?,
            ?
          )
        `,
        f.extraQueueId,
        f.tenantId,
        f.leadId,
        f.sequenceId,
        f.recipientEmail,
        f.senderEmail,
        f.createdAt,
        f.approvedAt,
        f.ownerId,
        f.approvedAt,
        uuid(),
        nowISO(),
        TEST_PREFIX + f.extraQueueId
      );

      return;

    case "reservedRecipientAddress": {

      // Use a different reserved domain.
      // The simulation only permits its
      // exact designated fixture address.

      const reservedEmail =
        TEST_PREFIX +
        f.queueId +
        "@rivetflow.invalid";

      const results = await db.batch([

        statement(
          db,
          `
            UPDATE leads
            SET email = ?
            WHERE id = ?
              AND tenant_id = ?
          `,
          reservedEmail,
          f.leadId,
          f.tenantId
        ),

        statement(
          db,
          `
            UPDATE customer_email_permissions
            SET email = ?
            WHERE id = ?
              AND tenant_id = ?
          `,
          reservedEmail,
          f.consentId,
          f.tenantId
        ),

        statement(
          db,
          `
            UPDATE email_follow_up_sequences
            SET recipient_email = ?
            WHERE id = ?
              AND tenant_id = ?
          `,
          reservedEmail,
          f.sequenceId,
          f.tenantId
        ),

        statement(
          db,
          `
            UPDATE email_delivery_queue
            SET recipient_email = ?
            WHERE id = ?
              AND tenant_id = ?
          `,
          reservedEmail,
          f.queueId,
          f.tenantId
        )

      ]);

      requireCondition(
        results.every(result => changed(result) === 1),
        "RESERVED_RECIPIENT_FIXTURE_FAILED"
      );

      return;
    }

    default:
      throw new Error("UNKNOWN_PREFLIGHT_TEST");
  }
}


// ========================================
// SAFE FIXTURE CLEANUP
// ========================================

async function cleanupFixture(
  db,
  f,
  expectedAttempts
) {
  await verifyFixtureIdentity(db, f);

  const queueRows = await statement(
    db,
    `
      SELECT *
      FROM email_delivery_queue
      WHERE tenant_id = ?
      ORDER BY id
    `,
    f.tenantId
  ).all();

  const rows = queueRows.results || [];

  requireCondition(
    rows.length >= 1 &&
    rows.length <= 2,
    "UNEXPECTED_FIXTURE_QUEUE_COUNT"
  );

  for (const row of rows) {

    requireCondition(
      row.id === f.queueId ||
      row.id === f.extraQueueId,
      "UNEXPECTED_FIXTURE_QUEUE_ID"
    );

    requireCondition(
      row.idempotency_key === TEST_PREFIX + row.id &&
      row.lead_id === f.leadId &&
      row.sequence_id === f.sequenceId &&
      String(row.recipient_email).endsWith(".invalid") &&
      noExternalEvidence(row),
      "UNEXPECTED_DELIVERY_ACTIVITY"
    );

    const allowedAttempts =
      row.id === f.queueId
        ? expectedAttempts
        : 0;

    requireCondition(
      row.attempt_count === allowedAttempts,
      "UNEXPECTED_FIXTURE_ATTEMPT_COUNT"
    );

    requireCondition(
      allowedAttempts === 0
        ? row.provider_request_started_at === null
        : Boolean(row.provider_request_started_at),
      "UNEXPECTED_FIXTURE_ATTEMPT_TIMESTAMP"
    );
  }

  const communications = await statement(
    db,
    `
      SELECT COUNT(*) AS total
      FROM lead_communications
      WHERE tenant_id = ?
    `,
    f.tenantId
  ).first();

  requireCondition(
    Number(communications?.total) === 0,
    "UNEXPECTED_COMMUNICATION_ACTIVITY"
  );

  const operations = [

    statement(
      db,
      `
        DELETE FROM email_delivery_queue
        WHERE tenant_id = ?
          AND id IN (?, ?)
          AND idempotency_key = 'preflight-test-' || id
          AND provider_message_id IS NULL
          AND communication_id IS NULL
          AND sent_at IS NULL
          AND delivery_unknown_at IS NULL
          AND (
            (
              id = ?
              AND attempt_count = ?
            )
            OR
            (
              id = ?
              AND attempt_count = 0
              AND provider_request_started_at IS NULL
            )
          )
      `,
      f.tenantId,
      f.queueId,
      f.extraQueueId,
      f.queueId,
      expectedAttempts,
      f.extraQueueId
    ),

    statement(
      db,
      `
        DELETE FROM inbox_messages
        WHERE tenant_id = ?
          AND id = ?
          AND provider_message_id = ?
          AND body_text = 'Internal test reply only.'
      `,
      f.tenantId,
      f.inboundMessageId,
      f.inboundProviderMessageId
    ),

    statement(
      db,
      `
        DELETE FROM email_follow_up_sequences
        WHERE tenant_id = ?
          AND id = ?
          AND lead_id = ?
      `,
      f.tenantId,
      f.sequenceId,
      f.leadId
    ),

    statement(
      db,
      `
        DELETE FROM customer_email_permissions
        WHERE tenant_id = ?
          AND id = ?
          AND consent_source = ?
      `,
      f.tenantId,
      f.consentId,
      TEST_CONSENT_SOURCE
    ),

    statement(
      db,
      `
        DELETE FROM leads
        WHERE tenant_id = ?
          AND id = ?
          AND message = ?
      `,
      f.tenantId,
      f.leadId,
      TEST_MESSAGE
    ),

    statement(
      db,
      `
        DELETE FROM tenant_email_automation_settings
        WHERE tenant_id = ?
      `,
      f.tenantId
    ),

    statement(
      db,
      `
        DELETE FROM tenant_inboxes
        WHERE tenant_id = ?
          AND id = ?
          AND recipient_email = ?
      `,
      f.tenantId,
      f.inboxId,
      f.replyAddress
    ),

    statement(
      db,
      `
        DELETE FROM tenant_email_settings
        WHERE tenant_id = ?
      `,
      f.tenantId
    ),

    statement(
      db,
      `
        DELETE FROM tenant_subscriptions
        WHERE tenant_id = ?
          AND id = ?
      `,
      f.tenantId,
      f.subscriptionId
    ),

    statement(
      db,
      `
        DELETE FROM tenant_members
        WHERE tenant_id = ?
          AND id = ?
          AND user_id = ?
      `,
      f.tenantId,
      f.memberId,
      f.ownerId
    ),

    statement(
      db,
      `
        DELETE FROM tenants
        WHERE id = ?
          AND business_name = ?
          AND public_key IS NULL
      `,
      f.tenantId,
      TEST_TENANT_NAME
    ),

    statement(
      db,
      `
        DELETE FROM "user"
        WHERE id = ?
          AND email = ?
          AND name = 'Internal Preflight Test User'
          AND emailVerified = 0
          AND NOT EXISTS (
            SELECT 1
            FROM tenant_members
            WHERE user_id = "user".id
          )
          AND NOT EXISTS (
            SELECT 1
            FROM account
            WHERE userId = "user".id
          )
          AND NOT EXISTS (
            SELECT 1
            FROM session
            WHERE userId = "user".id
          )
      `,
      f.ownerId,
      f.ownerEmail
    )

  ];

  const results = await db.batch(operations);

  requireCondition(
    results.length === operations.length &&
    results.every(result => result.success === true),
    "FIXTURE_CLEANUP_FAILED"
  );

  const remaining = await statement(
    db,
    `
      SELECT
        (
          SELECT COUNT(*)
          FROM tenants
          WHERE id = ?1
        ) +
        (
          SELECT COUNT(*)
          FROM tenant_members
          WHERE tenant_id = ?1
            OR user_id = ?2
        ) +
        (
          SELECT COUNT(*)
          FROM tenant_subscriptions
          WHERE tenant_id = ?1
        ) +
        (
          SELECT COUNT(*)
          FROM tenant_email_settings
          WHERE tenant_id = ?1
        ) +
        (
          SELECT COUNT(*)
          FROM tenant_inboxes
          WHERE tenant_id = ?1
        ) +
        (
          SELECT COUNT(*)
          FROM tenant_email_automation_settings
          WHERE tenant_id = ?1
        ) +
        (
          SELECT COUNT(*)
          FROM leads
          WHERE tenant_id = ?1
        ) +
        (
          SELECT COUNT(*)
          FROM customer_email_permissions
          WHERE tenant_id = ?1
        ) +
        (
          SELECT COUNT(*)
          FROM email_follow_up_sequences
          WHERE tenant_id = ?1
        ) +
        (
          SELECT COUNT(*)
          FROM email_delivery_queue
          WHERE tenant_id = ?1
        ) +
        (
          SELECT COUNT(*)
          FROM inbox_messages
          WHERE tenant_id = ?1
        ) +
        (
          SELECT COUNT(*)
          FROM lead_communications
          WHERE tenant_id = ?1
        ) +
        (
          SELECT COUNT(*)
          FROM "user"
          WHERE id = ?2
        ) +
        (
          SELECT COUNT(*)
          FROM account
          WHERE userId = ?2
        ) +
        (
          SELECT COUNT(*)
          FROM session
          WHERE userId = ?2
        ) AS total
    `,
    f.tenantId,
    f.ownerId
  ).first();

  requireCondition(
    Number(remaining?.total) === 0,
    "FIXTURE_CLEANUP_INCOMPLETE"
  );

  return true;
}


// ========================================
// RUN SINGLE SAFETY TEST
// ========================================

async function runSingleTest(
  env,
  testEnv,
  source,
  test
) {
  const db = env.DB;
  const f = buildFixture(source, test.name);

  const report = {
    test: test.name,
    expected: test.expected,
    expectedCode: test.code || null,
    startedAt: nowISO(),
    success: false,
    initialStateVerified: false,
    productionDeliveryBlocked: false,
    positiveControlPassed: false,
    scenarioApplied: false,
    preflightCode: null,
    authorizationCode: null,
    duplicateAuthorizationCode: null,
    expectedOutcomeVerified: false,
    databaseStateVerified: false,
    zeroExternalProviderActivity: false,
    cleanupSuccessful: false,
    manualReviewRequired: false,
    simulatedAttempts: 0,
    providerRequestsMade: 0,
    emailsSent: 0,
    error: null,
    fixture: {
      tenantId: f.tenantId,
      ownerId: f.ownerId,
      leadId: f.leadId,
      sequenceId: f.sequenceId,
      queueId: f.queueId
    }
  };

  let fixtureCreated = false;
  let preserveEvidence = false;
  let expectedAttempts = 0;

  try {

    requireCondition(
      switchesDisabled(env),
      "AUTOMATION_SWITCHES_MUST_BE_DISABLED"
    );

    await createFixture(db, f);
    fixtureCreated = true;

    await verifyFixtureIdentity(db, f);

    const initial = await loadQueue(db, f);

    report.initialStateVerified = Boolean(
      initial &&
      initial.status === "processing" &&
      initial.delivery_claim_token === f.claimToken &&
      initial.approved_by === f.ownerId &&
      initial.recipient_email === f.recipientEmail &&
      noAttemptRecorded(initial)
    );

    requireCondition(
      report.initialStateVerified,
      "INITIAL_FIXTURE_STATE_INVALID"
    );

    // Confirm the production functions
    // refuse delivery while switches are off.

    const productionValidation =
      await validateClaimedDelivery(
        testEnv,
        initial,
        f.claimToken
      );

    const productionAuthorization =
      await authorizeProviderAttempt(
        testEnv,
        initial,
        f.claimToken
      );

    report.productionDeliveryBlocked = (
      blockedResponse(
        productionValidation,
        "DELIVERY_DISABLED"
      ) &&
      blockedResponse(
        productionAuthorization,
        "DELIVERY_DISABLED"
      )
    );

    if (!report.productionDeliveryBlocked) {
      preserveEvidence = true;
      throw new Error(
        "PRODUCTION_DELIVERY_NOT_BLOCKED"
      );
    }

    // Every negative scenario must first
    // demonstrate an eligible fixture.

    const positiveControl =
      await validateSimulatedDelivery(
        testEnv,
        initial,
        f.claimToken
      );

    report.positiveControlPassed = (
      safeSimulationResponse(positiveControl) &&
      positiveControl.success === true &&
      positiveControl.testMode === true &&
      positiveControl.simulatedAuthorization === false &&
      positiveControl.code ===
        "DELIVERY_PREFLIGHT_PASSED"
    );

    if (!report.positiveControlPassed) {
      report.preflightCode =
        positiveControl.code || null;

      throw new Error("POSITIVE_CONTROL_FAILED");
    }

    await applyScenario(db, f, test.name);

    report.scenarioApplied = true;

    const before = await loadQueue(db, f);

    requireCondition(
      noAttemptRecorded(before),
      "UNEXPECTED_INITIAL_PROVIDER_ACTIVITY"
    );

    const token =
      test.name === "incorrectClaimToken"
        ? uuid()
        : f.claimToken;

    const preflight =
      await validateSimulatedDelivery(
        testEnv,
        before,
        token
      );

    report.preflightCode =
      preflight.code || null;

    requireCondition(
      switchesDisabled(env),
      "AUTOMATION_SWITCHES_MUST_BE_DISABLED"
    );

    const authorization =
      await simulateProviderAttempt(
        testEnv,
        before,
        token
      );

    report.authorizationCode =
      authorization.code || null;

    const after = await loadQueue(db, f);

    if (
      !safeSimulationResponse(preflight) ||
      !safeSimulationResponse(authorization)
    ) {
      preserveEvidence = true;
      throw new Error("UNSAFE_SIMULATION_RESPONSE");
    }

    // ====================================
    // POSITIVE SIMULATION
    // ====================================

    if (test.expected === "simulated") {

      report.expectedOutcomeVerified = (
        preflight.success === true &&
        preflight.code ===
          "DELIVERY_PREFLIGHT_PASSED" &&
        simulationSucceeded(authorization)
      );

      report.databaseStateVerified =
        simulationRecorded(after);

      if (
        report.expectedOutcomeVerified &&
        report.databaseStateVerified
      ) {
        expectedAttempts = 1;
        report.simulatedAttempts = 1;
      } else {
        preserveEvidence = true;
      }

    }

    // ====================================
    // DUPLICATE SIMULATION
    // ====================================

    else if (
      test.expected === "duplicate_blocked"
    ) {

      if (
        !simulationSucceeded(authorization) ||
        !simulationRecorded(after)
      ) {
        preserveEvidence = true;
        throw new Error(
          "INITIAL_SIMULATION_FAILED"
        );
      }

      expectedAttempts = 1;
      report.simulatedAttempts = 1;

      const duplicate =
        await simulateProviderAttempt(
          testEnv,
          before,
          token
        );

      report.duplicateAuthorizationCode =
        duplicate.code || null;

      const finalState = await loadQueue(db, f);

      report.expectedOutcomeVerified =
        blockedResponse(
          duplicate,
          "DELIVERY_ALREADY_ATTEMPTED"
        );

      report.databaseStateVerified = (
        simulationRecorded(finalState) &&
        sameState(after, finalState)
      );

      if (
        !report.expectedOutcomeVerified ||
        !report.databaseStateVerified
      ) {
        preserveEvidence = true;
      }

    }

    // ====================================
    // NEGATIVE SIMULATION
    // ====================================

    else {

      report.expectedOutcomeVerified = (
        blockedResponse(preflight, test.code) &&
        blockedResponse(authorization, test.code)
      );

      report.databaseStateVerified = (
        noAttemptRecorded(after) &&
        sameState(before, after)
      );

      if (
        authorization.simulatedAuthorization === true ||
        !report.databaseStateVerified
      ) {
        preserveEvidence = true;
      }

    }

    const finalQueue = await loadQueue(db, f);

    report.zeroExternalProviderActivity =
      noExternalEvidence(finalQueue);

    requireCondition(
      report.expectedOutcomeVerified,
      "UNEXPECTED_AUTHORIZATION_OUTCOME"
    );

    requireCondition(
      report.databaseStateVerified,
      "DATABASE_STATE_VERIFICATION_FAILED"
    );

    requireCondition(
      report.zeroExternalProviderActivity,
      "UNEXPECTED_PROVIDER_ACTIVITY"
    );

  } catch (error) {

    report.error = safeError(error);

  } finally {

    if (
      fixtureCreated &&
      !preserveEvidence &&
      switchesDisabled(env)
    ) {

      try {

        report.cleanupSuccessful =
          await cleanupFixture(
            db,
            f,
            expectedAttempts
          );

      } catch (error) {

        report.cleanupSuccessful = false;
        report.manualReviewRequired = true;
        report.cleanupError = safeError(error);

      }

    }

    if (
      preserveEvidence ||
      !fixtureCreated ||
      !switchesDisabled(env)
    ) {
      report.manualReviewRequired = true;
    }

    report.success = Boolean(
      report.initialStateVerified &&
      report.productionDeliveryBlocked &&
      report.positiveControlPassed &&
      report.scenarioApplied &&
      report.expectedOutcomeVerified &&
      report.databaseStateVerified &&
      report.zeroExternalProviderActivity &&
      report.cleanupSuccessful &&
      !report.manualReviewRequired &&
      report.error === null
    );

    report.completedAt = nowISO();

  }

  return report;
}


// ========================================
// MAIN PREFLIGHT SAFETY TEST SUITE
// ========================================

export async function runPreflightSafetyTests(
  env,
  options = {}
) {
  const report = {
    success: false,
    code: "PREFLIGHT_TEST_NOT_STARTED",
    testMode: true,
    version: 2,
    startedAt: nowISO(),

    processorEnabled:
      env?.EMAIL_PROCESSOR_ENABLED === "true",

    deliveryEnabled:
      env?.EMAIL_DELIVERY_ENABLED === "true",

    totalTests: TEST_CASES.length,
    completedTests: 0,
    passedTests: 0,
    failedTests: 0,
    cleanupFailures: 0,
    simulatedAttempts: 0,
    manualReviewRequired: false,
    providerRequestsMade: 0,
    emailsSent: 0,
    tests: [],
    error: null
  };

  try {

    requireCondition(
      switchesDisabled(env),
      "AUTOMATION_SWITCHES_MUST_BE_DISABLED"
    );

    requireCondition(
      Boolean(env?.DB),
      "DATABASE_UNAVAILABLE"
    );

    requireCondition(
      options.testMode === true &&
      options.confirmPreflightTest === true,
      "TEST_CONFIRMATION_REQUIRED"
    );

    requireCondition(
      validId(options.tenantId) &&
      validId(options.ownerId),
      "INVALID_TEST_OWNER"
    );

    requireCondition(
      !options.tenantId.startsWith(TEST_PREFIX) &&
      !options.ownerId.startsWith(TEST_PREFIX),
      "INVALID_SOURCE_TENANT"
    );

    await verifyNoExistingFixtures(env.DB);

    const source =
      await loadSourceConfiguration(
        env.DB,
        options.tenantId,
        options.ownerId
      );

    const testEnv = createTestEnvironment(env);

    for (const test of TEST_CASES) {

      requireCondition(
        switchesDisabled(env),
        "AUTOMATION_SWITCHES_MUST_BE_DISABLED"
      );

      await verifyNoExistingFixtures(env.DB);

      const result = await runSingleTest(
        env,
        testEnv,
        source,
        test
      );

      report.tests.push(result);
      report.completedTests++;

      report.simulatedAttempts +=
        result.simulatedAttempts;

      if (result.success) {
        report.passedTests++;
      } else {
        report.failedTests++;
      }

      if (!result.cleanupSuccessful) {
        report.cleanupFailures++;
      }

      if (result.manualReviewRequired) {
        report.manualReviewRequired = true;
      }

      // Stop immediately on the first
      // failed scenario.

      if (!result.success) {
        break;
      }

    }

    report.success = (
      report.completedTests === TEST_CASES.length &&
      report.passedTests === TEST_CASES.length &&
      report.failedTests === 0 &&
      report.cleanupFailures === 0 &&
      report.simulatedAttempts === 2 &&
      report.manualReviewRequired === false
    );

    if (report.success) {
      await verifyNoExistingFixtures(env.DB);
    }

    report.code = report.success
      ? "PREFLIGHT_SAFETY_TESTS_PASSED"
      : "PREFLIGHT_SAFETY_TESTS_FAILED";

  } catch (error) {

    report.success = false;
    report.error = safeError(error);
    report.code = report.error;

    if (
      report.error ===
        "EXISTING_PREFLIGHT_FIXTURES_REQUIRE_REVIEW"
    ) {
      report.manualReviewRequired = true;
    }

  } finally {

    report.completedAt = nowISO();

  }

  return report;
}


// ========================================
// TEST CONFIGURATION
// ========================================

export function getPreflightTestConfiguration() {
  return {
    version: 2,
    testMode: true,
    totalTests: TEST_CASES.length,
    expectedSimulatedAttempts: 2,
    requiresBothAutomationSwitchesDisabled: true,
    isolatedSyntheticTenants: true,
    isolatedSyntheticUsers: true,
    syntheticUsersHaveLoginCredentials: false,
    syntheticTenantsHavePublicKeys: false,
    reservedRecipientsOnly: true,
    positiveControlRequiredForEveryTest: true,
    productionDisabledCheckForEveryTest: true,
    providerCredentialsAvailable: false,
    providerSendingImplemented: false,
    stopOnFirstFailure: true,
    independentDatabaseVerificationRequired: true,
    tests: TEST_CASES.map(test => ({
      name: test.name,
      expected: test.expected,
      expectedCode: test.code || null
    }))
  };
}


// ========================================
// SHARED INTERNAL PREFLIGHT TEST HELPERS
// ========================================

export {
  uuid,
  nowISO,
  validId,
  switchesDisabled,
  requireCondition,
  safeError,
  sameState,
  createTestEnvironment,
  loadSourceConfiguration,
  verifyNoExistingFixtures,
  buildFixture,
  createFixture,
  verifyFixtureIdentity,
  loadQueue,
  noExternalEvidence,
  noAttemptRecorded,
  simulationRecorded,
  safeSimulationResponse,
  simulationSucceeded,
  blockedResponse,
  applyScenario,
  cleanupFixture
};
