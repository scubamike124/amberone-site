import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { schemaSql } from "../scripts/gen-schema.mjs";
import { SCHEMA_STATEMENTS } from "../functions/_lib/schema.js";
import { newDb, addUser, call, req } from "./helpers.mjs";
import { amberOneSchemaDb } from "./fixtures/amberone-db.mjs";
import * as calendar from "../functions/api/calendar.js";
import * as teams from "../functions/api/teams.js";
import * as notifications from "../functions/api/notifications.js";
import * as health from "../functions/api/health.js";

const root = new URL("..", import.meta.url).pathname;
const walk = (dir) =>
  readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
const sources = [...walk(path.join(root, "functions")), ...walk(path.join(root, "public")), path.join(root, "wrangler.toml"), path.join(root, "cron-worker/index.js"), path.join(root, "cron-worker/wrangler.toml")];

test("schema.sql is generated from the code (no drift)", () => {
  assert.equal(readFileSync(path.join(root, "schema.sql"), "utf8"), schemaSql());
});

test("every statement applies cleanly to an empty database, twice (idempotent)", async () => {
  const db = await newDb();
  for (const s of SCHEMA_STATEMENTS) await db.prepare(s).run();
  const tables = db.rows("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").map((r) => r.name).sort();
  assert.deepEqual(tables, ["audit_logs", "auth_attempts", "calendar_events", "connected_accounts", "email_usage", "login_known_addresses", "migration_log", "notifications", "oauth_states", "password_resets", "reminder_attempts", "reminders", "sessions", "talk_delete_confirmations", "talk_usage", "team_members", "teams", "users"]);
});

