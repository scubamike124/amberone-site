import {

  escapeHtml,

  json,

  nowIso,

  randomToken,

  readJson,

  sha256Hex,

  uid,

  ensureSchema,

  writeAudit,

} from "../../_lib/core.js";
import { sendTransactional } from "../../_lib/mail.js";
import { RESET_STRANGER_DAILY_CAP, allowForgotAttempt, allowForgotSend, isKnownAddress } from "../../_lib/rate-limit.js";

const GENERIC_REPLY = { ok: true, message: "If that email exists, a reset link was sent." };



/**
 * Creates the reset row and mails the link. Returns { resetUrl, emailed }. Runs AFTER the reply has been decided, so how long
 * it takes (a D1 write, an audit row, an outbound mail call) cannot tell a caller whether the address has an account.
 */
async function issueReset(context, db, user, email) {
  const token = randomToken(32);
  const tokenHash = await sha256Hex(token);
  const id = uid("reset");
  const created = nowIso();
  const expires = new Date(Date.now() + 1000 * 60 * 60).toISOString();
  // Throttling is per (account, requesting address) and per requesting address, never one shared lockout per account: a
  // stranger who knows the email can use up only THEIR OWN allowance, so the owner's request is never delayed by theirs.
  // Mail-flood protection for the mailbox: two mails per (account, address) per window (allowForgotSend), and at most
  // RESET_STRANGER_DAILY_CAP mails per 24 hours caused by addresses the account has never signed in from. The owner's own
  // known addresses are exempt from that daily cap, and earlier links stay valid for their hour (they are no longer
  // withdrawn by a newer request), so there is nothing a third party can do to keep the owner from resetting. The
  // cap check and the insert are ONE statement, so parallel requests cannot both pass it. A suppressed request gets exactly
  // the reply a sent one does (nothing sent or stored).
  if (!(await allowForgotSend(db, context.request, email))) return { resetUrl: null, emailed: false };
  const known = (await isKnownAddress(db, email, context.request)) ? 1 : 0;
  const inserted = await db
    .prepare(
      `INSERT INTO password_resets (id, user_id, token_hash, expires_at, used_at, created_at)
       SELECT ?, ?, ?, ?, NULL, ?
       WHERE ? = 1 OR (SELECT COUNT(*) FROM password_resets WHERE user_id = ? AND created_at > ?) < ?`,
    )
    .bind(id, user.id, tokenHash, expires, created, known, user.id, new Date(Date.now() - 24 * 3_600_000).toISOString(), RESET_STRANGER_DAILY_CAP)
    .run();
  if (inserted?.meta?.changes !== 1) return { resetUrl: null, emailed: false };
  await writeAudit(db, { userId: user.id, action: "auth.reset_requested", resourceType: "password_reset", resourceId: id });

  const origin = new URL(context.request.url);
  const resetUrl = `${origin.protocol}//${origin.host}/reset-password?token=${encodeURIComponent(token)}`;
  const html = `<p>Hi${user.name ? ` ${escapeHtml(user.name)}` : ""},</p><p>Reset your AmberOne password:</p><p><a href="${escapeHtml(resetUrl)}">${escapeHtml(resetUrl)}</a></p><p>This link expires in 1 hour.</p>`;

  const emailed = await sendTransactional(context.env, { to: user.email, subject: "Reset your AmberOne password", html });
  return { resetUrl, emailed };
}

export async function onRequestPost(context) {
  try {
    const db = context.env.DB;
    if (!db) return json({ error: "Database not configured" }, 503);
    await ensureSchema(db);

    const body = await readJson(context.request);
    const email = String(body.email || "").trim().toLowerCase();
    if (!email) return json({ error: "Email required" }, 400);
    // Per-(email, address) and per-address limit. Over the limit the reply is the same generic one a normal request gets
    // (nothing is sent or stored), so the limiter cannot be used to tell which addresses have accounts. It is keyed on the
    // caller's own address, so nobody else can use up the owner's reset request by asking for it first.
    if (!(await allowForgotAttempt(db, context.request, email))) return json(GENERIC_REPLY);

    const user = await db.prepare("SELECT id, email, name, account_kind, plan_slug FROM users WHERE email = ?").bind(email).first();
    // Always the same reply, whether or not the address has an account, whether or not the mail could be sent.
    if (!user) return json(GENERIC_REPLY);
    if (String(user.account_kind || "") === "beta" || String(user.plan_slug || "") === "beta_full") return json(GENERIC_REPLY);

    const origin = new URL(context.request.url);
    const allowFallback =
      context.env.ALLOW_RESET_URL_FALLBACK === "true" || origin.hostname === "127.0.0.1" || origin.hostname === "localhost";

    const work = issueReset(context, db, user, email);
    if (allowFallback) {
      // Development only: the link comes back in the response when no mail could be sent. Never reached in production
      // unless ALLOW_RESET_URL_FALLBACK is set deliberately.
      const { resetUrl, emailed } = await work;
      if (resetUrl && !emailed) {
        return json({ ok: true, message: "Password reset created. Email delivery unavailable — use this link (dev fallback).", resetUrl });
      }
      return json(GENERIC_REPLY);
    }
    if (typeof context.waitUntil === "function") {
      // The reply leaves now, before the write and the mail call, so its timing is the same as for an unknown address.
      context.waitUntil(work.catch((err) => console.error("forgot-password issue failed", String(err?.message || "error").slice(0, 200))));
    } else {
      // No background hook (tests, local): still never let a failure here change the reply.
      await work.catch((err) => console.error("forgot-password issue failed", String(err?.message || "error").slice(0, 200)));
    }
    return json(GENERIC_REPLY);
  } catch (err) {
    // Detail used to be returned to the caller. This endpoint is deliberately
    // vague about whether an address exists; leaking the raw error undoes that
    // care as soon as anything throws. Logged instead.
    console.error("forgot-password failed", String(err?.message || "error").slice(0, 200));
    return json({ error: "Forgot password failed" }, 500);
  }
}
