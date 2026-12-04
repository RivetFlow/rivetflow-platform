
import {
  loadEmailBusiness,
  loadEmailLead,
  generateEmail,
  getFollowUpPurpose
} from "./email-ai.js";

import {
  checkAutomationEligibility
} from "./email-automation-eligibility.js";


// ========================================
// PROCESSOR CONFIGURATION
// ========================================

const MAX_BATCH_SIZE = 5;

const MAX_GENERATION_ATTEMPTS = 3;

const RETRY_DELAY_MS = 15 * 60 * 1000;


// ========================================
// FIND DUE FOLLOW-UP EMAILS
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
      q.status,
      q.attempt_count,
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

      AND q.step_number = s.current_step + 1

      AND q.attempt_count < ?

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
// CLAIM EMAIL GENERATION JOB
// ========================================

async function claimGenerationJob(
  db,
  job
) {

  const result = await db.prepare(`
    UPDATE email_delivery_queue
    SET
      status = 'generating',
      processing_started_at = CURRENT_TIMESTAMP,
      attempt_count = attempt_count + 1,
      last_error = NULL,
      updated_at = CURRENT_TIMESTAMP

    WHERE id = ?
      AND tenant_id = ?
      AND lead_id = ?
      AND sequence_id = ?
      AND status = 'pending'
      AND communication_id IS NULL
      AND attempt_count < ?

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

    job.id,

    job.tenant_id,

    job.lead_id,

    job.sequence_id,

    MAX_GENERATION_ATTEMPTS

  ).run();

  return result.meta?.changes === 1;

}


// ========================================
// HANDLE GENERATION FAILURE
// ========================================

async function recordGenerationFailure(
  db,
  job
) {

  const nextRetryAt = new Date(

    Date.now() + RETRY_DELAY_MS

  ).toISOString();

  await db.prepare(`
    UPDATE email_delivery_queue
    SET
      status = CASE
        WHEN attempt_count >= ?
        THEN 'failed'
        ELSE 'pending'
      END,

      next_retry_at = CASE
        WHEN attempt_count >= ?
        THEN NULL
        ELSE ?
      END,

      processing_started_at = NULL,

      last_error = 'Email generation failed.',

      updated_at = CURRENT_TIMESTAMP

    WHERE id = ?
      AND tenant_id = ?
      AND status = 'generating'
      AND communication_id IS NULL
  `).bind(

    MAX_GENERATION_ATTEMPTS,

    MAX_GENERATION_ATTEMPTS,

    nextRetryAt,

    job.id,

    job.tenant_id

  ).run();

}


// ========================================
// RELEASE BLOCKED GENERATION JOB
// ========================================

async function releaseGenerationJob(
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
      status = 'pending',

      attempt_count = CASE
        WHEN attempt_count > 0
        THEN attempt_count - 1
        ELSE 0
      END,

      next_retry_at = ?,

      processing_started_at = NULL,

      last_error = ?,

      updated_at = CURRENT_TIMESTAMP

    WHERE id = ?
      AND tenant_id = ?
      AND status = 'generating'
      AND communication_id IS NULL
  `).bind(

    nextRetryAt,

    code,

    job.id,

    job.tenant_id

  ).run();

}


// ========================================
// PROCESS INDIVIDUAL EMAIL JOB
// ========================================

export async function processEmailGenerationJob(
  env,
  job
) {

  if (!env?.DB || !env?.AI) {

    return {

      success: false,

      code: "PROCESSOR_NOT_CONFIGURED"

    };

  }

  const db = env.DB;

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

      return {

        success: false,

        code: eligibility.code,

        emailSent: false

      };

    }


    // Claim the job before using AI.

    claimed = await claimGenerationJob(
      db,
      job
    );

    if (!claimed) {

      return {

        success: false,

        code: "JOB_ALREADY_CLAIMED",

        emailSent: false

      };

    }


    // Load business and customer context.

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

    const purpose = getFollowUpPurpose(
      job.step_number
    );


    // Generate personalized email content.

    const email = await generateEmail(

      env,

      business,

      lead,

      purpose,

      {
        automated: true
      }

    );


    // Recheck eligibility after AI generation.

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

      await releaseGenerationJob(

        db,

        job,

        finalEligibility.code

      );

      return {

        success: false,

        code: finalEligibility.code,

        emailSent: false

      };

    }


    // ====================================
    // SAVE GENERATED CONTENT
    // ====================================

    // All generated emails require approval
    // during this development stage.

    const saved = await db.prepare(`
      UPDATE email_delivery_queue
      SET
        subject = ?,
        body = ?,
        sender_email = ?,
        status = 'awaiting_approval',
        approved_at = NULL,
        approved_by = NULL,
        processing_started_at = NULL,
        next_retry_at = NULL,
        last_error = NULL,
        updated_at = CURRENT_TIMESTAMP

      WHERE id = ?
        AND tenant_id = ?
        AND lead_id = ?
        AND sequence_id = ?
        AND status = 'generating'
        AND communication_id IS NULL
        AND LOWER(TRIM(recipient_email)) = ?

        AND EXISTS (
          SELECT 1
          FROM email_follow_up_sequences s
          JOIN leads l
            ON l.id = s.lead_id
            AND l.tenant_id = s.tenant_id
          JOIN tenant_email_automation_settings a
            ON a.tenant_id = s.tenant_id

          WHERE s.id = email_delivery_queue.sequence_id
            AND s.tenant_id = email_delivery_queue.tenant_id
            AND s.lead_id = email_delivery_queue.lead_id
            AND s.status = 'active'
            AND a.enabled = 1
            AND l.follow_up_completed = 0
            AND LOWER(TRIM(l.status))
              IN ('new', 'contacted')
            AND LOWER(TRIM(l.email))
              = LOWER(TRIM(email_delivery_queue.recipient_email))
            AND email_delivery_queue.step_number
              = s.current_step + 1
        )
    `).bind(

      email.subject,

      email.body,

      finalEligibility.senderEmail,

      job.id,

      job.tenant_id,

      job.lead_id,

      job.sequence_id,

      finalEligibility.recipientEmail

    ).run();

    if (saved.meta?.changes !== 1) {

      await releaseGenerationJob(

        db,

        job,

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
          job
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
// PROCESS DUE EMAIL GENERATION BATCH
// ========================================

export async function processDueEmailJobs(
  env,
  limit = MAX_BATCH_SIZE
) {

  if (!env?.DB || !env?.AI) {

    return {

      success: false,

      code: "PROCESSOR_NOT_CONFIGURED"

    };

  }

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
