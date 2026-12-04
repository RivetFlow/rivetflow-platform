
const RESEND_ENDPOINT =
  "https://api.resend.com/emails";

const REQUEST_TIMEOUT_MS = 20000;


// ========================================
// RESPONSE HELPERS
// ========================================

function rejected(code, reason) {

  return {

    success: false,

    status: "rejected",

    code,

    reason,

    provider: "resend",

    providerMessageId: null

  };

}

function uncertain(code, reason) {

  return {

    success: false,

    status: "delivery_unknown",

    code,

    reason,

    provider: "resend",

    providerMessageId: null

  };

}


// ========================================
// INPUT VALIDATION
// ========================================

function validEmail(value) {

  return (

    typeof value === "string" &&

    value.length <= 254 &&

    /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(
      value
    )

  );

}

function cleanText(value, maxLength = 200) {

  return typeof value === "string"

    ? value.trim().slice(0, maxLength)

    : "";

}

function validIdempotencyKey(value) {

  return (

    typeof value === "string" &&

    value.length >= 1 &&

    value.length <= 256 &&

    /^[a-zA-Z0-9._/-]+$/.test(value)

  );

}


// ========================================
// VERIFIED BUSINESS SENDER
// ========================================

export async function getVerifiedSender(
  db,
  tenantId
) {

  if (!db || !tenantId) {

    return {

      ok: false,

      error: "Database and workspace are required."

    };

  }

  const settings = await db.prepare(`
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

  if (!settings) {

    return {

      ok: false,

      error:
        "Set up your business sending email first."

    };

  }

  if (
    settings.verification_status !== "verified" ||
    !settings.resend_domain_id
  ) {

    return {

      ok: false,

      error:
        "Your business sending domain must be verified."

    };

  }

  const senderEmail = cleanText(
    settings.sender_email,
    254
  ).toLowerCase();

  const senderName = cleanText(
    settings.sender_name,
    120
  );

  const domain = cleanText(
    settings.domain,
    253
  ).toLowerCase();

  if (

    !validEmail(senderEmail) ||

    !senderName ||

    !domain ||

    /[\r\n<>]/.test(senderName)

  ) {

    return {

      ok: false,

      error:
        "Business sending settings are incomplete or invalid."

    };

  }

  if (
    senderEmail.split("@")[1] !== domain
  ) {

    return {

      ok: false,

      error:
        "Sender email does not match the verified domain."

    };

  }

  return {

    ok: true,

    senderEmail,

    senderName,

    domain

  };

}


// ========================================
// BUSINESS INBOX REPLY ROUTING
// ========================================

export async function getBusinessReplyAddress(
  db,
  tenantId
) {

  const inboxes = await db.prepare(`
    SELECT recipient_email
    FROM tenant_inboxes
    WHERE tenant_id = ?
      AND is_active = 1
    ORDER BY created_at ASC
    LIMIT 2
  `).bind(tenantId).all();

  const rows = inboxes.results || [];

  if (rows.length !== 1) {

    return {

      ok: false,

      error:
        "A single active business inbox must be configured."

    };

  }

  const replyTo = cleanText(
    rows[0].recipient_email,
    254
  ).toLowerCase();

  if (!validEmail(replyTo)) {

    return {

      ok: false,

      error:
        "The business reply address is invalid."

    };

  }

  return {

    ok: true,

    replyTo

  };

}


// ========================================
// SHARED RESEND DELIVERY
// ========================================

export async function sendEmailWithResend(
  env,
  message
) {

  if (

    typeof env?.RESEND_API_KEY !== "string" ||

    !env.RESEND_API_KEY.trim()

  ) {

    return rejected(

      "PROVIDER_NOT_CONFIGURED",

      "Email sending is not configured."

    );

  }

  if (!message || typeof message !== "object") {

    return rejected(

      "INVALID_MESSAGE",

      "Email message information is required."

    );

  }

  const senderEmail =
    message.senderEmail;

  const senderName =
    message.senderName;

  const recipientEmail =
    message.recipientEmail;

  const subject =
    message.subject;

  const body =
    message.body;

  const idempotencyKey =
    message.idempotencyKey;

  const replyTo =
    message.replyTo || null;


  // Validate the exact delivery payload.

  if (

    !validEmail(senderEmail) ||

    typeof senderName !== "string" ||

    !senderName.trim() ||

    senderName.length > 120 ||

    /[\r\n<>]/.test(senderName)

  ) {

    return rejected(

      "INVALID_SENDER",

      "The business sending address is invalid."

    );

  }

  if (!validEmail(recipientEmail)) {

    return rejected(

      "INVALID_RECIPIENT",

      "The recipient email address is invalid."

    );

  }


  // Prevent synthetic test emails from
  // reaching the delivery provider.

  const recipientDomain =
    recipientEmail.split("@")[1].toLowerCase();

  if (

    recipientDomain === "invalid" ||

    recipientDomain.endsWith(".invalid") ||

    recipientDomain === "example.com" ||

    recipientDomain === "example.org" ||

    recipientDomain === "example.net"

  ) {

    return rejected(

      "TEST_RECIPIENT_BLOCKED",

      "Reserved test email addresses cannot receive emails."

    );

  }

  if (

    typeof subject !== "string" ||

    !subject.trim() ||

    subject.length > 250 ||

    /[\r\n]/.test(subject)

  ) {

    return rejected(

      "INVALID_SUBJECT",

      "A valid email subject is required."

    );

  }

  if (

    typeof body !== "string" ||

    !body.trim() ||

    body.length > 20000

  ) {

    return rejected(

      "INVALID_BODY",

      "A valid email body is required."

    );

  }

  if (!validIdempotencyKey(idempotencyKey)) {

    return rejected(

      "INVALID_IDEMPOTENCY_KEY",

      "A valid delivery protection key is required."

    );

  }

  if (replyTo && !validEmail(replyTo)) {

    return rejected(

      "INVALID_REPLY_ADDRESS",

      "The reply address is invalid."

    );

  }


  // ======================================
  // BUILD PROVIDER PAYLOAD
  // ======================================

  const payload = {

    from: `${senderName} <${senderEmail}>`,

    to: [recipientEmail],

    subject,

    text: body

  };

  if (replyTo) {

    payload.reply_to = replyTo;

  }


  // ======================================
  // SEND REQUEST WITH TIMEOUT PROTECTION
  // ======================================

  const controller = new AbortController();

  const timeout = setTimeout(

    () => controller.abort(),

    REQUEST_TIMEOUT_MS

  );

  let response;

  let data;

  try {

    response = await fetch(
      RESEND_ENDPOINT,
      {

        method: "POST",

        headers: {

          Authorization:
            `Bearer ${env.RESEND_API_KEY.trim()}`,

          "Content-Type":
            "application/json",

          "Idempotency-Key":
            idempotencyKey

        },

        body: JSON.stringify(payload),

        signal: controller.signal

      }
    );

    try {

      data = await response.json();

    } catch {

      data = null;

    }

  } catch {

    return uncertain(

      "PROVIDER_CONNECTION_UNKNOWN",

      "The provider did not confirm whether the email was accepted."

    );

  } finally {

    clearTimeout(timeout);

  }


  // ======================================
  // CONFIRMED PROVIDER ACCEPTANCE
  // ======================================

  if (

    response.ok &&

    typeof data?.id === "string" &&

    data.id.trim()

  ) {

    return {

      success: true,

      status: "accepted",

      code: "PROVIDER_ACCEPTED",

      provider: "resend",

      providerMessageId: data.id

    };

  }


  // ======================================
  // UNCERTAIN DELIVERY OUTCOMES
  // ======================================

  if (

    response.ok ||

    response.status >= 500 ||

    response.status === 408 ||

    response.status === 409 ||

    response.status === 429

  ) {

    return {

      ...uncertain(

        "PROVIDER_DELIVERY_UNKNOWN",

        "Email acceptance could not be safely confirmed."

      ),

      httpStatus: response.status

    };

  }


  // ======================================
  // CONFIRMED PROVIDER REJECTION
  // ======================================

  if (

    [400, 401, 403, 404, 413, 415, 422]
      .includes(response.status)

  ) {

    return {

      ...rejected(

        "PROVIDER_REJECTED",

        "The email provider rejected the request."

      ),

      httpStatus: response.status

    };

  }


  // Unexpected provider responses are
  // treated conservatively.

  return {

    ...uncertain(

      "UNEXPECTED_PROVIDER_RESPONSE",

      "The email provider returned an unexpected response."

    ),

    httpStatus: response.status

  };

}
