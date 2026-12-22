/**
 * Fixed-window attempt limiter for the unauthenticated auth endpoints (login, signup, forgot-password), backed by D1.
 * Same pattern as the talk_usage and email_usage counters: one row per (key, window), one atomic upsert that only
 * counts while under the limit, so concurrent requests cannot overshoot. Per customer/IP, never global, so one noisy
 * address or one targeted email cannot lock anyone else out.
 *
 * Email keys are hashed, so the table never holds an address. Login counts failures only, per (email, address); the
 * replies are generic and do not reveal whether an address has an account.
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

/**
 * The client address used as a limiter key. IPv4 is used as is. IPv6 is reduced to its /64 prefix, because one
 * subscriber normally holds a whole /64 and can rotate the low 64 bits freely; keying on the full address would give
 * them a fresh limit per request. An IPv4-mapped address (::ffff:a.b.c.d) is the IPv4 address.
 */
export function clientIp(request) {
  const raw = String(request.headers.get("CF-Connecting-IP") || "unknown").trim().slice(0, 64).toLowerCase();
  if (!raw.includes(":")) return raw;
  const mapped = raw.match(/^(?:0*:)*:?ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mapped) return mapped[1];
  let addr = raw.replace(/%.*$/, "");
  if (/\d+\.\d+\.\d+\.\d+$/.test(addr)) return addr; // some other embedded-IPv4 form: keep whole, it is not a /64 client
  const halves = addr.split("::");
  if (halves.length > 2) return raw;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (halves.length === 1 && head.length !== 8) return raw;
  const groups = halves.length === 2 ? [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill("0"), ...tail] : head;
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return raw;
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

/** Atomically undoes one counted attempt (used to take a successful login back out of its failure buckets). */
export async function refundAttempt(db, bucket, now = Date.now()) {
  const windowStart = Math.floor(now / AUTH_WINDOW_MS) * AUTH_WINDOW_MS;
  try {
    await db.prepare("UPDATE auth_attempts SET attempts = attempts - 1 WHERE bucket = ? AND window_start = ? AND attempts > 0").bind(bucket, windowStart).run();
  } catch {
    // best effort: a failed refund only leaves one extra failure on the books
  }
}

/** Attempts currently counted in `bucket`'s window (0 when none). */
export async function peekAttempts(db, bucket, now = Date.now()) {
  const windowStart = Math.floor(now / AUTH_WINDOW_MS) * AUTH_WINDOW_MS;
  const row = await db.prepare("SELECT attempts FROM auth_attempts WHERE bucket = ? AND window_start = ?").bind(bucket, windowStart).first();
  return Number(row?.attempts || 0);
}

/**
 * Charges one `action` attempt to the caller's IP and to the email (when given). Both counters are charged on every
 * call (no short-circuit), so an attacker cannot probe one limit without spending the other. True when allowed.
 * Used by signup, where an address already registered is a 409 anyway; login and forgot-password use the per-(email,
 * address) schemes below so that nobody who merely knows an email can lock its owner out.
 */
export async function allowAuthAttempt(db, request, action, email = null, now = Date.now()) {
  const ipOk = await takeAttempt(db, `${action}:ip:${clientIp(request)}`, { limit: AUTH_IP_LIMIT, now });
  let emailOk = true;
  if (email) emailOk = await takeAttempt(db, `${action}:email:${await sha256Hex(String(email).toLowerCase())}`, { limit: AUTH_EMAIL_LIMIT, now });
  return ipOk && emailOk;
}

/** Per-email failures (across all addresses) after which a login is slowed. It is never refused on this count alone. */
export const LOGIN_GLOBAL_SLOW_AFTER = 100;
const GLOBAL_COUNTER_CAP = 100_000;

/**
 * Login limiter. Charges the (email, address) bucket (AUTH_EMAIL_LIMIT per window) and the address bucket (AUTH_IP_LIMIT)
 * BEFORE any password work, so a flood cannot burn PBKDF2 time and concurrent requests cannot overshoot. Only the
 * caller's own address can be locked: ten bad logins from ten other addresses leave the owner's address untouched, so the
 * right password from the owner's address always succeeds unless that address has itself failed too often.
 * A separate per-email failure counter across all addresses never refuses anyone; it only reports `slow: true` once it is
 * high, so the caller can delay the answer.
 * Returns { allowed, slow, release }. Call release() after a SUCCESSFUL login: it takes the attempt back out of the
 * buckets, so only failures count.
 */
export async function beginLogin(db, request, email, now = Date.now()) {
  const ip = clientIp(request);
  const emailHash = await sha256Hex(String(email).toLowerCase());
  const pairBucket = `login:pair:${emailHash}:${ip}`;
  const ipBucket = `login:ip:${ip}`;
  const globalBucket = `login:email:${emailHash}`;
  const pairOk = await takeAttempt(db, pairBucket, { limit: AUTH_EMAIL_LIMIT, now });
  const ipOk = await takeAttempt(db, ipBucket, { limit: AUTH_IP_LIMIT, now });
  if (!pairOk || !ipOk) {
    // Refused attempts were not charged to the bucket that refused them, but the other one was; give that back so a
    // refusal costs nothing further (the guesser is already blocked, and an innocent address is not drained).
    if (pairOk) await refundAttempt(db, pairBucket, now);
    if (ipOk) await refundAttempt(db, ipBucket, now);
    return { allowed: false, slow: false, release: async () => {} };
  }
  const failuresSoFar = await peekAttempts(db, globalBucket, now);
  await takeAttempt(db, globalBucket, { limit: GLOBAL_COUNTER_CAP, now });
  return {
    allowed: true,
    slow: failuresSoFar >= LOGIN_GLOBAL_SLOW_AFTER,
    release: async () => {
      await refundAttempt(db, pairBucket, now);
      await refundAttempt(db, ipBucket, now);
      await refundAttempt(db, globalBucket, now);
    },
  };
}

/**
 * Forgot-password limiter: per (email, address) and per address. The FIRST request for an email from a given address in
 * a window is never dropped because of what other addresses did (a person who knows an email cannot silence the owner's
 * reset), while one address cannot repeat itself or fan out across many emails. True when the reset may be sent.
 */
export async function allowForgotAttempt(db, request, email, now = Date.now()) {
  const ip = clientIp(request);
  const emailHash = await sha256Hex(String(email).toLowerCase());
  const pairOk = await takeAttempt(db, `forgot:pair:${emailHash}:${ip}`, { limit: AUTH_EMAIL_LIMIT, now });
  const ipOk = await takeAttempt(db, `forgot:ip:${ip}`, { limit: AUTH_IP_LIMIT, now });
  return pairOk && ipOk;
}

export const RATE_LIMITED_MESSAGE = "Too many attempts. Please wait a few minutes and try again.";
export const retryAfterSeconds = (now = Date.now()) => String(Math.ceil((AUTH_WINDOW_MS - (now % AUTH_WINDOW_MS)) / 1000));
