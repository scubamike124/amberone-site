// Regression tests for the fourth independent review of PR #7 (defects 1-5). Each failed against 986f825.
import { test } from "node:test";
import assert from "node:assert/strict";
import { addUser, call, newDb, req } from "./helpers.mjs";
import { TEST_SIGNUP_INVITE, TEST_SIGNUP_ENV } from "./helpers.mjs";
import * as calendar from "../functions/api/calendar.js";
import * as login from "../functions/api/auth/login.js";
import * as signup from "../functions/api/auth/signup.js";
import * as forgot from "../functions/api/auth/forgot-password.js";
import * as cron from "../functions/api/cron/reminders.js";
import * as talk from "../functions/api/talk.js";
import { createEvent } from "../functions/_lib/events.js";
import { pruneBookkeeping } from "../functions/_lib/housekeeping.js";
import { takeAttempt } from "../functions/_lib/rate-limit.js";
import { sha256Hex } from "../functions/_lib/core.js";

const count = (db, sql, ...a) => db.rows(sql, ...a)[0].n;
const ipH = (ip) => ({ "CF-Connecting-IP": ip });
const tryLogin = (db, ip, email, password, env = { AUTH_SLOWDOWN_MS: "0" }) =>
  call(login.onRequestPost, db, req("/api/auth/login", { method: "POST", body: { email, password }, headers: ipH(ip) }), env);
const ask = (db, ip, email, env) => call(forgot.onRequestPost, db, req("/api/auth/forgot-password", { method: "POST", body: { email }, headers: ipH(ip) }), env);

async function withMail(fn) {
  const mails = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => (mails.push(JSON.parse(init.body)), Response.json({ id: "m" }));
  try {
    await fn(mails, { RESEND_API_KEY: "k", EMAIL_FROM: "Cal <c@example.test>" });
  } finally {
    globalThis.fetch = realFetch;
  }
}

// 1 -----------------------------------------------------------------------------------------------------------------
test("defect 1: many addresses cannot make one victim's mailbox flood: one reset per 5 minutes, six per 24 hours", async () => {
  const db = await newDb();
  const u = await addUser(db);
  await withMail(async (mails, env) => {
    const first = await ask(db, "198.51.100.1", u.email, env);
    assert.equal(first.status, 200);
    assert.equal(mails.length, 1, "the owner's own first request always works");
    const replies = [first];
    for (let i = 2; i <= 40; i++) replies.push(await ask(db, `198.51.100.${i}`, u.email, env)); // forty addresses
    assert.equal(mails.length, 1, "no further mail inside five minutes, however many addresses ask");
    assert.equal(count(db, "SELECT COUNT(*) n FROM password_resets WHERE user_id = ?", u.id), 1, "and nothing piles up in password_resets");
    assert.ok(replies.every((r) => r.status === first.status && JSON.stringify(r.body) === JSON.stringify(first.body)), "suppressed replies are identical");
    const unknown = await ask(db, "203.0.113.1", "nobody@example.test", env);
    assert.equal(unknown.status, first.status);
    assert.deepEqual(unknown.body, first.body);

    // five minutes later another one is allowed, but never more than six in 24 hours
    for (let round = 0; round < 10; round++) {
      db.exec(`UPDATE password_resets SET created_at = strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '-6 minutes') WHERE user_id = '${u.id}'`);
      await ask(db, `192.0.2.${round + 1}`, u.email, env);
    }
    assert.equal(mails.length, 6, "six per 24 hours");
    assert.equal(count(db, "SELECT COUNT(*) n FROM password_resets WHERE user_id = ?", u.id), 6);
  });
});

