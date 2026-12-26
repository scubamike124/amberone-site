// Who can reach what: sign-up, sign-in, sign-out, session expiry and password reset; one customer against another on
// every endpoint that takes an id; family membership in each state; and what deleting a family does to shared events.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { addUser, call, makeTeam, newDb, req } from "./helpers.mjs";
import { TEST_SIGNUP_INVITE, TEST_SIGNUP_ENV } from "./helpers.mjs";
import { uid } from "../functions/_lib/core.js";
import * as signup from "../functions/api/auth/signup.js";
import * as login from "../functions/api/auth/login.js";
import * as logout from "../functions/api/auth/logout.js";
import * as me from "../functions/api/auth/me.js";
import * as forgot from "../functions/api/auth/forgot-password.js";
import * as reset from "../functions/api/auth/reset-password.js";
import * as account from "../functions/api/account.js";
import * as calendar from "../functions/api/calendar.js";
import * as reminders from "../functions/api/reminders.js";
import * as notifications from "../functions/api/notifications.js";
import * as teams from "../functions/api/teams.js";
import * as services from "../functions/api/connected-services.js";
import * as sync from "../functions/api/calendar-sync.js";
import * as talk from "../functions/api/talk.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const day = 86_400_000;
const inDays = (n, h = 10) => {
  const d = new Date(Date.now() + n * day);
  d.setUTCHours(h, 0, 0, 0);
  return d.toISOString();
};
const range = () => `from=${encodeURIComponent(inDays(-2))}&to=${encodeURIComponent(inDays(60))}`;
const postEvent = (db, u, body) => call(calendar.onRequestPost, db, req("/api/calendar", { method: "POST", cookie: u.cookie, body }));
const listTitles = async (db, u) => (await call(calendar.onRequestGet, db, req(`/api/calendar?${range()}`, { cookie: u.cookie }))).body.events.map((e) => e.title).sort();
const team = (db, u, method, { query = "", body } = {}) => call(teams.onRequest, db, req(`/api/teams${query}`, { method, cookie: u.cookie, body }));
const cookieOf = (res) => res.headers.get("Set-Cookie").split(";")[0];

test("sign-up, sign-in on a second device, sign-out: only the signed-out session ends", async () => {
  const db = await newDb();
  const up = await call(signup.onRequestPost, db, req("/api/auth/signup", { method: "POST", body: { email: "Ann@Example.com", password: "correct horse 1", name: "Ann", invite_code: TEST_SIGNUP_INVITE } }), TEST_SIGNUP_ENV);
  assert.equal(up.status, 201);
  const flags = up.headers.get("Set-Cookie");
  for (const flag of ["HttpOnly", "SameSite=Lax", "Secure", "Path=/", "Max-Age=2592000"]) assert.ok(flags.includes(flag), `cookie has ${flag}`);
  const phone = cookieOf(up);
  const laptopLogin = await call(login.onRequestPost, db, req("/api/auth/login", { method: "POST", body: { email: "ann@example.com", password: "correct horse 1" } }));
  assert.equal(laptopLogin.status, 200);
  const laptop = cookieOf(laptopLogin);
  assert.notEqual(phone, laptop);
  assert.equal(JSON.stringify(up.body).includes("password"), false, "no hash or salt in the reply");
  assert.equal(db.rows("SELECT token_hash FROM sessions").some((s) => phone.includes(s.token_hash)), false, "only a hash of the session token is stored");

  const out = await call(logout.onRequestPost, db, req("/api/auth/logout", { method: "POST", cookie: phone }));
  assert.match(out.headers.get("Set-Cookie"), /^ac_session=; .*Max-Age=0/);
  assert.equal((await call(me.onRequestGet, db, req("/api/auth/me", { cookie: phone }))).status, 401);
  assert.equal((await call(calendar.onRequestGet, db, req("/api/calendar", { cookie: phone }))).status, 401);
  assert.equal((await call(me.onRequestGet, db, req("/api/auth/me", { cookie: laptop }))).status, 200, "the other device stays signed in");
});

