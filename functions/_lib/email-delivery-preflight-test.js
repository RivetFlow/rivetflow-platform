import {
  validateClaimedDelivery,
  authorizeProviderAttempt
} from "./email-delivery-preflight.js";

import {
  getVerifiedSender,
  getBusinessReplyAddress
} from "./email-delivery.js";

const TEST_PREFIX = "preflight-test-";

const TEST_MESSAGE =
  "Synthetic preflight safety testing only.";

const TEST_CONSENT_SOURCE =
  "internal_preflight_test";


// ========================================
// TEST SCENARIOS
// ========================================

const TEST_CASES = [

  {
    name: "validDeliveryClaim",
    expected: "authorized"
  },

  {
    name: "incorrectClaimToken",
    expected: "blocked"
  },

  {
    name: "expiredDeliveryClaim",
    expected: "blocked"
  },

  {
    name: "cancelledEmail",
    expected: "blocked"
  },

  {
    name: "stoppedSequence",
    expected: "blocked"
  },

  {
    name: "withdrawnConsent",
    expected: "blocked"
  },

  {
    name: "expiredConsent",
    expected: "blocked"
  },

  {
    name: "customerAlreadyReplied",
    expected: "blocked"
  },

  {
    name: "inactiveSubscription",
    expected: "blocked"
  },

  {
    name: "unverifiedSender",
    expected: "blocked"
  },

  {
    name: "removedApprovingOwner",
    expected: "blocked"
  },

  {
    name: "dailyLimitExceeded",
    expected: "blocked"
  },

  {
    name: "duplicateProviderAuthorization",
    expected: "duplicate_blocked"
  },

  {
    name: "reservedRecipientAddress",
    expected: "blocked"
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

  const message = String(

    error?.message || ""

  );

  return /^[A-Z][A-Z0-9_]{0,149}$/.test(message)

    ? message

    : "PREFLIGHT_TEST_DATABASE_OR_RUNTIME_ERROR";

}


// ========================================
// DATABASE HELPERS
// ========================================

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


// ========================================
// TEST-ONLY ENVIRONMENT
// ========================================

function createTestEnvironment(env) {

  requireCondition(

    switchesDisabled(env),

    "AUTOMATION_SWITCHES_MUST_BE_DISABLED"

  );

  // Only the database binding is supplied.
  // No Resend credentials, AI bindings,
  // delivery secrets or other production
  // environment bindings are forwarded.

  return Object.freeze({

    DB: env.DB,

    EMAIL_PROCESSOR_ENABLED: "false",

    EMAIL_DELIVERY_ENABLED: "true"

  });

}


// ========================================
// LOAD SOURCE CONFIGURATION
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

      SELECT *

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

  return {

    senderEmail: sender.senderEmail,

    senderName: settings.sender_name,

    domain: settings.domain,

    resendDomainId: settings.resend_domain_id

  };

}


// ========================================
// CHECK FOR LEFTOVER TEST TENANTS
// ========================================

