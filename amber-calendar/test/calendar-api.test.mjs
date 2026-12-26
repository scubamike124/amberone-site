import { test } from "node:test";
import assert from "node:assert/strict";
import { addUser, call, makeTeam, newDb, req } from "./helpers.mjs";
import { TEST_SIGNUP_INVITE, TEST_SIGNUP_ENV } from "./helpers.mjs";
import * as calendar from "../functions/api/calendar.js";
import * as signup from "../functions/api/auth/signup.js";
import * as login from "../functions/api/auth/login.js";
import * as me from "../functions/api/auth/me.js";
import * as logout from "../functions/api/auth/logout.js";

const iso = (d) => new Date(d).toISOString();
const day = 86_400_000;
const inDays = (n, h = 10) => {
  const d = new Date(Date.now() + n * day);
  d.setUTCHours(h, 0, 0, 0);
  return d.toISOString();
};
const range = `from=${encodeURIComponent(iso(Date.now() - day))}&to=${encodeURIComponent(iso(Date.now() + 60 * day))}`;

test("auth: signup sets an ac_session cookie, me works, an AmberOne ao_session cookie does not", async () => {
  const db = await newDb();
  const s = await call(signup.onRequestPost, db, req("/api/auth/signup", { method: "POST", body: { email: "A@Example.com", password: "longenough1", name: "Ann", invite_code: TEST_SIGNUP_INVITE } }), TEST_SIGNUP_ENV);
  assert.equal(s.status, 201);
  const setCookie = s.headers.get("Set-Cookie");
  assert.match(setCookie, /^ac_session=/);
  assert.equal(s.body.next, "/app");
  const cookie = setCookie.split(";")[0];
  const m = await call(me.onRequestGet, db, req("/api/auth/me", { cookie }));
  assert.equal(m.status, 200);
  assert.equal(m.body.user.email, "a@example.com");
  assert.equal(m.body.user.stripeCustomerId, undefined, "no billing fields in this product");
  // a session token minted for AmberOne must not authenticate here, even with the same token value
  const token = cookie.split("=")[1];
  const foreign = await call(me.onRequestGet, db, req("/api/auth/me", { cookie: `ao_session=${token}` }));
  assert.equal(foreign.status, 401);
  const lo = await call(login.onRequestPost, db, req("/api/auth/login", { method: "POST", body: { email: "a@example.com", password: "longenough1" } }));
  assert.equal(lo.status, 200);
  const bad = await call(login.onRequestPost, db, req("/api/auth/login", { method: "POST", body: { email: "a@example.com", password: "wrong-password" } }));
  assert.equal(bad.status, 401);
  await call(logout.onRequestPost, db, req("/api/auth/logout", { method: "POST", cookie }));
  assert.equal((await call(me.onRequestGet, db, req("/api/auth/me", { cookie }))).status, 401);
});

test("calendar requires a session", async () => {
  const db = await newDb();
  assert.equal((await call(calendar.onRequestGet, db, req("/api/calendar"))).status, 401);
  assert.equal((await call(calendar.onRequestPost, db, req("/api/calendar", { method: "POST", body: { title: "x", starts_at: inDays(1) } }))).status, 401);
});

test("create, list, edit and delete an event; the reminder follows the event", async () => {
  const db = await newDb();
  const u = await addUser(db);
  const post = await call(calendar.onRequestPost, db, req("/api/calendar", { method: "POST", cookie: u.cookie, body: { title: "Dentist", starts_at: inDays(3), location: "Main St", people: "Alex, Sam", remind_minutes: 60 } }));
  assert.equal(post.status, 201);
  const id = post.body.event.id;
  assert.ok(post.body.reminderId);
  assert.deepEqual(JSON.parse(post.body.event.attendees).map((a) => a.name), ["Alex", "Sam"]);

  const list = await call(calendar.onRequestGet, db, req(`/api/calendar?${range}`, { cookie: u.cookie }));
  assert.equal(list.body.events.length, 1);

  const moved = inDays(5, 14);
  const patch = await call(calendar.onRequestPatch, db, req("/api/calendar", { method: "PATCH", cookie: u.cookie, body: { id, title: "Dentist (moved)", starts_at: moved } }));
  assert.equal(patch.status, 200);
  assert.equal(patch.body.event.starts_at, moved);
  const rem = db.rows("SELECT due_at, title FROM reminders WHERE calendar_event_id = ?", id);
  assert.equal(rem.length, 1);
  assert.equal(rem[0].due_at, new Date(Date.parse(moved) - 60 * 60_000).toISOString());
  assert.equal(rem[0].title, "Upcoming: Dentist (moved)");

  // removing the reminder choice removes the pending reminder
  await call(calendar.onRequestPatch, db, req("/api/calendar", { method: "PATCH", cookie: u.cookie, body: { id, remind_minutes: null } }));
  assert.equal(db.rows("SELECT * FROM reminders WHERE calendar_event_id = ?", id).length, 0);

  const del = await call(calendar.onRequestDelete, db, req(`/api/calendar?id=${id}`, { method: "DELETE", cookie: u.cookie }));
  assert.equal(del.status, 200);
  assert.equal((await call(calendar.onRequestGet, db, req(`/api/calendar?${range}`, { cookie: u.cookie }))).body.events.length, 0);
  assert.ok(db.rows("SELECT action FROM audit_logs").some((r) => r.action === "calendar_event.delete"));
});

