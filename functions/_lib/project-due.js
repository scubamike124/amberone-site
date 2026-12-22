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

/** Max rows read per user for due lookups (bounded; deterministic order). */
export const DUE_SCAN_LIMIT = 500;

function validDateOnly(text) {
  const d = new Date(`${text}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === text;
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
  if (!STRICT_WHEN.test(text)) return { ok: false };
  if (!validDateOnly(text.slice(0, 10))) return { ok: false };
  if (DATE_ONLY.test(text)) return { ok: true, value: text };
  let iso = text.replace(" ", "T");
  if (!/(?:Z|[+-]\d{2}:\d{2})$/i.test(iso)) iso += "Z";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return { ok: false };
  return { ok: true, value: new Date(t).toISOString() };
}

/**
 * When a stored due value falls due, in epoch ms, or null if it cannot be read.
 * Date-only values are due through the end of that (UTC) day; everything else (including legacy raw
 * strings) goes through Date.parse.
 */
export function dueMs(due) {
  if (due === null || due === undefined || due === "") return null;
  const text = String(due).trim();
  const t = DATE_ONLY.test(text) ? Date.parse(`${text}T23:59:59.999Z`) : Date.parse(text);
  return Number.isNaN(t) ? null : t;
}

export function isPastDue(due, now = Date.now()) {
  const t = dueMs(due);
  return t !== null && t < now;
}

/**
 * The user's open assigned tasks (active/on-hold projects, active membership) that are overdue or due
 * by `horizonMs`, earliest first, plus the ones whose stored due value cannot be read ("needs a valid
 * due date") so they are surfaced instead of vanishing.
 */
export async function loadDueTasks(db, userId, { horizonMs, limit = 100, needsLimit = 20 }) {
  const rows = await db
    .prepare(
      `SELECT t.*, p.name AS project_name
       FROM project_tasks t
       JOIN projects p ON p.id = t.project_id
       JOIN project_members pm ON pm.project_id = t.project_id AND pm.user_id = ? AND pm.status = 'active'
       WHERE t.assigned_user_id = ? AND t.status != 'done' AND t.due_at IS NOT NULL
         AND p.status IN ('active', 'on_hold')
       ORDER BY t.due_at ASC, t.id ASC LIMIT ${DUE_SCAN_LIMIT}`,
    )
    .bind(userId, userId)
    .all();
  const due = [];
  const needsValidDue = [];
  for (const row of rows.results || []) {
    const ms = dueMs(row.due_at);
    if (ms === null) needsValidDue.push({ ...row, needs_valid_due: true });
    else if (ms <= horizonMs) due.push({ row, ms });
  }
  due.sort((a, b) => a.ms - b.ms || String(a.row.id).localeCompare(String(b.row.id)));
  return {
    tasks: due.slice(0, limit).map(({ row }) => row),
    needsValidDue: needsValidDue.slice(0, needsLimit),
  };
}
