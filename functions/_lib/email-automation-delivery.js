import {
  checkAutomationEligibility
} from "./email-automation-eligibility.js";

import {
  getVerifiedSender,
  getBusinessReplyAddress
} from "./email-delivery.js";

const MAX_BATCH_SIZE = 5;


// ========================================
// DELIVERY SAFETY SWITCH
// ========================================

export function isDeliveryEnabled(env) {

  return env?.EMAIL_DELIVERY_ENABLED === "true";

}


// ========================================
// RECOVERY SCOPE VALIDATION
// ========================================

function validRecoveryId(value) {

  return (
    typeof value === "string" &&
    /^[a-zA-Z0-9_-]{1,128}$/.test(value)
  );

}


// ========================================
// RECOVER INTERRUPTED DELIVERY JOBS
// ========================================

export async function recoverDeliveryJobs(
  db,
  scope = {}
) {

  const tenantId = scope?.tenantId;
  const queueId = scope?.queueId;

  // Recovery must be explicitly scoped
  // during controlled development testing.

  if (
    !db ||
    !validRecoveryId(tenantId) ||
    !validRecoveryId(queueId)
  ) {

    throw new Error(
      "Explicit delivery recovery scope required."
    );

  }

  const result = await db.prepare(`
    UPDATE email_delivery_queue

    SET
      status = CASE

        WHEN provider_request_started_at IS NOT NULL
          OR provider_message_id IS NOT NULL
          OR communication_id IS NOT NULL
          OR delivery_unknown_at IS NOT NULL
          OR sent_at IS NOT NULL
          OR attempt_count > 0

        THEN 'delivery_unknown'

        WHEN cancelled_at IS NOT NULL

          OR EXISTS (
            SELECT 1
            FROM email_follow_up_sequences s

            WHERE s.id =
              email_delivery_queue.sequence_id

              AND s.tenant_id =
                email_delivery_queue.tenant_id

              AND s.lead_id =
                email_delivery_queue.lead_id

              AND s.status IN (
                'stopped',
                'completed',
                'failed'
              )
          )

        THEN 'cancelled'

        WHEN EXISTS (
          SELECT 1
          FROM email_follow_up_sequences s

          WHERE s.id =
            email_delivery_queue.sequence_id

            AND s.tenant_id =
              email_delivery_queue.tenant_id

            AND s.lead_id =
              email_delivery_queue.lead_id

            AND s.status IN (
              'active',
              'paused',
              'pending'
            )

            AND email_delivery_queue.step_number
              = s.current_step + 1
        )

          AND approved_at IS NOT NULL

          AND approved_by IS NOT NULL

          AND generated_at IS NOT NULL

        THEN 'approved'

        ELSE 'failed'

      END,

      delivery_unknown_at = CASE

        WHEN provider_request_started_at IS NOT NULL
          OR provider_message_id IS NOT NULL
          OR communication_id IS NOT NULL
          OR delivery_unknown_at IS NOT NULL
          OR sent_at IS NOT NULL
          OR attempt_count > 0

        THEN COALESCE(
          delivery_unknown_at,
          CURRENT_TIMESTAMP
        )

        ELSE NULL

      END,

      cancelled_at = CASE

        WHEN provider_request_started_at IS NULL
          AND provider_message_id IS NULL
          AND communication_id IS NULL
          AND delivery_unknown_at IS NULL
          AND sent_at IS NULL
          AND attempt_count = 0

          AND (
            cancelled_at IS NOT NULL

            OR EXISTS (
              SELECT 1
              FROM email_follow_up_sequences s

              WHERE s.id =
                email_delivery_queue.sequence_id

                AND s.tenant_id =
                  email_delivery_queue.tenant_id

                AND s.lead_id =
                  email_delivery_queue.lead_id

                AND s.status IN (
                  'stopped',
                  'completed',
                  'failed'
                )
            )
          )

        THEN COALESCE(
          cancelled_at,
          CURRENT_TIMESTAMP
        )

        ELSE cancelled_at

      END,

      cancellation_reason = CASE

        WHEN provider_request_started_at IS NULL
          AND provider_message_id IS NULL
          AND communication_id IS NULL
          AND delivery_unknown_at IS NULL
          AND sent_at IS NULL
          AND attempt_count = 0

          AND (
            cancelled_at IS NOT NULL

            OR EXISTS (
              SELECT 1
              FROM email_follow_up_sequences s

              WHERE s.id =
                email_delivery_queue.sequence_id

                AND s.tenant_id =
                  email_delivery_queue.tenant_id

                AND s.lead_id =
                  email_delivery_queue.lead_id

                AND s.status IN (
                  'stopped',
                  'completed',
                  'failed'
                )
            )
          )

        THEN COALESCE(
          cancellation_reason,
          'SEQUENCE_NO_LONGER_ACTIVE'
        )

        ELSE cancellation_reason

      END,

      last_error = CASE

        WHEN provider_request_started_at IS NOT NULL
          OR provider_message_id IS NOT NULL
          OR communication_id IS NOT NULL
          OR delivery_unknown_at IS NOT NULL
          OR sent_at IS NOT NULL
          OR attempt_count > 0

        THEN
          'Interrupted delivery requires reconciliation.'

        WHEN cancelled_at IS NOT NULL

          OR EXISTS (
            SELECT 1
            FROM email_follow_up_sequences s

            WHERE s.id =
              email_delivery_queue.sequence_id

              AND s.tenant_id =
                email_delivery_queue.tenant_id

              AND s.lead_id =
                email_delivery_queue.lead_id

              AND s.status IN (
                'stopped',
                'completed',
                'failed'
              )
          )

        THEN
          'Interrupted claim cancelled because sequence ended.'

        WHEN EXISTS (
          SELECT 1
          FROM email_follow_up_sequences s

          WHERE s.id =
            email_delivery_queue.sequence_id

            AND s.tenant_id =
              email_delivery_queue.tenant_id

            AND s.lead_id =
              email_delivery_queue.lead_id

            AND s.status IN (
              'active',
              'paused',
              'pending'
            )

            AND email_delivery_queue.step_number
              = s.current_step + 1
        )

          AND approved_at IS NOT NULL
          AND approved_by IS NOT NULL
          AND generated_at IS NOT NULL

        THEN
          'Interrupted delivery claim recovered.'

        ELSE
          'Interrupted claim requires manual review.'

      END,

      delivery_claim_token = NULL,

      processing_started_at = NULL,

      next_retry_at = NULL,

      updated_at = CURRENT_TIMESTAMP

    WHERE id = ?1

      AND tenant_id = ?2

      AND status = 'processing'

      AND (
        processing_started_at IS NULL

        OR julianday(processing_started_at) IS NULL

        OR julianday(processing_started_at)
          <= julianday('now', '-15 minutes')
      )
  `).bind(
    queueId,
    tenantId
  ).run();

  return Number(result.meta?.changes || 0);

}


