import { clearSessionCookie, ensureSchema, getUserFromRequest, hashPassword, iterationsForStoredHash, json, readJson, timingSafeEqual } from "../_lib/core.js";
import { RATE_LIMITED_MESSAGE, allowAuthAttempt, retryAfterSeconds } from "../_lib/rate-limit.js";
import { accountSummary, deleteAccountData, disconnectExternalAccounts } from "../_lib/account-deletion.js";

/**
 * GET  /api/account  what the account holds (counts), for the Account page.
 * POST /api/account  { password, confirm: "DELETE" } permanently deletes the signed-in customer's account and data.
 *
 * Deletion re-checks the password (a stolen session alone cannot delete) through the same limiter the other
 * credential endpoints use, per account and per address, so this endpoint cannot be used to guess a password.
 * The session cookie is cleared in the reply. See functions/_lib/account-deletion.js for exactly what is deleted.
 */
export async function onRequestGet(context) {
  const db = context.env.DB;
  if (!db) return json({ error: "Database not configured" }, 503);
  await ensureSchema(db);
  const user = await getUserFromRequest(db, context.request);
  if (!user) return json({ error: "Unauthorized" }, 401);
  return json(await accountSummary(db, user));
}

export async function onRequestPost(context) {
  const db = context.env.DB;
  if (!db) return json({ error: "Database not configured" }, 503);
  await ensureSchema(db);
  const user = await getUserFromRequest(db, context.request);
  if (!user) return json({ error: "Unauthorized" }, 401);

  const body = await readJson(context.request);
  const password = String(body.password || "");
  if (!password) return json({ error: "Enter your password to delete your account." }, 400);
  if (body.confirm !== "DELETE") return json({ error: 'Type DELETE to confirm that you want to permanently delete your account.' }, 400);

  if (!(await allowAuthAttempt(db, context.request, "delete-account", user.email))) {
    return json({ error: RATE_LIMITED_MESSAGE }, 429, { "Retry-After": retryAfterSeconds() });
  }
  const row = await db.prepare("SELECT password_hash, password_salt, password_iterations FROM users WHERE id = ?").bind(user.id).first();
  if (!row) return json({ error: "Unauthorized" }, 401);
  const hash = await hashPassword(password, row.password_salt, iterationsForStoredHash(row));
  if (!timingSafeEqual(hash, row.password_hash)) return json({ error: "That password is not correct." }, 401);

  try {
    const summary = await accountSummary(db, user);
    const external = await disconnectExternalAccounts(context.env, db, user);
    await deleteAccountData(db, user, { external, summary });
    return json({ ok: true, deleted: true, ...external }, 200, { "Set-Cookie": clearSessionCookie(context.request) });
  } catch (err) {
    console.error("account deletion failed", err);
    return json({ error: "Your account could not be deleted just now. Your Veltplan data was not removed, although access at Google or our integration provider may already have been revoked. Please try again." }, 500);
  }
}