test("a session ends 30 days after sign-in, on every endpoint", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-10T08:00:00Z") });
  const db = await newDb();
  const u = await addUser(db);
  t.mock.timers.setTime(Date.parse("2027-02-09T07:59:00Z"));
  assert.equal((await call(me.onRequestGet, db, req("/api/auth/me", { cookie: u.cookie }))).status, 200, "one minute before the 30 days are up");
  t.mock.timers.setTime(Date.parse("2027-02-09T08:00:01Z"));
  const every = [
    [me.onRequestGet, "/api/auth/me", "GET"],
    [calendar.onRequestGet, "/api/calendar", "GET"],
    [calendar.onRequestPost, "/api/calendar", "POST"],
    [calendar.onRequestPatch, "/api/calendar", "PATCH"],
    [calendar.onRequestDelete, "/api/calendar?id=x", "DELETE"],
    [reminders.onRequestGet, "/api/reminders", "GET"],
    [reminders.onRequestPost, "/api/reminders", "POST"],
    [reminders.onRequestPatch, "/api/reminders", "PATCH"],
    [reminders.onRequestDelete, "/api/reminders?id=x", "DELETE"],
    [notifications.onRequestGet, "/api/notifications", "GET"],
    [notifications.onRequestPost, "/api/notifications", "POST"],
    [teams.onRequest, "/api/teams", "GET"],
    [teams.onRequest, "/api/teams", "POST"],
    [teams.onRequest, "/api/teams", "PATCH"],
    [teams.onRequest, "/api/teams?id=x", "DELETE"],
    [services.onRequestGet, "/api/connected-services", "GET"],
    [services.onRequestPost, "/api/connected-services", "POST"],
    [services.onRequestDelete, "/api/connected-services?id=x", "DELETE"],
    [sync.onRequestPost, "/api/calendar-sync", "POST"],
    [talk.onRequestPost, "/api/talk", "POST"],
    [account.onRequestGet, "/api/account", "GET"],
    [account.onRequestPost, "/api/account", "POST"],
  ];
  for (const [handler, url, method] of every) {
    const withBody = method === "POST" || method === "PATCH";
    const expired = await call(handler, db, req(url, { method, cookie: u.cookie, ...(withBody ? { body: {} } : {}) }));
    assert.equal(expired.status, 401, `${method} ${url} with an expired session`);
    const none = await call(handler, db, req(url, { method, ...(withBody ? { body: {} } : {}) }));
    assert.equal(none.status, 401, `${method} ${url} with no session`);
  }
});

test("password reset: the mailed link works once, ends every session and replaces the password", async () => {
  const db = await newDb();
  const env = { ALLOW_RESET_URL_FALLBACK: "true" }; // no mail provider in the test: the link comes back in the reply instead
  const up = await call(signup.onRequestPost, db, req("/api/auth/signup", { method: "POST", body: { email: "ann@example.com", password: "old password 1", invite_code: TEST_SIGNUP_INVITE } }), TEST_SIGNUP_ENV);
  const phone = cookieOf(up);
  const laptop = cookieOf(await call(login.onRequestPost, db, req("/api/auth/login", { method: "POST", body: { email: "ann@example.com", password: "old password 1" } })));

  const unknown = await call(forgot.onRequestPost, db, req("/api/auth/forgot-password", { method: "POST", body: { email: "nobody@example.com" } }), env);
  assert.equal(unknown.status, 200);
  assert.equal(unknown.body.resetUrl, undefined, "an unknown address gets the same reply and no link");
  const asked = await call(forgot.onRequestPost, db, req("/api/auth/forgot-password", { method: "POST", body: { email: "ANN@example.com " } }), env);
  const token = new URL(asked.body.resetUrl).searchParams.get("token");
  assert.equal(db.rows("SELECT token_hash FROM password_resets").some((r) => r.token_hash === token), false, "only a hash of the reset token is stored");

  assert.equal((await call(reset.onRequestPost, db, req("/api/auth/reset-password", { method: "POST", body: { token, password: "short" } }))).status, 400);
  assert.equal((await call(reset.onRequestPost, db, req("/api/auth/reset-password", { method: "POST", body: { token: "f".repeat(64), password: "new password 2" } }))).status, 400);
  const done = await call(reset.onRequestPost, db, req("/api/auth/reset-password", { method: "POST", body: { token, password: "new password 2" } }));
  assert.equal(done.status, 200);
  assert.equal((await call(reset.onRequestPost, db, req("/api/auth/reset-password", { method: "POST", body: { token, password: "third password 3" } }))).status, 400, "the link is single-use");

  for (const cookie of [phone, laptop]) assert.equal((await call(me.onRequestGet, db, req("/api/auth/me", { cookie }))).status, 401, "every earlier session is ended");
  assert.equal((await call(login.onRequestPost, db, req("/api/auth/login", { method: "POST", body: { email: "ann@example.com", password: "old password 1" } }))).status, 401);
  assert.equal((await call(login.onRequestPost, db, req("/api/auth/login", { method: "POST", body: { email: "ann@example.com", password: "new password 2" } }))).status, 200);
});

