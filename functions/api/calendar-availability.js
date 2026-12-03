import { requireTenant } from "../_lib/tenant.js";

const MINUTE = 60000;
const DAY = 86400000;
const SLOT_INTERVAL = 15;
const MAX_RESULTS = 100;

function json(data, status = 200) {
  return Response.json(data, {
    status,
    headers: {
      "Cache-Control": "no-store"
    }
  });
}

function fail(error, status = 400) {
  return json({
    success: false,
    error
  }, status);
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
    const open = timeToMinutes(period.start);
    const close = timeToMinutes(period.end);

    if (
      open === null ||
      close === null ||
      close <= open
    ) {
      return false;
    }

    for (
      let time = start;
      time < end;
      time += MINUTE
    ) {
      const local = localParts(time, formatter);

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

async function getSettings(db, tenantId) {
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
      working_hours: {}
    };
  }

  let workingHours = {};

  try {
    workingHours = JSON.parse(
      settings.working_hours_json || "{}"
    );
  } catch {
    workingHours = {};
  }

  return {
    ...settings,
    working_hours: workingHours
  };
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
      AND start_at < ?
      AND end_at > ?
    ORDER BY start_at ASC
  `).bind(
    tenantId,
    queryEnd,
    queryStart
  ).all();

  const blocks = await db.prepare(`
    SELECT start_at, end_at
    FROM calendar_blocks
    WHERE tenant_id = ?
      AND start_at < ?
      AND end_at > ?
    ORDER BY start_at ASC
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

export async function onRequestGet(context) {
  const { request, env } = context;

  const auth = await requireTenant(request, env);

  if (!auth.ok) {
    return auth.response;
  }

  const tenantId = auth.tenantId;

  try {
    const settings = await getSettings(
      env.DB,
      tenantId
    );

    if (!settings.booking_enabled) {
      return json({
        success: true,
        booking_enabled: false,
        timezone: settings.timezone,
        message: "Automatic booking is disabled.",
        slots: []
      });
    }

    const url = new URL(request.url);
    const now = Date.now();

    const requestedStart =
      url.searchParams.has("start")
        ? parseDate(url.searchParams.get("start"))
        : now;

    const requestedEnd =
      url.searchParams.has("end")
        ? parseDate(url.searchParams.get("end"))
        : now + 7 * DAY;

    if (
      requestedStart === null ||
      requestedEnd === null ||
      requestedEnd <= requestedStart
    ) {
      return fail("Invalid availability date range.");
    }

    if (
      requestedEnd - requestedStart >
      7 * DAY
    ) {
      return fail(
        "Availability searches cannot exceed seven days."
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

    if (searchEnd <= searchStart) {
      return json({
        success: true,
        booking_enabled: true,
        timezone: settings.timezone,
        slots: [],
        message: "No availability in this date range."
      });
    }

    const formatter = createFormatter(
      settings.timezone
    );

    const busyPeriods = await getBusyPeriods(
      env.DB,
      tenantId,
      searchStart,
      searchEnd,
      settings.buffer_minutes
    );

    const slots = [];

    let candidate =
      Math.ceil(searchStart / MINUTE) * MINUTE;

    while (
      candidate + duration <= searchEnd &&
      slots.length < MAX_RESULTS
    ) {
      const appointmentEnd =
        candidate + duration;

      const local = localParts(
        candidate,
        formatter
      );

      if (
        local.minutes % SLOT_INTERVAL === 0 &&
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
          timezone: settings.timezone
        });
      }

      candidate += MINUTE;
    }

    return json({
      success: true,
      booking_enabled: true,
      timezone: settings.timezone,
      appointment_duration_minutes:
        settings.appointment_duration_minutes,
      buffer_minutes:
        settings.buffer_minutes,
      slot_interval_minutes: SLOT_INTERVAL,
      total_slots: slots.length,
      slots
    });

  } catch (error) {
    console.error(
      "Calendar availability error:",
      error.message
    );

    return fail(
      "Could not calculate calendar availability.",
      500
    );
  }
}
