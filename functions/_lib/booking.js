const MINUTE = 60000;
const DAY = 86400000;
const SLOT_INTERVAL = 15;
const MAX_SLOTS = 100;

function parseDate(value) {
  if (
    typeof value !== "string" ||
    !/(Z|[+-]\d{2}:\d{2})$/i.test(value)
  ) {
    return null;
  }

  const time = Date.parse(value);

  return Number.isFinite(time)
    ? time
    : null;
}

function validId(value) {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
  );
}

function failure(code, error) {
  return {
    success: false,
    code,
    error
  };
}

function createFormatter(timezone) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    weekday: "long",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  });
}

function localParts(timestamp, formatter) {
  const parts = {};

  for (
    const part of formatter.formatToParts(
      new Date(timestamp)
    )
  ) {
    if (part.type !== "literal") {
      parts[part.type] = part.value;
    }
  }

  return {
    weekday: parts.weekday.toLowerCase(),
    date: `${parts.year}-${parts.month}-${parts.day}`,
    minutes:
      Number(parts.hour) * 60 +
      Number(parts.minute)
  };
}

function timeToMinutes(value) {
  if (
    typeof value !== "string" ||
    !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)
  ) {
    return null;
  }

  const [hours, minutes] =
    value.split(":").map(Number);

  return hours * 60 + minutes;
}

function withinWorkingHours(
  start,
  end,
  workingHours,
  formatter
) {
  const first = localParts(start, formatter);

  const periods = workingHours[first.weekday];

  if (!Array.isArray(periods)) {
    return false;
  }

  return periods.some(period => {
    if (!period || typeof period !== "object") {
      return false;
    }

    const open = timeToMinutes(period.start);
    const close = timeToMinutes(period.end);

    if (
      open === null ||
      close === null ||
      close <= open
    ) {
      return false;
    }

    if (
      first.minutes < open ||
      first.minutes >= close
    ) {
      return false;
    }

    for (
      let time = start;
      time < end;
      time += MINUTE
    ) {
      const local = localParts(
        time,
        formatter
      );

      if (
        local.date !== first.date ||
        local.minutes < open ||
        local.minutes >= close
      ) {
        return false;
      }
    }

    return true;
  });
}

function overlaps(start, end, busyPeriods) {
  return busyPeriods.some(period =>
    start < period.end &&
    end > period.start
  );
}

export async function hasBookingSubscription(
  db,
  tenantId
) {
  const subscription = await db.prepare(`
    SELECT
      status,
      current_period_end,
      grace_period_ends_at
    FROM tenant_subscriptions
    WHERE tenant_id = ?
    LIMIT 1
  `).bind(tenantId).first();

  if (!subscription) {
    return false;
  }

  const now = Date.now();

  if (subscription.status === "active") {
    const end = Date.parse(
      subscription.current_period_end || ""
    );

    return Number.isFinite(end) && end > now;
  }

  if (subscription.status === "past_due") {
    const end = Date.parse(
      subscription.grace_period_ends_at || ""
    );

    return Number.isFinite(end) && end > now;
  }

  return false;
}

export async function getBookingSettings(
  db,
  tenantId
) {
  const settings = await db.prepare(`
    SELECT *
    FROM calendar_settings
    WHERE tenant_id = ?
  `).bind(tenantId).first();

  if (!settings) {
    return {
      timezone: "America/Toronto",
      booking_enabled: 0,
      appointment_duration_minutes: 60,
      buffer_minutes: 15,
      minimum_notice_minutes: 120,
      maximum_booking_days: 30,
      working_hours_json: "{}",
      working_hours: {}
    };
  }

  let workingHours = {};

  try {
    const parsed = JSON.parse(
      settings.working_hours_json || "{}"
    );

    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed)
    ) {
      workingHours = parsed;
    }
  } catch {
    workingHours = {};
  }

  return {
    ...settings,
    working_hours: workingHours
  };
}

function validSettings(settings) {
  return (
    Number.isInteger(
      settings.appointment_duration_minutes
    ) &&
    settings.appointment_duration_minutes > 0 &&
    settings.appointment_duration_minutes <= 1440 &&

    Number.isInteger(settings.buffer_minutes) &&
    settings.buffer_minutes >= 0 &&

    Number.isInteger(
      settings.minimum_notice_minutes
    ) &&
    settings.minimum_notice_minutes >= 0 &&

    Number.isInteger(
      settings.maximum_booking_days
    ) &&
    settings.maximum_booking_days > 0
  );
}

