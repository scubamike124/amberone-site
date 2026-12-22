// Regression tests for the third independent review of PR #7 (defects 1-6). Each test failed against e80fa53.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { addUser, call, newDb, req } from "./helpers.mjs";
import * as calendar from "../functions/api/calendar.js";
import * as reminders from "../functions/api/reminders.js";
import * as login from "../functions/api/auth/login.js";
import * as forgot from "../functions/api/auth/forgot-password.js";
import * as cron from "../functions/api/cron/reminders.js";
import * as talk from "../functions/api/talk.js";
import { createEvent, listEvents } from "../functions/_lib/events.js";
import { clientIp } from "../functions/_lib/rate-limit.js";
import { sha256Hex } from "../functions/_lib/core.js";
import { pruneBookkeeping } from "../functions/_lib/housekeeping.js";

const count = (db, sql, ...a) => db.rows(sql, ...a)[0].n;
const ipH = (ip) => ({ "CF-Connecting-IP": ip });
const tryLogin = (db, ip, email, password, env = { AUTH_SLOWDOWN_MS: "0" }) =>
  call(login.onRequestPost, db, req("/api/auth/login", { method: "POST", body: { email, password }, headers: ipH(ip) }), env);

// 1 -----------------------------------------------------------------------------------------------------------------
test("defect 1: every occurrence carries the master's own start, so editing a repeat cannot move the series", async () => {
  const db = await newDb();
  const u = await addUser(db);
  const { event } = await createEvent(db, { id: u.id }, { title: "Standup", starts_at: "2027-03-01T10:00:00Z", ends_at: "2027-03-01T10:30:00Z", recurrence: "daily" });
  const { events } = await listEvents(db, { id: u.id }, { from: "2027-04-01T00:00:00Z", to: "2027-04-05T23:59:59Z" });
  assert.ok(events.length >= 4);
  for (const e of events) {
    assert.equal(e.series_id, event.id);
    assert.equal(e.series_start, "2027-03-01T10:00:00.000Z", "the master's start, not this occurrence's");
    assert.equal(e.series_ends_at, "2027-03-01T10:30:00.000Z");
  }
  assert.notEqual(events[0].starts_at, events[0].series_start);
  // through the REST API, and a save that echoes series_start back leaves the master where it was
  const res = await call(calendar.onRequestGet, db, req("/api/calendar?from=2027-04-01T00:00:00Z&to=2027-04-05T23:59:59Z", { cookie: u.cookie }));
  const occ = res.body.events[0];
  const patched = await call(calendar.onRequestPatch, db, req("/api/calendar", { method: "PATCH", cookie: u.cookie, body: { id: occ.series_id, title: "Standup 2", starts_at: occ.series_start, ends_at: occ.series_ends_at } }));
  assert.equal(patched.status, 200);
  assert.equal(db.rows("SELECT starts_at FROM calendar_events WHERE id = ?", event.id)[0].starts_at, "2027-03-01T10:00:00.000Z");
});