test("a reset link expires after an hour", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-10T08:00:00Z") });
  const db = await newDb();
  const u = await addUser(db, { email: "ann@example.com" });
  const asked = await call(forgot.onRequestPost, db, req("/api/auth/forgot-password", { method: "POST", body: { email: u.email } }), { ALLOW_RESET_URL_FALLBACK: "true" });
  const token = new URL(asked.body.resetUrl).searchParams.get("token");
  t.mock.timers.setTime(Date.parse("2027-01-10T09:00:01Z"));
  const late = await call(reset.onRequestPost, db, req("/api/auth/reset-password", { method: "POST", body: { token, password: "new password 2" } }));
  assert.equal(late.status, 400);
  assert.match(late.body.error, /expired/i);
  assert.equal((await call(me.onRequestGet, db, req("/api/auth/me", { cookie: u.cookie }))).status, 200, "nothing changed");
});

/** Everything customer A owns, as the database holds it; compared before and after B's attempts. */
const snapshot = (db, userId) =>
  JSON.stringify({
    events: db.rows("SELECT * FROM calendar_events WHERE user_id = ? ORDER BY id", userId),
    reminders: db.rows("SELECT * FROM reminders WHERE user_id = ? ORDER BY id", userId),
    notifications: db.rows("SELECT * FROM notifications WHERE user_id = ? ORDER BY id", userId),
    teams: db.rows("SELECT * FROM teams WHERE owner_user_id = ? ORDER BY id", userId),
    members: db.rows("SELECT tm.* FROM team_members tm JOIN teams t ON t.id = tm.team_id WHERE t.owner_user_id = ? ORDER BY tm.id", userId),
    connections: db.rows("SELECT * FROM connected_accounts WHERE user_id = ? ORDER BY id", userId),
  });

