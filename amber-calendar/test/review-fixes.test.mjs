// Regression tests for the independent review of PR #7 (each fails against the pre-fix code).
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { addUser, call, makeTeam, newDb, req } from "./helpers.mjs";
import { uid } from "../functions/_lib/core.js";
import { createEvent, listEvents, updateEvent } from "../functions/_lib/events.js";
import * as reminders from "../functions/api/reminders.js";
import * as talk from "../functions/api/talk.js";
import * as oauth from "../functions/api/google-calendar-oauth.js";
import * as sync from "../functions/api/calendar-sync.js";
import * as teams from "../functions/api/teams.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const past = () => new Date(Date.now() - 60_000).toISOString();
function addReminder(db, userId, { title = "Pay rent", dueAt = past(), calendarEventId = null, email = null } = {}) {
  const id = uid("rem");
  const ts = new Date().toISOString();
  db.exec(
    `INSERT INTO reminders (id,user_id,title,body,due_at,status,channel,notify_email,calendar_event_id,created_at,updated_at) VALUES ('${id}','${userId}','${title}',NULL,'${dueAt}','pending','${email ? "email" : "app"}',${email ? `'${email}'` : "NULL"},${calendarEventId ? `'${calendarEventId}'` : "NULL"},'${ts}','${ts}')`,
  );
  return id;
}
const EMAIL_ENV = { RESEND_API_KEY: "rk", EMAIL_FROM: "cal@example.test" };

// 1 ---------------------------------------------------------------------------------------------------------------
test("defect 1: two overlapping dispatch runs send a due reminder exactly once (claim before send)", async () => {
  const db = await newDb();
  const u = await addUser(db);
  addReminder(db, u.id, { email: "ann@example.test" });
  let sends = 0;
  globalThis.fetch = async () => {
    sends += 1;
    await new Promise((r) => setTimeout(r, 5));
    return new Response("{}", { status: 200 });
  };
  await Promise.all([reminders.dispatchDueReminders(db, EMAIL_ENV), reminders.dispatchDueReminders(db, EMAIL_ENV), reminders.dispatchDueReminders(db, EMAIL_ENV, { id: u.id })]);
  assert.equal(sends, 1, "one email");
  assert.equal(db.rows("SELECT * FROM notifications WHERE user_id = ? AND kind = 'reminder'", u.id).length, 1, "one in-app notification");
});

test("defect 1: a failed send restores the reminder to pending, retries are bounded, and the in-app notice is not duplicated", async () => {
  const db = await newDb();
  const u = await addUser(db);
  const id = addReminder(db, u.id, { email: "ann@example.test" });
  let sends = 0;
  globalThis.fetch = async () => {
    sends += 1;
    return new Response("{}", { status: 500 });
  };
  await reminders.dispatchDueReminders(db, EMAIL_ENV);
  assert.equal(db.rows("SELECT status FROM reminders WHERE id = ?", id)[0].status, "pending", "restored after the first failure");
  for (let i = 0; i < 8; i++) await reminders.dispatchDueReminders(db, EMAIL_ENV);
  assert.equal(sends, 3, "bounded: three attempts, then it stops");
  assert.notEqual(db.rows("SELECT status FROM reminders WHERE id = ?", id)[0].status, "pending");
  assert.equal(db.rows("SELECT * FROM notifications WHERE user_id = ? AND kind = 'reminder'", u.id).length, 1);
});

// 2 ---------------------------------------------------------------------------------------------------------------
test("defect 2: a reminder cannot be attached to someone else's event, and dispatch never reads another customer's event", async () => {
  const db = await newDb();
  const a = await addUser(db);
  const b = await addUser(db);
  const { event } = await createEvent(db, { id: a.id }, { title: "Secret surgery", description: "ward 7", starts_at: "2027-03-01T10:00:00Z", recurrence: "daily", remind_minutes: 30 });
  const r = await call(reminders.onRequestPost, db, req("/api/reminders", { method: "POST", cookie: b.cookie, body: { title: "x", due_at: past(), calendar_event_id: event.id } }));
  assert.ok([403, 404].includes(r.status), `got ${r.status}`);
  assert.equal(db.rows("SELECT * FROM reminders WHERE user_id = ?", b.id).length, 0);

  // even a row planted directly must not leak the event through the repeat-reminder path
  addReminder(db, b.id, { calendarEventId: event.id });
  await reminders.dispatchDueReminders(db, {});
  const leaked = db.rows("SELECT * FROM reminders WHERE user_id = ? AND title LIKE 'Upcoming:%'", b.id);
  assert.deepEqual(leaked, []);
});

