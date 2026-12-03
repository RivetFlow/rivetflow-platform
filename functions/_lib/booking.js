const MINUTE = 60000;
const DAY = 86400000;
const SLOT_INTERVAL = 15;
const MAX_SLOTS = 100;

function cleanText(value, maxLength = 200) {
  return typeof value === "string"
    ? value.trim().slice(0, maxLength)
    : "";
}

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

  const leadId = cleanText(
    input.leadId,
    100
  ) || null;

  if (!customerName || !service) {
    return failure(
      "MISSING_DETAILS",
      "Customer name and requested service are required."
    );
  }

  if (!customerEmail && !customerPhone) {
    return failure(
      "MISSING_CONTACT",
      "An email address or phone number is required."
    );
  }

  if (
    customerEmail &&
    !validEmail(customerEmail)
  ) {
    return failure(
      "INVALID_EMAIL",
      "A valid email address is required."
    );
  }

  if (
    customerPhone &&
    !validPhone(customerPhone)
  ) {
    return failure(
      "INVALID_PHONE",
      "A valid phone number is required."
    );
  }

  const start = parseDate(input.start_at);

  if (
    start === null ||
    start % MINUTE !== 0
  ) {
    return failure(
      "INVALID_START",
      "A valid appointment time is required."
    );
  }

  const duration =
    settings.appointment_duration_minutes *
    MINUTE;

  const end = start + duration;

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

  const startAt =
    new Date(start).toISOString();

  const endAt =
    new Date(end).toISOString();

  const buffer =
    settings.buffer_minutes * MINUTE;

  const bufferedStart =
    new Date(start - buffer).toISOString();

  const bufferedEnd =
    new Date(end + buffer).toISOString();

  // The final insert checks availability, subscription,
  // booking settings and tenant ownership atomically.
  // No appointment is confirmed before this succeeds.

  const result = await db.prepare(`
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
      source
    )
    SELECT
      ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
      'confirmed',
      ?,
      'website_ai'

    WHERE EXISTS (
      SELECT 1
      FROM calendar_settings
      WHERE tenant_id = ?
        AND booking_enabled = 1
        AND timezone = ?
        AND appointment_duration_minutes = ?
        AND buffer_minutes = ?
        AND minimum_notice_minutes = ?
        AND maximum_booking_days = ?
        AND working_hours_json = ?
        AND julianday(?) >=
          julianday('now') +
          minimum_notice_minutes / 1440.0
        AND julianday(?) <=
          julianday('now') +
          maximum_booking_days
    )

    AND EXISTS (
      SELECT 1
      FROM tenant_subscriptions
      WHERE tenant_id = ?
        AND (
          (
            status = 'active'
            AND julianday(current_period_end) >
                julianday('now')
          )
          OR
          (
            status = 'past_due'
            AND julianday(grace_period_ends_at) >
                julianday('now')
          )
        )
    )

    AND (
      ? IS NULL
      OR EXISTS (
        SELECT 1
        FROM leads
        WHERE id = ?
          AND tenant_id = ?
      )
    )

    AND NOT EXISTS (
      SELECT 1
      FROM appointments
      WHERE tenant_id = ?
        AND status IN ('pending', 'confirmed')
        AND julianday(start_at) < julianday(?)
        AND julianday(end_at) > julianday(?)
    )

    AND NOT EXISTS (
      SELECT 1
      FROM calendar_blocks
      WHERE tenant_id = ?
        AND julianday(start_at) < julianday(?)
        AND julianday(end_at) > julianday(?)
    )
  `).bind(
    appointmentId,
    tenantId,
    leadId,
    customerName,
    customerEmail || null,
    customerPhone || null,
    service,
    startAt,
    endAt,
    settings.timezone,
    notes || null,

    tenantId,
    settings.timezone,
    settings.appointment_duration_minutes,
    settings.buffer_minutes,
    settings.minimum_notice_minutes,
    settings.maximum_booking_days,
    settings.working_hours_json,
    startAt,
    endAt,

    tenantId,

    leadId,
    leadId,
    tenantId,

    tenantId,
    bufferedEnd,
    bufferedStart,

    tenantId,
    endAt,
    startAt
  ).run();

  if (Number(result.meta?.changes || 0) !== 1) {
    return failure(
      "BOOKING_CONFLICT",
      "This appointment is no longer available. Please choose another time."
    );
  }

  return {
    success: true,
    appointment: {
      id: appointmentId,
      tenant_id: tenantId,
      lead_id: leadId,
      customer_name: customerName,
      customer_email: customerEmail || null,
      customer_phone: customerPhone || null,
      service,
      start_at: startAt,
      end_at: endAt,
      timezone: settings.timezone,
      status: "confirmed",
      source: "website_ai",
      display: formatBookingTime(
        start,
        settings.timezone
      )
    }
  };
}
