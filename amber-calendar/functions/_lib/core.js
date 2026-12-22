/**
 * Amber Calendar shared helpers (Cloudflare Pages Functions).
 *
 * EXTRACTED from amberone-site functions/_lib/core.js @ c222800 (auth, session, PBKDF2 hashing,
 * audit, notification helpers kept verbatim). Removed: billing/plan helpers, beta-invite
 * account kinds and every non-calendar table. The session cookie is renamed ac_session so an
 * AmberOne session can never authenticate here (separate accounts, separate boundary).
 */

import { SCHEMA_STATEMENTS } from "./schema.js";

export const SESSION_COOKIE = "ac_session";

export function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...headers,
    },
  });
}

export function isValidEmail(value) {
  const email = String(value || "").trim().toLowerCase();
  if (!email || email.length > 254) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}

/** Best-effort in-app notification. Never throws. */
export async function createNotification(db, { userId, kind = "info", title, body = null, href = null }) {
  if (!db || !userId || !title) return null;
  try {
    const id = uid("notif");
    await db
      .prepare(
        "INSERT INTO notifications (id, user_id, kind, title, body, href, read_at, created_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)",
      )
      .bind(id, userId, String(kind).slice(0, 40), String(title).slice(0, 200), body || null, href || null, nowIso())
      .run();
    return id;
  } catch {
    return null;
  }
}

export function nowIso() {
  return new Date().toISOString();
}

export function uid(prefix = "id") {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "")}`;
}

export async function readJson(request) {
  try {
    const body = await request.json();
    // Only a JSON object is a request body. null, an array or a bare scalar would make every `body.x` read throw.
    return body !== null && typeof body === "object" && !Array.isArray(body) ? body : {};
  } catch {
    return {};
  }
}

export function getCookie(request, name) {
  const raw = request.headers.get("Cookie") || "";
  const parts = raw.split(";").map((p) => p.trim());
  for (const part of parts) {
    const i = part.indexOf("=");
    if (i === -1) continue;
    if (part.slice(0, i) === name) {
      // A malformed escape (ac_session=%E0%A4%A) must read as "no cookie", not throw out of every authenticated endpoint.
      try {
        return decodeURIComponent(part.slice(i + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function sessionCookie(token, request, maxAgeSec = 60 * 60 * 24 * 30) {
  const secure = request ? new URL(request.url).protocol === "https:" : false;
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure ? "; Secure" : ""}`;
}