async function getBusyPeriods(
  db,
  tenantId,
  start,
  end,
  bufferMinutes
) {
  const buffer = bufferMinutes * MINUTE;

  const queryStart =
    new Date(start - buffer).toISOString();

  const queryEnd =
    new Date(end + buffer).toISOString();

  const appointments = await db.prepare(`
    SELECT start_at, end_at
    FROM appointments
    WHERE tenant_id = ?
      AND status IN ('pending', 'confirmed')
      AND julianday(start_at) < julianday(?)
      AND julianday(end_at) > julianday(?)
  `).bind(
    tenantId,
    queryEnd,
    queryStart
  ).all();

  const blocks = await db.prepare(`
    SELECT start_at, end_at
    FROM calendar_blocks
    WHERE tenant_id = ?
      AND julianday(start_at) < julianday(?)
      AND julianday(end_at) > julianday(?)
  `).bind(
    tenantId,
    queryEnd,
    queryStart
  ).all();

  const busyPeriods = [];

  for (const row of appointments.results || []) {
    const startTime = Date.parse(row.start_at);
    const endTime = Date.parse(row.end_at);

    if (
      Number.isFinite(startTime) &&
      Number.isFinite(endTime)
    ) {
      busyPeriods.push({
        start: startTime - buffer,
        end: endTime + buffer
      });
    }
  }

  for (const row of blocks.results || []) {
    const startTime = Date.parse(row.start_at);
    const endTime = Date.parse(row.end_at);

    if (
      Number.isFinite(startTime) &&
      Number.isFinite(endTime)
    ) {
      busyPeriods.push({
        start: startTime,
        end: endTime
      });
    }
  }

  return busyPeriods;
}

export function formatBookingTime(
  timestamp,
  timezone
) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short"
  }).format(new Date(timestamp));
}

export async function getAvailableBookingSlots(
  db,
  tenantId,
  options = {}
) {
  const hasAccess =
    await hasBookingSubscription(db, tenantId);

  if (!hasAccess) {
    return failure(
      "SUBSCRIPTION_REQUIRED",
      "Online booking is currently unavailable."
    );
  }

  const settings = await getBookingSettings(
    db,
    tenantId
  );

  if (!settings.booking_enabled) {
    return {
      success: true,
      bookingEnabled: false,
      timezone: settings.timezone,
      slots: []
    };
  }

  if (!validSettings(settings)) {
    return failure(
      "INVALID_SETTINGS",
      "Online booking is currently unavailable."
    );
  }

  const now = Date.now();

  const requestedStart =
    options.start == null
      ? now
      : parseDate(options.start);

  const requestedEnd =
    options.end == null
      ? requestedStart === null
        ? null
        : requestedStart + 7 * DAY
      : parseDate(options.end);

  if (
    requestedStart === null ||
    requestedEnd === null ||
    requestedEnd <= requestedStart ||
    requestedEnd - requestedStart > 7 * DAY
  ) {
    return failure(
      "INVALID_DATE_RANGE",
      "Please choose a valid date range of seven days or less."
    );
  }

  const earliestBooking =
    now +
    settings.minimum_notice_minutes * MINUTE;

  const latestBooking =
    now +
    settings.maximum_booking_days * DAY;

  const searchStart = Math.max(
    requestedStart,
    earliestBooking
  );

  const searchEnd = Math.min(
    requestedEnd,
    latestBooking
  );

  const duration =
    settings.appointment_duration_minutes *
    MINUTE;

  const slots = [];

  if (searchEnd <= searchStart) {
    return {
      success: true,
      bookingEnabled: true,
      timezone: settings.timezone,
      slots
    };
  }

  const requestedLimit = Number(options.limit);

  const limit = Number.isFinite(requestedLimit)
    ? Math.max(
        1,
        Math.min(
          MAX_SLOTS,
          Math.floor(requestedLimit)
        )
      )
    : 12;

  const formatter = createFormatter(
    settings.timezone
  );

  const busyPeriods = await getBusyPeriods(
    db,
    tenantId,
    searchStart,
    searchEnd,
    settings.buffer_minutes
  );

  let candidate =
    Math.ceil(searchStart / MINUTE) * MINUTE;

  while (
    candidate + duration <= searchEnd &&
    slots.length < limit
  ) {
    const local = localParts(
      candidate,
      formatter
    );

    const remainder =
      local.minutes % SLOT_INTERVAL;

    if (remainder !== 0) {
      candidate +=
        (SLOT_INTERVAL - remainder) * MINUTE;

      continue;
    }

    const appointmentEnd =
      candidate + duration;

    if (
      !overlaps(
        candidate,
        appointmentEnd,
        busyPeriods
      ) &&
      withinWorkingHours(
        candidate,
        appointmentEnd,
        settings.working_hours,
        formatter
      )
    ) {
      slots.push({
        start_at:
          new Date(candidate).toISOString(),

        end_at:
          new Date(appointmentEnd).toISOString(),

        timezone: settings.timezone,

        display:
          formatBookingTime(
            candidate,
            settings.timezone
          )
      });
    }

    candidate += SLOT_INTERVAL * MINUTE;
  }

  return {
    success: true,
    bookingEnabled: true,
    timezone: settings.timezone,
    durationMinutes:
      settings.appointment_duration_minutes,
    bufferMinutes:
      settings.buffer_minutes,
    slots
  };
}