test("validation: missing title, bad date, bad range", async () => {
  const db = await newDb();
  const u = await addUser(db);
  assert.equal((await call(calendar.onRequestPost, db, req("/api/calendar", { method: "POST", cookie: u.cookie, body: { starts_at: inDays(1) } }))).status, 400);
  assert.equal((await call(calendar.onRequestPost, db, req("/api/calendar", { method: "POST", cookie: u.cookie, body: { title: "x", starts_at: "not a date" } }))).status, 400);
  assert.equal((await call(calendar.onRequestGet, db, req("/api/calendar?from=zzz", { cookie: u.cookie }))).status, 400);
  assert.equal((await call(calendar.onRequestPatch, db, req("/api/calendar", { method: "PATCH", cookie: u.cookie, body: {} }))).status, 400);
});

test("a repeating event is expanded into occurrences, stops at recurrence_until, and one delete removes the series", async () => {
  const db = await newDb();
  const u = await addUser(db);
  const start = inDays(1, 9);
  const until = inDays(15, 23);
  const post = await call(calendar.onRequestPost, db, req("/api/calendar", { method: "POST", cookie: u.cookie, body: { title: "Standup", starts_at: start, recurrence: "weekly", recurrence_until: until, timezone: "America/Los_Angeles" } }));
  assert.equal(post.body.event.recurrence, "weekly");
  assert.equal(post.body.event.timezone, "America/Los_Angeles");
  const list = await call(calendar.onRequestGet, db, req(`/api/calendar?${range}`, { cookie: u.cookie }));
  assert.equal(list.body.events.length, 3, "day 1, 8 and 15");
  assert.ok(list.body.events.every((e) => e.series_id === post.body.event.id));
  // a window that starts after the first occurrence still sees the series (AmberOne would have returned nothing)
  const late = await call(calendar.onRequestGet, db, req(`/api/calendar?from=${encodeURIComponent(inDays(7))}&to=${encodeURIComponent(inDays(30))}`, { cookie: u.cookie }));
  assert.equal(late.body.events.length, 2);
  await call(calendar.onRequestDelete, db, req(`/api/calendar?id=${post.body.event.id}`, { method: "DELETE", cookie: u.cookie }));
  assert.equal((await call(calendar.onRequestGet, db, req(`/api/calendar?${range}`, { cookie: u.cookie }))).body.events.length, 0);
});

test("unknown recurrence values are ignored, not stored", async () => {
  const db = await newDb();
  const u = await addUser(db);
  const post = await call(calendar.onRequestPost, db, req("/api/calendar", { method: "POST", cookie: u.cookie, body: { title: "x", starts_at: inDays(1), recurrence: "fortnightly" } }));
  assert.equal(post.body.event.recurrence, null);
});

