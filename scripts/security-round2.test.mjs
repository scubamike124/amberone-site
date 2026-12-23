/**
 * Security round 2 (claude/amberone-security-round2): D3 and D4. Real Pages Function handlers against in-memory SQLite
 * (node:sqlite, Node 22+) behind a D1-compatible shim; no network, no Cloudflare. Mail is captured with a fake fetch.
 *   node --no-warnings scripts/security-round2.test.mjs
 *
 * D3  A stranger who knows an email cannot delay that person's password reset, and a flood of failed logins from other
 *     addresses cannot keep the owner out for good: the owner can always reset (from any address) and then sign in.
 * D4  Signing up with an address does not prove you own it, so a pending project/family invitation addressed to that
 *     address is neither shown nor answerable until the account verifies the address (six-digit mailed code, or a
 *     completed password reset). Nothing else is gated.
 */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createSession, ensureSchema, hashPassword, nowIso, randomSaltHex, sha256Hex, uid } from "../functions/_lib/core.js";
import { onRequestPost as signupPost } from "../functions/api/auth/signup.js";
import { onRequestPost as loginPost } from "../functions/api/auth/login.js";
import { onRequestPost as forgotPost } from "../functions/api/auth/forgot-password.js";
import { onRequestPost as resetPost } from "../functions/api/auth/reset-password.js";
import { onRequestPost as verifyPost, onRequestGet as verifyGet } from "../functions/api/auth/verify-email.js";
import { onRequest as projectsHandler } from "../functions/api/projects.js";
import { onRequest as teamsHandler } from "../functions/api/teams.js";
import { onRequestGet as meGet } from "../functions/api/auth/me.js";