test("defect 2: a family member may attach a reminder to a visible shared event", async () => {
  const db = await newDb();
  const owner = await addUser(db);
  const member = await addUser(db);
  makeTeam(db, owner.id, [member.id]);
  const { event } = await createEvent(db, { id: owner.id }, { title: "Dinner", starts_at: "2027-03-01T10:00:00Z", visibility: "shared" });
  const r = await call(reminders.onRequestPost, db, req("/api/reminders", { method: "POST", cookie: member.cookie, body: { title: "bring wine", due_at: "2027-02-28T10:00:00Z", calendar_event_id: event.id } }));
  assert.equal(r.status, 201);
});

// 3 ---------------------------------------------------------------------------------------------------------------
test("defect 3: event, reminder and talk timestamps are stored as UTC ISO instants and compare correctly", async () => {
  const db = await newDb();
  const u = await addUser(db);
  const { event } = await createEvent(db, { id: u.id }, { title: "Dentist", starts_at: "2027-03-01T10:00:00-08:00", ends_at: "2027-03-01T11:00:00-08:00" });
  assert.equal(event.starts_at, "2027-03-01T18:00:00.000Z");
  assert.equal(event.ends_at, "2027-03-01T19:00:00.000Z");
  const { event: moved } = await updateEvent(db, { id: u.id }, { id: event.id, starts_at: "2027-03-02T10:00:00+05:30", ends_at: "2027-03-02T11:00:00+05:30" });
  assert.equal(moved.starts_at, "2027-03-02T04:30:00.000Z");
  assert.equal(moved.ends_at, "2027-03-02T05:30:00.000Z");
  // a range given with an offset still matches by instant, not by string order
  const found = await listEvents(db, { id: u.id }, { from: "2027-03-02T04:00:00+00:00", to: "2027-03-02T05:00:00+00:00" });
  assert.equal(found.events.length, 1);

  const posted = await call(reminders.onRequestPost, db, req("/api/reminders", { method: "POST", cookie: (await addUser(db)).cookie, body: { title: "r", due_at: "2027-05-01T09:00:00+14:00" } }));
  assert.equal(posted.body.reminder.due_at, "2027-04-30T19:00:00.000Z");
  const bad = await call(reminders.onRequestPost, db, req("/api/reminders", { method: "POST", cookie: (await addUser(db)).cookie, body: { title: "r", due_at: "next tuesday-ish" } }));
  assert.equal(bad.status, 400);
  const patched = await call(reminders.onRequestPatch, db, req("/api/reminders", { method: "PATCH", cookie: u.cookie, body: { id: addReminder(db, u.id, { dueAt: "2027-06-01T00:00:00.000Z" }), due_at: "2027-06-01T09:00:00+02:00" } }));
  assert.equal(patched.body.reminder.due_at, "2027-06-01T07:00:00.000Z");

  const made = await talk.runTool("create_reminder", { title: "call mum", due_at: "2027-07-01T09:00:00-07:00" }, { db, user: { id: u.id } });
  assert.equal(db.rows("SELECT due_at FROM reminders WHERE id = ?", made.data.id)[0].due_at, "2027-07-01T16:00:00.000Z");
});

const ENV = { GOOGLE_CALENDAR_CLIENT_ID: "cid.apps.test", GOOGLE_CALENDAR_CLIENT_SECRET: "csecret", TOKEN_ENCRYPTION_KEY: "0123456789abcdef-test-key" };
function mockGoogle(events = []) {
  globalThis.fetch = async (url) => {
    const u = new URL(String(url));
    if (u.host === "oauth2.googleapis.com") return Response.json({ access_token: "ya29.access", refresh_token: "1//refresh", expires_in: 3600, token_type: "Bearer" });
    if (u.pathname === "/oauth2/v2/userinfo") return Response.json({ email: "ann@gmail.test" });
    if (u.pathname.endsWith("/events")) return Response.json({ items: events });
    return new Response("unexpected", { status: 500 });
  };
}
async function connect(db, user) {
  mockGoogle();
  const start = await call(oauth.onRequestGet, db, req("/api/google-calendar-oauth", { cookie: user.cookie }), ENV);
  const state = new URL(start.location).searchParams.get("state");
  const done = await call(oauth.onRequestGet, db, req(`/api/google-calendar-oauth?code=abc&state=${encodeURIComponent(state)}`, { cookie: user.cookie }), ENV);
  return { start, state, done };
}

