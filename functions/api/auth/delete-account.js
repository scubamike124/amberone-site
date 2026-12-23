import {
  clearSessionCookie,
  getUserFromRequest,
  hashPassword,
  iterationsForStoredHash,
  json,
  readJson,
  ensureSchema,
  timingSafeEqual,
} from "../../_lib/core.js";
import { RATE_LIMITED_MESSAGE, AUTH_IP_LIMIT, clientIp, retryAfterSeconds, takeAttempt } from "../../_lib/rate-limit.js";
import { cancelStripeSubscription, hasLiveSubscription, planAccountDeletion } from "../../_lib/account-deletion.js";
import { deleteConnectedAccount, isComposioConfigured } from "../../_lib/composio.js";

const NO_STORE = { "Cache-Control": "no-store" };
const PER_ACCOUNT_LIMIT = 5;

/**
 * POST { password, confirm: "DELETE" } — permanently deletes the signed-in account (App Store 5.1.1(v) and plain good
 * practice). What is deleted, handed over, anonymised or kept is defined in functions/_lib/account-deletion.js.
 *
 * The session is not enough on its own: the current password is required (wrong guesses are limited per account and per
 * address), so a stolen cookie or an unattended phone cannot erase an account. Beta test accounts are removed by the owner
 * revoking the invite instead. A live Stripe subscription is cancelled first and the whole deletion is refused if that
 * fails, so nobody keeps being billed for an account that no longer exists. Everything in the database goes in one
 * transaction; stored files and the Composio link are removed afterwards (best effort, counted in the audit row).
 */
export async function onRequestPost(context) {
  try {
    const db = context.env.DB;
    if (!db) return json({ error: "Database not configured" }, 503, NO_STORE);
    await ensureSchema(db);
    const session = await getUserFromRequest(db, context.request);
    if (!session) return json({ error: "Sign in required" }, 401, NO_STORE);
    if (String(session.account_kind || "") === "beta" || String(session.plan_slug || "") === "beta_full") {
      return json({ error: "Beta test accounts are removed when the beta ends.", code: "beta_restricted" }, 403, NO_STORE);
    }

    const body = await readJson(context.request);
    if (String(body.confirm || "").trim() !== "DELETE") {
      return json({ error: 'Type DELETE to confirm.', code: "confirm_required" }, 400, NO_STORE);
    }
    const password = String(body.password || "");
    if (!password) return json({ error: "Enter your password to confirm.", code: "password_required" }, 400, NO_STORE);

    const allowed =
      (await takeAttempt(db, `delacct:user:${session.id}`, { limit: PER_ACCOUNT_LIMIT })) &&
      (await takeAttempt(db, `delacct:ip:${clientIp(context.request)}`, { limit: AUTH_IP_LIMIT }));
    if (!allowed) return json({ error: RATE_LIMITED_MESSAGE }, 429, { "Retry-After": retryAfterSeconds(), ...NO_STORE });

    const user = await db
      .prepare(
        "SELECT id, email, password_hash, password_salt, password_iterations, stripe_customer_id, stripe_subscription_id, subscription_status FROM users WHERE id = ?",
      )
      .bind(session.id)
      .first();
    if (!user) return json({ error: "Sign in required" }, 401, NO_STORE);
    const hash = await hashPassword(password, user.password_salt, iterationsForStoredHash(user));
    if (!timingSafeEqual(hash, user.password_hash)) {
      return json({ error: "That password is not correct.", code: "wrong_password" }, 403, NO_STORE);
    }

    const r2 = context.env.MEDIA_BUCKET || context.env.R2 || null;
    // Plan first (reads only): nothing is cancelled or removed if the plan itself cannot be built.
    const plan = await planAccountDeletion(db, user);
    if (plan.r2Keys.length && !r2) {
      return json({ error: "File storage is unavailable right now. Please try again later.", code: "r2_unbound" }, 503, NO_STORE);
    }
    if (hasLiveSubscription(user)) {
      const secret = context.env.STRIPE_SECRET_KEY;
      if (!secret) {
        return json({ error: "Billing is unavailable right now, so your subscription cannot be cancelled. Please try again later.", code: "billing_unavailable" }, 503, NO_STORE);
      }
      try {
        await cancelStripeSubscription(secret, user.stripe_subscription_id);
      } catch (err) {
        console.error("delete-account: subscription cancel failed", String(err?.message || "error").slice(0, 120));
        return json({ error: "Your subscription could not be cancelled, so nothing was deleted. Please try again.", code: "billing_cancel_failed" }, 502, NO_STORE);
      }
    }

    const composioFailed = [];
    if (isComposioConfigured(context.env)) {
      for (const id of plan.composioIds) {
        try {
          await deleteConnectedAccount(context.env, id);
        } catch {
          composioFailed.push(id);
        }
      }
    }
    try {
      await db.prepare("DELETE FROM magic_logins WHERE user_id = ?").bind(user.id).run();
    } catch {
      // the table only exists once a sign-in link has ever been requested
    }
    await db.batch(plan.statements);

    let filesFailed = 0;
    for (let i = 0; i < plan.r2Keys.length; i += 100) {
      const part = plan.r2Keys.slice(i, i + 100);
      try {
        await r2.delete(part);
      } catch {
        filesFailed += part.length;
      }
    }
    if (filesFailed || composioFailed.length) console.error("delete-account: leftovers", { filesFailed, composioFailed: composioFailed.length });

    return json({ ok: true, deleted: true }, 200, { "Set-Cookie": clearSessionCookie(context.request), ...NO_STORE });
  } catch (err) {
    console.error("delete-account failed", String(err?.message || "error").slice(0, 200));
    return json({ error: "Account deletion failed. Nothing further was changed; please try again." }, 500, NO_STORE);
  }
}