// ========================================
// FIND APPROVED DELIVERY JOBS
// ========================================

export async function getDueDeliveryJobs(
  db,
  limit = MAX_BATCH_SIZE
) {

  const batchSize = Math.max(
    1,
    Math.min(
      MAX_BATCH_SIZE,
      Math.floor(Number(limit) || 1)
    )
  );

  const result = await db.prepare(`
    SELECT
      q.id,
      q.tenant_id,
      q.lead_id,
      q.sequence_id,
      q.step_number,
      q.recipient_email,
      q.sender_email,
      q.subject,
      q.body,
      q.idempotency_key,
      q.attempt_count,
      q.approved_at,
      q.approved_by,
      q.scheduled_at,
      q.updated_at

    FROM email_delivery_queue q

    JOIN email_follow_up_sequences s
      ON s.id = q.sequence_id
      AND s.tenant_id = q.tenant_id
      AND s.lead_id = q.lead_id

    JOIN tenant_email_automation_settings a
      ON a.tenant_id = q.tenant_id

    WHERE q.status = 'approved'

      AND q.approved_at IS NOT NULL

      AND q.approved_by IS NOT NULL

      AND q.generated_at IS NOT NULL

      AND q.communication_id IS NULL

      AND q.provider_message_id IS NULL

      AND q.provider_request_started_at IS NULL

      AND q.delivery_unknown_at IS NULL

      AND q.sent_at IS NULL

      AND q.cancelled_at IS NULL

      AND q.delivery_claim_token IS NULL

      AND q.processing_started_at IS NULL

      AND q.attempt_count = 0

      AND s.status = 'active'

      AND a.enabled = 1

      AND a.sending_mode = 'approval'

      AND a.stop_on_reply = 1

      AND q.step_number = s.current_step + 1

      AND julianday(q.scheduled_at)
        <= julianday('now')

      AND (
        q.next_retry_at IS NULL

        OR julianday(q.next_retry_at)
          <= julianday('now')
      )

    ORDER BY
      julianday(q.scheduled_at) ASC,
      q.id ASC

    LIMIT ?
  `).bind(batchSize).all();

  return result.results || [];

}


