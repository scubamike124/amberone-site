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
import { allowForgotAttempt } from "../../_lib/rate-limit.js";

/** At most one reset mail per account per 5 minutes and six per 24 hours, across all requesting addresses. */
const RESET_MIN_GAP_MS = 5 * 60_000;
const RESET_MAX_PER_DAY = 6;
const GENERIC_REPLY = { ok: true, message: "If that email exists, a reset link was sent." };



async function sendResend({ apiKey, from, to, subject, html }) {

  const mail = await fetch("https://api.resend.com/emails", {

    method: "POST",

    headers: {

      Authorization: `Bearer ${apiKey}`,

      "Content-Type": "application/json",

    },

    body: JSON.stringify({ from, to: [to], subject, html }),

  });

  const text = await mail.text();

  return { ok: mail.ok, status: mail.status, text: text.slice(0, 400) };

}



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
  // Per-customer cap, whatever addresses the requests come from: one reset mail per 5 minutes and six per 24 hours for
  // each account, so many addresses (or many requests) cannot flood one person's mailbox or grow password_resets. The check
  // and the insert are ONE statement, so parallel requests cannot both pass it. A suppressed request gets exactly the reply
  // a sent one does (nothing sent or stored).
  const inserted = await db
    .prepare(
      `INSERT INTO password_resets (id, user_id, token_hash, expires_at, used_at, created_at)
       SELECT ?, ?, ?, ?, NULL, ?
       WHERE (SELECT COUNT(*) FROM password_resets WHERE user_id = ? AND created_at > ?) = 0
         AND (SELECT COUNT(*) FROM password_resets WHERE user_id = ? AND created_at > ?) < ?`,
    )
    .bind(
      id,
      user.id,
      tokenHash,
      expires,
      created,
      user.id,
      new Date(Date.now() - RESET_MIN_GAP_MS).toISOString(),
      user.id,
      new Date(Date.now() - 24 * 3_600_000).toISOString(),
      RESET_MAX_PER_DAY,
    )
    .run();
  if (inserted?.meta?.changes !== 1) return { resetUrl: null, emailed: false };
  // Only the newest link works: any earlier unused link for this account is withdrawn now that a new one exists.
  await db.prepare("UPDATE password_resets SET used_at = ? WHERE user_id = ? AND id != ? AND used_at IS NULL").bind(created, user.id, id).run();
  await writeAudit(db, { userId: user.id, action: "auth.reset_requested", resourceType: "password_reset", resourceId: id });

  const origin = new URL(context.request.url);
  const resetUrl = `${origin.protocol}//${origin.host}/reset-password?token=${encodeURIComponent(token)}`;
  const html = `<p>Hi${user.name ? ` ${escapeHtml(user.name)}` : ""},</p><p>Reset your AmberOne password:</p><p><a href="${escapeHtml(resetUrl)}">${escapeHtml(resetUrl)}</a></p><p>This link expires in 1 hour.</p>`;

  const resendKey = context.env.RESEND_API_KEY;
  let emailed = false;
  if (resendKey) {
    const primaryFrom = context.env.EMAIL_FROM || "AmberOne <onboarding@resend.dev>";
    let result = await sendResend({ apiKey: resendKey, from: primaryFrom, to: user.email, subject: "Reset your AmberOne password", html });
    if (!result.ok && !/onboarding@resend\.dev/i.test(primaryFrom)) {
      result = await sendResend({ apiKey: resendKey, from: "AmberOne <onboarding@resend.dev>", to: user.email, subject: "Reset your AmberOne password", html });
    }
    emailed = result.ok;
  }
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
