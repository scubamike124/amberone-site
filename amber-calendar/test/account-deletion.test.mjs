// Account deletion (App Store guideline 5.1.1(v)): everything a customer created is deleted, the Google connection is
// revoked through the existing integration code paths, other people's data is untouched, and nothing leaves the process
// (fetch is mocked; any host the test did not expect fails the test).
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { addUser, call, makeTeam, newDb, req } from "./helpers.mjs";
import { TEST_SIGNUP_INVITE, TEST_SIGNUP_ENV } from "./helpers.mjs";
import { sealToken } from "../functions/_lib/secretbox.js";
import { sha256Hex, uid } from "../functions/_lib/core.js";
import * as account from "../functions/api/account.js";
import * as me from "../functions/api/auth/me.js";
import * as login from "../functions/api/auth/login.js";
import * as signup from "../functions/api/auth/signup.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});
const ENV = { GOOGLE_CALENDAR_CLIENT_ID: "cid", GOOGLE_CALENDAR_CLIENT_SECRET: "cs", TOKEN_ENCRYPTION_KEY: "0123456789abcdef-test-key" };
const COMPOSIO_ENV = { ...ENV, COMPOSIO_API_KEY: "composio-test" };
const ts = () => new Date().toISOString();
const later = (ms) => new Date(Date.now() + ms).toISOString();
const n = (db, sql, ...a) => Number(db.rows(sql, ...a)[0].n);

/** Mocks the only outbound hosts account deletion may touch; records every call and rejects anything else. */
function mockNetwork({ googleStatus = 200, composioItems = [], composioFail = false } = {}) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    calls.push({ host: u.host, path: u.pathname, method: init.method || "GET", body: init.body ? String(init.body) : null, search: u.search });
    if (u.host === "oauth2.googleapis.com" && u.pathname === "/revoke") return new Response("{}", { status: googleStatus });
    if (u.host === "backend.composio.dev") {
      if (composioFail) return Response.json({ message: "down" }, { status: 502 });
      if ((init.method || "GET") === "GET") return Response.json({ items: composioItems });
      if (init.method === "DELETE") return Response.json({ success: true });
    }
    throw new Error(`unexpected outbound request: ${u.href}`);
  };
  return calls;
}

