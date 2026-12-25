// Events and their reminders from creation to deletion, on a fake clock: delete, move, repeat-until, all-day placement,
// daylight-saving changes and an outage. Each test drives the real handlers against the node:sqlite D1 shim.
process.env.TZ = "America/Los_Angeles"; // the "viewer's own zone" for the client helper below; the server code never reads it

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { addUser, call, makeTeam, newDb, req } from "./helpers.mjs";
import { sha256Hex } from "../functions/_lib/core.js";
import * as calendar from "../functions/api/calendar.js";
import * as reminders from "../functions/api/reminders.js";
import * as cron from "../functions/api/cron/reminders.js";
import { runTool } from "../functions/api/talk.js";

const CRON_ENV = { CRON_SECRET_HASH: await sha256Hex("k") };
const runCron = (db) => call(cron.onRequestPost, db, req("/api/cron/reminders", { method: "POST", headers: { "X-Cron-Secret": "k" } }), CRON_ENV);
const post = (db, u, body) => call(calendar.onRequestPost, db, req("/api/calendar", { method: "POST", cookie: u.cookie, body }));
const patch = (db, u, body) => call(calendar.onRequestPatch, db, req("/api/calendar", { method: "PATCH", cookie: u.cookie, body }));
const del = (db, u, id) => call(calendar.onRequestDelete, db, req(`/api/calendar?id=${encodeURIComponent(id)}`, { method: "DELETE", cookie: u.cookie }));
const list = (db, u, from, to) => call(calendar.onRequestGet, db, req(`/api/calendar?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&limit=500`, { cookie: u.cookie }));
const pending = (db) => db.rows("SELECT id, title, due_at, calendar_event_id FROM reminders WHERE status = 'pending' ORDER BY due_at");
const notices = (db, userId) => db.rows("SELECT title FROM notifications WHERE user_id = ? AND kind = 'reminder' ORDER BY created_at", userId).map((r) => r.title);

/** Starts the fake clock; returns a function that moves it. Only Date is faked, so awaits still run. */
function clock(t, iso) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(iso) });
  return (next) => t.mock.timers.setTime(Date.parse(next));
}

test("deleting an event cancels its reminder: nothing is delivered for an event that is gone", async (t) => {
  const at = clock(t, "2027-05-03T12:00:00Z");
  const db = await newDb();
  const u = await addUser(db);
  const created = await post(db, u, { title: "Dentist", starts_at: "2027-05-04T15:00:00Z", remind_minutes: 60 });
  assert.equal(created.status, 201);
  assert.deepEqual(pending(db).map((r) => r.due_at), ["2027-05-04T14:00:00.000Z"]);

  assert.equal((await del(db, u, created.body.event.id)).status, 200);
  assert.deepEqual(pending(db), [], "the pending reminder is removed with the event");

  at("2027-05-04T14:00:30Z"); // the moment the reminder would have been due
  assert.equal((await runCron(db)).body.dispatched, 0);
  assert.deepEqual(notices(db, u.id), []);
});

test("deleting a repeating event cancels the series' reminder too, and keeps reminders that were already delivered", async (t) => {
  const at = clock(t, "2027-05-03T12:00:00Z");
  const db = await newDb();
  const u = await addUser(db);
  const created = await post(db, u, { title: "Piano", starts_at: "2027-05-04T15:00:00Z", recurrence: "weekly", remind_minutes: 30 });
  at("2027-05-04T14:30:10Z");
  assert.equal((await runCron(db)).body.dispatched, 1);
  assert.deepEqual(pending(db).map((r) => r.due_at), ["2027-05-11T14:30:00.000Z"], "re-armed for next week");

  assert.equal((await del(db, u, created.body.event.id)).status, 200);
  assert.deepEqual(pending(db), []);
  assert.equal(db.rows("SELECT status FROM reminders WHERE user_id = ?", u.id).map((r) => r.status).join(), "sent", "the delivered one stays as history");
  at("2027-05-11T14:31:00Z");
  assert.equal((await runCron(db)).body.dispatched, 0);
  assert.deepEqual(notices(db, u.id), ["Upcoming: Piano"]);
});

