/**
 * Calendar event domain logic, shared by the REST API (api/calendar.js) and conversational scheduling
 * (api/talk.js) so both enforce identical rules.
 *
 * EXTRACTED from amberone-site functions/api/calendar.js @ c222800: attendee parsing, sharing checks,
 * owner-only edits, the event -> reminder link and shared-event notifications are the original logic
 * moved out of the request handlers. NEW here: recurrence expansion on read, `recurrence_until`,
 * per-event `timezone`, and persisted `remind_minutes` so repeating events keep reminding.
 */
import { createNotification, nowIso, uid, writeAudit } from "./core.js";
import { userIsTeamMember } from "./team-gate.js";
import { RECURRENCE_KINDS, expandOccurrences, isValidTimeZone, nextOccurrence, zonedToUtc } from "./recurrence.js";

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function parseAttendees(value) {
  if (!value) return [];
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        if (typeof item === "string") return { name: item.trim(), email: null };
        const name = String(item?.name || item?.email || "").trim();
        const email = item?.email ? String(item.email).trim().toLowerCase() : null;
        return name || email ? { name: name || email, email } : null;
      })
      .filter(Boolean)
      .slice(0, 40);
  }
  return String(value)
    .split(/[,;\n]/)
    .map((part) => part.trim())
    .filter(Boolean)
    .slice(0, 40)
    .map((name) => ({ name, email: null }));
}

/** Returns a recurrence keyword or null. Unknown values are ignored, as in AmberOne. */
export function normalizeRecurrence(raw) {
  const v = String(raw || "").trim().toLowerCase();
  return RECURRENCE_KINDS.has(v) ? v : null;
}

function normalizeTimezone(tz) {
  return isValidTimeZone(tz) ? tz : null;
}

/**
 * Every timestamp is stored as a UTC ISO-8601 instant (`2027-03-01T18:00:00.000Z`) because the SQL compares them as
 * strings; a raw "…-08:00" or date-only value would sort wrongly. Throws 400 for something that is not a date-time.
 */
export function toIsoInstant(value, field = "timestamp") {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new HttpError(400, `${field} must be a valid date-time`);
  return new Date(ms).toISOString();
}

/** Like toIsoInstant, but empty means "none" (null). */
function optionalIsoInstant(value, field) {
  return value === undefined || value === null || value === "" ? null : toIsoInstant(value, field);
}

/**
 * `recurrence_until` is inclusive. A date-only value ("2027-03-03") means the whole of that day, so it becomes the last
 * millisecond of that day in the event's timezone (UTC when it has none). A full date-time is taken exactly.
 */