export function hasExplicitBookingConsent(
  message
) {
  if (typeof message !== "string") {
    return false;
  }

  const normalized = message
    .trim()
    .toLowerCase()
    .replace(/[.!]+$/, "")
    .replace(/\s+/g, " ");

  return /^(yes,?\s+)?(please\s+)?confirm my appointment$/
    .test(normalized);
}

async function getProposal(
  db,
  tenantId,
  conversationId,
  proposalId
) {
  return await db.prepare(`
    SELECT *
    FROM booking_proposals
    WHERE id = ?
      AND tenant_id = ?
      AND conversation_id = ?
    LIMIT 1
  `).bind(
    proposalId,
    tenantId,
    conversationId
  ).first();
}

async function getConfirmedAppointment(
  db,
  tenantId,
  conversationId,
  proposalId
) {
  const appointment = await db.prepare(`
    SELECT a.*
    FROM appointments a
    INNER JOIN booking_proposals p
      ON p.id = a.booking_proposal_id
      AND p.tenant_id = a.tenant_id
      AND p.appointment_id = a.id
    WHERE p.id = ?
      AND p.tenant_id = ?
      AND p.conversation_id = ?
      AND p.status = 'confirmed'
      AND a.status = 'confirmed'
    LIMIT 1
  `).bind(
    proposalId,
    tenantId,
    conversationId
  ).first();

  if (!appointment) {
    return null;
  }

  return {
    ...appointment,
    display: formatBookingTime(
      Date.parse(appointment.start_at),
      appointment.timezone
    )
  };
}