// ========================================
// ATOMIC DELIVERY CLAIM
// ========================================

export async function claimDeliveryJob(
  db,
  job,
  claimToken
) {

  if (
    !db ||
    !job ||
    typeof claimToken !== "string" ||
    !claimToken.trim()
  ) {

    return false;

  }

  const result = await db.prepare(`
    UPDATE email_delivery_queue

    SET
      status = 'processing',

      delivery_claim_token = ?1,

      processing_started_at = CURRENT_TIMESTAMP,

      last_error = NULL,

      updated_at = CURRENT_TIMESTAMP

    WHERE id = ?2

      AND tenant_id = ?3

      AND lead_id = ?4

      AND sequence_id = ?5

      AND status = 'approved'

      AND approved_at = ?6

      AND approved_by = ?7

      AND updated_at = ?8

      AND subject = ?9

      AND body = ?10

      AND sender_email = ?11

      AND recipient_email = ?12 COLLATE NOCASE

      AND generated_at IS NOT NULL

      AND communication_id IS NULL

      AND provider_message_id IS NULL

      AND provider_request_started_at IS NULL

      AND delivery_unknown_at IS NULL

      AND delivery_claim_token IS NULL

      AND processing_started_at IS NULL

      AND sent_at IS NULL

      AND cancelled_at IS NULL

      AND attempt_count = 0

      AND julianday(scheduled_at)
        <= julianday('now')

      AND (
        next_retry_at IS NULL

        OR julianday(next_retry_at)
          <= julianday('now')
      )

      AND EXISTS (

        SELECT 1

        FROM email_follow_up_sequences s

        JOIN tenant_email_automation_settings a
          ON a.tenant_id = s.tenant_id

        JOIN leads l
          ON l.id = s.lead_id
          AND l.tenant_id = s.tenant_id

        JOIN tenant_subscriptions sub
          ON sub.tenant_id = s.tenant_id

        JOIN tenant_email_settings e
          ON e.tenant_id = s.tenant_id

        JOIN customer_email_permissions p
          ON p.tenant_id = s.tenant_id
          AND p.email = ?12 COLLATE NOCASE

        WHERE s.id = email_delivery_queue.sequence_id

          AND s.tenant_id = email_delivery_queue.tenant_id

          AND s.lead_id = email_delivery_queue.lead_id

          AND s.status = 'active'

          AND email_delivery_queue.step_number
            = s.current_step + 1

          AND a.enabled = 1

          AND a.sending_mode = 'approval'

          AND a.stop_on_reply = 1

          AND l.follow_up_completed = 0

          AND LOWER(TRIM(l.status))
            IN ('new', 'contacted')

          AND LOWER(TRIM(l.email))
            = LOWER(TRIM(?12))

          AND LOWER(TRIM(s.recipient_email))
            = LOWER(TRIM(?12))

          AND (
            (
              sub.status = 'active'

              AND julianday(sub.current_period_end)
                > julianday('now')
            )

            OR

            (
              sub.status = 'past_due'

              AND julianday(sub.grace_period_ends_at)
                > julianday('now')
            )
          )

          AND e.verification_status = 'verified'

          AND LOWER(TRIM(e.sender_email))
            = LOWER(TRIM(?11))

          AND LOWER(TRIM(e.domain))
            = SUBSTR(
              LOWER(TRIM(?11)),
              INSTR(?11, '@') + 1
            )

          AND LENGTH(
            TRIM(COALESCE(e.resend_domain_id, ''))
          ) > 0

          AND p.consent_status = 'granted'

          AND p.opted_out_at IS NULL

          AND LENGTH(
            TRIM(COALESCE(p.consent_source, ''))
          ) > 0

          AND LENGTH(
            TRIM(COALESCE(p.consent_evidence, ''))
          ) > 0

          AND julianday(p.consent_granted_at)
            <= julianday('now')

          AND (
            p.consent_expires_at IS NULL

            OR julianday(p.consent_expires_at)
              > julianday('now')
          )

          AND julianday(l.created_at) IS NOT NULL

          AND NOT EXISTS (

            SELECT 1
            FROM inbox_messages m

            WHERE m.tenant_id = l.tenant_id

              AND (
                m.lead_id = l.id

                OR LOWER(TRIM(m.from_email))
                  = LOWER(TRIM(?12))
              )

              AND (
                julianday(
                  COALESCE(m.received_at, m.created_at)
                ) >= julianday(l.created_at)

                OR julianday(
                  COALESCE(m.received_at, m.created_at)
                ) IS NULL
              )
          )

          AND (
            SELECT COUNT(*)

            FROM email_delivery_queue d

            WHERE d.tenant_id = a.tenant_id

              AND (
                (
                  d.status = 'sent'

                  AND date(d.sent_at) = date('now')
                )

                OR d.status = 'processing'

                OR d.status = 'delivery_unknown'
              )
          ) < a.daily_email_limit
      )
  `).bind(

    claimToken,

    job.id,

    job.tenant_id,

    job.lead_id,

    job.sequence_id,

    job.approved_at,

    job.approved_by,

    job.updated_at,

    job.subject,

    job.body,

    job.sender_email,

    job.recipient_email

  ).run();

  return result.meta?.changes === 1;

}