function normalizeUntil(value, timeZone = null) {
  if (!value) return null;
  const text = String(value).trim();
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (dateOnly) {
    const [y, mo, d] = [Number(dateOnly[1]), Number(dateOnly[2]), Number(dateOnly[3])];
    if (!Number.isFinite(Date.parse(text))) return null;
    const next = new Date(Date.UTC(y, mo - 1, d + 1));
    const startOfNextDay = { y: next.getUTCFullYear(), mo: next.getUTCMonth() + 1, d: next.getUTCDate(), h: 0, mi: 0, s: 0 };
    const ms = timeZone ? zonedToUtc(startOfNextDay, timeZone) : Date.UTC(startOfNextDay.y, startOfNextDay.mo - 1, startOfNextDay.d);
    return new Date(ms - 1).toISOString();
  }
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export async function loadEvent(db, id) {
  return db.prepare("SELECT * FROM calendar_events WHERE id = ?").bind(id).first();
}

export async function eventVisibleToUser(db, user, event) {
  if (!event) return false;
  if (event.user_id === user.id) return true;
  if (event.visibility === "shared" && event.team_id) return userIsTeamMember(db, user.id, event.team_id);
  return false;
}

async function resolveShareTeam(db, user, requestedTeamId) {
  if (requestedTeamId) {
    if (!(await userIsTeamMember(db, user.id, requestedTeamId))) throw new HttpError(403, "Not a member of that team");
    return requestedTeamId;
  }
  const teams = await db
    .prepare(
      "SELECT t.id FROM teams t JOIN team_members tm ON tm.team_id = t.id WHERE tm.user_id = ? AND tm.status = 'active' ORDER BY tm.created_at ASC, t.id ASC LIMIT 2",
    )
    .bind(user.id)
    .all();
  const rows = teams.results || [];
  if (!rows.length) throw new HttpError(400, "Create or join a family before sharing a calendar event");
  // Never guess which family a private event is shared with: a person in several families must say which.
  if (rows.length > 1) throw new HttpError(400, "You belong to more than one family; choose which one with team_id");
  return rows[0].id;
}

/** Creates/updates the pending reminder linked to an event. Returns its id, or null when no reminder applies. */
export async function syncEventReminder(db, user, event, remindMinutes, { afterOccurrenceMs = null } = {}) {
  const minutes = Number(remindMinutes);
  if (remindMinutes === null || remindMinutes === undefined || remindMinutes === "" || !Number.isFinite(minutes) || minutes < 0) return null;
  const startMs = Date.parse(event.starts_at);
  if (!Number.isFinite(startMs)) return null;
  // A repeating event reminds for its next occurrence, not for a start date in the past.
  let occurrenceStart = startMs;
  if (event.recurrence && (afterOccurrenceMs !== null || startMs - minutes * 60_000 < Date.now())) {
    const next = nextOccurrence(event, afterOccurrenceMs !== null ? afterOccurrenceMs : Date.now() + minutes * 60_000 - 1);
    if (!next) return null; // series ended
    occurrenceStart = Date.parse(next.starts_at);
  }
  const dueAt = new Date(occurrenceStart - minutes * 60_000).toISOString();
  const title = `Upcoming: ${event.title}`;
  const body = event.description || event.location || null;
  const ts = nowIso();
  const existing = await db
    .prepare("SELECT id FROM reminders WHERE user_id = ? AND calendar_event_id = ? AND status = 'pending' LIMIT 1")
    .bind(user.id, event.id)
    .first();
  if (existing) {
    await db
      .prepare("UPDATE reminders SET title = ?, body = ?, due_at = ?, updated_at = ? WHERE id = ? AND user_id = ?")
      .bind(title, body, dueAt, ts, existing.id, user.id)
      .run();
    return existing.id;
  }
  const id = uid("rem");
  await db
    .prepare(
      `INSERT INTO reminders (id, user_id, title, body, due_at, status, channel, notify_email, calendar_event_id, sent_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'pending', 'app', NULL, ?, NULL, ?, ?)`,
    )
    .bind(id, user.id, title, body, dueAt, event.id, ts, ts)
    .run();
  return id;
}

/**
 * Events visible to `user` that have an occurrence in [from, to]: their own plus shared events of
 * families they actively belong to. Repeating events are expanded into occurrences.
 */
export async function listEvents(db, user, { from, to, limit = 200, scope = null } = {}) {
  const fromRaw = from || new Date(Date.now() - 86_400_000).toISOString();
  const toRaw = to || new Date(Date.now() + 30 * 86_400_000).toISOString();
  const fromMs = Date.parse(fromRaw);
  const toMs = Date.parse(toRaw);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) throw new HttpError(400, "from and to must be valid date-times");
  // The SQL below compares text, so the bounds must be UTC ISO instants like the stored values.
  const fromIso = new Date(fromMs).toISOString();
  const toIso = new Date(toMs).toISOString();
  const cap = Math.min(500, Math.max(1, Number(limit) || 200));
  const rows = await db
    .prepare(
      `SELECT e.id, e.user_id, e.title, e.description, e.location, e.starts_at, e.ends_at, e.all_day,
              e.recurrence, e.recurrence_until, e.timezone, e.remind_minutes, e.attendees, e.visibility, e.team_id,
              e.external_id, e.external_source, e.created_at, e.updated_at
       FROM calendar_events e
       WHERE (
           (e.recurrence IS NULL AND e.starts_at >= ? AND e.starts_at <= ?)
           OR (e.recurrence IS NOT NULL AND e.starts_at <= ? AND (e.recurrence_until IS NULL OR e.recurrence_until >= ?))
         )
         AND (
           e.user_id = ?
           OR (
             COALESCE(e.visibility, 'private') = 'shared'
             AND e.team_id IS NOT NULL
             AND EXISTS (
               SELECT 1 FROM team_members tm
               WHERE tm.team_id = e.team_id AND tm.user_id = ? AND tm.status = 'active'
             )
           )
         )
       ORDER BY e.starts_at ASC
       LIMIT 2000`,
    )
    .bind(fromIso, toIso, toIso, fromIso, user.id, user.id)
    .all();
  let events = [];
  for (const row of rows.results || []) events.push(...expandOccurrences(row, fromMs, toMs, { max: cap }));
  if (scope === "shared") events = events.filter((e) => e.visibility === "shared");
  else if (scope === "mine") events = events.filter((e) => e.user_id === user.id);
  events.sort((a, b) => a.starts_at.localeCompare(b.starts_at));
  return { events: events.slice(0, cap), range: { from: fromIso, to: toIso } };
}

