import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { addUser, call, newDb, req } from "./helpers.mjs";
import { uid } from "../functions/_lib/core.js";
import { openToken, sealToken } from "../functions/_lib/secretbox.js";
import * as oauth from "../functions/api/google-calendar-oauth.js";
import * as sync from "../functions/api/calendar-sync.js";
import * as services from "../functions/api/connected-services.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const ENV = { GOOGLE_CALENDAR_CLIENT_ID: "cid.apps.test", GOOGLE_CALENDAR_CLIENT_SECRET: "csecret", TOKEN_ENCRYPTION_KEY: "0123456789abcdef-test-key" };

/** Routes the fetches the code under test makes; records them. */
function mockGoogle({ events = [], pages = null, tokenFail = null } = {}) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    calls.push({ host: u.host, path: u.pathname, search: u.searchParams, method: init.method || "GET", headers: init.headers, body: init.body ? String(init.body) : null });
    if (u.host === "oauth2.googleapis.com") {
      if (tokenFail) return Response.json({ error: tokenFail }, { status: 400 });
      return Response.json({ access_token: "ya29.access", refresh_token: "1//refresh", expires_in: 3600, token_type: "Bearer" });
    }
    if (u.host === "www.googleapis.com" && u.pathname === "/oauth2/v2/userinfo") return Response.json({ email: "ann@gmail.test" });
    if (u.host === "www.googleapis.com" && u.pathname.endsWith("/events")) {
      if (pages) {
        const token = u.searchParams.get("pageToken");
        const idx = token ? Number(token) : 0;
        return Response.json({ items: pages[idx], ...(idx + 1 < pages.length ? { nextPageToken: String(idx + 1) } : {}) });
      }
      return Response.json({ items: events });
    }
    return new Response("unexpected " + u.href, { status: 500 });
  };
  return calls;
}

async function connect(db, user, env = ENV) {
  mockGoogle();
  const start = await call(oauth.onRequestGet, db, req("/api/google-calendar-oauth", { cookie: user.cookie }), env);
  assert.equal(start.status, 302);
  const state = new URL(start.location).searchParams.get("state");
  const done = await call(oauth.onRequestGet, db, req(`/api/google-calendar-oauth?code=abc&state=${encodeURIComponent(state)}`, { cookie: user.cookie }), env);
  return { start, state, done };
}

test("secretbox round-trips, is randomised, fails closed without a key, and tolerates legacy plaintext", async () => {
  const a = await sealToken(ENV, "refresh-token");
  const b = await sealToken(ENV, "refresh-token");
  assert.notEqual(a, b);
  assert.ok(a.startsWith("enc:v1:") && !a.includes("refresh-token"));
  assert.equal(await openToken(ENV, a), "refresh-token");
  assert.equal(await openToken({}, "legacy-plain"), "legacy-plain");
  await assert.rejects(() => sealToken({}, "x"), /not configured/);
  await assert.rejects(() => openToken({ TOKEN_ENCRYPTION_KEY: "another-key-another-key" }, a));
});

test("OAuth: connect flow stores sealed tokens (never plaintext) and marks the link ACTIVE", async () => {
  const db = await newDb();
  const u = await addUser(db);
  const { start, done } = await connect(db, u);
  assert.match(start.location, /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/);
  assert.match(done.location, /\/app\?view=connections&connected=googlecalendar$/);
  const row = db.rows("SELECT status, metadata_json FROM connected_accounts WHERE user_id = ?", u.id)[0];
  assert.equal(row.status, "ACTIVE");
  assert.ok(!row.metadata_json.includes("1//refresh") && !row.metadata_json.includes("ya29.access"), "no plaintext token in D1");
  const meta = JSON.parse(row.metadata_json);
  assert.equal(await openToken(ENV, meta.refresh_token), "1//refresh");
  assert.equal(meta.google_email, "ann@gmail.test");
});

test("OAuth: refuses to start or finish without TOKEN_ENCRYPTION_KEY (fails closed)", async () => {
  const db = await newDb();
  const u = await addUser(db);
  const env = { ...ENV, TOKEN_ENCRYPTION_KEY: undefined };
  const start = await call(oauth.onRequestGet, db, req("/api/google-calendar-oauth", { cookie: u.cookie }), env);
  assert.equal(start.status, 503);
  assert.equal(db.rows("SELECT * FROM connected_accounts").length, 0);
});

