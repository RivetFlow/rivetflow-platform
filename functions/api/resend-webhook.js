
function jsonResponse(data, status = 200) {
  return Response.json(data, {
    status,
    headers: {
      "Cache-Control": "no-store",
    },
  });
}

function base64ToBytes(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);

  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }

  return bytes;
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;

  let result = 0;

  for (let i = 0; i < a.length; i++) {
    result |= a[i] ^ b[i];
  }

  return result === 0;
}

async function verifyResendSignature(request, payload, secret) {
  const id = request.headers.get("svix-id");
  const timestamp = request.headers.get("svix-timestamp");
  const signature = request.headers.get("svix-signature");

  if (!id || !timestamp || !signature || !secret) {
    return false;
  }

  const timestampNumber = Number(timestamp);

  if (!Number.isFinite(timestampNumber)) {
    return false;
  }

  // Reject webhook requests older than five minutes.
  const currentTime = Math.floor(Date.now() / 1000);

  if (Math.abs(currentTime - timestampNumber) > 300) {
    return false;
  }

  if (!secret.startsWith("whsec_")) {
    return false;
  }

  let secretBytes;

  try {
    secretBytes = base64ToBytes(secret.slice(6));
  } catch {
    return false;
  }

  const signedContent = `${id}.${timestamp}.${payload}`;

  const key = await crypto.subtle.importKey(
    "raw",
    secretBytes,
    {
      name: "HMAC",
      hash: "SHA-256",
    },
    false,
    ["sign"]
  );

  const signatureBytes = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(signedContent)
  );

  const expectedSignature = btoa(
    String.fromCharCode(...new Uint8Array(signatureBytes))
  );

  const signatures = signature.split(" ");

  return signatures.some((item) => {
    const parts = item.split(",");

    if (parts.length !== 2 || parts[0] !== "v1") {
      return false;
    }

    const supplied = new TextEncoder().encode(parts[1]);
    const expected = new TextEncoder().encode(expectedSignature);

    return safeEqual(supplied, expected);
  });
}

function normalizeEmail(value) {
  if (typeof value !== "string") return "";

  const match = value.match(/<([^>]+)>/);
  const email = match ? match[1] : value;

  return email.trim().toLowerCase();
}

function getHeader(headers, name) {
  if (!headers) return null;

  const target = name.toLowerCase();

  if (Array.isArray(headers)) {
    const found = headers.find(
      (item) =>
        item &&
        typeof item.name === "string" &&
        item.name.toLowerCase() === target
    );

    return found?.value || null;
  }

  if (typeof headers === "object") {
    const key = Object.keys(headers).find(
      (item) => item.toLowerCase() === target
    );

    return key ? headers[key] : null;
  }

  return null;
}

function asArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === "string" && value) return [value];
  return [];
}

