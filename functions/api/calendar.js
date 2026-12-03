import { requireTenant } from "../_lib/tenant.js";

function json(data, status = 200) {
  return Response.json(data, {
    status,
    headers: {
      "Cache-Control": "no-store"
    }
  });
}

function fail(error, status = 400) {
  return json({ success: false, error }, status);
}

function clean(value, max = 500) {
  return typeof value === "string"
    ? value.trim().slice(0, max)
    : "";
}

function validTimezone(value) {
  try {
    new Intl.DateTimeFormat("en-CA", {
      timeZone: value
    });
    return true;
  } catch {
    return false;
  }
}

function normalizeDate(value) {
  if (
    typeof value !== "string" ||
    !/(Z|[+-]\d{2}:\d{2})$/i.test(value)
  ) return null;

  const date = new Date(value);

  return Number.isFinite(date.getTime())
    ? date.toISOString()
    : null;
}

function validInteger(value, min, max) {
  return Number.isInteger(value) &&
    value >= min &&
    value <= max;
}

function validWorkingHours(hours) {
  if (
    !hours ||
    typeof hours !== "object" ||
    Array.isArray(hours)
  ) return false;

  const days = [
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
    "sunday"
  ];

  const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/;

  for (const [day, periods] of Object.entries(hours)) {
    if (!days.includes(day)) return false;
    if (!Array.isArray(periods)) return false;

    let previousEnd = "";

    for (const period of periods) {
      if (!period || typeof period !== "object") {
        return false;
      }

      if (
        !timePattern.test(period.start) ||
        !timePattern.test(period.end) ||
        period.end <= period.start ||
        (previousEnd && period.start < previousEnd)
      ) return false;

      previousEnd = period.end;
    }
  }

  return true;
}

async function getSettings(db, tenantId) {
  const row = await db.prepare(`
    SELECT *
    FROM calendar_settings
    WHERE tenant_id = ?
  `).bind(tenantId).first();

  if (!row) {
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
      row.working_hours_json || "{}"
    );
  } catch {}

  return {
    ...row,
    working_hours: workingHours
  };
}

async function saveSettings(db, tenantId, body) {
  const current = await getSettings(db, tenantId);

  const settings = {
    timezone: body.timezone ?? current.timezone,
    booking_enabled:
      body.booking_enabled ?? current.booking_enabled,
    appointment_duration_minutes:
      body.appointment_duration_minutes ??
      current.appointment_duration_minutes,
    buffer_minutes:
      body.buffer_minutes ?? current.buffer_minutes,
    minimum_notice_minutes:
      body.minimum_notice_minutes ??
      current.minimum_notice_minutes,
    maximum_booking_days:
      body.maximum_booking_days ??
      current.maximum_booking_days,
    working_hours:
      body.working_hours ?? current.working_hours
  };

  if (
    typeof settings.timezone !== "string" ||
    !validTimezone(settings.timezone)
  ) {
    return fail("Invalid business timezone.");
  }

  if (
    ![0, 1, true, false].includes(
      settings.booking_enabled
    )
  ) {
    return fail("Invalid booking setting.");
  }

  if (!validInteger(
    settings.appointment_duration_minutes, 5, 1440
  )) {
    return fail("Invalid appointment duration.");
  }

  if (!validInteger(
    settings.buffer_minutes, 0, 1440
  )) {
    return fail("Invalid appointment buffer.");
  }

  if (!validInteger(
    settings.minimum_notice_minutes, 0, 43200
  )) {
    return fail("Invalid minimum booking notice.");
  }

  if (!validInteger(
    settings.maximum_booking_days, 1, 365
  )) {
    return fail("Invalid maximum booking period.");
  }

  if (!validWorkingHours(settings.working_hours)) {
    return fail("Invalid business working hours.");
  }

  if (
    settings.booking_enabled &&
    !Object.values(settings.working_hours)
      .some(periods => periods.length > 0)
  ) {
    return fail(
      "Configure working hours before enabling bookings."
    );
  }

  await db.prepare(`
    INSERT INTO calendar_settings (
      tenant_id,
      timezone,
      booking_enabled,
      appointment_duration_minutes,
      buffer_minutes,
      minimum_notice_minutes,
      maximum_booking_days,
      working_hours_json,
      updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(tenant_id) DO UPDATE SET
      timezone = excluded.timezone,
      booking_enabled = excluded.booking_enabled,
      appointment_duration_minutes =
        excluded.appointment_duration_minutes,
      buffer_minutes = excluded.buffer_minutes,
      minimum_notice_minutes =
        excluded.minimum_notice_minutes,
      maximum_booking_days =
        excluded.maximum_booking_days,
      working_hours_json = excluded.working_hours_json,
      updated_at = CURRENT_TIMESTAMP
  `).bind(
    tenantId,
    settings.timezone,
    settings.booking_enabled ? 1 : 0,
    settings.appointment_duration_minutes,
    settings.buffer_minutes,
    settings.minimum_notice_minutes,
    settings.maximum_booking_days,
    JSON.stringify(settings.working_hours)
  ).run();

  return json({
    success: true,
    message: "Calendar settings saved.",
    settings: await getSettings(db, tenantId)
  });
}

