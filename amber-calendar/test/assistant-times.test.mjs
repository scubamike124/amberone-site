// The assistant is told the customer's timezone and resolves "3 pm" against it. A time it then writes without an offset
// must mean the customer's clock, not UTC. Scripted model (no call to OpenAI), fake clock, real handlers.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { addUser, call, newDb, req } from "./helpers.mjs";
import { sha256Hex } from "../functions/_lib/core.js";
import * as talk from "../functions/api/talk.js";
import * as calendar from "../functions/api/calendar.js";
import * as cron from "../functions/api/cron/reminders.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function scriptModel(rounds) {
  let i = 0;
  globalThis.fetch = async (url) => {
    assert.equal(String(url), "https://api.openai.com/v1/chat/completions");
    return Response.json({ choices: [{ message: rounds[Math.min(i++, rounds.length - 1)] }] });
  };
}
const toolCall = (name, args) => ({ role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name, arguments: JSON.stringify(args) } }] });
const say = (db, u, message, timezone) => call(talk.onRequestPost, db, req("/api/talk", { method: "POST", cookie: u.cookie, body: { message, ...(timezone ? { timezone } : {}) } }), { OPENAI_API_KEY: "test-key-not-real" });

test("'remind me at 3 pm' from Los Angeles fires at 3 pm Los Angeles time, not 3 pm UTC", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-05-03T18:00:00Z") });
  const db = await newDb();
  const u = await addUser(db);
  scriptModel([toolCall("create_reminder", { title: "Call the school", due_at: "2027-05-04T15:00:00" }), { role: "assistant", content: "I'll remind you tomorrow at 3 pm." }]);
  const r = await say(db, u, "remind me to call the school tomorrow at 3pm", "America/Los_Angeles");
  assert.equal(r.status, 200);
  assert.deepEqual(db.rows("SELECT title, due_at FROM reminders").map((x) => [x.title, x.due_at]), [["Call the school", "2027-05-04T22:00:00.000Z"]], "15:00 PDT");

  const env = { CRON_SECRET_HASH: await sha256Hex("k") };
  const run = () => call(cron.onRequestPost, db, req("/api/cron/reminders", { method: "POST", headers: { "X-Cron-Secret": "k" } }), env);
  t.mock.timers.setTime(Date.parse("2027-05-04T15:00:30Z")); // 3 pm UTC is 8 am in Los Angeles: too early
  assert.equal((await run()).body.dispatched, 0);
  t.mock.timers.setTime(Date.parse("2027-05-04T22:00:30Z"));
  assert.equal((await run()).body.dispatched, 1);

  // a time the model wrote with an offset is taken exactly
  scriptModel([toolCall("create_reminder", { title: "Flight", due_at: "2027-06-01T15:00:00-04:00" }), { role: "assistant", content: "Done." }]);
  await say(db, u, "remind me of my flight", "America/Los_Angeles");
  assert.equal(db.rows("SELECT due_at FROM reminders WHERE title = 'Flight'")[0].due_at, "2027-06-01T19:00:00.000Z");
});

test("an event the assistant creates without naming a zone takes the customer's, so a weekly 9 am stays 9 am", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-03-01T12:00:00Z") });
  const db = await newDb();
  const u = await addUser(db);
  scriptModel([toolCall("create_calendar_event", { title: "Standup", starts_at: "2027-03-06T09:00:00", recurrence: "weekly", remind_minutes: 30 }), { role: "assistant", content: "Booked." }]);
  await say(db, u, "standup every Saturday at 9", "America/New_York");
  const ev = db.rows("SELECT starts_at, timezone FROM calendar_events")[0];
  assert.deepEqual([ev.starts_at, ev.timezone], ["2027-03-06T14:00:00.000Z", "America/New_York"]);
  const seen = await call(calendar.onRequestGet, db, req(`/api/calendar?from=${encodeURIComponent("2027-03-01T00:00:00Z")}&to=${encodeURIComponent("2027-03-22T00:00:00Z")}`, { cookie: u.cookie }));
  assert.deepEqual(seen.body.events.map((e) => e.starts_at), ["2027-03-06T14:00:00.000Z", "2027-03-13T14:00:00.000Z", "2027-03-20T13:00:00.000Z"], "still 9 am after the clocks change");
  assert.equal(db.rows("SELECT due_at FROM reminders WHERE status = 'pending'")[0].due_at, "2027-03-06T13:30:00.000Z");

  // a zone the model names itself wins over the customer's
  scriptModel([toolCall("create_calendar_event", { title: "Call Tokyo", starts_at: "2027-03-10T09:00:00", timezone: "Asia/Tokyo" }), { role: "assistant", content: "Booked." }]);
  await say(db, u, "9am Tokyo time on the 10th", "America/New_York");
  const tokyo = db.rows("SELECT starts_at, timezone FROM calendar_events WHERE title = 'Call Tokyo'")[0];
  assert.deepEqual([tokyo.starts_at, tokyo.timezone], ["2027-03-10T00:00:00.000Z", "Asia/Tokyo"]);
});

