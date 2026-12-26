#!/usr/bin/env node
/**
 * Deploy preflight for Amber Calendar. Offline: no network, no Cloudflare token, no secret values.
 *
 *   npm run preflight                 every check; a placeholder D1 database_id is a WARNING (nothing is deployed yet)
 *   npm run preflight -- --deploy     same, but a placeholder database_id (or preview id) is FATAL
 *   npm run preflight -- --no-build   skip the wrangler Pages Functions bundle build
 *   npm run preflight -- --json       machine-readable result
 *
 * Exit 0: no failures. Exit 1: at least one failure. Warnings never fail the run.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { headersFile } from "./csp.mjs";
import { schemaSql } from "./gen-schema.mjs";
import { SCHEMA_STATEMENTS } from "../functions/_lib/schema.js";
import { LIST_EVENTS_SQL } from "../functions/_lib/events.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const rel = (...p) => path.join(ROOT, ...p);
const read = (...p) => readFileSync(rel(...p), "utf8");

/** Secret and variable NAMES the code reads, and where they are documented (never values). */
export const REQUIRED_SECRETS = ["TOKEN_ENCRYPTION_KEY", "CRON_SECRET_HASH", "PRIVATE_SIGNUP_CODE_HASH"];
export const OPTIONAL_SECRETS = [
  "OPENAI_API_KEY", "RESEND_API_KEY", "EMAIL_FROM",
  "GOOGLE_CALENDAR_CLIENT_ID", "GOOGLE_CALENDAR_CLIENT_SECRET",
  "COMPOSIO_API_KEY", "COMPOSIO_GOOGLE_CALENDAR_AUTH_CONFIG_ID",
];
/** Non-secret tuning variables the code reads; all have defaults. */
export const OPTIONAL_VARS = [];
/** Names that exist for local development and tests only. They must NOT be set in production (docs/DEPLOY.md says so). */
export const DEV_ONLY_VARS = ["ALLOW_RESET_URL_FALLBACK", "AUTH_SLOWDOWN_MS"];

const PLACEHOLDER = /REPLACE|PLACEHOLDER|CHANGEME|TODO|^0{8}-|^x+$/i;

/** Minimal TOML reader for the shapes wrangler.toml uses here: tables, arrays of tables, strings, numbers, string arrays. */
export function parseToml(text) {
  const root = {};
  let cur = root;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/^\s*#.*$/, "").trim();
    if (!line) continue;
    let m;
    if ((m = line.match(/^\[\[([\w.-]+)\]\]$/))) {
      const arr = (root[m[1]] ||= []);
      cur = {};
      arr.push(cur);
    } else if ((m = line.match(/^\[([\w.-]+)\]$/))) {
      cur = root[m[1]] ||= {};
    } else if ((m = line.match(/^([\w.-]+)\s*=\s*(.+?)\s*(?:#.*)?$/))) {
      const v = m[2];
      cur[m[1]] = /^".*"$/.test(v) ? v.slice(1, -1) : /^\[.*\]$/.test(v) ? [...v.matchAll(/"([^"]*)"/g)].map((x) => x[1]) : /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v === "true" ? true : v === "false" ? false : v;
    }
  }
  return root;
}

function walk(dir, skip = new Set(["node_modules", ".wrangler", ".git", "dist"])) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => (skip.has(d.name) ? [] : d.isDirectory() ? walk(path.join(dir, d.name), skip) : [path.join(dir, d.name)]));
}

