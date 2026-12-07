import {
  getVerifiedSender,
  getBusinessReplyAddress
} from "./email-delivery.js";

const MAX_CLAIM_AGE_MINUTES = 5;


// ========================================
// STANDARD FAILURE RESPONSE
// ========================================

function failure(code) {

  return {

    success: false,

    code,

    providerAuthorized: false,

    emailSent: false

  };

}


// ========================================
// DELIVERY SAFETY SWITCH
// ========================================

function deliveryEnabled(env) {

  return env?.EMAIL_DELIVERY_ENABLED === "true";

}


// ========================================
// INPUT VALIDATION
// ========================================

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

function reservedRecipient(value) {

  const email = String(value || "")

    .trim()

    .toLowerCase();

  const domain = email.split("@").pop();

  return (

    domain === "invalid" ||

    domain.endsWith(".invalid") ||

    domain === "localhost" ||

    domain.endsWith(".localhost") ||

    domain === "test" ||

    domain.endsWith(".test") ||

    domain === "example" ||

    domain.endsWith(".example") ||

    domain === "example.com" ||

    domain === "example.org" ||

    domain === "example.net" ||

    domain.endsWith(".example.com") ||

    domain.endsWith(".example.org") ||

    domain.endsWith(".example.net")

  );

}

function validContent(subject, body) {

  return (

    typeof subject === "string" &&

    subject.trim().length > 0 &&

    subject.length <= 250 &&

    !/[\r\n]/.test(subject) &&

    typeof body === "string" &&

    body.trim().length > 0 &&

    body.length <= 20000

  );

}

function validJob(job, claimToken) {

  return Boolean(

    job &&

    validId(job.id) &&

    validId(job.tenant_id) &&

    validId(job.lead_id) &&

    validId(job.sequence_id) &&

    validId(claimToken)

  );

}


// ========================================
// LOAD CURRENT CLAIMED DELIVERY
// ========================================

async function loadClaimedDelivery(

  db,

  job,

  claimToken

) {

  return db.prepare(`

    SELECT

      q.*,

      s.status AS sequence_status,

      s.current_step AS sequence_current_step

    FROM email_delivery_queue q

    JOIN email_follow_up_sequences s

      ON s.id = q.sequence_id

      AND s.tenant_id = q.tenant_id

      AND s.lead_id = q.lead_id

    WHERE q.id = ?

      AND q.tenant_id = ?

      AND q.lead_id = ?

      AND q.sequence_id = ?

      AND q.delivery_claim_token = ?

      AND q.status = 'processing'

    LIMIT 1

  `).bind(

    job.id,

    job.tenant_id,

    job.lead_id,

    job.sequence_id,

    claimToken

  ).first();

}


// ========================================
// CHECK CLAIM STATE
// ========================================

function checkClaimState(item) {

  if (!item) {

    return "DELIVERY_CLAIM_NOT_FOUND";

  }

  if (item.status !== "processing") {

    return "DELIVERY_NOT_PROCESSING";

  }

  if (item.sequence_status !== "active") {

    return "SEQUENCE_NOT_ACTIVE";

  }

  if (

    item.step_number !==

      item.sequence_current_step + 1

  ) {

    return "SEQUENCE_STEP_CHANGED";

  }

  if (

    item.cancelled_at !== null ||

    item.cancellation_reason !== null

  ) {

    return "EMAIL_CANCELLED";

  }

  if (

    item.provider_request_started_at !== null ||

    item.provider_message_id !== null ||

    item.communication_id !== null ||

    item.delivery_unknown_at !== null ||

    item.sent_at !== null ||

    item.attempt_count !== 0

  ) {

    return "DELIVERY_ALREADY_ATTEMPTED";

  }

  if (

    !item.approved_at ||

    !item.approved_by ||

    !item.generated_at

  ) {

    return "APPROVAL_REQUIRED";

  }

  if (!item.processing_started_at) {

    return "CLAIM_TIMESTAMP_REQUIRED";

  }

  if (item.generation_claim_token !== null) {

    return "GENERATION_CLAIM_ACTIVE";

  }

  if (

    !validEmail(item.recipient_email) ||

    !validEmail(item.sender_email)

  ) {

    return "INVALID_EMAIL_ADDRESS";

  }

  if (

    !validContent(

      item.subject,

      item.body

    )

  ) {

    return "INVALID_EMAIL_CONTENT";

  }

  if (

    typeof item.idempotency_key !== "string" ||

    !item.idempotency_key.trim() ||

    item.idempotency_key.length > 256 ||

    /[\r\n]/.test(item.idempotency_key)

  ) {

    return "INVALID_IDEMPOTENCY_KEY";

  }

  return null;

}


