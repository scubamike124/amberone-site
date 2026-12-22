/**
 * Timestamp canonicalisation, shared by the product's write paths (events.js: toIsoInstant, normalizeUntil) and the
 * AmberOne migration (scripts/lib/migrate.mjs), so both produce the same stored form.
 *
 * The canonical form is a UTC ISO-8601 instant with milliseconds (`2027-03-01T18:00:00.000Z`). The SQL compares these
 * columns as text, so any other spelling (an offset such as `-08:00`, a naive local string, a bare date) sorts wrongly.
 *
 * `canonicalInstant` and `normalizeUntil` are the product's write-time rules, moved here unchanged. Pure; no I/O.
 */
import { isValidTimeZone, zonedToUtc } from "./recurrence.js";

/** The product's write-time rule: anything Date.parse accepts becomes a UTC ISO instant; otherwise null. */
export function canonicalInstant(value) {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * `recurrence_until` is inclusive. A date-only value ("2027-03-03") means the whole of that day, so it becomes the last
 * millisecond of that day in the event's timezone (UTC when it has none). A full date-time is taken exactly.
 */
export function normalizeUntil(value, timeZone = null) {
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
  return canonicalInstant(text);
}

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/i;

function validDate(y, mo, d) {
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

/**
 * Normalises one timestamp from legacy (AmberOne) data. Never throws and never guesses silently: `kind` says how the
 * value was read.
 *   empty      null/blank; `iso` is null
 *   instant    carried an explicit `Z` or offset; exact
 *   date       bare date. Default: that date's UTC midnight (the rule the Google sync uses for all-day events).
 *              With `dateOnly: "end_of_day"` (recurrence_until): the last millisecond of that day in `timeZone`.
 *   naive_tz   no offset; read as wall-clock time in `timeZone` (DST gap resolves forward, overlap to the first)
 *   naive_utc  no offset and no usable timezone; read as UTC. The caller must flag it.
 *   invalid    not a date-time (including impossible dates such as 2027-02-30); `iso` is null
 */
export function normalizeLegacyTimestamp(raw, { timeZone = null, dateOnly = "midnight" } = {}) {
  const tz = isValidTimeZone(timeZone) ? timeZone : null;
  if (raw === null || raw === undefined) return { iso: null, kind: "empty" };
  if (typeof raw !== "string") return { iso: null, kind: "invalid" };
  const text = raw.trim();
  if (!text) return { iso: null, kind: "empty" };

  let m = DATE_ONLY.exec(text);
  if (m) {
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    if (!validDate(y, mo, d)) return { iso: null, kind: "invalid" };
    const iso = dateOnly === "end_of_day" ? normalizeUntil(text, tz) : new Date(Date.UTC(y, mo - 1, d)).toISOString();
    return iso ? { iso, kind: "date" } : { iso: null, kind: "invalid" };
  }

  m = DATE_TIME.exec(text);
  if (m) {
    const [y, mo, d, h, mi] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])];
    const s = m[6] === undefined ? 0 : Number(m[6]);
    if (!validDate(y, mo, d) || h > 23 || mi > 59 || s > 59) return { iso: null, kind: "invalid" };
    const frac = m[7] ? Number(`0.${m[7]}`) : 0;
    if (m[8]) {
      let zone = m[8].toUpperCase();
      if (zone !== "Z") {
        const digits = zone.slice(1).replace(":", "");
        zone = `${zone[0]}${digits.slice(0, 2)}:${digits.slice(2) || "00"}`;
      }
      const pad = (n, w = 2) => String(n).padStart(w, "0");
      const iso = canonicalInstant(`${pad(y, 4)}-${pad(mo)}-${pad(d)}T${pad(h)}:${pad(mi)}:${pad(s)}.${pad(Math.floor(frac * 1000), 3)}${zone}`);
      return iso ? { iso, kind: "instant" } : { iso: null, kind: "invalid" };
    }
    const base = tz ? zonedToUtc({ y, mo, d, h, mi, s }, tz) : Date.UTC(y, mo - 1, d, h, mi, s);
    return { iso: new Date(base + Math.floor(frac * 1000)).toISOString(), kind: tz ? "naive_tz" : "naive_utc" };
  }

  // Any other spelling (e.g. an RFC 2822 date) is accepted only with an explicit zone: without one, Date.parse would
  // read it in the machine's local zone, and the result would depend on where the migration ran.
  if (/(?:\bGMT|\bUTC|[+-]\d{4})\s*$/i.test(text)) {
    const iso = canonicalInstant(text);
    if (iso) return { iso, kind: "instant" };
  }
  return { iso: null, kind: "invalid" };
}
