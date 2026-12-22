import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createSession, sessionCookie } from "../functions/_lib/core.js";
import { buildMigration, checksumRows, rowsFromExport, sqlLiteral, verifyAgainstTarget } from "../scripts/lib/migrate.mjs";
import * as calendar from "../functions/api/calendar.js";
import * as forgot from "../functions/api/auth/forgot-password.js";
import { call, newDb, req, TestD1 } from "./helpers.mjs";

const HAVE_AMBERONE = existsSync(new URL("../../functions/_lib/core.js", import.meta.url));
const TABLES = ["users", "calendar_events", "reminders", "teams", "team_members", "connected_accounts"];
const dump = (db, t) => db.rows(`SELECT * FROM ${t}`);
const exportAll = (db) => Object.fromEntries(TABLES.map((t) => [t, dump(db, t)]));

/** A source DB with AmberOne's real schema (its own ensureSchema, from the repo this product was extracted from). */
async function amberOneDb() {
  const core = await import("../../functions/_lib/core.js");
  const db = new TestD1();
  core.ensureSchema._done = false;
  await core.ensureSchema(db);
  const ts = "2026-11-01T00:00:00.000Z";
  const user = (id, email, name) => db.exec(`INSERT INTO users (id,email,name,password_hash,password_salt,plan_slug,subscription_status,created_at,updated_at) VALUES ('${id}','${email}','${name.replace(/'/g, "''")}','HASH-${id}','SALT','family_5','active','${ts}','${ts}')`);
  user("u_ann", "ann@example.test", "Ann O'Neil");
  user("u_bob", "bob@example.test", "Bob");
  user("u_cat", "cat@example.test", "Cat (not migrating)");
  user("u_biz", "biz@example.test", "Biz (business only)");
  db.exec(`INSERT INTO teams (id,owner_user_id,name,plan_slug,created_at,updated_at) VALUES ('t_home','u_ann','The O''Neils','family_5','${ts}','${ts}'),('t_cat','u_cat','Cat''s crew',NULL,'${ts}','${ts}')`);
  db.exec(`INSERT INTO team_members (id,team_id,user_id,role,invited_email,status,created_at) VALUES
    ('tm1','t_home','u_ann','owner','ann@example.test','active','${ts}'),
    ('tm2','t_home','u_bob','member','bob@example.test','active','${ts}'),
    ('tm3','t_home','u_cat','member','cat@example.test','active','${ts}'),
    ('tm4','t_home',NULL,'member','kid@example.test','pending','${ts}'),
    ('tm5','t_cat','u_bob','member','bob@example.test','active','${ts}')`);
  const ev = (id, user_id, title, extra = {}) => {
    const row = { description: null, location: null, ends_at: null, all_day: 0, recurrence: null, attendees: null, visibility: "private", team_id: null, external_id: null, external_source: null, ...extra };
    db.prepare("INSERT INTO calendar_events (id,user_id,title,description,location,starts_at,ends_at,all_day,recurrence,attendees,visibility,team_id,external_id,external_source,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .bind(id, user_id, title, row.description, row.location, row.starts_at || "2027-01-10T18:00:00.000Z", row.ends_at, row.all_day, row.recurrence, row.attendees, row.visibility, row.team_id, row.external_id, row.external_source, ts, ts).run();
  };
  ev("e1", "u_ann", "Soccer – “Under 8s”", { recurrence: "weekly", attendees: JSON.stringify([{ name: "Sam", email: null }]), location: "Field's edge" });
  ev("e2", "u_ann", "Family dinner", { visibility: "shared", team_id: "t_home" });
  ev("e3", "u_bob", "Bob's gym", {});
  ev("e4", "u_ann", "From Google", { external_id: "g1", external_source: "googlecalendar" });
  ev("e5", "u_bob", "Shared with Cat's crew", { visibility: "shared", team_id: "t_cat" });
  ev("e6", "u_cat", "Cat only", {});
  ev("e7", "u_biz", "Invoice review", {});
  db.exec(`INSERT INTO reminders (id,user_id,title,body,due_at,status,channel,notify_email,calendar_event_id,created_at,updated_at) VALUES
    ('r1','u_ann','Upcoming: Soccer',NULL,'2027-01-10T17:00:00.000Z','pending','app',NULL,'e1','${ts}','${ts}'),
    ('r2','u_ann','Renew passport','bring photos','2027-02-01T09:00:00.000Z','pending','email','ann@example.test',NULL,'${ts}','${ts}'),
    ('r3','u_bob','Bob reminder to Cat event','', '2027-02-01T09:00:00.000Z','pending','app',NULL,NULL,'${ts}','${ts}')`);
  db.exec(`INSERT INTO connected_accounts (id,user_id,provider,toolkit,status,composio_connected_account_id,auth_config_id,metadata_json,created_at,updated_at) VALUES
    ('c1','u_ann','google','googlecalendar','ACTIVE','ca_secret',NULL,'{"access_token":"ya29.SECRET","refresh_token":"1//SECRET","google_email":"ann@gmail.test"}','${ts}','${ts}'),
    ('c2','u_ann','google','gmail','ACTIVE','ca_gmail',NULL,NULL,'${ts}','${ts}')`);
  return db;
}

test("sqlLiteral escapes quotes and handles null/number/boolean", () => {
  assert.equal(sqlLiteral("O'Neil"), "'O''Neil'");
  assert.equal(sqlLiteral(null), "NULL");
  assert.equal(sqlLiteral(3), "3");
  assert.equal(sqlLiteral(true), "1");
  assert.equal(sqlLiteral("'); DROP TABLE users;--"), "'''); DROP TABLE users;--'");
});

test("checksum is order-independent and detects any change", () => {
  const a = [{ id: "1", x: "a" }, { id: "2", x: "b" }];
  assert.equal(checksumRows(a), checksumRows([...a].reverse()));
  assert.notEqual(checksumRows(a), checksumRows([{ id: "1", x: "a" }, { id: "2", x: "B" }]));
  assert.deepEqual(rowsFromExport([{ results: [{ id: 1 }] }, { results: [{ id: 2 }] }]), [{ id: 1 }, { id: 2 }]);
});

test("end to end: AmberOne data for opted-in customers is moved intact and verified; nothing else is", { skip: !HAVE_AMBERONE }, async () => {
  const src = await amberOneDb();
  const before = JSON.stringify(exportAll(src));
  const { sql, report } = buildMigration(exportAll(src), ["u_ann", "u_bob"], { now: "2026-12-22T00:00:00.000Z" });
  assert.equal(JSON.stringify(exportAll(src)), before, "the migration is read-only against AmberOne");

  const target = await newDb();
  target.exec(sql); // applies as one script with foreign keys ON, as `wrangler d1 execute --file` would
  const t = exportAll(target);

  assert.deepEqual(t.users.map((u) => u.id).sort(), ["u_ann", "u_bob"], "only opted-in customers; Cat and the business-only user stay behind");
  assert.deepEqual(t.calendar_events.map((e) => e.id).sort(), ["e1", "e2", "e3", "e4", "e5"]);
  const e1 = t.calendar_events.find((e) => e.id === "e1");
  assert.equal(e1.title, "Soccer – “Under 8s”");
  assert.equal(e1.location, "Field's edge");
  assert.equal(e1.recurrence, "weekly");
  assert.equal(e1.attendees, JSON.stringify([{ name: "Sam", email: null }]));
  assert.equal(t.calendar_events.find((e) => e.id === "e4").external_source, "googlecalendar");

  // Cat did not opt in and owns "Cat's crew": that family is not created, and Bob's event shared with it becomes private
  assert.deepEqual(t.teams.map((x) => x.id), ["t_home"]);
  const e5 = t.calendar_events.find((e) => e.id === "e5");
  assert.deepEqual([e5.visibility, e5.team_id], ["private", null]);
  assert.deepEqual(report.notes.downgraded_to_private, ["e5"]);
  assert.deepEqual(report.notes.families_not_migrated_owner_did_not_opt_in, ["t_cat"]);
  // Cat's membership becomes a pending invitation by email; the pre-existing pending invite is kept
  const members = Object.fromEntries(t.team_members.map((m) => [m.id, m]));
  assert.deepEqual([members.tm3.user_id, members.tm3.status, members.tm3.invited_email], [null, "pending", "cat@example.test"]);
  assert.equal(members.tm4.invited_email, "kid@example.test");
  assert.equal(members.tm2.status, "active");
  assert.equal(members.tm5, undefined);

  // reminders move; a link to a non-migrated event would be dropped, valid links kept
  assert.equal(t.reminders.find((r) => r.id === "r1").calendar_event_id, "e1");
  assert.equal(t.reminders.length, 3);

  // verification passes on the real result and fails on any tampering
  const verified = verifyAgainstTarget(report, t);
  assert.deepEqual([verified.ok, verified.problems, verified.time.counts.unparseable, verified.time.counts.naive_assumed_utc], [true, [], 0, 0]);
  target.exec("UPDATE calendar_events SET title = 'edited' WHERE id = 'e3'");
  assert.match(verifyAgainstTarget(report, exportAll(target)).problems[0], /calendar_events: row count matches but checksum differs/);
  target.exec("DELETE FROM reminders WHERE id = 'r2'");
  assert.ok(verifyAgainstTarget(report, exportAll(target)).problems.some((p) => /reminders: expected 3 rows, found 2/.test(p)));

  // every table that was copied is recorded for audit
  assert.equal(target.rows("SELECT table_name FROM migration_log").length, 6);
});

test("no credential or consent is transferred: unusable passwords, Google tokens and Composio links stripped", { skip: !HAVE_AMBERONE }, async () => {
  const src = await amberOneDb();
  const { sql } = buildMigration(exportAll(src), ["u_ann"]);
  assert.ok(!sql.includes("HASH-u_ann"), "AmberOne password hash is not copied");
  assert.ok(!sql.includes("SECRET") && !sql.includes("ca_secret") && !sql.includes("ca_gmail"), "no Google/Composio token material or ids");
  const target = await newDb();
  target.exec(sql);
  const conn = target.rows("SELECT * FROM connected_accounts");
  assert.equal(conn.length, 1, "only the Google Calendar link is carried, as a reconnect prompt (Gmail is not part of this product)");
  assert.deepEqual([conn[0].status, conn[0].composio_connected_account_id], ["needs_reconnect", null]);
  assert.equal(JSON.parse(conn[0].metadata_json).google_email, "ann@gmail.test");
  const u = target.rows("SELECT * FROM users")[0];
  assert.equal(u.plan_slug, null);
  assert.equal(u.subscription_status, "none");
  assert.match(u.password_hash, /^[0-9a-f]{64}$/);
  assert.notEqual(u.password_hash, "HASH-u_ann");
});

test("a migrated customer can see their events and shared family events, and cannot sign in with any old password", { skip: !HAVE_AMBERONE }, async () => {
  const src = await amberOneDb();
  const { sql } = buildMigration(exportAll(src), ["u_ann", "u_bob"]);
  const target = await newDb();
  target.exec(sql);
  const session = async (userId) => sessionCookie((await createSession(target, userId)).token).split(";")[0];
  const bob = await session("u_bob");
  const r = await call(calendar.onRequestGet, target, req("/api/calendar?from=2027-01-01T00:00:00Z&to=2027-02-15T00:00:00Z", { cookie: bob }));
  const titles = r.body.events.map((e) => e.title);
  assert.ok(titles.includes("Family dinner"), "Bob (active member of t_home) sees Ann's shared event");
  assert.ok(titles.includes("Bob's gym"));
  assert.ok(!titles.includes("Soccer – “Under 8s”"), "Ann's private event is not Bob's");
  // the weekly series expands in the new product (AmberOne showed it once)
  const ann = await session("u_ann");
  const soccer = (await call(calendar.onRequestGet, target, req("/api/calendar?from=2027-01-01T00:00:00Z&to=2027-02-15T00:00:00Z", { cookie: ann }))).body.events.filter((e) => e.title.startsWith("Soccer"));
  assert.equal(soccer.length, 6);
  // claiming the account goes through password reset (an unusable hash cannot be logged into)
  const login = await import("../functions/api/auth/login.js");
  assert.equal((await call(login.onRequestPost, target, req("/api/auth/login", { method: "POST", body: { email: "ann@example.test", password: "anything-at-all" } }))).status, 401);
  const f = await call(forgot.onRequestPost, target, req("/api/auth/forgot-password", { method: "POST", body: { email: "ann@example.test" } }));
  assert.equal(f.status, 200);
  assert.equal(target.rows("SELECT * FROM password_resets WHERE user_id = 'u_ann'").length, 1);
});

test("unknown user ids are reported, not silently skipped", { skip: !HAVE_AMBERONE }, async () => {
  const src = await amberOneDb();
  const { report } = buildMigration(exportAll(src), ["u_ann", "u_ghost"]);
  assert.deepEqual(report.missing_users, ["u_ghost"]);
  assert.equal(report.tables.users.rows, 1);
});