test("moving an event through the assistant: its own zone if it has one, otherwise the customer's clock", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-05-03T18:00:00Z") });
  const db = await newDb();
  const u = await addUser(db);
  const other = await addUser(db);
  const ts = new Date().toISOString();
  // an event imported without a zone, one made in the app with a zone, and someone else's
  db.exec(`INSERT INTO calendar_events (id,user_id,title,starts_at,ends_at,created_at,updated_at) VALUES ('evt_old','${u.id}','Imported','2027-05-05T16:00:00.000Z','2027-05-05T17:00:00.000Z','${ts}','${ts}')`);
  db.exec(`INSERT INTO calendar_events (id,user_id,title,starts_at,timezone,created_at,updated_at) VALUES ('evt_ny','${u.id}','New York call','2027-05-05T13:00:00.000Z','America/New_York','${ts}','${ts}')`);
  db.exec(`INSERT INTO calendar_events (id,user_id,title,starts_at,created_at,updated_at) VALUES ('evt_theirs','${other.id}','Theirs','2027-05-05T16:00:00.000Z','${ts}','${ts}')`);
  const move = async (id, starts_at) => {
    scriptModel([toolCall("update_calendar_event", { id, starts_at }), { role: "assistant", content: "Moved." }]);
    return say(db, u, "move it to 3pm on the 6th", "America/Los_Angeles");
  };
  const row = (id) => db.rows("SELECT starts_at, ends_at, timezone FROM calendar_events WHERE id = ?", id)[0];

  await move("evt_old", "2027-05-06T15:00:00");
  assert.deepEqual(Object.values(row("evt_old")), ["2027-05-06T22:00:00.000Z", "2027-05-06T23:00:00.000Z", null], "3 pm Los Angeles, an hour long as before, still without a zone");
  await move("evt_ny", "2027-05-06T15:00:00");
  assert.equal(row("evt_ny").starts_at, "2027-05-06T19:00:00.000Z", "an event with its own zone keeps reading times in it (3 pm New York)");
  await move("evt_old", "2027-05-07T15:00:00+02:00");
  assert.equal(row("evt_old").starts_at, "2027-05-07T13:00:00.000Z", "a time with an offset is exact");
  const r = await move("evt_theirs", "2027-05-06T15:00:00");
  assert.equal(r.status, 200);
  assert.equal(row("evt_theirs").starts_at, "2027-05-05T16:00:00.000Z", "someone else's event is not touched");
  await move("evt_old", "2027-02-30T15:00:00");
  assert.equal(row("evt_old").starts_at, "2027-05-07T13:00:00.000Z", "an impossible date changes nothing");
});

test("when the app sends no zone, or a made-up one, an offset-less time is read as UTC, as before", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-05-03T18:00:00Z") });
  const db = await newDb();
  const u = await addUser(db);
  scriptModel([toolCall("create_reminder", { title: "No zone", due_at: "2027-05-04T15:00:00" }), { role: "assistant", content: "Done." }]);
  await say(db, u, "remind me", null);
  scriptModel([toolCall("create_reminder", { title: "Bad zone", due_at: "2027-05-04T15:00:00" }), { role: "assistant", content: "Done." }]);
  await say(db, u, "remind me", "Mars/Olympus_Mons");
  assert.deepEqual(db.rows("SELECT title, due_at FROM reminders ORDER BY title").map((x) => [x.title, x.due_at]), [["Bad zone", "2027-05-04T15:00:00.000Z"], ["No zone", "2027-05-04T15:00:00.000Z"]]);
  scriptModel([toolCall("create_calendar_event", { title: "Bad zone event", starts_at: "2027-05-04T15:00:00" }), { role: "assistant", content: "Done." }]);
  await say(db, u, "book it", "Mars/Olympus_Mons");
  assert.deepEqual(db.rows("SELECT starts_at, timezone FROM calendar_events").map((x) => [x.starts_at, x.timezone]), [["2027-05-04T15:00:00.000Z", null]]);
});