export async function createEvent(db, user, body) {
  const title = String(body.title || "").trim();
  const startsAt = body.starts_at || body.startsAt;
  if (!title || !startsAt) throw new HttpError(400, "title and starts_at are required");
  const startIso = toIsoInstant(startsAt, "starts_at");
  const endIso = optionalIsoInstant(body.ends_at || body.endsAt, "ends_at");
  const timezone = normalizeTimezone(body.timezone);

  const visibility = body.visibility === "shared" ? "shared" : "private";
  const teamId = visibility === "shared" ? await resolveShareTeam(db, user, body.team_id || body.teamId || null) : null;
  const recurrence = normalizeRecurrence(body.recurrence);
  const attendees = parseAttendees(body.attendees || body.people);
  const remind = "remind_minutes" in body ? body.remind_minutes : body.remindMinutes;
  const remindMinutes = remind === undefined || remind === null || remind === "" || !Number.isFinite(Number(remind)) || Number(remind) < 0 ? null : Math.floor(Number(remind));
  const id = uid("evt");
  const ts = nowIso();
  await db
    .prepare(
      `INSERT INTO calendar_events (id, user_id, title, description, location, starts_at, ends_at, all_day, recurrence, recurrence_until, timezone, remind_minutes, attendees, visibility, team_id, external_id, external_source, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
    )
    .bind(
      id,
      user.id,
      title.slice(0, 200),
      body.description || null,
      body.location || null,
      startIso,
      endIso,
      body.all_day || body.allDay ? 1 : 0,
      recurrence,
      recurrence ? normalizeUntil(body.recurrence_until || body.recurrenceUntil, timezone) : null,
      timezone,
      remindMinutes,
      attendees.length ? JSON.stringify(attendees) : null,
      visibility,
      teamId,
      ts,
      ts,
    )
    .run();

  const event = await loadEvent(db, id);
  const reminderId = await syncEventReminder(db, user, event, remindMinutes);
  if (visibility === "shared" && teamId) {
    const members = await db
      .prepare("SELECT user_id FROM team_members WHERE team_id = ? AND status = 'active' AND user_id IS NOT NULL AND user_id != ?")
      .bind(teamId, user.id)
      .all();
    for (const member of members.results || []) {
      await createNotification(db, { userId: member.user_id, kind: "calendar", title: `Shared event: ${event.title}`, body: event.starts_at, href: "/app" });
    }
  }
  await writeAudit(db, { userId: user.id, action: "calendar_event.create", resourceType: "calendar_event", resourceId: id, meta: body._via ? { via: body._via } : null });
  return { event, reminderId };
}

export async function updateEvent(db, user, body) {
  const id = String(body.id || "");
  if (!id) throw new HttpError(400, "id is required");
  const existing = await loadEvent(db, id);
  if (!existing || !(await eventVisibleToUser(db, user, existing))) throw new HttpError(404, "Event not found");
  if (existing.user_id !== user.id) throw new HttpError(403, "Only the event owner can edit this event");
  if (existing.external_source) throw new HttpError(409, "This event is synced from Google Calendar; edit it there");

  let visibility = existing.visibility || "private";
  if (body.visibility !== undefined) visibility = body.visibility === "shared" ? "shared" : "private";
  let teamId = null;
  if (visibility === "shared") teamId = await resolveShareTeam(db, user, body.team_id || body.teamId || existing.team_id || null);

  const startsAt = toIsoInstant(body.starts_at || body.startsAt || existing.starts_at, "starts_at");
  const timezone = body.timezone !== undefined ? normalizeTimezone(body.timezone) : existing.timezone;
  const endsRaw = body.ends_at !== undefined ? body.ends_at : body.endsAt !== undefined ? body.endsAt : undefined;
  const recurrence = body.recurrence !== undefined ? normalizeRecurrence(body.recurrence) : existing.recurrence;
  const remindRaw = "remind_minutes" in body ? body.remind_minutes : "remindMinutes" in body ? body.remindMinutes : undefined;
  const remindMinutes =
    remindRaw === undefined ? existing.remind_minutes : remindRaw === null || remindRaw === "" || !Number.isFinite(Number(remindRaw)) || Number(remindRaw) < 0 ? null : Math.floor(Number(remindRaw));
  const next = {
    title: body.title !== undefined ? String(body.title).slice(0, 200) : existing.title,
    description: body.description !== undefined ? body.description : existing.description,
    location: body.location !== undefined ? body.location : existing.location,
    starts_at: startsAt,
    ends_at: endsRaw !== undefined ? optionalIsoInstant(endsRaw, "ends_at") : existing.ends_at ? optionalIsoInstant(existing.ends_at, "ends_at") : null,
    all_day: body.all_day !== undefined ? (body.all_day ? 1 : 0) : body.allDay !== undefined ? (body.allDay ? 1 : 0) : existing.all_day,
    recurrence,
    recurrence_until: !recurrence ? null : body.recurrence_until !== undefined ? normalizeUntil(body.recurrence_until, timezone) : existing.recurrence_until,
    timezone,
    remind_minutes: remindMinutes,
    attendees: body.attendees !== undefined || body.people !== undefined ? JSON.stringify(parseAttendees(body.attendees || body.people)) : existing.attendees,
    visibility,
    team_id: teamId,
  };
  await db
    .prepare(
      `UPDATE calendar_events SET title = ?, description = ?, location = ?, starts_at = ?, ends_at = ?, all_day = ?, recurrence = ?, recurrence_until = ?, timezone = ?, remind_minutes = ?, attendees = ?, visibility = ?, team_id = ?, updated_at = ?
       WHERE id = ? AND user_id = ?`,
    )
    .bind(next.title, next.description, next.location, next.starts_at, next.ends_at, next.all_day, next.recurrence, next.recurrence_until, next.timezone, next.remind_minutes, next.attendees, next.visibility, next.team_id, nowIso(), id, user.id)
    .run();

  const event = await loadEvent(db, id);
  if (remindMinutes === null) {
    await db.prepare("DELETE FROM reminders WHERE calendar_event_id = ? AND user_id = ? AND status = 'pending'").bind(id, user.id).run();
  } else {
    // Keep the pending reminder in step with whatever changed (title, description, location, timezone, repeat end ...),
    // but never create one for an event whose reminder already fired unless the time or lead time itself changed.
    const pending = await db
      .prepare("SELECT 1 AS ok FROM reminders WHERE calendar_event_id = ? AND user_id = ? AND status = 'pending' LIMIT 1")
      .bind(id, user.id)
      .first();
    if (pending || remindRaw !== undefined || body.starts_at || body.startsAt || body.recurrence !== undefined) {
      const reminderId = await syncEventReminder(db, user, event, remindMinutes);
      // The series now ends before its next occurrence: nothing is left to remind about.
      if (!reminderId) await db.prepare("DELETE FROM reminders WHERE calendar_event_id = ? AND user_id = ? AND status = 'pending'").bind(id, user.id).run();
    }
  }
  await writeAudit(db, { userId: user.id, action: "calendar_event.update", resourceType: "calendar_event", resourceId: id, meta: body._via ? { via: body._via } : null });
  return { event };
}

export async function deleteEvent(db, user, id, { via = null } = {}) {
  if (!id) throw new HttpError(400, "id query parameter required");
  const existing = await loadEvent(db, id);
  if (!existing || existing.user_id !== user.id) throw new HttpError(404, "Event not found");
  await db.prepare("DELETE FROM calendar_events WHERE id = ? AND user_id = ?").bind(id, user.id).run();
  await db.prepare("DELETE FROM reminders WHERE calendar_event_id = ? AND user_id = ? AND status = 'pending'").bind(id, user.id).run();
  await writeAudit(db, { userId: user.id, action: "calendar_event.delete", resourceType: "calendar_event", resourceId: id, meta: via ? { via } : null });
  return { ok: true };
}