test("one customer can never read or change another's events, reminders, notices, family or Google link", async () => {
  const db = await newDb();
  const a = await addUser(db, { email: "a@example.com" });
  const b = await addUser(db, { email: "b@example.com" });
  const c = await addUser(db, { email: "c@example.com" });
  const ts = new Date().toISOString();

  const teamId = makeTeam(db, a.id, [c.id]);
  const priv = (await postEvent(db, a, { title: "A private", starts_at: inDays(2), remind_minutes: 30 })).body.event;
  const shared = (await postEvent(db, a, { title: "A shared with family", starts_at: inDays(3), visibility: "shared" })).body.event;
  const rem = (await call(reminders.onRequestPost, db, req("/api/reminders", { method: "POST", cookie: a.cookie, body: { title: "A reminder", due_at: inDays(4) } }))).body.reminder;
  db.exec(`INSERT INTO notifications (id,user_id,kind,title,created_at) VALUES ('notif_a','${a.id}','info','A notice','${ts}')`);
  db.exec(`INSERT INTO connected_accounts (id,user_id,provider,toolkit,status,metadata_json,created_at,updated_at) VALUES ('conn_a','${a.id}','google','googlecalendar','ACTIVE','{}','${ts}','${ts}')`);
  db.exec(`INSERT INTO team_members (id,team_id,user_id,role,invited_email,status,created_at) VALUES ('tm_invite_d','${teamId}',NULL,'member','d@example.com','pending','${ts}')`);
  const memberRow = db.rows("SELECT id FROM team_members WHERE team_id = ? AND user_id = ?", teamId, c.id)[0].id;
  const before = snapshot(db, a.id);

  // reading
  assert.deepEqual(await listTitles(db, b), []);
  assert.deepEqual((await call(reminders.onRequestGet, db, req("/api/reminders", { cookie: b.cookie }))).body.reminders, []);
  assert.deepEqual((await call(notifications.onRequestGet, db, req("/api/notifications", { cookie: b.cookie }))).body.notifications, []);
  assert.deepEqual((await team(db, b, "GET")).body, []);
  assert.equal((await team(db, b, "GET", { query: `?action=members&team_id=${teamId}` })).status, 404);
  assert.deepEqual((await team(db, b, "GET", { query: "?action=invites" })).body.invites, [], "an invitation addressed to someone else is not listed");
  assert.deepEqual((await call(services.onRequestGet, db, req("/api/connected-services", { cookie: b.cookie }))).body.connections, []);
  const summary = (await call(account.onRequestGet, db, req("/api/account", { cookie: b.cookie }))).body;
  assert.deepEqual([summary.email, summary.counts.events, summary.counts.reminders, summary.counts.familiesOwned, summary.googleConnected], ["b@example.com", 0, 0, 0, false]);

  // changing, with A's real ids
  const tries = [
    [calendar.onRequestPatch, "/api/calendar", "PATCH", { id: priv.id, title: "taken" }, 404],
    [calendar.onRequestPatch, "/api/calendar", "PATCH", { id: shared.id, title: "taken" }, 404],
    [calendar.onRequestDelete, `/api/calendar?id=${priv.id}`, "DELETE", undefined, 404],
    [calendar.onRequestDelete, `/api/calendar?id=${shared.id}`, "DELETE", undefined, 404],
    [calendar.onRequestPost, "/api/calendar", "POST", { title: "into A's family", starts_at: inDays(5), visibility: "shared", team_id: teamId }, 403],
    [reminders.onRequestPatch, "/api/reminders", "PATCH", { id: rem.id, complete: true }, 404],
    [reminders.onRequestDelete, `/api/reminders?id=${rem.id}`, "DELETE", undefined, 404],
    [reminders.onRequestPost, "/api/reminders", "POST", { title: "peek", due_at: inDays(1), calendar_event_id: priv.id }, 404],
    [reminders.onRequestPost, "/api/reminders", "POST", { title: "peek", due_at: inDays(1), calendar_event_id: shared.id }, 404],
    [notifications.onRequestPost, "/api/notifications", "POST", { action: "read", id: "notif_a" }, 404],
    [teams.onRequest, "/api/teams", "PATCH", { action: "invite", team_id: teamId, email: "b@example.com" }, 404],
    [teams.onRequest, "/api/teams", "PATCH", { action: "remove", team_id: teamId, member_id: memberRow }, 404],
    [teams.onRequest, "/api/teams", "PATCH", { action: "accept", member_id: "tm_invite_d" }, 403],
    [teams.onRequest, "/api/teams", "PATCH", { action: "reject", member_id: "tm_invite_d" }, 403],
    [teams.onRequest, `/api/teams?id=${teamId}`, "DELETE", undefined, 404],
    [services.onRequestDelete, "/api/connected-services?id=conn_a", "DELETE", undefined, 404],
    [sync.onRequestPost, "/api/calendar-sync", "POST", {}, 400],
  ];
  for (const [handler, url, method, body, expected] of tries) {
    const r = await call(handler, db, req(url, { method, cookie: b.cookie, ...(body ? { body } : {}) }));
    assert.equal(r.status, expected, `${method} ${url} ${JSON.stringify(body || "")}`);
    assert.equal(JSON.stringify(r.body).includes("A private") || JSON.stringify(r.body).includes("A shared"), false, "no title leaks in an error");
  }
  // "mark all read" and the assistant's delete confirmation are scoped to the caller as well
  await call(notifications.onRequestPost, db, req("/api/notifications", { method: "POST", cookie: b.cookie, body: { action: "read_all" } }));
  db.exec(`INSERT INTO talk_delete_confirmations (id,user_id,event_id,title,expires_at,created_at) VALUES ('${uid("tdc")}','${a.id}','${priv.id}','A private','${inDays(1)}','${ts}')`);
  const confirmId = db.rows("SELECT id FROM talk_delete_confirmations")[0].id;
  const stolen = await call(talk.onRequestPost, db, req("/api/talk", { method: "POST", cookie: b.cookie, body: { confirm_delete_id: confirmId } }), { OPENAI_API_KEY: "test-key-not-real" });
  assert.notEqual(stolen.status, 200, "another customer's delete confirmation cannot be used");

  assert.equal(snapshot(db, a.id), before, "nothing of A's changed");
  assert.equal(db.rows("SELECT COUNT(*) AS n FROM calendar_events WHERE user_id = ?", b.id)[0].n, 0);
});

