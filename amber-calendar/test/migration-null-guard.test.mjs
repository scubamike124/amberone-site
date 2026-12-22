// Local `wrangler d1 execute --local --json` (3.114.15) writes SQL NULL as the text "null"; the migration must refuse such an export.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ExportNullStringError, NULLABLE_NON_TEXT_COLUMNS, assertNoNullStrings, rowsFromExport } from "../scripts/lib/migrate.mjs";

const CLI = new URL("../scripts/migrate-from-amberone.mjs", import.meta.url).pathname;
const ts = "2026-11-01T00:00:00.000Z";
const user = { id: "u_ann", email: "ann@example.test", name: "Ann", created_at: ts, updated_at: ts };
const event = (extra = {}) => ({ id: "e1", user_id: "u_ann", title: "Soccer", description: null, location: null, starts_at: "2027-01-10T18:00:00.000Z", ends_at: null, all_day: 0, recurrence: null, attendees: null, visibility: "private", team_id: null, external_id: null, external_source: null, created_at: ts, updated_at: ts, ...extra });
const wrangler = (results) => [{ results, success: true, meta: {} }];

function runPlan(tables) {
  const dir = mkdtempSync(path.join(tmpdir(), "nullguard-"));
  try {
    mkdirSync(path.join(dir, "export"));
    for (const [t, rows] of Object.entries(tables)) writeFileSync(path.join(dir, "export", `${t}.json`), JSON.stringify(wrangler(rows)));
    writeFileSync(path.join(dir, "ids.txt"), "u_ann\n");
    const res = spawnSync(process.execPath, [CLI, "plan", "--export", path.join(dir, "export"), "--users", path.join(dir, "ids.txt"), "--out", path.join(dir, "out")], { encoding: "utf8" });
    return { ...res, wrote: existsSync(path.join(dir, "out", "import.sql")) ? readFileSync(path.join(dir, "out", "import.sql"), "utf8") : null };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("real JSON nulls (remote D1) are accepted and import as NULL", () => {
  const res = runPlan({ users: [user], calendar_events: [event()] });
  assert.equal(res.status, 0, res.stderr);
  assert.ok(res.wrote.includes("INSERT"), "import.sql written");
  assert.ok(!/'null'/.test(res.wrote), "no literal 'null' text in the import");
});

test("an export with the text \"null\" in nullable non-text columns is rejected with a clear message and nothing is written", () => {
  const res = runPlan({ users: [user], calendar_events: [event({ recurrence: "null", attendees: "null", external_source: "null", ends_at: "null" })] });
  assert.equal(res.status, 1);
  assert.equal(res.wrote, null, "no import.sql for a rejected export");
  for (const col of ["recurrence", "attendees", "external_source", "ends_at"]) assert.ok(res.stderr.includes(`calendar_events.${col}`), `names ${col}: ${res.stderr}`);
  assert.match(res.stderr, /local `wrangler d1 execute --local --json`/);
  assert.match(res.stderr, /--remote/);
  assert.match(res.stderr, /e1/, "names an example row id");
});

test("a reminders export is guarded too, and so is verify's target export", () => {
  assert.throws(() => rowsFromExport(wrangler([{ id: "r1", due_at: "2027-01-01T00:00:00.000Z", sent_at: "null" }]), { table: "reminders" }), ExportNullStringError);
  assert.throws(() => rowsFromExport([{ id: "tm1", user_id: "null", invited_email: "a@b.test" }], { table: "team_members" }), /team_members\.user_id/);
});

test("free-text columns may genuinely hold \"null\", and only the exact string is rejected", () => {
  assert.doesNotThrow(() => rowsFromExport([event({ title: "null", description: "null", location: "null", recurrence: "nullable", external_id: "null-1" })], { table: "calendar_events" }));
  assert.doesNotThrow(() => rowsFromExport([{ id: "r1", title: "null", body: "null", due_at: null }], { table: "reminders" }));
  assert.throws(() => assertNoNullStrings("calendar_events", [event({ recurrence: "null" })]));
  assert.doesNotThrow(() => assertNoNullStrings("calendar_events", [event({ recurrence: "NULL" })]), "only the exact lowercase text wrapped by the local wrangler");
});

test("every guarded column exists in the schema and is nullable", () => {
  const sql = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
  for (const [table, cols] of Object.entries(NULLABLE_NON_TEXT_COLUMNS)) {
    const body = sql.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\(([\\s\\S]*?)\\n\\);`))?.[1];
    assert.ok(body, `${table} in schema.sql`);
    for (const col of cols) {
      const line = body.split("\n").map((l) => l.trim()).find((l) => l.startsWith(`${col} `));
      assert.ok(line, `${table}.${col} exists`);
      assert.ok(!/NOT NULL|PRIMARY KEY/.test(line), `${table}.${col} is nullable: ${line}`);
    }
  }
});
