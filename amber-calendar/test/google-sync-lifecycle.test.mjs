// Google Calendar sync against a stand-in for Google, on a fake clock: what happens to copies when the original is
// deleted, moved or rescheduled, when Google refuses a token, and what sync must never touch. No real account is used.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { addUser, call, newDb, req } from "./helpers.mjs";
import * as oauth from "../functions/api/google-calendar-oauth.js";
import * as sync from "../functions/api/calendar-sync.js";
import * as services from "../functions/api/connected-services.js";
import * as calendar from "../functions/api/calendar.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const ENV = { GOOGLE_CALENDAR_CLIENT_ID: "cid.apps.test", GOOGLE_CALENDAR_CLIENT_SECRET: "csecret", TOKEN_ENCRYPTION_KEY: "0123456789abcdef-test-key" };
const NOW = "2027-01-10T12:00:00Z"; // default window: 2027-01-03T12:00Z to 2027-03-11T12:00Z

/**
 * Stand-in for Google. `list` answers one events request (it gets the request and how many list calls came before);
 * `token` answers a token request. Every call is recorded.
 */
let tokens = 0; // every token the stand-in issues is different, as Google's are
function google({ list = () => ({ items: [] }), token = null } = {}) {
  const calls = [];
  let listCalls = 0;
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const call = { host: u.host, path: u.pathname, search: u.searchParams, auth: init.headers?.Authorization || null, body: init.body ? String(init.body) : "" };
    calls.push(call);
    if (u.host === "oauth2.googleapis.com" && u.pathname === "/revoke") return new Response("{}", { status: 200 });
    if (u.host === "oauth2.googleapis.com") {
      const custom = token ? token(call) : null;
      if (custom) return custom;
      tokens += 1;
      return Response.json({ access_token: `ya29.token-${tokens}`, refresh_token: "1//refresh", expires_in: 3600, token_type: "Bearer" });
    }
    if (u.pathname === "/oauth2/v2/userinfo") return Response.json({ email: "ann@gmail.test" });
    if (u.pathname.endsWith("/events")) {
      const answer = list(call, listCalls++);
      return answer instanceof Response ? answer : Response.json(answer);
    }
    return new Response("unexpected " + u.href, { status: 500 });
  };
  return calls;
}
const refused = () => Response.json({ error: { code: 401, message: "Request had invalid authentication credentials." } }, { status: 401 });

async function connect(db, user) {
  const before = globalThis.fetch;
  google();
  const start = await call(oauth.onRequestGet, db, req("/api/google-calendar-oauth", { cookie: user.cookie }), ENV);
  const state = new URL(start.location).searchParams.get("state");
  const done = await call(oauth.onRequestGet, db, req(`/api/google-calendar-oauth?code=abc&state=${encodeURIComponent(state)}`, { cookie: user.cookie }), ENV);
  assert.match(done.location, /connected=googlecalendar$/);
  globalThis.fetch = before;
}
const doSync = (db, user, body = {}, env = ENV) => call(sync.onRequestPost, db, req("/api/calendar-sync", { method: "POST", cookie: user.cookie, body }), env);
const copies = (db, userId) => db.rows("SELECT external_id, title, starts_at FROM calendar_events WHERE user_id = ? AND external_source = 'googlecalendar' ORDER BY starts_at, external_id", userId);
const ids = (db, userId) => copies(db, userId).map((r) => r.external_id);
const timed = (id, start, summary = id) => ({ id, summary, start: { dateTime: start }, end: { dateTime: new Date(Date.parse(start) + 3_600_000).toISOString() } });
const linkStatus = (db) => db.rows("SELECT status FROM connected_accounts")[0].status;

/** A signed-in customer with Google connected, the clock at NOW. `tick` moves the clock forward by minutes. */
async function setup(t) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const db = await newDb();
  const user = await addUser(db);
  await connect(db, user);
  const tick = (minutes = 1) => t.mock.timers.setTime(Date.now() + minutes * 60_000);
  tick();
  return { db, user, tick };
}

