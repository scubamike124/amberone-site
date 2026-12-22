/**
 * Due-date rules shared by the projects API and the daily briefing.
 *
 * Writes are strict (parseWhen); reads tolerate legacy rows, so due ranges are computed here in JS with
 * ONE rule (dueMs) rather than by SQL string comparison, which mis-orders raw formats such as
 * "12/25/2030" or "2026-12-23 23:00:00".
 */

export const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
// Date-only, or date-time ("T" or space) with optional seconds/fraction and optional Z / ±hh:mm offset.
const STRICT_WHEN = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/i;

/** Max rows read per user for each due lookup (bounded; deterministic order). Hitting it is reported as `truncated`. */
export const DUE_SCAN_LIMIT = 500;

const DAY_MS = 86400000;

function validDateOnly(text) {
  const d = new Date(`${text}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === text;
}

/**
 * Epoch ms of a value that has the strict ISO shape, or null when it cannot be read: an impossible calendar
 * date ("2026-02-30"), an unparsable time, or a year outside 0000-9999 once the offset is applied (which
 * would print as a non-canonical "+010000-..." string). Date-only values read as midnight UTC; a date-time
 * with no offset is read as UTC.
 */
function strictMs(text) {
  if (!STRICT_WHEN.test(text) || !validDateOnly(text.slice(0, 10))) return null;
  let iso;
  if (DATE_ONLY.test(text)) iso = `${text}T00:00:00.000Z`;
  else {
    iso = text.replace(" ", "T");
    if (!/(?:Z|[+-]\d{2}:\d{2})$/i.test(iso)) iso += "Z";
  }
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  return /^\d{4}-/.test(new Date(t).toISOString()) ? t : null;
}

/**
 * A date/time the API accepts. Empty/null clears. Only ISO-8601 shapes are accepted (no V8-lenient
 * "5", "task 5" or "2026"). Stored in exactly two canonical forms: date-only "YYYY-MM-DD" (kept as is)
 * or a full UTC ISO string (toISOString()). A date-time with no offset is read as UTC.
 */
export function parseWhen(value) {
  if (value === null || value === undefined || value === "") return { ok: true, value: null };
  if (typeof value !== "string") return { ok: false };
  const text = value.trim();
  const t = strictMs(text);
  if (t === null) return { ok: false };
  return { ok: true, value: DATE_ONLY.test(text) ? text : new Date(t).toISOString() };
}

const MONTHS = new Map(
  ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"].flatMap((name, i) => [
    [name, i],
    [name.slice(0, 3), i],
    ...(name === "september" ? [["sept", i]] : []),
  ]),
);

/** End of the given UTC calendar day in epoch ms, or null when the day does not exist (Feb 30, month 13, year 0050). */
function endOfDay(year, month, day) {
  const d = new Date(Date.UTC(year, month, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month || d.getUTCDate() !== day) return null;
  return d.getTime() + DAY_MS - 1;
}

/**
 * Legacy shapes that read unambiguously and are still honoured on READ (they are never accepted on write):
 * US "12/25/2030" and "Dec 20, 2026" / "December 20 2026". Date-only, so due through the end of that UTC day.
 */
function legacyMs(text) {
  let m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text);
  if (m) return endOfDay(Number(m[3]), Number(m[1]) - 1, Number(m[2]));
  m = /^([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/.exec(text);
  if (m && MONTHS.has(m[1].toLowerCase())) return endOfDay(Number(m[3]), MONTHS.get(m[1].toLowerCase()), Number(m[2]));
  return null;
}

/**
 * When a stored due value falls due, in epoch ms, or null if it cannot be read.
 * The same strict ISO rule as parseWhen (so "5", "task 5" or "2026-02-30" are unreadable, not 2001 or
 * March 2), plus the few unambiguous legacy shapes above. Date-only values are due through the end of
 * that (UTC) day.
 */
export function dueMs(due) {
  if (due === null || due === undefined || due === "") return null;
  const text = String(due).trim();
  if (STRICT_WHEN.test(text)) {
    const t = strictMs(text);
    if (t === null) return null;
    return DATE_ONLY.test(text) ? t + DAY_MS - 1 : t;
  }
  return legacyMs(text);
}

export function isPastDue(due, now = Date.now()) {
  const t = dueMs(due);
  return t !== null && t < now;
}

// SQL shape test for a stored due value (SQLite GLOB has no quantifiers, so this is a close prefilter, and
// dueMs is the real check): ISO date or date-time made only of digits, T/space, ":", ".", "Z" and offsets, whose
// leading date is a real calendar date (date() normalises "2026-02-30" to a different string).
const STRICT_SQL = `(
  (t.due_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
   OR t.due_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9][Tt ][0-2][0-9]:[0-5][0-9]*')
  AND t.due_at NOT GLOB '*[^0-9TtZz:. +-]*'
  AND date(substr(t.due_at, 1, 10)) = substr(t.due_at, 1, 10)
)`;

/**
 * The user's open assigned tasks (active/on-hold projects, active membership) that are overdue or due
 * by `horizonMs`, earliest first, plus the ones whose stored due value cannot be read ("needs a valid
 * due date") so they are surfaced instead of vanishing.
 *
 * Nothing is hidden by the scan: rows whose due value is NOT a strict ISO date (legacy text, junk) are read
 * first, in their own bounded query, so they always reach the JS rule (dueMs); the strict rows are read
 * earliest first and only those that could fall due by the horizon (the leading date is compared as text,
 * with a day of slack for offsets). The result says when anything was cut off: `truncated` is true when
 * either list was capped or a scan hit DUE_SCAN_LIMIT.
 */
export async function loadDueTasks(db, userId, { horizonMs, limit = 100, needsLimit = 20 }) {
  const base = `SELECT t.*, p.name AS project_name
       FROM project_tasks t
       JOIN projects p ON p.id = t.project_id
       JOIN project_members pm ON pm.project_id = t.project_id AND pm.user_id = ? AND pm.status = 'active'
       WHERE t.assigned_user_id = ? AND t.status != 'done' AND t.due_at IS NOT NULL
         AND p.status IN ('active', 'on_hold')`;
  const binds = [userId, userId];
  const nonStrict = await db
    .prepare(`${base} AND NOT ${STRICT_SQL} ORDER BY t.id ASC LIMIT ${DUE_SCAN_LIMIT + 1}`)
    .bind(...binds)
    .all();
  const horizonDate = Number.isFinite(horizonMs) ? new Date(horizonMs + DAY_MS).toISOString().slice(0, 10) : null;
  const strict = await db
    .prepare(
      `${base} AND ${STRICT_SQL}${horizonDate ? " AND substr(t.due_at, 1, 10) <= ?" : ""}
       ORDER BY t.due_at ASC, t.id ASC LIMIT ${DUE_SCAN_LIMIT + 1}`,
    )
    .bind(...binds, ...(horizonDate ? [horizonDate] : []))
    .all();
  const legacyRows = nonStrict.results || [];
  const strictRows = strict.results || [];
  const scanTruncated = legacyRows.length > DUE_SCAN_LIMIT || strictRows.length > DUE_SCAN_LIMIT;
  const due = [];
  const needsValidDue = [];
  for (const row of [...legacyRows.slice(0, DUE_SCAN_LIMIT), ...strictRows.slice(0, DUE_SCAN_LIMIT)]) {
    const ms = dueMs(row.due_at);
    if (ms === null) needsValidDue.push({ ...row, needs_valid_due: true });
    else if (ms <= horizonMs) due.push({ row, ms });
  }
  due.sort((a, b) => a.ms - b.ms || String(a.row.id).localeCompare(String(b.row.id)));
  const tasksTruncated = scanTruncated || due.length > limit;
  const needsValidDueTruncated = scanTruncated || needsValidDue.length > needsLimit;
  return {
    tasks: due.slice(0, limit).map(({ row }) => row),
    needsValidDue: needsValidDue.slice(0, needsLimit),
    truncated: tasksTruncated || needsValidDueTruncated,
    tasksTruncated,
    needsValidDueTruncated,
  };
}