test("family membership decides what is seen: invited, joined, declined and removed", async () => {
  const db = await newDb();
  const owner = await addUser(db, { email: "owner@example.com" });
  const kid = await addUser(db, { email: "kid@example.com" });
  const teamId = (await team(db, owner, "POST", { body: { name: "Home" } })).body.id;
  await postEvent(db, owner, { title: "Family dinner", starts_at: inDays(2), visibility: "shared" });
  await postEvent(db, owner, { title: "Owner's own", starts_at: inDays(2) });

  const invited = await team(db, owner, "PATCH", { body: { action: "invite", team_id: teamId, email: "Kid@Example.com" } });
  assert.equal(invited.status, 200);
  assert.deepEqual(await listTitles(db, kid), [], "an invitation alone shows nothing");
  assert.equal((await team(db, kid, "GET", { query: `?action=members&team_id=${teamId}` })).status, 404);

  assert.equal((await team(db, kid, "PATCH", { body: { action: "reject", member_id: invited.body.id } })).status, 200);
  assert.deepEqual(await listTitles(db, kid), []);
  assert.equal((await team(db, kid, "PATCH", { body: { action: "accept", member_id: invited.body.id } })).status, 404, "a declined invitation cannot be accepted later");

  const again = await team(db, owner, "PATCH", { body: { action: "invite", team_id: teamId, email: "kid@example.com" } });
  assert.equal((await team(db, kid, "PATCH", { body: { action: "accept", member_id: again.body.id } })).status, 200);
  assert.deepEqual(await listTitles(db, kid), ["Family dinner"], "shared events only, never the owner's private ones");

  const kidShared = (await postEvent(db, kid, { title: "Kid's recital", starts_at: inDays(4), visibility: "shared" })).body.event;
  await postEvent(db, kid, { title: "Kid's diary", starts_at: inDays(4) });
  assert.deepEqual(await listTitles(db, owner), ["Family dinner", "Kid's recital", "Owner's own"]);
  // seeing is not editing: only the event's owner changes or deletes it
  assert.equal((await call(calendar.onRequestPatch, db, req("/api/calendar", { method: "PATCH", cookie: owner.cookie, body: { id: kidShared.id, title: "changed" } }))).status, 403);
  assert.equal((await call(calendar.onRequestDelete, db, req(`/api/calendar?id=${kidShared.id}`, { method: "DELETE", cookie: owner.cookie }))).status, 404);

  assert.equal((await team(db, owner, "PATCH", { body: { action: "remove", team_id: teamId, member_id: again.body.id } })).status, 200);
  assert.deepEqual(await listTitles(db, kid), ["Kid's diary", "Kid's recital"], "removed: the family's events are gone, their own stay");
  assert.deepEqual(await listTitles(db, owner), ["Family dinner", "Owner's own"], "and the event they had shared is private again");
});

