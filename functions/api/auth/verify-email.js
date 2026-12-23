/**
 * Email verification for the signed-in account (D4). Proves the person can read mail sent to the address, with a six-digit
 * code that is mailed to it and typed back while signed in. It gates ONE thing: seeing and accepting/declining a pending
 * project or family invitation (an invitation is addressed to an email, and signup does not check that the registrant owns
 * that address). Signing up, signing in and everything else stay exactly as they were.
 *
 * The code is bound to the account that asked for it and is typed into that account's own session, so a mail that reaches
 * the real owner of an address someone else registered cannot be turned into a verification of THAT person's account: the
 * owner has no session in it. (Completing a password reset also verifies the address; see reset-password.js.)
 *
 *   POST { action: "request" }        mail a code to the account's address (503 if no mail can be sent; 429 when asked too often)
 *   POST { action: "confirm", code }  check it: 200 { ok, verified: true } or 400 { error }
 *   GET                               { verified }
 */
import { ensureSchema, escapeHtml, getUserFromRequest, json, nowIso, readJson, sha256Hex, timingSafeEqual, uid, writeAudit } from "../../_lib/core.js";
import { sendTransactional } from "../../_lib/mail.js";
import { RATE_LIMITED_MESSAGE, clientIp, retryAfterSeconds, takeAttempt, AUTH_IP_LIMIT } from "../../_lib/rate-limit.js";

const CODE_TTL_MS = 15 * 60_000;
/** One code per account per minute and five per 24 hours (the caller is signed in as that account, so this cannot be used against anyone else). */
const MIN_GAP_MS = 60_000;
const MAX_PER_DAY = 5;
/** Wrong guesses per code; the code is spent after this many. 5 guesses in 10^6 is 1 in 200,000 per code. */
const MAX_CODE_ATTEMPTS = 5;

/** A uniformly random six-digit code (rejection sampling: no modulo bias). */
function newCode() {
  const buf = new Uint32Array(1);
  const limit = Math.floor(0x100000000 / 1_000_000) * 1_000_000;
  do crypto.getRandomValues(buf);
  while (buf[0] >= limit);
  return String(buf[0] % 1_000_000).padStart(6, "0");
}
const codeHash = (id, code) => sha256Hex(`email-verify:${id}:${code}`);

export async function onRequestGet(context) {
  const db = context.env.DB;
  if (!db) return json({ error: "Database not configured" }, 503);
  const user = await getUserFromRequest(db, context.request);
  if (!user) return json({ error: "Unauthorized" }, 401);
  return json({ verified: Boolean(user.email_verified_at) });
}