export async function onRequestPost({ request, env }) {
  try {
    if (!env.DB) {
      return jsonResponse(
        { error: "Database binding DB is missing." },
        500
      );
    }

    if (!env.RESEND_WEBHOOK_SECRET) {
      return jsonResponse(
        { error: "RESEND_WEBHOOK_SECRET is not configured." },
        500
      );
    }

    if (!env.RESEND_DOMAIN_API_KEY) {
      return jsonResponse(
        { error: "RESEND_DOMAIN_API_KEY is not configured." },
        500
      );
    }

    const payload = await request.text();

    const validSignature = await verifyResendSignature(
      request,
      payload,
      env.RESEND_WEBHOOK_SECRET
    );

    if (!validSignature) {
      return jsonResponse(
        { error: "Invalid webhook signature." },
        401
      );
    }

    let event;

    try {
      event = JSON.parse(payload);
    } catch {
      return jsonResponse(
        { error: "Invalid JSON payload." },
        400
      );
    }

    if (event.type !== "email.received") {
      return jsonResponse({
        received: true,
        ignored: true,
        reason: "Unsupported event type.",
      });
    }

    const eventData = event.data || {};
    const emailId = eventData.email_id;

    if (!emailId || typeof emailId !== "string") {
      return jsonResponse(
        { error: "Missing received email ID." },
        400
      );
    }

    const recipients = asArray(eventData.to)
      .map(normalizeEmail)
      .filter(Boolean);

    if (!recipients.length) {
      return jsonResponse({
        received: true,
        ignored: true,
        reason: "No recipient address was supplied.",
      });
    }

    // Route the message using the registered receiving address.
    const tenantMatches = new Set();

    for (const recipient of recipients) {
      const mapping = await env.DB.prepare(
        `SELECT tenant_id
         FROM tenant_inboxes
         WHERE lower(recipient_email) = ?
           AND is_active = 1
         LIMIT 1`
      )
        .bind(recipient)
        .first();

      if (mapping?.tenant_id) {
        tenantMatches.add(mapping.tenant_id);
      }
    }

    // Never guess which tenant owns a message.
    if (tenantMatches.size === 0) {
      console.warn("Received email has no registered tenant recipient.");

      return jsonResponse({
        received: true,
        ignored: true,
        reason: "Recipient is not registered.",
      });
    }

    if (tenantMatches.size > 1) {
      console.error("Incoming email matched multiple tenants.");

      return jsonResponse({
        received: true,
        ignored: true,
        reason: "Recipient routing is ambiguous.",
      });
    }

    const tenantId = [...tenantMatches][0];

    // Retrieve the full email because the webhook only contains metadata.
    const emailResponse = await fetch(
      `https://api.resend.com/emails/receiving/${encodeURIComponent(emailId)}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${env.RESEND_DOMAIN_API_KEY}`,
          Accept: "application/json",
        },
      }
    );

    if (!emailResponse.ok) {
      console.error(
        "Resend receiving API returned:",
        emailResponse.status
      );

      return jsonResponse(
        { error: "Could not retrieve the received email." },
        502
      );
    }

    const emailResult = await emailResponse.json();
    const email = emailResult.data || emailResult;

    const sender = email.from || eventData.from || "";
    const senderEmail = normalizeEmail(sender);

    const emailRecipients = asArray(email.to || eventData.to);
    const ccRecipients = asArray(email.cc || eventData.cc);

    const subject = email.subject || eventData.subject || "";
    const bodyText = email.text || null;
    const bodyHtml = email.html || null;

    const headers = email.headers || {};

    const inReplyTo = getHeader(headers, "in-reply-to");
    const references = getHeader(headers, "references");

    const attachments = email.attachments || eventData.attachments || [];

    // Match only against leads belonging to this tenant.
    let leadId = null;

    if (senderEmail) {
      const lead = await env.DB.prepare(
        `SELECT id
         FROM leads
         WHERE tenant_id = ?
           AND lower(email) = ?
         LIMIT 1`
      )
        .bind(tenantId, senderEmail)
        .first();

      if (lead) {
        leadId = lead.id;
      }
    }

    const receivedAt =
      email.created_at ||
      eventData.created_at ||
      event.created_at ||
      new Date().toISOString();

    // INSERT OR IGNORE makes webhook retries safe.
    await env.DB.prepare(
      `INSERT OR IGNORE INTO inbox_messages (
        id,
        tenant_id,
        lead_id,
        provider,
        provider_message_id,
        from_email,
        to_email,
        cc,
        subject,
        body_text,
        body_html,
        attachments_json,
        in_reply_to,
        references_header,
        status,
        received_at,
        created_at,
        updated_at
      )
      VALUES (
        ?, ?, ?, 'resend', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        'unread', ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      )`
    )
      .bind(
        crypto.randomUUID(),
        tenantId,
        leadId,
        emailId,
        senderEmail || sender,
        JSON.stringify(emailRecipients),
        JSON.stringify(ccRecipients),
        subject,
        bodyText,
        bodyHtml,
        JSON.stringify(attachments),
        inReplyTo,
        references,
        receivedAt
      )
      .run();

    return jsonResponse({
      received: true,
      saved: true,
      matchedLead: Boolean(leadId),
    });
  } catch (error) {
    console.error("Resend webhook processing failed:", error);

    return jsonResponse(
      { error: "Webhook processing failed." },
      500
    );
  }
}