test("deleting a family makes the events shared with it private to their owners, and they stay editable", async () => {
  const db = await newDb();
  const owner = await addUser(db);
  const member = await addUser(db);
  const outsider = await addUser(db);
  const teamId = makeTeam(db, owner.id, [member.id]);
  const otherTeam = makeTeam(db, outsider.id);
  const ownersEvent = (await postEvent(db, owner, { title: "Picnic", starts_at: inDays(3), visibility: "shared", remind_minutes: 30 })).body.event;
  const membersEvent = (await postEvent(db, member, { title: "Recital", starts_at: inDays(4), visibility: "shared" })).body.event;
  const untouched = (await postEvent(db, outsider, { title: "Other family", starts_at: inDays(4), visibility: "shared" })).body.event;

  assert.equal((await team(db, member, "DELETE", { query: `?id=${teamId}` })).status, 404, "only the owner deletes a family");
  assert.equal(db.rows("SELECT visibility FROM calendar_events WHERE id = ?", membersEvent.id)[0].visibility, "shared");

  assert.equal((await team(db, owner, "DELETE", { query: `?id=${teamId}` })).status, 200);
  assert.deepEqual(
    db.rows("SELECT title, visibility, team_id FROM calendar_events ORDER BY title").map((e) => [e.title, e.visibility, e.team_id]),
    [["Other family", "shared", otherTeam], ["Picnic", "private", null], ["Recital", "private", null]],
  );
  assert.equal(db.rows("SELECT COUNT(*) AS n FROM team_members WHERE team_id = ?", teamId)[0].n, 0);
  assert.equal(db.rows("SELECT COUNT(*) AS n FROM reminders WHERE calendar_event_id = ? AND status = 'pending'", ownersEvent.id)[0].n, 1, "the event and its reminder are kept");

  // each person still sees and can change their own event; nobody sees the other's any more
  assert.deepEqual(await listTitles(db, owner), ["Picnic"]);
  assert.deepEqual(await listTitles(db, member), ["Recital"]);
  const rename = await call(calendar.onRequestPatch, db, req("/api/calendar", { method: "PATCH", cookie: owner.cookie, body: { id: ownersEvent.id, title: "Picnic by the lake" } }));
  assert.equal(rename.status, 200, "used to be refused with 'Not a member of that team'");
  const form = await call(calendar.onRequestPatch, db, req("/api/calendar", { method: "PATCH", cookie: member.cookie, body: { id: membersEvent.id, title: "Recital (moved)", starts_at: inDays(5), visibility: "private" } }));
  assert.equal(form.status, 200);
  assert.equal(db.rows("SELECT id FROM calendar_events WHERE id = ?", untouched.id).length, 1);
});

test("/api/teams treats a null or non-object JSON body as an empty request, not a crash", async () => {
  const db = await newDb();
  const u = await addUser(db);
  const raw = (method, body) => teams.onRequest({ env: { DB: db }, request: new Request("https://cal.test/api/teams", { method, headers: { Cookie: u.cookie, "Content-Type": "application/json" }, body }) });
  for (const body of ["null", "[]", "7", '"text"', "{not json"]) {
    const r = await raw("PATCH", body);
    assert.equal(r.status, 400, `PATCH ${body}`);
    assert.equal((await r.json()).error, "Unknown action");
  }
  assert.equal((await raw("POST", "null")).status, 201, "like an empty object: a family with the default name");
  assert.equal(db.rows("SELECT name FROM teams")[0].name, "My Team");
});