export async function onRequestPost(context) {
  try {
    const db = context.env.DB;
    if (!db) return json({ error: "Database not configured" }, 503);
    await ensureSchema(db);
    const user = await getUserFromRequest(db, context.request);
    if (!user) return json({ error: "Unauthorized" }, 401);
    const body = await readJson(context.request);
    const action = String(body.action || "");
    if (user.email_verified_at) return json({ ok: true, verified: true });

    const ipKey = `verify:${action}:ip:${clientIp(context.request)}`;
    if (!(await takeAttempt(db, ipKey, { limit: AUTH_IP_LIMIT }))) {
      return json({ error: RATE_LIMITED_MESSAGE }, 429, { "Retry-After": retryAfterSeconds() });
    }

    if (action === "request") {
      const id = uid("ev");
      const code = newCode();
      const now = Date.now();
      // The gap and daily cap are checked in the INSERT itself, so parallel requests cannot both pass.
      const inserted = await db
        .prepare(
          `INSERT INTO email_verifications (id, user_id, email, code_hash, attempts, expires_at, used_at, created_at)
           SELECT ?, ?, ?, ?, 0, ?, NULL, ?
           WHERE (SELECT COUNT(*) FROM email_verifications WHERE user_id = ? AND created_at > ?) = 0
             AND (SELECT COUNT(*) FROM email_verifications WHERE user_id = ? AND created_at > ?) < ?`,
        )
        .bind(
          id,
          user.id,
          user.email,
          await codeHash(id, code),
          new Date(now + CODE_TTL_MS).toISOString(),
          new Date(now).toISOString(),
          user.id,
          new Date(now - MIN_GAP_MS).toISOString(),
          user.id,
          new Date(now - 24 * 3_600_000).toISOString(),
          MAX_PER_DAY,
        )
        .run();
      if (inserted?.meta?.changes !== 1) {
        return json({ error: "A code was sent recently. Check your mail, or wait a minute and ask again." }, 429, { "Retry-After": "60" });
      }
      // Only the newest code works.
      await db.prepare("UPDATE email_verifications SET used_at = ? WHERE user_id = ? AND id != ? AND used_at IS NULL").bind(nowIso(), user.id, id).run();
      const html =
        `<p>Hi${user.name ? ` ${escapeHtml(user.name)}` : ""},</p>` +
        `<p>Your AmberOne verification code is <strong style="font-size:1.4em;letter-spacing:.15em">${code}</strong></p>` +
        `<p>Type it into AmberOne where you asked for it. It expires in 15 minutes. If you did not ask for this, ignore this message: nobody can use the code without being signed in to your account.</p>`;
      const sent = await sendTransactional(context.env, { to: user.email, subject: "Your AmberOne verification code", html }).catch(() => false);
      const origin = new URL(context.request.url);
      const devFallback = context.env.ALLOW_RESET_URL_FALLBACK === "true" || origin.hostname === "127.0.0.1" || origin.hostname === "localhost";
      if (!sent) {
        if (devFallback) {
          // Development only (same switch as the reset-link fallback): hand the code back so it can be tried locally.
          return json({ ok: true, sent: false, devCode: code });
        }
        // Nothing was delivered: drop the row so the person can ask again at once, and say so.
        await db.prepare("DELETE FROM email_verifications WHERE id = ?").bind(id).run();
        return json({ error: "We could not send the email right now. Please try again in a few minutes." }, 503);
      }
      await writeAudit(db, { userId: user.id, action: "auth.email_verification_sent", resourceType: "email_verification", resourceId: id });
      return json({ ok: true, sent: true });
    }

    if (action === "confirm") {
      const code = String(body.code ?? "").replace(/\s+/g, "");
      if (!/^\d{6}$/.test(code)) return json({ error: "Enter the six-digit code from the email." }, 400);
      const row = await db
        .prepare(
          `SELECT id, email, code_hash, attempts, expires_at FROM email_verifications
           WHERE user_id = ? AND used_at IS NULL ORDER BY created_at DESC LIMIT 1`,
        )
        .bind(user.id)
        .first();
      const now = nowIso();
      if (!row || row.email !== user.email || row.expires_at <= now || row.attempts >= MAX_CODE_ATTEMPTS) {
        return json({ error: "That code is not valid any more. Ask for a new one." }, 400);
      }
      // The attempt is counted BEFORE the comparison, in one statement, so parallel guesses cannot exceed the limit.
      const counted = await db
        .prepare("UPDATE email_verifications SET attempts = attempts + 1 WHERE id = ? AND used_at IS NULL AND attempts < ?")
        .bind(row.id, MAX_CODE_ATTEMPTS)
        .run();
      if (counted?.meta?.changes !== 1) return json({ error: "That code is not valid any more. Ask for a new one." }, 400);
      if (!timingSafeEqual(row.code_hash, await codeHash(row.id, code))) {
        return json({ error: "That code is not right." }, 400);
      }
      const claimed = await db.prepare("UPDATE email_verifications SET used_at = ? WHERE id = ? AND used_at IS NULL").bind(now, row.id).run();
      if (claimed?.meta?.changes !== 1) return json({ error: "That code is not valid any more. Ask for a new one." }, 400);
      await db.prepare("UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?), updated_at = ? WHERE id = ?").bind(now, now, user.id).run();
      await writeAudit(db, { userId: user.id, action: "auth.email_verified", resourceType: "user", resourceId: user.id });
      return json({ ok: true, verified: true });
    }
    return json({ error: "Unknown action" }, 400);
  } catch (err) {
    console.error("verify-email failed", String(err?.message || "error").slice(0, 200));
    return json({ error: "Verification failed" }, 500);
  }
}