test("an event Google no longer lists is removed here: deleted long ago, or moved out of the window", async (t) => {
  const { db, user, tick } = await setup(t);
  google({ list: () => ({ items: [timed("g1", "2027-01-15T17:00:00Z"), timed("g2", "2027-01-20T17:00:00Z"), timed("g3", "2027-02-01T17:00:00Z")] }) });
  assert.equal((await doSync(db, user)).body.synced, 3);
  tick();
  // g1 was deleted and has left Google's bin; g2 was postponed to June, outside the window
  google({ list: () => ({ items: [timed("g3", "2027-02-01T17:00:00Z")] }) });
  const second = await doSync(db, user);
  assert.equal(second.status, 200);
  assert.equal(second.body.removed, 2);
  assert.deepEqual(ids(db, user.id), ["g3"]);
  assert.equal(db.rows("SELECT meta_json FROM audit_logs WHERE action = 'calendar.sync' ORDER BY created_at DESC LIMIT 1")[0].meta_json.includes('"removed":2'), true);
  // when a sync covers June, g2 is back once, at its new time
  google({ list: () => ({ items: [timed("g2", "2027-06-20T17:00:00Z")] }) });
  await doSync(db, user, { from: "2027-06-01T00:00:00Z", to: "2027-06-30T00:00:00Z" });
  assert.deepEqual(copies(db, user.id).map((r) => [r.external_id, r.starts_at]), [["g3", "2027-02-01T17:00:00.000Z"], ["g2", "2027-06-20T17:00:00.000Z"]]);
});

test("a rescheduled repeating event leaves no stale occurrences beside the new ones", async (t) => {
  const { db, user, tick } = await setup(t);
  // Google lists each occurrence on its own; the occurrence id carries its original start
  google({ list: () => ({ items: ["12", "19", "26"].map((d) => timed(`series_202701${d}T170000Z`, `2027-01-${d}T17:00:00Z`, "Team sync")) }) });
  await doSync(db, user);
  tick();
  google({ list: () => ({ items: ["12", "19", "26"].map((d) => timed(`series_202701${d}T180000Z`, `2027-01-${d}T18:00:00Z`, "Team sync")) }) });
  await doSync(db, user);
  assert.deepEqual(copies(db, user.id).map((r) => r.starts_at), ["2027-01-12T18:00:00.000Z", "2027-01-19T18:00:00.000Z", "2027-01-26T18:00:00.000Z"]);
});

test("sync only removes what it can be sure of", async (t) => {
  const { db, user, tick } = await setup(t);
  const other = await addUser(db);
  const ts = new Date().toISOString();
  // someone else's copy with the same Google id, and an event made here: never sync's to remove
  db.exec(`INSERT INTO calendar_events (id,user_id,title,starts_at,external_id,external_source,created_at,updated_at) VALUES ('evt_other','${other.id}','Theirs','2027-01-15T17:00:00.000Z','g1','googlecalendar','${ts}','${ts}')`);
  const mine = await call(calendar.onRequestPost, db, req("/api/calendar", { method: "POST", cookie: user.cookie, body: { title: "Made here", starts_at: "2027-01-16T17:00:00Z" } }));
  const window = [timed("g1", "2027-01-15T17:00:00Z"), timed("start-edge", "2027-01-03T20:00:00Z"), timed("end-edge", "2027-03-11T02:00:00Z"), { id: "allday-edge", summary: "Trip", start: { date: "2027-03-11" }, end: { date: "2027-03-12" } }];
  google({ list: () => ({ items: window }) });
  assert.equal((await doSync(db, user)).body.synced, 4);
  tick();

  // 1. within a day of either end of the window, a missing event is left for a later sync
  google({ list: () => ({ items: [timed("g1", "2027-01-15T17:00:00Z")] }) });
  assert.equal((await doSync(db, user)).body.removed, 0);
  assert.deepEqual(ids(db, user.id).sort(), ["allday-edge", "end-edge", "g1", "start-edge"]);
  tick();

  // 2. Google has more pages than sync reads: the list is incomplete, so nothing is treated as gone
  google({ list: (c) => ({ items: [timed(`p${c.search.get("pageToken") || 0}`, "2027-02-10T10:00:00Z")], nextPageToken: String(Number(c.search.get("pageToken") || 0) + 1) }) });
  const partial = await doSync(db, user);
  assert.equal(partial.body.removed, 0);
  assert.equal(ids(db, user.id).includes("g1"), true);
  tick();

  // 3. a listing that fails changes nothing
  google({ list: () => new Response("{}", { status: 500 }) });
  assert.equal((await doSync(db, user)).status, 500);
  assert.equal(ids(db, user.id).includes("g1"), true);
  tick();

  // 4. a complete listing without g1: only this customer's own copy goes
  google({ list: () => ({ items: [] }) });
  const done = await doSync(db, user);
  assert.equal(ids(db, user.id).includes("g1"), false);
  assert.equal(done.body.removed, 11, "g1 and the ten page stand-ins from step 2");
  assert.deepEqual(ids(db, user.id).sort(), ["allday-edge", "end-edge", "start-edge"]);
  assert.equal(db.rows("SELECT title FROM calendar_events WHERE id = 'evt_other'")[0].title, "Theirs");
  assert.equal(db.rows("SELECT title FROM calendar_events WHERE id = ?", mine.body.event.id)[0].title, "Made here");
});