// ========================================
// VERIFY CURRENT DATABASE ELIGIBILITY
// ========================================

async function verifyCurrentEligibility(

  db,

  item,

  claimToken,

  replyTo

) {

  const result = await db.prepare(`

    SELECT 1 AS eligible

    FROM email_delivery_queue q

    JOIN email_follow_up_sequences s

      ON s.id = q.sequence_id

      AND s.tenant_id = q.tenant_id

      AND s.lead_id = q.lead_id

    JOIN tenant_email_automation_settings a

      ON a.tenant_id = q.tenant_id

    JOIN leads l

      ON l.id = q.lead_id

      AND l.tenant_id = q.tenant_id

    JOIN tenant_subscriptions sub

      ON sub.tenant_id = q.tenant_id

    JOIN tenant_email_settings e

      ON e.tenant_id = q.tenant_id

    JOIN customer_email_permissions p

      ON p.tenant_id = q.tenant_id

      AND p.email = q.recipient_email COLLATE NOCASE

    WHERE q.id = ?1

      AND q.tenant_id = ?2

      AND q.delivery_claim_token = ?3

      AND q.status = 'processing'

      AND q.cancelled_at IS NULL

      AND q.cancellation_reason IS NULL

      AND q.provider_request_started_at IS NULL

      AND q.provider_message_id IS NULL

      AND q.communication_id IS NULL

      AND q.delivery_unknown_at IS NULL

      AND q.sent_at IS NULL

      AND q.generation_claim_token IS NULL

      AND q.attempt_count = 0

      AND q.approved_at IS NOT NULL

      AND q.approved_by IS NOT NULL

      AND q.generated_at IS NOT NULL

      AND julianday(q.processing_started_at)

        >= julianday('now', '-5 minutes')

      AND julianday(q.processing_started_at)

        <= julianday('now')

      AND julianday(q.scheduled_at)

        <= julianday('now')

      AND (

        q.next_retry_at IS NULL

        OR julianday(q.next_retry_at)

          <= julianday('now')

      )

      AND s.status = 'active'

      AND q.step_number = s.current_step + 1

      AND a.enabled = 1

      AND a.sending_mode = 'approval'

      AND a.stop_on_reply = 1

      AND l.follow_up_completed = 0

      AND LOWER(TRIM(l.status))

        IN ('new', 'contacted')

      AND LOWER(TRIM(l.email))

        = LOWER(TRIM(q.recipient_email))

      AND LOWER(TRIM(s.recipient_email))

        = LOWER(TRIM(q.recipient_email))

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

        = LOWER(TRIM(q.sender_email))

      AND LOWER(TRIM(e.domain))

        = SUBSTR(

          LOWER(TRIM(q.sender_email)),

          INSTR(q.sender_email, '@') + 1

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

      AND EXISTS (

        SELECT 1

        FROM tenant_members tm

        WHERE tm.tenant_id = q.tenant_id

          AND tm.user_id = q.approved_by

          AND tm.role = 'owner'

      )

      AND (

        SELECT COUNT(*)

        FROM tenant_inboxes i

        WHERE i.tenant_id = q.tenant_id

          AND i.is_active = 1

      ) = 1

      AND EXISTS (

        SELECT 1

        FROM tenant_inboxes i

        WHERE i.tenant_id = q.tenant_id

          AND i.is_active = 1

          AND i.recipient_email = ?4 COLLATE NOCASE

      )

      AND NOT EXISTS (

        SELECT 1

        FROM inbox_messages m

        WHERE m.tenant_id = q.tenant_id

          AND (

            m.lead_id = l.id

            OR LOWER(TRIM(m.from_email))

              = LOWER(TRIM(q.recipient_email))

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

        WHERE d.tenant_id = q.tenant_id

          AND (

            (

              d.status = 'sent'

              AND date(d.sent_at) = date('now')

            )

            OR d.status = 'processing'

            OR d.status = 'delivery_unknown'

          )

      ) <= a.daily_email_limit

    LIMIT 1

  `).bind(

    item.id,

    item.tenant_id,

    claimToken,

    replyTo

  ).first();

  return result?.eligible === 1;

}