test("deleting an event leaves other people's reminders alone", async (t) => {
  clock(t, "2027-05-03T12:00:00Z");
  const db = await newDb();
  const owner = await addUser(db);
  const member = await addUser(db);
  makeTeam(db, owner.id, [member.id]);
  const created = await post(db, owner, { title: "Picnic", starts_at: "2027-05-08T17:00:00Z", visibility: "shared", remind_minutes: 60 });
  const own = await call(reminders.onRequestPost, db, req("/api/reminders", { method: "POST", cookie: member.cookie, body: { title: "Buy bread for the picnic", due_at: "2027-05-08T09:00:00Z", calendar_event_id: created.body.event.id } }));
  assert.equal(own.status, 201);
  assert.equal((await del(db, owner, created.body.event.id)).status, 200);
  assert.deepEqual(pending(db).map((r) => [r.title, r.calendar_event_id]), [["Buy bread for the picnic", null]], "the member's own reminder is theirs to keep or delete");
});

test("moving an event moves its reminder: the old time stays silent and the new time fires once", async (t) => {
  const at = clock(t, "2027-05-03T12:00:00Z");
  const db = await newDb();
  const u = await addUser(db);
  const created = await post(db, u, { title: "Lunch", starts_at: "2027-05-04T19:00:00Z", ends_at: "2027-05-04T20:00:00Z", remind_minutes: 15 });
  const moved = await patch(db, u, { id: created.body.event.id, starts_at: "2027-05-06T19:30:00Z" });
  assert.equal(moved.status, 200);
  assert.equal(moved.body.event.ends_at, "2027-05-06T20:30:00.000Z", "the length is kept");
  assert.deepEqual(pending(db).map((r) => r.due_at), ["2027-05-06T19:15:00.000Z"]);

  at("2027-05-04T18:46:00Z");
  assert.equal((await runCron(db)).body.dispatched, 0, "nothing at the old time");
  at("2027-05-06T19:15:20Z");
  assert.equal((await runCron(db)).body.dispatched, 1);
  assert.equal((await runCron(db)).body.dispatched, 0, "once");
  assert.deepEqual(notices(db, u.id), ["Upcoming: Lunch"]);

  // moved again after its reminder fired: a new reminder is armed for the new time
  await patch(db, u, { id: created.body.event.id, starts_at: "2027-05-09T19:30:00Z" });
  assert.deepEqual(pending(db).map((r) => r.due_at), ["2027-05-09T19:15:00.000Z"]);
});

test("a reminder that came due while the cron was down is delivered once when it comes back, not lost and not repeated", async (t) => {
  const at = clock(t, "2027-05-03T12:00:00Z");
  const db = await newDb();
  const u = await addUser(db);
  await post(db, u, { title: "Flight", starts_at: "2027-05-04T15:00:00Z", remind_minutes: 120 });
  await call(reminders.onRequestPost, db, req("/api/reminders", { method: "POST", cookie: u.cookie, body: { title: "Take passport", due_at: "2027-05-04T12:00:00Z" } }));
  at("2027-05-04T16:40:00Z"); // nothing ran for hours
  assert.equal((await runCron(db)).body.dispatched, 2);
  assert.equal((await runCron(db)).body.dispatched, 0);
  assert.deepEqual(notices(db, u.id).sort(), ["Take passport", "Upcoming: Flight"]);
  assert.deepEqual(pending(db), []);
});

test("a series cannot stop repeating before it starts (it would be stored but never shown)", async (t) => {
  clock(t, "2027-05-03T12:00:00Z");
  const db = await newDb();
  const u = await addUser(db);
  const bad = await post(db, u, { title: "Ghost", starts_at: "2027-05-10T15:00:00Z", recurrence: "weekly", recurrence_until: "2027-05-08", remind_minutes: 30 });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /recurrence_until/);
  assert.equal(db.rows("SELECT COUNT(*) AS n FROM calendar_events")[0].n, 0, "nothing stored");
  assert.equal(db.rows("SELECT COUNT(*) AS n FROM reminders")[0].n, 0);

  // the same day is fine: the series has exactly its first occurrence
  const sameDay = await post(db, u, { title: "Once", starts_at: "2027-05-10T15:00:00Z", recurrence: "weekly", recurrence_until: "2027-05-10" });
  assert.equal(sameDay.status, 201);
  const seen = await list(db, u, "2027-05-01T00:00:00Z", "2027-06-30T00:00:00Z");
  assert.deepEqual(seen.body.events.map((e) => e.starts_at), ["2027-05-10T15:00:00.000Z"]);

  // an edit cannot create the same state, by moving the start past the end or pulling the end before the start
  assert.equal((await patch(db, u, { id: sameDay.body.event.id, starts_at: "2027-05-20T15:00:00Z" })).status, 400);
  assert.equal((await patch(db, u, { id: sameDay.body.event.id, recurrence_until: "2027-05-01" })).status, 400);
  assert.equal((await patch(db, u, { id: sameDay.body.event.id, title: "Still once" })).status, 200, "other edits are unaffected");
  // a non-repeating event ignores a stray repeat-until, as before
  assert.equal((await post(db, u, { title: "Single", starts_at: "2027-05-10T15:00:00Z", recurrence_until: "2027-05-01" })).status, 201);
});