// An answer with status 200 that is not an events listing is a fault at Google or on the way, not an empty calendar. Read
// as "Google has no events" it would count as a complete listing, and every copy it did not name would be removed.
const unreadable = {
  "is cut off part-way": () => new Response('{"kind":"calendar#events","items":[{"id":"g1","summary":"g1","start":{"dateTime":"2027-01-15T17:0', { status: 200, headers: { "Content-Type": "application/json" } }),
  "is a gateway page, not JSON": () => new Response("<html><body>502 Bad Gateway</body></html>", { status: 200, headers: { "Content-Type": "text/html" } }),
  "is an empty object": () => Response.json({}),
  "is an error object sent with status 200": () => Response.json({ error: { code: 503, message: "Backend Error" } }),
};
for (const [what, answer] of Object.entries(unreadable)) {
  test(`a listing that ${what} is an error: every copy stays and nothing is reported as synced`, async (t) => {
    const { db, user, tick } = await setup(t);
    google({ list: () => ({ items: [timed("g1", "2027-01-15T17:00:00Z"), timed("g2", "2027-01-20T17:00:00Z"), timed("g3", "2027-02-01T17:00:00Z")] }) });
    assert.equal((await doSync(db, user)).body.synced, 3);
    const before = copies(db, user.id);
    tick();

    google({ list: answer });
    const r = await doSync(db, user);
    assert.deepEqual(copies(db, user.id), before, "all three copies are still there, unchanged");
    assert.equal(r.status, 502);
    assert.match(r.body.error, /could not be read\. Nothing was changed/);
    assert.deepEqual([r.body.ok, r.body.synced, r.body.removed], [undefined, undefined, undefined], "not a success answer");
    assert.equal(db.rows("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'calendar.sync'")[0].n, 1, "only the first, good sync is on record");
    assert.equal(linkStatus(db), "ACTIVE", "a bad answer is not a refused link");

    // the next good answer is applied as usual: a real empty listing still means the events are gone
    tick();
    google({ list: () => ({ items: [] }) });
    const good = await doSync(db, user);
    assert.deepEqual([good.status, good.body.removed], [200, 3]);
  });
}

test("a second page that is cut off stops the sync: the first page is not applied and nothing is removed", async (t) => {
  const { db, user, tick } = await setup(t);
  google({ list: () => ({ items: [timed("g1", "2027-01-15T17:00:00Z"), timed("g2", "2027-01-20T17:00:00Z"), timed("g3", "2027-02-01T17:00:00Z")] }) });
  await doSync(db, user);
  const before = copies(db, user.id);
  tick();

  // page 1 is fine (g1, renamed in Google) and says there is more; the answer for page 2 breaks off
  const calls = google({
    list: (c, n) => (n === 0 ? { items: [timed("g1", "2027-01-15T17:00:00Z", "Renamed in Google")], nextPageToken: "p2" } : new Response('{"items":[{"id":"g2","summary":"g2","start":{"dateTi', { status: 200 })),
  });
  const r = await doSync(db, user);
  assert.deepEqual(calls.filter((c) => c.path.endsWith("/events")).map((c) => c.search.get("pageToken")), [null, "p2"], "both pages were asked for");
  assert.deepEqual(copies(db, user.id), before, "g2 and g3 were on the page that could not be read, and g1 keeps its old title");
  assert.equal(r.status, 502);
  assert.match(r.body.error, /could not be read\. Nothing was changed/);
});