test("OAuth: the callback must belong to the customer who started it; '%' in state cannot match someone else's pending link", async () => {
  const db = await newDb();
  const victim = await addUser(db);
  const attacker = await addUser(db);
  mockGoogle();
  const start = await call(oauth.onRequestGet, db, req("/api/google-calendar-oauth", { cookie: victim.cookie }), ENV);
  const state = new URL(start.location).searchParams.get("state");
  // attacker presents the victim's real state with their own session
  const stolen = await call(oauth.onRequestGet, db, req(`/api/google-calendar-oauth?code=abc&state=${encodeURIComponent(state)}`, { cookie: attacker.cookie }), ENV);
  assert.match(stolen.location, /error=unknown_state/);
  // AmberOne matched state with LIKE '%...%': a wildcard would have matched the victim's pending row
  const wildcard = await call(oauth.onRequestGet, db, req("/api/google-calendar-oauth?code=abc&state=%25", { cookie: attacker.cookie }), ENV);
  assert.match(wildcard.location, /error=unknown_state/);
  assert.equal(db.rows("SELECT status FROM connected_accounts WHERE user_id = ?", victim.id)[0].status, "pending");
  assert.equal(db.rows("SELECT * FROM connected_accounts WHERE user_id = ?", attacker.id).length, 0);
  // an unauthenticated callback goes to login
  const anon = await call(oauth.onRequestGet, db, req(`/api/google-calendar-oauth?code=abc&state=${encodeURIComponent(state)}`), ENV);
  assert.match(anon.location, /\/login/);
});

test("OAuth: a state can be used once (the link is no longer pending afterwards)", async () => {
  const db = await newDb();
  const u = await addUser(db);
  const { state } = await connect(db, u);
  const replay = await call(oauth.onRequestGet, db, req(`/api/google-calendar-oauth?code=abc&state=${encodeURIComponent(state)}`, { cookie: u.cookie }), ENV);
  assert.match(replay.location, /error=unknown_state/);
});

test("OAuth: Google token errors surface to the UI without leaking tokens", async () => {
  const db = await newDb();
  const u = await addUser(db);
  mockGoogle();
  const start = await call(oauth.onRequestGet, db, req("/api/google-calendar-oauth", { cookie: u.cookie }), ENV);
  const state = new URL(start.location).searchParams.get("state");
  mockGoogle({ tokenFail: "invalid_grant" });
  const r = await call(oauth.onRequestGet, db, req(`/api/google-calendar-oauth?code=bad&state=${encodeURIComponent(state)}`, { cookie: u.cookie }), ENV);
  assert.match(r.location, /error=invalid_grant/);
  assert.equal(db.rows("SELECT status FROM connected_accounts WHERE user_id = ?", u.id)[0].status, "pending");
});

test("sync: imports Google events (paginated), updates on re-sync, removes cancelled ones, and is isolated per customer", async () => {
  const db = await newDb();
  const u = await addUser(db);
  const other = await addUser(db);
  await connect(db, u);
  const page1 = [{ id: "g1", summary: "Soccer", start: { dateTime: "2027-02-01T17:00:00Z" }, end: { dateTime: "2027-02-01T18:00:00Z" }, location: "Field" }, { id: "g2", summary: "Holiday", start: { date: "2027-02-02" }, end: { date: "2027-02-03" } }];
  const page2 = [{ id: "g3", summary: "Dentist", start: { dateTime: "2027-02-03T20:00:00Z" } }];
  const calls = mockGoogle({ pages: [page1, page2] });
  const r = await call(sync.onRequestPost, db, req("/api/calendar-sync", { method: "POST", cookie: u.cookie, body: {} }), ENV);
  assert.equal(r.status, 200);
  assert.equal(r.body.via, "google");
  assert.equal(r.body.synced, 3, "second page was followed");
  assert.equal(calls.filter((c) => c.path.endsWith("/events")).length, 2);
  assert.ok(calls.find((c) => c.path.endsWith("/events")).headers.Authorization.startsWith("Bearer ya29."), "decrypted access token used");
  assert.equal(db.rows("SELECT all_day FROM calendar_events WHERE external_id = 'g2'")[0].all_day, 1);
  assert.equal(db.rows("SELECT * FROM calendar_events WHERE user_id = ?", other.id).length, 0);

  // re-sync: g1 renamed, g3 cancelled in Google (g2 is unchanged, so Google still lists it)
  mockGoogle({ events: [{ id: "g1", summary: "Soccer practice", start: { dateTime: "2027-02-01T17:00:00Z" } }, page1[1], { id: "g3", status: "cancelled" }] });
  const r2 = await call(sync.onRequestPost, db, req("/api/calendar-sync", { method: "POST", cookie: u.cookie, body: {} }), ENV);
  assert.equal(r2.body.removed, 1);
  const titles = db.rows("SELECT title FROM calendar_events WHERE user_id = ? ORDER BY title", u.id).map((x) => x.title);
  assert.deepEqual(titles, ["Holiday", "Soccer practice"]);
  assert.equal(db.rows("SELECT * FROM calendar_events WHERE external_id = 'g1'").length, 1, "no duplicate on re-sync");
});

test("sync window is plain UTC, not AmberOne's hard-coded -07:00", async () => {
  const db = await newDb();
  const u = await addUser(db);
  await connect(db, u);
  const calls = mockGoogle({ events: [] });
  await call(sync.onRequestPost, db, req("/api/calendar-sync", { method: "POST", cookie: u.cookie, body: {} }), ENV);
  const q = calls.find((c) => c.path.endsWith("/events")).search;
  assert.match(q.get("timeMin"), /Z$/);
  assert.equal(q.get("showDeleted"), "true");
});

