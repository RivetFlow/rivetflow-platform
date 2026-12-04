
import {
  hasPaidSubscriptionAccess,
  loadEmailLead
} from "./email-ai.js";

const ELIGIBLE_STATUSES = new Set([
  "new",
  "contacted"
]);

const ACTIVE_SEQUENCE_STATUSES = new Set([
  "pending",
  "active",
  "paused"
]);

function normalizeEmail(value) {

  return typeof value === "string"
    ? value.trim().toLowerCase()
    : "";

}

function validEmail(value) {

  return (
    typeof value === "string" &&
    value.length <= 254 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
  );

}

function blocked(code, reason) {

  return {
    eligible: false,
    code,
    reason
  };

}


// ========================================
// BUSINESS AUTOMATION SETTINGS
// ========================================

export async function getAutomationSettings(
  db,
  tenantId
) {

  return db.prepare(`
    SELECT *
    FROM tenant_email_automation_settings
    WHERE tenant_id = ?
    LIMIT 1
  `).bind(tenantId).first();

}


// ========================================
// CUSTOMER EMAIL PERMISSIONS
// ========================================

export async function checkEmailPermission(
  db,
  tenantId,
  email
) {

  const recipient = normalizeEmail(email);

  if (!validEmail(recipient)) {

    return blocked(
      "INVALID_EMAIL",
      "The customer email address is invalid."
    );

  }

  const permission = await db.prepare(`
    SELECT
      consent_status,
      consent_source,
      consent_evidence,
      consent_granted_at,
      consent_expires_at,
      opted_out_at
    FROM customer_email_permissions
    WHERE tenant_id = ?
      AND email = ? COLLATE NOCASE
    LIMIT 1
  `).bind(
    tenantId,
    recipient
  ).first();

  if (!permission) {

    return blocked(
      "CONSENT_REQUIRED",
      "Customer email permission is not recorded."
    );

  }

  if (
    permission.opted_out_at ||
    permission.consent_status === "withdrawn"
  ) {

    return blocked(
      "CUSTOMER_OPTED_OUT",
      "The customer has opted out of emails."
    );

  }

  if (permission.consent_status !== "granted") {

    return blocked(
      "CONSENT_REQUIRED",
      "Customer email consent has not been granted."
    );

  }

  if (
    !permission.consent_source?.trim() ||
    !permission.consent_evidence?.trim()
  ) {

    return blocked(
      "CONSENT_EVIDENCE_REQUIRED",
      "Customer consent evidence is missing."
    );

  }

  const grantedAt = Date.parse(
    permission.consent_granted_at || ""
  );

  if (
    !Number.isFinite(grantedAt) ||
    grantedAt > Date.now()
  ) {

    return blocked(
      "INVALID_CONSENT_DATE",
      "Customer consent date is invalid."
    );

  }

  if (permission.consent_expires_at) {

    const expiresAt = Date.parse(
      permission.consent_expires_at
    );

    if (
      !Number.isFinite(expiresAt) ||
      expiresAt <= Date.now()
    ) {

      return blocked(
        "CONSENT_EXPIRED",
        "Customer email consent has expired."
      );

    }

  }

  return {
    eligible: true,
    code: "CONSENT_VERIFIED"
  };

}


// ========================================
// VERIFIED BUSINESS SENDING ADDRESS
// ========================================

export async function checkBusinessSender(
  db,
  tenantId
) {

  const sender = await db.prepare(`
    SELECT
      sender_email,
      sender_name,
      domain,
      resend_domain_id,
      verification_status
    FROM tenant_email_settings
    WHERE tenant_id = ?
    LIMIT 1
  `).bind(tenantId).first();

  if (
    !sender ||
    sender.verification_status !== "verified" ||
    !sender.resend_domain_id
  ) {

    return blocked(
      "SENDER_NOT_VERIFIED",
      "The business email domain is not verified."
    );

  }

  const senderEmail = normalizeEmail(
    sender.sender_email
  );

  const domain = String(
    sender.domain || ""
  ).trim().toLowerCase();

  if (
    !validEmail(senderEmail) ||
    !domain ||
    senderEmail.split("@")[1] !== domain
  ) {

    return blocked(
      "INVALID_SENDER",
      "The sending address does not match the verified domain."
    );

  }

  return {

    eligible: true,

    senderEmail,

    senderName:
      sender.sender_name || "",

    domain

  };

}