test("events imported under an earlier Google link are kept when the customer links again", async (t) => {
  const { db, user, tick } = await setup(t);
  google({ list: () => ({ items: [timed("work1", "2027-01-15T17:00:00Z"), timed("work2", "2027-01-22T17:00:00Z")] }) });
  await doSync(db, user);
  tick(60);

  // consent again without disconnecting (the customer may pick a different Google account)
  await connect(db, user);
  tick();
  google({ list: () => ({ items: [timed("home1", "2027-01-18T09:00:00Z")] }) });
  assert.equal((await doSync(db, user)).body.removed, 0);
  assert.deepEqual(ids(db, user.id), ["work1", "home1", "work2"]);
  tick();

  // disconnect ("Events already imported stay in your calendar"), connect, sync an empty calendar
  google();
  const conn = db.rows("SELECT id FROM connected_accounts WHERE user_id = ?", user.id)[0].id;
  assert.equal((await call(services.onRequestDelete, db, req(`/api/connected-services?id=${conn}`, { method: "DELETE", cookie: user.cookie }), ENV)).status, 200);
  assert.deepEqual(ids(db, user.id), ["work1", "home1", "work2"]);
  tick(60);
  await connect(db, user);
  tick();
  google({ list: () => ({ items: [] }) });
  const after = await doSync(db, user);
  assert.equal(after.body.removed, 0);
  assert.deepEqual(ids(db, user.id), ["work1", "home1", "work2"], "none of them was seen under the current link");
});

test("the Composio path imports and updates but never removes an unlisted event", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const db = await newDb();
  const user = await addUser(db);
  const ts = new Date().toISOString();
  db.exec(`INSERT INTO connected_accounts (id,user_id,provider,toolkit,status,composio_connected_account_id,created_at,updated_at) VALUES ('conn_1','${user.id}','google','googlecalendar','ACTIVE','ca_1','${ts}','${ts}')`);
  let items = [timed("c1", "2027-01-15T17:00:00Z"), timed("c2", "2027-01-20T17:00:00Z")];
  globalThis.fetch = async (url) => (String(url).includes("/tools/execute/") ? Response.json({ data: { items } }) : Response.json({ items: [{ id: "ca_1", status: "ACTIVE" }] }));
  const env = { COMPOSIO_API_KEY: "ck" };
  assert.equal((await doSync(db, user, {}, env)).body.synced, 2);
  t.mock.timers.setTime(Date.now() + 60_000);
  items = [timed("c1", "2027-01-15T18:00:00Z")];
  const second = await doSync(db, user, {}, env);
  assert.equal(second.body.via, "composio");
  assert.equal(second.body.removed, 0);
  assert.deepEqual(copies(db, user.id).map((r) => [r.external_id, r.starts_at]), [["c1", "2027-01-15T18:00:00.000Z"], ["c2", "2027-01-20T17:00:00.000Z"]]);
});

test("Google refuses a token that has not expired here: one fresh token is fetched and the sync completes", async (t) => {
  const { db, user } = await setup(t);
  const calls = google({ list: (c, n) => (n === 0 ? refused() : { items: [timed("g1", "2027-01-15T17:00:00Z")] }) });
  const r = await doSync(db, user);
  assert.equal(r.status, 200);
  assert.equal(r.body.synced, 1);
  const lists = calls.filter((c) => c.path.endsWith("/events"));
  assert.equal(lists.length, 2);
  assert.notEqual(lists[0].auth, lists[1].auth, "the second request carries the new token");
  assert.equal(calls.filter((c) => c.host === "oauth2.googleapis.com" && c.body.includes("grant_type=refresh_token")).length, 1);
  const stored = db.rows("SELECT metadata_json, status FROM connected_accounts")[0];
  assert.equal(stored.status, "ACTIVE");
  assert.equal(/ya29\./.test(stored.metadata_json), false, "the new token is stored sealed");
});