test("defect 1: the cron run prunes password_resets older than 7 days (bounded) and keeps recent ones", async () => {
  const db = await newDb();
  const u = await addUser(db);
  const old = new Date(Date.now() - 8 * 86_400_000).toISOString();
  const recent = new Date(Date.now() - 86_400_000).toISOString();
  for (let i = 0; i < 5; i++) db.exec(`INSERT INTO password_resets (id,user_id,token_hash,expires_at,used_at,created_at) VALUES ('old${i}','${u.id}','h-old${i}','${old}',NULL,'${old}')`);
  db.exec(`INSERT INTO password_resets (id,user_id,token_hash,expires_at,used_at,created_at) VALUES ('new1','${u.id}','h-new1','${recent}',NULL,'${recent}')`);
  const batch = await pruneBookkeeping(db, { batch: 2 });
  assert.ok(batch <= 6 && count(db, "SELECT COUNT(*) n FROM password_resets WHERE id LIKE 'old%'") === 3, "each call deletes at most `batch` old resets");
  const env = { CRON_SECRET_HASH: await sha256Hex("s3cret") };
  const res = await call(cron.onRequestPost, db, req("/api/cron/reminders", { method: "POST", headers: { "X-Cron-Secret": "s3cret" } }), env);
  assert.equal(res.status, 200);
  assert.equal(count(db, "SELECT COUNT(*) n FROM password_resets WHERE id LIKE 'old%'"), 0);
  assert.equal(count(db, "SELECT COUNT(*) n FROM password_resets WHERE id = 'new1'"), 1);
});

// 2 -----------------------------------------------------------------------------------------------------------------
/** A D1 wrapper that runs `after()` right after every statement matching `re` has executed (the window a cron prune can hit). */
function injecting(db, re, after) {
  return {
    prepare(sql) {
      const wrap = (stmt) => ({
        bind: (...a) => wrap(stmt.bind(...a)),
        run: async () => { const r = await stmt.run(); if (re.test(sql)) await after(); return r; },
        first: async () => { const r = await stmt.first(); if (re.test(sql)) await after(); return r; },
        all: async () => { const r = await stmt.all(); if (re.test(sql)) await after(); return r; },
      });
      return wrap(db.prepare(sql));
    },
  };
}

test("defect 2: a prune between claiming and reading a delete confirmation cannot lose the delete or throw", async () => {
  const real = await newDb();
  const u = await addUser(real);
  const { event } = await createEvent(real, { id: u.id }, { title: "Dentist", starts_at: "2027-03-01T10:00:00Z" });
  const made = await talk.runTool("delete_calendar_event", { id: event.id }, { db: real, user: { id: u.id } });
  const confirmId = made.confirmation.confirm_delete_id;
  const db = injecting(real, /UPDATE talk_delete_confirmations/i, () => pruneBookkeeping(real, { now: new Date(Date.now() + 1000) }));
  const res = await talk.onRequestPost({ env: { DB: db }, request: req("/api/talk", { method: "POST", cookie: u.cookie, body: { confirm_delete_id: confirmId } }) });
  assert.equal(res.status, 200, "no 500 after the confirmation was consumed");
  const body = await res.json();
  assert.equal(body.deleted, true);
  assert.equal(body.title, "Dentist");
  assert.equal(count(real, "SELECT COUNT(*) n FROM calendar_events WHERE id = ?", event.id), 0, "the event is deleted");
});

test("defect 2: used confirmations are pruned only once used_at is more than an hour old", async () => {
  const db = await newDb();
  const u = await addUser(db);
  const fresh = new Date(Date.now() - 10 * 60_000).toISOString();
  const stale = new Date(Date.now() - 2 * 3_600_000).toISOString();
  const future = "2099-01-01T00:00:00.000Z";
  db.exec(`INSERT INTO talk_delete_confirmations (id,user_id,event_id,title,expires_at,used_at,created_at) VALUES ('usedfresh','${u.id}','e','t','${future}','${fresh}','${fresh}'),('usedstale','${u.id}','e','t','${future}','${stale}','${stale}')`);
  await pruneBookkeeping(db);
  assert.equal(count(db, "SELECT COUNT(*) n FROM talk_delete_confirmations WHERE id = 'usedfresh'"), 1);
  assert.equal(count(db, "SELECT COUNT(*) n FROM talk_delete_confirmations WHERE id = 'usedstale'"), 0);
});

