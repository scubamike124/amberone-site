/**
 * Recurrence expansion for Amber Calendar.
 *
 * AmberOne stored `recurrence` (daily | weekly | monthly | yearly) on an event but its list endpoint
 * never expanded it, so a repeating event appeared once, on its first date. This module is the missing
 * half: a small, dependency-free expander over the same four keywords. It is NOT an RRULE engine;
 * Google Calendar sync already imports instances individually (singleEvents=true), so only locally
 * created series need expanding. Wall-clock times follow the event's IANA `timezone` across DST
 * changes (a 09:00 Los Angeles event stays 09:00 local); with no timezone the series follows UTC.
 */

export const RECURRENCE_KINDS = new Set(["daily", "weekly", "monthly", "yearly"]);
const DAY_MS = 86_400_000;

const dtfCache = new Map();
function formatter(timeZone) {
  let f = dtfCache.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    dtfCache.set(timeZone, f);
  }
  return f;
}

export function isValidTimeZone(tz) {
  if (!tz || typeof tz !== "string") return false;
  try {
    formatter(tz);
    return true;
  } catch {
    return false;
  }
}

/** Wall-clock parts of an instant in a zone. */
export function zonedParts(ms, timeZone) {
  const p = Object.fromEntries(formatter(timeZone).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { y: +p.year, mo: +p.month, d: +p.day, h: +p.hour % 24, mi: +p.minute, s: +p.second };
}

function offsetAt(ms, timeZone) {
  const p = zonedParts(ms, timeZone);
  return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000;
}

/**
 * Instant for a wall-clock time in a zone. The rule is the documented one: a time inside a spring-forward gap resolves
 * FORWARD (02:30 that does not exist becomes the instant that reads 03:30), and a time that happens twice (fall-back)
 * resolves to the FIRST occurrence.
 *
 * It tries every UTC offset the zone uses within a day either side of the wall time, keeps the offsets under which the
 * resulting instant reads back as exactly the requested wall time, and takes the earliest instant. With no such offset
 * the time is in a gap and the pre-transition offset (the one in force a day earlier) is used.
 */
export function zonedToUtc({ y, mo, d, h, mi, s }, timeZone) {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  const before = offsetAt(guess - DAY_MS, timeZone);
  const offsets = new Set([before, offsetAt(guess, timeZone), offsetAt(guess + DAY_MS, timeZone)]);
  let best = null;
  for (const offset of offsets) {
    const candidate = guess - offset;
    const back = zonedParts(candidate, timeZone);
    if (back.y === y && back.mo === mo && back.d === d && back.h === h && back.mi === mi && back.s === s && (best === null || candidate < best)) best = candidate;
  }
  return best !== null ? best : guess - before;
}

function daysInMonth(y, mo) {
  return new Date(Date.UTC(y, mo, 0)).getUTCDate();
}

/** Calendar arithmetic on a wall-clock tuple: the k-th occurrence of a series. */
function addWall(base, kind, k) {
  if (kind === "daily" || kind === "weekly") {
    const step = kind === "daily" ? k : k * 7;
    const t = new Date(Date.UTC(base.y, base.mo - 1, base.d + step));
    return { ...base, y: t.getUTCFullYear(), mo: t.getUTCMonth() + 1, d: t.getUTCDate() };
  }
  const months = kind === "monthly" ? k : k * 12;
  const total = base.y * 12 + (base.mo - 1) + months;
  const y = Math.floor(total / 12);
  const mo = (total % 12) + 1;
  return { ...base, y, mo, d: Math.min(base.d, daysInMonth(y, mo)) };
}

/**
 * Occurrences of `event` whose start falls in [fromMs, toMs]. Each is a shallow copy of the event with
 * `starts_at`/`ends_at` moved, `series_id` set to the master id and `occurrence_index` (0 = the
 * original). `series_start`/`series_ends_at` are the master's own start and end, whatever the occurrence: an editor
 * must pre-fill from these, because saving an occurrence's moved start would move the whole series. A non-repeating event yields itself if it starts in range. `recurrence_until` (ISO date or
 * date-time) is inclusive.
 */
export function expandOccurrences(event, fromMs, toMs, { max = 500 } = {}) {
  const startMs = Date.parse(event.starts_at);
  if (!Number.isFinite(startMs)) return [];
  const kind = String(event.recurrence || "").toLowerCase();
  if (!RECURRENCE_KINDS.has(kind)) {
    return startMs >= fromMs && startMs <= toMs ? [{ ...event, series_id: event.id, series_start: event.starts_at, series_ends_at: event.ends_at ?? null, occurrence_index: 0 }] : [];
  }
  const endMs = event.ends_at ? Date.parse(event.ends_at) : NaN;
  const durationMs = Number.isFinite(endMs) && endMs >= startMs ? endMs - startMs : null;
  const untilMs = event.recurrence_until ? Date.parse(event.recurrence_until) : Infinity;
  const hardStop = Math.min(toMs, Number.isFinite(untilMs) ? untilMs : Infinity);
  const tz = isValidTimeZone(event.timezone) ? event.timezone : null;
  // All-day events recur on the date, not the instant.
  const allDay = Boolean(event.all_day);
  const baseWall = zonedParts(startMs, tz || "UTC");

  const out = [];
  // Skip ahead cheaply for daily/weekly; month/year loops are short enough to walk.
  let k = 0;
  if (startMs < fromMs && (kind === "daily" || kind === "weekly")) {
    const step = (kind === "daily" ? 1 : 7) * DAY_MS;
    k = Math.max(0, Math.floor((fromMs - startMs) / step) - 1);
  } else if (startMs < fromMs && kind === "monthly") {
    k = Math.max(0, Math.floor((fromMs - startMs) / (31 * DAY_MS)) - 1);
  } else if (startMs < fromMs && kind === "yearly") {
    k = Math.max(0, Math.floor((fromMs - startMs) / (366 * DAY_MS)) - 1);
  }
  for (; out.length < max; k++) {
    const wall = addWall(baseWall, kind, k);
    const occ = k === 0 ? startMs : allDay && !tz ? Date.UTC(wall.y, wall.mo - 1, wall.d, wall.h, wall.mi, wall.s) : zonedToUtc(wall, tz || "UTC");
    if (occ > hardStop) break;
    if (occ < fromMs) continue;
    out.push({
      ...event,
      starts_at: new Date(occ).toISOString(),
      ends_at: durationMs === null ? event.ends_at : new Date(occ + durationMs).toISOString(),
      series_id: event.id,
      series_start: event.starts_at,
      series_ends_at: event.ends_at ?? null,
      occurrence_index: k,
    });
  }
  return out;
}

/** First occurrence strictly after `afterMs`, or null (past `recurrence_until`, or not repeating). */
export function nextOccurrence(event, afterMs) {
  const kind = String(event.recurrence || "").toLowerCase();
  if (!RECURRENCE_KINDS.has(kind)) return null;
  const window = (kind === "yearly" ? 400 : kind === "monthly" ? 62 : 14) * DAY_MS;
  const hits = expandOccurrences(event, afterMs + 1, afterMs + window, { max: 1 });
  return hits[0] || null;
}