test("defect 3: Google sync stores UTC instants; a date-only all-day event is that date's UTC midnight with all_day set", async () => {
  const db = await newDb();
  const u = await addUser(db);
  await connect(db, u);
  mockGoogle([
    { id: "g1", summary: "Soccer", start: { dateTime: "2027-02-01T09:00:00-08:00" }, end: { dateTime: "2027-02-01T10:00:00-08:00" } },
    { id: "g2", summary: "Holiday", start: { date: "2027-02-02" }, end: { date: "2027-02-03" } },
    { id: "g3", summary: "Broken", start: { dateTime: "not a date" } },
  ]);
  const r = await call(sync.onRequestPost, db, req("/api/calendar-sync", { method: "POST", cookie: u.cookie, body: {} }), ENV);
  assert.equal(r.status, 200);
  const row = (id) => db.rows("SELECT starts_at, ends_at, all_day FROM calendar_events WHERE external_id = ?", id)[0];
  assert.deepEqual({ ...row("g1") }, { starts_at: "2027-02-01T17:00:00.000Z", ends_at: "2027-02-01T18:00:00.000Z", all_day: 0 });
  assert.deepEqual({ ...row("g2") }, { starts_at: "2027-02-02T00:00:00.000Z", ends_at: "2027-02-03T00:00:00.000Z", all_day: 1 });
  assert.equal(row("g3"), undefined, "an unparseable start is skipped, not stored raw");
});

// 4 ---------------------------------------------------------------------------------------------------------------
function scriptOpenAI(rounds) {
  let i = 0;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return Response.json({ choices: [{ message: rounds[Math.min(i++, rounds.length - 1)] }] });
  };
  return () => calls;
}

test("defect 4: /api/talk has a per-customer daily request cap", async () => {
  const db = await newDb();
  const a = await addUser(db);
  const b = await addUser(db);
  const limit = talk.TALK_DAILY_LIMIT ?? 50;
  const openaiCalls = scriptOpenAI([{ role: "assistant", content: "ok" }]);
  const ask = (u) => call(talk.onRequestPost, db, req("/api/talk", { method: "POST", cookie: u.cookie, body: { message: "hi" } }), { OPENAI_API_KEY: "k" });
  for (let i = 0; i < limit; i++) assert.equal((await ask(a)).status, 200);
  const over = await ask(a);
  assert.equal(over.status, 429);
  assert.equal(openaiCalls(), limit, "the provider is not called once the cap is hit");
  assert.equal((await ask(b)).status, 200, "another customer is unaffected");
});

test("defect 4: delete_calendar_event needs an explicit confirm: true", async () => {
  const db = await newDb();
  const u = await addUser(db);
  const { event } = await createEvent(db, { id: u.id }, { title: "Lunch", starts_at: "2027-03-01T10:00:00Z" });
  const first = await talk.runTool("delete_calendar_event", { id: event.id }, { db, user: { id: u.id } });
  assert.equal(first.data.confirmation_needed, true);
  assert.equal(db.rows("SELECT * FROM calendar_events").length, 1);
  assert.equal((await talk.runTool("delete_calendar_event", { id: event.id, confirm: "yes" }, { db, user: { id: u.id } })).data.confirmation_needed, true, "only boolean true confirms");
  assert.equal(db.rows("SELECT * FROM calendar_events").length, 1);
  const done = await talk.runTool("delete_calendar_event", { id: event.id, confirm: true }, { db, user: { id: u.id } });
  assert.equal(done.data.deleted, true);
  assert.equal(db.rows("SELECT * FROM calendar_events").length, 0);
  const schema = talk.TOOLS.find((t) => t.function.name === "delete_calendar_event").function.parameters;
  assert.ok(schema.properties.confirm, "the tool schema advertises confirm");
});

