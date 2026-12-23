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
      await db
        .prepare("DELETE FROM auth_attempts WHERE rowid IN (SELECT rowid FROM auth_attempts WHERE window_start < ? LIMIT 200)")
        .bind(windowStart - AUTH_WINDOW_MS * 4)
        .run();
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
 * Charges one `action` attempt to the caller's IP and, when an email is given, to the (email, caller's address) pair. Both
 * counters are charged on every call (no short-circuit), so an attacker cannot probe one limit without spending the other.
 * True when allowed. Used by signup. The email bucket is keyed on the caller's own address too (it used to be per email
 * across all addresses): ten requests from strangers for one address must not stop that address's real owner from
 * signing up. Login and forgot-password use the per-(email, address) schemes below.
 */
export async function allowAuthAttempt(db, request, action, email = null, now = Date.now()) {
  const ip = clientIp(request);
  const ipOk = await takeAttempt(db, `${action}:ip:${ip}`, { limit: AUTH_IP_LIMIT, now });
  let emailOk = true;
  if (email) emailOk = await takeAttempt(db, `${action}:pair:${await sha256Hex(String(email).toLowerCase())}:${ip}`, { limit: AUTH_EMAIL_LIMIT, now });
  return ipOk && emailOk;
}

/** Per-email failures (across all addresses) after which a login is slowed. */
export const LOGIN_GLOBAL_SLOW_AFTER = 100;
/**
 * Per-email failures (across all addresses) in one window after which only addresses that have signed in to that account
 * before may keep trying it. Below this nobody is refused on the email's total, so a few strangers cannot lock the owner out;
 * above it the slowdown alone is not a cap (parallel requests absorb it), so unknown addresses are refused outright.
 */
export const LOGIN_GLOBAL_REFUSE_AFTER = 300;
const GLOBAL_COUNTER_CAP = 100_000;
/** Addresses remembered per customer (most recent first). */
export const KNOWN_ADDRESS_LIMIT = 10;

const addressHash = (ip) => sha256Hex(`login-address:${ip}`);

/** Remembers the caller's address (hashed /64-or-IPv4 key) as one this customer has signed in from; keeps the 10 most recent. Best effort. */
export async function recordKnownAddress(db, userId, request, now = new Date()) {
  try {
    const hash = await addressHash(clientIp(request));
    await db
      .prepare("INSERT INTO login_known_addresses (user_id, addr_hash, last_at) VALUES (?, ?, ?) ON CONFLICT(user_id, addr_hash) DO UPDATE SET last_at = excluded.last_at")
      .bind(userId, hash, now.toISOString())
      .run();
    await db
      .prepare("DELETE FROM login_known_addresses WHERE user_id = ? AND addr_hash NOT IN (SELECT addr_hash FROM login_known_addresses WHERE user_id = ? ORDER BY last_at DESC, addr_hash LIMIT ?)")
      .bind(userId, userId, KNOWN_ADDRESS_LIMIT)
      .run();
  } catch (err) {
    console.error("recording known address failed", err);
  }
}

export async function isKnownAddress(db, email, request) {
  const user = await db.prepare("SELECT id FROM users WHERE email = ?").bind(String(email).toLowerCase()).first();
  if (!user) return false;
  const row = await db
    .prepare("SELECT 1 AS ok FROM login_known_addresses WHERE user_id = ? AND addr_hash = ?")
    .bind(user.id, await addressHash(clientIp(request)))
    .first();
  return !!row;
}

/**
 * Login limiter. Charges the (email, address) bucket (AUTH_EMAIL_LIMIT per window) and the address bucket (AUTH_IP_LIMIT)
 * BEFORE any password work, so a flood cannot burn PBKDF2 time and concurrent requests cannot overshoot. Only the
 * caller's own address can be locked by those two: ten bad logins from ten other addresses leave the owner's address untouched.
 * A per-email failure counter across all addresses slows the answer once it passes LOGIN_GLOBAL_SLOW_AFTER, and once it
 * passes LOGIN_GLOBAL_REFUSE_AFTER refuses (429, the same reply as any limit) every address that has no earlier successful
 * login for that email. The counter is incremented first and read after, so parallel requests cannot all slip under the cap.
 * It never depends on whether the email has an account (an unknown email is refused identically). The owner's known
 * addresses always get through; a new address signs in via password reset.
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
  await takeAttempt(db, globalBucket, { limit: GLOBAL_COUNTER_CAP, now });
  const failuresIncludingThis = await peekAttempts(db, globalBucket, now);
  if (failuresIncludingThis > LOGIN_GLOBAL_REFUSE_AFTER && !(await isKnownAddress(db, email, request))) {
    await refundAttempt(db, globalBucket, now);
    await refundAttempt(db, pairBucket, now);
    await refundAttempt(db, ipBucket, now);
    return { allowed: false, slow: false, release: async () => {} };
  }
  return {
    allowed: true,
    slow: failuresIncludingThis - 1 >= LOGIN_GLOBAL_SLOW_AFTER,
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

/** Reset mails per (account, requesting address) per window: a person who asks twice still gets two links, a flood does not. */
export const FORGOT_SEND_PAIR_LIMIT = 2;
/**
 * Reset mails per account per 24 hours that requests from addresses the account has never signed in from (or reset from)
 * may cause in total. It only protects the mailbox from a distributed flood; it is NOT a lockout: the account's own known
 * addresses are not counted against it, and links mailed earlier stay valid for their hour, so the owner can always use one.
 */