function loadClient() {
  const ctx = { window: {}, location: { search: "", pathname: "/app" }, URLSearchParams, Intl, Date };
  vm.runInNewContext(readFileSync(new URL("../public/assets/app.js", import.meta.url), "utf8"), ctx);
  return ctx.window.AmberCalendar;
}

test("an all-day event is shown on its own date, wherever the viewer is; a timed event on the viewer's day", () => {
  const A = loadClient();
  // a Google all-day event: stored as that date's UTC midnight, no timezone
  const holiday = { all_day: 1, starts_at: "2027-02-02T00:00:00.000Z", timezone: null };
  const local = new Date(holiday.starts_at);
  assert.equal(`${local.getFullYear()}-${local.getMonth() + 1}-${local.getDate()}`, "2027-2-1", "in Los Angeles that instant is still the evening before");
  assert.equal(A.eventDayKey(holiday), "2027-02-02");
  // an all-day event created in Tokyo keeps its Tokyo date for a viewer in Los Angeles
  assert.equal(A.eventDayKey({ all_day: 1, starts_at: "2027-02-02T00:00:00.000Z", timezone: "Asia/Tokyo" }), "2027-02-02");
  // one created in Los Angeles (09:00 local picked in the form) stays on its date
  assert.equal(A.eventDayKey({ all_day: 1, starts_at: "2027-02-02T17:00:00.000Z", timezone: "America/Los_Angeles" }), "2027-02-02");
  // a timed event is an instant: 02:00 UTC is 6 pm the day before for this viewer
  assert.equal(A.eventDayKey({ all_day: 0, starts_at: "2027-02-02T02:00:00.000Z", timezone: "Asia/Tokyo" }), "2027-02-01");
  assert.equal(A.eventDayKey({ all_day: 0, starts_at: null }), "");
  assert.equal(A.eventDayKey(null), "");
  const html = readFileSync(new URL("../public/app.html", import.meta.url), "utf8");
  assert.match(html, /const k = A\.eventDayKey\(e\);/, "the month grid and the day list bucket events with the helper");
});

test("a bare date on an event that has a zone is that day on the event's own clock, not UTC midnight", async (t) => {
  clock(t, "2027-01-02T18:00:00Z");
  const db = await newDb();
  const u = await addUser(db);
  const A = loadClient();
  const LA = "America/Los_Angeles";
  // West of Greenwich the date's UTC midnight is still the evening before, so the event showed on 4 January.
  // The assistant ("my birthday is on the 5th, all day"): the event takes the customer's zone
  const said = await runTool("create_calendar_event", { title: "Birthday", starts_at: "2027-01-05", all_day: true }, { db, user: u, timeZone: LA });
  assert.equal(said.data.starts_at, "2027-01-05T08:00:00.000Z", "midnight in Los Angeles");
  // the API with the event's zone, and a bare end date
  const made = await post(db, u, { title: "Trip", starts_at: "2027-01-09", ends_at: "2027-01-10", all_day: true, timezone: LA });
  assert.deepEqual([made.status, made.body.event.starts_at, made.body.event.ends_at], [201, "2027-01-09T08:00:00.000Z", "2027-01-10T08:00:00.000Z"]);
  const seen = await list(db, u, "2027-01-01T00:00:00Z", "2027-01-31T00:00:00Z");
  assert.deepEqual(seen.body.events.map((e) => [e.title, e.timezone, A.eventDayKey(e)]), [["Birthday", LA, "2027-01-05"], ["Trip", LA, "2027-01-09"]], "each is shown on the date that was given");
  // moving it to another date
  const moved = await patch(db, u, { id: made.body.event.id, starts_at: "2027-01-14", ends_at: "2027-01-15" });
  assert.deepEqual([moved.body.event.starts_at, moved.body.event.ends_at, A.eventDayKey(moved.body.event)], ["2027-01-14T08:00:00.000Z", "2027-01-15T08:00:00.000Z", "2027-01-14"]);
  // "remind me on 5 January" is the start of that day for the customer, not 4 pm on the 4th
  const reminder = await runTool("create_reminder", { title: "Renew passport", due_at: "2027-01-05" }, { db, user: u, timeZone: LA });
  assert.equal(reminder.data.due_at, "2027-01-05T08:00:00.000Z");

  // east of Greenwich the same rule holds
  const tokyo = await post(db, u, { title: "Holiday", starts_at: "2027-01-20", all_day: true, timezone: "Asia/Tokyo" });
  assert.deepEqual([tokyo.body.event.starts_at, A.eventDayKey(tokyo.body.event)], ["2027-01-19T15:00:00.000Z", "2027-01-20"]);
  // unchanged: with no zone a bare date is that date's UTC midnight (as Google sync stores an all-day event), and an impossible date is refused
  const floating = await post(db, u, { title: "No zone", starts_at: "2027-01-26", all_day: true });
  assert.deepEqual([floating.body.event.starts_at, A.eventDayKey(floating.body.event)], ["2027-01-26T00:00:00.000Z", "2027-01-26"]);
  assert.equal((await runTool("create_reminder", { title: "No zone", due_at: "2027-01-26" }, { db, user: u, timeZone: null })).data.due_at, "2027-01-26T00:00:00.000Z");
  assert.equal((await post(db, u, { title: "Never", starts_at: "2027-02-30", all_day: true, timezone: LA })).status, 400);
});