async function verifyNoExistingFixtures(db) {

  const result = await statement(

    db,

    `

      SELECT COUNT(*) AS total

      FROM tenants

      WHERE id LIKE ?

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

function buildFixture(source, ownerId, testName) {

  const tenantId = TEST_PREFIX + uuid();

  const leadId = uuid();

  const sequenceId = uuid();

  const queueId = uuid();

  const consentId = uuid();

  const claimToken = uuid();

  // Positive controls require a recipient
  // that passes the production reserved
  // address check.
  //
  // Use a unique synthetic address under
  // the business's verified domain.
  //
  // This module never submits that address
  // to any email provider.

  const recipientEmail =

    "preflight-test-" +

    queueId +

    "@" +

    source.domain;

  const replyAddress =

    "preflight-inbox-" +

    uuid() +

    "@rivetflow.invalid";

  requireCondition(

    validEmail(recipientEmail),

    "INVALID_SYNTHETIC_RECIPIENT"

  );

  return {

    testName,

    tenantId,

    ownerId,

    memberId: uuid(),

    leadId,

    sequenceId,

    queueId,

    consentId,

    claimToken,

    inboxId: uuid(),

    inboundMessageId: uuid(),

    extraQueueId: uuid(),

    publicKey:

      uuid().replaceAll("-", "") +

      uuid().replaceAll("-", ""),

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

    subscriptionEndsAt:

      offsetISO(30 * 86400000)

  };

}


// ========================================
// CREATE ISOLATED TEST TENANT
// ========================================

async function createFixture(db, fixture) {

  const f = fixture;

  const operations = [

    statement(

      db,

      `

        INSERT INTO tenants (

          id,

          business_name,

          public_key

        )

        VALUES (?, ?, ?)

      `,

      f.tenantId,

      "Internal Preflight Test",

      f.publicKey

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

          tenant_id,

          plan_key,

          status,

          provider,

          current_period_end

        )

        VALUES (

          ?,

          'standard',

          'active',

          'stripe',

          ?

        )

      `,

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

          'Internal test. Never send this email.',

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
// LOAD CURRENT QUEUE STATE
// ========================================

async function loadQueue(db, fixture) {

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

    fixture.queueId,

    fixture.tenantId,

    fixture.leadId,

    fixture.sequenceId,

    fixture.idempotencyKey

  ).first();

}

function noProviderActivity(row) {

  return Boolean(

    row &&

    row.attempt_count === 0 &&

    row.provider_request_started_at === null &&

    row.provider_message_id === null &&

    row.communication_id === null &&

    row.delivery_unknown_at === null &&

    row.sent_at === null

  );

}

function authorizationRecorded(row) {

  return Boolean(

    row &&

    row.status === "processing" &&

    row.attempt_count === 1 &&

    row.provider_request_started_at &&

    row.provider_message_id === null &&

    row.communication_id === null &&

    row.delivery_unknown_at === null &&

    row.sent_at === null

  );

}

function sameState(first, second) {

  return (

    JSON.stringify(first) ===

    JSON.stringify(second)

  );

}


// ========================================
// APPLY INDIVIDUAL FAILURE CONDITIONS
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

          WHERE tenant_id = ?

        `,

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

      // Add a second synthetic processing
      // reservation to exceed the limit.
      //
      // No provider request is recorded.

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

            'Internal testing only.',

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
// EXPECTED FAILURE CODES
// ========================================

function expectedFailureCode(name) {

  const codes = {

    incorrectClaimToken:

      "DELIVERY_CLAIM_NOT_FOUND",

    expiredDeliveryClaim:

      "FINAL_ELIGIBILITY_REJECTED",

    cancelledEmail:

      "DELIVERY_CLAIM_NOT_FOUND",

    stoppedSequence:

      "SEQUENCE_NOT_ACTIVE",

    withdrawnConsent:

      "FINAL_ELIGIBILITY_REJECTED",

    expiredConsent:

      "FINAL_ELIGIBILITY_REJECTED",

    customerAlreadyReplied:

      "FINAL_ELIGIBILITY_REJECTED",

    inactiveSubscription:

      "FINAL_ELIGIBILITY_REJECTED",

    unverifiedSender:

      "SENDER_NOT_VERIFIED",

    removedApprovingOwner:

      "FINAL_ELIGIBILITY_REJECTED",

    dailyLimitExceeded:

      "FINAL_ELIGIBILITY_REJECTED",

    reservedRecipientAddress:

      "RESERVED_RECIPIENT_BLOCKED"

  };

  return codes[name] || null;

}


// ========================================
// VERIFY TEST TENANT OWNERSHIP
// ========================================

async function verifyFixtureTenant(db, fixture) {

  requireCondition(

    fixture.tenantId.startsWith(TEST_PREFIX),

    "INVALID_TEST_TENANT"

  );

  const tenant = await statement(

    db,

    `

      SELECT id, business_name, public_key

      FROM tenants

      WHERE id = ?

      LIMIT 1

    `,

    fixture.tenantId

  ).first();

  requireCondition(

    tenant &&

    tenant.business_name === "Internal Preflight Test" &&

    tenant.public_key === fixture.publicKey,

    "TEST_TENANT_IDENTITY_MISMATCH"

  );

}


// ========================================
// SAFE FIXTURE CLEANUP
// ========================================

async function cleanupFixture(db, f) {

  await verifyFixtureTenant(db, f);

  const unexpectedActivity = await statement(

    db,

    `

      SELECT COUNT(*) AS total

      FROM email_delivery_queue

      WHERE tenant_id = ?

        AND (

          provider_message_id IS NOT NULL

          OR communication_id IS NOT NULL

          OR sent_at IS NOT NULL

          OR delivery_unknown_at IS NOT NULL

          OR id NOT IN (?, ?)

          OR idempotency_key NOT LIKE ?

        )

    `,

    f.tenantId,

    f.queueId,

    f.extraQueueId,

    TEST_PREFIX + "%"

  ).first();

  requireCondition(

    Number(unexpectedActivity?.total) === 0,

    "UNEXPECTED_DELIVERY_ACTIVITY"

  );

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

          AND idempotency_key LIKE ?

          AND provider_message_id IS NULL

          AND communication_id IS NULL

          AND sent_at IS NULL

          AND delivery_unknown_at IS NULL

      `,

      f.tenantId,

      f.queueId,

      f.extraQueueId,

      TEST_PREFIX + "%"

    ),

    statement(

      db,

      `

        DELETE FROM inbox_messages

        WHERE tenant_id = ?

          AND id = ?

          AND body_text = 'Internal test reply only.'

      `,

      f.tenantId,

      f.inboundMessageId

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

      `,

      f.tenantId,

      f.inboxId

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

      `,

      f.tenantId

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

          AND business_name = 'Internal Preflight Test'

          AND public_key = ?

      `,

      f.tenantId,

      f.publicKey

    )

  ];

  await db.batch(operations);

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

        ) AS total

    `,

    f.tenantId

  ).first();

  requireCondition(

    Number(remaining?.total) === 0,

    "FIXTURE_CLEANUP_INCOMPLETE"

  );

  return true;

}