test("when Google access is gone the link asks to be reconnected, says so plainly, and nothing is removed", async (t) => {
  // the customer withdrew access at Google: the token is refused and so is the refresh
  {
    const { db, user, tick } = await setup(t);
    google({ list: () => ({ items: [timed("g1", "2027-01-15T17:00:00Z")] }) });
    await doSync(db, user);
    tick();
    google({ list: () => refused(), token: () => Response.json({ error: "invalid_grant" }, { status: 400 }) });
    const r = await doSync(db, user);
    assert.equal(r.status, 401);
    assert.equal(r.body.error, "Google access was revoked or expired. Reconnect Google Calendar.");
    assert.equal(linkStatus(db), "needs_reconnect");
    assert.deepEqual(ids(db, user.id), ["g1"]);
    const card = await call(services.onRequestGet, db, req("/api/connected-services", { cookie: user.cookie }), ENV);
    assert.equal(card.body.connections[0].status, "needs_reconnect", "the Google Calendar tab shows the reconnect message");
    t.mock.timers.reset();
  }
  // a fresh token is issued but Google still refuses it
  {
    const { db, user } = await setup(t);
    const calls = google({ list: () => refused() });
    const r = await doSync(db, user);
    assert.equal(r.status, 401);
    assert.match(r.body.error, /Reconnect Google Calendar/);
    assert.equal(calls.filter((c) => c.path.endsWith("/events")).length, 2, "one retry, not a loop");
    assert.equal(linkStatus(db), "needs_reconnect");
    t.mock.timers.reset();
  }
  // a link that holds no refresh token cannot recover on its own
  {
    const { db, user } = await setup(t);
    const meta = JSON.parse(db.rows("SELECT metadata_json FROM connected_accounts")[0].metadata_json);
    delete meta.refresh_token;
    db.prepare("UPDATE connected_accounts SET metadata_json = ?").bind(JSON.stringify(meta)).run();
    const calls = google({ list: () => refused() });
    const r = await doSync(db, user);
    assert.equal(r.status, 401);
    assert.match(r.body.error, /Reconnect Google Calendar/);
    assert.equal(calls.some((c) => c.host === "oauth2.googleapis.com"), false);
    assert.equal(linkStatus(db), "needs_reconnect");
  }
});

/**
 * The app page's own script, run for one view against a stand-in for the browser: elements are made on demand with the
 * `hidden` state the markup gives them, and what the page fetches is answered by the real handlers for this customer.
 * `settled()` resolves once the page has finished every request it started.
 */
async function openApp(db, user, view) {
  const html = readFileSync(new URL("../public/app.html", import.meta.url), "utf8");
  const elements = new Map();
  const make = (id) => ({ id, hidden: new RegExp(`id="${id}"[^>]*\\shidden`).test(html), textContent: "", className: "", value: "", dataset: {}, classList: { toggle() {}, add() {}, remove() {} }, appendChild() {}, querySelectorAll: () => [] });
  const $ = (id) => elements.get(id) || elements.set(id, make(id)).get(id);
  const handlers = { "/api/calendar-sync": sync.onRequestPost, "/api/connected-services": services.onRequestGet };
  let pending = 0;
  const page = {
    location: { pathname: "/app", search: `?view=${view}` },
    document: { hidden: false, getElementById: $, querySelectorAll: () => [], createElement: () => make(""), addEventListener() {} },
    setInterval: () => 0, // the once-a-minute count refresh is not part of this
    URLSearchParams,
    Intl,
    Date,
    async fetch(path, init = {}) {
      pending += 1;
      try {
        const route = String(path).split("?")[0];
        if (route === "/api/auth/me") return { ok: true, status: 200, json: async () => ({ user: { id: user.id, email: user.email } }) };
        if (route === "/api/notifications") return { ok: true, status: 200, json: async () => ({ notifications: [], unreadCount: 0 }) };
        const r = await call(handlers[route], db, req(path, { method: init.method || "GET", cookie: user.cookie, body: init.body ? JSON.parse(init.body) : undefined }), ENV);
        return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body };
      } finally {
        pending -= 1;
      }
    },
  };
  page.window = page;
  vm.createContext(page);
  vm.runInContext(readFileSync(new URL("../public/assets/app.js", import.meta.url), "utf8"), page);
  const settled = async () => {
    do await new Promise((done) => setImmediate(done));
    while (pending);
  };
  await vm.runInContext(/<script>([\s\S]*?)<\/script>/.exec(html)[1], page);
  await settled();
  return { $, settled };
}

