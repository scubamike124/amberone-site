/**
 * Abuse hardening of the two token-redeeming auth endpoints: reset-password and magic-login.
 *
 * Runs the real Pages Function handlers against an in-memory SQLite database (node:sqlite, Node 22+) behind a tiny
 * D1-compatible shim. No network, no Cloudflare, no deployed data. Secrets below are test fixtures only.
 *   node --no-warnings scripts/auth-token-hardening.test.mjs
 */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { ensureSchema, hashPassword, randomSaltHex, nowIso, uid, sha256Hex } from "../functions/_lib/core.js";
import { onRequestPost as resetPost } from "../functions/api/auth/reset-password.js";
import { onRequestPost as forgotPost } from "../functions/api/auth/forgot-password.js";
import { onRequestPost as magicPost, onRequestGet as magicGet } from "../functions/api/auth/magic-login.js";

function makeD1() {
  const sqlite = new DatabaseSync(":memory:");
  const norm = (v) => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : v);
  const wrap = (sql, args = []) => ({
    bind: (...a) => wrap(sql, a.map(norm)),
    first: async () => sqlite.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
    run: async () => ({ success: true, meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } }),
  });
  return { prepare: (sql) => wrap(sql), raw: sqlite };
}

let failures = 0;
async function check(label, fn) {
  try {
    await fn();
    console.log(`  PASS  ${label}`);
  } catch (e) {
    failures++;
    console.log(`  FAIL  ${label} — ${e.message.split("\n")[0]}`);
  }
}