async function seedAccount(db) {
  const a = await addUser(db, { email: "ann@example.test", name: "Ann" });
  const b = await addUser(db, { email: "bob@example.test", name: "Bob" });
  const c = await addUser(db, { email: "cat@example.test", name: "Cat" });
  const t = ts();
  // Ann's own data
  const ev = (id, user, extra = "") =>
    db.exec(`INSERT INTO calendar_events (id,user_id,title,starts_at,visibility,team_id,created_at,updated_at,legacy_values_json) VALUES ('${id}','${user}','T ${id}','${later(86400000)}','${extra ? "shared" : "private"}',${extra ? `'${extra}'` : "NULL"},'${t}','${t}',NULL)`);
  ev("ev_ann1", a.id);
  // A family Ann owns, with Bob in it and an event Bob shared into it
  const annTeam = makeTeam(db, a.id, [b.id]);
  ev("ev_ann_shared", a.id, annTeam);
  ev("ev_bob_shared", b.id, annTeam);
  // A family Cat owns, which Ann belongs to, plus a pending invite to Ann's address in another Cat team
  const catTeam = makeTeam(db, c.id, [a.id]);
  ev("ev_cat_shared", c.id, catTeam);
  const catTeam2 = makeTeam(db, c.id);
  db.exec(`INSERT INTO team_members (id,team_id,user_id,role,invited_email,status,created_at) VALUES ('tm_inv','${catTeam2}',NULL,'member','ANN@example.test','pending','${t}')`);
  db.exec(`INSERT INTO reminders (id,user_id,title,due_at,status,channel,notify_email,calendar_event_id,created_at,updated_at) VALUES ('rem_ann','${a.id}','Call','${later(3600000)}','pending','email','ann@example.test','ev_ann1','${t}','${t}')`);
  db.exec(`INSERT INTO reminder_attempts (reminder_id,attempts,notification_id,updated_at) VALUES ('rem_ann',1,'n1','${t}')`);
  db.exec(`INSERT INTO reminders (id,user_id,title,due_at,status,channel,created_at,updated_at) VALUES ('rem_bob','${b.id}','Bob thing','${later(7200000)}','pending','app','${t}','${t}')`);
  db.exec(`INSERT INTO notifications (id,user_id,kind,title,created_at) VALUES ('n_ann','${a.id}','reminder','x','${t}'),('n_bob','${b.id}','reminder','y','${t}')`);
  db.exec(`INSERT INTO talk_usage (user_id,day,requests) VALUES ('${a.id}','2026-12-20',3),('${b.id}','2026-12-20',1)`);
  db.exec(`INSERT INTO email_usage (user_id,day,sent) VALUES ('${a.id}','2026-12-20',2)`);
  db.exec(`INSERT INTO talk_delete_confirmations (id,user_id,event_id,title,expires_at,created_at) VALUES ('tc1','${a.id}','ev_ann1','x','${later(60000)}','${t}')`);
  db.exec(`INSERT INTO oauth_states (state,user_id,toolkit,expires_at,created_at) VALUES ('st1','${a.id}','googlecalendar','${later(60000)}','${t}')`);
  db.exec(`INSERT INTO password_resets (id,user_id,token_hash,expires_at,created_at) VALUES ('pr1','${a.id}','h1','${later(60000)}','${t}')`);
  db.exec(`INSERT INTO login_known_addresses (user_id,addr_hash,last_at) VALUES ('${a.id}','ah','${t}'),('${b.id}','bh','${t}')`);
  // audit: Ann's own rows, an invite row naming Ann's address (written by Cat), and an unrelated row
  db.exec(`INSERT INTO audit_logs (id,user_id,action,resource_type,resource_id,meta_json,created_at) VALUES
    ('au1','${a.id}','team.invite','team','${annTeam}','{"role":"member"}','${t}'),
    ('au3','${b.id}','reminder.create','reminder','rem_bob',NULL,'${t}')`);
  // Google (native OAuth, sealed tokens) and a Composio-linked row
  const meta = JSON.stringify({ access_token: await sealToken(ENV, "ya29.ann-access"), refresh_token: await sealToken(ENV, "1//ann-refresh"), native: true, google_email: "ann@gmail.test" });
  db.exec(`INSERT INTO connected_accounts (id,user_id,provider,toolkit,status,composio_connected_account_id,metadata_json,created_at,updated_at) VALUES ('ca_native','${a.id}','google','googlecalendar','ACTIVE',NULL,'${meta.replace(/'/g, "''")}','${t}','${t}')`);
  db.exec(`INSERT INTO connected_accounts (id,user_id,provider,toolkit,status,composio_connected_account_id,metadata_json,created_at,updated_at) VALUES ('ca_bob','${b.id}','google','googlecalendar','ACTIVE','ca_composio_bob',NULL,'${t}','${t}')`);
  return { a, b, c, annTeam, catTeam, catTeam2 };
}

const del = (db, user, body, env = ENV, extra = {}) => call(account.onRequestPost, db, req("/api/account", { method: "POST", cookie: user.cookie, body, ...extra }), env);

test("account: a session is required and a wrong password deletes nothing", async () => {
  const db = await newDb();
  const a = await addUser(db, { email: "ann@example.test" });
  mockNetwork();
  assert.equal((await call(account.onRequestPost, db, req("/api/account", { method: "POST", body: { password: "password-123", confirm: "DELETE" } }))).status, 401);
  assert.equal((await call(account.onRequestGet, db, req("/api/account"))).status, 401);
  const wrong = await del(db, a, { password: "not-the-password", confirm: "DELETE" });
  assert.equal(wrong.status, 401);
  const noConfirm = await del(db, a, { password: "password-123" });
  assert.equal(noConfirm.status, 400, "the typed confirmation is required by the API, not only the page");
  const noPassword = await del(db, a, { confirm: "DELETE" });
  assert.equal(noPassword.status, 400);
  assert.equal(n(db, "SELECT COUNT(*) n FROM users WHERE id = ?", a.id), 1);
  assert.equal((await call(me.onRequestGet, db, req("/api/auth/me", { cookie: a.cookie }))).status, 200);
});