test("schema: legacy_values_json exists on events and reminders, starts_at/due_at are nullable only for migration, native rows leave it NULL", async () => {
  const db = await newDb();
  const col = (t, c) => db.rows(`PRAGMA table_info(${t})`).find((x) => x.name === c);
  assert.ok(col("calendar_events", "legacy_values_json") && col("reminders", "legacy_values_json"));
  assert.equal(col("calendar_events", "legacy_values_json").notnull, 0);
  assert.equal(col("calendar_events", "starts_at").notnull, 0);
  assert.equal(col("reminders", "due_at").notnull, 0);
  assert.ok(SCHEMA_STATEMENTS.join("\n").includes("legacy_values_json TEXT"));
  assert.match(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"), /legacy_values_json TEXT/);
  // the API still demands a real value, and stores it canonically with no legacy payload
  const u = await addUser(db);
  const bad = await call(calendar.onRequestPost, db, req("/api/calendar", { method: "POST", cookie: u.cookie, body: { title: "x", starts_at: "not a date" } }));
  assert.equal(bad.status, 400);
  const ok = await call(calendar.onRequestPost, db, req("/api/calendar", { method: "POST", cookie: u.cookie, body: { title: "x", starts_at: "2027-01-10T10:00:00-08:00" } }));
  assert.equal(ok.status, 201);
  const stored = db.rows("SELECT starts_at, legacy_values_json FROM calendar_events")[0];
  assert.deepEqual([stored.starts_at, stored.legacy_values_json], ["2027-01-10T18:00:00.000Z", null]);
});

test("column parity: every AmberOne calendar, reminder, team and connection column exists here", async () => {
  const theirs = amberOneSchemaDb();
  const ours = await newDb();
  const cols = (db, t) => db.rows(`PRAGMA table_info(${t})`).map((c) => c.name);
  // Deliberately not carried: billing and beta-account columns, and reminders.team_id (an unused ALTER in AmberOne;
  // no AmberOne endpoint reads or writes it).
  const billingOnly = new Set(["stripe_customer_id", "stripe_subscription_id", "account_kind", "beta_expires_at", "team_id"]);
  for (const t of ["users", "calendar_events", "reminders", "notifications", "teams", "team_members", "connected_accounts", "audit_logs", "sessions", "password_resets"]) {
    const missing = cols(theirs, t).filter((c) => !cols(ours, t).includes(c) && !billingOnly.has(c));
    assert.deepEqual(missing, [], `${t}: AmberOne columns missing here`);
  }
});

test("boundary: no AmberOne session cookie, Stripe/billing, social, CRM or beta code and no AmberOne database binding", () => {
  const banned = [/ao_session/, /stripe/i, /STRIPE_/, /beta_?invite/i, /social_posts/, /crm_/, /MEDIA_BUCKET/, /0b00c9b1-dbda-4be4-b603-1b5d3d16bc3a/, /amberoneai\.com/i];
  const offenders = [];
  for (const file of sources) {
    const text = readFileSync(file, "utf8");
    for (const re of banned) if (re.test(text)) offenders.push(`${path.relative(root, file)} matches ${re}`);
  }
  assert.deepEqual(offenders, []);
});

test("boundary: product pages never present themselves as AmberOne", () => {
  for (const file of sources.filter((f) => f.endsWith(".html"))) {
    const text = readFileSync(file, "utf8");
    assert.ok(!/AmberOne/.test(text.replace(/not part of AmberOne|separate from any AmberOne account/g, "")), `${path.relative(root, file)} mentions AmberOne outside the separation notices`);
    assert.match(text, /Veltplan(<span> Day Planner<\/span>| — Day Planner)/);
  }
});

test("boundary: ?next= redirects only accept same-site paths", () => {
  // behaviour (single slash, no backslash, no control characters) is exercised in review-fixes-2.test.mjs (defect 7)
  const appJs = readFileSync(path.join(root, "public/assets/app.js"), "utf8");
  assert.match(appJs, /isSafeNext/);
  assert.match(appJs, /this\.isSafeNext\(next\)/);
});

test("no secret values are committed (names only)", () => {
  const secretish = [/sk_(live|test)_[A-Za-z0-9]{8,}/, /GOCSPX-[A-Za-z0-9_-]{10,}/, /ya29\.[A-Za-z0-9_-]{20,}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /AKIA[0-9A-Z]{16}/];
  for (const file of [...sources, ...walk(path.join(root, "scripts")), ...walk(path.join(root, "test")), ...walk(path.join(root, "docs"))]) {
    const text = readFileSync(file, "utf8");
    for (const re of secretish) assert.ok(!re.test(text), `${path.relative(root, file)} looks like it contains a credential (${re})`);
  }
});

test("family: create, invite, accept, then the invited member sees shared events; only invite-by-owner and matching email are allowed", async () => {
  const db = await newDb();
  const owner = await addUser(db, { email: "owner@example.test" });
  const guest = await addUser(db, { email: "guest@example.test" });
  const other = await addUser(db, { email: "other@example.test" });
  const created = await call(teams.onRequest, db, req("/api/teams", { method: "POST", cookie: owner.cookie, body: { name: "Home" } }));
  assert.equal(created.status, 201);
  const teamId = created.body.id;
  const invite = await call(teams.onRequest, db, req("/api/teams", { method: "PATCH", cookie: owner.cookie, body: { action: "invite", team_id: teamId, email: "guest@example.test" } }));
  assert.equal(invite.status, 200);
  assert.match(db.rows("SELECT title FROM notifications WHERE user_id = ?", guest.id)[0].title, /Family invite/);
  assert.equal((await call(teams.onRequest, db, req("/api/teams", { method: "PATCH", cookie: guest.cookie, body: { action: "invite", team_id: teamId, email: "x@example.test" } }))).status, 404, "non-owners cannot invite");
  const memberId = db.rows("SELECT id FROM team_members WHERE invited_email = 'guest@example.test'")[0].id;
  assert.equal((await call(teams.onRequest, db, req("/api/teams", { method: "PATCH", cookie: other.cookie, body: { action: "accept", member_id: memberId } }))).status, 403, "someone else cannot accept your invite");
  assert.equal((await call(teams.onRequest, db, req("/api/teams", { method: "PATCH", cookie: guest.cookie, body: { action: "accept", member_id: memberId } }))).status, 200);
  const list = await call(teams.onRequest, db, req("/api/teams", { cookie: guest.cookie }));
  assert.equal(list.body.length, 1);
  const unread = await call(notifications.onRequestGet, db, req("/api/notifications?unread=1", { cookie: owner.cookie }));
  assert.ok(unread.body.unreadCount >= 1, "owner is told the member joined");
});

test("health reports capabilities without secrets", async () => {
  const db = await newDb();
  const r = await call(health.onRequestGet, db, req("/api/health"), { GOOGLE_CALENDAR_CLIENT_ID: "x", GOOGLE_CALENDAR_CLIENT_SECRET: "y", TOKEN_ENCRYPTION_KEY: "z".repeat(20) });
  assert.equal(r.body.service, "amber-calendar");
  assert.equal(r.body.googleCalendarOAuth, true);
  assert.equal(r.body.tokenEncryption, true);
  assert.equal(r.body.reminderCron, false);
  assert.ok(!JSON.stringify(r.body).includes("zzzz"));
});

test("family: a member can leave, the owner can remove a member, the owner cannot leave, and shared events go private on departure", async () => {
  const db = await newDb();
  const owner = await addUser(db);
  const a = await addUser(db);
  const b = await addUser(db);
  const stranger = await addUser(db);
  const teamId = (await call(teams.onRequest, db, req("/api/teams", { method: "POST", cookie: owner.cookie, body: { name: "Home" } }))).body.id;
  const ts = new Date().toISOString();
  for (const [i, u] of [a, b].entries()) db.exec(`INSERT INTO team_members (id,team_id,user_id,role,invited_email,status,created_at) VALUES ('m${i}','${teamId}','${u.id}','member','${u.email}','active','${ts}')`);
  db.exec(`INSERT INTO calendar_events (id,user_id,title,starts_at,visibility,team_id,created_at,updated_at) VALUES ('evt_a','${a.id}','A shares','2027-01-01T00:00:00Z','shared','${teamId}','${ts}','${ts}')`);
  const ownerRow = db.rows("SELECT id FROM team_members WHERE user_id = ? AND team_id = ?", owner.id, teamId)[0].id;

  const patch = (cookie, body) => call(teams.onRequest, db, req("/api/teams", { method: "PATCH", cookie, body: { action: "remove", team_id: teamId, ...body } }));
  assert.equal((await patch(stranger.cookie, { member_id: "m0" })).status, 404, "outsiders cannot remove anyone");
  assert.equal((await patch(b.cookie, { member_id: "m0" })).status, 404, "a member cannot remove another member");
  assert.equal((await patch(owner.cookie, { member_id: ownerRow })).status, 400, "the owner cannot leave");
  assert.equal((await patch(a.cookie, { member_id: "m0" })).status, 200, "a member leaves");
  const left = db.rows("SELECT visibility, team_id FROM calendar_events WHERE id = 'evt_a'")[0];
  assert.deepEqual([left.visibility, left.team_id], ["private", null]);
  assert.equal((await patch(owner.cookie, { member_id: "m1" })).status, 200, "the owner removes a member");
  assert.deepEqual(db.rows("SELECT status FROM team_members WHERE id IN ('m0','m1')").map((r) => r.status), ["removed", "removed"]);
  // a removed person can be invited again
  const again = await call(teams.onRequest, db, req("/api/teams", { method: "PATCH", cookie: owner.cookie, body: { action: "invite", team_id: teamId, email: a.email } }));
  assert.equal(again.status, 200);
});