// ========================================
// CUSTOMER REPLY DETECTION
// ========================================

export async function hasCustomerReplied(
  db,
  tenantId,
  leadId,
  recipientEmail,
  since
) {

  const recipient = normalizeEmail(
    recipientEmail
  );

  if (
    !Number.isFinite(Date.parse(since || ""))
  ) {

    throw new Error(
      "A valid reply detection start date is required."
    );

  }

  const reply = await db.prepare(`
    SELECT id
    FROM inbox_messages
    WHERE tenant_id = ?
      AND (
        lead_id = ?
        OR LOWER(TRIM(from_email)) = ?
      )
      AND (
        julianday(
          COALESCE(received_at, created_at)
        ) >= julianday(?)
        OR julianday(
          COALESCE(received_at, created_at)
        ) IS NULL
      )
    LIMIT 1
  `).bind(

    tenantId,

    leadId,

    recipient,

    since

  ).first();

  return Boolean(reply);

}


// ========================================
// DUPLICATE CUSTOMER SEQUENCE PROTECTION
// ========================================

async function findExistingSequence(
  db,
  tenantId,
  leadId,
  email,
  excludeSequenceId = null
) {

  const sameLead = await db.prepare(`
    SELECT id, status
    FROM email_follow_up_sequences
    WHERE tenant_id = ?
      AND lead_id = ?
    LIMIT 1
  `).bind(
    tenantId,
    leadId
  ).first();

  if (
    sameLead &&
    sameLead.id !== excludeSequenceId
  ) {

    return sameLead;

  }

  const sameEmail = await db.prepare(`
    SELECT id, status
    FROM email_follow_up_sequences
    WHERE tenant_id = ?
      AND recipient_email = ? COLLATE NOCASE
      AND status IN (
        'pending',
        'active',
        'paused'
      )
      AND (
        ? IS NULL
        OR id <> ?
      )
    LIMIT 1
  `).bind(

    tenantId,

    email,

    excludeSequenceId,

    excludeSequenceId

  ).first();

  return sameEmail || null;

}


// ========================================
// DAILY AUTOMATED EMAIL LIMIT
// ========================================

export async function checkDailyEmailLimit(
  db,
  tenantId,
  limit
) {

  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 1000
  ) {

    return blocked(
      "INVALID_DAILY_LIMIT",
      "The daily automated email limit is invalid."
    );

  }

  const result = await db.prepare(`
    SELECT COUNT(*) AS total
    FROM email_delivery_queue
    WHERE tenant_id = ?
      AND (
        (
          status = 'sent'
          AND date(sent_at) = date('now')
        )
        OR status = 'processing'
        OR status = 'delivery_unknown'
      )
  `).bind(tenantId).first();

  const used = Number(result?.total || 0);

  if (used >= limit) {

    return {

      ...blocked(
        "DAILY_LIMIT_REACHED",
        "The automated email limit has been reached."
      ),

      used,

      limit

    };

  }

  return {

    eligible: true,

    used,

    limit,

    remaining: limit - used

  };

}


// ========================================
// COMPLETE AUTOMATION ELIGIBILITY CHECK
// ========================================