test("sync: an expired access token is refreshed and re-stored sealed; a revoked grant flips the link to needs_reconnect", async () => {
  const db = await newDb();
  const u = await addUser(db);
  await connect(db, u);
  const meta = JSON.parse(db.rows("SELECT metadata_json FROM connected_accounts WHERE user_id = ?", u.id)[0].metadata_json);
  meta.expiry = Date.now() - 1000;
  db.exec(`UPDATE connected_accounts SET metadata_json = '${JSON.stringify(meta)}' WHERE user_id = '${u.id}'`);
  const calls = mockGoogle({ events: [] });
  const ok = await call(sync.onRequestPost, db, req("/api/calendar-sync", { method: "POST", cookie: u.cookie, body: {} }), ENV);
  assert.equal(ok.status, 200);
  assert.ok(calls.some((c) => c.host === "oauth2.googleapis.com" && c.body.includes("grant_type=refresh_token")));
  assert.ok(!db.rows("SELECT metadata_json FROM connected_accounts")[0].metadata_json.includes("ya29.access"));

  const again = JSON.parse(db.rows("SELECT metadata_json FROM connected_accounts")[0].metadata_json);
  again.expiry = Date.now() - 1000;
  db.exec(`UPDATE connected_accounts SET metadata_json = '${JSON.stringify(again)}'`);
  mockGoogle({ tokenFail: "invalid_grant" });
  const revoked = await call(sync.onRequestPost, db, req("/api/calendar-sync", { method: "POST", cookie: u.cookie, body: {} }), ENV);
  assert.equal(revoked.status, 401);
  assert.match(revoked.body.error, /Reconnect/);
  assert.equal(db.rows("SELECT status FROM connected_accounts")[0].status, "needs_reconnect");
});

test("sync without a connection says so", async () => {
  const db = await newDb();
  const u = await addUser(db);
  const r = await call(sync.onRequestPost, db, req("/api/calendar-sync", { method: "POST", cookie: u.cookie, body: {} }), ENV);
  assert.equal(r.status, 400);
});

test("Composio path: connections are requested under a product-namespaced user id", async () => {
  const db = await newDb();
  const u = await addUser(db);
  const env = { COMPOSIO_API_KEY: "ck", COMPOSIO_GOOGLE_CALENDAR_AUTH_CONFIG_ID: "ac_1" };
  const seen = [];
  globalThis.fetch = async (url, init = {}) => {
    seen.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null });
    if (String(url).includes("/connected_accounts/link")) return Response.json({ redirect_url: "https://composio.test/go", id: "ca_1", status: "INITIATED" });
    return Response.json({ items: [] });
  };
  const r = await call(services.onRequestPost, db, req("/api/connected-services", { method: "POST", cookie: u.cookie, body: { toolkit: "googlecalendar" } }), env);
  assert.equal(r.status, 201);
  assert.equal(r.body.redirectUrl, "https://composio.test/go");
  const link = seen.find((s) => s.url.includes("/connected_accounts/link"));
  assert.equal(link.body.user_id, `amber-calendar:${u.id}`);
  assert.match(link.body.callback_url, /\/app\?view=connections&connected=googlecalendar$/);
  const unsupported = await call(services.onRequestPost, db, req("/api/connected-services", { method: "POST", cookie: u.cookie, body: { toolkit: "gmail" } }), env);
  assert.equal(unsupported.status, 400);
});

test("Composio sync path uses the namespaced user id and imports events", async () => {
  const db = await newDb();
  const u = await addUser(db);
  const ts = new Date().toISOString();
  db.exec(`INSERT INTO connected_accounts (id,user_id,provider,toolkit,status,composio_connected_account_id,created_at,updated_at) VALUES ('conn_1','${u.id}','google','googlecalendar','ACTIVE','ca_1','${ts}','${ts}')`);
  const seen = [];
  globalThis.fetch = async (url, init = {}) => {
    seen.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null });
    if (String(url).includes("/tools/execute/")) return Response.json({ data: { items: [{ id: "c1", summary: "Via Composio", start: { dateTime: "2027-03-01T10:00:00Z" } }] } });
    return Response.json({ items: [{ id: "ca_1", status: "ACTIVE" }] });
  };
  const r = await call(sync.onRequestPost, db, req("/api/calendar-sync", { method: "POST", cookie: u.cookie, body: {} }), { COMPOSIO_API_KEY: "ck" });
  assert.equal(r.status, 200);
  assert.equal(r.body.via, "composio");
  assert.equal(r.body.synced, 1);
  assert.equal(seen.find((s) => s.url.includes("/tools/execute/")).body.user_id, `amber-calendar:${u.id}`);
  assert.ok(seen.find((s) => s.url.includes("/connected_accounts?")).url.includes(encodeURIComponent(`amber-calendar:${u.id}`)));
});
