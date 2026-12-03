import {
  getBookingSettings,
  hasBookingSubscription,
  getAvailableBookingSlots,
  createConfirmedBooking,
  hasExplicitBookingConsent,
  formatBookingTime
} from "./booking.js";

const PROPOSAL_EXPIRY_MINUTES = 15;
const MINUTE = 60000;

function cleanText(value, maxLength = 200) {
  return typeof value === "string"
    ? value.trim().slice(0, maxLength)
    : "";
}

function fail(code, error) {
  return {
    success: false,
    code,
    error
  };
}

function validEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function validPhone(value) {
  return (
    /^[+\d\s().-]+$/.test(value) &&
    value.replace(/\D/g, "").length >= 7 &&
    value.replace(/\D/g, "").length <= 15
  );
}

function validConversationId(value) {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
  );
}

export async function expireBookingProposals(
  db,
  tenantId,
  conversationId
) {
  await db.prepare(`
    UPDATE booking_proposals
    SET
      status = 'expired',
      updated_at = CURRENT_TIMESTAMP
    WHERE tenant_id = ?
      AND conversation_id = ?
      AND status = 'pending'
      AND julianday(expires_at) <= julianday('now')
  `).bind(
    tenantId,
    conversationId
  ).run();
}

export async function getPendingBookingProposal(
  db,
  tenantId,
  conversationId
) {
  if (!validConversationId(conversationId)) {
    return null;
  }

  await expireBookingProposals(
    db,
    tenantId,
    conversationId
  );

  return await db.prepare(`
    SELECT *
    FROM booking_proposals
    WHERE tenant_id = ?
      AND conversation_id = ?
      AND status = 'pending'
      AND julianday(expires_at) > julianday('now')
    LIMIT 1
  `).bind(
    tenantId,
    conversationId
  ).first();
}

export async function cancelBookingProposal(
  db,
  tenantId,
  conversationId
) {
  if (!validConversationId(conversationId)) {
    return fail(
      "INVALID_CONVERSATION",
      "Invalid booking conversation."
    );
  }

  const result = await db.prepare(`
    UPDATE booking_proposals
    SET
      status = 'cancelled',
      updated_at = CURRENT_TIMESTAMP
    WHERE tenant_id = ?
      AND conversation_id = ?
      AND status = 'pending'
  `).bind(
    tenantId,
    conversationId
  ).run();

  return {
    success: true,
    cancelled: Number(result.meta?.changes || 0) > 0
  };
}

export async function getConversationBookingSlots(
  db,
  tenantId,
  options = {}
) {
  return await getAvailableBookingSlots(
    db,
    tenantId,
    {
      start: options.start,
      end: options.end,
      limit: options.limit || 8
    }
  );
}

export async function createBookingProposal(
  db,
  tenantId,
  conversationId,
  input
) {
  if (!validConversationId(conversationId)) {
    return fail(
      "INVALID_CONVERSATION",
      "Invalid booking conversation."
    );
  }

  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input)
  ) {
    return fail(
      "INVALID_DETAILS",
      "Appointment details are required."
    );
  }

  const hasAccess = await hasBookingSubscription(
    db,
    tenantId
  );

  if (!hasAccess) {
    return fail(
      "SUBSCRIPTION_REQUIRED",
      "Online booking is currently unavailable."
    );
  }

  const settings = await getBookingSettings(
    db,
    tenantId
  );

  if (!settings.booking_enabled) {
    return fail(
      "BOOKING_DISABLED",
      "Online booking is currently disabled."
    );
  }

  const customerName = cleanText(
    input.customerName,
    120
  );

  const customerEmail = cleanText(
    input.customerEmail,
    254
  );

  const customerPhone = cleanText(
    input.customerPhone,
    60
  );

  const service = cleanText(
    input.service,
    200
  );

  const notes = cleanText(
    input.notes,
    1000
  );

  if (!customerName || !service) {
    return fail(
      "MISSING_DETAILS",
      "Customer name and requested service are required."
    );
  }

  if (!customerEmail && !customerPhone) {
    return fail(
      "MISSING_CONTACT",
      "An email address or phone number is required."
    );
  }

  if (
    customerEmail &&
    !validEmail(customerEmail)
  ) {
    return fail(
      "INVALID_EMAIL",
      "Please provide a valid email address."
    );
  }

  if (
    customerPhone &&
    !validPhone(customerPhone)
  ) {
    return fail(
      "INVALID_PHONE",
      "Please provide a valid phone number."
    );
  }

  if (
    typeof input.start_at !== "string" ||
    !/(Z|[+-]\d{2}:\d{2})$/i.test(input.start_at)
  ) {
    return fail(
      "INVALID_TIME",
      "A valid appointment time is required."
    );
  }

  const start = Date.parse(input.start_at);

  if (
    !Number.isFinite(start) ||
    start <= Date.now() ||
    start % MINUTE !== 0
  ) {
    return fail(
      "INVALID_TIME",
      "Please choose a valid future appointment."
    );
  }

  const duration =
    settings.appointment_duration_minutes *
    MINUTE;

  if (
    !Number.isFinite(duration) ||
    duration <= 0 ||
    duration > 1440 * MINUTE
  ) {
    return fail(
      "INVALID_SETTINGS",
      "Online booking is currently unavailable."
    );
  }

  const startAt =
    new Date(start).toISOString();

  const endAt =
    new Date(start + duration).toISOString();

  const availability =
    await getAvailableBookingSlots(
      db,
      tenantId,
      {
        start: startAt,
        end: endAt,
        limit: 1
      }
    );

  if (!availability.success) {
    return availability;
  }

  const selectedSlot =
    (availability.slots || []).find(
      slot =>
        slot.start_at === startAt &&
        slot.end_at === endAt &&
        slot.timezone === settings.timezone
    );

  if (!selectedSlot) {
    return fail(
      "SLOT_UNAVAILABLE",
      "That appointment time is no longer available."
    );
  }

  const proposalId = crypto.randomUUID();

  const expiresAt = new Date(
    Date.now() +
    PROPOSAL_EXPIRY_MINUTES * MINUTE
  ).toISOString();

  await db.batch([
    db.prepare(`
      UPDATE booking_proposals
      SET
        status = CASE
          WHEN julianday(expires_at) <= julianday('now')
          THEN 'expired'
          ELSE 'cancelled'
        END,
        updated_at = CURRENT_TIMESTAMP
      WHERE tenant_id = ?
        AND conversation_id = ?
        AND status = 'pending'
    `).bind(
      tenantId,
      conversationId
    ),

    db.prepare(`
      INSERT INTO booking_proposals (
        id,
        tenant_id,
        conversation_id,
        customer_name,
        customer_email,
        customer_phone,
        service,
        start_at,
        end_at,
        timezone,
        notes,
        status,
        expires_at
      )
      VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        'pending',
        ?
      )
    `).bind(
      proposalId,
      tenantId,
      conversationId,
      customerName,
      customerEmail || null,
      customerPhone || null,
      service,
      startAt,
      endAt,
      settings.timezone,
      notes || null,
      expiresAt
    )
  ]);

  return {
    success: true,
    proposal: {
      id: proposalId,
      customerName,
      customerEmail,
      customerPhone,
      service,
      start_at: startAt,
      end_at: endAt,
      timezone: settings.timezone,
      display: formatBookingTime(
        start,
        settings.timezone
      ),
      expires_at: expiresAt
    }
  };
}

