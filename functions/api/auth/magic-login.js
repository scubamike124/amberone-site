import {
  createSession,
  ensureSchema,
  hashPassword,
  isValidEmail,
  json,
  nowIso,
  randomSaltHex,
  randomToken,
  readJson,
  safeNextPath,
  sessionCookie,
  sha256Hex,
  targetIterations,
  timingSafeEqual,
  uid,
  writeAudit,
} from "../../_lib/core.js";
import { isBetaAccount } from "../../_lib/beta.js";
import { RATE_LIMITED_MESSAGE, beginTokenAttempt, retryAfterSeconds, takeAttempt, AUTH_IP_LIMIT, clientIp } from "../../_lib/rate-limit.js";

const DEFAULT_NEXT = "/dashboard/connections";
/** A magic link is good for 15 minutes from creation, whatever its stored expiry says. */
const MAGIC_TTL_MS = 15 * 60_000;
/** At most one link per email per 5 minutes and six per 24 hours, whoever asks (same scheme as forgot-password). */
const MAGIC_MIN_GAP_MS = 5 * 60_000;
const MAGIC_MAX_PER_DAY = 6;
/** Sent on every response that can carry or follow a token: the link must not leak through Referer, and is never cached. */
const NO_LEAK = { "Referrer-Policy": "no-referrer", "Cache-Control": "no-store" };

async function ensureMagicTable(db) {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS magic_logins (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  next_path TEXT,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
)`,
    )
    .run();
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_magic_logins_hash ON magic_logins(token_hash)`).run();
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_magic_logins_user_created ON magic_logins(user_id, created_at)`).run();
}

/** Addresses on this suffix are the platform's own assist accounts (for example owner-assist@amberone.local). */
const ASSIST_DEFAULT_SUFFIX = "@amberone.local";

/**
 * The assist secret may sign in only as an account that exists for assist and testing: an assist address (the built-in
 * suffix, or any entry of the ASSIST_LOGIN_EMAILS list: exact addresses, or "@domain" suffixes) or an existing beta account.
 * It can no longer sign in as, or create, an account for an arbitrary customer address.
 */
async function assistMayUse(db, env, email) {
  const list = String(env.ASSIST_LOGIN_EMAILS || "")
    .split(",")
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
  if (email.endsWith(ASSIST_DEFAULT_SUFFIX)) return true;
  if (list.some((entry) => (entry.startsWith("@") ? email.endsWith(entry) : email === entry))) return true;
  const existing = await db.prepare("SELECT account_kind, plan_slug FROM users WHERE email = ?").bind(email).first();
  return Boolean(existing) && isBetaAccount(existing);
}

async function ensureAssistUser(db, email, name, env) {
  const existing = await db.prepare("SELECT id, email, name FROM users WHERE email = ?").bind(email).first();
  if (existing) return existing;
  const id = uid("user");
  const salt = randomSaltHex();
  // The password here is a random token nobody ever learns, but it is still a
  // credential sitting in the table, so it is created at the current target and
  // records its cost like any other.
  const iterations = targetIterations(env);
  const passwordHash = await hashPassword(randomToken(24), salt, iterations);
  const ts = nowIso();
  await db
    .prepare(
      `INSERT INTO users (id, email, name, password_hash, password_salt, password_iterations, stripe_customer_id, plan_slug, subscription_status, stripe_subscription_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, 'none', NULL, ?, ?)`,
    )
    .bind(id, email, name, passwordHash, salt, iterations, ts, ts)
    .run();
  return { id, email, name };
}

/** POST { email?, next? } with X-Assist-Secret → one-time login URL */
export async function onRequestPost(context) {
  try {
    const db = context.env.DB;
    if (!db) return json({ error: "Database not configured" }, 503);
    await ensureSchema(db);
    await ensureMagicTable(db);

    // Wrong-secret guessing is capped per address (the secret is charged first and given back when it is right), and the
    // comparison is constant-time. The secret itself is never logged or echoed.
    const secret = context.env.ASSIST_LOGIN_SECRET;
    const provided = context.request.headers.get("X-Assist-Secret") || "";
    const gate = await beginTokenAttempt(db, context.request, "magicsecret", provided);
    if (!gate.allowed) return json({ error: RATE_LIMITED_MESSAGE }, 429, { "Retry-After": retryAfterSeconds(), ...NO_LEAK });
    if (!secret || !timingSafeEqual(provided, secret)) return json({ error: "Unauthorized" }, 401, NO_LEAK);
    await gate.release();

    // Per-address ceiling on link requests, on top of the per-email limit below.
    if (!(await takeAttempt(db, `magic:req:${clientIp(context.request)}`, { limit: AUTH_IP_LIMIT }))) {
      return json({ error: RATE_LIMITED_MESSAGE }, 429, { "Retry-After": retryAfterSeconds(), ...NO_LEAK });
    }

    const body = await readJson(context.request);
    const email = String(body.email || "owner-assist@amberone.local").trim().toLowerCase();
    if (!isValidEmail(email)) return json({ error: "Valid email required" }, 400, NO_LEAK);
    if (!(await assistMayUse(db, context.env, email))) {
      return json({ error: "This address is not enabled for assist sign-in.", code: "assist_not_allowed" }, 403, NO_LEAK);
    }
    const nextPath = safeNextPath(body.next, DEFAULT_NEXT);
    const name = String(body.name || "AmberOne Owner").trim().slice(0, 120) || "AmberOne Owner";

    const user = await ensureAssistUser(db, email, name, context.env);
    const token = randomToken(32);
    const tokenHash = await sha256Hex(token);
    const id = uid("magic");
    const nowMs = Date.now();
    const created = new Date(nowMs).toISOString();
    const expires = new Date(nowMs + MAGIC_TTL_MS).toISOString();

    // One link per account per 5 minutes and six per 24 hours, as ONE statement so parallel requests cannot both pass. The
    // refusal is the same for an address that has an account and one that did not before this request.
    const inserted = await db
      .prepare(
        `INSERT INTO magic_logins (id, user_id, token_hash, next_path, expires_at, used_at, created_at)
         SELECT ?, ?, ?, ?, ?, NULL, ?
         WHERE (SELECT COUNT(*) FROM magic_logins WHERE user_id = ? AND created_at > ?) = 0
           AND (SELECT COUNT(*) FROM magic_logins WHERE user_id = ? AND created_at > ?) < ?`,
      )
      .bind(
        id,
        user.id,
        tokenHash,
        nextPath,
        expires,
        created,
        user.id,
        new Date(nowMs - MAGIC_MIN_GAP_MS).toISOString(),
        user.id,
        new Date(nowMs - 24 * 3_600_000).toISOString(),
        MAGIC_MAX_PER_DAY,
      )
      .run();
    if (inserted?.meta?.changes !== 1) {
      return json({ error: "A sign-in link was requested recently. Please wait a few minutes and try again." }, 429, {
        "Retry-After": "300",
        ...NO_LEAK,
      });
    }
    // Only the newest link works: any earlier unused link for this account is withdrawn.
    await db.prepare("UPDATE magic_logins SET used_at = ? WHERE user_id = ? AND id != ? AND used_at IS NULL").bind(created, user.id, id).run();
    await writeAudit(db, { userId: user.id, action: "auth.magic_issued", resourceType: "magic_login", resourceId: id });

    const origin = new URL(context.request.url);
    const url = `${origin.protocol}//${origin.host}/api/auth/magic-login?token=${encodeURIComponent(token)}`;
    return json({ ok: true, url, expiresAt: expires, email: user.email, next: nextPath }, 200, NO_LEAK);
  } catch (err) {
    console.error("magic-login issue failed", String(err?.message || "error").slice(0, 200));
    return json({ error: "Sign-in link failed" }, 500, NO_LEAK);
  }
}