test("account: wrong-password attempts are rate limited per account, so deletion cannot be used to guess a password", async () => {
  const db = await newDb();
  const a = await addUser(db, { email: "ann@example.test" });
  mockNetwork();
  let last;
  for (let i = 0; i < 12; i++) last = await del(db, a, { password: "wrong" + i, confirm: "DELETE" });
  assert.equal(last.status, 429);
  assert.ok(last.headers.get("Retry-After"));
  const right = await del(db, a, { password: "password-123", confirm: "DELETE" });
  assert.equal(right.status, 429, "a correct password does not bypass the limiter");
  assert.equal(n(db, "SELECT COUNT(*) n FROM users WHERE id = ?", a.id), 1);
});

test("account: GET reports what is held, for the page's own summary", async () => {
  const db = await newDb();
  const { a } = await seedAccount(db);
  const r = await call(account.onRequestGet, db, req("/api/account", { cookie: a.cookie }), ENV);
  assert.equal(r.status, 200);
  assert.equal(r.body.email, "ann@example.test");
  assert.equal(r.body.counts.events, 2);
  assert.equal(r.body.counts.reminders, 1);
  assert.equal(r.body.counts.familiesOwned, 1);
  assert.equal(r.body.googleConnected, true);
});

test("account: deletes every row the customer created, revokes Google, leaves other people's data and the shared families intact", async () => {
  const db = await newDb();
  const { a, b, c, annTeam, catTeam, catTeam2 } = await seedAccount(db);
  const net = mockNetwork({ composioItems: [{ id: "ca_composio_ann_orphan", status: "ACTIVE", toolkit: { slug: "googlecalendar" } }] });
  const res = await del(db, a, { password: "password-123", confirm: "DELETE" }, COMPOSIO_ENV);
  assert.equal(res.status, 200);
  assert.equal(res.body.deleted, true);
  assert.match(res.headers.get("Set-Cookie"), /ac_session=;.*Max-Age=0/, "the session cookie is cleared");

  // 1. nothing of Ann's is left in any table
  const userTables = db.rows("SELECT m.name FROM sqlite_schema m WHERE m.type='table' AND EXISTS (SELECT 1 FROM pragma_table_info(m.name) WHERE name='user_id')").map((r) => r.name);
  assert.ok(userTables.length >= 12, "the check covers every table that has a user_id column: " + userTables.join(","));
  for (const t of userTables) assert.equal(n(db, `SELECT COUNT(*) n FROM ${t} WHERE user_id = ?`, a.id), 0, `${t} still holds rows for the deleted user`);
  assert.equal(n(db, "SELECT COUNT(*) n FROM users WHERE id = ?", a.id), 0);
  assert.equal(n(db, "SELECT COUNT(*) n FROM team_members WHERE user_id = ?", a.id), 0);
  assert.equal(n(db, "SELECT COUNT(*) n FROM team_members WHERE lower(invited_email) = 'ann@example.test'"), 0, "a pending invite to her address is gone");
  assert.equal(n(db, "SELECT COUNT(*) n FROM reminder_attempts WHERE reminder_id = 'rem_ann'"), 0);

  // 2. her family is deleted; Bob's event shared into it becomes private and Bob is told, without Ann's name
  assert.equal(n(db, "SELECT COUNT(*) n FROM teams WHERE id = ?", annTeam), 0);
  assert.equal(n(db, "SELECT COUNT(*) n FROM team_members WHERE team_id = ?", annTeam), 0);
  const bobEvent = db.rows("SELECT visibility, team_id FROM calendar_events WHERE id = 'ev_bob_shared'")[0];
  assert.deepEqual({ ...bobEvent }, { visibility: "private", team_id: null });
  const told = db.rows("SELECT title, body FROM notifications WHERE user_id = ? AND kind = 'family'", b.id);
  assert.equal(told.length, 1);
  assert.ok(!/ann/i.test(JSON.stringify(told)), "the notice does not name the deleted person");

  // 3. other people's data is untouched
  assert.equal(n(db, "SELECT COUNT(*) n FROM users WHERE id IN (?, ?)", b.id, c.id), 2);
  assert.equal(n(db, "SELECT COUNT(*) n FROM reminders WHERE id = 'rem_bob'"), 1);
  assert.equal(n(db, "SELECT COUNT(*) n FROM notifications WHERE id = 'n_bob'"), 1);
  assert.equal(n(db, "SELECT COUNT(*) n FROM talk_usage WHERE user_id = ?", b.id), 1);
  assert.equal(n(db, "SELECT COUNT(*) n FROM login_known_addresses WHERE user_id = ?", b.id), 1);
  assert.equal(n(db, "SELECT COUNT(*) n FROM calendar_events WHERE id = 'ev_cat_shared'"), 1);
  assert.equal(n(db, "SELECT COUNT(*) n FROM teams WHERE id IN (?, ?)", catTeam, catTeam2), 2, "Cat's families remain");
  assert.equal(n(db, "SELECT COUNT(*) n FROM connected_accounts WHERE id = 'ca_bob'"), 1);

  // 4. audit: no row names her, and one non-identifying deletion record exists
  const audit = JSON.stringify(db.rows("SELECT * FROM audit_logs"));
  assert.ok(!audit.includes(a.id) && !/ann@example\.test/i.test(audit), "no audit row carries her id or address");
  assert.ok(audit.includes("au3"), "other people's audit rows remain");
  const rec = db.rows("SELECT user_id, resource_type, resource_id FROM audit_logs WHERE action = 'account.deleted'");
  assert.equal(rec.length, 1);
  assert.equal(rec[0].user_id, null);
  assert.equal(rec[0].resource_id, (await sha256Hex(a.id)).slice(0, 16));

  // 5. external: Google token revoked with the refresh token; every Composio account she had (including one only Composio knew about) deleted
  const revoke = net.filter((c) => c.host === "oauth2.googleapis.com");
  assert.equal(revoke.length, 1);
  assert.equal(revoke[0].method, "POST");
  assert.match(revoke[0].body, /token=1%2F%2Fann-refresh/);
  const composioDeletes = net.filter((c) => c.host === "backend.composio.dev" && c.method === "DELETE").map((c) => c.path);
  assert.deepEqual(composioDeletes, ["/api/v3/connected_accounts/ca_composio_ann_orphan"]);
  const listed = net.find((c) => c.host === "backend.composio.dev" && c.method === "GET");
  assert.ok(decodeURIComponent(listed.search).includes(`amber-calendar:${a.id}`), "only HER namespaced Composio user is listed, never Bob's");
  assert.deepEqual(res.body.google, { revoked: 1, failed: 0 });
  assert.deepEqual(res.body.composio, { deleted: 1, failed: 0 });

  // 6. the session is dead and the address is free to sign up again with an empty account
  assert.equal((await call(me.onRequestGet, db, req("/api/auth/me", { cookie: a.cookie }))).status, 401);
  assert.equal((await call(login.onRequestPost, db, req("/api/auth/login", { method: "POST", body: { email: "ann@example.test", password: "password-123" } }))).status, 401);
  const again = await call(signup.onRequestPost, db, req("/api/auth/signup", { method: "POST", body: { email: "ann@example.test", password: "longenough1", name: "Ann", invite_code: TEST_SIGNUP_INVITE } }), TEST_SIGNUP_ENV);
  assert.equal(again.status, 201);
});

