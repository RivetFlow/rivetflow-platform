import {
  requireTenant
} from "../_lib/tenant.js";

import {
  checkAutomationEligibility
} from "../_lib/email-automation-eligibility.js";

const MAX_RESULTS = 100;

const ALLOWED_STATUSES = new Set([
  "pending",
  "generating",
  "awaiting_approval",
  "approved",
  "scheduled",
  "processing",
  "sent",
  "failed",
  "cancelled",
  "delivery_unknown"
]);


// ========================================
// SECURE RESPONSE HELPERS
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

function failure(code, error, status = 400) {

  return jsonResponse({
    success: false,
    code,
    error
  }, status);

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

function validSubject(value) {

  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= 250 &&
    !/[\r\n]/.test(value)
  );

}

function validBody(value) {

  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= 20000
  );

}

function normalizeEmail(value) {

  return typeof value === "string"
    ? value.trim().toLowerCase()
    : "";

}


// ========================================
// SAME ORIGIN MUTATION PROTECTION
// ========================================

function validMutationOrigin(request) {

  const origin = request.headers.get("Origin");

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
// LOAD TENANT QUEUE ITEM
// ========================================

async function loadQueueItem(
  db,
  tenantId,
  queueId
) {

  return db.prepare(`
    SELECT
      q.*,
      l.customer_name,
      l.email AS current_lead_email,
      s.status AS sequence_status,
      s.current_step

    FROM email_delivery_queue q

    JOIN leads l
      ON l.id = q.lead_id
      AND l.tenant_id = q.tenant_id

    JOIN email_follow_up_sequences s
      ON s.id = q.sequence_id
      AND s.tenant_id = q.tenant_id
      AND s.lead_id = q.lead_id

    WHERE q.id = ?
      AND q.tenant_id = ?

    LIMIT 1
  `).bind(
    queueId,
    tenantId
  ).first();

}


// ========================================
// LIST EMAIL APPROVAL QUEUE
// ========================================

async function handleList(
  request,
  env,
  tenant
) {

  const url = new URL(request.url);

  const status =
    url.searchParams.get("status") ||
    "awaiting_approval";

  if (
    status !== "all" &&
    !ALLOWED_STATUSES.has(status)
  ) {

    return failure(
      "INVALID_STATUS",
      "Invalid email queue status."
    );

  }

  const requestedLimit = Number(
    url.searchParams.get("limit") || 50
  );

  const limit = Math.max(
    1,
    Math.min(
      MAX_RESULTS,
      Math.floor(requestedLimit) || 50
    )
  );

  const result = await env.DB.prepare(`
    SELECT
      q.id,
      q.lead_id,
      q.sequence_id,
      q.step_number,
      q.recipient_email,
      q.sender_email,
      q.subject,
      q.body,
      q.status,
      q.scheduled_at,
      q.generated_at,
      q.approved_at,
      q.approved_by,
      q.sent_at,
      q.cancelled_at,
      q.cancellation_reason,
      q.last_error,
      q.created_at,
      q.updated_at,

      l.customer_name,

      s.status AS sequence_status

    FROM email_delivery_queue q

    JOIN leads l
      ON l.id = q.lead_id
      AND l.tenant_id = q.tenant_id

    JOIN email_follow_up_sequences s
      ON s.id = q.sequence_id
      AND s.tenant_id = q.tenant_id
      AND s.lead_id = q.lead_id

    WHERE q.tenant_id = ?

      AND (
        ? = 'all'
        OR q.status = ?
      )

    ORDER BY
      julianday(q.scheduled_at) ASC,
      q.id ASC

    LIMIT ?
  `).bind(
    tenant.tenantId,
    status,
    status,
    limit
  ).all();

  const counts = await env.DB.prepare(`
    SELECT
      status,
      COUNT(*) AS total

    FROM email_delivery_queue

    WHERE tenant_id = ?

    GROUP BY status
  `).bind(
    tenant.tenantId
  ).all();

  return jsonResponse({
    success: true,
    status,
    emails: result.results || [],
    counts: counts.results || [],
    limit
  });

}


// ========================================
// EDIT EMAIL AWAITING APPROVAL
// ========================================

async function handleEdit(
  env,
  tenant,
  item,
  data
) {

  if (item.status !== "awaiting_approval") {

    return failure(
      "EMAIL_NOT_EDITABLE",
      "Only emails awaiting approval can be edited.",
      409
    );

  }

  if (
    !validSubject(data.subject) ||
    !validBody(data.body)
  ) {

    return failure(
      "INVALID_EMAIL_CONTENT",
      "A valid subject and email body are required."
    );

  }

  const result = await env.DB.prepare(`
    UPDATE email_delivery_queue

    SET
      subject = ?1,
      body = ?2,
      approved_at = NULL,
      approved_by = NULL,
      updated_at = CURRENT_TIMESTAMP

    WHERE id = ?3
      AND tenant_id = ?4
      AND status = 'awaiting_approval'
      AND communication_id IS NULL
      AND subject IS ?5
      AND body IS ?6
      AND updated_at IS ?7
  `).bind(
    data.subject.trim(),
    data.body.trim(),
    item.id,
    tenant.tenantId,
    item.subject,
    item.body,
    item.updated_at
  ).run();

  if (result.meta?.changes !== 1) {

    return failure(
      "EMAIL_STATE_CHANGED",
      "The email changed. Refresh and try again.",
      409
    );

  }

  return jsonResponse({
    success: true,
    code: "EMAIL_UPDATED",
    queueId: item.id,
    status: "awaiting_approval",
    emailSent: false
  });

}


// ========================================
// APPROVE EMAIL FOR FUTURE DELIVERY
// ========================================

async function handleApprove(
  env,
  tenant,
  item,
  data
) {

  if (item.status === "approved") {

    return jsonResponse({
      success: true,
      code: "ALREADY_APPROVED",
      queueId: item.id,
      status: "approved",
      emailSent: false
    });

  }

  if (item.status !== "awaiting_approval") {

    return failure(
      "EMAIL_NOT_APPROVABLE",
      "This email is not awaiting approval.",
      409
    );

  }

  // Require the exact content reviewed
  // by the business owner.

  if (
    data.subject !== item.subject ||
    data.body !== item.body ||
    data.updatedAt !== item.updated_at
  ) {

    return failure(
      "EMAIL_CONTENT_CHANGED",
      "Refresh and review the current email before approving.",
      409
    );

  }

  if (
    !validSubject(item.subject) ||
    !validBody(item.body)
  ) {

    return failure(
      "INVALID_EMAIL_CONTENT",
      "The email content is invalid.",
      409
    );

  }

  const eligibility =
    await checkAutomationEligibility(
      env,
      tenant.tenantId,
      item.lead_id,
      {
        sequenceId: item.sequence_id
      }
    );

  if (!eligibility.eligible) {

    return failure(
      eligibility.code,
      eligibility.reason ||
        "The email is no longer eligible.",
      409
    );

  }

  if (
    normalizeEmail(item.recipient_email)
      !== eligibility.recipientEmail ||

    normalizeEmail(item.sender_email)
      !== eligibility.senderEmail
  ) {

    return failure(
      "EMAIL_ADDRESS_CHANGED",
      "The sender or recipient has changed.",
      409
    );

  }


  // ======================================
  // ATOMIC APPROVAL WITH FINAL SAFEGUARDS
  // ======================================

  const result = await env.DB.prepare(`
    UPDATE email_delivery_queue

    SET
      status = 'approved',
      approved_at = CURRENT_TIMESTAMP,
      approved_by = ?1,
      last_error = NULL,
      updated_at = CURRENT_TIMESTAMP

    WHERE id = ?2
      AND tenant_id = ?3
      AND lead_id = ?4
      AND sequence_id = ?5
      AND status = 'awaiting_approval'
      AND communication_id IS NULL
      AND subject = ?6
      AND body = ?7
      AND updated_at = ?8
      AND LOWER(TRIM(recipient_email)) = ?9
      AND LOWER(TRIM(sender_email)) = ?10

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

        JOIN tenant_members tm
          ON tm.tenant_id = s.tenant_id
          AND tm.user_id = ?1
          AND tm.role = 'owner'

        WHERE s.id = email_delivery_queue.sequence_id

          AND s.tenant_id = email_delivery_queue.tenant_id

          AND s.lead_id = email_delivery_queue.lead_id

          AND s.status = 'active'

          AND email_delivery_queue.step_number
            = s.current_step + 1

          AND a.enabled = 1

          AND a.stop_on_reply = 1

          AND a.sending_mode IN (
            'approval',
            'automatic'
          )

          AND l.follow_up_completed = 0

          AND LOWER(TRIM(l.status))
            IN ('new', 'contacted')

          AND LOWER(TRIM(l.email)) = ?9

          AND LOWER(TRIM(s.recipient_email)) = ?9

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

          AND LOWER(TRIM(e.sender_email)) = ?10

          AND LOWER(TRIM(e.domain))
            = SUBSTR(?10, INSTR(?10, '@') + 1)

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
    tenant.user.id,
    item.id,
    tenant.tenantId,
    item.lead_id,
    item.sequence_id,
    item.subject,
    item.body,
    item.updated_at,
    eligibility.recipientEmail,
    eligibility.senderEmail
  ).run();

  if (result.meta?.changes !== 1) {

    return failure(
      "APPROVAL_STATE_CHANGED",
      "Email eligibility or content changed. Refresh and try again.",
      409
    );

  }

  return jsonResponse({
    success: true,
    code: "EMAIL_APPROVED",
    queueId: item.id,
    status: "approved",
    emailSent: false
  });

}


// ========================================
// CANCEL EMAIL AND STOP SEQUENCE
// ========================================

async function handleCancel(
  env,
  tenant,
  item
) {

  const cancellationReason =
    "OWNER_CANCELLED";

  const cancellableStatuses = [
    "pending",
    "generating",
    "awaiting_approval",
    "approved",
    "scheduled",
    "processing",
    "delivery_unknown",
    "cancelled"
  ];

  if (!cancellableStatuses.includes(item.status)) {

    return failure(
      "EMAIL_NOT_CANCELLABLE",
      "This email cannot safely be cancelled.",
      409
    );

  }


  // ======================================
  // STOP THE SEQUENCE
  // ======================================

  const stopSequence = env.DB.prepare(`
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

      AND status IN (
        'pending',
        'active',
        'paused'
      )

      AND EXISTS (
        SELECT 1
        FROM tenant_members tm

        WHERE tm.tenant_id = ?3
          AND tm.user_id = ?5
          AND tm.role = 'owner'
      )

      AND EXISTS (
        SELECT 1
        FROM email_delivery_queue q

        WHERE q.id = ?6
          AND q.tenant_id = ?3
          AND q.sequence_id = ?2
          AND q.lead_id = ?4

          AND q.status IN (
            'pending',
            'generating',
            'awaiting_approval',
            'approved',
            'scheduled',
            'processing',
            'delivery_unknown',
            'cancelled'
          )
      )
  `).bind(
    cancellationReason,
    item.sequence_id,
    tenant.tenantId,
    item.lead_id,
    tenant.user.id,
    item.id
  );


  // ======================================
  // CANCEL UNSENT EMAILS AND REVOKE CLAIMS
  // ======================================

  const cancelUnsent = env.DB.prepare(`
    UPDATE email_delivery_queue

    SET
      status = 'cancelled',
      cancellation_reason = ?1,
      cancelled_at = CURRENT_TIMESTAMP,
      generation_claim_token = NULL,
      delivery_claim_token = NULL,
      processing_started_at = NULL,
      next_retry_at = NULL,
      updated_at = CURRENT_TIMESTAMP

    WHERE tenant_id = ?2
      AND sequence_id = ?3
      AND lead_id = ?4

      AND communication_id IS NULL
      AND provider_message_id IS NULL
      AND provider_request_started_at IS NULL
      AND delivery_unknown_at IS NULL
      AND sent_at IS NULL
      AND attempt_count = 0

      AND status IN (
        'pending',
        'generating',
        'awaiting_approval',
        'approved',
        'scheduled',
        'processing'
      )

      AND EXISTS (
        SELECT 1
        FROM email_follow_up_sequences s

        WHERE s.id = ?3
          AND s.tenant_id = ?2
          AND s.lead_id = ?4
          AND s.status = 'stopped'
      )

      AND EXISTS (
        SELECT 1
        FROM tenant_members tm

        WHERE tm.tenant_id = ?2
          AND tm.user_id = ?5
          AND tm.role = 'owner'
      )
  `).bind(
    cancellationReason,
    tenant.tenantId,
    item.sequence_id,
    item.lead_id,
    tenant.user.id
  );


  // ======================================
  // EXECUTE ATOMIC CANCELLATION
  // ======================================

  const results = await env.DB.batch([
    stopSequence,
    cancelUnsent
  ]);

  const current = await loadQueueItem(
    env.DB,
    tenant.tenantId,
    item.id
  );

  if (!current) {

    return failure(
      "EMAIL_NOT_FOUND",
      "The queued email was not found.",
      404
    );

  }

  const sequenceStopped =
    current.sequence_status === "stopped";

  if (!sequenceStopped) {

    return failure(
      "EMAIL_STATE_CHANGED",
      "The email or sequence changed before cancellation.",
      409
    );

  }


  // ======================================
  // CONFIRM SAFE CANCELLATION
  // ======================================

  if (current.status === "cancelled") {

    return jsonResponse({

      success: true,

      code: item.status === "cancelled"
        ? "ALREADY_CANCELLED"
        : "EMAIL_CANCELLED",

      queueId: current.id,

      sequenceId: current.sequence_id,

      status: "cancelled",

      sequenceStopped: true,

      cancelledEmails:
        Number(results[1]?.meta?.changes || 0),

      reconciliationRequired: false,

      emailSent: false

    });

  }


  // ======================================
  // PRESERVE UNCERTAIN DELIVERY RECORDS
  // ======================================

  const reconciliationRequired =

    current.status === "processing" ||

    current.status === "delivery_unknown" ||

    (
      current.provider_request_started_at !== null &&
      current.status !== "sent"
    ) ||

    (
      current.attempt_count > 0 &&
      current.status !== "sent"
    ) ||

    (
      current.provider_message_id !== null &&
      current.status !== "sent"
    ) ||

    (
      current.communication_id !== null &&
      current.status !== "sent"
    ) ||

    (
      current.delivery_unknown_at !== null &&
      current.status !== "sent"
    );

  return jsonResponse({

    success: true,

    code: reconciliationRequired
      ? "SEQUENCE_STOPPED_DELIVERY_UNCERTAIN"
      : "SEQUENCE_STOPPED",

    queueId: current.id,

    sequenceId: current.sequence_id,

    status: current.status,

    sequenceStopped: true,

    cancelledEmails:
      Number(results[1]?.meta?.changes || 0),

    reconciliationRequired,

    emailSent: current.status === "sent"
      ? true
      : reconciliationRequired
        ? null
        : false,

    message: reconciliationRequired
      ? "Future follow-ups have been stopped. The current delivery requires reconciliation."
      : "Future follow-ups have been stopped."

  });

}


// ========================================
// HANDLE OWNER ACTIONS
// ========================================

async function handleAction(
  request,
  env,
  tenant
) {

  if (!validMutationOrigin(request)) {

    return failure(
      "INVALID_ORIGIN",
      "Request origin could not be verified.",
      403
    );

  }

  const contentType =
    request.headers.get("Content-Type") || "";

  if (
    contentType.split(";")[0]
      .trim().toLowerCase()
      !== "application/json"
  ) {

    return failure(
      "INVALID_CONTENT_TYPE",
      "JSON content is required.",
      415
    );

  }

  let data;

  try {

    const raw = await request.text();

    if (raw.length > 100000) {

      return failure(
        "REQUEST_TOO_LARGE",
        "The request is too large.",
        413
      );

    }

    data = JSON.parse(raw);

  } catch {

    return failure(
      "INVALID_JSON",
      "Invalid JSON request."
    );

  }

  if (
    !data ||
    typeof data !== "object" ||
    Array.isArray(data)
  ) {

    return failure(
      "INVALID_REQUEST",
      "Invalid request."
    );

  }

  if (!validId(data.queueId)) {

    return failure(
      "INVALID_QUEUE_ID",
      "A valid email queue ID is required."
    );

  }

  if (
    !["edit", "approve", "cancel"]
      .includes(data.action)
  ) {

    return failure(
      "INVALID_ACTION",
      "Invalid email approval action."
    );

  }

  const item = await loadQueueItem(
    env.DB,
    tenant.tenantId,
    data.queueId
  );

  if (!item) {

    return failure(
      "EMAIL_NOT_FOUND",
      "The queued email was not found.",
      404
    );

  }

  switch (data.action) {

    case "edit":

      return handleEdit(
        env,
        tenant,
        item,
        data
      );

    case "approve":

      return handleApprove(
        env,
        tenant,
        item,
        data
      );

    case "cancel":

      return handleCancel(
        env,
        tenant,
        item
      );

    default:

      return failure(
        "INVALID_ACTION",
        "Invalid action."
      );

  }

}


// ========================================
// MAIN API ENDPOINT
// ========================================

export async function onRequest({
  request,
  env
}) {

  try {

    if (
      !["GET", "POST", "PATCH"]
        .includes(request.method)
    ) {

      return failure(
        "METHOD_NOT_ALLOWED",
        "Method not allowed.",
        405
      );

    }

    if (!env.DB) {

      return failure(
        "DATABASE_UNAVAILABLE",
        "Database unavailable.",
        503
      );

    }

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
        "Only the business owner can manage email approvals.",
        403
      );

    }

    if (request.method === "GET") {

      return await handleList(
        request,
        env,
        tenant
      );

    }

    return await handleAction(
      request,
      env,
      tenant
    );

  } catch (error) {

    console.error(
      "Email approval API failed:",
      error?.message || "Unknown error"
    );

    return failure(
      "EMAIL_APPROVAL_ERROR",
      "Unable to process the email approval request.",
      500
    );

  }

}