// ========================================
// RELEASE UNSENT DELIVERY CLAIM
// ========================================

export async function releaseDeliveryClaim(
  db,
  job,
  claimToken,
  reason
) {

  if (
    !db ||
    !job ||
    typeof claimToken !== "string" ||
    !claimToken.trim()
  ) {

    return false;

  }

  const result = await db.prepare(`
    UPDATE email_delivery_queue

    SET
      status = 'approved',

      delivery_claim_token = NULL,

      processing_started_at = NULL,

      next_retry_at = NULL,

      last_error = ?1,

      updated_at = CURRENT_TIMESTAMP

    WHERE id = ?2

      AND tenant_id = ?3

      AND sequence_id = ?4

      AND status = 'processing'

      AND delivery_claim_token = ?5

      AND provider_request_started_at IS NULL

      AND provider_message_id IS NULL

      AND communication_id IS NULL

      AND delivery_unknown_at IS NULL

      AND sent_at IS NULL

      AND cancelled_at IS NULL

      AND attempt_count = 0

      AND approved_at IS NOT NULL

      AND approved_by IS NOT NULL

      AND generated_at IS NOT NULL

      AND EXISTS (
        SELECT 1

        FROM email_follow_up_sequences s

        WHERE s.id =
          email_delivery_queue.sequence_id

          AND s.tenant_id =
            email_delivery_queue.tenant_id

          AND s.lead_id =
            email_delivery_queue.lead_id

          AND s.status IN (
            'active',
            'paused',
            'pending'
          )

          AND email_delivery_queue.step_number
            = s.current_step + 1
      )
  `).bind(

    reason,

    job.id,

    job.tenant_id,

    job.sequence_id,

    claimToken

  ).run();

  return result.meta?.changes === 1;

}


// ========================================
// PRELIMINARY DELIVERY VALIDATION
// ========================================