export async function checkAutomationEligibility(
  env,
  tenantId,
  leadId,
  options = {}
) {

  if (!env?.DB || !tenantId || !leadId) {

    return blocked(
      "INVALID_REQUEST",
      "Database, workspace and lead are required."
    );

  }

  const db = env.DB;


  // 1. Business automation must be enabled.

  const settings = await getAutomationSettings(
    db,
    tenantId
  );

  if (
    !settings ||
    Number(settings.enabled) !== 1
  ) {

    return blocked(
      "AUTOMATION_DISABLED",
      "Automated email follow-ups are disabled."
    );

  }

  if (
    !["approval", "automatic"].includes(
      settings.sending_mode
    ) ||
    Number(settings.stop_on_reply) !== 1
  ) {

    return blocked(
      "INVALID_AUTOMATION_SETTINGS",
      "Automation settings are invalid."
    );

  }


  // 2. Verify paid subscription access.

  const subscriptionActive =
    await hasPaidSubscriptionAccess(
      db,
      tenantId
    );

  if (!subscriptionActive) {

    return blocked(
      "SUBSCRIPTION_REQUIRED",
      "An active subscription is required."
    );

  }


  // 3. Verify the business sending address.

  const sender = await checkBusinessSender(
    db,
    tenantId
  );

  if (!sender.eligible) {

    return sender;

  }


  // 4. Retrieve the lead within its workspace.

  const lead = await loadEmailLead(
    db,
    tenantId,
    leadId
  );

  if (!lead) {

    return blocked(
      "LEAD_NOT_FOUND",
      "The customer record was not found."
    );

  }


  // 5. Only allow recognized open lead statuses.

  const leadStatus = String(
    lead.status || ""
  ).trim().toLowerCase();

  if (!ELIGIBLE_STATUSES.has(leadStatus)) {

    return blocked(
      "LEAD_STATUS_INELIGIBLE",
      "This lead is not eligible for follow-ups."
    );

  }


  // 6. Respect completed follow-ups.

  if (
    Number(lead.follow_up_completed) !== 0
  ) {

    return blocked(
      "FOLLOW_UP_COMPLETED",
      "The customer follow-up is already completed."
    );

  }


  // 7. Validate the recipient.

  const recipientEmail = normalizeEmail(
    lead.email
  );

  if (!validEmail(recipientEmail)) {

    return blocked(
      "INVALID_EMAIL",
      "The lead has no valid email address."
    );

  }


  // 8. Check consent and opt-out status.

  const permission = await checkEmailPermission(
    db,
    tenantId,
    recipientEmail
  );

  if (!permission.eligible) {

    return permission;

  }


  // 9. Validate an existing sequence, if supplied.

  const sequenceId =
    options.sequenceId || null;

  let sequence = null;

  if (sequenceId) {

    sequence = await db.prepare(`
      SELECT *
      FROM email_follow_up_sequences
      WHERE id = ?
        AND tenant_id = ?
        AND lead_id = ?
      LIMIT 1
    `).bind(

      sequenceId,

      tenantId,

      leadId

    ).first();

    if (!sequence) {

      return blocked(
        "SEQUENCE_NOT_FOUND",
        "The follow-up sequence was not found."
      );

    }

    if (
      normalizeEmail(sequence.recipient_email)
        !== recipientEmail
    ) {

      return blocked(
        "RECIPIENT_CHANGED",
        "The customer email address has changed."
      );

    }

    if (
      !ACTIVE_SEQUENCE_STATUSES.has(
        sequence.status
      ) ||
      sequence.status === "paused"
    ) {

      return blocked(
        "SEQUENCE_NOT_ACTIVE",
        "The follow-up sequence is not active."
      );

    }

    if (
      Number(sequence.current_step) >= 3
    ) {

      return blocked(
        "SEQUENCE_COMPLETED",
        "All follow-up steps have been completed."
      );

    }

  }


  // 10. Prevent duplicate follow-up sequences.

  const duplicate = await findExistingSequence(

    db,

    tenantId,

    leadId,

    recipientEmail,

    sequenceId

  );

  if (duplicate) {

    return blocked(
      "DUPLICATE_SEQUENCE",
      "A follow-up sequence already exists."
    );

  }


  // 11. Stop when the customer has replied.

  const replied = await hasCustomerReplied(

    db,

    tenantId,

    leadId,

    recipientEmail,

    lead.created_at

  );

  if (replied) {

    return blocked(
      "CUSTOMER_REPLIED",
      "The customer has already replied."
    );

  }


  // 12. Enforce the business email limit.

  const dailyLimit = await checkDailyEmailLimit(

    db,

    tenantId,

    Number(settings.daily_email_limit)

  );

  if (!dailyLimit.eligible) {

    return dailyLimit;

  }


  // All preliminary eligibility checks passed.

  return {

    eligible: true,

    code: "ELIGIBLE",

    tenantId,

    leadId,

    recipientEmail,

    senderEmail: sender.senderEmail,

    senderName: sender.senderName,

    sendingMode: settings.sending_mode,

    requiresApproval:
      settings.sending_mode === "approval",

    schedule: {

      first:
        settings.first_follow_up_days,

      second:
        settings.second_follow_up_days,

      final:
        settings.final_follow_up_days

    },

    dailyLimit,

    sequenceId

  };

}