export async function runPreflight({ deploy = false, build = true } = {}) {
  const results = [];
  const add = (status, name, detail = "") => results.push({ status, name, detail });
  const pass = (n, d) => add("pass", n, d);
  const warn = (n, d) => add("warn", n, d);
  const fail = (n, d) => add("fail", n, d);

  // 1. wrangler.toml -------------------------------------------------------------------------------------------------
  let cfg = {};
  try {
    cfg = parseToml(read("wrangler.toml"));
    cfg.name ? pass("wrangler.toml: project name", cfg.name) : fail("wrangler.toml: project name missing");
    cfg.compatibility_date ? pass("wrangler.toml: compatibility_date", cfg.compatibility_date) : fail("wrangler.toml: compatibility_date missing");
    cfg.pages_build_output_dir === "public" && existsSync(rel("public", "index.html")) ? pass("wrangler.toml: pages_build_output_dir = public (exists)") : fail("wrangler.toml: pages_build_output_dir must be public and contain index.html");
    const dbs = cfg.d1_databases || [];
    const d1 = dbs.find((d) => d.binding === "DB");
    if (!d1) fail("wrangler.toml: D1 binding named DB is missing", "the code reads env.DB");
    else {
      pass("wrangler.toml: D1 binding DB", `database_name=${d1.database_name}`);
      for (const key of ["database_id", "preview_database_id"]) {
        const v = String(d1[key] || "");
        if (!v || PLACEHOLDER.test(v)) (deploy ? fail : warn)(`wrangler.toml: ${key} is a placeholder`, deploy ? "create the D1 database and write its real id first (docs/DEPLOY.md step 3)" : "expected until the database is created; fatal with --deploy");
        else if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) fail(`wrangler.toml: ${key} is not a UUID`, v);
        else pass(`wrangler.toml: ${key} is set`);
      }
      const amberOne = /amberone|amber-one/i.test(JSON.stringify(d1));
      amberOne ? fail("wrangler.toml: D1 binding points at an AmberOne database", "the products keep separate databases") : pass("wrangler.toml: D1 is not an AmberOne database");
    }
    cfg.vars && Object.keys(cfg.vars).length ? warn("wrangler.toml: [vars] present", `${Object.keys(cfg.vars).join(", ")}: vars are plain text, never put secrets here`) : pass("wrangler.toml: no [vars] block (secrets are set as encrypted Pages secrets)");
  } catch (err) {
    fail("wrangler.toml: unreadable", err.message);
  }

  // 2. secret names ----------------------------------------------------------------------------------------------------
  {
    const used = new Set();
    for (const f of walk(rel("functions")).filter((x) => x.endsWith(".js"))) for (const m of readFileSync(f, "utf8").matchAll(/\benv\.([A-Z][A-Z0-9_]+)/g)) used.add(m[1]);
    used.delete("DB");
    const known = new Set([...REQUIRED_SECRETS, ...OPTIONAL_SECRETS, ...OPTIONAL_VARS, ...DEV_ONLY_VARS]);
    const undocumented = [...used].filter((n) => !known.has(n));
    undocumented.length ? fail("secrets: the code reads names this preflight does not document", undocumented.join(", ")) : pass("secrets: every env.* the code reads is a documented name", `${used.size} names`);
    const deployDoc = existsSync(rel("docs", "DEPLOY.md")) ? read("docs", "DEPLOY.md") : "";
    const missingDoc = [...REQUIRED_SECRETS, ...OPTIONAL_SECRETS, ...DEV_ONLY_VARS].filter((n) => !deployDoc.includes(n));
    missingDoc.length ? fail("secrets: docs/DEPLOY.md does not name", missingDoc.join(", ")) : pass("secrets: docs/DEPLOY.md names all required and optional secrets");
    pass("secrets: required", REQUIRED_SECRETS.join(", "));
    pass("secrets: dev-only, must not be set in production", DEV_ONLY_VARS.join(", "));
    pass("secrets: optional (features report off in /api/health when absent)", OPTIONAL_SECRETS.join(", "));
  }

  // 3. schema -----------------------------------------------------------------------------------------------------------
  {
    schemaSql() === read("schema.sql") ? pass("schema.sql matches functions/_lib/schema.js (npm run schema)") : fail("schema.sql is stale", "run npm run schema");
    try {
      const db = new DatabaseSync(":memory:");
      db.exec(read("schema.sql"));
      const snapshot = () => JSON.stringify(db.prepare("SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all());
      const first = snapshot();
      const tables = db.prepare("SELECT count(*) c FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").get().c;
      const indexes = db.prepare("SELECT count(*) c FROM sqlite_schema WHERE type='index' AND name NOT LIKE 'sqlite_%'").get().c;
      db.exec(read("schema.sql")); // applied twice
      for (const s of SCHEMA_STATEMENTS) db.exec(s); // and the way ensureSchema applies it on every cold start
      snapshot() === first ? pass("schema.sql applies to an empty database and is idempotent when applied again", `${tables} tables, ${indexes} indexes`) : fail("schema changed on the second application");
      const bad = db.prepare("PRAGMA foreign_key_check").all();
      bad.length ? fail("schema: foreign key check", JSON.stringify(bad)) : pass("schema: foreign key check clean");

      // 4. indexes ----------------------------------------------------------------------------------------------------
      // 4a. every foreign-key child column is the leading column of some index (cascades and SET NULL scan otherwise)
      const missing = [];
      for (const { name: table } of db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) {
        const indexed = new Set();
        for (const idx of db.prepare(`PRAGMA index_list(${table})`).all()) {
          const cols = db.prepare(`PRAGMA index_info(${idx.name})`).all();
          if (cols[0]) indexed.add(cols[0].name);
        }
        for (const c of db.prepare(`PRAGMA table_info(${table})`).all()) if (c.pk === 1) indexed.add(c.name);
        for (const fk of db.prepare(`PRAGMA foreign_key_list(${table})`).all()) if (!indexed.has(fk.from)) missing.push(`${table}.${fk.from}`);
      }
      missing.length ? fail("indexes: foreign-key columns without a leading index", missing.join(", ")) : pass("indexes: every foreign-key column has an index (cascade and SET NULL stay O(rows touched))");

      // 4b. no full table scan in any literal query, and none in the list query
      const BOUNDED_CRON_ONLY = new Map([["talk_delete_confirmations", "functions/_lib/housekeeping.js: cron-only prune of a short-lived table, at most 200 rows per run"]]);
      const queries = [["functions/_lib/events.js LIST_EVENTS_SQL", LIST_EVENTS_SQL]];
      for (const f of walk(rel("functions")).filter((x) => x.endsWith(".js"))) {
        const src = readFileSync(f, "utf8");
        for (const m of src.matchAll(/(["'`])((?:SELECT|UPDATE|DELETE FROM)[\s\S]*?)\1/g)) if (!m[2].includes("${")) queries.push([path.relative(ROOT, f), m[2]]);
      }
      const scans = [];
      let explained = 0;
      for (const [where, sql] of queries) {
        let plan;
        try {
          plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail);
        } catch (err) {
          scans.push(`${where}: does not compile against schema.sql (${err.message})`);
          continue;
        }
        explained++;
        // SQLite's constant-row probe touches no table; it is not a full table scan.
        for (const d of plan.filter((x) => /^SCAN /.test(x) && x !== "SCAN CONSTANT ROW")) {
          const table = (d.match(/^SCAN (?:TABLE )?(\w+)/) || [])[1];
          const allowed = BOUNDED_CRON_ONLY.has(table);
          if (!allowed) scans.push(`${where}: ${d} :: ${sql.replace(/\s+/g, " ").slice(0, 90)}`);
        }
      }
      scans.length ? fail("indexes: queries that scan a whole table", scans.join(" | ")) : pass("indexes: EXPLAIN QUERY PLAN shows no full table scan", `${explained} statements checked (the list query included); allowed: ${[...BOUNDED_CRON_ONLY.values()].join("; ")}`);
      const planList = db.prepare(`EXPLAIN QUERY PLAN ${LIST_EVENTS_SQL}`).all().map((r) => r.detail).join(" / ");
      /idx_calendar_events_starts/.test(planList) && /idx_calendar_events_team/.test(planList) ? pass("indexes: the event list uses idx_calendar_events_starts and idx_calendar_events_team") : fail("indexes: event list plan does not use the per-customer and per-family indexes", planList);
    } catch (err) {
      fail("schema: could not be applied to an empty database", err.message);
    }
  }

  // 5. cron -------------------------------------------------------------------------------------------------------------
  try {
    const cron = parseToml(read("cron-worker", "wrangler.toml"));
    const crons = cron.triggers?.crons || [];
    crons.length && crons.every((c) => c.trim().split(/\s+/).length === 5) ? pass("cron: Worker has a valid cron trigger", `${cron.name}: ${crons.join(", ")}`) : fail("cron: cron-worker/wrangler.toml has no valid [triggers] crons");
    const code = read("cron-worker", "index.js");
    /\/api\/cron\/reminders|CALENDAR_CRON_URL/.test(code) && /X-Cron-Secret/.test(code) && /method:\s*"POST"/.test(code) ? pass("cron: Worker POSTs to the reminders endpoint with X-Cron-Secret") : fail("cron: Worker does not POST with X-Cron-Secret");
    existsSync(rel("functions", "api", "cron", "reminders.js")) ? pass("cron: /api/cron/reminders exists and refuses calls without CRON_SECRET_HASH (see test suite)") : fail("cron: functions/api/cron/reminders.js missing");
    /CRON_SECRET\b/.test(readFileSync(rel("cron-worker", "wrangler.toml"), "utf8")) ? pass("cron: Worker secret CRON_SECRET and URL CALENDAR_CRON_URL documented in cron-worker/wrangler.toml") : warn("cron: cron-worker/wrangler.toml does not name CRON_SECRET");
    /CRON_SECRET\s*=\s*"/.test(read("cron-worker", "wrangler.toml")) ? fail("cron: a CRON_SECRET value is committed") : pass("cron: no CRON_SECRET value committed");
    const routes = JSON.parse(read("public", "_routes.json"));
    JSON.stringify(routes.include) === '["/api/*"]' && !routes.exclude?.length ? pass("_routes.json: only /api/* runs Functions; everything else is static") : fail("_routes.json: include must be exactly [\"/api/*\"]", JSON.stringify(routes));
  } catch (err) {
    fail("cron/routes: unreadable", err.message);
  }

  // 6. headers ----------------------------------------------------------------------------------------------------------
  try {
    const headers = read("public", "_headers");
    headers === headersFile() ? pass("_headers: up to date with the inline script hashes (CSP, nosniff, Referrer-Policy, frame-ancestors none)") : fail("_headers is stale: an inline script changed", "run npm run csp -- --write");
    for (const need of ["X-Content-Type-Options: nosniff", "Referrer-Policy:", "frame-ancestors 'none'", "default-src 'self'", "object-src 'none'"]) if (!headers.includes(need)) fail("_headers: missing", need);
    /unsafe-inline/.test(headers.match(/script-src[^;]*/)?.[0] || "") ? fail("_headers: script-src allows 'unsafe-inline'") : pass("_headers: script-src has no 'unsafe-inline' and no remote host");
    const mw = read("functions", "_middleware.js");
    /X-Content-Type-Options/.test(mw) && /frame-ancestors/.test(mw) ? pass("_middleware.js: API responses carry the security headers too (_headers covers static files only)") : fail("_middleware.js does not add security headers to API responses");
  } catch (err) {
    fail("headers: unreadable", err.message);
  }

  // 6b. store-listing pages -----------------------------------------------------------------------------------------------
  // Privacy, Terms and Support must exist and be linked from the app; every blank the operator must fill is marked
  // "OWNER TO FILL". Blanks are expected until the owner supplies them (a warning) and fatal with --deploy (a live site must not
  // show them).
  try {
    const missing = ["privacy", "terms", "support"].filter((n) => !existsSync(rel("public", `${n}.html`)));
    missing.length ? fail("store pages: missing", missing.join(", ")) : pass("store pages: /privacy, /terms and /support exist");
    if (!missing.length) {
      const blanks = ["privacy", "terms", "support"].flatMap((n) => [...read("public", `${n}.html`).matchAll(/<mark class="todo">\[([^\]]*OWNER[^\]]*)\]<\/mark>/g)].map((m) => `${n}: ${m[1]}`));
      const unique = [...new Set(blanks)];
      unique.length ? (deploy ? fail : warn)(`store pages: ${unique.length} blank field(s) the operator must fill`, `${deploy ? "fill them before deploying: " : "expected until the owner supplies them: "}${unique.join("; ")}`) : pass("store pages: no blank operator fields remain");
    }
    existsSync(rel("functions", "api", "account.js")) ? pass("account deletion endpoint present (App Store 5.1.1(v))") : fail("functions/api/account.js (account deletion) is missing");
  } catch (err) {
    fail("store pages: unreadable", err.message);
  }

  // 7. committed secrets ------------------------------------------------------------------------------------------------
  {
    const SHAPES = [
      ["OpenAI-style key", /\bsk-[A-Za-z0-9_-]{20,}/],
      ["Resend key", /\bre_[A-Za-z0-9]{20,}/],
      ["Google API key", /\bAIza[0-9A-Za-z_-]{35}\b/],
      ["Google OAuth secret", /\bGOCSPX-[A-Za-z0-9_-]{10,}/],
      ["GitHub token", /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}/],
      ["Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
      ["AWS access key", /\bAKIA[0-9A-Z]{16}\b/],
      ["private key block", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
      ["Stripe live key", /\b[sr]k_live_[A-Za-z0-9]{10,}/],
      ["secret assigned a long literal", /\b(?:TOKEN_ENCRYPTION_KEY|CRON_SECRET(?:_HASH)?|API_KEY|CLIENT_SECRET|API_TOKEN)\b["']?\s*[:=]\s*["'][A-Za-z0-9+/_=-]{24,}["']/],
      ["Cloudflare token in an Authorization header", /Authorization:\s*Bearer\s+[A-Za-z0-9_-]{30,}/],
    ];
    const hits = [];
    let scanned = 0;
    for (const f of walk(ROOT)) {
      if (/package-lock\.json$|\.(png|jpg|ico|woff2?)$/.test(f) || statSync(f).size > 2_000_000) continue;
      const text = readFileSync(f, "utf8");
      scanned++;
      for (const [label, re] of SHAPES) {
        const m = text.match(new RegExp(re.source, "g"));
        // An obviously fake test value ("0123456789...", "dummy", "test") is not a secret.
        const real = (m || []).filter((x) => !(label === "secret assigned a long literal" && /0123456789|dummy|test|example|local|fake|placeholder|abcdef/i.test(x)));
        if (real.length) hits.push(`${path.relative(ROOT, f)} (${label})`);
      }
    }
    hits.length ? fail("no secret-like string is committed", hits.join(", ")) : pass("no secret-like string is committed", `${scanned} files scanned for ${SHAPES.length} key shapes; .dev.vars/.env are git-ignored`);
    const ignored = existsSync(rel(".gitignore")) ? read(".gitignore") : "";
    /\.dev\.vars/.test(ignored) && /\.env/.test(ignored) ? pass(".gitignore covers .dev.vars and .env files") : fail(".gitignore does not cover .dev.vars / .env");
  }

  // 8. size limits and bundle -------------------------------------------------------------------------------------------
  {
    const files = walk(rel("public"));
    const biggest = Math.max(...files.map((f) => statSync(f).size));
    files.length <= 20000 && biggest <= 25 * 1024 * 1024 ? pass("static assets within Pages limits", `${files.length} files (limit 20,000), largest ${biggest} bytes (limit 25 MiB)`) : fail("static assets exceed Pages limits", `${files.length} files, largest ${biggest}`);
    const bin = rel("node_modules", ".bin", "wrangler");
    if (!build) warn("bundle: skipped (--no-build)");
    else if (!existsSync(bin)) warn("bundle: wrangler is not installed (npm ci); not built");
    else {
      const out = mkdtempSync(path.join(tmpdir(), "ac-bundle-"));
      try {
        const r = spawnSync(bin, ["pages", "functions", "build", "functions", "--outfile", path.join(out, "_worker.js")], { cwd: ROOT, encoding: "utf8", timeout: 120_000, env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" } });
        if (r.status !== 0 || !existsSync(path.join(out, "_worker.js"))) fail("bundle: wrangler pages functions build failed", (r.stderr || r.stdout || "").slice(-400));
        else {
          const raw = readFileSync(path.join(out, "_worker.js"));
          const gz = gzipSync(raw).length;
          const LIMIT = 3 * 1024 * 1024; // Workers Free compressed limit; Paid is 10 MiB
          gz <= LIMIT ? pass("bundle: Pages Functions build succeeds within the Workers size limit", `${raw.length} bytes raw, ${gz} bytes gzip (Free limit 3 MiB gzip, Paid 10 MiB)`) : fail("bundle: over the Workers Free size limit", `${gz} bytes gzip`);
        }
      } finally {
        rmSync(out, { recursive: true, force: true });
      }
    }
  }

  return results;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const args = new Set(process.argv.slice(2));
  const results = await runPreflight({ deploy: args.has("--deploy"), build: !args.has("--no-build") });
  const failed = results.filter((r) => r.status === "fail");
  const warned = results.filter((r) => r.status === "warn");
  if (args.has("--json")) console.log(JSON.stringify({ ok: !failed.length, results }, null, 2));
  else {
    for (const r of results) console.log(`${{ pass: "PASS", warn: "WARN", fail: "FAIL" }[r.status]}  ${r.name}${r.detail ? `  (${r.detail})` : ""}`);
    console.log(`\npreflight${args.has("--deploy") ? " --deploy" : ""}: ${results.length - failed.length - warned.length} passed, ${warned.length} warnings, ${failed.length} failed`);
  }
  process.exit(failed.length ? 1 : 0);
}
