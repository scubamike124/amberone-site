#!/usr/bin/env node
/**
 * Usage
 *   node scripts/migrate-from-amberone.mjs plan   --export <dir> --users <ids.txt> --out <dir>
 *   node scripts/migrate-from-amberone.mjs verify --report <dir>/report.json --target <dir-with-target-exports>
 *
 * `plan` reads <dir>/<table>.json (a plain array or `wrangler d1 execute ... --json` output), writes import.sql and
 * report.json to --out and prints a summary. It makes no network calls and executes nothing; applying import.sql to
 * the new D1 database is a separate, explicitly authorized step (see docs/EXTRACTION-PLAN.md).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { buildMigration, ExportNullStringError, rowsFromExport, verifyAgainstTarget } from "./lib/migrate.mjs";

const TABLES = ["users", "calendar_events", "reminders", "teams", "team_members", "connected_accounts"];
const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : null; };
const load = (dir, t) => { const f = path.join(dir, `${t}.json`); return existsSync(f) ? rowsFromExport(JSON.parse(readFileSync(f, "utf8")), { table: t }) : []; };

const cmd = process.argv[2];
try {
  main();
} catch (err) {
  if (!(err instanceof ExportNullStringError)) throw err;
  console.error(err.message);
  process.exit(1);
}

function main() {
if (cmd === "plan") {
  const dir = arg("export"), usersFile = arg("users"), out = arg("out");
  if (!dir || !usersFile || !out) { console.error("plan needs --export, --users and --out"); process.exit(2); }
  const ids = readFileSync(usersFile, "utf8").split(/\s+/).filter(Boolean);
  const src = Object.fromEntries(TABLES.map((t) => [t, load(dir, t)]));
  const { sql, report } = buildMigration(src, ids);
  mkdirSync(out, { recursive: true });
  writeFileSync(path.join(out, "import.sql"), sql);
  writeFileSync(path.join(out, "report.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ rows: Object.fromEntries(Object.entries(report.tables).map(([k, v]) => [k, v.rows])), notes: report.notes, missing_users: report.missing_users }, null, 2));
} else if (cmd === "verify") {
  const report = JSON.parse(readFileSync(arg("report"), "utf8"));
  const target = Object.fromEntries(Object.keys(report.tables).map((t) => [t, load(arg("target"), t)]));
  const result = verifyAgainstTarget(report, target);
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.ok ? 0 : 1);
} else {
  console.error("usage: migrate-from-amberone.mjs plan|verify (see header)");
  process.exit(2);
}
}