export const RESET_STRANGER_DAILY_CAP = 24;

/** Counts one mail for this (account, requesting address) pair; false once FORGOT_SEND_PAIR_LIMIT is used up in the window. */
export async function allowForgotSend(db, request, email, now = Date.now()) {
  const emailHash = await sha256Hex(String(email).toLowerCase());
  return takeAttempt(db, `forgot:send:${emailHash}:${clientIp(request)}`, { limit: FORGOT_SEND_PAIR_LIMIT, now });
}

/** Failed redemptions of ONE token value (by hash prefix) from one address per window. */
export const TOKEN_PAIR_LIMIT = 5;
/** Failed redemptions of any token from one address per window. */
export const TOKEN_IP_LIMIT = 20;

/**
 * Limiter for endpoints that redeem a secret token or secret (reset-password, magic-login, the assist secret): guessing is
 * capped per (token-hash prefix, address) and per address. Both buckets are charged BEFORE any lookup or password work and
 * given back by release() after a SUCCESS, so only failures count and a guesser cannot probe one limit without spending the
 * other. Keyed on the caller's own address, so a stranger cannot lock the real owner out. Only a short hash prefix of the
 * token is used in the bucket name, never the token. Returns { allowed, release }.
 */
export async function beginTokenAttempt(db, request, action, token, now = Date.now()) {
  const ip = clientIp(request);
  const prefix = (await sha256Hex(`${action}-token:${String(token ?? "")}`)).slice(0, 16);
  const pairBucket = `${action}:tokpair:${prefix}:${ip}`;
  const ipBucket = `${action}:tokip:${ip}`;
  const pairOk = await takeAttempt(db, pairBucket, { limit: TOKEN_PAIR_LIMIT, now });
  const ipOk = await takeAttempt(db, ipBucket, { limit: TOKEN_IP_LIMIT, now });
  if (!pairOk || !ipOk) {
    if (pairOk) await refundAttempt(db, pairBucket, now);
    if (ipOk) await refundAttempt(db, ipBucket, now);
    return { allowed: false, release: async () => {} };
  }
  return {
    allowed: true,
    release: async () => {
      await refundAttempt(db, pairBucket, now);
      await refundAttempt(db, ipBucket, now);
    },
  };
}

export const RATE_LIMITED_MESSAGE = "Too many attempts. Please wait a few minutes and try again.";
export const retryAfterSeconds = (now = Date.now()) => String(Math.ceil((AUTH_WINDOW_MS - (now % AUTH_WINDOW_MS)) / 1000));

/**
 * Bounded cleanup of the limiter's own bookkeeping, called ONLY from the cron run (never from a customer request): counter
 * rows older than four windows, and password_resets and magic_logins older than 7 days (reset links expire after one hour, magic links after 15 minutes). Each statement
 * deletes at most `batch` rows, so a call is cheap and a backlog drains over successive calls. Never throws.
 */
export async function pruneAuthBookkeeping(db, { now = Date.now(), batch = 200 } = {}) {
  const windowStart = Math.floor(now / AUTH_WINDOW_MS) * AUTH_WINDOW_MS;
  const resetCutoff = new Date(now - 7 * 86_400_000).toISOString();
  const statements = [
    ["DELETE FROM auth_attempts WHERE rowid IN (SELECT rowid FROM auth_attempts WHERE window_start < ? LIMIT ?)", [windowStart - AUTH_WINDOW_MS * 4, batch]],
    ["DELETE FROM password_resets WHERE id IN (SELECT id FROM password_resets WHERE created_at < ? LIMIT ?)", [resetCutoff, batch]],
    // magic_logins is created on first use, so it may not exist yet
    ["DELETE FROM magic_logins WHERE id IN (SELECT id FROM magic_logins WHERE created_at < ? LIMIT ?)", [resetCutoff, batch]],
  ];
  let removed = 0;
  for (const [sql, binds] of statements) {
    try {
      const res = await db.prepare(sql).bind(...binds).run();
      removed += Number(res?.meta?.changes || 0);
    } catch (err) {
      if (/no such table/i.test(String(err?.message))) continue;
      console.error("auth bookkeeping prune failed", err);
    }
  }
  return removed;
}
