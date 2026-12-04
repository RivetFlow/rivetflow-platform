
import {
  checkAutomationEligibility
} from "./email-automation-eligibility.js";

const DAY_MS = 86400000;

function failure(code, reason) {

  return {
    success: false,
    code,
    reason
  };

}

function validSchedule(schedule) {

  if (!schedule) return false;

  const first = Number(schedule.first);
  const second = Number(schedule.second);
  const final = Number(schedule.final);

  return (
    Number.isInteger(first) &&
    Number.isInteger(second) &&
    Number.isInteger(final) &&
    first >= 1 &&
    first < second &&
    second < final &&
    final <= 90
  );

}


// ========================================
// SECURE CUSTOMER ENROLLMENT
// ========================================

export async function enrollEmailSequence(
  env,
  tenantId,
  leadId
) {

  if (!env?.DB || !tenantId || !leadId) {

    return failure(
      "INVALID_REQUEST",
      "Database, workspace and lead are required."
    );

  }

  const db = env.DB;

  try {

    // Check all preliminary eligibility rules.

    const eligibility =
      await checkAutomationEligibility(
        env,
        tenantId,
        leadId
      );

    if (!eligibility.eligible) {

      return failure(
        eligibility.code,
        eligibility.reason
      );

    }


    // Validate the configured schedule.

    if (!validSchedule(eligibility.schedule)) {

      return failure(
        "INVALID_SCHEDULE",
        "The follow-up schedule is invalid."
      );

    }


    // Generate unique sequence and queue IDs.

    const sequenceId = crypto.randomUUID();

    const queueId = crypto.randomUUID();

    const idempotencyKey =
      `rivetflow-followup-${sequenceId}-1`;


    // Calculate follow-up timing from enrollment.

    const now = Date.now();

    const startedAt =
      new Date(now).toISOString();

    const firstSendAt = new Date(

      now +
      Number(eligibility.schedule.first) * DAY_MS

    ).toISOString();


    // ====================================
    // GUARDED SEQUENCE INSERT
    // ====================================

    const insertSequence = db.prepare(`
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
      SELECT
        ?1,
        l.tenant_id,
        l.id,
        ?2,
        'active',
        0,
        ?3,
        ?4,
        ?4,
        ?4
      FROM leads l

      INNER JOIN tenant_email_automation_settings a
        ON a.tenant_id = l.tenant_id

      INNER JOIN tenant_subscriptions s
        ON s.tenant_id = l.tenant_id

      INNER JOIN tenant_email_settings e
        ON e.tenant_id = l.tenant_id

      INNER JOIN customer_email_permissions p
        ON p.tenant_id = l.tenant_id
        AND p.email = ?2 COLLATE NOCASE

      WHERE l.id = ?5
        AND l.tenant_id = ?6

        AND LOWER(TRIM(l.email)) = ?2

        AND LOWER(TRIM(l.status))
          IN ('new', 'contacted')

        AND l.follow_up_completed = 0

        AND a.enabled = 1
        AND a.stop_on_reply = 1
        AND a.sending_mode = ?7

        AND a.first_follow_up_days = ?8
        AND a.second_follow_up_days = ?9
        AND a.final_follow_up_days = ?10

        AND (
          (
            s.status = 'active'
            AND julianday(s.current_period_end)
              > julianday('now')
          )
          OR
          (
            s.status = 'past_due'
            AND julianday(s.grace_period_ends_at)
              > julianday('now')
          )
        )

        AND e.verification_status = 'verified'
        AND LOWER(TRIM(e.sender_email)) = ?11

        AND LENGTH(
          TRIM(COALESCE(e.resend_domain_id, ''))
        ) > 0

        AND LOWER(TRIM(e.domain))
          = SUBSTR(?11, INSTR(?11, '@') + 1)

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
              OR LOWER(TRIM(m.from_email)) = ?2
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

        AND NOT EXISTS (
          SELECT 1
          FROM email_follow_up_sequences existing
          WHERE existing.tenant_id = l.tenant_id
            AND (
              existing.lead_id = l.id
              OR (
                existing.recipient_email
                  = ?2 COLLATE NOCASE
                AND existing.status IN (
                  'pending',
                  'active',
                  'paused'
                )
              )
            )
        )

        AND (
          SELECT COUNT(*)
          FROM email_delivery_queue q
          WHERE q.tenant_id = l.tenant_id
            AND (
              (
                q.status = 'sent'
                AND DATE(q.sent_at) = DATE('now')
              )
              OR q.status = 'processing'
              OR q.status = 'delivery_unknown'
            )
        ) < a.daily_email_limit

      ON CONFLICT DO NOTHING
    `).bind(

      sequenceId,

      eligibility.recipientEmail,

      firstSendAt,

      startedAt,

      leadId,

      tenantId,

      eligibility.sendingMode,

      Number(eligibility.schedule.first),

      Number(eligibility.schedule.second),

      Number(eligibility.schedule.final),

      eligibility.senderEmail

    );


    // ====================================
    // CREATE FIRST DELIVERY QUEUE RECORD
    // ====================================

    const insertQueue = db.prepare(`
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
        attempt_count,
        provider,
        idempotency_key,
        created_at,
        updated_at
      )
      SELECT
        ?1,
        s.tenant_id,
        s.lead_id,
        s.id,
        1,
        s.recipient_email,
        ?2,
        'pending',
        s.next_send_at,
        0,
        'resend',
        ?3,
        ?4,
        ?4
      FROM email_follow_up_sequences s
      WHERE s.id = ?5
        AND s.tenant_id = ?6
        AND s.lead_id = ?7
        AND s.status = 'active'
        AND s.current_step = 0
    `).bind(

      queueId,

      eligibility.senderEmail,

      idempotencyKey,

      startedAt,

      sequenceId,

      tenantId,

      leadId

    );


    // ====================================
    // ATOMIC DATABASE TRANSACTION
    // ====================================

    const results = await db.batch([

      insertSequence,

      insertQueue

    ]);

    const sequenceCreated =
      Number(results[0]?.meta?.changes || 0);

    const queueCreated =
      Number(results[1]?.meta?.changes || 0);


    // No enrollment if eligibility changed
    // or another request enrolled the lead.

    if (
      sequenceCreated === 0 &&
      queueCreated === 0
    ) {

      return failure(
        "ENROLLMENT_REJECTED",
        "Eligibility changed or a follow-up sequence already exists."
      );

    }

    if (
      sequenceCreated !== 1 ||
      queueCreated !== 1
    ) {

      throw new Error(
        "Unexpected enrollment database result."
      );

    }


    // ====================================
    // ENROLLMENT SUCCESS
    // ====================================

    return {

      success: true,

      code: "SEQUENCE_ENROLLED",

      message:
        "Customer enrolled in the email follow-up sequence.",

      sequence: {

        id: sequenceId,

        tenantId,

        leadId,

        recipientEmail:
          eligibility.recipientEmail,

        status: "active",

        currentStep: 0,

        startedAt,

        nextSendAt: firstSendAt,

        sendingMode:
          eligibility.sendingMode,

        requiresApproval:
          eligibility.requiresApproval

      },

      queue: {

        id: queueId,

        stepNumber: 1,

        status: "pending",

        scheduledAt: firstSendAt

      },

      emailSent: false

    };

  } catch (error) {

    console.error(
      "Email sequence enrollment failed:",
      error?.message || "Unknown error"
    );

    return failure(
      "ENROLLMENT_ERROR",
      "Unable to enroll the customer. Check the existing sequence before retrying."
    );

  }

}
