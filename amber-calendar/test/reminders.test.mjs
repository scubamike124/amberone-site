import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { addUser, call, newDb, req } from "./helpers.mjs";
import { sha256Hex, uid } from "../functions/_lib/core.js";
import { createEvent } from "../functions/_lib/events.js";
import * as reminders from "../functions/api/reminders.js";
import * as cron from "../functions/api/cron/reminders.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function addReminder(db, userId, { title = "Pay rent", dueAt, calendarEventId = null, email = null } = {}) {
  const id = uid("rem");
  const ts = new Date().toISOString();
  db.exec(
    `INSERT INTO reminders (id,user_id,title,body,due_at,status,channel,notify_email,calendar_event_id,created_at,updated_at) VALUES ('${id}','${userId}','${title}',NULL,'${dueAt}','pending','app',${email ? `'${email}'` : "NULL"},${calendarEventId ? `'${calendarEventId}'` : "NULL"},'${ts}','${ts}')`,
  );
  return id;
}
const past = () => new Date(Date.now() - 60_000).toISOString();
const future = (ms = 3_600_000) => new Date(Date.now() + ms).toISOString();

test("cron endpoint refuses every call when CRON_SECRET_HASH is not configured (AmberOne had a baked-in default)", async () => {
  const db = await newDb();
  const r = await call(cron.onRequestPost, db, req("/api/cron/reminders", { method: "POST", headers: { "X-Cron-Secret": "anything" } }));
  assert.equal(r.status, 401);
});

test("cron endpoint rejects a wrong secret and accepts the right one", async () => {
  const db = await newDb();
  const hash = await sha256Hex("s3cret");
  const env = { CRON_SECRET_HASH: hash };
  assert.equal((await call(cron.onRequestPost, db, req("/api/cron/reminders", { method: "POST", headers: { "X-Cron-Secret": "wrong" } }), env)).status, 401);
  assert.equal((await call(cron.onRequestPost, db, req("/api/cron/reminders", { method: "POST" }), env)).status, 401);
  assert.equal((await call(cron.onRequestGet, db, req("/api/cron/reminders"), env)).status, 405);
  const ok = await call(cron.onRequestPost, db, req("/api/cron/reminders", { method: "POST", headers: { "X-Cron-Secret": "s3cret" } }), env);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.dispatched, 0);
});

test("cron delivers every customer's due reminders without anyone opening the app; future ones wait", async () => {
  const db = await newDb();
  const a = await addUser(db);
  const b = await addUser(db);
  const ra = addReminder(db, a.id, { dueAt: past() });
  const rb = addReminder(db, b.id, { dueAt: past(), title: "Call mum" });
  const later = addReminder(db, a.id, { dueAt: future(), title: "Later" });
  const env = { CRON_SECRET_HASH: await sha256Hex("k") };
  const r = await call(cron.onRequestPost, db, req("/api/cron/reminders", { method: "POST", headers: { "X-Cron-Secret": "k" } }), env);
  assert.equal(r.body.dispatched, 2);
  const status = Object.fromEntries(db.rows("SELECT id, status FROM reminders").map((x) => [x.id, x.status]));
  assert.deepEqual([status[ra], status[rb], status[later]], ["sent", "sent", "pending"]);
  assert.equal(db.rows("SELECT * FROM notifications WHERE user_id = ? AND kind = 'reminder'", a.id).length, 1);
  assert.equal(db.rows("SELECT * FROM notifications WHERE user_id = ? AND kind = 'reminder'", b.id).length, 1);
  // running again does not double-send
  const again = await call(cron.onRequestPost, db, req("/api/cron/reminders", { method: "POST", headers: { "X-Cron-Secret": "k" } }), env);
  assert.equal(again.body.dispatched, 0);
});

test("the reminders API still dispatches that user's due reminders when they open it, and only theirs", async () => {
  const db = await newDb();
  const a = await addUser(db);
  const b = await addUser(db);
  addReminder(db, a.id, { dueAt: past() });
  addReminder(db, b.id, { dueAt: past() });
  const r = await call(reminders.onRequestGet, db, req("/api/reminders", { cookie: a.cookie }));
  assert.equal(r.body.dispatched.length, 1);
  assert.equal(db.rows("SELECT status FROM reminders WHERE user_id = ?", b.id)[0].status, "pending");
});

test("email reminders escape HTML in the title and body", async () => {
  const db = await newDb();
  const a = await addUser(db);
  const sent = [];
  globalThis.fetch = async (url, init) => {
    sent.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response("{}", { status: 200 });
  };
  addReminder(db, a.id, { dueAt: past(), title: "<img src=x onerror=alert(1)>", email: "a@example.test" });
  await reminders.dispatchDueReminders(db, { RESEND_API_KEY: "k", EMAIL_FROM: "Cal <cal@example.test>" }, null);
  assert.equal(sent.length, 1);
  assert.ok(!sent[0].body.html.includes("<img"));
  assert.match(sent[0].body.html, /&lt;img src=x/);
});