export function buildBookingConfirmationReply(
  proposal
) {
  const contact = [
    proposal.customerEmail,
    proposal.customerPhone
  ].filter(Boolean).join(" / ");

  return [
    "Please review your appointment details:",
    "",
    "Name: " + proposal.customerName,
    "Service: " + proposal.service,
    "Appointment: " + proposal.display,
    "Contact: " + contact,
    "",
    "This appointment is not booked yet.",
    "",
    "To confirm, please reply exactly:",
    "Yes, confirm my appointment",
    "",
    "This proposal expires in 15 minutes and remains subject to availability."
  ].join("\n");
}

export async function confirmBookingProposal(
  db,
  tenantId,
  conversationId,
  latestMessage
) {
  if (!validConversationId(conversationId)) {
    return fail(
      "INVALID_CONVERSATION",
      "Invalid booking conversation."
    );
  }

  if (!hasExplicitBookingConsent(latestMessage)) {
    return fail(
      "CONFIRMATION_REQUIRED",
      "Explicit appointment confirmation is required."
    );
  }

  const hasAccess = await hasBookingSubscription(
    db,
    tenantId
  );

  if (!hasAccess) {
    return fail(
      "SUBSCRIPTION_REQUIRED",
      "Online booking is currently unavailable."
    );
  }

  const proposal = await getPendingBookingProposal(
    db,
    tenantId,
    conversationId
  );

  if (!proposal) {
    return fail(
      "NO_PENDING_PROPOSAL",
      "There is no active appointment proposal to confirm. Please request a new appointment time."
    );
  }

  const settings = await getBookingSettings(
    db,
    tenantId
  );

  if (!settings.booking_enabled) {
    return fail(
      "BOOKING_DISABLED",
      "Online booking is currently disabled."
    );
  }

  const start = Date.parse(proposal.start_at);
  const end = Date.parse(proposal.end_at);

  if (
    proposal.timezone !== settings.timezone ||
    end - start !==
      settings.appointment_duration_minutes * MINUTE
  ) {
    await db.prepare(`
      UPDATE booking_proposals
      SET
        status = 'cancelled',
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
        AND tenant_id = ?
        AND conversation_id = ?
        AND status = 'pending'
    `).bind(
      proposal.id,
      tenantId,
      conversationId
    ).run();

    return fail(
      "SETTINGS_CHANGED",
      "Appointment settings have changed. Please choose a new appointment time."
    );
  }

  // Confirmation is deliberately disabled until
  // the atomic proposal-consumption mechanism
  // has been installed and tested.
  //
  // Do not call createConfirmedBooking here yet.
  // Appointment creation and proposal consumption
  // must be protected against concurrent requests.

  return fail(
    "CONFIRMATION_NOT_ENABLED",
    "Online appointment confirmation is not currently available."
  );
}

export function buildConfirmedBookingReply(
  appointment,
  businessName
) {
  if (
    !appointment ||
    appointment.status !== "confirmed" ||
    !appointment.id
  ) {
    return "Your appointment has not been confirmed.";
  }

  const display = formatBookingTime(
    Date.parse(appointment.start_at),
    appointment.timezone
  );

  return [
    "Your appointment with " + businessName +
      " has been confirmed!",
    "",
    "Name: " + appointment.customer_name,
    "Service: " + appointment.service,
    "Appointment: " + display,
    "",
    "Your booking has been successfully recorded."
  ].join("\n");
}