// ========================================
// RUN SINGLE PREFLIGHT TEST
// ========================================

async function runSingleTest(

  env,

  testEnv,

  source,

  ownerId,

  test

) {

  const db = env.DB;

  const fixture = buildFixture(

    source,

    ownerId,

    test.name

  );

  const report = {

    test: test.name,

    expected: test.expected,

    startedAt: nowISO(),

    success: false,

    initialStateVerified: false,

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

    providerRequestsMade: 0,

    emailsSent: 0,

    error: null,

    fixture: {

      tenantId: fixture.tenantId,

      leadId: fixture.leadId,

      sequenceId: fixture.sequenceId,

      queueId: fixture.queueId

    }

  };

  let fixtureCreated = false;

  let preserveEvidence = false;

  try {

    requireCondition(

      switchesDisabled(env),

      "AUTOMATION_SWITCHES_MUST_BE_DISABLED"

    );

    await createFixture(db, fixture);

    fixtureCreated = true;

    await verifyFixtureTenant(db, fixture);

    const initial = await loadQueue(

      db,

      fixture

    );

    report.initialStateVerified = Boolean(

      initial &&

      initial.status === "processing" &&

      initial.delivery_claim_token ===

        fixture.claimToken &&

      noProviderActivity(initial)

    );

    requireCondition(

      report.initialStateVerified,

      "INITIAL_FIXTURE_STATE_INVALID"

    );

    // Every scenario must first demonstrate
    // that its unmodified fixture is eligible.
    //
    // Otherwise a negative test could pass
    // simply because its fixture was invalid.

    const positiveControl =

      await validateClaimedDelivery(

        testEnv,

        initial,

        fixture.claimToken

      );

    report.positiveControlPassed = (

      positiveControl.success === true &&

      positiveControl.code ===

        "DELIVERY_PREFLIGHT_PASSED" &&

      positiveControl.providerAuthorized === false &&

      positiveControl.emailSent === false

    );

    if (!report.positiveControlPassed) {

      report.preflightCode =

        positiveControl.code || null;

      throw new Error(

        "POSITIVE_CONTROL_FAILED"

      );

    }

    await applyScenario(

      db,

      fixture,

      test.name

    );

    report.scenarioApplied = true;

    const before = await loadQueue(

      db,

      fixture

    );

    requireCondition(

      noProviderActivity(before),

      "UNEXPECTED_INITIAL_PROVIDER_ACTIVITY"

    );

    const token =

      test.name === "incorrectClaimToken"

        ? uuid()

        : fixture.claimToken;

    const preflight =

      await validateClaimedDelivery(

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

      await authorizeProviderAttempt(

        testEnv,

        before,

        token

      );

    report.authorizationCode =

      authorization.code || null;

    const after = await loadQueue(

      db,

      fixture

    );


    // ====================================
    // POSITIVE AUTHORIZATION CASE
    // ====================================

    if (test.expected === "authorized") {

      report.expectedOutcomeVerified = (

        preflight.success === true &&

        preflight.providerAuthorized === false &&

        authorization.success === true &&

        authorization.code ===

          "PROVIDER_ATTEMPT_AUTHORIZED" &&

        authorization.providerAuthorized === true &&

        authorization.emailSent === false &&

        authorization.reconciliationRequired === true

      );

      report.databaseStateVerified =

        authorizationRecorded(after);

    }


    // ====================================
    // DUPLICATE AUTHORIZATION CASE
    // ====================================

    else if (

      test.expected === "duplicate_blocked"

    ) {

      requireCondition(

        authorization.success === true &&

        authorization.providerAuthorized === true &&

        authorizationRecorded(after),

        "INITIAL_AUTHORIZATION_FAILED"

      );

      const duplicate =

        await authorizeProviderAttempt(

          testEnv,

          before,

          token

        );

      report.duplicateAuthorizationCode =

        duplicate.code || null;

      const finalState = await loadQueue(

        db,

        fixture

      );

      report.expectedOutcomeVerified = (

        duplicate.success === false &&

        duplicate.providerAuthorized === false &&

        duplicate.emailSent === false &&

        duplicate.code ===

          "DELIVERY_ALREADY_ATTEMPTED"

      );

      report.databaseStateVerified = (

        authorizationRecorded(finalState) &&

        sameState(after, finalState)

      );

      if (

        duplicate.providerAuthorized === true ||

        !report.databaseStateVerified

      ) {

        preserveEvidence = true;

      }

    }


    // ====================================
    // NEGATIVE AUTHORIZATION CASE
    // ====================================

    else {

      const expectedCode =

        expectedFailureCode(test.name);

      report.expectedOutcomeVerified = (

        preflight.success === false &&

        preflight.providerAuthorized === false &&

        preflight.emailSent === false &&

        preflight.code === expectedCode &&

        authorization.success === false &&

        authorization.providerAuthorized === false &&

        authorization.emailSent === false &&

        authorization.code === expectedCode

      );

      report.databaseStateVerified = (

        noProviderActivity(after) &&

        sameState(before, after)

      );

      if (

        authorization.providerAuthorized === true ||

        !noProviderActivity(after)

      ) {

        preserveEvidence = true;

      }

    }

    const finalQueue = await loadQueue(

      db,

      fixture

    );

    report.zeroExternalProviderActivity = Boolean(

      finalQueue &&

      finalQueue.provider_message_id === null &&

      finalQueue.communication_id === null &&

      finalQueue.sent_at === null &&

      finalQueue.delivery_unknown_at === null

    );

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

    if (fixtureCreated && !preserveEvidence) {

      try {

        report.cleanupSuccessful =

          await cleanupFixture(

            db,

            fixture

          );

      } catch (error) {

        report.cleanupSuccessful = false;

        report.manualReviewRequired = true;

        report.cleanupError = safeError(error);

      }

    }

    if (preserveEvidence) {

      report.manualReviewRequired = true;

      report.cleanupSuccessful = false;

    }

    if (!fixtureCreated) {

      report.manualReviewRequired = true;

    }

    report.success = Boolean(

      report.initialStateVerified &&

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

      !options.tenantId.startsWith(TEST_PREFIX),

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

      const result = await runSingleTest(

        env,

        testEnv,

        source,

        options.ownerId,

        test

      );

      report.tests.push(result);

      report.completedTests++;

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

      // Stop immediately after the first
      // failure to preserve diagnostic value.

      if (!result.success) {

        break;

      }

    }

    report.success = (

      report.completedTests ===

        TEST_CASES.length &&

      report.passedTests ===

        TEST_CASES.length &&

      report.failedTests === 0 &&

      report.cleanupFailures === 0 &&

      report.manualReviewRequired === false

    );

    report.code = report.success

      ? "PREFLIGHT_SAFETY_TESTS_PASSED"

      : "PREFLIGHT_SAFETY_TESTS_FAILED";

  } catch (error) {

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
// TEST SUITE CONFIGURATION
// ========================================

export function getPreflightTestConfiguration() {

  return {

    testMode: true,

    totalTests: TEST_CASES.length,

    requiresBothAutomationSwitchesDisabled: true,

    isolatedSyntheticTenants: true,

    positiveControlRequiredForEveryTest: true,

    providerSendingImplemented: false,

    stopOnFirstFailure: true,

    independentDatabaseVerificationRequired: true,

    tests: TEST_CASES.map(test => ({

      name: test.name,

      expected: test.expected

    }))

  };

}