test("defect 1: the edit form is filled from series_start (not the first occurrence in the window)", () => {
  const html = readFileSync(new URL("../public/app.html", import.meta.url), "utf8");
  assert.ok(!/allEvents\.find\(\(x\) => x\.id === /.test(html), "no lookup of the 'first' occurrence by master id");
  assert.match(html, /toLocalInput\(e\.series_start \|\| e\.starts_at\)/);
});

// 2 -----------------------------------------------------------------------------------------------------------------
test("defect 2: failed logins from ten other addresses never lock the owner out", async () => {
  const db = await newDb();
  const u = await addUser(db);
  for (let i = 0; i < 10; i++) assert.equal((await tryLogin(db, `203.0.113.${i + 1}`, u.email, "wrong-password")).status, 401);
  for (let i = 0; i < 10; i++) assert.equal((await tryLogin(db, `203.0.114.${i + 1}`, u.email, "wrong-password")).status, 401, "still just a wrong password, never a lockout");
  assert.equal((await tryLogin(db, "198.51.100.7", u.email, "password-123")).status, 200, "the owner's own address signs in");
});

test("defect 2: the (email, address) failure bucket still stops guessing from one address", async () => {
  const db = await newDb();
  const u = await addUser(db);
  for (let i = 0; i < 10; i++) assert.equal((await tryLogin(db, "192.0.2.9", u.email, "wrong-password")).status, 401);
  const limited = await tryLogin(db, "192.0.2.9", u.email, "wrong-password");
  assert.equal(limited.status, 429);
  assert.ok(limited.headers.get("Retry-After"));
  assert.equal((await tryLogin(db, "192.0.2.9", u.email, "password-123")).status, 429, "the guesser's own address stays limited");
  assert.equal((await tryLogin(db, "192.0.2.10", u.email, "password-123")).status, 200, "another address is unaffected");
});

test("defect 2: successful logins are not counted", async () => {
  const db = await newDb();
  const u = await addUser(db);
  for (let i = 0; i < 30; i++) assert.equal((await tryLogin(db, "192.0.2.20", u.email, "password-123")).status, 200, `login ${i + 1}`);
  assert.equal((await tryLogin(db, "192.0.2.20", u.email, "wrong-password")).status, 401);
});

test("defect 2: a flood of failures against one email only SLOWS a correct password, never blocks it", async () => {
  const db = await newDb();
  const u = await addUser(db);
  for (let i = 0; i < 110; i++) assert.equal((await tryLogin(db, `10.1.${Math.floor(i / 9)}.${i % 9}`, u.email, "wrong-password")).status, 401);
  const t0 = Date.now();
  const ok = await tryLogin(db, "198.51.100.8", u.email, "password-123", { AUTH_SLOWDOWN_MS: "60" });
  assert.equal(ok.status, 200);
  assert.ok(Date.now() - t0 >= 55, "the correct password was slowed");
});

test("defect 2: forgot-password: the first request is never dropped by other addresses, and repeats are limited (per account since the fourth review)", async () => {
  const db = await newDb();
  const u = await addUser(db);
  const mails = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => (mails.push(JSON.parse(init.body)), Response.json({ id: "m" }));
  try {
    const env = { RESEND_API_KEY: "k", EMAIL_FROM: "Cal <c@example.test>" };
    const ask = (ip) => call(forgot.onRequestPost, db, req("/api/auth/forgot-password", { method: "POST", body: { email: u.email }, headers: ipH(ip) }), env);
    await ask("198.51.100.1"); // the owner's own first request always works, however many addresses asked since
    assert.equal(mails.length, 1);
    for (let i = 1; i < 12; i++) await ask(`198.51.100.${i + 1}`); // eleven other addresses: nothing more is mailed inside five minutes
    for (let i = 0; i < 20; i++) await ask("192.0.2.77"); // one address repeating
    assert.equal(mails.length, 1, `one reset mail per account per five minutes (${mails.length})`);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// 3 -----------------------------------------------------------------------------------------------------------------
test("defect 3: expired/used delete confirmations and usage rows older than 14 days are pruned, bounded", async () => {
  const db = await newDb();
  const u = await addUser(db);
  const other = await addUser(db);
  const { event } = await createEvent(db, { id: u.id }, { title: "Lunch", starts_at: "2027-03-01T10:00:00Z" });
  const old = "2020-01-01T00:00:00.000Z";
  for (let i = 0; i < 5; i++) {
    db.exec(`INSERT INTO talk_delete_confirmations (id,user_id,event_id,title,expires_at,used_at,created_at) VALUES ('exp${i}','${u.id}','${event.id}','x','${old}',NULL,'${old}')`);
    db.exec(`INSERT INTO talk_delete_confirmations (id,user_id,event_id,title,expires_at,used_at,created_at) VALUES ('used${i}','${other.id}','${event.id}','x','2099-01-01T00:00:00.000Z','${old}','${old}')`);
  }
  db.exec(`INSERT INTO talk_usage (user_id,day,requests) VALUES ('${u.id}','2020-01-01',5),('${u.id}','2020-01-02',5)`);
  db.exec(`INSERT INTO email_usage (user_id,day,sent) VALUES ('${u.id}','2020-01-01',5)`);
  const today = new Date().toISOString().slice(0, 10);
  const recent = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);
  db.exec(`INSERT INTO talk_usage (user_id,day,requests) VALUES ('${u.id}','${recent}',1)`);
  db.exec(`INSERT INTO email_usage (user_id,day,sent) VALUES ('${u.id}','${today}',1)`);

  await talk.runTool("delete_calendar_event", { id: event.id }, { db, user: { id: u.id } });
  await pruneBookkeeping(db); // prune runs from the cron path only (fourth review), not from the request

  assert.equal(count(db, "SELECT COUNT(*) n FROM talk_delete_confirmations WHERE id LIKE 'exp%' OR id LIKE 'used%'"), 0, "expired and used confirmations are gone");
  assert.equal(count(db, "SELECT COUNT(*) n FROM talk_delete_confirmations"), 1, "the new, live confirmation stays");
  assert.equal(count(db, "SELECT COUNT(*) n FROM talk_usage WHERE day < '2021-01-01'"), 0);
  assert.equal(count(db, "SELECT COUNT(*) n FROM email_usage WHERE day < '2021-01-01'"), 0);
  assert.equal(count(db, "SELECT COUNT(*) n FROM talk_usage WHERE day = ?", recent), 1, "recent usage is kept");
  assert.equal(count(db, "SELECT COUNT(*) n FROM email_usage WHERE day = ?", today), 1);
});

test("defect 3: the cron run prunes too", async () => {
  const db = await newDb();
  const u = await addUser(db);
  db.exec(`INSERT INTO talk_usage (user_id,day,requests) VALUES ('${u.id}','2020-01-01',5)`);
  db.exec(`INSERT INTO talk_delete_confirmations (id,user_id,event_id,title,expires_at,used_at,created_at) VALUES ('e1','${u.id}','x','x','2020-01-01T00:00:00.000Z',NULL,'2020-01-01T00:00:00.000Z')`);
  const env = { CRON_SECRET_HASH: await sha256Hex("s3cret") };
  const res = await call(cron.onRequestPost, db, req("/api/cron/reminders", { method: "POST", headers: { "X-Cron-Secret": "s3cret" } }), env);
  assert.equal(res.status, 200);
  assert.equal(count(db, "SELECT COUNT(*) n FROM talk_usage"), 0);
  assert.equal(count(db, "SELECT COUNT(*) n FROM talk_delete_confirmations"), 0);
});

// 4 -----------------------------------------------------------------------------------------------------------------
test("defect 4: a malformed session cookie is treated as no cookie (401), not a 500", async () => {
  const db = await newDb();
  for (const cookie of ["ac_session=%E0%A4%A", "ac_session=%", "ac_session=%zz; other=1", "a=%E0%A4%A; ac_session=%E0"]) {
    const get = await call(calendar.onRequestGet, db, req("/api/calendar", { cookie }));
    assert.equal(get.status, 401, cookie);
    assert.equal((await call(reminders.onRequestGet, db, req("/api/reminders", { cookie }))).status, 401, cookie);
  }
  const u = await addUser(db);
  assert.equal((await call(calendar.onRequestGet, db, req("/api/calendar", { cookie: `x=%E0%A4%A; ${u.cookie}` }))).status, 200, "a bad cookie elsewhere does not break a good session");
});

// 5 -----------------------------------------------------------------------------------------------------------------
test("defect 5: IPv6 clients are limited per /64, not per full address", async () => {
  const r = (ip) => new Request("https://cal.test/", { headers: ipH(ip) });
  assert.equal(clientIp(r("2001:db8:1:2:aaaa:bbbb:cccc:dddd")), clientIp(r("2001:db8:1:2:1::9")));
  assert.equal(clientIp(r("2001:DB8:1:2::1")), clientIp(r("2001:db8:1:2:ffff:ffff:ffff:ffff")));
  assert.notEqual(clientIp(r("2001:db8:1:2::1")), clientIp(r("2001:db8:1:3::1")));
  assert.equal(clientIp(r("::ffff:192.0.2.5")), clientIp(r("192.0.2.5")), "IPv4-mapped is the IPv4 address");
  assert.equal(clientIp(r("192.0.2.5")), "192.0.2.5");
  const db = await newDb();
  let last;
  for (let i = 0; i < 30; i++) last = await tryLogin(db, `2001:db8:5:6:${i.toString(16)}::1`, `guess${i}@example.test`, "wrong-password");
  assert.equal(last.status, 429, "rotating the low 64 bits does not dodge the per-address limit");
  assert.equal((await tryLogin(db, "2001:db8:5:7::1", "fresh@example.test", "wrong-password")).status, 401, "a different /64 is unaffected");
});

// 6 -----------------------------------------------------------------------------------------------------------------
test("defect 6: calendar input validation returns 400, never 500", async () => {
  const db = await newDb();
  const u = await addUser(db);
  const post = (body) => call(calendar.onRequestPost, db, req("/api/calendar", { method: "POST", cookie: u.cookie, body }));
  const patch = (body) => call(calendar.onRequestPatch, db, req("/api/calendar", { method: "PATCH", cookie: u.cookie, body }));
  const base = { title: "x", starts_at: "2027-03-01T10:00:00Z" };
  for (const bad of [{ description: { a: 1 } }, { description: 5 }, { location: ["a"] }, { location: true }, { title: { a: 1 } }]) {
    assert.equal((await post({ ...base, ...bad })).status, 400, JSON.stringify(bad));
  }
  const ok = await post(base);
  assert.equal(ok.status, 201);
  for (const bad of [{ description: { a: 1 } }, { location: 7 }, { title: ["t"] }]) assert.equal((await patch({ id: ok.body.event.id, ...bad })).status, 400, JSON.stringify(bad));
  // ends before starts
  assert.equal((await post({ ...base, ends_at: "2027-03-01T09:00:00Z" })).status, 400);
  assert.equal((await post({ ...base, ends_at: "2027-03-01T10:00:00Z" })).status, 201, "equal is allowed");
  assert.equal((await patch({ id: ok.body.event.id, ends_at: "2027-02-28T09:00:00Z" })).status, 400);
  assert.equal((await patch({ id: ok.body.event.id, starts_at: "2027-03-05T10:00:00Z", ends_at: "2027-03-05T11:00:00Z" })).status, 200);
  const shifted = await patch({ id: ok.body.event.id, starts_at: "2027-03-06T10:00:00Z" });
  assert.equal(shifted.status, 200, "moving only the start keeps the event's length instead of inverting it");
  assert.equal(shifted.body.event.ends_at, "2027-03-06T11:00:00.000Z");
  // length caps
  assert.equal((await post({ ...base, description: "d".repeat(10001) })).status, 400);
  assert.equal((await post({ ...base, description: "d".repeat(10000) })).status, 201);
  assert.equal((await post({ ...base, location: "l".repeat(501) })).status, 400);
  assert.equal((await post({ ...base, location: "l".repeat(500) })).status, 201);
  assert.equal((await post({ ...base, title: "t".repeat(301) })).status, 400);
  assert.equal((await post({ ...base, title: "t".repeat(300) })).status, 201);
  assert.equal((await patch({ id: ok.body.event.id, description: "d".repeat(10001) })).status, 400);
  assert.equal((await patch({ id: ok.body.event.id, location: "l".repeat(501) })).status, 400);
  assert.equal((await patch({ id: ok.body.event.id, title: "t".repeat(301) })).status, 400);
});

test("defect 6: reminders PATCH/POST with a null or non-object JSON body is a 400, not an unhandled throw", async () => {
  const db = await newDb();
  const u = await addUser(db);
  for (const body of [{}, null, [], "x", 5]) {
    assert.equal((await call(reminders.onRequestPatch, db, req("/api/reminders", { method: "PATCH", cookie: u.cookie, body }))).status, 400, `PATCH ${JSON.stringify(body)}`);
    assert.equal((await call(reminders.onRequestPost, db, req("/api/reminders", { method: "POST", cookie: u.cookie, body }))).status, 400, `POST ${JSON.stringify(body)}`);
  }
  const mk = await call(reminders.onRequestPost, db, req("/api/reminders", { method: "POST", cookie: u.cookie, body: { title: "r", due_at: "2030-01-01T00:00:00Z" } }));
  assert.equal(mk.status, 201);
  assert.equal((await call(reminders.onRequestPatch, db, req("/api/reminders", { method: "PATCH", cookie: u.cookie, body: { id: mk.body.reminder.id, body: { a: 1 } } }))).status, 400, "non-string body");
  assert.equal((await call(reminders.onRequestPost, db, req("/api/reminders", { method: "POST", cookie: u.cookie, body: { title: "r", due_at: "2030-01-01T00:00:00Z", body: { a: 1 } } }))).status, 400);
  // and the calendar endpoints too
  assert.equal((await call(calendar.onRequestPost, db, req("/api/calendar", { method: "POST", cookie: u.cookie, body: null }))).status, 400);
  assert.equal((await call(calendar.onRequestPatch, db, req("/api/calendar", { method: "PATCH", cookie: u.cookie, body: null }))).status, 400);
});