export async function validateDeliveryJob(
  env,
  job
) {

  if (!env?.DB || !job) {

    return {
      success: false,
      code: "INVALID_DELIVERY_JOB"
    };

  }

  const eligibility =
    await checkAutomationEligibility(

      env,

      job.tenant_id,

      job.lead_id,

      {
        sequenceId: job.sequence_id
      }

    );

  if (!eligibility.eligible) {

    return {
      success: false,
      code: eligibility.code
    };

  }

  if (eligibility.sendingMode !== "approval") {

    return {
      success: false,
      code: "AUTOMATIC_DELIVERY_NOT_ENABLED"
    };

  }

  if (

    String(job.recipient_email || "")
      .trim().toLowerCase()

      !== eligibility.recipientEmail

  ) {

    return {
      success: false,
      code: "RECIPIENT_CHANGED"
    };

  }

  const sender = await getVerifiedSender(

    env.DB,

    job.tenant_id

  );

  if (!sender.ok) {

    return {
      success: false,
      code: "SENDER_NOT_VERIFIED"
    };

  }

  if (sender.senderEmail !== job.sender_email) {

    return {
      success: false,
      code: "SENDER_CHANGED"
    };

  }

  const inbox = await getBusinessReplyAddress(

    env.DB,

    job.tenant_id

  );

  if (!inbox.ok) {

    return {
      success: false,
      code: "BUSINESS_INBOX_REQUIRED"
    };

  }

  if (

    typeof job.subject !== "string" ||

    !job.subject.trim() ||

    job.subject.length > 250 ||

    /[\r\n]/.test(job.subject) ||

    typeof job.body !== "string" ||

    !job.body.trim() ||

    job.body.length > 20000

  ) {

    return {
      success: false,
      code: "INVALID_EMAIL_CONTENT"
    };

  }

  return {

    success: true,

    code: "DELIVERY_VALIDATED",

    senderEmail: sender.senderEmail,

    senderName: sender.senderName,

    replyTo: inbox.replyTo,

    recipientEmail: eligibility.recipientEmail

  };

}


// ========================================
// CONTROLLED DELIVERY CLAIM TEST
// ========================================

export async function testDeliveryClaim(
  env,
  job
) {

  if (!isDeliveryEnabled(env)) {

    return {
      success: false,
      code: "DELIVERY_DISABLED",
      emailSent: false
    };

  }

  // Only synthetic recipients are permitted
  // during controlled delivery testing.

  const recipient = String(
    job?.recipient_email || ""
  ).trim().toLowerCase();

  if (!recipient.endsWith(".invalid")) {

    return {
      success: false,
      code: "TEST_RECIPIENT_REQUIRED",
      emailSent: false
    };

  }

  const validation = await validateDeliveryJob(
    env,
    job
  );

  if (!validation.success) {

    return {
      success: false,
      code: validation.code,
      emailSent: false
    };

  }

  const claimToken = crypto.randomUUID();

  const claimed = await claimDeliveryJob(

    env.DB,

    job,

    claimToken

  );

  if (!claimed) {

    return {
      success: false,
      code: "DELIVERY_CLAIM_REJECTED",
      emailSent: false
    };

  }

  const released = await releaseDeliveryClaim(

    env.DB,

    job,

    claimToken,

    "Controlled delivery claim test completed."

  );

  return {

    success: released,

    code: released

      ? "DELIVERY_CLAIM_TEST_PASSED"

      : "DELIVERY_CLAIM_RELEASE_FAILED",

    queueId: job.id,

    claimed: true,

    released,

    emailSent: false

  };

}


// ========================================
// DELIVERY PROCESSOR — TEST PHASE
// ========================================

export async function processDueDeliveryJobs(
  env,
  limit = 1
) {

  if (!isDeliveryEnabled(env)) {

    return {

      success: true,

      code: "DELIVERY_DISABLED",

      deliveryEnabled: false,

      jobsFound: 0,

      claimsTested: 0,

      emailsSent: 0

    };

  }

  if (!env?.DB) {

    return {

      success: false,

      code: "DELIVERY_NOT_CONFIGURED",

      emailsSent: 0

    };

  }

  // Recovery remains explicitly scoped
  // and is not automatically executed yet.

  // No provider requests are made.

  const jobs = await getDueDeliveryJobs(

    env.DB,

    limit

  );

  const results = [];

  for (const job of jobs) {

    const result = await testDeliveryClaim(

      env,

      job

    );

    results.push({

      queueId: job.id,

      ...result

    });

  }

  return {

    success: true,

    code: "DELIVERY_TEST_COMPLETE",

    deliveryEnabled: true,

    testMode: true,

    jobsFound: jobs.length,

    claimsTested: results.filter(
      item => item.success
    ).length,

    emailsSent: 0,

    results

  };

}
