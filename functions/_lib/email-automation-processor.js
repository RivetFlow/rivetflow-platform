
import {
  loadEmailBusiness,
  loadEmailLead,
  generateEmail,
  getFollowUpPurpose
} from "./email-ai.js";

import {
  checkAutomationEligibility
} from "./email-automation-eligibility.js";

const MAX_BATCH_SIZE = 5;
const MAX_GENERATION_ATTEMPTS = 3;
const RETRY_DELAY_MS = 15 * 60 * 1000;

const PERMANENT_BLOCKS = new Set([
  "CUSTOMER_OPTED_OUT",
  "CONSENT_EXPIRED",
  "CONSENT_REQUIRED",
  "CUSTOMER_REPLIED",
  "FOLLOW_UP_COMPLETED",
  "LEAD_STATUS_INELIGIBLE",
  "LEAD_NOT_FOUND",
  "RECIPIENT_CHANGED",
  "INVALID_EMAIL",
  "SEQUENCE_NOT_FOUND",
  "SEQUENCE_COMPLETED"
]);


// ========================================
// RECOVER INTERRUPTED GENERATION JOBS
// ========================================

export async function recoverGenerationJobs(db) {

  const result = await db.prepare(`
    UPDATE email_delivery_queue
    SET
      status = CASE
        WHEN generation_attempt_count >= ?
        THEN 'failed'
        ELSE 'pending'
      END,

      generation_claim_token = NULL,

      processing_started_at = NULL,

      next_retry_at = CASE
        WHEN generation_attempt_count >= ?
        THEN NULL
        ELSE CURRENT_TIMESTAMP
      END,

      last_error = 'Interrupted generation recovered.',

      updated_at = CURRENT_TIMESTAMP

    WHERE status = 'generating'
      AND communication_id IS NULL

      AND (
        processing_started_at IS NULL

        OR julianday(processing_started_at) IS NULL

        OR julianday(processing_started_at)
          <= julianday('now', '-15 minutes')
      )
  `).bind(
    MAX_GENERATION_ATTEMPTS,
    MAX_GENERATION_ATTEMPTS
  ).run();

  return Number(result.meta?.changes || 0);

}


// ========================================
// FIND DUE EMAIL GENERATION JOBS
// ========================================