export async function createConfirmedBooking(
  db,
  tenantId,
  input,
  confirmation
) {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input)
  ) {
    return failure(
      "INVALID_BOOKING",
      "Valid appointment details are required."
    );
  }

  if (!hasExplicitBookingConsent(confirmation)) {
    return failure(
      "CONFIRMATION_REQUIRED",
      "Explicit appointment confirmation is required."
    );
  }

  const proposalId = input.proposalId;
  const conversationId = input.conversationId;

  if (
    !validId(proposalId) ||
    !validId(conversationId)
  ) {
    return failure(
      "INVALID_PROPOSAL",
      "A valid appointment proposal is required."
    );
  }

  const hasAccess =
    await hasBookingSubscription(db, tenantId);

  if (!hasAccess) {
    return failure(
      "SUBSCRIPTION_REQUIRED",
      "Online booking is currently unavailable."
    );
  }

  const proposal = await getProposal(
    db,
    tenantId,
    conversationId,
    proposalId
  );

  if (!proposal) {
    return failure(
      "PROPOSAL_NOT_FOUND",
      "No matching appointment proposal was found."
    );
  }

  // Repeated confirmation must return the
  // original appointment, never create another.

  if (proposal.status === "confirmed") {
    const existing =
      await getConfirmedAppointment(
        db,
        tenantId,
        conversationId,
        proposalId
      );

    if (existing) {
      return {
        success: true,
        alreadyConfirmed: true,
        appointment: existing
      };
    }

    return failure(
      "APPOINTMENT_NOT_ACTIVE",
      "This proposal has already been processed."
    );
  }

  if (proposal.status !== "pending") {
    return failure(
      "PROPOSAL_NOT_PENDING",
      "This appointment proposal is no longer active."
    );
  }

  const expiresAt =
    Date.parse(proposal.expires_at);

  if (
    !Number.isFinite(expiresAt) ||
    expiresAt <= Date.now()
  ) {
    await db.prepare(`
      UPDATE booking_proposals
      SET status = 'expired',
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
        AND tenant_id = ?
        AND conversation_id = ?
        AND status = 'pending'
        AND julianday(expires_at) <= julianday('now')
    `).bind(
      proposalId,
      tenantId,
      conversationId
    ).run();

    return failure(
      "PROPOSAL_EXPIRED",
      "This appointment proposal has expired. Please choose a new time."
    );
  }

  const settings = await getBookingSettings(
    db,
    tenantId
  );

  if (!settings.booking_enabled) {
    return failure(
      "BOOKING_DISABLED",
      "Online booking is currently disabled."
    );
  }

  if (!validSettings(settings)) {
    return failure(
      "INVALID_SETTINGS",
      "Online booking is currently unavailable."
    );
  }

  // All appointment details come exclusively
  // from the stored database proposal.
  // Client or AI supplied details cannot replace them.

  if (
    !proposal.customer_name ||
    !proposal.service ||
    (!proposal.customer_email &&
      !proposal.customer_phone)
  ) {
    return failure(
      "MISSING_DETAILS",
      "The appointment proposal is missing required customer information."
    );
  }

  const start = parseDate(proposal.start_at);
  const end = parseDate(proposal.end_at);

  if (
    start === null ||
    end === null ||
    end <= start ||
    start % MINUTE !== 0
  ) {
    return failure(
      "INVALID_TIME",
      "The appointment proposal contains an invalid time."
    );
  }

  const duration =
    settings.appointment_duration_minutes *
    MINUTE;

  if (
    end - start !== duration ||
    proposal.timezone !== settings.timezone
  ) {
    return failure(
      "SETTINGS_CHANGED",
      "Appointment settings have changed. Please choose a new time."
    );
  }

  const now = Date.now();

  const earliestBooking =
    now +
    settings.minimum_notice_minutes * MINUTE;

  const latestBooking =
    now +
    settings.maximum_booking_days * DAY;

  if (
    start < earliestBooking ||
    end > latestBooking
  ) {
    return failure(
      "OUTSIDE_BOOKING_WINDOW",
      "This appointment is outside the permitted booking window."
    );
  }

  const formatter = createFormatter(
    settings.timezone
  );

  const local = localParts(
    start,
    formatter
  );

  if (
    local.minutes % SLOT_INTERVAL !== 0 ||
    !withinWorkingHours(
      start,
      end,
      settings.working_hours,
      formatter
    )
  ) {
    return failure(
      "OUTSIDE_WORKING_HOURS",
      "This appointment is outside available working hours."
    );
  }

  const appointmentId = crypto.randomUUID();

  const buffer =
    settings.buffer_minutes * MINUTE;

  const bufferedStart =
    new Date(start - buffer).toISOString();

  const bufferedEnd =
    new Date(end + buffer).toISOString();

  // One atomic INSERT checks:
  // - Exact stored proposal
  // - Tenant and conversation ownership
  // - Proposal expiration and pending status
  // - Current calendar settings
  // - Current paid subscription
  // - Appointment conflicts and buffers
  // - Blocked periods
  //
  // Database triggers validate the proposal
  // and consume it in the same operation.

  let result;

  try {
    result = await db.prepare(`
      INSERT INTO appointments (
        id,
        tenant_id,
        lead_id,
        customer_name,
        customer_email,
        customer_phone,
        service,
        start_at,
        end_at,
        timezone,
        status,
        notes,
        source,
        booking_proposal_id
      )
      SELECT
        ?,
        p.tenant_id,
        NULL,
        p.customer_name,
        p.customer_email,
        p.customer_phone,
        p.service,
        p.start_at,
        p.end_at,
        p.timezone,
        'confirmed',
        p.notes,
        'website_ai',
        p.id
      FROM booking_proposals p

      WHERE p.id = ?
        AND p.tenant_id = ?
        AND p.conversation_id = ?
        AND p.status = 'pending'
        AND p.appointment_id IS NULL
        AND julianday(p.expires_at) >
            julianday('now')

        AND p.customer_name = ?
        AND p.customer_email IS ?
        AND p.customer_phone IS ?
        AND p.service = ?
        AND p.start_at = ?
        AND p.end_at = ?
        AND p.timezone = ?
        AND p.notes IS ?

        AND EXISTS (
          SELECT 1
          FROM calendar_settings cs
          WHERE cs.tenant_id = p.tenant_id
            AND cs.booking_enabled = 1
            AND cs.timezone = ?
            AND cs.appointment_duration_minutes = ?
            AND cs.buffer_minutes = ?
            AND cs.minimum_notice_minutes = ?
            AND cs.maximum_booking_days = ?
            AND cs.working_hours_json = ?

            AND julianday(p.start_at) >=
              julianday('now') +
              cs.minimum_notice_minutes / 1440.0

            AND julianday(p.end_at) <=
              julianday('now') +
              cs.maximum_booking_days
        )

        AND EXISTS (
          SELECT 1
          FROM tenant_subscriptions ts
          WHERE ts.tenant_id = p.tenant_id
            AND (
              (
                ts.status = 'active'
                AND julianday(ts.current_period_end) >
                    julianday('now')
              )
              OR
              (
                ts.status = 'past_due'
                AND julianday(ts.grace_period_ends_at) >
                    julianday('now')
              )
            )
        )

        AND NOT EXISTS (
          SELECT 1
          FROM appointments a
          WHERE a.tenant_id = p.tenant_id
            AND a.status IN (
              'pending',
              'confirmed'
            )
            AND julianday(a.start_at) <
                julianday(?)
            AND julianday(a.end_at) >
                julianday(?)
        )

        AND NOT EXISTS (
          SELECT 1
          FROM calendar_blocks b
          WHERE b.tenant_id = p.tenant_id
            AND julianday(b.start_at) <
                julianday(p.end_at)
            AND julianday(b.end_at) >
                julianday(p.start_at)
        )

        AND NOT EXISTS (
          SELECT 1
          FROM appointments existing
          WHERE existing.booking_proposal_id = p.id
        )
    `).bind(
      appointmentId,

      proposalId,
      tenantId,
      conversationId,

      proposal.customer_name,
      proposal.customer_email ?? null,
      proposal.customer_phone ?? null,
      proposal.service,
      proposal.start_at,
      proposal.end_at,
      proposal.timezone,
      proposal.notes ?? null,

      settings.timezone,
      settings.appointment_duration_minutes,
      settings.buffer_minutes,
      settings.minimum_notice_minutes,
      settings.maximum_booking_days,
      settings.working_hours_json,

      bufferedEnd,
      bufferedStart
    ).run();

  } catch (error) {
    console.error(
      "Atomic booking insert error:",
      error.message
    );

    const existing =
      await getConfirmedAppointment(
        db,
        tenantId,
        conversationId,
        proposalId
      );

    if (existing) {
      return {
        success: true,
        alreadyConfirmed: true,
        appointment: existing
      };
    }

    return failure(
      "BOOKING_SAVE_FAILED",
      "The appointment could not be confirmed. Please check availability again."
    );
  }

  // Always verify the actual stored appointment
  // and consumed proposal before reporting success.

  const confirmed =
    await getConfirmedAppointment(
      db,
      tenantId,
      conversationId,
      proposalId
    );

  if (confirmed) {
    return {
      success: true,
      alreadyConfirmed:
        confirmed.id !== appointmentId,
      appointment: confirmed
    };
  }

  if (Number(result.meta?.changes || 0) === 0) {
    return failure(
      "BOOKING_CONFLICT",
      "The appointment is no longer available or the proposal is no longer valid. Please choose another time."
    );
  }

  console.error(
    "Booking confirmation verification failed:",
    appointmentId
  );

  return failure(
    "BOOKING_VERIFICATION_FAILED",
    "The booking could not be verified. Please contact the business before attempting another booking."
  );
}