// ========================================
// FINAL PREFLIGHT VALIDATION
// ========================================

export async function validateClaimedDelivery(

  env,

  job,

  claimToken

) {

  if (!deliveryEnabled(env)) {

    return failure("DELIVERY_DISABLED");

  }

  if (!env?.DB) {

    return failure("DATABASE_UNAVAILABLE");

  }

  if (!validJob(job, claimToken)) {

    return failure("INVALID_DELIVERY_CLAIM");

  }

  const item = await loadClaimedDelivery(

    env.DB,

    job,

    claimToken

  );

  const stateError = checkClaimState(item);

  if (stateError) {

    return failure(stateError);

  }

  if (reservedRecipient(item.recipient_email)) {

    return failure("RESERVED_RECIPIENT_BLOCKED");

  }

  const sender = await getVerifiedSender(

    env.DB,

    item.tenant_id

  );

  if (!sender.ok) {

    return failure("SENDER_NOT_VERIFIED");

  }

  if (sender.senderEmail !== item.sender_email) {

    return failure("SENDER_CHANGED");

  }

  const inbox = await getBusinessReplyAddress(

    env.DB,

    item.tenant_id

  );

  if (

    !inbox.ok ||

    !validEmail(inbox.replyTo)

  ) {

    return failure("BUSINESS_INBOX_REQUIRED");

  }

  const eligible = await verifyCurrentEligibility(

    env.DB,

    item,

    claimToken,

    inbox.replyTo

  );

  if (!eligible) {

    return failure("FINAL_ELIGIBILITY_REJECTED");

  }

  if (!deliveryEnabled(env)) {

    return failure("DELIVERY_DISABLED");

  }

  return {

    success: true,

    code: "DELIVERY_PREFLIGHT_PASSED",

    providerAuthorized: false,

    emailSent: false,

    queueId: item.id,

    tenantId: item.tenant_id,

    leadId: item.lead_id,

    sequenceId: item.sequence_id,

    claimToken,

    approvedAt: item.approved_at,

    approvedBy: item.approved_by,

    updatedAt: item.updated_at,

    senderEmail: sender.senderEmail,

    senderName: sender.senderName,

    recipientEmail: item.recipient_email,

    replyTo: inbox.replyTo,

    subject: item.subject,

    body: item.body,

    idempotencyKey: item.idempotency_key

  };

}


// ========================================
// ATOMIC PROVIDER ATTEMPT AUTHORIZATION
// ========================================

