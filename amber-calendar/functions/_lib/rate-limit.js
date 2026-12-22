/**
 * Fixed-window attempt limiter for the unauthenticated auth endpoints (login, signup, forgot-password), backed by D1.
 * Same pattern as the talk_usage and email_usage counters: one row per (key, window), one atomic upsert that only
 * counts while under the limit, so concurrent requests cannot overshoot. Per customer/IP, never global, so one noisy
 * address or one targeted email cannot lock anyone else out.
 *
 * Email keys are hashed, so the table never holds an address. The counter counts every attempt (successful or not);
 * the replies are generic and do not reveal whether an address has an account.
 */
import { sha256Hex } from "./core.js";

export const AUTH_WINDOW_MS = 15 * 60_000;
/** Attempts per email address per window (login, signup, forgot-password each count separately). */
export const AUTH_EMAIL_LIMIT = 10;
/** Attempts per client IP per window; higher than the email limit because a home, office or school can share one address. */
export const AUTH_IP_LIMIT = 20;

/** Counts one attempt against `bucket`; false when the window's limit is already used up. */
export async function takeAttempt(db, bucket, { limit, now = Date.now() } = {}) {
  const windowStart = Math.floor(now / AUTH_WINDOW_MS) * AUTH_WINDOW_MS;
  const res = await db
    .prepare("INSERT INTO auth_attempts (bucket, window_start, attempts) VALUES (?, ?, 1) ON CONFLICT(bucket, window_start) DO UPDATE SET attempts = attempts + 1 WHERE attempts < ?")
    .bind(bucket, windowStart, limit)
    .run();
  if (Math.random() < 0.02) {
    try {
      await db.prepare("DELETE FROM auth_attempts WHERE window_start < ?").bind(windowStart - AUTH_WINDOW_MS * 4).run();
    } catch {
      // housekeeping only
    }
  }
  return res?.meta?.changes === 1;
}

export function clientIp(request) {
  return String(request.headers.get("CF-Connecting-IP") || "unknown").slice(0, 64);
}

/**
 * Charges one `action` attempt to the caller's IP and to the email (when given). Both counters are charged on every
 * call (no short-circuit), so an attacker cannot probe one limit without spending the other. True when allowed.
 */
export async function allowAuthAttempt(db, request, action, email = null, now = Date.now()) {
  const ipOk = await takeAttempt(db, `${action}:ip:${clientIp(request)}`, { limit: AUTH_IP_LIMIT, now });
  let emailOk = true;
  if (email) emailOk = await takeAttempt(db, `${action}:email:${await sha256Hex(String(email).toLowerCase())}`, { limit: AUTH_EMAIL_LIMIT, now });
  return ipOk && emailOk;
}

export const RATE_LIMITED_MESSAGE = "Too many attempts. Please wait a few minutes and try again.";
export const retryAfterSeconds = (now = Date.now()) => String(Math.ceil((AUTH_WINDOW_MS - (now % AUTH_WINDOW_MS)) / 1000));