// 3 -----------------------------------------------------------------------------------------------------------------
const addr = (i) => `10.${50 + Math.floor(i / 250)}.${Math.floor(i / 25) % 10}.${(i % 25) + 1}`;

test("defect 3: 600 guesses from 60 addresses are refused after 300; the owner's known address still logs in; replies stay generic", async () => {
  const db = await newDb();
  const u = await addUser(db);
  assert.equal((await tryLogin(db, "203.0.113.5", u.email, "password-123")).status, 200, "owner signs in from a known address");
  const statuses = [];
  for (let a = 0; a < 60; a++) for (let g = 0; g < 10; g++) statuses.push((await tryLogin(db, addr(a), u.email, `guess-${a}-${g}`)).status);
  assert.equal(statuses.filter((s) => s === 401).length, 300, "no more than 300 guesses are answered");
  assert.equal(statuses.filter((s) => s === 429).length, 300, "the rest are refused");
  const wrongOwner = await tryLogin(db, "203.0.113.5", u.email, "typo-password");
  assert.equal(wrongOwner.status, 401, "the owner's known address is judged on the password, not refused");
  assert.equal((await tryLogin(db, "203.0.113.5", u.email, "password-123")).status, 200, "the owner's known address still logs in");
  const newAddr = await tryLogin(db, "198.51.100.200", u.email, "password-123");
  assert.equal(newAddr.status, 429, "even the right password from an unknown address is refused during an attack (reset-password is the way in)");
  // unknown email: flood it the same way, then compare the refusal with the real account's
  const ghost = "ghost@example.test";
  for (let a = 0; a < 31; a++) for (let g = 0; g < 10; g++) await tryLogin(db, addr(100 + a), ghost, `guess-${a}-${g}`);
  const refusedGhost = await tryLogin(db, "198.51.100.201", ghost, "x");
  const refusedReal = await tryLogin(db, "198.51.100.202", u.email, "x");
  assert.equal(refusedGhost.status, 429);
  assert.equal(refusedGhost.status, refusedReal.status);
  assert.deepEqual(refusedGhost.body, refusedReal.body);
  assert.equal(refusedGhost.headers.get("Retry-After") !== null, refusedReal.headers.get("Retry-After") !== null);
});

test("defect 3: the same cap holds when the 600 guesses arrive in parallel", async () => {
  const db = await newDb();
  const u = await addUser(db);
  assert.equal((await tryLogin(db, "203.0.113.5", u.email, "password-123")).status, 200);
  const jobs = [];
  for (let a = 0; a < 60; a++) for (let g = 0; g < 10; g++) jobs.push(tryLogin(db, addr(a), u.email, `guess-${a}-${g}`));
  const statuses = (await Promise.all(jobs)).map((r) => r.status);
  assert.ok(statuses.filter((s) => s === 401).length <= 300, `answered ${statuses.filter((s) => s === 401).length}`);
  assert.ok(statuses.filter((s) => s === 429).length >= 300);
  assert.equal((await tryLogin(db, "203.0.113.5", u.email, "password-123")).status, 200);
});

test("defect 3: known addresses are stored hashed and bounded to the 10 most recent; signup records its address too", async () => {
  const db = await newDb();
  const u = await addUser(db);
  for (let i = 0; i < 14; i++) assert.equal((await tryLogin(db, `192.0.2.${i + 1}`, u.email, "password-123")).status, 200);
  const rows = db.rows("SELECT * FROM login_known_addresses WHERE user_id = ?", u.id);
  assert.equal(rows.length, 10);
  assert.ok(rows.every((r) => /^[0-9a-f]{64}$/.test(r.addr_hash)), "hashed keys, no raw addresses");
  assert.ok(!JSON.stringify(rows).includes("192.0.2."));
  const res = await call(signup.onRequestPost, db, req("/api/auth/signup", { method: "POST", body: { email: "new@example.test", password: "long-enough-password", name: "N", invite_code: TEST_SIGNUP_INVITE }, headers: ipH("198.51.100.77") }), TEST_SIGNUP_ENV);
  assert.equal(res.status, 201);
  assert.equal(count(db, "SELECT COUNT(*) n FROM login_known_addresses WHERE user_id = ?", res.body.user.id), 1);
});