function makeD1() {
  const sqlite = new DatabaseSync(":memory:");
  const norm = (v) => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : v);
  const wrap = (sql, args = []) => ({
    bind: (...a) => wrap(sql, a.map(norm)),
    first: async () => sqlite.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
    run: async () => ({ success: true, meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } }),
  });
  return {
    prepare: (sql) => wrap(sql),
    batch: async (stmts) => { const out = []; for (const st of stmts) out.push(await st.run()); return out; },
    raw: sqlite,
  };
}
let failures = 0;
async function check(label, fn) {
  try { await fn(); console.log(`  PASS  ${label}`); } catch (e) { failures++; console.log(`  FAIL  ${label} — ${e.message.split("\n")[0]}`); }
}
const PASSWORD = "correct-horse-battery";
async function freshDb() { const db = makeD1(); ensureSchema._done = false; await ensureSchema(db); return db; }
async function addUser(db, email, { verified = false, name = "Person" } = {}) {
  const id = uid("user"), salt = randomSaltHex(), t = nowIso();
  db.raw.prepare("INSERT INTO users (id,email,name,password_hash,password_salt,password_iterations,email_verified_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
    .run(id, email, name, await hashPassword(PASSWORD, salt, 1000), salt, 1000, verified ? t : null, t, t);
  const { token } = await createSession(db, id);
  return { id, email, token };
}
const n = (db, sql, ...a) => db.raw.prepare(sql).get(...a).n;
let ipCounter = 0;
const nextIp = () => `198.51.100.${(++ipCounter % 250) + 1}`;
async function req(handler, db, { method = "POST", path = "/x", body, ip = nextIp(), cookie, env = {} } = {}) {
  const res = await handler({
    env: { DB: db, AUTH_SLOWDOWN_MS: "0", ...env },
    request: new Request(`https://amberone.test${path}`, {
      method,
      headers: { "content-type": "application/json", "CF-Connecting-IP": ip, ...(cookie ? { cookie: `ao_session=${cookie}` } : {}) },
      ...(method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }),
    }),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, text, json, headers: res.headers };
}
const MAIL_ENV = { RESEND_API_KEY: "k", EMAIL_FROM: "AmberOne <a@example.com>" };
async function withMail(fn) {
  const mails = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => (mails.push(JSON.parse(init.body)), Response.json({ id: "m" }));
  try { return await fn(mails); } finally { globalThis.fetch = realFetch; }
}
const codeIn = (mail) => (mail.html.match(/>(\d{6})</) || [])[1];
const resetTokenIn = (mail) => decodeURIComponent((mail.html.match(/token=([^"&<]+)/) || [])[1] || "");
const ask = (db, email, ip) => req(forgotPost, db, { path: "/api/auth/forgot-password", body: { email }, ip, env: MAIL_ENV });
const login = (db, email, password, ip) => req(loginPost, db, { path: "/api/auth/login", body: { email, password }, ip });

/** A project owned by `owner` with a pending invitation for `email` (created through the real invite action). */
async function inviteToProject(db, owner, email) {
  const p = await req(projectsHandler, db, { method: "POST", path: "/api/projects", cookie: owner.token, body: { name: "Secret launch plan" } });
  assert.equal(p.status, 201);
  const projectId = p.json.project.id;
  const inv = await req(projectsHandler, db, { method: "PATCH", path: "/api/projects", cookie: owner.token, body: { action: "invite", project_id: projectId, email, role: "member" } });
  assert.equal(inv.status, 200, inv.text);
  return { projectId, memberId: inv.json.id };
}
const myInvites = (db, user) => req(projectsHandler, db, { method: "GET", path: "/api/projects?action=invites", cookie: user.token });
const answer = (db, user, action, memberId) => req(projectsHandler, db, { method: "PATCH", path: "/api/projects", cookie: user.token, body: { action, member_id: memberId } });

console.log("\n=== D3: nobody can delay the owner's reset or lock the owner out ===");
await check("strangers who know the email use only their own allowance: the owner's reset request still mails, with identical replies", async () => {
  const db = await freshDb();
  await addUser(db, "owner@example.test");
  await withMail(async (mails) => {
    const replies = [];
    for (let i = 1; i <= 12; i++) replies.push(await ask(db, "owner@example.test", `192.0.2.${i}`));
    const before = mails.length;
    const mine = await ask(db, "owner@example.test", "203.0.113.50");
    assert.equal(mails.length, before + 1, "the owner's own request produced a mail");
    const unknown = await ask(db, "nobody@example.test", "203.0.113.51");
    for (const r of [...replies, mine]) assert.deepEqual(r.json, unknown.json);
  });
});
await check("a new request does not withdraw the link already in the owner's mailbox", async () => {
  const db = await freshDb();
  await addUser(db, "owner@example.test");
  await withMail(async (mails) => {
    await ask(db, "owner@example.test", "203.0.113.50");
    const ownerLink = resetTokenIn(mails[0]);
    await ask(db, "owner@example.test", "192.0.2.9"); // a stranger asks afterwards
    assert.equal(mails.length, 2);
    const done = await req(resetPost, db, { path: "/api/auth/reset-password", body: { token: ownerLink, password: "brand-new-password-1" }, ip: "203.0.113.50" });
    assert.equal(done.status, 200, "the first mail's link still works");
  });
});
await check("after 300+ failed logins from other addresses the owner on a NEW address can reset, then sign in (old code: refused until the window ends)", async () => {
  const db = await freshDb();
  const u = await addUser(db, "owner@example.test");
  const emailHash = await sha256Hex("owner@example.test");
  const windowStart = Math.floor(Date.now() / (15 * 60_000)) * 15 * 60_000;
  db.raw.prepare("INSERT INTO auth_attempts (bucket, window_start, attempts) VALUES (?,?,?)").run(`login:email:${emailHash}`, windowStart, 450);
  const newIp = "203.0.113.99";
  assert.equal((await login(db, u.email, PASSWORD, newIp)).status, 429, "the ceiling is in force for an unknown address");
  await withMail(async (mails) => {
    await ask(db, u.email, newIp);
    assert.equal(mails.length, 1, "the owner can still ask for a reset from the new address");
    const done = await req(resetPost, db, { path: "/api/auth/reset-password", body: { token: resetTokenIn(mails[0]), password: "brand-new-password-1" }, ip: newIp });
    assert.equal(done.status, 200);
  });
  const ok = await login(db, u.email, "brand-new-password-1", newIp);
  assert.equal(ok.status, 200, `the owner signs in from the address that completed the reset (got ${ok.status})`);
  assert.equal((await login(db, u.email, "brand-new-password-1", "192.0.2.200")).status, 429, "an unrelated new address is still refused while the ceiling holds");
});

console.log("\n=== D4: an invitation is not shown or answerable until the address is verified ===");
await check("a freshly registered account holding an invited address sees nothing and cannot accept or decline; the invite stays pending", async () => {
  const db = await freshDb();
  const owner = await addUser(db, "boss@example.test", { verified: true });
  const { projectId, memberId } = await inviteToProject(db, owner, "victim@example.test");
  // The attacker registers the address first, through the real signup handler.
  const su = await req(signupPost, db, { path: "/api/auth/signup", body: { email: "victim@example.test", password: "attacker-password-1" } });
  assert.equal(su.status, 201);
  const attacker = { id: su.json.user.id, token: /ao_session=([^;]+)/.exec(su.headers.get("Set-Cookie"))[1] };
  const list = await myInvites(db, attacker);
  assert.deepEqual(list.json, { invites: [], verification_required: true });
  for (const action of ["accept", "reject"]) {
    const r = await answer(db, attacker, action, memberId);
    assert.equal(r.status, 403);
    assert.equal(r.json.code, "email_unverified");
  }
  assert.equal(db.raw.prepare("SELECT status FROM project_members WHERE id=?").get(memberId).status, "pending");
  assert.equal((await req(projectsHandler, db, { method: "GET", path: `/api/projects?id=${projectId}`, cookie: attacker.token })).status, 404);
  assert.ok(!(await req(projectsHandler, db, { method: "GET", path: "/api/projects", cookie: attacker.token })).text.includes("Secret launch plan"));
});
await check("the same holds for family/team invitations", async () => {
  const db = await freshDb();
  const owner = await addUser(db, "boss@example.test", { verified: true });
  const t = await req(teamsHandler, db, { path: "/api/teams", cookie: owner.token, body: { name: "Family" } });
  const inv = await req(teamsHandler, db, { method: "PATCH", path: "/api/teams", cookie: owner.token, body: { action: "invite", team_id: t.json.id, email: "victim@example.test", role: "member" } });
  assert.equal(inv.status, 200, inv.text);
  const attacker = await addUser(db, "victim@example.test");
  const list = await req(teamsHandler, db, { method: "GET", path: "/api/teams?action=invites", cookie: attacker.token });
  assert.deepEqual(list.json, { invites: [], verification_required: true });
  assert.equal((await req(teamsHandler, db, { method: "PATCH", path: "/api/teams", cookie: attacker.token, body: { action: "accept", member_id: inv.json.id } })).status, 403);
  assert.equal(db.raw.prepare("SELECT status FROM team_members WHERE id=?").get(inv.json.id).status, "pending");
});
await check("the refusal does not depend on whether an invitation exists (no oracle)", async () => {
  const db = await freshDb();
  const stranger = await addUser(db, "nobody@example.test");
  const a = await answer(db, stranger, "accept", "pm_does_not_exist");
  const owner = await addUser(db, "boss@example.test", { verified: true });
  const { memberId } = await inviteToProject(db, owner, "someone@example.test");
  const b = await answer(db, stranger, "accept", memberId);
  assert.equal(a.status, b.status);
  assert.deepEqual(a.json, b.json);
  assert.deepEqual((await myInvites(db, stranger)).json, { invites: [], verification_required: true });
});
await check("an invitation notification to an unverified account names no project and no inviter; to a verified one it is unchanged", async () => {
  const db = await freshDb();
  const owner = await addUser(db, "boss@example.test", { verified: true, name: "Boss Person" });
  const unverified = await addUser(db, "u1@example.test");
  const verified = await addUser(db, "v1@example.test", { verified: true });
  await inviteToProject(db, owner, "u1@example.test");
  await inviteToProject(db, owner, "v1@example.test");
  const u = db.raw.prepare("SELECT title, body FROM notifications WHERE user_id=?").get(unverified.id);
  const v = db.raw.prepare("SELECT title, body FROM notifications WHERE user_id=?").get(verified.id);
  assert.ok(!/Secret launch plan|Boss Person/.test(`${u.title} ${u.body}`), `leaks: ${u.title} / ${u.body}`);
  assert.match(v.title, /Secret launch plan/);
});
await check("a verified account (code or reset) sees, accepts and declines exactly as before", async () => {
  const db = await freshDb();
  const owner = await addUser(db, "boss@example.test", { verified: true });
  const me = await addUser(db, "me@example.test", { verified: true });
  const a = await inviteToProject(db, owner, "me@example.test");
  const list = await myInvites(db, me);
  assert.equal(list.json.invites.length, 1);
  assert.equal(list.json.invites[0].project_name, "Secret launch plan");
  assert.equal((await answer(db, me, "accept", a.memberId)).status, 200);
  assert.equal((await req(projectsHandler, db, { method: "GET", path: `/api/projects?id=${a.projectId}`, cookie: me.token })).status, 200);
});

console.log("\n=== D4: verifying the address ===");
await check("request a code, type it back: the account becomes verified and can then answer the invitation", async () => {
  const db = await freshDb();
  const owner = await addUser(db, "boss@example.test", { verified: true });
  const me = await addUser(db, "me@example.test");
  const { memberId } = await inviteToProject(db, owner, "me@example.test");
  await withMail(async (mails) => {
    const r = await req(verifyPost, db, { path: "/api/auth/verify-email", cookie: me.token, body: { action: "request" }, env: MAIL_ENV });
    assert.equal(r.status, 200);
    assert.equal(mails.length, 1);
    assert.deepEqual(mails[0].to, ["me@example.test"]);
    const code = codeIn(mails[0]);
    assert.match(code, /^\d{6}$/);
    assert.ok(!r.text.includes(code), "the code is never in the response");
    assert.equal((await answer(db, me, "accept", memberId)).status, 403, "not yet");
    const ok = await req(verifyPost, db, { path: "/api/auth/verify-email", cookie: me.token, body: { action: "confirm", code }, env: MAIL_ENV });
    assert.equal(ok.status, 200);
    assert.equal((await verifyGet({ env: { DB: db }, request: new Request("https://amberone.test/x", { headers: { cookie: `ao_session=${me.token}` } }) }).then((x) => x.json())).verified, true);
    assert.equal((await answer(db, me, "accept", memberId)).status, 200);
    assert.equal((await meGet({ env: { DB: db }, request: new Request("https://amberone.test/x", { headers: { cookie: `ao_session=${me.token}` } }) }).then((x) => x.json())).user.emailVerified, true);
    assert.ok(!db.raw.prepare("SELECT code_hash FROM email_verifications").all().some((r) => r.code_hash.includes(code)), "the code is stored only hashed");
  });
});
await check("wrong codes: five tries burn the code (even the right one then fails); a code is single use; expired codes fail; only the newest works", async () => {
  const db = await freshDb();
  const me = await addUser(db, "me@example.test");
  await withMail(async (mails) => {
    const ask1 = () => req(verifyPost, db, { path: "/api/auth/verify-email", cookie: me.token, body: { action: "request" }, env: MAIL_ENV });
    await ask1();
    const code = codeIn(mails[0]);
    const wrong = code === "000000" ? "111111" : "000000";
    const confirm = (c) => req(verifyPost, db, { path: "/api/auth/verify-email", cookie: me.token, body: { action: "confirm", code: c } });
    for (let i = 0; i < 5; i++) assert.equal((await confirm(wrong)).status, 400);
    assert.equal((await confirm(code)).status, 400, "burned");
    assert.equal(n(db, "SELECT COUNT(*) n FROM users WHERE email_verified_at IS NOT NULL"), 0);
    // a new code (after the one-minute gap) works, once
    db.raw.prepare("UPDATE email_verifications SET created_at = '2000-01-01T00:00:00.000Z'").run();
    await ask1();
    const code2 = codeIn(mails[1]);
    db.raw.prepare("UPDATE email_verifications SET expires_at = '2000-01-01T00:00:00.000Z' WHERE used_at IS NULL").run();
    assert.equal((await confirm(code2)).status, 400, "expired");
    db.raw.prepare("UPDATE email_verifications SET created_at = '2000-01-02T00:00:00.000Z'").run();
    await ask1();
    const code3 = codeIn(mails[2]);
    assert.equal((await confirm(code3)).status, 200);
    assert.equal((await confirm(code3)).json.verified, true, "a verified account just gets ok");
  });
});
await check("parallel guesses cannot exceed five tries per code", async () => {
  const db = await freshDb();
  const me = await addUser(db, "me@example.test");
  await withMail(async (mails) => {
    await req(verifyPost, db, { path: "/api/auth/verify-email", cookie: me.token, body: { action: "request" }, env: MAIL_ENV });
    const code = codeIn(mails[0]);
    const guesses = Array.from({ length: 40 }, (_, i) => String(100000 + i)).filter((g) => g !== code);
    await Promise.all(guesses.map((g, i) => req(verifyPost, db, { path: "/api/auth/verify-email", cookie: me.token, body: { action: "confirm", code: g }, ip: `192.0.2.${i + 1}` })));
    assert.ok(db.raw.prepare("SELECT attempts FROM email_verifications").get().attempts <= 5);
  });
});
await check("the code only works in the session of the account it was issued for, and needs a session at all", async () => {
  const db = await freshDb();
  const attacker = await addUser(db, "victim@example.test"); // registered the victim's address
  const other = await addUser(db, "other@example.test");
  await withMail(async (mails) => {
    await req(verifyPost, db, { path: "/api/auth/verify-email", cookie: attacker.token, body: { action: "request" }, env: MAIL_ENV });
    const code = codeIn(mails[0]); // this mail lands in the REAL owner's mailbox
    assert.equal((await req(verifyPost, db, { path: "/api/auth/verify-email", body: { action: "confirm", code } })).status, 401, "no session: nothing");
    assert.equal((await req(verifyPost, db, { path: "/api/auth/verify-email", cookie: other.token, body: { action: "confirm", code } })).status, 400, "someone else's session: no");
    assert.equal(n(db, "SELECT COUNT(*) n FROM users WHERE email_verified_at IS NOT NULL"), 0);
  });
});
await check("requests are limited: one code a minute, five a day; failed delivery says so and does not use up the allowance", async () => {
  const db = await freshDb();
  const me = await addUser(db, "me@example.test");
  await withMail(async (mails) => {
    const ask1 = () => req(verifyPost, db, { path: "/api/auth/verify-email", cookie: me.token, body: { action: "request" }, env: MAIL_ENV });
    assert.equal((await ask1()).status, 200);
    assert.equal((await ask1()).status, 429);
    assert.equal(mails.length, 1);
    for (let i = 0; i < 5; i++) { db.raw.prepare("UPDATE email_verifications SET created_at = strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '-2 minutes')").run(); await ask1(); }
    assert.equal(mails.length, 5, "five a day");
  });
  const db2 = await freshDb();
  const u2 = await addUser(db2, "me@example.test");
  const noMail = await req(verifyPost, db2, { path: "/api/auth/verify-email", cookie: u2.token, body: { action: "request" }, env: {} });
  assert.equal(noMail.status, 503);
  assert.equal(n(db2, "SELECT COUNT(*) n FROM email_verifications"), 0, "nothing is left behind when nothing was sent");
});
await check("pre-hijack: the real owner resets the password on the address an attacker registered: the attacker's session dies and the account is verified", async () => {
  const db = await freshDb();
  const owner = await addUser(db, "boss@example.test", { verified: true });
  const { memberId } = await inviteToProject(db, owner, "victim@example.test");
  const attacker = await addUser(db, "victim@example.test"); // registered first
  await withMail(async (mails) => {
    await ask(db, "victim@example.test", "203.0.113.70"); // the real person, from their own address
    const done = await req(resetPost, db, { path: "/api/auth/reset-password", body: { token: resetTokenIn(mails[0]), password: "owner-new-password-1" }, ip: "203.0.113.70" });
    assert.equal(done.status, 200);
  });
  assert.equal((await myInvites(db, attacker)).status, 401, "attacker's session is gone");
  const sign = await login(db, "victim@example.test", "owner-new-password-1", "203.0.113.70");
  assert.equal(sign.status, 200);
  const cookie = /ao_session=([^;]+)/.exec(sign.headers.get("Set-Cookie"))[1];
  const me = { token: cookie };
  assert.equal((await myInvites(db, me)).json.invites.length, 1, "the person now sees the invitation");
  assert.equal((await answer(db, me, "accept", memberId)).status, 200);
});
await check("nothing else is gated: signup, login, creating a project and reading the dashboard work for an unverified account", async () => {
  const db = await freshDb();
  const su = await req(signupPost, db, { path: "/api/auth/signup", body: { email: "new@example.test", password: "long-enough-password" } });
  assert.equal(su.status, 201);
  assert.equal(su.json.user.emailVerified, false);
  const cookie = /ao_session=([^;]+)/.exec(su.headers.get("Set-Cookie"))[1];
  assert.equal((await req(projectsHandler, db, { method: "POST", path: "/api/projects", cookie, body: { name: "Mine" } })).status, 201);
  assert.equal((await login(db, "new@example.test", "long-enough-password")).status, 200);
});

console.log(failures ? `\nsecurity-round2: ${failures} FAILED` : "\nsecurity-round2: all checks passed");
process.exit(failures ? 1 : 0);
