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
import { RECURRENCE_KINDS, expandOccurrences, isValidTimeZone, nextOccurrence } from "./recurrence.js";
import { normalizeLegacyTimestamp } from "./timestamps.js";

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
 * strings; a raw "…-08:00" or date-only value would sort wrongly. Uses the strict normaliser shared with the migration
 * (timestamps.js), not Date.parse: impossible dates ("2027-02-30"), bare numbers ("1") and out-of-range years are 400s
 * instead of being rolled over or guessed. A value with no offset is read in `timeZone` (the event's own timezone), or
 * as UTC when there is none. Throws 400 for something that is not a date-time.
 */
export function toIsoInstant(value, field = "timestamp", { timeZone = null } = {}) {
  const { iso } = normalizeLegacyTimestamp(value, { timeZone });
  if (!iso) throw new HttpError(400, `${field} must be a valid date-time`);
  return iso;
}

/** A bare date on an event that has a zone means that date's midnight on the event's own clock, not UTC midnight. */
export function localMidnight(value, timeZone) {
  return isValidTimeZone(timeZone) && typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value.trim()) ? `${value.trim()}T00:00:00` : value;
}

/** Like toIsoInstant, but empty means "none" (null). */
function optionalIsoInstant(value, field, opts) {
  return value === undefined || value === null || value === "" ? null : toIsoInstant(value, field, opts);
}

/** A stored value, normalised if it is a readable date-time, otherwise kept as is: editing other fields must not fail on it. */
function keepStored(value, timeZone) {
  if (value === null || value === undefined || value === "") return null;
  return normalizeLegacyTimestamp(value, { timeZone }).iso ?? value;
}

/** `recurrence_until` is a date or date-time; a bare date means the end of that day in the event's timezone. Empty is none; junk is a 400. */
function strictUntil(value, timeZone) {
  if (value === undefined || value === null || value === "") return null;
  const { iso } = normalizeLegacyTimestamp(value, { timeZone, dateOnly: "end_of_day" });
  if (!iso) throw new HttpError(400, "recurrence_until must be a valid date");
  return iso;
}

export const MAX_TITLE_LENGTH = 300;
export const MAX_DESCRIPTION_LENGTH = 10_000;
export const MAX_LOCATION_LENGTH = 500;

/** A free-text field: absent/null/"" mean none; anything but a string is a 400, and so is a string over `max`. */
function textField(value, field, max) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw new HttpError(400, `${field} must be text`);
  if (value.length > max) throw new HttpError(400, `${field} must be at most ${max} characters`);
  return value;
}

/** A title that is being changed must still be a real one, as on create: empty, blank or null is a 400, never "keep the old". */
function requiredTitle(value) {
  const title = titleField(value);
  if (!title) throw new HttpError(400, "title must not be empty");
  return title;
}

function titleField(value) {
  if (value !== undefined && value !== null && typeof value !== "string") throw new HttpError(400, "title must be text");
  const title = String(value ?? "").trim();
  if (title.length > MAX_TITLE_LENGTH) throw new HttpError(400, `title must be at most ${MAX_TITLE_LENGTH} characters`);
  return title;
}

/** A repeating event cannot stop repeating before its first occurrence: such a series has no occurrence and is never listed. */
function checkUntil(startIso, untilIso) {
  const s = Date.parse(startIso);
  const u = Date.parse(untilIso);
  if (Number.isFinite(s) && Number.isFinite(u) && u < s) throw new HttpError(400, "recurrence_until must not be before starts_at");
}

/** An event cannot end before it starts (equal is fine). Compared only when both are readable instants. */
function checkOrder(startIso, endIso) {
  const s = Date.parse(startIso);
  const e = Date.parse(endIso);
  if (Number.isFinite(s) && Number.isFinite(e) && e < s) throw new HttpError(400, "ends_at must not be before starts_at");
}

export const MAX_REMIND_MINUTES = 40_320; // four weeks

/**
 * Lead time in minutes. `undefined` means "not supplied", null/"" mean "no reminder"; anything else must be an integer
 * (a number or a digit string) from 0 to MAX_REMIND_MINUTES, otherwise 400. Validated BEFORE anything is inserted.
 */