// 4 -----------------------------------------------------------------------------------------------------------------
test("defect 4: PATCH with an empty, blank or null title, or a non-text timezone, is a 400 and changes nothing", async () => {
  const db = await newDb();
  const u = await addUser(db);
  const patch = (body) => call(calendar.onRequestPatch, db, req("/api/calendar", { method: "PATCH", cookie: u.cookie, body }));
  const made = await call(calendar.onRequestPost, db, req("/api/calendar", { method: "POST", cookie: u.cookie, body: { title: "Keep me", starts_at: "2027-03-01T10:00:00Z", timezone: "America/Los_Angeles" } }));
  assert.equal(made.status, 201);
  const id = made.body.event.id;
  for (const title of ["", "   ", "\n\t", null]) assert.equal((await patch({ id, title })).status, 400, `title ${JSON.stringify(title)}`);
  for (const timezone of [{}, 5, [], true]) assert.equal((await patch({ id, timezone })).status, 400, `timezone ${JSON.stringify(timezone)}`);
  const row = db.rows("SELECT title, timezone FROM calendar_events WHERE id = ?", id)[0];
  assert.equal(row.title, "Keep me");
  assert.equal(row.timezone, "America/Los_Angeles");
  assert.equal((await patch({ id, title: "Renamed", timezone: "Europe/London" })).status, 200, "valid values still work");
  assert.equal((await patch({ id, description: "no title key at all" })).status, 200, "an absent title is left alone");
});

// 5 -----------------------------------------------------------------------------------------------------------------
test("defect 5: the prune-by-day and expiry columns are indexed", async () => {
  const db = await newDb();
  const idx = db.rows("SELECT name, tbl_name FROM sqlite_master WHERE type = 'index'").map((r) => `${r.tbl_name}.${r.name}`);
  for (const want of ["talk_usage.idx_talk_usage_day", "email_usage.idx_email_usage_day", "talk_delete_confirmations.idx_talk_delete_confirmations_expires"]) assert.ok(idx.includes(want), want);
});

test("defect 5: creating a delete confirmation does not prune; only the cron path does", async () => {
  const db = await newDb();
  const u = await addUser(db);
  const { event } = await createEvent(db, { id: u.id }, { title: "Lunch", starts_at: "2027-03-01T10:00:00Z" });
  db.exec(`INSERT INTO talk_usage (user_id,day,requests) VALUES ('${u.id}','2020-01-01',5)`);
  await talk.runTool("delete_calendar_event", { id: event.id }, { db, user: { id: u.id } });
  assert.equal(count(db, "SELECT COUNT(*) n FROM talk_usage WHERE day = '2020-01-01'"), 1, "not pruned on the request path");
  const env = { CRON_SECRET_HASH: await sha256Hex("s3cret") };
  await call(cron.onRequestPost, db, req("/api/cron/reminders", { method: "POST", headers: { "X-Cron-Secret": "s3cret" } }), env);
  assert.equal(count(db, "SELECT COUNT(*) n FROM talk_usage WHERE day = '2020-01-01'"), 0, "pruned by cron");
});

test("defect 5: the random auth_attempts prune deletes a bounded batch, not the whole backlog", async () => {
  const db = await newDb();
  for (let i = 0; i < 1000; i++) db.exec(`INSERT INTO auth_attempts (bucket, window_start, attempts) VALUES ('old:${i}', 1000, 1)`);
  const realRandom = Math.random;
  Math.random = () => 0;
  try {
    await takeAttempt(db, "fresh", { limit: 5, now: Date.now() });
  } finally {
    Math.random = realRandom;
  }
  const left = count(db, "SELECT COUNT(*) n FROM auth_attempts WHERE bucket LIKE 'old:%'");
  assert.ok(left < 1000 && left >= 700, `left ${left}`);
});