test("account: a Google or Composio failure is reported, never blocks the deletion, and nothing else goes out", async () => {
  const db = await newDb();
  const { a } = await seedAccount(db);
  db.exec(`INSERT INTO connected_accounts (id,user_id,provider,toolkit,status,composio_connected_account_id,created_at,updated_at) VALUES ('ca_c','${a.id}','google','googlecalendar','ACTIVE','ca_composio_ann','${ts()}','${ts()}')`);
  const net = mockNetwork({ googleStatus: 503, composioFail: true });
  const res = await del(db, a, { password: "password-123", confirm: "DELETE" }, COMPOSIO_ENV);
  assert.equal(res.status, 200);
  assert.equal(res.body.google.failed, 1);
  assert.equal(res.body.composio.failed >= 1, true);
  assert.equal(n(db, "SELECT COUNT(*) n FROM users WHERE id = ?", a.id), 0, "the customer's right to delete is not held hostage by a third party");
  assert.ok(net.every((c) => ["oauth2.googleapis.com", "backend.composio.dev"].includes(c.host)));
});

test("account: Google reporting the token already invalid counts as revoked; no network call is made without a connection or without config", async () => {
  const db = await newDb();
  const a = await addUser(db, { email: "x@example.test" });
  const net = mockNetwork();
  const res = await del(db, a, { password: "password-123", confirm: "DELETE" }, {});
  assert.equal(res.status, 200);
  assert.equal(net.length, 0, "no connection and no Composio key means no outbound request at all");
  assert.deepEqual(res.body.google, { revoked: 0, failed: 0 });

  const db2 = await newDb();
  const { a: a2 } = await seedAccount(db2);
  globalThis.fetch = async (url) => {
    assert.equal(new URL(String(url)).host, "oauth2.googleapis.com");
    return Response.json({ error: "invalid_token" }, { status: 400 });
  };
  const r2 = await del(db2, a2, { password: "password-123", confirm: "DELETE" }, ENV);
  assert.deepEqual(r2.body.google, { revoked: 1, failed: 0 });
});