// 5 ---------------------------------------------------------------------------------------------------------------
test("defect 5: a stray GET to the OAuth start URL never disconnects an ACTIVE link; stale state expires after 10 minutes", async () => {
  const db = await newDb();
  const u = await addUser(db);
  await connect(db, u);
  const before = db.rows("SELECT status, metadata_json FROM connected_accounts WHERE user_id = ?", u.id)[0];
  assert.equal(before.status, "ACTIVE");
  const start = await call(oauth.onRequestGet, db, req("/api/google-calendar-oauth", { cookie: u.cookie }), ENV);
  assert.equal(start.status, 302);
  const after = db.rows("SELECT status, metadata_json FROM connected_accounts WHERE user_id = ?", u.id);
  assert.equal(after.length, 1);
  assert.equal(after[0].status, "ACTIVE");
  assert.equal(after[0].metadata_json, before.metadata_json, "tokens untouched");

  // finishing the new flow still works and updates the same connection
  mockGoogle();
  const state = new URL(start.location).searchParams.get("state");
  const done = await call(oauth.onRequestGet, db, req(`/api/google-calendar-oauth?code=abc&state=${encodeURIComponent(state)}`, { cookie: u.cookie }), ENV);
  assert.match(done.location, /connected=googlecalendar$/);
  assert.equal(db.rows("SELECT * FROM connected_accounts WHERE user_id = ?", u.id).length, 1);

  // an old state is refused
  const s2 = await call(oauth.onRequestGet, db, req("/api/google-calendar-oauth", { cookie: u.cookie }), ENV);
  const state2 = new URL(s2.location).searchParams.get("state");
  db.exec(`UPDATE oauth_states SET expires_at = '${new Date(Date.now() - 1000).toISOString()}'`);
  const late = await call(oauth.onRequestGet, db, req(`/api/google-calendar-oauth?code=abc&state=${encodeURIComponent(state2)}`, { cookie: u.cookie }), ENV);
  assert.match(late.location, /error=unknown_state/);
});

// 6 ---------------------------------------------------------------------------------------------------------------
test("defect 6: a date-only recurrence_until includes that whole day (event timezone)", async () => {
  const db = await newDb();
  const u = await addUser(db);
  const { event } = await createEvent(db, { id: u.id }, { title: "Standup", starts_at: "2027-03-01T10:00:00Z", recurrence: "daily", recurrence_until: "2027-03-03" });
  const days = (await listEvents(db, { id: u.id }, { from: "2027-02-28T00:00:00Z", to: "2027-03-10T00:00:00Z" })).events.map((e) => e.starts_at.slice(0, 10));
  assert.deepEqual(days, ["2027-03-01", "2027-03-02", "2027-03-03"]);
  assert.equal(event.recurrence_until, "2027-03-03T23:59:59.999Z");

  const { event: la } = await createEvent(db, { id: u.id }, { title: "LA", starts_at: "2027-03-01T17:00:00Z", recurrence: "daily", timezone: "America/Los_Angeles", recurrence_until: "2027-03-03" });
  assert.equal(la.recurrence_until, "2027-03-04T07:59:59.999Z");
  // a full date-time is still taken exactly
  const { event: exact } = await createEvent(db, { id: u.id }, { title: "T", starts_at: "2027-03-01T10:00:00Z", recurrence: "daily", recurrence_until: "2027-03-03T05:00:00Z" });
  assert.equal(exact.recurrence_until, "2027-03-03T05:00:00.000Z");
});

// 7 ---------------------------------------------------------------------------------------------------------------
test("defect 7: editing title, description, location or recurrence_until resyncs the pending reminder", async () => {
  const db = await newDb();
  const u = await addUser(db);
  const { event } = await createEvent(db, { id: u.id }, { title: "Dentist", starts_at: "2027-03-01T10:00:00Z", remind_minutes: 30 });
  const pending = () => db.rows("SELECT title, body FROM reminders WHERE calendar_event_id = ? AND status = 'pending'", event.id);
  await updateEvent(db, { id: u.id }, { id: event.id, title: "Orthodontist" });
  assert.equal(pending()[0].title, "Upcoming: Orthodontist");
  await updateEvent(db, { id: u.id }, { id: event.id, location: "Main St" });
  assert.equal(pending()[0].body, "Main St");
  await updateEvent(db, { id: u.id }, { id: event.id, description: "bring forms" });
  assert.equal(pending()[0].body, "bring forms");
  assert.equal(pending().length, 1);

  // a series that now ends before its next occurrence loses its pending reminder
  const { event: series } = await createEvent(db, { id: u.id }, { title: "Daily", starts_at: "2026-12-01T10:00:00Z", recurrence: "daily", remind_minutes: 30 });
  const sp = () => db.rows("SELECT due_at FROM reminders WHERE calendar_event_id = ? AND status = 'pending'", series.id);
  assert.equal(sp().length, 1);
  await updateEvent(db, { id: u.id }, { id: series.id, recurrence_until: "2026-12-15" });
  assert.equal(sp().length, 0);
});

