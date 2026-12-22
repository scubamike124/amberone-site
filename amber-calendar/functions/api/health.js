import { json } from "../_lib/core.js";

/** Public health — no user counts, table names, or secrets. */
export async function onRequestGet(context) {
  const db = Boolean(context.env.DB);
  const googleCalendarOAuth = Boolean(
    context.env.GOOGLE_CALENDAR_CLIENT_ID && context.env.GOOGLE_CALENDAR_CLIENT_SECRET,
  );
  return json({
    ok: true,
    service: "amber-calendar",
    status: "up",
    db,
    tokenEncryption: Boolean(context.env.TOKEN_ENCRYPTION_KEY),
    reminderCron: Boolean(context.env.CRON_SECRET_HASH),
    googleCalendarOAuth,
    timestamp: new Date().toISOString(),
  });
}