test("account: the database change is all-or-nothing, and a failure leaves the account usable so the customer can retry", async () => {
  const db = await newDb();
  const { a } = await seedAccount(db);
  mockNetwork();
  const failing = new Proxy(db, {
    get: (t, k) => (k === "batch" ? async () => { throw new Error("D1 unavailable"); } : typeof t[k] === "function" ? t[k].bind(t) : t[k]),
  });
  const res = await call(account.onRequestPost, failing, req("/api/account", { method: "POST", cookie: a.cookie, body: { password: "password-123", confirm: "DELETE" } }), ENV);
  assert.equal(res.status, 500);
  assert.ok(!JSON.stringify(res.body).includes("D1 unavailable"), "internal error text is not returned");
  assert.equal(n(db, "SELECT COUNT(*) n FROM users WHERE id = ?", a.id), 1);
  assert.equal(n(db, "SELECT COUNT(*) n FROM calendar_events WHERE user_id = ?", a.id), 2);

  // and a real mid-batch failure rolls the whole thing back (batch() is one transaction)
  const db2 = await newDb();
  const { a: a2 } = await seedAccount(db2);
  db2.exec("CREATE TRIGGER boom BEFORE DELETE ON users BEGIN SELECT RAISE(ABORT, 'boom'); END");
  mockNetwork();
  const r2 = await del(db2, a2, { password: "password-123", confirm: "DELETE" }, ENV);
  assert.equal(r2.status, 500);
  assert.equal(n(db2, "SELECT COUNT(*) n FROM calendar_events WHERE user_id = ?", a2.id), 2, "earlier statements were rolled back");
  assert.equal(n(db2, "SELECT COUNT(*) n FROM teams WHERE owner_user_id = ?", a2.id), 1);
});

test("disconnecting Google revokes the grant at Google (it used to be only forgotten locally), and reports a failure without blocking", async () => {
  const services = await import("../functions/api/connected-services.js");
  for (const [status, expected] of [[200, "revoked"], [503, "failed"]]) {
    const db = await newDb();
    const { a } = await seedAccount(db);
    const net = mockNetwork({ googleStatus: status });
    const res = await call(services.onRequestDelete, db, req("/api/connected-services?id=ca_native", { method: "DELETE", cookie: a.cookie }), ENV);
    assert.equal(res.status, 200);
    assert.equal(res.body.googleRevoke, expected);
    assert.equal(net.length, 1);
    assert.match(net[0].body, /token=1%2F%2Fann-refresh/);
    assert.equal(n(db, "SELECT COUNT(*) n FROM connected_accounts WHERE id = 'ca_native'"), 0, "the local link is removed either way");
  }
});