export async function authorizeProviderAttempt(

  env,

  job,

  claimToken

) {

  if (!deliveryEnabled(env)) {

    return failure("DELIVERY_DISABLED");

  }

  if (!env?.DB) {

    return failure("DATABASE_UNAVAILABLE");

  }

  if (!validJob(job, claimToken)) {

    return failure("INVALID_DELIVERY_CLAIM");

  }

  // Run a fresh preflight internally.
  // Never trust a caller-supplied validation.

  const preflight = await validateClaimedDelivery(

    env,

    job,

    claimToken

  );

  if (!preflight.success) {

    return preflight;

  }

  if (reservedRecipient(preflight.recipientEmail)) {

    return failure("RESERVED_RECIPIENT_BLOCKED");

  }

  if (!deliveryEnabled(env)) {

    return failure("DELIVERY_DISABLED");

  }

  // This atomic update is the final database
  // authorization boundary.
  //
  // Once recorded, cancellation must treat
  // the attempt as potentially in flight.

  const result = await env.DB.prepare(`

    UPDATE email_delivery_queue

    SET

      provider_request_started_at = CURRENT_TIMESTAMP,

      attempt_count = attempt_count + 1,

      last_error = NULL,

      updated_at = CURRENT_TIMESTAMP

    WHERE id = ?1

      AND tenant_id = ?2

      AND lead_id = ?3

      AND sequence_id = ?4

      AND delivery_claim_token = ?5

      AND status = 'processing'

      AND approved_at = ?6

      AND approved_by = ?7

      AND updated_at = ?8

      AND sender_email = ?9

      AND recipient_email = ?10 COLLATE NOCASE

      AND subject = ?11

      AND body = ?12

      AND idempotency_key = ?13

      AND generated_at IS NOT NULL

      AND cancelled_at IS NULL

      AND cancellation_reason IS NULL

      AND provider_request_started_at IS NULL

      AND provider_message_id IS NULL

      AND communication_id IS NULL

      AND delivery_unknown_at IS NULL

      AND generation_claim_token IS NULL

      AND sent_at IS NULL

      AND attempt_count = 0

      AND julianday(processing_started_at)

        >= julianday('now', '-5 minutes')

      AND julianday(processing_started_at)

        <= julianday('now')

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

          AND p.email = ?10 COLLATE NOCASE

        WHERE s.id =

          email_delivery_queue.sequence_id

          AND s.tenant_id =

            email_delivery_queue.tenant_id

          AND s.lead_id =

            email_delivery_queue.lead_id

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

            = LOWER(TRIM(?10))

          AND LOWER(TRIM(s.recipient_email))

            = LOWER(TRIM(?10))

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

            = LOWER(TRIM(?9))

          AND LOWER(TRIM(e.domain))

            = SUBSTR(

              LOWER(TRIM(?9)),

              INSTR(?9, '@') + 1

            )

          AND LENGTH(

            TRIM(COALESCE(e.resend_domain_id, ''))

          ) > 0

          AND COALESCE(e.sender_name, '')

            = ?15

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

          AND EXISTS (

            SELECT 1

            FROM tenant_members tm

            WHERE tm.tenant_id = s.tenant_id

              AND tm.user_id = ?7

              AND tm.role = 'owner'

          )

          AND (

            SELECT COUNT(*)

            FROM tenant_inboxes i

            WHERE i.tenant_id = s.tenant_id

              AND i.is_active = 1

          ) = 1

          AND EXISTS (

            SELECT 1

            FROM tenant_inboxes i

            WHERE i.tenant_id = s.tenant_id

              AND i.is_active = 1

              AND i.recipient_email = ?14 COLLATE NOCASE

          )

          AND NOT EXISTS (

            SELECT 1

            FROM inbox_messages m

            WHERE m.tenant_id = l.tenant_id

              AND (

                m.lead_id = l.id

                OR LOWER(TRIM(m.from_email))

                  = LOWER(TRIM(?10))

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

          ) <= a.daily_email_limit

      )

  `).bind(

    preflight.queueId,

    preflight.tenantId,

    preflight.leadId,

    preflight.sequenceId,

    claimToken,

    preflight.approvedAt,

    preflight.approvedBy,

    preflight.updatedAt,

    preflight.senderEmail,

    preflight.recipientEmail,

    preflight.subject,

    preflight.body,

    preflight.idempotencyKey,

    preflight.replyTo,

    preflight.senderName || ""

  ).run();

  if (result.meta?.changes !== 1) {

    return failure("PROVIDER_AUTHORIZATION_REJECTED");

  }

  // Authorization does not mean an email
  // has been sent or accepted by Resend.

  return {

    success: true,

    code: "PROVIDER_ATTEMPT_AUTHORIZED",

    providerAuthorized: true,

    emailSent: false,

    reconciliationRequired: true,

    queueId: preflight.queueId,

    tenantId: preflight.tenantId,

    leadId: preflight.leadId,

    sequenceId: preflight.sequenceId,

    claimToken,

    message: {

      senderEmail: preflight.senderEmail,

      senderName: preflight.senderName,

      recipientEmail: preflight.recipientEmail,

      replyTo: preflight.replyTo,

      subject: preflight.subject,

      body: preflight.body,

      idempotencyKey: preflight.idempotencyKey

    }

  };

}


// ========================================
// PREFLIGHT CONFIGURATION
// ========================================

export function getPreflightConfiguration() {

  return {

    maxClaimAgeMinutes: MAX_CLAIM_AGE_MINUTES,

    approvalRequired: true,

    consentRequired: true,

    verifiedSenderRequired: true,

    businessInboxRequired: true,

    stopOnReplyRequired: true,

    reservedRecipientsBlocked: true,

    atomicProviderAuthorization: true,

    providerSendingImplemented: false

  };

}