export function clearSessionCookie(request) {
  const secure = request ? new URL(request.url).protocol === "https:" : false;
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`;
}

export async function sha256Hex(value) {
  const data = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Password hashing cost.
 *
 * This was a bare `10_000`, commented "kept modest for Cloudflare Pages
 * Functions CPU limits". Ten thousand is roughly sixty times weaker than
 * current guidance for PBKDF2-HMAC-SHA256, so a leaked users table would give
 * up weak passwords about sixty times faster than it should.
 *
 * It could not simply be raised. Every stored hash was derived at whatever the
 * constant said at the time, and nothing recorded which — so changing the
 * number would have invalidated every hash in the table and locked out every
 * existing user permanently. That is why `password_iterations` now travels with
 * each row: a hash can always be verified at the cost it was actually created
 * with, whatever the current target happens to be.
 *
 * Measured on WebCrypto, one derivation, median of five:
 *
 *      10,000 →  1.7 ms      150,000 → 22.3 ms
 *      50,000 →  7.6 ms      210,000 → 31.3 ms
 *     100,000 → 15.2 ms      600,000 → 90.1 ms
 *
 * The default is 100,000 — ten times the old cost, and comfortably inside the
 * CPU budget of any paid Workers plan. It is read from the environment so it can
 * be tuned without a code change: raise it as far as the plan's CPU limit
 * allows, and because each row carries its own count, changing it is safe at any
 * time. Nobody is locked out; users re-hash at the new cost the next time they
 * sign in successfully.
 */
export const PBKDF2_DEFAULT_ITERATIONS = 100_000;

/** Cost used for hashes created from now on. */
export function targetIterations(env) {
  const raw = Number(env?.PBKDF2_ITERATIONS ?? 0);
  return Number.isFinite(raw) && raw >= 10_000 ? Math.floor(raw) : PBKDF2_DEFAULT_ITERATIONS;
}

/**
 * The cost a stored hash was created with.
 *
 * Rows written before `password_iterations` existed have NULL there, and every
 * one of those was derived at the old constant — so NULL means 10,000. Getting
 * this wrong in either direction locks people out, which is why it is a named
 * function rather than an inline `|| default`.
 */
export const PBKDF2_LEGACY_ITERATIONS = 10_000;

export function iterationsForStoredHash(row) {
  const stored = Number(row?.password_iterations ?? 0);
  return Number.isFinite(stored) && stored > 0 ? Math.floor(stored) : PBKDF2_LEGACY_ITERATIONS;
}

export async function hashPassword(password, saltHex, iterations = PBKDF2_DEFAULT_ITERATIONS) {
  const salt = hexToBytes(saltHex);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, [
    "deriveBits",
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    key,
    256,
  );
  return bytesToHex(new Uint8Array(bits));
}

/**
 * Constant-time string comparison.
 *
 * `a === b` on a password hash short-circuits at the first differing character,
 * so how long the comparison takes leaks how much of the hash was matched. That
 * is a narrow channel — an attacker has to guess the stored hash rather than the
 * password — but it costs nothing to close and there is no reason to leave a
 * credential check data-dependent.
 */
export function timingSafeEqual(a, b) {
  const x = String(a ?? "");
  const y = String(b ?? "");
  let diff = x.length ^ y.length;
  const len = Math.max(x.length, y.length);
  for (let i = 0; i < len; i++) diff |= (x.charCodeAt(i) || 0) ^ (y.charCodeAt(i) || 0);
  return diff === 0;
}

export function randomSaltHex(bytes = 16) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return bytesToHex(arr);
}

export function randomToken(bytes = 32) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return bytesToHex(arr);
}

function bytesToHex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export async function createSession(db, userId, { maxAgeSec } = {}) {
  const token = randomToken(32);
  const tokenHash = await sha256Hex(token);
  const id = uid("sess");
  const created = nowIso();
  const ttl = Number.isFinite(maxAgeSec) && maxAgeSec > 0 ? Math.floor(maxAgeSec) : 60 * 60 * 24 * 30;
  const expires = new Date(Date.now() + ttl * 1000).toISOString();
  await db
    .prepare(
      "INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(id, userId, tokenHash, expires, created)
    .run();
  return { token, expires };
}

export async function getUserFromRequest(db, request) {
  if (!db) return null;
  await ensureSchema(db);
  const token = getCookie(request, SESSION_COOKIE);
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  const row = await db
    .prepare(
      `SELECT u.id, u.email, u.name, u.plan_slug, u.subscription_status, s.id AS session_id
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ?
       LIMIT 1`,
    )
    .bind(tokenHash, nowIso())
    .first();
  if (!row) return null;
  return row;
}

export function originFrom(request) {
  const url = new URL(request.url);
  return `${url.protocol}//${url.host}`;
}

export function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    planSlug: row.plan_slug || null,
    subscriptionStatus: row.subscription_status || "none",
  };
}

export async function ensureSchema(db) {
  if (!db || ensureSchema._done) return;
  for (const sql of SCHEMA_STATEMENTS) await db.prepare(sql).run();
  ensureSchema._done = true;
}


/** Record an audit trail entry. Never throws — audit failures must not break the primary action. */
export async function writeAudit(db, { userId, action, resourceType = null, resourceId = null, meta = null }) {
  if (!db || !action) return;
  try {
    await db
      .prepare(
        "INSERT INTO audit_logs (id, user_id, action, resource_type, resource_id, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        uid("audit"),
        userId || null,
        action,
        resourceType,
        resourceId,
        meta ? JSON.stringify(meta) : null,
        nowIso(),
      )
      .run();
  } catch {
    // audit logging is best-effort
  }
}