/** Moves an event and its pending reminder back in time, as if `ms` had passed since they were created. */
function ageEvent(db, eventId, ms) {
  const shift = (iso) => new Date(Date.parse(iso) - ms).toISOString();
  const e = db.rows("SELECT starts_at, recurrence_until FROM calendar_events WHERE id = ?", eventId)[0];
  db.exec(`UPDATE calendar_events SET starts_at = '${shift(e.starts_at)}'${e.recurrence_until ? `, recurrence_until = '${shift(e.recurrence_until)}'` : ""} WHERE id = '${eventId}'`);
  for (const r of db.rows("SELECT id, due_at FROM reminders WHERE calendar_event_id = ?", eventId)) db.exec(`UPDATE reminders SET due_at = '${shift(r.due_at)}' WHERE id = '${r.id}'`);
}

test("a repeating event keeps reminding: dispatching one occurrence's reminder schedules the next, once", async () => {
  const db = await newDb();
  const u = await addUser(db);
  const seriesStart = new Date(Date.now() + 2 * 3_600_000 - 14 * 86_400_000).toISOString(); // next occurrence in 2h
  const { event } = await createEvent(db, u, { title: "Piano", starts_at: seriesStart, recurrence: "weekly", remind_minutes: 60 });
  let pending = db.rows("SELECT * FROM reminders WHERE calendar_event_id = ? AND status = 'pending'", event.id);
  assert.equal(pending.length, 1);
  const occurrence = Date.now() + 2 * 3_600_000;
  assert.ok(Math.abs(Date.parse(pending[0].due_at) - (occurrence - 3_600_000)) < 2000, "first reminder targets the next future occurrence, not the series start two weeks ago");

  ageEvent(db, event.id, 90 * 60_000); // 90 minutes pass: the reminder is now due, the occurrence is 30 minutes away
  assert.equal((await reminders.dispatchDueReminders(db, {}, null)).length, 1);
  pending = db.rows("SELECT * FROM reminders WHERE calendar_event_id = ? AND status = 'pending'", event.id);
  assert.equal(pending.length, 1, "exactly one reminder re-armed");
  const nextOccurrence = occurrence - 90 * 60_000 + 7 * 86_400_000;
  assert.ok(Math.abs(Date.parse(pending[0].due_at) - (nextOccurrence - 3_600_000)) < 2000, "re-armed for next week's occurrence");
  assert.equal((await reminders.dispatchDueReminders(db, {}, null)).length, 0, "and it is not due yet");
});

test("after an outage only the next future occurrence is re-armed, not one reminder per missed day", async () => {
  const db = await newDb();
  const u = await addUser(db);
  const { event } = await createEvent(db, u, { title: "Meds", starts_at: new Date(Date.now() + 2 * 3_600_000 - 20 * 86_400_000).toISOString(), recurrence: "daily", remind_minutes: 30 });
  ageEvent(db, event.id, 10 * 86_400_000); // ten days pass with the cron down
  assert.equal((await reminders.dispatchDueReminders(db, {}, null)).length, 1);
  const pending = db.rows("SELECT due_at FROM reminders WHERE calendar_event_id = ? AND status = 'pending'", event.id);
  assert.equal(pending.length, 1);
  assert.ok(Date.parse(pending[0].due_at) > Date.now(), "the re-armed reminder is in the future");
});

test("a non-repeating event's reminder does not re-arm; an ended series stops reminding", async () => {
  const db = await newDb();
  const u = await addUser(db);
  const { event } = await createEvent(db, u, { title: "Once", starts_at: new Date(Date.now() + 2 * 3_600_000).toISOString(), remind_minutes: 60 });
  ageEvent(db, event.id, 90 * 60_000);
  await reminders.dispatchDueReminders(db, {}, null);
  assert.equal(db.rows("SELECT * FROM reminders WHERE calendar_event_id = ? AND status = 'pending'", event.id).length, 0);

  const start = Date.now() + 2 * 3_600_000;
  const { event: ended } = await createEvent(db, u, { title: "Ends", starts_at: new Date(start).toISOString(), recurrence: "daily", recurrence_until: new Date(start + 3_600_000).toISOString(), remind_minutes: 60 });
  ageEvent(db, ended.id, 90 * 60_000);
  await reminders.dispatchDueReminders(db, {}, null);
  assert.equal(db.rows("SELECT * FROM reminders WHERE calendar_event_id = ? AND status = 'pending'", ended.id).length, 0, "no occurrence left after recurrence_until");
});

test("reminder CRUD is scoped to the signed-in customer", async () => {
  const db = await newDb();
  const a = await addUser(db);
  const b = await addUser(db);
  const created = await call(reminders.onRequestPost, db, req("/api/reminders", { method: "POST", cookie: a.cookie, body: { title: "Mine", due_at: future() } }));
  assert.equal(created.status, 201);
  const id = created.body.reminder.id;
  assert.equal((await call(reminders.onRequestPatch, db, req("/api/reminders", { method: "PATCH", cookie: b.cookie, body: { id, complete: true } }))).status, 404);
  assert.equal((await call(reminders.onRequestDelete, db, req(`/api/reminders?id=${id}`, { method: "DELETE", cookie: b.cookie }))).status, 404);
  assert.equal((await call(reminders.onRequestPatch, db, req("/api/reminders", { method: "PATCH", cookie: a.cookie, body: { id, complete: true } }))).body.reminder.status, "completed");
});
