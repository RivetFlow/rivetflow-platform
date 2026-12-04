
/* RivetFlow Calendar — dashboard extension */
(() => {
  'use strict';

  const nav = document.querySelector('.nav');
  const main = document.querySelector('.main');

  if (!nav || !main || document.getElementById('calendar')) return;

  const by = id => document.getElementById(id);

  const days = [
    'monday',
    'tuesday',
    'wednesday',
    'thursday',
    'friday',
    'saturday',
    'sunday'
  ];

  const style = document.createElement('style');

  style.textContent = `
    #calendar .cal-toolbar,
    #calendar .cal-actions {
      display:flex;
      gap:8px;
      flex-wrap:wrap;
      align-items:center;
    }

    #calendar .cal-toolbar input {
      width:auto;
      max-width:100%;
    }

    #calendar .cal-board {
      display:grid;
      grid-template-columns:repeat(7,minmax(0,1fr));
      gap:5px;
      margin-top:15px;
    }

    #calendar .cal-day {
      min-height:90px;
      padding:8px;
      background:#0c1420;
      border:1px solid var(--line);
      border-radius:7px;
      color:var(--text);
      text-align:left;
      overflow-wrap:anywhere;
    }

    #calendar .cal-day.selected {
      border-color:var(--blue);
    }

    #calendar .cal-day.outside {
      opacity:.55;
    }

    #calendar .cal-day small {
      display:block;
      color:var(--muted);
      margin-top:5px;
    }

    #calendar .cal-day strong {
      display:block;
      font-size:13px;
    }

    #calendar .cal-entry {
      background:#0c1420;
      border:1px solid var(--line);
      border-radius:9px;
      padding:13px;
      margin:10px 0;
      overflow-wrap:anywhere;
    }

    #calendar .cal-entry p {
      white-space:pre-wrap;
    }

    #calendar .cal-check {
      width:auto;
    }

    #calendar .cal-error {
      color:var(--red);
    }

    #calendar .cal-good {
      color:var(--green);
    }

    #calendar .cal-heading {
      font-size:13px;
      color:var(--muted);
      text-align:center;
    }

    #calendar .cal-board.day-view {
      grid-template-columns:1fr;
    }

    @media(max-width:700px) {
      #calendar .cal-day {
        min-height:64px;
        padding:4px;
        font-size:11px;
      }

      #calendar .cal-day strong {
        font-size:11px;
      }

      #calendar .cal-heading {
        font-size:10px;
      }
    }
  `;

  document.head.append(style);

  const page = document.createElement('section');

  page.id = 'calendar';
  page.className = 'page';

  page.innerHTML = `
    <div class="card">

      <h2 class="section-title">Calendar</h2>

      <p class="muted">
        Manage appointments, availability and blocked
        time in your private workspace. All times are
        in the saved business timezone.
      </p>

      <p id="calStatus"
         class="muted"
         role="status"
         aria-live="polite">
        Open Calendar to load appointments.
      </p>

      <div class="cal-toolbar">

        <button type="button"
                class="secondary"
                id="calPrev">
          Previous
        </button>

        <button type="button"
                class="secondary"
                id="calToday">
          Today
        </button>

        <button type="button"
                class="secondary"
                id="calNext">
          Next
        </button>

        <input type="date"
               id="calDate"
               aria-label="Calendar date">

        <button type="button"
                class="secondary"
                data-cal-view="month">
          Month
        </button>

        <button type="button"
                class="secondary"
                data-cal-view="week">
          Week
        </button>

        <button type="button"
                class="secondary"
                data-cal-view="day">
          Day
        </button>

        <button type="button"
                class="primary"
                id="calRefresh">
          Refresh
        </button>

      </div>

      <h3 id="calRange"
          class="section-title"
          style="margin-top:18px">
      </h3>

      <div id="calBoard"
           class="cal-board">
      </div>

    </div>

    <div class="card">

      <h2 class="section-title"
          id="calListTitle">
        Appointments and blocked time
      </h2>

      <div id="calList"></div>

    </div>

    <div class="card">

      <h2 class="section-title">
        Create manual appointment
      </h2>

      <p class="muted">
        Manual appointments can be created even
        when online booking is disabled.
      </p>

      <form id="calAppointmentForm">

        <div class="grid">

          <div class="field">
            <label for="calName">
              Customer name
            </label>
            <input id="calName"
                   required
                   maxlength="200">
          </div>

          <div class="field">
            <label for="calEmail">
              Email
            </label>
            <input id="calEmail"
                   type="email"
                   maxlength="254">
          </div>

          <div class="field">
            <label for="calPhone">
              Phone
            </label>
            <input id="calPhone"
                   maxlength="50">
          </div>

          <div class="field">
            <label for="calService">
              Service
            </label>
            <input id="calService"
                   required
                   maxlength="300">
          </div>

          <div class="field">
            <label for="calStart">
              Start (business time)
            </label>
            <input id="calStart"
                   type="datetime-local"
                   required>
          </div>

          <div class="field">
            <label for="calEnd">
              End (business time)
            </label>
            <input id="calEnd"
                   type="datetime-local"
                   required>
          </div>

        </div>

        <div class="field">
          <label for="calNotes">
            Notes
          </label>
          <textarea id="calNotes"
                    maxlength="5000"></textarea>
        </div>

        <button class="primary"
                type="submit">
          Create Appointment
        </button>

      </form>

    </div>

    <div class="card">

      <h2 class="section-title">
        Block calendar time
      </h2>

      <form id="calBlockForm">

        <div class="grid">

          <div class="field">
            <label for="calBlockTitle">
              Reason / title
            </label>
            <input id="calBlockTitle"
                   required
                   maxlength="200">
          </div>

          <div class="field">
            <label for="calBlockStart">
              Start (business time)
            </label>
            <input id="calBlockStart"
                   type="datetime-local"
                   required>
          </div>

          <div class="field">
            <label for="calBlockEnd">
              End (business time)
            </label>
            <input id="calBlockEnd"
                   type="datetime-local"
                   required>
          </div>

        </div>

        <button class="primary"
                type="submit">
          Create Block
        </button>

      </form>

    </div>

    <div class="card">

      <h2 class="section-title">
        Booking settings
      </h2>

      <form id="calSettingsForm">

        <div class="field">
          <label for="calZone">
            Business timezone
            (IANA, e.g. America/Toronto)
          </label>
          <input id="calZone" required>
        </div>

        <label>
          <input id="calEnabled"
                 class="cal-check"
                 type="checkbox">
          Enable automatic website booking
        </label>

        <div class="grid">

          <div class="field">
            <label for="calDuration">
              Duration (minutes)
            </label>
            <input id="calDuration"
                   type="number"
                   min="5"
                   max="1440"
                   step="1"
                   required>
          </div>

          <div class="field">
            <label for="calBuffer">
              Buffer (minutes)
            </label>
            <input id="calBuffer"
                   type="number"
                   min="0"
                   max="1440"
                   step="1"
                   required>
          </div>

          <div class="field">
            <label for="calNotice">
              Minimum notice (minutes)
            </label>
            <input id="calNotice"
                   type="number"
                   min="0"
                   max="43200"
                   step="1"
                   required>
          </div>

          <div class="field">
            <label for="calMaxDays">
              Maximum booking days
            </label>
            <input id="calMaxDays"
                   type="number"
                   min="1"
                   max="365"
                   step="1"
                   required>
          </div>

        </div>

        <p class="muted">
          Enter working periods as HH:MM-HH:MM,
          separated by commas. Leave a day empty
          when closed. Use 24-hour time.
        </p>

        <div id="calHours"
             class="grid">
        </div>

        <button class="primary"
                type="submit">
          Save Booking Settings
        </button>

      </form>

    </div>
  `;

  main.append(page);

  const navButton =
    document.createElement('button');

  navButton.type = 'button';
  navButton.dataset.page = 'calendar';
  navButton.textContent = 'Calendar';

  const anchor =
    nav.querySelector('[data-page="website"]');

  nav.insertBefore(navButton, anchor || null);

  for (const day of days) {

    const field =
      document.createElement('div');

    field.className = 'field';

    const label =
      document.createElement('label');

    label.htmlFor = 'calHours-' + day;

    label.textContent =
      day[0].toUpperCase() + day.slice(1);

    const input =
      document.createElement('input');

    input.id = label.htmlFor;
    input.placeholder = '09:00-17:00';

    field.append(label, input);

    by('calHours').append(field);
  }

  let settings = null;
  let appointments = [];
  let blocks = [];
  let busy = false;
  let view = 'month';
  let selected = '';
  let focusDay = '';
  let loaded = false;

  const dateFmt = (zone, opts = {}) =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      ...opts
    });

  function parts(ms, zone) {

    const out = {};

    const formatter = dateFmt(zone, {
      year:'numeric',
      month:'2-digit',
      day:'2-digit',
      hour:'2-digit',
      minute:'2-digit',
      second:'2-digit',
      hourCycle:'h23'
    });

    for (
      const p of formatter.formatToParts(
        new Date(ms)
      )
    ) {
      if (p.type !== 'literal') {
        out[p.type] = p.value;
      }
    }

    return out;
  }

  function dayKey(ms, zone) {

    const p = parts(ms, zone);

    return `${p.year}-${p.month}-${p.day}`;
  }

  function dateUTC(key) {
    return new Date(key + 'T00:00:00Z');
  }

  function addDays(key, n) {

    const d = dateUTC(key);

    d.setUTCDate(d.getUTCDate() + n);

    return d.toISOString().slice(0, 10);
  }

  function monthStart(key) {
    return key.slice(0, 7) + '-01';
  }

  function addMonths(key, n) {

    const d = dateUTC(monthStart(key));

    d.setUTCMonth(d.getUTCMonth() + n);

    return d.toISOString().slice(0, 10);
  }

  function weekStart(key) {

    return addDays(
      key,
      -((dateUTC(key).getUTCDay() + 6) % 7)
    );
  }

  function zone() {

    return settings?.timezone ||
      'America/Toronto';
  }

  // Convert business local time to UTC.
  // Reject ambiguous or nonexistent DST times.

  function wallToISO(value, tz = zone()) {

    if (
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)
    ) {
      throw Error('Enter a valid date and time.');
    }

    const guess =
      Date.parse(value + ':00Z');

    if (!Number.isFinite(guess)) {
      throw Error('Invalid date or time.');
    }

    const offsets = new Set();

    for (
      const delta of [-36,-24,-12,0,12,24,36]
    ) {

      const ms =
        guess + delta * 3600000;

      const p = parts(ms, tz);

      const local = Date.parse(
        `${p.year}-${p.month}-${p.day}` +
        `T${p.hour}:${p.minute}:${p.second}Z`
      );

      offsets.add(local - ms);
    }

    const matches = [];

    for (const offset of offsets) {

      const ms = guess - offset;

      const p = parts(ms, tz);

      const local =
        `${p.year}-${p.month}-${p.day}` +
        `T${p.hour}:${p.minute}`;

      if (local === value) {
        matches.push(ms);
      }
    }

    if (matches.length !== 1) {

      throw Error(
        'This local time is ambiguous or ' +
        'unavailable due to a timezone change. ' +
        'Choose another time.'
      );
    }

    return new Date(matches[0]).toISOString();
  }

  function range() {

    if (view === 'day') {

      return [
        selected,
        addDays(selected, 1)
      ];
    }

    if (view === 'week') {

      const start = weekStart(selected);

      return [
        start,
        addDays(start, 7)
      ];
    }

    const start =
      weekStart(monthStart(selected));

    return [
      start,
      addDays(start, 42)
    ];
  }

  function setStatus(message, type = '') {

    const el = by('calStatus');

    el.textContent = message;

    el.className =
      'muted ' + (type ? 'cal-' + type : '');
  }

  function lock(value) {

    busy = value;

    page.querySelectorAll(
      'button,input,textarea'
    ).forEach(el => {
      el.disabled = value;
    });

    if (!value && !loaded) {

      page.querySelectorAll(
        'form button'
      ).forEach(el => {
        el.disabled = true;
      });
    }
  }

  async function api(payload, query = '') {

    const r = await fetch(
      '/api/calendar' + query,
      {
        method: payload ? 'POST' : 'GET',
        credentials: 'same-origin',
        cache: 'no-store',

        headers: {
          Accept: 'application/json',

          ...(payload ? {
            'Content-Type':'application/json'
          } : {})
        },

        ...(payload ? {
          body: JSON.stringify(payload)
        } : {})
      }
    );

    if (r.status === 401) {

      window.location.replace('/login.html');

      throw Error('Login required.');
    }

    let d;

    try {
      d = await r.json();
    } catch {
      throw Error('Unreadable calendar response.');
    }

    if (!r.ok || d.success !== true) {

      throw Error(
        d.error || 'Calendar request failed.'
      );
    }

    return d;
  }

  function fillSettings() {

    by('calZone').value = zone();

    by('calEnabled').checked =
      Number(settings.booking_enabled) === 1;

    const fields = [
      [
        'calDuration',
        'appointment_duration_minutes'
      ],
      [
        'calBuffer',
        'buffer_minutes'
      ],
      [
        'calNotice',
        'minimum_notice_minutes'
      ],
      [
        'calMaxDays',
        'maximum_booking_days'
      ]
    ];

    for (const [id, key] of fields) {

      by(id).value = settings[key];
    }

    for (const day of days) {

      by('calHours-' + day).value =
        (settings.working_hours?.[day] || [])
          .map(p => p.start + '-' + p.end)
          .join(', ');
    }
  }

  function entriesFor(day) {

    const start = Date.parse(
      wallToISO(day + 'T00:00')
    );

    const end = Date.parse(
      wallToISO(
        addDays(day, 1) + 'T00:00'
      )
    );

    return [
      ...appointments.map(a => ({
        ...a,
        kind:'appointment'
      })),

      ...blocks.map(b => ({
        ...b,
        kind:'block'
      }))

    ].filter(a =>

      Date.parse(a.start_at) < end &&
      Date.parse(a.end_at) > start

    ).sort((a, b) =>

      Date.parse(a.start_at) -
      Date.parse(b.start_at)
    );
  }

  function element(tag, text, cls = '') {

    const e = document.createElement(tag);

    e.textContent = text;

    if (cls) {
      e.className = cls;
    }

    return e;
  }

  function action(
    label,
    handler,
    cls = 'secondary'
  ) {

    const b = element('button', label, cls);

    b.type = 'button';

    b.onclick = handler;

    return b;
  }

  function timeText(value) {

    return dateFmt(zone(), {
      dateStyle:'medium',
      timeStyle:'short'
    }).format(new Date(value));
  }

  function renderList() {

    const list = by('calList');

    list.replaceChildren();

    by('calListTitle').textContent =
      'Schedule — ' +
      focusDay +
      ' (' + zone() + ')';

    const items = entriesFor(focusDay);

    if (!items.length) {

      list.append(
        element(
          'p',
          'No appointments or blocked time on this date.',
          'muted'
        )
      );

      return;
    }

    for (const item of items) {

      const card =
        element('div', '', 'cal-entry');

      card.append(
        element(
          'strong',

          item.kind === 'block'

            ? 'Blocked: ' + item.title

            : item.customer_name +
              ' — ' +
              item.service
        )
      );

      card.append(
        element(
          'p',

          timeText(item.start_at) +
          ' → ' +
          timeText(item.end_at),

          'muted'
        )
      );

      const actions =
        element('div', '', 'cal-actions');

      if (item.kind === 'block') {

        actions.append(
          action(
            'Remove Block',
            () => {

              if (
                confirm(
                  'Remove this blocked period?'
                )
              ) {

                mutate({
                  action:'deleteBlock',
                  id:item.id
                });
              }
            }
          )
        );

      } else {

        card.append(
          element(
            'p',

            'Status: ' +
            item.status +
            ' · Source: ' +
            (item.source || 'manual'),

            'muted'
          )
        );

        if (
          item.customer_email ||
          item.customer_phone
        ) {

          card.append(
            element(
              'p',

              [
                item.customer_email,
                item.customer_phone
              ].filter(Boolean).join(' · '),

              'muted'
            )
          );
        }

        if (item.notes) {

          card.append(
            element(
              'p',
              item.notes,
              'muted'
            )
          );
        }

        const transitions =

          item.status === 'pending'

            ? [
                ['confirmed','Confirm'],
                ['cancelled','Cancel']
              ]

            : item.status === 'confirmed'

              ? [
                  ['completed','Complete'],
                  ['cancelled','Cancel'],
                  ['no_show','No-show']
                ]

              : [];

        for (
          const [status, label] of transitions
        ) {

          actions.append(
            action(
              label,
              () => {

                if (
                  confirm(
                    'Change this appointment to ' +
                    status + '?'
                  )
                ) {

                  mutate({
                    action:'updateAppointmentStatus',
                    id:item.id,
                    status
                  });
                }
              }
            )
          );
        }
      }

      card.append(actions);

      list.append(card);
    }
  }

  function render() {

    const [start, end] = range();

    const board = by('calBoard');

    board.replaceChildren();

    board.classList.toggle(
      'day-view',
      view === 'day'
    );

    by('calDate').value = selected;

    by('calRange').textContent =

      (
        view === 'month'

          ? new Intl.DateTimeFormat(
              'en-CA',
              {
                month:'long',
                year:'numeric',
                timeZone:'UTC'
              }
            ).format(dateUTC(selected))

          : start +
            ' – ' +
            addDays(end, -1)
      ) +

      ' · ' + zone();

    for (
      const b of page.querySelectorAll(
        '[data-cal-view]'
      )
    ) {

      b.className =

        b.dataset.calView === view

          ? 'primary'

          : 'secondary';
    }

    if (view !== 'day') {

      for (
        const name of [
          'Mon','Tue','Wed','Thu',
          'Fri','Sat','Sun'
        ]
      ) {

        board.append(
          element(
            'div',
            name,
            'cal-heading'
          )
        );
      }
    }

    for (
      let key = start;
      key < end;
      key = addDays(key, 1)
    ) {

      const items = entriesFor(key);

      const b = action(
        '',

        () => {

          focusDay = key;

          render();
        },

        'cal-day' +

        (key === focusDay
          ? ' selected'
          : '') +

        (
          view === 'month' &&
          key.slice(0, 7) !== selected.slice(0, 7)

            ? ' outside'

            : ''
        )
      );

      b.setAttribute(
        'aria-label',

        key +
        ', ' +
        items.length +
        ' entries'
      );

      b.append(
        element(
          'strong',
          key.slice(-2)
        )
      );

      if (items.length) {

        b.append(
          element(
            'small',

            items.filter(
              x => x.kind === 'appointment'
            ).length + ' appt'
          )
        );
      }

      if (
        items.some(x => x.kind === 'block')
      ) {

        b.append(
          element(
            'small',
            'Blocked'
          )
        );
      }

      board.append(b);
    }

    renderList();
  }

  async function fetchRange() {

    const [start, end] = range();

    const query = '?' +
      new URLSearchParams({

        start:wallToISO(
          start + 'T00:00'
        ),

        end:wallToISO(
          end + 'T00:00'
        )
      });

    const d = await api(null, query);

    if (d.settings.timezone !== zone()) {

      settings = d.settings;

      fillSettings();

      throw Error(
        'Business timezone changed. ' +
        'Refresh Calendar to continue.'
      );
    }

    settings = d.settings;

    appointments = d.appointments || [];

    blocks = d.blocks || [];

    loaded = true;

    render();
  }

  async function load(reset = false) {

    if (busy) return;

    lock(true);

    setStatus('Loading calendar…');

    try {

      if (!settings || reset) {

        const d = await api();

        settings = d.settings;

        fillSettings();
      }

      if (!selected) {

        selected = dayKey(
          Date.now(),
          zone()
        );

        focusDay = selected;
      }

      await fetchRange();

      setStatus(
        'Calendar loaded.',
        'good'
      );

    } catch (e) {

      loaded = false;

      by('calBoard').replaceChildren();

      by('calList').replaceChildren();

      setStatus(
        e.message,
        'error'
      );

    } finally {

      lock(false);
    }
  }

  async function mutate(payload, onSaved) {

    if (busy || !loaded) return;

    lock(true);

    setStatus(
      'Saving calendar changes…'
    );

    let saved = false;

    try {

      const d = await api(payload);

      saved = true;

      if (onSaved) {

        onSaved(d);
      }

      if (d.settings) {

        settings = d.settings;

        fillSettings();
      }

      await fetchRange();

      setStatus(
        d.message || 'Calendar updated.',
        'good'
      );

    } catch (e) {

      if (saved) {

        loaded = false;

        setStatus(
          'Change accepted, but refresh failed: ' +
          e.message,
          'error'
        );

      } else {

        setStatus(
          e.message,
          'error'
        );
      }

    } finally {

      lock(false);
    }
  }

  function changeDate(key) {

    if (busy || !key) return;

    selected = key;

    focusDay = key;

    load();
  }

  navButton.onclick = () => {

    if (
      document.body.classList.contains(
        'auth-checking'
      )
    ) return;

    document.querySelectorAll(
      '.page'
    ).forEach(s => {

      s.classList.toggle(
        'active',
        s === page
      );
    });

    nav.querySelectorAll(
      'button'
    ).forEach(b => {

      b.classList.toggle(
        'active',
        b === navButton
      );
    });

    by('pageTitle').textContent =
      'Calendar';

    load(!settings || !loaded);
  };

  by('calRefresh').onclick =
    () => load(true);

  by('calToday').onclick =
    () => changeDate(
      dayKey(Date.now(), zone())
    );

  by('calDate').onchange =
    e => changeDate(e.target.value);

  by('calPrev').onclick =
    () => changeDate(

      view === 'month'

        ? addMonths(selected, -1)

        : addDays(
            selected,
            view === 'week' ? -7 : -1
          )
    );

  by('calNext').onclick =
    () => changeDate(

      view === 'month'

        ? addMonths(selected, 1)

        : addDays(
            selected,
            view === 'week' ? 7 : 1
          )
    );

  for (
    const b of page.querySelectorAll(
      '[data-cal-view]'
    )
  ) {

    b.onclick = () => {

      view = b.dataset.calView;

      focusDay = selected;

      load();
    };
  }

  function times(start, end) {

    const a = wallToISO(
      by(start).value
    );

    const b = wallToISO(
      by(end).value
    );

    if (Date.parse(b) <= Date.parse(a)) {

      throw Error(
        'End time must be after start time.'
      );
    }

    return {
      start_at:a,
      end_at:b
    };
  }

  by('calAppointmentForm').onsubmit =
    e => {

      e.preventDefault();

      try {

        const t = times(
          'calStart',
          'calEnd'
        );

        if (
          Date.parse(t.start_at) < Date.now()
        ) {

          throw Error(
            'Choose a future appointment.'
          );
        }

        mutate(
          {
            action:'createAppointment',

            customer_name:
              by('calName').value.trim(),

            customer_email:
              by('calEmail').value.trim(),

            customer_phone:
              by('calPhone').value.trim(),

            service:
              by('calService').value.trim(),

            notes:
              by('calNotes').value.trim(),

            ...t
          },

          () => {

            e.target.reset();

            selected = dayKey(
              Date.parse(t.start_at),
              zone()
            );

            focusDay = selected;
          }
        );

      } catch (err) {

        setStatus(
          err.message,
          'error'
        );
      }
    };

  by('calBlockForm').onsubmit =
    e => {

      e.preventDefault();

      try {

        const t = times(
          'calBlockStart',
          'calBlockEnd'
        );

        mutate(
          {
            action:'createBlock',

            title:
              by('calBlockTitle').value.trim(),

            ...t
          },

          () => {

            e.target.reset();

            selected = dayKey(
              Date.parse(t.start_at),
              zone()
            );

            focusDay = selected;
          }
        );

      } catch (err) {

        setStatus(
          err.message,
          'error'
        );
      }
    };

  by('calSettingsForm').onsubmit =
    e => {

      e.preventDefault();

      try {

        const tz =
          by('calZone').value.trim();

        dateFmt(tz).format(new Date());

        const hours = {};

        for (const day of days) {

          const value =
            by('calHours-' + day).value.trim();

          hours[day] = value

            ? value.split(',').map(s => {

                const m = s.trim().match(
                  /^([01]\d|2[0-3]):([0-5]\d)\s*-\s*([01]\d|2[0-3]):([0-5]\d)$/
                );

                if (!m) {

                  throw Error(
                    'Invalid working hours for ' +
                    day
                  );
                }

                return {
                  start:m[1] + ':' + m[2],
                  end:m[3] + ':' + m[4]
                };
              })

            : [];

          let previous = '';

          for (const p of hours[day]) {

            if (
              p.end <= p.start ||

              (
                previous &&
                p.start < previous
              )
            ) {

              throw Error(
                'Working periods must be ' +
                'ordered and non-overlapping: ' +
                day
              );
            }

            previous = p.end;
          }
        }

        mutate({

          action:'saveSettings',

          timezone:tz,

          booking_enabled:
            by('calEnabled').checked ? 1 : 0,

          appointment_duration_minutes:
            Number(by('calDuration').value),

          buffer_minutes:
            Number(by('calBuffer').value),

          minimum_notice_minutes:
            Number(by('calNotice').value),

          maximum_booking_days:
            Number(by('calMaxDays').value),

          working_hours:hours
        });

      } catch (err) {

        setStatus(
          err.message,
          'error'
        );
      }
    };

  lock(false);

})();