const ASSIST = "test-fixture-assist-secret";
const OLD_PW = "old-password-123";
async function freshDb() {
  const db = makeD1();
  ensureSchema._done = false;
  await ensureSchema(db);
  return db;
}
async function addUser(db, email, name = "Owner") {
  const id = uid("user");
  const salt = randomSaltHex();
  const t = nowIso();
  db.raw
    .prepare("INSERT INTO users (id,email,name,password_hash,password_salt,password_iterations,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
    .run(id, email, name, await hashPassword(OLD_PW, salt, 1000), salt, 1000, t, t);
  return { id, email };
}
const count = (db, sql, ...a) => db.raw.prepare(sql).get(...a).n;
const slim = async (res) => ({ status: res.status, headers: res.headers, text: await res.text() });
const parse = (r) => ({ ...r, body: (() => { try { return JSON.parse(r.text); } catch { return null; } })() });

const call = (handler, db, path, { method = "POST", body, ip, env = {}, headers = {} } = {}) =>
  handler({
    env: { DB: db, AUTH_SLOWDOWN_MS: "0", ASSIST_LOGIN_SECRET: ASSIST, ASSIST_LOGIN_EMAILS: "@example.test", ...env },
    request: new Request(`https://amberone.test${path}`, {
      method,
      headers: { "content-type": "application/json", ...(ip ? { "CF-Connecting-IP": ip } : {}), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  }).then(slim).then(parse);

const reset = (db, token, password, ip = "198.51.100.1", env) => call(resetPost, db, "/api/auth/reset-password", { body: { token, password }, ip, env });
const magicIssue = (db, email, ip = "203.0.113.9", extra = {}, secret = ASSIST) =>
  call(magicPost, db, "/api/auth/magic-login", { body: { email, ...extra }, ip, headers: { "X-Assist-Secret": secret } });
const magicRedeem = (db, token, ip = "198.51.100.1") =>
  call(magicGet, db, `/api/auth/magic-login?token=${encodeURIComponent(token)}`, { method: "GET", ip });
const tokenOf = (url) => new URL(url).searchParams.get("token");
const ageRows = (db, table, userId, minutes) =>
  db.raw.prepare(`UPDATE ${table} SET created_at = strftime('%Y-%m-%dT%H:%M:%fZ', created_at, ?) WHERE user_id = ?`).run(`-${minutes} minutes`, userId);

/** Issues a reset through the real forgot-password handler and returns the token from the mailed link. */
async function issueReset(db, email, ip = "198.51.100.1") {
  const realFetch = globalThis.fetch;
  let html = "";
  globalThis.fetch = async (_u, init) => ((html = JSON.parse(init.body).html), Response.json({ id: "m" }));
  try {
    await call(forgotPost, db, "/api/auth/forgot-password", { body: { email }, ip, env: { RESEND_API_KEY: "k", EMAIL_FROM: "AmberOne <a@example.com>" } });
  } finally {
    globalThis.fetch = realFetch;
  }
  const m = html.match(/token=([0-9a-f]+)/);
  return { token: m ? m[1] : null, html };
}
async function withSession(db, userId) {
  const tok = uid("t");
  db.raw.prepare("INSERT INTO sessions (id,user_id,token_hash,expires_at,created_at) VALUES (?,?,?,?,?)").run(uid("sess"), userId, await sha256Hex(tok), new Date(Date.now() + 1e9).toISOString(), nowIso());
}

console.log("\n=== reset-password: rate limits ===");
await check("repeating one bad token from one address is cut off at 5 (429 + Retry-After)", async () => {
  const db = await freshDb();
  const s = [];
  for (let i = 0; i < 8; i++) s.push((await reset(db, "a".repeat(64), "new-password-1", "192.0.2.9")).status);
  assert.deepEqual(s.slice(0, 5), [400, 400, 400, 400, 400]);
  assert.equal(s[5], 429);
  const r = await reset(db, "a".repeat(64), "new-password-1", "192.0.2.9");
  assert.ok(r.headers.get("Retry-After"));
});
await check("20 different wrong tokens from one address are the cap, then 429; other addresses unaffected", async () => {
  const db = await freshDb();
  const u = await addUser(db, "owner@example.test");
  const { token } = await issueReset(db, u.email);
  assert.ok(token);
  let ok = 0;
  for (let i = 0; i < 25; i++) if ((await reset(db, (i + "").padStart(64, "0"), "new-password-1", "192.0.2.9")).status === 400) ok++;
  assert.equal(ok, 20);
  assert.equal((await reset(db, token, "new-password-1", "192.0.2.9")).status, 429, "the guesser's address stays blocked, even for the right token");
  assert.equal((await reset(db, token, "new-password-1", "198.51.100.7")).status, 200, "the owner on another address is unaffected");
});
await check("a successful reset does not count against the limit (25 successes from one address)", async () => {
  const db = await freshDb();
  const u = await addUser(db, "owner@example.test");
  for (let i = 0; i < 25; i++) {
    ageRows(db, "password_resets", u.id, 1500); // keep the mail limiter out of the way: this test is about the redeem limiter
    const { token } = await issueReset(db, u.email, `198.51.100.${i + 1}`);
    assert.equal((await reset(db, token, `new-password-${i}`, "192.0.2.50")).status, 200, `reset ${i}`);
  }
});
await check("a too-short password is rejected without revealing token validity and without consuming the token", async () => {
  const db = await freshDb();
  const u = await addUser(db, "owner@example.test");
  const { token } = await issueReset(db, u.email);
  const bad = await reset(db, "f".repeat(64), "short", "192.0.2.60");
  const good = await reset(db, token, "short", "192.0.2.60");
  assert.equal(bad.status, 400);
  assert.deepEqual(good.body, bad.body, "same answer for a real and an invalid token");
  assert.equal((await reset(db, token, "exactly8", "192.0.2.60")).status, 200, "token still usable, 8 chars accepted");
});

console.log("\n=== reset-password: token handling ===");
await check("tokens are stored only hashed; the raw token is never in the database", async () => {
  const db = await freshDb();
  const u = await addUser(db, "owner@example.test");
  const { token } = await issueReset(db, u.email);
  const row = db.raw.prepare("SELECT * FROM password_resets").get();
  assert.equal(row.token_hash, await sha256Hex(token));
  assert.ok(!JSON.stringify(db.raw.prepare("SELECT * FROM password_resets").all()).includes(token));
});
await check("single use, atomically: 6 parallel redemptions of one token produce exactly one success", async () => {
  const db = await freshDb();
  const u = await addUser(db, "owner@example.test");
  const { token } = await issueReset(db, u.email);
  const rs = await Promise.all(Array.from({ length: 6 }, (_, i) => reset(db, token, `new-password-${i}`, `198.51.100.${i + 10}`)));
  assert.equal(rs.filter((r) => r.status === 200).length, 1);
  assert.equal(rs.filter((r) => r.status === 400).length, 5);
  assert.equal((await reset(db, token, "another-password", "198.51.100.99")).status, 400, "and not again afterwards");
});
await check("a reset link expires: after 1 hour, and a row whose expiry was stretched past 1 hour is still refused", async () => {
  const db = await freshDb();
  const u = await addUser(db, "owner@example.test");
  const { token } = await issueReset(db, u.email);
  db.raw.prepare("UPDATE password_resets SET expires_at = ?").run(new Date(Date.now() - 1000).toISOString());
  assert.equal((await reset(db, token, "new-password-1")).status, 400);
  db.raw.prepare("UPDATE password_resets SET used_at = NULL, expires_at = ?, created_at = ?").run(new Date(Date.now() + 86400e3).toISOString(), new Date(Date.now() - 2 * 3600e3).toISOString());
  assert.equal((await reset(db, token, "new-password-1")).status, 400, "created two hours ago: too old whatever expires_at says");
  const forgotRow = await freshDb();
  const u2 = await addUser(forgotRow, "o2@example.test");
  await issueReset(forgotRow, u2.email);
  const r = forgotRow.raw.prepare("SELECT created_at, expires_at FROM password_resets").get();
  assert.ok(Date.parse(r.expires_at) - Date.parse(r.created_at) <= 3600e3 + 5);
});
await check("a newer request does NOT withdraw an earlier unused link (nobody can delay the owner that way); using one withdraws all the others", async () => {
  const db = await freshDb();
  const u = await addUser(db, "owner@example.test");
  const first = await issueReset(db, u.email);
  ageRows(db, "password_resets", u.id, 6);
  const second = await issueReset(db, u.email);
  assert.ok(first.token && second.token && first.token !== second.token);
  assert.equal((await reset(db, first.token, "new-password-1")).status, 200, "the earlier link still works");
  assert.equal((await reset(db, second.token, "new-password-2")).status, 400, "and using it withdrew the other link");
});
await check("invalid, used and expired links get the same generic answer; the token and hashes never appear in a response", async () => {
  const db = await freshDb();
  const u = await addUser(db, "owner@example.test");
  const { token } = await issueReset(db, u.email);
  const unknown = await reset(db, "9".repeat(64), "new-password-1", "192.0.2.70");
  assert.equal((await reset(db, token, "new-password-1", "192.0.2.71")).status, 200);
  const used = await reset(db, token, "new-password-2", "192.0.2.72");
  const { token: t2 } = await (async () => { ageRows(db, "password_resets", u.id, 6); return issueReset(db, u.email); })();
  db.raw.prepare("UPDATE password_resets SET expires_at = ? WHERE token_hash = ?").run(new Date(Date.now() - 1000).toISOString(), await sha256Hex(t2));
  const expired = await reset(db, t2, "new-password-3", "192.0.2.73");
  assert.deepEqual(used.body, unknown.body);
  assert.deepEqual(expired.body, unknown.body);
  const hash = db.raw.prepare("SELECT password_hash FROM users").get().password_hash;
  for (const r of [unknown, used, expired]) {
    assert.ok(!r.text.includes(token) && !r.text.includes(t2) && !r.text.includes(hash) && !/hash|salt/i.test(r.text));
  }
});

console.log("\n=== reset-password: account effects ===");
await check("a successful reset revokes ALL sessions of that user (and only that user), and other pending reset/magic links", async () => {
  const db = await freshDb();
  const u = await addUser(db, "owner@example.test");
  const other = await addUser(db, "other@example.test");
  for (let i = 0; i < 3; i++) await withSession(db, u.id);
  await withSession(db, other.id);
  const { token } = await issueReset(db, u.email);
  const iss = await magicIssue(db, u.email);
  assert.equal(iss.status, 200);
  const before = (await reset(db, token, "brand-new-password", "192.0.2.80"));
  assert.equal(before.status, 200);
  assert.equal(count(db, "SELECT COUNT(*) n FROM sessions WHERE user_id = ?", u.id), 0);
  assert.equal(count(db, "SELECT COUNT(*) n FROM sessions WHERE user_id = ?", other.id), 1);
  assert.equal((await magicRedeem(db, tokenOf(iss.body.url), "192.0.2.81")).headers.get("set-cookie"), null, "an outstanding magic link no longer works after a password reset");
  assert.ok(!before.text.match(/[0-9a-f]{64}/), "no hash in the response");
});
await check("the new password works and is stored at the current cost; the old one no longer matches", async () => {
  const db = await freshDb();
  const u = await addUser(db, "owner@example.test");
  const { token } = await issueReset(db, u.email);
  await reset(db, token, "brand-new-password", "192.0.2.82");
  const row = db.raw.prepare("SELECT password_hash h, password_salt s, password_iterations i FROM users WHERE id = ?").get(u.id);
  assert.equal(row.h, await hashPassword("brand-new-password", row.s, row.i));
  assert.notEqual(row.h, await hashPassword(OLD_PW, row.s, row.i));
});
await check("the reset mail escapes the user-controlled name", async () => {
  const db = await freshDb();
  const u = await addUser(db, "owner@example.test", `<img src=x onerror=alert(1)>"'&`);
  const { html } = await issueReset(db, u.email);
  assert.ok(html.length > 0);
  assert.ok(!/<img/i.test(html) && html.includes("&lt;img"), html);
});
await check("completed resets are written to the audit log (no token or hash in it)", async () => {
  const db = await freshDb();
  const u = await addUser(db, "owner@example.test");
  const { token } = await issueReset(db, u.email);
  await reset(db, token, "brand-new-password", "192.0.2.83");
  const rows = db.raw.prepare("SELECT * FROM audit_logs WHERE action LIKE 'auth.reset%'").all();
  assert.ok(rows.some((r) => r.action === "auth.reset_completed" && r.user_id === u.id));
  assert.ok(!JSON.stringify(rows).includes(token));
});

console.log("\n=== magic-login: issuing ===");
await check("wrong or missing assist secret: 401 for all, then 429 after 20 failures from one address; a correct secret elsewhere still works", async () => {
  const db = await freshDb();
  const s = [];
  for (let i = 0; i < 25; i++) s.push((await magicIssue(db, "a@example.test", "192.0.2.90", {}, `guess-${i}`)).status);
  assert.equal(s.filter((x) => x === 401).length, 20);
  assert.equal(s.filter((x) => x === 429).length, 5);
  assert.equal((await magicIssue(db, "a@example.test", "192.0.2.91")).status, 200);
});
await check("one link per email per 5 minutes and six per 24 hours; known and unknown emails get identical replies", async () => {
  const db = await freshDb();
  const known = await addUser(db, "owner@example.test");
  const first = await magicIssue(db, known.email, "203.0.113.1");
  assert.equal(first.status, 200);
  const burst = [];
  for (let i = 0; i < 5; i++) burst.push(await magicIssue(db, known.email, `203.0.113.${i + 2}`));
  assert.ok(burst.every((r) => r.status === 429 && r.headers.get("Retry-After")));
  const u1 = await magicIssue(db, "fresh@example.test", "203.0.113.20");
  assert.equal(u1.status, 200);
  const u2 = await magicIssue(db, "fresh@example.test", "203.0.113.21");
  assert.equal(u2.status, burst[0].status);
  assert.equal(u2.text, burst[0].text, "identical suppressed reply for known and unknown");
  const uid1 = db.raw.prepare("SELECT id FROM users WHERE email='owner@example.test'").get().id;
  for (let round = 0; round < 10; round++) {
    ageRows(db, "magic_logins", uid1, 6);
    await magicIssue(db, known.email, `192.0.2.${round + 100}`);
  }
  assert.equal(count(db, "SELECT COUNT(*) n FROM magic_logins WHERE user_id = ?", uid1), 6, "six per 24 hours");
});
await check("parallel requests for one email create one link", async () => {
  const db = await freshDb();
  await addUser(db, "owner@example.test");
  const rs = await Promise.all(Array.from({ length: 10 }, (_, i) => magicIssue(db, "owner@example.test", `203.0.113.${i + 1}`)));
  assert.equal(rs.filter((r) => r.status === 200).length, 1);
  assert.equal(count(db, "SELECT COUNT(*) n FROM magic_logins"), 1);
});
await check("link lifetime is at most 15 minutes and the token is stored only hashed", async () => {
  const db = await freshDb();
  const r = await magicIssue(db, "owner@example.test");
  const ttl = Date.parse(r.body.expiresAt) - Date.now();
  assert.ok(ttl > 0 && ttl <= 15 * 60e3 + 1000, `ttl ${ttl}`);
  const token = tokenOf(r.body.url);
  assert.ok(!JSON.stringify(db.raw.prepare("SELECT * FROM magic_logins").all()).includes(token));
  assert.equal(db.raw.prepare("SELECT token_hash h FROM magic_logins").get().h, await sha256Hex(token));
});
await check("an invalid email is refused instead of becoming an account", async () => {
  const db = await freshDb();
  assert.equal((await magicIssue(db, "not-an-email")).status, 400);
  assert.equal(count(db, "SELECT COUNT(*) n FROM users"), 0);
});
await check("issuing a new link invalidates the previous one", async () => {
  const db = await freshDb();
  const a = await magicIssue(db, "owner@example.test");
  const uidv = db.raw.prepare("SELECT id FROM users").get().id;
  ageRows(db, "magic_logins", uidv, 6);
  const b = await magicIssue(db, "owner@example.test", "203.0.113.50");
  assert.equal(b.status, 200);
  assert.equal((await magicRedeem(db, tokenOf(a.body.url), "192.0.2.110")).headers.get("set-cookie"), null);
  assert.ok((await magicRedeem(db, tokenOf(b.body.url), "192.0.2.111")).headers.get("set-cookie"));
});

console.log("\n=== magic-login: redirect target ===");
const EVIL = ["//evil.example", "/\\evil.example", "https://evil.example/x", "/\t/evil.example", "/\n/evil.example", "javascript:alert(1)", "evil.example", "/ /evil.example", "///evil.example", "/\\/evil.example"];
await check("no open redirect: hostile `next` values are replaced by the default, at issue and at redemption", async () => {
  for (const [i, next] of EVIL.entries()) {
    const db = await freshDb();
    const r = await magicIssue(db, "owner@example.test", `203.0.113.${i + 1}`, { next });
    assert.equal(r.status, 200);
    assert.equal(r.body.next, "/dashboard/connections", JSON.stringify(next));
    assert.equal(db.raw.prepare("SELECT next_path p FROM magic_logins").get().p, "/dashboard/connections");
    // a row planted with a hostile path (older code, manual edit) is also neutralised when redeemed
    db.raw.prepare("UPDATE magic_logins SET next_path = ?").run(next);
    const red = await magicRedeem(db, tokenOf(r.body.url), "192.0.2.120");
    assert.equal(red.status, 302);
    assert.equal(red.headers.get("location"), "/dashboard/connections", JSON.stringify(next));
  }
});
await check("a same-origin path (with query) is kept", async () => {
  const db = await freshDb();
  const r = await magicIssue(db, "owner@example.test", "203.0.113.1", { next: "/dashboard/calendar?day=2026-12-22#x" });
  assert.equal(r.body.next, "/dashboard/calendar?day=2026-12-22#x");
  assert.equal((await magicRedeem(db, tokenOf(r.body.url))).headers.get("location"), "/dashboard/calendar?day=2026-12-22#x");
});

console.log("\n=== magic-login: redeeming ===");
await check("success: session cookie flags unchanged, no-referrer, no-store, token not echoed", async () => {
  const db = await freshDb();
  const r = await magicIssue(db, "owner@example.test");
  const token = tokenOf(r.body.url);
  const red = await magicRedeem(db, token);
  assert.equal(red.status, 302);
  const c = red.headers.get("set-cookie");
  assert.match(c, /^ao_session=[0-9a-f]{64}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000; Secure$/);
  assert.equal(red.headers.get("referrer-policy"), "no-referrer");
  assert.match(red.headers.get("cache-control"), /no-store/);
  assert.ok(!(red.headers.get("location") || "").includes(token));
});
await check("failures (used, unknown, expired) also carry no-referrer/no-store, never echo the token, and look alike for unknown/used", async () => {
  const db = await freshDb();
  const r = await magicIssue(db, "owner@example.test");
  const token = tokenOf(r.body.url);
  await magicRedeem(db, token);
  const used = await magicRedeem(db, token, "192.0.2.130");
  const unknown = await magicRedeem(db, "e".repeat(64), "192.0.2.131");
  const bad = await magicRedeem(db, "<script>alert(1)</script>", "192.0.2.132");
  for (const x of [used, unknown, bad]) {
    assert.equal(x.status, 302);
    assert.equal(x.headers.get("referrer-policy"), "no-referrer");
    assert.match(x.headers.get("cache-control") || "", /no-store/);
    assert.ok(!x.headers.get("set-cookie"));
    assert.ok(!(x.headers.get("location") || "").includes(token));
    assert.ok(!(x.headers.get("location") || "").includes("script"));
  }
  assert.equal(used.headers.get("location"), unknown.headers.get("location"));
});
await check("single use, atomically: 6 parallel redemptions of one link create exactly one session", async () => {
  const db = await freshDb();
  const r = await magicIssue(db, "owner@example.test");
  const token = tokenOf(r.body.url);
  const rs = await Promise.all(Array.from({ length: 6 }, (_, i) => magicRedeem(db, token, `192.0.2.${i + 140}`)));
  assert.equal(rs.filter((x) => x.headers.get("set-cookie")).length, 1);
  assert.equal(count(db, "SELECT COUNT(*) n FROM sessions"), 1);
});
await check("an expired link is refused, and one whose expiry was stretched past 15 minutes is still refused", async () => {
  const db = await freshDb();
  const r = await magicIssue(db, "owner@example.test");
  const token = tokenOf(r.body.url);
  db.raw.prepare("UPDATE magic_logins SET expires_at = ?, created_at = ?").run(new Date(Date.now() + 86400e3).toISOString(), new Date(Date.now() - 20 * 60e3).toISOString());
  assert.ok(!(await magicRedeem(db, token)).headers.get("set-cookie"));
  assert.equal(count(db, "SELECT COUNT(*) n FROM sessions"), 0);
});
await check("guessing links is limited: 5 tries of one value, 20 values per address, then 429-style refusal even for the right link", async () => {
  const db = await freshDb();
  const r = await magicIssue(db, "owner@example.test");
  const token = tokenOf(r.body.url);
  for (let i = 0; i < 25; i++) await magicRedeem(db, (i + "").padStart(64, "0"), "192.0.2.150");
  const blocked = await magicRedeem(db, token, "192.0.2.150");
  assert.ok(!blocked.headers.get("set-cookie"), "guesser address cannot redeem");
  assert.ok(blocked.headers.get("retry-after") || blocked.status === 429);
  assert.ok((await magicRedeem(db, token, "192.0.2.151")).headers.get("set-cookie"), "owner elsewhere unaffected");
});
await check("magic links are issued and redeemed in the audit log (no token in it)", async () => {
  const db = await freshDb();
  const r = await magicIssue(db, "owner@example.test");
  const token = tokenOf(r.body.url);
  await magicRedeem(db, token);
  const rows = db.raw.prepare("SELECT * FROM audit_logs WHERE action LIKE 'auth.magic%'").all();
  assert.ok(rows.some((x) => x.action === "auth.magic_issued"));
  assert.ok(rows.some((x) => x.action === "auth.magic_redeemed"));
  assert.ok(!JSON.stringify(rows).includes(token));
});

console.log(`\n${"=".repeat(60)}\nauth-token-hardening: ${failures === 0 ? "all checks passed" : `${failures} FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
