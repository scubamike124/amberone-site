/**
 * POST /api/cron/reminders: delivers every customer's due reminders. AmberOne only dispatched a user's reminders
 * when that user happened to open the app (reminders.js / home.js / briefing.js), so a reminder never fired for
 * someone who did not come back. Call this once a minute from cron-worker/ (a Cloudflare Cron Trigger).
 *
 * Auth follows AmberOne's cron pattern (X-Cron-Secret compared by SHA-256 to CRON_SECRET_HASH) but has no
 * built-in fallback hash: if the secret is not configured the endpoint refuses every call.
 */
import { ensureSchema, json, sha256Hex } from "../../_lib/core.js";
import { pruneBookkeeping } from "../../_lib/housekeeping.js";
import { dispatchDueReminders } from "../reminders.js";

async function cronAuthorized(env, request) {
  const expected = String(env.CRON_SECRET_HASH || "");
  const provided = request.headers.get("X-Cron-Secret") || "";
  if (expected.length !== 64 || !provided) return false;
  const got = await sha256Hex(provided);
  let diff = 0;
  for (let i = 0; i < 64; i++) diff |= got.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

export async function onRequestPost(context) {
  if (!(await cronAuthorized(context.env, context.request))) return json({ error: "Unauthorized" }, 401);
  const db = context.env.DB;
  if (!db) return json({ error: "Database not configured" }, 503);
  await ensureSchema(db);
  const dispatched = await dispatchDueReminders(db, context.env, null, { limit: 200 });
  await pruneBookkeeping(db);
  return json({ ok: true, dispatched: dispatched.length, at: new Date().toISOString() });
}

export async function onRequestGet() {
  return json({ error: "POST with X-Cron-Secret" }, 405);
}
