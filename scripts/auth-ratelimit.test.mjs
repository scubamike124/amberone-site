/**
 * Application-level rate limiting of login, signup and forgot-password (same design as amber-calendar's limiter).
 *
 * Runs the real Pages Function handlers against an in-memory SQLite database (node:sqlite, Node 22+) behind a tiny
 * D1-compatible shim. No network, no Cloudflare, no deployed data.
 *   node scripts/auth-ratelimit.test.mjs
 */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { ensureSchema, hashPassword, randomSaltHex, nowIso, uid } from "../functions/_lib/core.js";
import { onRequestPost as loginPost } from "../functions/api/auth/login.js";
import { onRequestPost as signupPost } from "../functions/api/auth/signup.js";
import { onRequestPost as forgotPost } from "../functions/api/auth/forgot-password.js";
import { clientIp, pruneAuthBookkeeping, recordKnownAddress } from "../functions/_lib/rate-limit.js";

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
    console.log(`  FAIL  ${label} — ${e.message}`);
  }
}

async function freshDb() {
  const db = makeD1();
  ensureSchema._done = false;
  await ensureSchema(db);
  return db;
}
async function addUser(db, email) {
  const id = uid("user");
  const salt = randomSaltHex();
  const t = nowIso();
  db.raw
    .prepare("INSERT INTO users (id,email,name,password_hash,password_salt,password_iterations,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
    .run(id, email, "Owner", await hashPassword("correct-password-1", salt, 1000), salt, 1000, t, t);
  return { id, email };
}
const post = (handler, db, path, body, ip, env = {}) =>
  handler({
    env: { DB: db, AUTH_SLOWDOWN_MS: "0", ...env },
    request: new Request(`https://amberone.test${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(ip ? { "CF-Connecting-IP": ip } : {}) },
      body: JSON.stringify(body),
    }),
  }).then(async (res) => ({ status: res.status, headers: res.headers, body: await res.json().catch(() => null) }));
const login = (db, ip, email, password, env) => post(loginPost, db, "/api/auth/login", { email, password }, ip, env);
const count = (db, sql, ...a) => db.raw.prepare(sql).get(...a).n;

console.log("\n=== login ===");
await check("10 failures from 10 other addresses never block the owner", async () => {
  const db = await freshDb();
  const u = await addUser(db, "owner@example.test");
  for (let i = 0; i < 10; i++) assert.equal((await login(db, `203.0.113.${i + 1}`, u.email, "wrong")).status, 401);
  const ok = await login(db, "198.51.100.7", u.email, "correct-password-1");
  assert.equal(ok.status, 200);
  assert.ok(/ao_session=/.test(ok.headers.get("set-cookie") || ""), "session cookie name and format unchanged");
});

await check("20 failures from one address are refused with 429 (and the guesser's own address stays limited)", async () => {
  const db = await freshDb();
  const users = [];
  for (let i = 0; i < 3; i++) users.push(await addUser(db, `u${i}@example.test`));
  const statuses = [];
  for (let i = 0; i < 20; i++) statuses.push((await login(db, "192.0.2.9", users[i % 3].email, "wrong")).status);
  const next = await login(db, "192.0.2.9", users[0].email, "wrong");
  assert.equal(next.status, 429);
  assert.ok(next.headers.get("Retry-After"));
  assert.equal(statuses.filter((s) => s === 401).length, 20, "failures up to the limit are plain 401s");
  assert.equal((await login(db, "192.0.2.9", users[1].email, "correct-password-1")).status, 429);
  assert.equal((await login(db, "192.0.2.10", users[1].email, "correct-password-1")).status, 200, "another address is unaffected");
});

await check("the (email, address) bucket stops guessing one account from one address after 10", async () => {
  const db = await freshDb();
  const u = await addUser(db, "owner@example.test");
  for (let i = 0; i < 10; i++) assert.equal((await login(db, "192.0.2.9", u.email, "wrong")).status, 401);
  assert.equal((await login(db, "192.0.2.9", u.email, "wrong")).status, 429);
});

await check("successful logins are not counted", async () => {
  const db = await freshDb();
  const u = await addUser(db, "owner@example.test");
  for (let i = 0; i < 30; i++) assert.equal((await login(db, "192.0.2.20", u.email, "correct-password-1")).status, 200, `login ${i + 1}`);
  assert.equal((await login(db, "192.0.2.20", u.email, "wrong")).status, 401);
});

await check("unknown and known email get identical responses, also when limited", async () => {
  const db = await freshDb();
  const u = await addUser(db, "owner@example.test");
  const known = await login(db, "192.0.2.50", u.email, "wrong");
  const unknown = await login(db, "192.0.2.50", "nobody@example.test", "wrong");
  assert.equal(known.status, 401);
  assert.equal(unknown.status, known.status);
  assert.deepEqual(unknown.body, known.body);
  for (let i = 0; i < 12; i++) {
    await login(db, "192.0.2.51", u.email, "wrong");
    await login(db, "192.0.2.52", "nobody@example.test", "wrong");
  }
  const a = await login(db, "192.0.2.51", u.email, "wrong");
  const b = await login(db, "192.0.2.52", "nobody@example.test", "wrong");
  assert.equal(a.status, 429);
  assert.equal(b.status, a.status);
  assert.deepEqual(b.body, a.body);
});

const addr = (i) => `10.${50 + Math.floor(i / 250)}.${Math.floor(i / 25) % 10}.${(i % 25) + 1}`;
await check("a distributed attack (600 guesses, 60 addresses) is capped at 300; the owner's known address still signs in; a new address is refused", async () => {
  const db = await freshDb();
  const u = await addUser(db, "owner@example.test");
  assert.equal((await login(db, "203.0.113.5", u.email, "correct-password-1")).status, 200);
  const statuses = [];
  for (let a = 0; a < 60; a++) for (let g = 0; g < 10; g++) statuses.push((await login(db, addr(a), u.email, `guess-${a}-${g}`)).status);
  assert.equal(statuses.filter((s) => s === 401).length, 300);
  assert.equal(statuses.filter((s) => s === 429).length, 300);
  assert.equal((await login(db, "203.0.113.5", u.email, "typo")).status, 401, "known address is judged on the password");
  assert.equal((await login(db, "203.0.113.5", u.email, "correct-password-1")).status, 200);
  assert.equal((await login(db, "198.51.100.200", u.email, "correct-password-1")).status, 429);
});

await check("known addresses are stored hashed and bounded to the 10 most recent; signup records its address", async () => {
  const db = await freshDb();
  const u = await addUser(db, "owner@example.test");
  for (let i = 0; i < 14; i++) assert.equal((await login(db, `192.0.2.${i + 1}`, u.email, "correct-password-1")).status, 200);
  const rows = db.raw.prepare("SELECT * FROM login_known_addresses WHERE user_id = ?").all(u.id);
  assert.equal(rows.length, 10);
  assert.ok(rows.every((r) => /^[0-9a-f]{64}$/.test(r.addr_hash)));
  assert.ok(!JSON.stringify(rows).includes("192.0.2."));
  const res = await post(signupPost, db, "/api/auth/signup", { email: "new@example.test", password: "long-enough-password", name: "N" }, "198.51.100.77");
  assert.equal(res.status, 201);
  assert.equal(count(db, "SELECT COUNT(*) n FROM login_known_addresses WHERE user_id = ?", res.body.user.id), 1);
});

await check("only CF-Connecting-IP is trusted, and IPv6 is keyed by /64", async () => {
  const mk = (h) => new Request("https://amberone.test/x", { headers: h });
  assert.equal(clientIp(mk({ "X-Forwarded-For": "1.2.3.4" })), "unknown");
  assert.equal(clientIp(mk({ "CF-Connecting-IP": "2001:db8:1:2:aaaa:bbbb:cccc:dddd" })), clientIp(mk({ "CF-Connecting-IP": "2001:db8:1:2::1" })));
  assert.equal(clientIp(mk({ "CF-Connecting-IP": "::ffff:192.0.2.1" })), "192.0.2.1");
});

console.log("\n=== signup ===");
await check("signup is limited per address (429 after 20) and the first signup still works", async () => {
  const db = await freshDb();
  assert.equal((await post(signupPost, db, "/api/auth/signup", { email: "first@example.test", password: "long-enough-password" }, "198.51.100.1")).status, 201);
  let last;
  for (let i = 0; i < 25; i++) last = await post(signupPost, db, "/api/auth/signup", { email: `flood${i}@example.test`, password: "short" }, "198.51.100.2");
  assert.equal(last.status, 429);
  assert.equal((await post(signupPost, db, "/api/auth/signup", { email: "other@example.test", password: "long-enough-password" }, "198.51.100.3")).status, 201);
});

console.log("\n=== forgot-password ===");
async function withMail(fn) {
  const mails = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => (mails.push(JSON.parse(init.body)), Response.json({ id: "m" }));
  try {
    return await fn(mails, { RESEND_API_KEY: "k", EMAIL_FROM: "AmberOne <a@example.com>" });
  } finally {
    globalThis.fetch = realFetch;
  }
}
const ask = (db, ip, email, env) => post(forgotPost, db, "/api/auth/forgot-password", { email }, ip, env);

await check("D3: strangers cannot delay the owner's reset: it is throttled per (account, address), not per account", async () => {
  const db = await freshDb();
  const u = await addUser(db, "owner@example.test");
  await withMail(async (mails, env) => {
    // Ten strangers (ten addresses) ask for the owner's reset first. The OLD code allowed one mail per account per 5 minutes,
    // so the owner's own request right after them was silently dropped.
    const strangers = [];
    for (let i = 1; i <= 10; i++) strangers.push(await ask(db, `198.51.100.${i}`, u.email, env));
    const before = mails.length;
    const mine = await ask(db, "203.0.113.50", u.email, env);
    assert.equal(mine.status, 200);
    assert.equal(mails.length, before + 1, "the owner's request still produced a mail");
    assert.equal(mails[mails.length - 1].to[0], u.email);
    // Every reply is the same generic one, sent or not, and the same as for an address with no account.
    const unknown = await ask(db, "203.0.113.51", "nobody@example.test", env);
    for (const r of [...strangers, mine]) assert.deepEqual(r.body, unknown.body);
  });
});

await check("D3: one address cannot repeat itself (2 mails per account per window) or fan out across accounts (per-address limit)", async () => {
  const db = await freshDb();
  const u = await addUser(db, "owner@example.test");
  await withMail(async (mails, env) => {
    const replies = [];
    for (let i = 0; i < 12; i++) replies.push(await ask(db, "192.0.2.77", u.email, env));
    assert.equal(mails.length, 2, "two mails for one (account, address) pair, then silence");
    assert.ok(replies.every((r) => r.status === 200 && JSON.stringify(r.body) === JSON.stringify(replies[0].body)), "identical replies");
    const db2 = await freshDb();
    for (let i = 0; i < 30; i++) await addUser(db2, `user${i}@example.test`);
    const before = mails.length;
    for (let i = 0; i < 30; i++) await ask(db2, "192.0.2.88", `user${i}@example.test`, env);
    assert.ok(mails.length - before <= 20, `one address reached ${mails.length - before} accounts (limit 20 per window)`);
  });
});

await check("D3: a distributed flood is capped at 24 mails per account per day for unknown addresses, but the owner's own addresses are exempt", async () => {
  const db = await freshDb();
  const u = await addUser(db, "owner@example.test");
  const ownerRequest = new Request("https://amberone.test/x", { headers: { "CF-Connecting-IP": "203.0.113.9" } });
  await recordKnownAddress(db, u.id, ownerRequest); // the owner has signed in from 203.0.113.9 before
  await withMail(async (mails, env) => {
    for (let i = 1; i <= 80; i++) await ask(db, `198.51.${i % 200}.${(i * 7) % 250 + 1}`, u.email, env);
    assert.equal(mails.length, 24, "the mailbox flood stops at 24");
    assert.equal(count(db, "SELECT COUNT(*) n FROM password_resets WHERE user_id = ?", u.id), 24);
    const stranger = await ask(db, "203.0.113.200", u.email, env);
    assert.equal(stranger.status, 200);
    assert.equal(mails.length, 24, "another stranger gets nothing more");
    await ask(db, "203.0.113.9", u.email, env);
    assert.equal(mails.length, 25, "the owner's known address still gets its link");
    assert.ok(count(db, "SELECT COUNT(*) n FROM password_resets WHERE user_id = ? AND used_at IS NULL", u.id) >= 24, "earlier links stay valid, so the mailbox always holds usable ones");
  });
});

await check("D3: parallel requests cannot overshoot: 15 from one address make 2 links, 60 from 60 addresses make exactly 24", async () => {
  const db = await freshDb();
  const u = await addUser(db, "owner@example.test");
  await withMail(async (mails, env) => {
    await Promise.all(Array.from({ length: 15 }, () => ask(db, "198.51.100.1", u.email, env)));
    assert.equal(mails.length, 2);
    const db2 = await freshDb();
    const u2 = await addUser(db2, "owner2@example.test");
    mails.length = 0;
    await Promise.all(Array.from({ length: 60 }, (_, i) => ask(db2, `198.51.${i}.${i + 1}`, u2.email, env)));
    assert.equal(mails.length, 24);
    assert.equal(count(db2, "SELECT COUNT(*) n FROM password_resets WHERE user_id = ?", u2.id), 24);
  });
});

await check("D3: signup is limited per (email, address): strangers cannot use up an address's signup attempts", async () => {
  const db = await freshDb();
  for (let i = 0; i < 12; i++) await post(signupPost, db, "/api/auth/signup", { email: "victim@example.test", password: "short" }, `198.51.100.${i + 1}`);
  const mine = await post(signupPost, db, "/api/auth/signup", { email: "victim@example.test", password: "long-enough-password" }, "203.0.113.77");
  assert.equal(mine.status, 201, "the real owner of the address can still sign up");
});

console.log("\n=== bookkeeping ===");
await check("pruning is bounded: old counters and password_resets go, recent ones stay", async () => {
  const db = await freshDb();
  const u = await addUser(db, "owner@example.test");
  const old = "2020-01-01T00:00:00.000Z";
  for (let i = 0; i < 5; i++) {
    db.raw.prepare("INSERT INTO auth_attempts (bucket, window_start, attempts) VALUES (?, ?, 1)").run(`login:ip:old${i}`, 1_000_000 + i);
    db.raw.prepare("INSERT INTO password_resets (id,user_id,token_hash,expires_at,created_at) VALUES (?,?,?,?,?)").run(`r${i}`, u.id, `h${i}`, old, old);
  }
  db.raw.prepare("INSERT INTO auth_attempts (bucket, window_start, attempts) VALUES ('login:ip:new', ?, 1)").run(Math.floor(Date.now() / 900_000) * 900_000);
  db.raw.prepare("INSERT INTO password_resets (id,user_id,token_hash,expires_at,created_at) VALUES ('rnew',?,'hnew',?,?)").run(u.id, nowIso(), nowIso());
  assert.equal(await pruneAuthBookkeeping(db, { batch: 3 }), 6, "at most `batch` rows per statement");
  await pruneAuthBookkeeping(db, { batch: 3 });
  assert.equal(count(db, "SELECT COUNT(*) n FROM auth_attempts"), 1);
  assert.equal(count(db, "SELECT COUNT(*) n FROM password_resets"), 1);
});

console.log(`\n${"=".repeat(60)}\nauth-ratelimit: ${failures === 0 ? "all checks passed" : `${failures} FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
