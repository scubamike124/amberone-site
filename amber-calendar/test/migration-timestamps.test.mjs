import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { buildMigration, verifyAgainstTarget } from "../scripts/lib/migrate.mjs";
import { canonicalInstant, normalizeLegacyTimestamp, normalizeUntil } from "../functions/_lib/timestamps.js";
import { toIsoInstant } from "../functions/_lib/events.js";
import { sha256Hex } from "../functions/_lib/core.js";
import * as cron from "../functions/api/cron/reminders.js";
import { call, newDb, req, TestD1 } from "./helpers.mjs";

const HAVE_AMBERONE = existsSync(new URL("../../functions/_lib/core.js", import.meta.url));
const TABLES = ["users", "calendar_events", "reminders", "teams", "team_members", "connected_accounts"];
const exportAll = (db) => Object.fromEntries(TABLES.map((t) => [t, db.rows(`SELECT * FROM ${t}`)]));
const LA = "America/Los_Angeles";

/**
 * AmberOne's real schema (its own ensureSchema). AmberOne's calendar_events has no timezone or recurrence_until column,
 * so the fixture adds them the way a later export would carry them, to cover "naive time in the event's own timezone".
 */
async function amberOneDb() {
  const core = await import("../../functions/_lib/core.js");
  const db = new TestD1();
  core.ensureSchema._done = false;
  await core.ensureSchema(db);
  db.exec("ALTER TABLE calendar_events ADD COLUMN timezone TEXT");
  db.exec("ALTER TABLE calendar_events ADD COLUMN recurrence_until TEXT");
  const ts = "2026-11-01T00:00:00.000Z";
  db.exec(`INSERT INTO users (id,email,name,password_hash,password_salt,plan_slug,subscription_status,created_at,updated_at) VALUES ('u1','u1@example.test','One','H','S','family_5','active','${ts}','${ts}')`);
  const ev = (id, starts_at, extra = {}) =>
    db.prepare("INSERT INTO calendar_events (id,user_id,title,starts_at,ends_at,all_day,recurrence,recurrence_until,timezone,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
      .bind(id, "u1", `title ${id}`, starts_at, extra.ends_at ?? null, extra.all_day ?? 0, extra.recurrence ?? null, extra.until ?? null, extra.timezone ?? null, extra.created_at ?? ts, ts).run();
  ev("ev_offset", "2027-01-10T23:30:00-08:00", { ends_at: "2027-01-11T00:30:00-08:00" }); // 2027-01-11T07:30Z
  ev("ev_z", "2027-01-12T18:00:00Z", { ends_at: "2027-01-12T19:00:00.000Z" });
  ev("ev_naive_tz", "2027-01-13 09:00:00", { ends_at: "2027-01-13T10:00:00", timezone: LA }); // 17:00Z / 18:00Z
  ev("ev_naive_utc", "2027-01-14T09:00:00"); // no timezone: UTC assumed and flagged
  ev("ev_date", "2027-02-02", { ends_at: "2027-02-03" }); // all day
  ev("ev_gap", "2027-03-14T02:30:00", { timezone: LA }); // spring-forward gap: 02:30 does not exist
  ev("ev_overlap", "2027-11-07T01:30:00", { timezone: LA }); // fall-back: 01:30 happens twice
  ev("ev_until", "2027-01-15T09:00:00-08:00", { recurrence: "weekly", until: "2027-02-05", timezone: LA });
  ev("ev_bad", "next tuesday-ish", { ends_at: "soon" });
  ev("ev_impossible", "2027-02-30T10:00:00Z");
  ev("ev_badbook", "2027-01-20T10:00:00Z", { created_at: "yesterday" });
  const rem = (id, due_at, event = null, sent_at = null) =>
    db.prepare("INSERT INTO reminders (id,user_id,title,body,due_at,status,channel,notify_email,calendar_event_id,sent_at,created_at,updated_at) VALUES (?,?,?,?,?,'pending','app',NULL,?,?,?,?)")
      .bind(id, "u1", `rem ${id}`, null, due_at, event, sent_at, ts, ts).run();
  rem("r_offset", "2020-01-02T01:00:00+14:00"); // 2020-01-01T11:00Z, long past
  rem("r_naive_event_tz", "2027-01-13 08:30:00", "ev_naive_tz"); // 08:30 LA = 16:30Z
  rem("r_naive_utc", "2027-01-14T08:00:00");
  rem("r_date", "2027-02-01");
  rem("r_bad", "tomorrow morning");
  rem("r_sent_offset", "2020-01-01T00:00:00Z", null, "2020-01-01T00:00:05-05:00");
  return db;
}

const plan = async (opts = {}) => {
  const src = await amberOneDb();
  const before = JSON.stringify(exportAll(src));
  const out = buildMigration(exportAll(src), ["u1"], { now: "2026-12-22T00:00:00.000Z", ...opts });
  assert.equal(JSON.stringify(exportAll(src)), before, "plan never writes to AmberOne");
  const target = await newDb();
  target.exec(out.sql);
  return { src, before, ...out, target, t: exportAll(target) };
};
const byId = (rows) => Object.fromEntries(rows.map((r) => [r.id, r]));
const iso = (s) => new Date(s).toISOString();

// ---------------------------------------------------------------------------------------------------------------------
// the shared helper
// ---------------------------------------------------------------------------------------------------------------------

test("helper: every spelling of a time normalises to one canonical UTC instant, never throws, and never uses the machine's zone", () => {
  const n = (raw, opts) => normalizeLegacyTimestamp(raw, opts);
  assert.deepEqual(n("2027-01-10T10:00:00-08:00"), { iso: "2027-01-10T18:00:00.000Z", kind: "instant" });
  assert.deepEqual(n("2027-01-10 10:00:00-08:00"), { iso: "2027-01-10T18:00:00.000Z", kind: "instant" });
  assert.deepEqual(n("2027-01-10T10:00:00-0800"), { iso: "2027-01-10T18:00:00.000Z", kind: "instant" });
  assert.deepEqual(n("2027-01-10T10:00-08"), { iso: "2027-01-10T18:00:00.000Z", kind: "instant" });
  assert.deepEqual(n("2027-01-10T10:00:00+05:30"), { iso: "2027-01-10T04:30:00.000Z", kind: "instant" });
  assert.deepEqual(n("2027-01-10T18:00:00Z"), { iso: "2027-01-10T18:00:00.000Z", kind: "instant" });
  assert.deepEqual(n("2027-01-10T18:00:00.5z"), { iso: "2027-01-10T18:00:00.500Z", kind: "instant" });
  assert.deepEqual(n("Mon, 10 Jan 2027 18:00:00 GMT"), { iso: "2027-01-10T18:00:00.000Z", kind: "instant" });
  assert.deepEqual(n("2027-01-10T09:00:00", { timeZone: LA }), { iso: "2027-01-10T17:00:00.000Z", kind: "naive_tz" });
  assert.deepEqual(n("2027-07-10 09:00", { timeZone: LA }), { iso: "2027-07-10T16:00:00.000Z", kind: "naive_tz" }, "daylight time");
  assert.deepEqual(n("2027-01-10T09:00:00"), { iso: "2027-01-10T09:00:00.000Z", kind: "naive_utc" });
  assert.deepEqual(n("2027-01-10T09:00:00", { timeZone: "Not/AZone" }), { iso: "2027-01-10T09:00:00.000Z", kind: "naive_utc" }, "an unusable zone is no zone");
  assert.deepEqual(n("2027-02-02"), { iso: "2027-02-02T00:00:00.000Z", kind: "date" });
  assert.deepEqual(n("2028-02-29"), { iso: "2028-02-29T00:00:00.000Z", kind: "date" });
  assert.deepEqual(n("2027-03-14T02:30:00", { timeZone: LA }), { iso: "2027-03-14T10:30:00.000Z", kind: "naive_tz" }, "spring-forward gap resolves forward to 03:30 PDT");
  assert.deepEqual(n("2027-11-07T01:30:00", { timeZone: LA }), { iso: "2027-11-07T08:30:00.000Z", kind: "naive_tz" }, "fall-back overlap resolves to the first 01:30 (PDT)");
  assert.deepEqual(n("2027-02-03", { timeZone: LA, dateOnly: "end_of_day" }), { iso: "2027-02-04T07:59:59.999Z", kind: "date" });
  for (const bad of ["", "   ", null, undefined]) assert.equal(n(bad).kind, "empty");
  for (const bad of ["soon", "2027-02-30", "2027-02-30T10:00:00Z", "2027-13-01", "2027-01-10T24:00:00Z", "2027-01-10T10:61:00", "10/01/2027", "Mon, 10 Jan 2027 18:00:00", 1799604000000, {}, "2027-01-10T10:00:00+99:00"]) {
    assert.deepEqual(n(bad), { iso: null, kind: "invalid" }, String(bad));
  }
});

test("helper: it is the product's own write rule, not a copy of it", () => {
  // events.js builds toIsoInstant on canonicalInstant, and normalizeUntil lives in the same module the migration imports
  for (const v of ["2027-01-10T10:00:00-08:00", "2027-01-10T18:00:00Z", "2027-01-10T18:00:00.123Z"]) {
    assert.equal(toIsoInstant(v), canonicalInstant(v));
    assert.equal(normalizeLegacyTimestamp(v).iso, toIsoInstant(v));
  }
  assert.equal(normalizeLegacyTimestamp("2027-03-03", { timeZone: LA, dateOnly: "end_of_day" }).iso, normalizeUntil("2027-03-03", LA));
  const migrate = readFileSync(new URL("../scripts/lib/migrate.mjs", import.meta.url), "utf8");
  assert.match(migrate, /from "\.\.\/\.\.\/functions\/_lib\/timestamps\.js"/);
  assert.ok(!/Date\.parse|new Date\(/.test(migrate.replace(/now = new Date\(\)\.toISOString\(\)/, "")), "the migration has no timestamp parsing of its own");
});

// ---------------------------------------------------------------------------------------------------------------------
// migration of AmberOne's real schema
// ---------------------------------------------------------------------------------------------------------------------

test("migrated events: offset, Z, naive with timezone, naive without, date-only, DST edges, invalid", { skip: !HAVE_AMBERONE }, async () => {
  const { t } = await plan();
  const e = byId(t.calendar_events);
  const row = (id) => [e[id].starts_at, e[id].ends_at, e[id].all_day];
  assert.deepEqual(row("ev_offset"), ["2027-01-11T07:30:00.000Z", "2027-01-11T08:30:00.000Z", 0]);
  assert.deepEqual(row("ev_z"), ["2027-01-12T18:00:00.000Z", "2027-01-12T19:00:00.000Z", 0]);
  assert.deepEqual(row("ev_naive_tz"), ["2027-01-13T17:00:00.000Z", "2027-01-13T18:00:00.000Z", 0], "read in the event's own timezone");
  assert.deepEqual(row("ev_naive_utc"), ["2027-01-14T09:00:00.000Z", null, 0], "no timezone: UTC");
  assert.deepEqual(row("ev_date"), ["2027-02-02T00:00:00.000Z", "2027-02-03T00:00:00.000Z", 1], "date-only: UTC midnight and all_day, like the Google sync");
  assert.equal(e.ev_gap.starts_at, "2027-03-14T10:30:00.000Z");
  assert.equal(e.ev_overlap.starts_at, "2027-11-07T08:30:00.000Z");
  assert.equal(e.ev_until.recurrence_until, "2027-02-06T07:59:59.999Z", "date-only repeat end is the last millisecond of that day in the event's zone");
  for (const id of Object.keys(e)) for (const col of ["starts_at", "ends_at", "recurrence_until", "created_at", "updated_at"]) {
    const v = e[id][col];
    if (v !== null && !(id === "ev_badbook" && col === "created_at")) assert.match(v, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/, `${id}.${col} = ${v}`);
  }
});

test("unparseable values never drop the row: canonical column is NULL, the original is kept, and the plan lists it", { skip: !HAVE_AMBERONE }, async () => {
  const { t, report, sql } = await plan();
  const e = byId(t.calendar_events);
  assert.equal(t.calendar_events.length, 11, "every AmberOne event is still there");
  assert.equal(e.ev_bad.starts_at, null);
  assert.equal(e.ev_bad.ends_at, null);
  assert.equal(e.ev_impossible.starts_at, null);
  assert.equal(byId(t.reminders).r_bad.due_at, null);
  assert.equal(e.ev_badbook.created_at, "yesterday", "a NOT NULL bookkeeping column keeps its original text rather than being invented");
  assert.deepEqual(JSON.parse(e.ev_bad.legacy_values_json).raw, { starts_at: "next tuesday-ish", ends_at: "soon", created_at: "2026-11-01T00:00:00.000Z", updated_at: "2026-11-01T00:00:00.000Z" });
  const listed = report.time_issues.unparseable.map((i) => `${i.table}.${i.id}.${i.column}`).sort();
  assert.deepEqual(listed, ["calendar_events.ev_bad.ends_at", "calendar_events.ev_bad.starts_at", "calendar_events.ev_badbook.created_at", "calendar_events.ev_impossible.starts_at", "reminders.r_bad.due_at"]);
  assert.deepEqual(report.time_issues.naive_assumed_utc.map((i) => `${i.table}.${i.id}.${i.column}`).sort(), ["calendar_events.ev_naive_utc.starts_at", "reminders.r_naive_utc.due_at"]);
  assert.equal(report.time_issues.counts.unparseable, 5);
  assert.equal(report.time_issues.counts.naive_assumed_utc, 2);
  assert.equal(report.time_issues.counts.all_day_set, 1, "only the date-only event; a date-only reminder has no all-day flag");
  assert.ok(sql.includes("INSERT INTO calendar_events") && sql.includes("next tuesday-ish"), "the original text travels in legacy_values_json");
});

test("every original value is preserved in legacy_values_json", { skip: !HAVE_AMBERONE }, async () => {
  const { t } = await plan();
  const legacy = (id) => JSON.parse(byId(t.calendar_events)[id].legacy_values_json);
  assert.equal(legacy("ev_offset").raw.starts_at, "2027-01-10T23:30:00-08:00");
  assert.equal(legacy("ev_offset").raw.ends_at, "2027-01-11T00:30:00-08:00");
  assert.equal(legacy("ev_naive_tz").raw.starts_at, "2027-01-13 09:00:00");
  assert.equal(legacy("ev_until").raw.recurrence_until, "2027-02-05");
  assert.ok(legacy("ev_naive_utc").flags.includes("naive_assumed_utc:starts_at"));
  assert.ok(legacy("ev_date").flags.includes("all_day_set:all_day"));
  const rem = byId(t.reminders);
  assert.equal(JSON.parse(rem.r_offset.legacy_values_json).raw.due_at, "2020-01-02T01:00:00+14:00");
  assert.equal(JSON.parse(rem.r_sent_offset.legacy_values_json).raw.sent_at, "2020-01-01T00:00:05-05:00");
  assert.equal(rem.r_sent_offset.sent_at, "2020-01-01T05:00:05.000Z");
  // a reminder with a linked event reads a naive time in that event's zone; one without a zone assumes UTC
  assert.equal(rem.r_naive_event_tz.due_at, "2027-01-13T16:30:00.000Z");
  assert.equal(rem.r_naive_utc.due_at, "2027-01-14T08:00:00.000Z");
  assert.equal(rem.r_date.due_at, "2027-02-01T00:00:00.000Z");
});

test("the string-compared window and reminder queries now find migrated rows (they missed them before)", { skip: !HAVE_AMBERONE }, async () => {
  const { target } = await plan();
  const u1 = { id: "u1" };
  const win = await (await import("../functions/_lib/events.js")).listEvents(target, u1, { from: "2027-01-11T00:00:00Z", to: "2027-01-11T12:00:00Z" });
  assert.deepEqual(win.events.map((x) => x.id), ["ev_offset"], "23:30 in -08:00 is 07:30Z on the 11th; raw text sorted before the window");
  // the exact SQL the cron and the API use, with a fixed "now"
  const due = target.rows("SELECT id FROM reminders WHERE status = 'pending' AND due_at <= ? ORDER BY due_at ASC", "2027-01-13T17:00:00.000Z").map((r) => r.id);
  assert.deepEqual(due, ["r_sent_offset", "r_offset", "r_naive_event_tz"]);
  // the real cron: the offset reminder (long past) is delivered, the unparseable one stays pending without breaking the run
  const env = { CRON_SECRET_HASH: await sha256Hex("k") };
  const run = await call(cron.onRequestPost, target, req("/api/cron/reminders", { method: "POST", headers: { "X-Cron-Secret": "k" } }), env);
  assert.equal(run.status, 200);
  const status = Object.fromEntries(target.rows("SELECT id, status FROM reminders").map((r) => [r.id, r.status]));
  assert.equal(status.r_offset, "sent");
  assert.equal(status.r_bad, "pending");
});

test("a NULL start/due never reaches the API's window or the cron, and the owner can repair the row", { skip: !HAVE_AMBERONE }, async () => {
  const { target } = await plan();
  const listed = await (await import("../functions/_lib/events.js")).listEvents(target, { id: "u1" }, { from: "2020-01-01T00:00:00Z", to: "2030-01-01T00:00:00Z", limit: 500 });
  assert.ok(!listed.events.some((x) => x.id === "ev_bad" || x.id === "ev_impossible"));
  assert.equal(target.rows("SELECT id FROM calendar_events WHERE id = 'ev_bad'").length, 1, "but the row exists to be found and fixed");
});

// ---------------------------------------------------------------------------------------------------------------------
// verify
// ---------------------------------------------------------------------------------------------------------------------

test("verify compares normalised instants, reports unparseable and naive-assumed counts, and passes on a faithful copy", { skip: !HAVE_AMBERONE }, async () => {
  const { report, t } = await plan();
  const v = verifyAgainstTarget(report, t);
  assert.deepEqual(v.problems, []);
  assert.equal(v.ok, true);
  assert.equal(v.time.counts.unparseable, 5);
  assert.equal(v.time.counts.naive_assumed_utc, 2);
  assert.deepEqual(v.time.unparseable.map((i) => i.id).sort(), ["ev_bad", "ev_bad", "ev_badbook", "ev_impossible", "r_bad"]);
  assert.deepEqual(v.time.naive_assumed_utc.map((i) => i.id).sort(), ["ev_naive_utc", "r_naive_utc"]);
});

test("verify catches a copy that kept a raw offset string, a shifted instant, or lost its originals", { skip: !HAVE_AMBERONE }, async () => {
  const { report, target } = await plan();
  const check = () => verifyAgainstTarget(report, exportAll(target));

  target.exec("UPDATE calendar_events SET starts_at = '2027-01-10T23:30:00-08:00' WHERE id = 'ev_offset'"); // raw copy, the old bug
  let v = check();
  assert.equal(v.ok, false);
  assert.ok(v.problems.some((p) => /ev_offset\.starts_at: stored "2027-01-10T23:30:00-08:00" but the original .* normalises to "2027-01-11T07:30:00.000Z"/.test(p)), v.problems.join("\n"));
  assert.ok(v.problems.some((p) => /not a canonical UTC instant/.test(p)));

  target.exec("UPDATE calendar_events SET starts_at = '2027-01-11T07:30:00.000Z' WHERE id = 'ev_offset'");
  assert.deepEqual(check().problems, []);

  target.exec("UPDATE calendar_events SET starts_at = '2027-01-11T08:30:00.000Z' WHERE id = 'ev_offset'"); // valid text, wrong instant
  v = check();
  assert.ok(v.problems.some((p) => /ev_offset\.starts_at/.test(p)) && v.problems.some((p) => /checksum differs/.test(p)));

  target.exec("UPDATE calendar_events SET starts_at = '2027-01-11T07:30:00.000Z' WHERE id = 'ev_offset'");
  target.exec("UPDATE reminders SET legacy_values_json = NULL WHERE id = 'r_offset'");
  assert.ok(check().problems.some((p) => /r_offset: legacy_values_json missing/.test(p)));
});

test("verify notices an unparseable value that was silently repaired or a naive value that lost its flag", { skip: !HAVE_AMBERONE }, async () => {
  const { report, target } = await plan();
  // someone "fixes" the NULL by hand: stored value no longer equals what the original parses to
  target.exec("UPDATE reminders SET due_at = '2027-01-01T00:00:00.000Z' WHERE id = 'r_bad'");
  const v = verifyAgainstTarget(report, exportAll(target));
  assert.ok(v.problems.some((p) => /r_bad\.due_at/.test(p)));
  // the plan's counts are part of the contract
  const lie = structuredClone(report);
  lie.time_issues.unparseable = lie.time_issues.unparseable.filter((i) => i.id !== "ev_impossible");
  const t2 = await plan();
  const v2 = verifyAgainstTarget(lie, t2.t);
  assert.ok(v2.problems.some((p) => /plan reported 4 unparseable value\(s\).*verify recomputed 5/.test(p)), v2.problems.join("\n"));
});

test("verify and plan are read-only against AmberOne", { skip: !HAVE_AMBERONE }, async () => {
  const { src, before, report, t } = await plan();
  verifyAgainstTarget(report, t);
  assert.equal(JSON.stringify(exportAll(src)), before);
  const script = readFileSync(new URL("../scripts/lib/migrate.mjs", import.meta.url), "utf8") + readFileSync(new URL("../scripts/migrate-from-amberone.mjs", import.meta.url), "utf8");
  assert.ok(!/\b(DELETE FROM|UPDATE \w+ SET|DROP TABLE|fetch\(|wrangler|execSync|spawn)/.test(script.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "")), "no code path that could write to or delete from AmberOne");
});

test("migration is deterministic: the machine's time zone changes nothing", { skip: !HAVE_AMBERONE }, async () => {
  const a = await plan();
  const prev = process.env.TZ;
  try {
    process.env.TZ = "Pacific/Kiritimati";
    const b = await plan();
    assert.equal(JSON.stringify(b.t.calendar_events), JSON.stringify(a.t.calendar_events));
    assert.equal(JSON.stringify(b.t.reminders), JSON.stringify(a.t.reminders));
  } finally {
    if (prev === undefined) delete process.env.TZ;
    else process.env.TZ = prev;
  }
});