test("family sharing: members see shared events, strangers and private events stay hidden, only the owner edits", async () => {
  const db = await newDb();
  const owner = await addUser(db);
  const member = await addUser(db);
  const stranger = await addUser(db);
  const teamId = makeTeam(db, owner.id, [member.id]);

  const shared = await call(calendar.onRequestPost, db, req("/api/calendar", { method: "POST", cookie: owner.cookie, body: { title: "Family dinner", starts_at: inDays(2), visibility: "shared" } }));
  assert.equal(shared.status, 201);
  assert.equal(shared.body.event.team_id, teamId);
  await call(calendar.onRequestPost, db, req("/api/calendar", { method: "POST", cookie: owner.cookie, body: { title: "Surprise gift", starts_at: inDays(2) } }));

  const seenByMember = await call(calendar.onRequestGet, db, req(`/api/calendar?${range}`, { cookie: member.cookie }));
  assert.deepEqual(seenByMember.body.events.map((e) => e.title), ["Family dinner"]);
  assert.equal((await call(calendar.onRequestGet, db, req(`/api/calendar?${range}`, { cookie: stranger.cookie }))).body.events.length, 0);
  assert.equal((await call(calendar.onRequestGet, db, req(`/api/calendar?${range}&scope=shared`, { cookie: owner.cookie }))).body.events.length, 1);
  assert.equal((await call(calendar.onRequestGet, db, req(`/api/calendar?${range}&scope=mine`, { cookie: owner.cookie }))).body.events.length, 2);

  // the member was notified in-app
  assert.equal(db.rows("SELECT * FROM notifications WHERE user_id = ? AND kind = 'calendar'", member.id).length, 1);

  const eventId = shared.body.event.id;
  const editByMember = await call(calendar.onRequestPatch, db, req("/api/calendar", { method: "PATCH", cookie: member.cookie, body: { id: eventId, title: "hijack" } }));
  assert.equal(editByMember.status, 403);
  const editByStranger = await call(calendar.onRequestPatch, db, req("/api/calendar", { method: "PATCH", cookie: stranger.cookie, body: { id: eventId, title: "hijack" } }));
  assert.equal(editByStranger.status, 404);
  assert.equal((await call(calendar.onRequestDelete, db, req(`/api/calendar?id=${eventId}`, { method: "DELETE", cookie: member.cookie }))).status, 404);
  assert.equal(db.rows("SELECT title FROM calendar_events WHERE id = ?", eventId)[0].title, "Family dinner");
});

test("sharing needs a family, and cannot target a family you are not in", async () => {
  const db = await newDb();
  const a = await addUser(db);
  const b = await addUser(db);
  const noFamily = await call(calendar.onRequestPost, db, req("/api/calendar", { method: "POST", cookie: a.cookie, body: { title: "x", starts_at: inDays(1), visibility: "shared" } }));
  assert.equal(noFamily.status, 400);
  const bTeam = makeTeam(db, b.id);
  const wrong = await call(calendar.onRequestPost, db, req("/api/calendar", { method: "POST", cookie: a.cookie, body: { title: "x", starts_at: inDays(1), visibility: "shared", team_id: bTeam } }));
  assert.equal(wrong.status, 403);
});

test("a member who leaves the family loses sight of its events", async () => {
  const db = await newDb();
  const owner = await addUser(db);
  const member = await addUser(db);
  const teamId = makeTeam(db, owner.id, [member.id]);
  await call(calendar.onRequestPost, db, req("/api/calendar", { method: "POST", cookie: owner.cookie, body: { title: "Trip", starts_at: inDays(4), visibility: "shared" } }));
  assert.equal((await call(calendar.onRequestGet, db, req(`/api/calendar?${range}`, { cookie: member.cookie }))).body.events.length, 1);
  db.exec(`UPDATE team_members SET status = 'removed' WHERE team_id = '${teamId}' AND user_id = '${member.id}'`);
  assert.equal((await call(calendar.onRequestGet, db, req(`/api/calendar?${range}`, { cookie: member.cookie }))).body.events.length, 0);
});

test("Google-synced events cannot be edited locally (the next sync would overwrite the edit)", async () => {
  const db = await newDb();
  const u = await addUser(db);
  const ts = new Date().toISOString();
  db.exec(`INSERT INTO calendar_events (id,user_id,title,starts_at,visibility,external_id,external_source,created_at,updated_at) VALUES ('evt_g','${u.id}','From Google','${inDays(1)}','private','g1','googlecalendar','${ts}','${ts}')`);
  const r = await call(calendar.onRequestPatch, db, req("/api/calendar", { method: "PATCH", cookie: u.cookie, body: { id: "evt_g", title: "local edit" } }));
  assert.equal(r.status, 409);
});

test("customer isolation: one customer's events are never returned to or changed by another", async () => {
  const db = await newDb();
  const a = await addUser(db);
  const b = await addUser(db);
  const e = await call(calendar.onRequestPost, db, req("/api/calendar", { method: "POST", cookie: a.cookie, body: { title: "A only", starts_at: inDays(1) } }));
  assert.equal((await call(calendar.onRequestGet, db, req(`/api/calendar?${range}`, { cookie: b.cookie }))).body.events.length, 0);
  assert.equal((await call(calendar.onRequestPatch, db, req("/api/calendar", { method: "PATCH", cookie: b.cookie, body: { id: e.body.event.id, title: "x" } }))).status, 404);
  assert.equal((await call(calendar.onRequestDelete, db, req(`/api/calendar?id=${e.body.event.id}`, { method: "DELETE", cookie: b.cookie }))).status, 404);
});