test("after a failed sync the Google Calendar tab shows the link as it now is: an error stays an error, a refused link offers Connect again", async (t) => {
  const { db, user, tick } = await setup(t);
  google();
  const { $, settled } = await openApp(db, user, "connections");
  const panel = () => [$("gcal-status").textContent, $("gcal-connect").hidden, $("gcal-sync").hidden, $("gcal-disconnect").hidden];
  const pressSync = async () => {
    await $("gcal-sync").onclick();
    await settled();
    return [$("banner").className, $("banner").textContent];
  };
  assert.deepEqual(panel(), ["Connected.", true, false, false]);

  // an answer from Google that cannot be read is shown as the error it is, and the link itself is still good
  google({ list: () => new Response("<html><body>502 Bad Gateway</body></html>", { status: 200 }) });
  assert.deepEqual(await pressSync(), ["banner is-on err", "Google Calendar returned an answer that could not be read. Nothing was changed; try again."]);
  assert.deepEqual(panel(), ["Connected.", true, false, false]);

  // the customer withdrew access at Google: without a reload the tab stops saying "Connected." and offers Connect again
  tick();
  google({ list: () => refused(), token: () => Response.json({ error: "invalid_grant" }, { status: 400 }) });
  assert.deepEqual(await pressSync(), ["banner is-on err", "Google access was revoked or expired. Reconnect Google Calendar."]);
  assert.deepEqual(panel(), ["Google asked us to reconnect. Connect again to resume syncing.", false, true, false], "Connect is shown, Sync now is gone, Disconnect stays");
  assert.equal($("gcal-sync").disabled, false);
});

test("sync is one way: nothing made or changed here is sent to Google, and Google's version of a copy wins", async (t) => {
  const { db, user, tick } = await setup(t);
  const calls = google({ list: () => ({ items: [timed("g1", "2027-01-15T17:00:00Z", "Board meeting")] }) });
  await doSync(db, user);
  const copy = db.rows("SELECT id FROM calendar_events WHERE external_id = 'g1'")[0].id;
  const before = calls.length;

  const mine = await call(calendar.onRequestPost, db, req("/api/calendar", { method: "POST", cookie: user.cookie, body: { title: "Made here", starts_at: "2027-01-16T17:00:00Z", remind_minutes: 30 } }), ENV);
  await call(calendar.onRequestPatch, db, req("/api/calendar", { method: "PATCH", cookie: user.cookie, body: { id: mine.body.event.id, title: "Made here, renamed" } }), ENV);
  const edit = await call(calendar.onRequestPatch, db, req("/api/calendar", { method: "PATCH", cookie: user.cookie, body: { id: copy, title: "My title" } }), ENV);
  assert.equal(edit.status, 409, "a copy is edited in Google, not here");
  assert.equal((await call(calendar.onRequestDelete, db, req(`/api/calendar?id=${copy}`, { method: "DELETE", cookie: user.cookie }), ENV)).status, 200);
  assert.equal(calls.length, before, "no request to Google for any of it");
  assert.equal(calls.every((c) => !c.path.endsWith("/events") || c.search.get("timeMin")), true, "the only calendar request is the read");

  tick();
  await doSync(db, user);
  assert.deepEqual(copies(db, user.id).map((r) => r.title), ["Board meeting"], "the copy deleted here returns while Google still has the event");
  assert.equal(db.rows("SELECT title FROM calendar_events WHERE id = ?", mine.body.event.id)[0].title, "Made here, renamed", "and the local event is untouched by sync");
  tick();
  const again = await doSync(db, user);
  assert.equal(again.body.synced, 1);
  assert.equal(copies(db, user.id).length, 1, "syncing again makes no duplicate");
});
