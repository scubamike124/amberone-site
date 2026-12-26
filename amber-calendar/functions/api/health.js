import { json } from "../_lib/core.js";

/** Public health — no user counts, table names, or secrets. */
export async function onRequestGet(context) {
  let db = false;
  try {
    // A binding can exist even when D1 is unreachable or the database was removed.
    const probe = await context.env.DB?.prepare("SELECT 1 AS reachable").first();
    db = probe?.reachable === 1;
  } catch {
    // Do not expose database errors or identifiers in this public endpoint.
  }
  const googleCalendarOAuth = Boolean(
    context.env.GOOGLE_CALENDAR_CLIENT_ID && context.env.GOOGLE_CALENDAR_CLIENT_SECRET,
  );
  return json({
    ok: db,
    service: "amber-calendar",
    status: db ? "up" : "unavailable",
    db,
    tokenEncryption: Boolean(context.env.TOKEN_ENCRYPTION_KEY),
    reminderCron: Boolean(context.env.CRON_SECRET_HASH),
    googleCalendarOAuth,
    timestamp: new Date().toISOString(),
  }, db ? 200 : 503);
}
