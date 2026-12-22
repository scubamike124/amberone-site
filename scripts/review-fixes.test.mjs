/**
 * Independent-review fixes (claude/amberone-review-fixes). Real Pages Function handlers against in-memory SQLite
 * (node:sqlite, Node 22+) behind a D1-compatible shim; no network, no Cloudflare.
 *   node --no-warnings scripts/review-fixes.test.mjs
 *
 * 1. forgot-password answers identically for unknown and known addresses even when mail cannot be sent, and does its
 *    work after the reply when a background hook (waitUntil) exists.
 * 2. beta-invite (mint/revoke with the assist secret or bootstrap token): wrong guesses are limited per address.
 */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { ensureSchema, hashPassword, randomSaltHex, nowIso, uid } from "../functions/_lib/core.js";
import { onRequestPost as forgotPost } from "../functions/api/auth/forgot-password.js";
import { onRequestPost as betaPost } from "../functions/api/auth/beta-invite.js";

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
  try { await fn(); console.log(`  PASS  ${label}`); } catch (e) { failures++; console.log(`  FAIL  ${label} — ${e.message.split("\n")[0]}`); }
}
async function freshDb() { const db = makeD1(); ensureSchema._done = false; await ensureSchema(db); return db; }
async function addUser(db, email) {
  const id = uid("user"), salt = randomSaltHex(), t = nowIso();
  db.raw.prepare("INSERT INTO users (id,email,name,password_hash,password_salt,password_iterations,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
    .run(id, email, "Owner", await hashPassword("old-password-123", salt, 1000), salt, 1000, t, t);
  return id;
}
const call = (handler, db, path, { body, ip = "198.51.100.7", env = {}, headers = {}, waitUntil } = {}) =>
  handler({
    env: { DB: db, ...env },
    ...(waitUntil ? { waitUntil } : {}),
    request: new Request(`https://amberone.test${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "CF-Connecting-IP": ip, ...headers },
      body: JSON.stringify(body ?? {}),
    }),
  }).then(async (r) => ({ status: r.status, text: await r.text(), headers: r.headers }));

console.log("\n=== forgot-password: one reply for every address ===");
for (const [label, fetchImpl, env] of [
  ["mail provider rejects the send", async () => new Response("denied", { status: 403 }), { RESEND_API_KEY: "k", EMAIL_FROM: "AmberOne <a@example.com>" }],
  ["mail provider throws", async () => { throw new Error("network"); }, { RESEND_API_KEY: "k" }],
  ["no mail key configured", null, {}],
  ["mail sent", async () => Response.json({ id: "m" }), { RESEND_API_KEY: "k" }],
]) {
  await check(`${label}: known and unknown addresses get byte-identical replies`, async () => {
    const db = await freshDb();
    await addUser(db, "known@example.test");
    const realFetch = globalThis.fetch;
    if (fetchImpl) globalThis.fetch = fetchImpl;
    try {
      const known = await call(forgotPost, db, "/api/auth/forgot-password", { body: { email: "known@example.test" }, env, ip: "198.51.100.1" });
      const unknown = await call(forgotPost, db, "/api/auth/forgot-password", { body: { email: "nobody@example.test" }, env, ip: "198.51.100.2" });
      assert.equal(known.status, unknown.status);
      assert.equal(known.text, unknown.text);
      assert.ok(!/resetUrl|token=/.test(known.text), "no link in the reply");
    } finally { globalThis.fetch = realFetch; }
  });
}
await check("with a background hook the reply does not wait for the mail call", async () => {
  const db = await freshDb();
  await addUser(db, "known@example.test");
  const realFetch = globalThis.fetch;
  let mailStarted = false, release;
  const gate = new Promise((r) => (release = r));
  globalThis.fetch = async () => { mailStarted = true; await gate; return Response.json({ id: "m" }); };
  const pending = [];
  try {
    const res = await Promise.race([
      call(forgotPost, db, "/api/auth/forgot-password", { body: { email: "known@example.test" }, env: { RESEND_API_KEY: "k" }, waitUntil: (p) => pending.push(p) }),
      new Promise((r) => setTimeout(() => r({ status: "waited for the mail call" }), 1000)),
    ]);
    assert.equal(res.status, 200);
    assert.equal(pending.length, 1, "the work was handed to waitUntil");
    release();
    await Promise.all(pending);
    assert.ok(mailStarted, "the mail still went out");
    assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM password_resets").get().n, 1, "and the reset row exists");
  } finally { globalThis.fetch = realFetch; release(); }
});

console.log("\n=== beta-invite: secret guessing is limited ===");
await check("25 wrong assist secrets from one address end in 429 (old code: 401 forever); the right secret still works from another address", async () => {
  const db = await freshDb();
  const env = { ASSIST_LOGIN_SECRET: "fixture-assist-secret" };
  const codes = [];
  for (let i = 0; i < 25; i++) codes.push((await call(betaPost, db, "/api/auth/beta-invite", { env, headers: { "X-Assist-Secret": `wrong-${i}` }, ip: "192.0.2.50" })).status);
  assert.ok(codes.slice(20).includes(429), `no 429 seen: ${codes}`);
  const ok = await call(betaPost, db, "/api/auth/beta-invite", { env, headers: { "X-Assist-Secret": "fixture-assist-secret" }, ip: "192.0.2.51", body: { email: "beta1@example.test" } });
  assert.equal(ok.status, 201);
});
await check("the right secret, no secret and a wrong secret behave as before (201 / 401 / 401)", async () => {
  const db = await freshDb();
  const env = { ASSIST_LOGIN_SECRET: "fixture-assist-secret" };
  assert.equal((await call(betaPost, db, "/api/auth/beta-invite", { env, headers: { "X-Assist-Secret": "fixture-assist-secret" }, body: { email: "b@example.test" } })).status, 201);
  assert.equal((await call(betaPost, db, "/api/auth/beta-invite", { env })).status, 401);
  assert.equal((await call(betaPost, db, "/api/auth/beta-invite", { env, headers: { "X-Assist-Secret": "nope" } })).status, 401);
});

console.log(failures ? `\n${failures} FAILED` : "\nreview-fixes: all checks passed");
process.exit(failures ? 1 : 0);