async function listCalendar(db, tenantId, request) {
  const url = new URL(request.url);

  const start = url.searchParams.has("start")
    ? normalizeDate(url.searchParams.get("start"))
    : new Date(
        Date.now() - 30 * 86400000
      ).toISOString();

  const end = url.searchParams.has("end")
    ? normalizeDate(url.searchParams.get("end"))
    : new Date(
        Date.now() + 90 * 86400000
      ).toISOString();

  if (
    !start ||
    !end ||
    end <= start ||
    Date.parse(end) - Date.parse(start) >
      366 * 86400000
  ) {
    return fail("Invalid calendar date range.");
  }

  const appointments = await db.prepare(`
    SELECT *
    FROM appointments
    WHERE tenant_id = ?
      AND start_at < ?
      AND end_at > ?
    ORDER BY start_at ASC
  `).bind(tenantId, end, start).all();

  const blocks = await db.prepare(`
    SELECT *
    FROM calendar_blocks
    WHERE tenant_id = ?
      AND start_at < ?
      AND end_at > ?
    ORDER BY start_at ASC
  `).bind(tenantId, end, start).all();

  return json({
    success: true,
    settings: await getSettings(db, tenantId),
    appointments: appointments.results || [],
    blocks: blocks.results || []
  });
}

async function createAppointment(
  db,
  tenantId,
  body
) {
  const customerName = clean(body.customer_name, 200);
  const customerEmail = clean(body.customer_email, 254);
  const customerPhone = clean(body.customer_phone, 50);
  const service = clean(body.service, 300);
  const notes = clean(body.notes, 5000);
  const leadId = clean(body.lead_id, 100) || null;

  const start = normalizeDate(body.start_at);
  const end = normalizeDate(body.end_at);

  if (!customerName || !service) {
    return fail(
      "Customer name and service are required."
    );
  }

  if (
    customerEmail &&
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)
  ) {
    return fail("Invalid customer email address.");
  }

  if (!start || !end || end <= start) {
    return fail("Invalid appointment date or time.");
  }

  if (
    Date.parse(end) - Date.parse(start) >
      1440 * 60000
  ) {
    return fail("Appointment duration exceeds 24 hours.");
  }

  if (Date.parse(start) < Date.now()) {
    return fail("Appointments cannot start in the past.");
  }

  const settings = await getSettings(db, tenantId);

  if (leadId) {
    const lead = await db.prepare(`
      SELECT id
      FROM leads
      WHERE id = ?
        AND tenant_id = ?
    `).bind(leadId, tenantId).first();

    if (!lead) {
      return fail("CRM lead not found.", 404);
    }
  }

  const id = crypto.randomUUID();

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
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
      'confirmed', ?, 'manual'
    WHERE NOT EXISTS (
      SELECT 1
      FROM appointments
      WHERE tenant_id = ?
        AND status IN ('pending', 'confirmed')
        AND julianday(start_at) <
          julianday(?) + (
            COALESCE(
              (
                SELECT buffer_minutes
                FROM calendar_settings
                WHERE tenant_id = ?
              ), 15
            ) / 1440.0
          )
        AND julianday(end_at) >
          julianday(?) - (
            COALESCE(
              (
                SELECT buffer_minutes
                FROM calendar_settings
                WHERE tenant_id = ?
              ), 15
            ) / 1440.0
          )
    )
    AND NOT EXISTS (
      SELECT 1
      FROM calendar_blocks
      WHERE tenant_id = ?
        AND start_at < ?
        AND end_at > ?
    )
    AND (
      ? IS NULL OR EXISTS (
        SELECT 1 FROM leads
        WHERE id = ? AND tenant_id = ?
      )
    )
  `).bind(
    id,
    tenantId,
    leadId,
    customerName,
    customerEmail || null,
    customerPhone || null,
    service,
    start,
    end,
    settings.timezone,
    notes || null,
    tenantId,
    end,
    tenantId,
    start,
    tenantId,
    tenantId,
    end,
    start,
    leadId,
    leadId,
    tenantId
  ).run();

  if (!result.meta?.changes) {
    return fail(
      "This appointment conflicts with an existing booking, blocked period or unavailable CRM lead.",
      409
    );
  }

  return json({
    success: true,
    message: "Appointment created successfully.",
    appointment: await db.prepare(`
      SELECT *
      FROM appointments
      WHERE id = ?
        AND tenant_id = ?
    `).bind(id, tenantId).first()
  }, 201);
}

async function updateAppointmentStatus(
  db,
  tenantId,
  body
) {
  const id = clean(body.id, 100);
  const status = clean(body.status, 30);

  const allowed = [
    "confirmed",
    "completed",
    "cancelled",
    "no_show"
  ];

  if (!id || !allowed.includes(status)) {
    return fail("Invalid appointment update.");
  }

  const result = await db.prepare(`
    UPDATE appointments
    SET status = ?,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
      AND tenant_id = ?
      AND (
        (
          status = 'pending'
          AND ? IN ('confirmed', 'cancelled')
        )
        OR (
          status = 'confirmed'
          AND ? IN (
            'completed',
            'cancelled',
            'no_show'
          )
        )
      )
  `).bind(
    status,
    id,
    tenantId,
    status,
    status
  ).run();

  if (!result.meta?.changes) {
    return fail(
      "Appointment not found or status change is not allowed.",
      409
    );
  }

  return json({
    success: true,
    message: "Appointment status updated."
  });
}

async function createBlock(db, tenantId, body) {
  const title = clean(body.title, 200);
  const start = normalizeDate(body.start_at);
  const end = normalizeDate(body.end_at);

  if (!title || !start || !end || end <= start) {
    return fail("Invalid calendar blocked period.");
  }

  const id = crypto.randomUUID();

  const result = await db.prepare(`
    INSERT INTO calendar_blocks (
      id,
      tenant_id,
      title,
      start_at,
      end_at
    )
    SELECT ?, ?, ?, ?, ?
    WHERE NOT EXISTS (
      SELECT 1
      FROM appointments
      WHERE tenant_id = ?
        AND status IN ('pending', 'confirmed')
        AND start_at < ?
        AND end_at > ?
    )
  `).bind(
    id,
    tenantId,
    title,
    start,
    end,
    tenantId,
    end,
    start
  ).run();

  if (!result.meta?.changes) {
    return fail(
      "This blocked period conflicts with an existing appointment.",
      409
    );
  }

  return json({
    success: true,
    message: "Calendar blocked period created.",
    block: {
      id,
      title,
      start_at: start,
      end_at: end
    }
  }, 201);
}

async function deleteBlock(db, tenantId, body) {
  const id = clean(body.id, 100);

  if (!id) {
    return fail("Blocked period ID is required.");
  }

  const result = await db.prepare(`
    DELETE FROM calendar_blocks
    WHERE id = ?
      AND tenant_id = ?
  `).bind(id, tenantId).run();

  if (!result.meta?.changes) {
    return fail("Blocked period not found.", 404);
  }

  return json({
    success: true,
    message: "Blocked period removed."
  });
}

export async function onRequest(context) {
  const { request, env } = context;

  const auth = await requireTenant(request, env);

  if (!auth.ok) {
    return auth.response;
  }

  const tenantId = auth.tenantId;

  try {
    if (request.method === "GET") {
      return await listCalendar(
        env.DB,
        tenantId,
        request
      );
    }

    if (request.method !== "POST") {
      return fail("Method not allowed.", 405);
    }

    if (auth.role !== "owner") {
      return fail(
        "Only the business owner can manage the calendar.",
        403
      );
    }

    let body;

    try {
      body = await request.json();
    } catch {
      return fail("Invalid JSON request.");
    }

    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body)
    ) {
      return fail("Invalid request body.");
    }

    switch (body.action) {
      case "saveSettings":
        return await saveSettings(
          env.DB, tenantId, body
        );

      case "createAppointment":
        return await createAppointment(
          env.DB, tenantId, body
        );

      case "updateAppointmentStatus":
        return await updateAppointmentStatus(
          env.DB, tenantId, body
        );

      case "createBlock":
        return await createBlock(
          env.DB, tenantId, body
        );

      case "deleteBlock":
        return await deleteBlock(
          env.DB, tenantId, body
        );

      default:
        return fail("Unknown calendar action.");
    }

  } catch (error) {
    console.error("Calendar API error:", error.message);

    return fail(
      "The calendar request could not be completed.",
      500
    );
  }
}
