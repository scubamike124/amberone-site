#!/usr/bin/env node
/**
 * Migration rehearsal, all local, no network and no credentials. Seeds a throwaway AmberOne-shaped database (offset, Z,
 * naive, date-only, impossible and junk times, a family, a Google link with tokens), then does exactly what
 * docs/EXTRACTION-PLAN.md section 4 says: export with explicit column lists, `plan`, import into a FRESH local D1 with the
 * real wrangler (`d1 execute --local --persist-to`), export the target and `verify`. It also proves the guards bite:
 * a local-style export ("null" text) is refused, and a tampered target fails verify.
 *
 *   node scripts/rehearse-migration.mjs [--keep]      prints a JSON summary; exit 0 only if every expectation held
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "scripts", "migrate-from-amberone.mjs");
const WRANGLER = path.join(ROOT, "node_modules", ".bin", "wrangler");
const TABLES = ["users", "calendar_events", "reminders", "teams", "team_members", "connected_accounts"];
const LA = "America/Los_Angeles";
const ts = "2026-11-01T00:00:00.000Z";

const work = mkdtempSync(path.join(tmpdir(), "ac-rehearsal-"));
const problems = [];
const expect = (ok, what) => { if (!ok) problems.push(what); };
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { cwd: ROOT, encoding: "utf8", env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" }, ...opts });
const wrap = (rows) => [{ results: rows, success: true, meta: {} }]; // shape of `wrangler d1 execute --remote --json`

try {
  // 1. A throwaway AmberOne-shaped source ----------------------------------------------------------------------------------
  const src = new DatabaseSync(":memory:");
  src.exec(readFileSync(path.join(ROOT, "test/fixtures/amberone-schema.sql"), "utf8"));
  src.exec("ALTER TABLE calendar_events ADD COLUMN timezone TEXT; ALTER TABLE calendar_events ADD COLUMN recurrence_until TEXT");
  const user = (id, email) => src.prepare("INSERT INTO users (id,email,name,password_hash,password_salt,plan_slug,subscription_status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)").run(id, email, id, "HASH", "SALT", "family_5", "active", ts, ts);
  user("u1", "u1@example.test"); user("u2", "u2@example.test"); user("u3", "u3@example.test"); user("u4", "outsider@example.test");
  const ev = (id, owner, starts_at, x = {}) => src.prepare("INSERT INTO calendar_events (id,user_id,title,starts_at,ends_at,all_day,recurrence,recurrence_until,timezone,visibility,team_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(id, owner, `title ${id}`, starts_at, x.ends_at ?? null, x.all_day ?? 0, x.recurrence ?? null, x.until ?? null, x.timezone ?? null, x.visibility ?? "private", x.team_id ?? null, ts, ts);
  ev("e_offset", "u1", "2027-01-10T23:30:00-08:00", { ends_at: "2027-01-11T00:30:00-08:00" });
  ev("e_z", "u1", "2027-01-12T18:00:00Z");
  ev("e_naive_tz", "u1", "2027-01-13 09:00:00", { timezone: LA });
  ev("e_naive_utc", "u1", "2027-01-14T09:00:00");
  ev("e_date", "u1", "2027-02-02", { ends_at: "2027-02-03" });
  ev("e_gap", "u1", "2027-03-14T02:30:00", { timezone: LA });
  ev("e_until", "u1", "2027-01-15T09:00:00-08:00", { recurrence: "weekly", until: "2027-02-05", timezone: LA });
  ev("e_junk", "u1", "next tuesday-ish", { ends_at: "soon" });
  ev("e_impossible", "u2", "2027-02-30T10:00:00Z");
  ev("e_family", "u2", "2027-04-01T12:00:00Z", { visibility: "shared", team_id: "t1" });
  ev("e_other", "u4", "2027-01-01T00:00:00Z"); // not opted in: must not move
  const rem = (id, owner, due, event = null) => src.prepare("INSERT INTO reminders (id,user_id,title,due_at,status,channel,calendar_event_id,created_at,updated_at) VALUES (?,?,?,?,'pending','app',?,?,?)").run(id, owner, `rem ${id}`, due, event, ts, ts);
  rem("r_offset", "u1", "2027-01-02T01:00:00+14:00"); rem("r_naive_event_tz", "u1", "2027-01-13 08:30:00", "e_naive_tz"); rem("r_date", "u1", "2027-02-01"); rem("r_junk", "u2", "tomorrow morning");
  src.exec(`INSERT INTO teams (id,owner_user_id,name,created_at,updated_at) VALUES ('t1','u2','Home','${ts}','${ts}')`);
  src.exec(`INSERT INTO team_members (id,team_id,user_id,role,invited_email,status,created_at) VALUES ('m1','t1','u2','owner','u2@example.test','active','${ts}'),('m2','t1','u3','member','','active','${ts}'),('m3','t1','u1','member','u1@example.test','active','${ts}')`);
  src.exec(`INSERT INTO connected_accounts (id,user_id,provider,toolkit,status,composio_connected_account_id,metadata_json,created_at,updated_at) VALUES ('c1','u1','google','googlecalendar','connected','comp_1','{"google_email":"u1@gmail.test","access_token":"AT-SECRET","refresh_token":"RT-SECRET"}','${ts}','${ts}')`);

  // 2. Export as docs/EXTRACTION-PLAN.md says: explicit columns for users and connected accounts --------------------------
  const all = (sql) => src.prepare(sql).all().map((r) => ({ ...r }));
  const exportRows = {
    users: all("SELECT id, email, name, created_at, updated_at FROM users WHERE id IN ('u1','u2')"),
    calendar_events: all("SELECT * FROM calendar_events WHERE user_id IN ('u1','u2')"),
    reminders: all("SELECT * FROM reminders WHERE user_id IN ('u1','u2')"),
    teams: all("SELECT id, owner_user_id, name, created_at, updated_at FROM teams WHERE id IN (SELECT team_id FROM team_members WHERE user_id IN ('u1','u2') AND status='active') OR owner_user_id IN ('u1','u2')"),
    team_members: all("SELECT id, team_id, user_id, role, invited_email, status, created_at FROM team_members WHERE team_id IN ('t1')"),
    connected_accounts: all("SELECT id, user_id, provider, toolkit, status, created_at, updated_at, json_object('google_email', json_extract(metadata_json, '$.google_email')) AS metadata_json FROM connected_accounts WHERE toolkit = 'googlecalendar' AND user_id IN ('u1','u2')"),
  };
  // u3 is in the family but did not opt in; the plan needs their address to make a pending invitation
  exportRows.users.push(...all("SELECT id, email FROM users WHERE id = 'u3'").map((r) => ({ ...r, name: "", created_at: ts, updated_at: ts })));
  const exp = path.join(work, "export"), local = path.join(work, "export-local-style"), out = path.join(work, "out"), tgt = path.join(work, "target");
  for (const d of [exp, local, tgt]) mkdirSync(d);
  for (const t of TABLES) {
    writeFileSync(path.join(exp, `${t}.json`), JSON.stringify(wrap(exportRows[t])));
    // what `wrangler d1 execute --local --json` would have written: every SQL NULL as the text "null"
    writeFileSync(path.join(local, `${t}.json`), JSON.stringify(wrap(exportRows[t].map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v === null ? "null" : v]))))));
  }
  writeFileSync(path.join(work, "ids.txt"), "u1\nu2\n");
  const secretLeak = JSON.stringify(exportRows).match(/SECRET|HASH|SALT|comp_1/);
  expect(!secretLeak, "export contains a password hash, token or Composio id");

  // 3. The NULL guard refuses a local-style export ------------------------------------------------------------------------
  const guard = run(process.execPath, [CLI, "plan", "--export", local, "--users", path.join(work, "ids.txt"), "--out", path.join(work, "out-rejected")]);
  expect(guard.status === 1 && !existsSync(path.join(work, "out-rejected", "import.sql")), `NULL guard did not refuse the local-style export (exit ${guard.status})`);
  const guardNamed = (guard.stderr.match(/calendar_events\.\w+/g) || []).length > 0;
  expect(guardNamed, "NULL guard message does not name table.column");

  // 4. Plan ----------------------------------------------------------------------------------------------------------------
  const plan = run(process.execPath, [CLI, "plan", "--export", exp, "--users", path.join(work, "ids.txt"), "--out", out]);
  expect(plan.status === 0, `plan failed: ${plan.stderr}`);
  const report = JSON.parse(readFileSync(path.join(out, "report.json"), "utf8"));
  const importSql = readFileSync(path.join(out, "import.sql"), "utf8");
  expect(!/'null'/.test(importSql), "import.sql contains a literal 'null' string");
  expect(!/SECRET|HASH|SALT|comp_1/.test(importSql), "import.sql contains a secret");
  const issues = report.time_issues || {};

  // 5. Import into a FRESH local D1 with the real wrangler ---------------------------------------------------------------
  const persist = path.join(work, "d1");
  let engine = "wrangler d1 execute --local --persist-to";
  let targetDb;
  if (existsSync(WRANGLER)) {
    for (const f of ["schema.sql", path.join(out, "import.sql")]) {
      const r = run(WRANGLER, ["d1", "execute", "amber-calendar", "--local", `--persist-to=${persist}`, `--file=${f}`]);
      expect(r.status === 0, `wrangler d1 execute ${path.basename(f)} failed: ${(r.stderr || r.stdout).slice(-300)}`);
    }
    const sqliteFile = (function find(d) { for (const e of readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) { const r = find(p); if (r) return r; } else if (e.name.endsWith(".sqlite") && !/metadata/.test(e.name)) return p; } return null; })(persist);
    expect(Boolean(sqliteFile), "no local D1 sqlite file found");
    targetDb = new DatabaseSync(sqliteFile);
  } else {
    engine = "node:sqlite with schema.sql (wrangler not installed)";
    targetDb = new DatabaseSync(":memory:");
    targetDb.exec(readFileSync(path.join(ROOT, "schema.sql"), "utf8"));
    targetDb.exec(importSql);
  }

  // 6. Export the target (real nulls, read from the SQLite file) and verify ---------------------------------------------------
  const dump = (dir) => { for (const t of TABLES) writeFileSync(path.join(dir, `${t}.json`), JSON.stringify(wrap(targetDb.prepare(`SELECT * FROM ${t}`).all().map((r) => ({ ...r }))))); };
  dump(tgt);
  const verify = run(process.execPath, [CLI, "verify", "--report", path.join(out, "report.json"), "--target", tgt]);
  expect(verify.status === 0, `verify failed: ${verify.stdout.slice(-400)}`);
  let verifyJson = {};
  try { verifyJson = JSON.parse(verify.stdout); } catch {}

  // 7. verify is not vacuous: a tampered target must fail -------------------------------------------------------------------
  targetDb.exec("UPDATE calendar_events SET starts_at = '2031-01-01T00:00:00.000Z' WHERE id = 'e_offset'");
  dump(tgt);
  const tampered = run(process.execPath, [CLI, "verify", "--report", path.join(out, "report.json"), "--target", tgt]);
  expect(tampered.status === 1, `verify accepted a tampered target (exit ${tampered.status})`);

  const counts = (q) => targetDb.prepare(q).get().c;
  const summary = {
    engine,
    exported_rows: Object.fromEntries(TABLES.map((t) => [t, exportRows[t].length])),
    planned_rows: Object.fromEntries(Object.entries(report.tables).map(([k, v]) => [k, v.rows])),
    imported_rows: Object.fromEntries(TABLES.map((t) => [t, counts(`SELECT count(*) c FROM ${t}`)])),
    time: {
      events_with_null_starts_at: counts("SELECT count(*) c FROM calendar_events WHERE starts_at IS NULL"),
      reminders_with_null_due_at: counts("SELECT count(*) c FROM reminders WHERE due_at IS NULL"),
      unparseable: (issues.unparseable || []).map((i) => `${i.table}.${i.id}.${i.column}`),
      naive_assumed_utc: (issues.naive_assumed_utc || []).map((i) => `${i.table}.${i.id}.${i.column}`),
      date_only_all_day: counts("SELECT count(*) c FROM calendar_events WHERE all_day = 1"),
    },
    legacy_values_kept: counts("SELECT count(*) c FROM calendar_events WHERE legacy_values_json IS NOT NULL"),
    outsider_rows_moved: counts("SELECT count(*) c FROM calendar_events WHERE user_id = 'u4' OR id = 'e_other'"),
    pending_invitation_for_non_opted_in_member: targetDb.prepare("SELECT status, user_id IS NULL AS user_cleared, invited_email FROM team_members WHERE id = 'm2'").get(),
    google_link: targetDb.prepare("SELECT status, metadata_json FROM connected_accounts WHERE id = 'c1'").get(),
    guard_refused_local_style_export: guard.status === 1,
    verify_exit: verify.status,
    verify_ok: verifyJson.ok ?? null,
    tampered_target_verify_exit: tampered.status,
    notes: report.notes,
  };
  expect(summary.outsider_rows_moved === 0, "a customer who did not opt in was migrated");
  console.log(JSON.stringify(summary, null, 2));
  if (problems.length) { console.error("REHEARSAL FAILED:\n- " + problems.join("\n- ")); process.exitCode = 1; }
  else console.log("\nREHEARSAL PASSED");
} finally {
  if (!process.argv.includes("--keep")) rmSync(work, { recursive: true, force: true });
  else console.error(`kept ${work}`);
}
