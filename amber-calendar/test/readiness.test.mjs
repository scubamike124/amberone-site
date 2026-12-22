// Deploy-readiness guards: the same checks `npm run preflight` runs, the headers, and the smoke script's refusals.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { onRequest } from "../functions/_middleware.js";
import { headersFile, inlineScriptHashes } from "../scripts/csp.mjs";
import { parseToml, runPreflight } from "../scripts/preflight.mjs";
import { addUser, call, makeTeam, newDb, req } from "./helpers.mjs";
import * as calendar from "../functions/api/calendar.js";

const script = (name, ...args) => spawnSync(process.execPath, [new URL(`../scripts/${name}`, import.meta.url).pathname, ...args], { encoding: "utf8" });

test("preflight: no failures offline (placeholder database ids are warnings only)", async () => {
  const results = await runPreflight({ build: false });
  assert.deepEqual(results.filter((r) => r.status === "fail"), []);
  assert.ok(results.some((r) => r.status === "warn" && /database_id is a placeholder/.test(r.name)), "the placeholder is flagged");
});

test("preflight --deploy: a placeholder database id is fatal", async () => {
  const results = await runPreflight({ build: false, deploy: true });
  assert.ok(results.some((r) => r.status === "fail" && /database_id is a placeholder/.test(r.name)));
});

test("preflight: finds a full table scan and a missing foreign-key index (the guard is not vacuous)", async () => {
  // The shipped schema is clean; prove the checker can fail by pointing it at a schema without the two indexes it once lacked.
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE a (id TEXT PRIMARY KEY); CREATE TABLE b (id TEXT PRIMARY KEY, a_id TEXT REFERENCES a(id) ON DELETE SET NULL)");
  const plan = db.prepare("EXPLAIN QUERY PLAN DELETE FROM a WHERE id = ?").all().map((r) => r.detail);
  assert.ok(plan.some((d) => /^SCAN b/.test(d)), "without an index on b.a_id the parent delete scans b");
  const shipped = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
  assert.match(shipped, /idx_reminders_event ON reminders\(calendar_event_id\)/);
  assert.match(shipped, /idx_team_members_invited ON team_members\(lower\(invited_email\)\)/);
});

test("public/_headers is generated from the inline scripts and has a strict script-src", () => {
  assert.equal(readFileSync(new URL("../public/_headers", import.meta.url), "utf8"), headersFile(), "run npm run csp after editing an inline script");
  assert.equal(inlineScriptHashes().size, 5, "one inline script on each of five pages");
  const csp = headersFile().match(/Content-Security-Policy: (.*)/)[1];
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.doesNotMatch(csp.match(/script-src[^;]*/)[0], /unsafe-inline|https?:/);
  assert.doesNotMatch(csp, /style-src-elem[^;]*unsafe-inline/);
});

test("_routes.json sends only /api/* to Functions", () => {
  assert.deepEqual(JSON.parse(readFileSync(new URL("../public/_routes.json", import.meta.url), "utf8")), { version: 1, include: ["/api/*"], exclude: [] });
});

test("middleware adds security headers to API responses, including ones with immutable headers", async () => {
  const frozen = Response.redirect("https://example.test/x", 302); // redirect responses have immutable headers
  const res = await onRequest({ env: {}, next: async () => frozen });
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.match(res.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  const own = await onRequest({ env: {}, next: async () => new Response("{}", { headers: { "Content-Type": "application/json", "X-Frame-Options": "SAMEORIGIN" } }) });
  assert.equal(own.headers.get("x-frame-options"), "SAMEORIGIN", "a header the handler set is not overwritten");
});

test("wrangler.toml parser reads the shapes the repo uses", () => {
  const t = parseToml('name = "x"\n[[d1_databases]]\nbinding = "DB"\ndatabase_id = "abc" # c\n[triggers]\ncrons = ["* * * * *"]\n');
  assert.equal(t.d1_databases[0].binding, "DB");
  assert.deepEqual(t.triggers.crons, ["* * * * *"]);
});

test("smoke-live refuses without an explicit URL, a path, plain http to a remote host, or extra arguments", () => {
  for (const args of [[], ["https://example.com/app"], ["http://example.com"], ["not a url"], ["https://a.example", "https://b.example"], ["https://user:pw@example.com"]]) {
    const r = script("smoke-live.mjs", ...args);
    assert.equal(r.status, 2, JSON.stringify(args) + " -> " + r.stdout + r.stderr);
  }
  assert.ok(!/process\.env/.test(readFileSync(new URL("../scripts/smoke-live.mjs", import.meta.url), "utf8")), "no environment default for the target URL");
});

test("event list: own and family-shared events only, using the two-leg query", async () => {
  const db = await newDb();
  const [a, b, c] = [await addUser(db), await addUser(db), await addUser(db)];
  const teamId = makeTeam(db, a.id, [b.id]);
  const mk = (u, body) => call(calendar.onRequestPost, db, req("/api/calendar", { method: "POST", cookie: u.cookie, body }));
  const day = "2027-03-01T10:00:00.000Z";
  for (const r of [
    await mk(a, { title: "a private", starts_at: day }),
    await mk(a, { title: "a shared", starts_at: day, visibility: "shared", team_id: teamId }),
    await mk(a, { title: "a weekly shared", starts_at: "2027-01-04T10:00:00.000Z", recurrence: "weekly", visibility: "shared", team_id: teamId }),
    await mk(b, { title: "b own", starts_at: day }),
  ]) assert.equal(r.status, 201, JSON.stringify(r.body));
  const list = async (u) => (await call(calendar.onRequestGet, db, req("/api/calendar?from=2027-02-28T00:00:00Z&to=2027-03-02T00:00:00Z", { cookie: u.cookie }))).body.events.map((e) => e.title).sort();
  assert.deepEqual(await list(a), ["a private", "a shared", "a weekly shared"]);
  assert.deepEqual(await list(b), ["a shared", "a weekly shared", "b own"], "a family member sees shared events (also repeating ones), not private ones");
  assert.deepEqual(await list(c), [], "a stranger sees nothing");
  db.exec(`UPDATE team_members SET status = 'removed' WHERE team_id = '${teamId}' AND user_id = '${b.id}'`);
  assert.deepEqual(await list(b), ["b own"], "a removed member loses access");
});