/** A failed redemption: a redirect to the login page. Same shape for every failure, never carrying the token. */
function refuse(origin, code) {
  return new Response(null, { status: 302, headers: { Location: new URL(`/login?error=${code}`, origin).toString(), ...NO_LEAK } });
}

/** GET ?token= → set session cookie and redirect into dashboard */
export async function onRequestGet(context) {
  try {
    const db = context.env.DB;
    if (!db) return json({ error: "Database not configured" }, 503, NO_LEAK);
    await ensureSchema(db);
    await ensureMagicTable(db);

    const url = new URL(context.request.url);
    const token = String(url.searchParams.get("token") || "");
    if (!token) return json({ error: "token required" }, 400, NO_LEAK);

    // Guessing is limited per (token, address) and per address, charged before the lookup and given back on success.
    const attempt = await beginTokenAttempt(db, context.request, "magic", token);
    if (!attempt.allowed) {
      return new Response(null, {
        status: 302,
        headers: { Location: new URL("/login?error=magic_limited", url.origin).toString(), "Retry-After": retryAfterSeconds(), ...NO_LEAK },
      });
    }

    const tokenHash = await sha256Hex(token);
    const row = await db
      .prepare("SELECT id, user_id, token_hash, next_path, expires_at, used_at, created_at FROM magic_logins WHERE token_hash = ? LIMIT 1")
      .bind(tokenHash)
      .first();
    if (!row || !timingSafeEqual(row.token_hash, tokenHash) || row.used_at) return refuse(url.origin, "magic_used");
    const now = nowIso();
    if (row.expires_at <= now || Date.parse(row.created_at) + MAGIC_TTL_MS < Date.now()) return refuse(url.origin, "magic_expired");

    // Single use, atomically: whichever request flips used_at first wins; any parallel one finds no row to change.
    const claimed = await db
      .prepare("UPDATE magic_logins SET used_at = ? WHERE id = ? AND used_at IS NULL AND expires_at > ?")
      .bind(now, row.id, now)
      .run();
    if (claimed?.meta?.changes !== 1) return refuse(url.origin, "magic_used");

    const session = await createSession(db, row.user_id);
    await attempt.release();
    await writeAudit(db, { userId: row.user_id, action: "auth.magic_redeemed", resourceType: "magic_login", resourceId: row.id });

    return new Response(null, {
      status: 302,
      headers: {
        Location: safeNextPath(row.next_path, DEFAULT_NEXT),
        "Set-Cookie": sessionCookie(session.token, context.request),
        ...NO_LEAK,
      },
    });
  } catch (err) {
    console.error("magic-login redeem failed", String(err?.message || "error").slice(0, 200));
    return json({ error: "Sign-in failed" }, 500, NO_LEAK);
  }
}
