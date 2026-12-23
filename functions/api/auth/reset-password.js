import {
  PASSWORD_MIN_LENGTH,
  ensureSchema,
  hashPassword,
  json,
  nowIso,
  randomSaltHex,
  readJson,
  sha256Hex,
  targetIterations,
  timingSafeEqual,
  writeAudit,
} from "../../_lib/core.js";
import { RATE_LIMITED_MESSAGE, beginTokenAttempt, recordKnownAddress, retryAfterSeconds } from "../../_lib/rate-limit.js";

/** A reset link is good for one hour from the moment it was created, whatever its stored expiry says. */
const RESET_MAX_AGE_MS = 60 * 60_000;
/** The same answer for an unknown, used, expired or superseded link: nothing says which, and the token is never echoed. */
const INVALID_LINK = { error: "Invalid or expired reset link" };

export async function onRequestPost(context) {
  try {
    const db = context.env.DB;
    if (!db) return json({ error: "Database not configured" }, 503);
    await ensureSchema(db);

    const body = await readJson(context.request);
    const token = typeof body.token === "string" ? body.token : "";
    const password = typeof body.password === "string" ? body.password : "";
    if (!token) return json({ error: "Reset token required" }, 400);

    // Guessing is limited per (token, address) and per address, charged before any lookup or password work and taken back on
    // success, so only failures count. The caller's own address is the key: a stranger cannot use up the owner's attempts.
    const attempt = await beginTokenAttempt(db, context.request, "reset", token);
    if (!attempt.allowed) return json({ error: RATE_LIMITED_MESSAGE }, 429, { "Retry-After": retryAfterSeconds() });

    // The password rule is checked before the token is looked at, so the answer to a bad password does not depend on
    // whether the token is real. It costs nothing to refund: no token was tested.
    if (password.length < PASSWORD_MIN_LENGTH) {
      await attempt.release();
      return json({ error: `Password must be at least ${PASSWORD_MIN_LENGTH} characters` }, 400);
    }

    const tokenHash = await sha256Hex(token);
    const row = await db
      .prepare("SELECT id, user_id, token_hash, expires_at, used_at, created_at FROM password_resets WHERE token_hash = ? LIMIT 1")
      .bind(tokenHash)
      .first();
    const now = nowIso();
    const tooOld = row && Date.parse(row.created_at) + RESET_MAX_AGE_MS < Date.now();
    if (!row || !timingSafeEqual(row.token_hash, tokenHash) || row.used_at || row.expires_at <= now || tooOld) {
      return json(INVALID_LINK, 400);
    }

    // Single use, atomically: whichever request flips used_at first wins; any parallel one finds no row to change.
    const claimed = await db
      .prepare("UPDATE password_resets SET used_at = ? WHERE id = ? AND used_at IS NULL AND expires_at > ?")
      .bind(now, row.id, now)
      .run();
    if (claimed?.meta?.changes !== 1) return json(INVALID_LINK, 400);

    // A reset writes a fresh hash, so it goes in at the current target and records the cost — resetting upgrades an old
    // account without waiting for a login.
    const iterations = targetIterations(context.env);
    const salt = randomSaltHex();
    const passwordHash = await hashPassword(password, salt, iterations);
    await db
      .prepare(
        "UPDATE users SET password_hash = ?, password_salt = ?, password_iterations = ?, email_verified_at = COALESCE(email_verified_at, ?), updated_at = ? WHERE id = ?",
      )
      .bind(passwordHash, salt, iterations, now, now, row.user_id)
      .run();
    // Redeeming a link that was mailed to the address proves control of the mailbox: the address is verified (D4), and the
    // address the reset came from is remembered as this customer's own, so a new device is not turned away by the
    // failed-login ceiling (login limiter) right after a reset.
    await recordKnownAddress(db, row.user_id, context.request);

    // Whoever held the old password (or a stolen session) is signed out everywhere, and no other outstanding link — another
    // reset mail or a magic link — can be used to get back in.
    await db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(row.user_id).run();
    await db.prepare("UPDATE password_resets SET used_at = ? WHERE user_id = ? AND used_at IS NULL").bind(now, row.user_id).run();
    try {
      await db.prepare("UPDATE magic_logins SET used_at = ? WHERE user_id = ? AND used_at IS NULL").bind(now, row.user_id).run();
    } catch {
      // the magic_logins table only exists once a magic link has been issued
    }

    await attempt.release();
    await writeAudit(db, {
      userId: row.user_id,
      action: "auth.reset_completed",
      resourceType: "password_reset",
      resourceId: row.id,
      meta: { sessionsRevoked: true },
    });
    return json({ ok: true, message: "Password updated. Sign in with your new password." });
  } catch (err) {
    // The message only: never the request, and nothing of the token.
    console.error("reset-password failed", String(err?.message || "error").slice(0, 200));
    return json({ error: "Password reset failed" }, 500);
  }
}