export async function getDueEmailJobs(
  db,
  limit = MAX_BATCH_SIZE
) {

  const batchSize = Math.max(
    1,
    Math.min(
      MAX_BATCH_SIZE,
      Math.floor(Number(limit) || MAX_BATCH_SIZE)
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
      q.generation_attempt_count,
      q.scheduled_at

    FROM email_delivery_queue q

    JOIN email_follow_up_sequences s
      ON s.id = q.sequence_id
      AND s.tenant_id = q.tenant_id
      AND s.lead_id = q.lead_id

    JOIN tenant_email_automation_settings a
      ON a.tenant_id = q.tenant_id

    WHERE q.status = 'pending'
      AND s.status = 'active'
      AND a.enabled = 1

      AND q.communication_id IS NULL

      AND q.step_number = s.current_step + 1

      AND q.generation_attempt_count < ?

      AND julianday(q.scheduled_at)
        <= julianday('now')

      AND (
        q.next_retry_at IS NULL

        OR julianday(q.next_retry_at)
          <= julianday('now')
      )

    ORDER BY julianday(q.scheduled_at) ASC

    LIMIT ?
  `).bind(
    MAX_GENERATION_ATTEMPTS,
    batchSize
  ).all();

  return result.results || [];

}


// ========================================
// ATOMIC GENERATION CLAIM
// ========================================

async function claimGenerationJob(
  db,
  job,
  claimToken
) {

  const result = await db.prepare(`
    UPDATE email_delivery_queue
    SET
      status = 'generating',

      generation_claim_token = ?1,

      generation_attempt_count =
        generation_attempt_count + 1,

      processing_started_at = CURRENT_TIMESTAMP,

      last_error = NULL,

      updated_at = CURRENT_TIMESTAMP

    WHERE id = ?2
      AND tenant_id = ?3
      AND lead_id = ?4
      AND sequence_id = ?5

      AND status = 'pending'

      AND communication_id IS NULL

      AND generation_attempt_count < ?6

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

        WHERE s.id = email_delivery_queue.sequence_id
          AND s.tenant_id = email_delivery_queue.tenant_id
          AND s.lead_id = email_delivery_queue.lead_id

          AND s.status = 'active'
          AND a.enabled = 1

          AND email_delivery_queue.step_number
            = s.current_step + 1
      )
  `).bind(
    claimToken,
    job.id,
    job.tenant_id,
    job.lead_id,
    job.sequence_id,
    MAX_GENERATION_ATTEMPTS
  ).run();

  return result.meta?.changes === 1;

}


// ========================================
// DEFER BLOCKED PENDING JOBS
// ========================================

async function deferPendingJob(
  db,
  job,
  code
) {

  const nextRetryAt = new Date(
    Date.now() + RETRY_DELAY_MS
  ).toISOString();

  await db.prepare(`
    UPDATE email_delivery_queue
    SET
      next_retry_at = ?,
      last_error = ?,
      updated_at = CURRENT_TIMESTAMP

    WHERE id = ?
      AND tenant_id = ?
      AND status = 'pending'
      AND communication_id IS NULL
  `).bind(
    nextRetryAt,
    code,
    job.id,
    job.tenant_id
  ).run();

}


// ========================================
// STOP INELIGIBLE SEQUENCES
// ========================================

async function stopBlockedJob(
  db,
  job,
  code,
  claimToken = null
) {

  const cancelQueue = db.prepare(`
    UPDATE email_delivery_queue
    SET
      status = 'cancelled',

      cancellation_reason = ?1,

      cancelled_at = CURRENT_TIMESTAMP,

      generation_claim_token = NULL,

      processing_started_at = NULL,

      next_retry_at = NULL,

      last_error = ?1,

      updated_at = CURRENT_TIMESTAMP

    WHERE id = ?2
      AND tenant_id = ?3
      AND lead_id = ?4
      AND sequence_id = ?5

      AND communication_id IS NULL

      AND (
        (
          status = 'pending'
          AND ?6 IS NULL
        )

        OR

        (
          status = 'generating'
          AND generation_claim_token = ?6
        )
      )
  `).bind(
    code,
    job.id,
    job.tenant_id,
    job.lead_id,
    job.sequence_id,
    claimToken
  );

  const stopSequence = db.prepare(`
    UPDATE email_follow_up_sequences
    SET
      status = 'stopped',

      stop_reason = ?1,

      stopped_at = CURRENT_TIMESTAMP,

      next_send_at = NULL,

      updated_at = CURRENT_TIMESTAMP

    WHERE id = ?2
      AND tenant_id = ?3
      AND lead_id = ?4
      AND status = 'active'

      AND EXISTS (
        SELECT 1
        FROM email_delivery_queue q

        WHERE q.id = ?5
          AND q.tenant_id = ?3
          AND q.sequence_id = ?2
          AND q.status = 'cancelled'
          AND q.cancellation_reason = ?1
      )
  `).bind(
    code,
    job.sequence_id,
    job.tenant_id,
    job.lead_id,
    job.id
  );

  await db.batch([
    cancelQueue,
    stopSequence
  ]);

}


// ========================================
// RELEASE A TEMPORARILY BLOCKED CLAIM
// ========================================

async function releaseGenerationJob(
  db,
  job,
  claimToken,
  code
) {

  const nextRetryAt = new Date(
    Date.now() + RETRY_DELAY_MS
  ).toISOString();

  await db.prepare(`
    UPDATE email_delivery_queue
    SET
      status = 'pending',

      generation_attempt_count = CASE
        WHEN generation_attempt_count > 0
        THEN generation_attempt_count - 1
        ELSE 0
      END,

      generation_claim_token = NULL,

      processing_started_at = NULL,

      next_retry_at = ?,

      last_error = ?,

      updated_at = CURRENT_TIMESTAMP

    WHERE id = ?
      AND tenant_id = ?
      AND status = 'generating'
      AND generation_claim_token = ?
      AND communication_id IS NULL
  `).bind(
    nextRetryAt,
    code,
    job.id,
    job.tenant_id,
    claimToken
  ).run();

}


// ========================================
// RECORD GENERATION FAILURE
// ========================================

async function recordGenerationFailure(
  db,
  job,
  claimToken
) {

  const nextRetryAt = new Date(
    Date.now() + RETRY_DELAY_MS
  ).toISOString();

  await db.prepare(`
    UPDATE email_delivery_queue
    SET
      status = CASE
        WHEN generation_attempt_count >= ?
        THEN 'failed'
        ELSE 'pending'
      END,

      next_retry_at = CASE
        WHEN generation_attempt_count >= ?
        THEN NULL
        ELSE ?
      END,

      generation_claim_token = NULL,

      processing_started_at = NULL,

      last_error = 'Email generation failed.',

      updated_at = CURRENT_TIMESTAMP

    WHERE id = ?
      AND tenant_id = ?
      AND status = 'generating'
      AND generation_claim_token = ?
      AND communication_id IS NULL
  `).bind(
    MAX_GENERATION_ATTEMPTS,
    MAX_GENERATION_ATTEMPTS,
    nextRetryAt,
    job.id,
    job.tenant_id,
    claimToken
  ).run();

}


// ========================================
// PROCESS INDIVIDUAL GENERATION JOB
// ========================================

export async function processEmailGenerationJob(
  env,
  job
) {

  if (!env?.DB || !env?.AI) {

    return {
      success: false,
      code: "PROCESSOR_NOT_CONFIGURED",
      emailSent: false
    };

  }

  const db = env.DB;

  const claimToken = crypto.randomUUID();

  let claimed = false;

  try {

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

      if (PERMANENT_BLOCKS.has(eligibility.code)) {

        await stopBlockedJob(
          db,
          job,
          eligibility.code
        );

      } else {

        await deferPendingJob(
          db,
          job,
          eligibility.code
        );

      }

      return {
        success: false,
        code: eligibility.code,
        emailSent: false
      };

    }


    // Claim generation exclusively.

    claimed = await claimGenerationJob(
      db,
      job,
      claimToken
    );

    if (!claimed) {

      return {
        success: false,
        code: "JOB_ALREADY_CLAIMED",
        emailSent: false
      };

    }


    // Load current customer and business information.

    const business = await loadEmailBusiness(
      db,
      job.tenant_id
    );

    const lead = await loadEmailLead(
      db,
      job.tenant_id,
      job.lead_id
    );

    if (!lead) {

      throw new Error("Lead not found.");

    }


    // Generate personalized email content.

    const email = await generateEmail(
      env,
      business,
      lead,
      getFollowUpPurpose(job.step_number),
      {
        automated: true
      }
    );


    // Verify eligibility again after generation.

    const finalEligibility =
      await checkAutomationEligibility(
        env,
        job.tenant_id,
        job.lead_id,
        {
          sequenceId: job.sequence_id
        }
      );

    if (!finalEligibility.eligible) {

      if (
        PERMANENT_BLOCKS.has(
          finalEligibility.code
        )
      ) {

        await stopBlockedJob(
          db,
          job,
          finalEligibility.code,
          claimToken
        );

      } else {

        await releaseGenerationJob(
          db,
          job,
          claimToken,
          finalEligibility.code
        );

      }

      return {
        success: false,
        code: finalEligibility.code,
        emailSent: false
      };

    }


    // ====================================
    // GUARDED APPROVAL QUEUE UPDATE
    // ====================================

    const saved = await db.prepare(`
      UPDATE email_delivery_queue

      SET
        subject = ?1,

        body = ?2,

        sender_email = ?3,

        status = 'awaiting_approval',

        generated_at = CURRENT_TIMESTAMP,

        approved_at = NULL,

        approved_by = NULL,

        generation_claim_token = NULL,

        processing_started_at = NULL,

        next_retry_at = NULL,

        last_error = NULL,

        updated_at = CURRENT_TIMESTAMP

      WHERE id = ?4
        AND tenant_id = ?5
        AND lead_id = ?6
        AND sequence_id = ?7

        AND status = 'generating'

        AND generation_claim_token = ?8

        AND communication_id IS NULL

        AND LOWER(TRIM(recipient_email)) = ?9

        AND EXISTS (
          SELECT 1

          FROM email_follow_up_sequences s

          JOIN leads l
            ON l.id = s.lead_id
            AND l.tenant_id = s.tenant_id

          JOIN tenant_email_automation_settings a
            ON a.tenant_id = s.tenant_id

          JOIN tenant_subscriptions sub
            ON sub.tenant_id = s.tenant_id

          JOIN tenant_email_settings e
            ON e.tenant_id = s.tenant_id

          JOIN customer_email_permissions p
            ON p.tenant_id = s.tenant_id
            AND p.email = ?9 COLLATE NOCASE

          WHERE s.id = email_delivery_queue.sequence_id
            AND s.tenant_id = email_delivery_queue.tenant_id
            AND s.lead_id = email_delivery_queue.lead_id

            AND s.status = 'active'

            AND a.enabled = 1
            AND a.stop_on_reply = 1

            AND l.follow_up_completed = 0

            AND LOWER(TRIM(l.status))
              IN ('new', 'contacted')

            AND LOWER(TRIM(l.email)) = ?9

            AND LOWER(TRIM(s.recipient_email)) = ?9

            AND email_delivery_queue.step_number
              = s.current_step + 1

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

            AND LOWER(TRIM(e.sender_email)) = ?3

            AND LOWER(TRIM(e.domain))
              = SUBSTR(?3, INSTR(?3, '@') + 1)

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

                  OR LOWER(TRIM(m.from_email)) = ?9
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
        )
    `).bind(
      email.subject,
      email.body,
      finalEligibility.senderEmail,
      job.id,
      job.tenant_id,
      job.lead_id,
      job.sequence_id,
      claimToken,
      finalEligibility.recipientEmail
    ).run();

    if (saved.meta?.changes !== 1) {

      await releaseGenerationJob(
        db,
        job,
        claimToken,
        "JOB_STATE_CHANGED"
      );

      return {
        success: false,
        code: "JOB_STATE_CHANGED",
        emailSent: false
      };

    }

    return {
      success: true,
      code: "EMAIL_GENERATED",
      queueId: job.id,
      sequenceId: job.sequence_id,
      stepNumber: job.step_number,
      status: "awaiting_approval",
      emailSent: false
    };

  } catch (error) {

    console.error(
      "Automated email generation failed:",
      error?.message || "Unknown error"
    );

    if (claimed) {

      try {

        await recordGenerationFailure(
          db,
          job,
          claimToken
        );

      } catch {

        console.error(
          "Unable to update generation job."
        );

      }

    }

    return {
      success: false,
      code: "GENERATION_FAILED",
      emailSent: false
    };

  }

}


// ========================================
// PROCESS DUE GENERATION BATCH
// ========================================

export async function processDueEmailJobs(
  env,
  limit = MAX_BATCH_SIZE
) {

  if (!env?.DB || !env?.AI) {

    return {
      success: false,
      code: "PROCESSOR_NOT_CONFIGURED",
      emailsSent: 0
    };

  }

  const recovered = await recoverGenerationJobs(
    env.DB
  );

  const jobs = await getDueEmailJobs(
    env.DB,
    limit
  );

  const results = [];

  for (const job of jobs) {

    const result =
      await processEmailGenerationJob(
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

    recovered,

    jobsFound: jobs.length,

    generated: results.filter(
      item => item.success
    ).length,

    notGenerated: results.filter(
      item => !item.success
    ).length,

    emailsSent: 0,

    results
  };

}