test("a weekly 9 am New York event stays 9 am across both 2027 clock changes, and so does its reminder", async (t) => {
  const at = clock(t, "2027-03-01T12:00:00Z");
  const db = await newDb();
  const u = await addUser(db);
  // the form's value has no offset: it is read in the event's own timezone
  const created = await post(db, u, { title: "Standup", starts_at: "2027-03-06T09:00", ends_at: "2027-03-06T09:30", timezone: "America/New_York", recurrence: "weekly", remind_minutes: 60 });
  assert.equal(created.status, 201);
  assert.equal(created.body.event.starts_at, "2027-03-06T14:00:00.000Z", "09:00 EST");

  const spring = await list(db, u, "2027-03-01T00:00:00Z", "2027-03-28T00:00:00Z");
  assert.deepEqual(spring.body.events.map((e) => e.starts_at), ["2027-03-06T14:00:00.000Z", "2027-03-13T14:00:00.000Z", "2027-03-20T13:00:00.000Z", "2027-03-27T13:00:00.000Z"], "clocks go forward on 14 March: 09:00 EDT is 13:00 UTC");
  assert.deepEqual(spring.body.events.map((e) => e.ends_at.slice(11, 16)), ["14:30", "14:30", "13:30", "13:30"], "the length is kept");
  const autumn = await list(db, u, "2027-10-29T00:00:00Z", "2027-11-15T00:00:00Z");
  assert.deepEqual(autumn.body.events.map((e) => e.starts_at), ["2027-10-30T13:00:00.000Z", "2027-11-06T13:00:00.000Z", "2027-11-13T14:00:00.000Z"], "clocks go back on 7 November");

  // the reminder is one hour before each local 9 am, including the first one after the change
  assert.deepEqual(pending(db).map((r) => r.due_at), ["2027-03-06T13:00:00.000Z"]);
  at("2027-03-06T13:00:05Z");
  assert.equal((await runCron(db)).body.dispatched, 1);
  assert.deepEqual(pending(db).map((r) => r.due_at), ["2027-03-13T13:00:00.000Z"]);
  at("2027-03-13T13:00:05Z");
  assert.equal((await runCron(db)).body.dispatched, 1);
  assert.deepEqual(pending(db).map((r) => r.due_at), ["2027-03-20T12:00:00.000Z"], "08:00 EDT, not an hour late");
});

test("a daily event at a time the spring change skips moves forward that one day and then returns", async (t) => {
  clock(t, "2027-03-01T12:00:00Z");
  const db = await newDb();
  const u = await addUser(db);
  await post(db, u, { title: "Night meds", starts_at: "2027-03-12T02:30", timezone: "America/New_York", recurrence: "daily", recurrence_until: "2027-03-16" });
  const seen = await list(db, u, "2027-03-12T00:00:00Z", "2027-03-20T00:00:00Z");
  assert.deepEqual(seen.body.events.map((e) => e.starts_at), [
    "2027-03-12T07:30:00.000Z",
    "2027-03-13T07:30:00.000Z",
    "2027-03-14T07:30:00.000Z", // 02:30 does not exist on the 14th: it is 03:30 EDT
    "2027-03-15T06:30:00.000Z",
    "2027-03-16T06:30:00.000Z", // the repeat-until date includes that whole New York day
  ]);
});