test("family invitations never put the invitee's address in the audit trail (so deleting that person later needs no scan of the log)", async () => {
  const teams = await import("../functions/api/teams.js");
  const db = await newDb();
  const owner = await addUser(db, { email: "owner@example.test" });
  const teamId = makeTeam(db, owner.id);
  const res = await teams.onRequest({ env: { DB: db }, request: req("/api/teams", { method: "PATCH", cookie: owner.cookie, body: { action: "invite", team_id: teamId, email: "Guest@Example.test" } }) });
  assert.equal(res.status, 200);
  const rows = db.rows("SELECT action, meta_json FROM audit_logs WHERE action = 'team.invite'");
  assert.equal(rows.length, 1);
  assert.ok(!/guest/i.test(JSON.stringify(rows)), "the invitee's address is not recorded");
});

test("account: the deleted person's address is removed from invitation rows in EVERY state (pending, rejected, removed), other people's rows stay", async () => {
  const db = await newDb();
  const { a, catTeam2 } = await seedAccount(db);
  const t = ts();
  const row = (id, userId, email, status) =>
    db.exec(`INSERT INTO team_members (id,team_id,user_id,role,invited_email,status,created_at) VALUES ('${id}','${catTeam2}',${userId ? `'${userId}'` : "NULL"},'member',${email ? `'${email}'` : "NULL"},'${status}','${t}')`);
  row("tm_rej", null, "Ann@Example.test", "rejected");
  row("tm_rem", null, "ann@example.test", "removed");
  row("tm_other_rej", null, "dan@example.test", "rejected");
  row("tm_other_rem", null, "dan@example.test", "removed");
  row("tm_other_pend", null, "danny@example.test", "pending");
  row("tm_anon", null, null, "removed");
  mockNetwork();
  const res = await del(db, a, { password: "password-123", confirm: "DELETE" });
  assert.equal(res.status, 200);
  assert.equal(n(db, "SELECT COUNT(*) n FROM team_members WHERE lower(invited_email) = 'ann@example.test'"), 0, "pending, rejected and removed invitations to her address are all gone");
  assert.equal(n(db, "SELECT COUNT(*) n FROM team_members WHERE id IN ('tm_inv','tm_rej','tm_rem')"), 0);
  assert.equal(n(db, "SELECT COUNT(*) n FROM team_members WHERE id IN ('tm_other_rej','tm_other_rem','tm_other_pend','tm_anon')"), 4, "other people's invitation rows are untouched");
});

test("account: without an atomic db.batch the deletion refuses to run (no silent statement-by-statement fallback), and says what is true about the failure", async () => {
  const db = await newDb();
  const { a } = await seedAccount(db);
  mockNetwork();
  const noBatch = new Proxy(db, { get: (t, k) => (k === "batch" ? undefined : typeof t[k] === "function" ? t[k].bind(t) : t[k]) });
  const res = await call(account.onRequestPost, noBatch, req("/api/account", { method: "POST", cookie: a.cookie, body: { password: "password-123", confirm: "DELETE" } }), ENV);
  assert.equal(res.status, 500);
  assert.equal(n(db, "SELECT COUNT(*) n FROM users WHERE id = ?", a.id), 1);
  assert.equal(n(db, "SELECT COUNT(*) n FROM calendar_events WHERE user_id = ?", a.id), 2, "nothing was deleted piecemeal");
  assert.ok(!/Nothing was removed/.test(res.body.error), "Google or the integration provider may already have been revoked, so the message must not claim nothing happened");
  assert.match(res.body.error, /Veltplan data was not removed/);
});