export function parseRemindMinutes(raw) {
  if (raw === undefined) return undefined;
  if (raw === null || raw === "") return null;
  const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\d{1,6}$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (!Number.isInteger(n) || n < 0 || n > MAX_REMIND_MINUTES) throw new HttpError(400, `remind_minutes must be a whole number from 0 to ${MAX_REMIND_MINUTES}`);
  return n;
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

// Two index-friendly legs instead of one OR over the whole table: (1) the customer's own events (idx_calendar_events_starts),
// (2) other people's shared events of families the customer actively belongs to (idx_calendar_events_team). A single
// `user_id = ? OR EXISTS (...)` predicate made SQLite scan every customer's events on every list request. The unary `+` in the
// second leg stops SQLite splitting the time window into an OR of full scans, so it searches idx_calendar_events_team instead.
const LIST_COLUMNS = `e.id, e.user_id, e.title, e.description, e.location, e.starts_at, e.ends_at, e.all_day,
            e.recurrence, e.recurrence_until, e.timezone, e.remind_minutes, e.attendees, e.visibility, e.team_id,
            e.external_id, e.external_source, e.created_at, e.updated_at`;
const inWindow = (col = "") => `(
         (${col}e.recurrence IS NULL AND ${col}e.starts_at >= ? AND ${col}e.starts_at <= ?)
         OR (${col}e.recurrence IS NOT NULL AND ${col}e.starts_at <= ? AND (${col}e.recurrence_until IS NULL OR ${col}e.recurrence_until >= ?))
       )`;
/** The list query (exported so scripts/preflight.mjs can EXPLAIN the real statement). Binds: user, from, to, to, from, user, user, from, to, to, from. */
export const LIST_EVENTS_SQL = `SELECT ${LIST_COLUMNS}
       FROM calendar_events e
       WHERE e.user_id = ? AND ${inWindow()}
       UNION ALL
       SELECT ${LIST_COLUMNS}
       FROM calendar_events e
       WHERE e.user_id <> ?
         AND COALESCE(e.visibility, 'private') = 'shared'
         AND e.team_id IN (SELECT tm.team_id FROM team_members tm WHERE tm.user_id = ? AND tm.status = 'active')
         AND ${inWindow("+")}
       ORDER BY starts_at ASC, id ASC
       LIMIT 2000`;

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
    .prepare(LIST_EVENTS_SQL)
    .bind(user.id, fromIso, toIso, toIso, fromIso, user.id, user.id, fromIso, toIso, toIso, fromIso)
    .all();
  let events = [];
  for (const row of rows.results || []) events.push(...expandOccurrences(row, fromMs, toMs, { max: cap }));
  if (scope === "shared") events = events.filter((e) => e.visibility === "shared");
  else if (scope === "mine") events = events.filter((e) => e.user_id === user.id);
  events.sort((a, b) => a.starts_at.localeCompare(b.starts_at));
  // Migrated rows whose time could not be read have a NULL start and never match the window; list the customer's own so
  // the UI can offer to give them a date.
  const undated = await db
    .prepare("SELECT id, title FROM calendar_events WHERE user_id = ? AND starts_at IS NULL ORDER BY created_at ASC, id ASC LIMIT 50")
    .bind(user.id)
    .all();
  return { events: events.slice(0, cap), range: { from: fromIso, to: toIso }, needs_date: undated.results || [] };
}