test("defect 7: editing an event whose reminder already fired does not fire a new one", async () => {
  const db = await newDb();
  const u = await addUser(db);
  const { event } = await createEvent(db, { id: u.id }, { title: "Dentist", starts_at: "2027-03-01T10:00:00Z", remind_minutes: 30 });
  db.exec(`UPDATE reminders SET status = 'sent' WHERE calendar_event_id = '${event.id}'`);
  await updateEvent(db, { id: u.id }, { id: event.id, title: "Renamed" });
  assert.equal(db.rows("SELECT * FROM reminders WHERE calendar_event_id = ? AND status = 'pending'", event.id).length, 0);
});

// 8 ---------------------------------------------------------------------------------------------------------------
test("defect 8: the migration plan never exports password hashes or tokens with SELECT *", () => {
  const plan = readFileSync(new URL("../docs/EXTRACTION-PLAN.md", import.meta.url), "utf8");
  assert.doesNotMatch(plan, /SELECT \* FROM (users|connected_accounts)/i);
  assert.match(plan, /SELECT id, email, name, created_at, updated_at FROM users/);
  assert.doesNotMatch(plan.match(/SELECT id, email[^`]*FROM users/)[0], /password|salt/);
  assert.doesNotMatch(plan.match(/SELECT id, user_id, provider[^`]*FROM connected_accounts/)[0], /token|composio_connected_account_id|auth_config_id/);
  assert.match(plan, /team_members/);
  assert.match(plan, /pending invit/i);
});

// 9 ---------------------------------------------------------------------------------------------------------------
test("defect 9: deleting a family you do not own returns 404, deletes nothing and writes no audit row", async () => {
  const db = await newDb();
  const owner = await addUser(db);
  const other = await addUser(db);
  const teamId = makeTeam(db, owner.id);
  const r = await call(teams.onRequest, db, req(`/api/teams?id=${teamId}`, { method: "DELETE", cookie: other.cookie }));
  assert.ok([403, 404].includes(r.status), `got ${r.status}`);
  assert.notEqual(r.body.deleted, true);
  assert.equal(db.rows("SELECT * FROM teams WHERE id = ?", teamId).length, 1);
  assert.equal(db.rows("SELECT * FROM audit_logs WHERE action = 'team.delete'").length, 0);
  assert.ok([403, 404].includes((await call(teams.onRequest, db, req("/api/teams", { method: "DELETE", cookie: owner.cookie }))).status), "missing id");
  const ok = await call(teams.onRequest, db, req(`/api/teams?id=${teamId}`, { method: "DELETE", cookie: owner.cookie }));
  assert.equal(ok.status, 200);
  assert.equal(ok.body.deleted, true);
  assert.equal(db.rows("SELECT * FROM audit_logs WHERE action = 'team.delete'").length, 1);
});

// 10 --------------------------------------------------------------------------------------------------------------
test("defect 10: with several families, sharing needs an explicit team id; with one it is deterministic", async () => {
  const db = await newDb();
  const u = await addUser(db);
  const first = makeTeam(db, u.id);
  const solo = await createEvent(db, { id: u.id }, { title: "One family", starts_at: "2027-03-01T10:00:00Z", visibility: "shared" });
  assert.equal(solo.event.team_id, first);
  const second = makeTeam(db, u.id);
  db.exec(`UPDATE team_members SET created_at = '2999-01-01T00:00:00.000Z' WHERE team_id = '${second}'`);
  await assert.rejects(() => createEvent(db, { id: u.id }, { title: "Which?", starts_at: "2027-03-01T10:00:00Z", visibility: "shared" }), (e) => e.status === 400 && /team/i.test(e.message));
  const explicit = await createEvent(db, { id: u.id }, { title: "Explicit", starts_at: "2027-03-01T10:00:00Z", visibility: "shared", team_id: second });
  assert.equal(explicit.event.team_id, second);
});