export async function createEvent(db, user, body) {
  const title = titleField(body.title);
  const startsAt = body.starts_at || body.startsAt;
  if (!title || !startsAt) throw new HttpError(400, "title and starts_at are required");
  const description = textField(body.description, "description", MAX_DESCRIPTION_LENGTH);
  const location = textField(body.location, "location", MAX_LOCATION_LENGTH);
  // Everything is validated before the first write: a rejected request must leave nothing behind.
  const timezone = normalizeTimezone(body.timezone);
  const startIso = toIsoInstant(localMidnight(startsAt, timezone), "starts_at", { timeZone: timezone });
  const endIso = optionalIsoInstant(localMidnight(body.ends_at || body.endsAt, timezone), "ends_at", { timeZone: timezone });
  checkOrder(startIso, endIso);
  const remindMinutes = parseRemindMinutes("remind_minutes" in body ? body.remind_minutes : body.remindMinutes) ?? null;
  const recurrence = normalizeRecurrence(body.recurrence);
  const untilIso = strictUntil(body.recurrence_until ?? body.recurrenceUntil, timezone);
  if (recurrence) checkUntil(startIso, untilIso);

  const visibility = body.visibility === "shared" ? "shared" : "private";
  const teamId = visibility === "shared" ? await resolveShareTeam(db, user, body.team_id || body.teamId || null) : null;
  const attendees = parseAttendees(body.attendees || body.people);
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
      title,
      description,
      location,
      startIso,
      endIso,
      body.all_day || body.allDay ? 1 : 0,
      recurrence,
      recurrence ? untilIso : null,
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

  // An empty or null timezone clears it; anything that is not text, or not a real zone, is a 400 rather than silently lost.
  let timezone = existing.timezone;
  if (body.timezone !== undefined) {
    if (body.timezone !== null && typeof body.timezone !== "string") throw new HttpError(400, "timezone must be text");
    const tzText = String(body.timezone ?? "").trim();
    if (tzText && !isValidTimeZone(tzText)) throw new HttpError(400, "timezone must be a valid IANA time zone");
    timezone = tzText || null;
  }
  // A migrated row whose time could not be read has a NULL start. Editing anything else must still work (so the owner
  // can rename it or clear its reminder); the start stays NULL until a real one is supplied.
  const startsRaw = body.starts_at || body.startsAt;
  const startsAt = startsRaw ? toIsoInstant(localMidnight(startsRaw, timezone), "starts_at", { timeZone: timezone }) : keepStored(existing.starts_at, null);
  const endsRaw = body.ends_at !== undefined ? body.ends_at : body.endsAt !== undefined ? body.endsAt : undefined;
  const recurrence = body.recurrence !== undefined ? normalizeRecurrence(body.recurrence) : existing.recurrence;
  const remindRaw = "remind_minutes" in body ? body.remind_minutes : "remindMinutes" in body ? body.remindMinutes : undefined;
  const parsedRemind = parseRemindMinutes(remindRaw);
  const remindMinutes = parsedRemind === undefined ? existing.remind_minutes : parsedRemind;
  const untilIso = !recurrence ? null : body.recurrence_until !== undefined ? strictUntil(body.recurrence_until, timezone) : existing.recurrence_until;
  let nextEnd = endsRaw !== undefined ? optionalIsoInstant(localMidnight(endsRaw, timezone), "ends_at", { timeZone: timezone }) : keepStored(existing.ends_at, null);
  // Moving the start without naming a new end keeps the event's length (otherwise the old end could fall before the new start).
  if (startsRaw && endsRaw === undefined && nextEnd) {
    const oldStart = Date.parse(existing.starts_at);
    const oldEnd = Date.parse(existing.ends_at);
    const newStart = Date.parse(startsAt);
    if (Number.isFinite(oldStart) && Number.isFinite(oldEnd) && oldEnd >= oldStart && Number.isFinite(newStart)) nextEnd = new Date(newStart + (oldEnd - oldStart)).toISOString();
  }
  // Only when the request touches the start or the end: a legacy row whose stored times are already inverted can still be renamed.
  if (startsRaw || endsRaw !== undefined) checkOrder(startsAt, nextEnd);
  // Likewise only when the request touches the start or the repeat: an untouched legacy row can still be renamed.
  if (recurrence && (startsRaw || body.recurrence !== undefined || body.recurrence_until !== undefined)) checkUntil(startsAt, untilIso);
  const next = {
    title: body.title !== undefined ? requiredTitle(body.title) : existing.title,
    description: body.description !== undefined ? textField(body.description, "description", MAX_DESCRIPTION_LENGTH) : existing.description,
    location: body.location !== undefined ? textField(body.location, "location", MAX_LOCATION_LENGTH) : existing.location,
    starts_at: startsAt,
    ends_at: nextEnd,
    all_day: body.all_day !== undefined ? (body.all_day ? 1 : 0) : body.allDay !== undefined ? (body.allDay ? 1 : 0) : existing.all_day,
    recurrence,
    recurrence_until: untilIso,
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
  // The pending reminder goes first: deleting the event clears reminders.calendar_event_id (ON DELETE SET NULL), after
  // which the reminder could no longer be found and would still fire for an event that is gone.
  const statements = [
    db.prepare("DELETE FROM reminders WHERE calendar_event_id = ? AND user_id = ? AND status = 'pending'").bind(id, user.id),
    db.prepare("DELETE FROM calendar_events WHERE id = ? AND user_id = ?").bind(id, user.id),
  ];
  if (typeof db.batch === "function") await db.batch(statements);
  else for (const statement of statements) await statement.run();
  await writeAudit(db, { userId: user.id, action: "calendar_event.delete", resourceType: "calendar_event", resourceId: id, meta: via ? { via } : null });
  return { ok: true };
}
