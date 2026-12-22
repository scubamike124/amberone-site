/**
 * AmberOne -> Amber Calendar data migration (pure functions; the CLI wraps these).
 *
 * Principles
 *  - Read-only against AmberOne: it consumes a JSON export and emits SQL for the NEW database. It never connects to,
 *    writes to or deletes from AmberOne, and the AmberOne calendar surface stays untouched until parity is verified.
 *  - Opt-in per customer: only the user ids passed in are migrated (separate product, separate accounts).
 *  - Ids are preserved so events, reminders, families and audit references line up one-to-one.
 *  - No credential transfer: migrated accounts get an unusable password hash (the customer claims the account with a
 *    password reset), Google/Composio tokens and links are NOT copied (connections arrive as needs_reconnect), so every
 *    customer gives fresh consent to the new product.
 *  - Verifiable: each table gets a row count and SHA-256 checksum recorded in migration_log; `verifyAgainstTarget`
 *    recomputes them from an export of the new database.
 *  - Canonical timestamps: the product stores every time as a UTC ISO instant and compares them as text, so AmberOne's
 *    values (offsets, naive local strings, bare dates) are normalised with the product's own helper
 *    (functions/_lib/timestamps.js, the code behind toIsoInstant / normalizeUntil). The original text of every time
 *    column of an event or reminder is kept in `legacy_values_json`; a value that is not a date-time never drops the
 *    row: its canonical column becomes NULL and it is listed in the plan and verify output.
 */
import { createHash, randomBytes } from "node:crypto";
import { normalizeLegacyTimestamp } from "../../functions/_lib/timestamps.js";
import { assertNoNullStrings } from "./export-guard.mjs";

export { ExportNullStringError, NULLABLE_NON_TEXT_COLUMNS, assertNoNullStrings } from "./export-guard.mjs";

export const EVENT_COLUMNS = ["id", "user_id", "title", "description", "location", "starts_at", "ends_at", "all_day", "recurrence", "recurrence_until", "timezone", "remind_minutes", "attendees", "visibility", "team_id", "external_id", "external_source", "created_at", "updated_at", "legacy_values_json"];
export const REMINDER_COLUMNS = ["id", "user_id", "title", "body", "due_at", "status", "channel", "notify_email", "calendar_event_id", "sent_at", "created_at", "updated_at", "legacy_values_json"];
export const USER_COLUMNS = ["id", "email", "name", "created_at", "updated_at"];
export const TEAM_COLUMNS = ["id", "owner_user_id", "name", "created_at", "updated_at"];
export const MEMBER_COLUMNS = ["id", "team_id", "user_id", "role", "invited_email", "status", "created_at"];
export const CONNECTION_COLUMNS = ["id", "user_id", "provider", "toolkit", "status", "created_at", "updated_at"];


const CANONICAL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** Time columns by table. `primary` are the ones queries compare (NULL when unparseable); `kept` are bookkeeping columns
 *  that are NOT NULL, so an unparseable original is kept as is (and listed) instead of being replaced by NULL. */
export const TIME_COLUMNS = {
  users: { kept: ["created_at", "updated_at"] },
  teams: { kept: ["created_at", "updated_at"] },
  team_members: { kept: ["created_at"] },
  connected_accounts: { kept: ["created_at", "updated_at"] },
  calendar_events: { primary: ["starts_at", "ends_at", "recurrence_until"], kept: ["created_at", "updated_at"] },
  reminders: { primary: ["due_at", "sent_at"], kept: ["created_at", "updated_at"] },
};
const LEGACY_VERSION = 1;
const validZone = (z) => (typeof z === "string" && z ? z : null);

/**
 * Normalises every time column of one row with the product's helper. `timeZone` is the event's own timezone (a reminder
 * uses its linked event's): it decides how a naive local string is read. Returns the new row and what happened.
 * Pure and idempotent: feeding it a row rebuilt from `legacy_values_json` gives the same answer (used by verify).
 */
export function normalizeRowTimes(table, row, { timeZone = null } = {}) {
  const cfg = TIME_COLUMNS[table];
  const out = { ...row };
  const issues = []; // { column, raw, kind }  kind: unparseable | naive_assumed_utc | naive_in_timezone | date_only | all_day_set
  for (const col of cfg.primary || []) {
    const raw = row[col] ?? null;
    const r = normalizeLegacyTimestamp(raw, { timeZone, dateOnly: col === "recurrence_until" ? "end_of_day" : "midnight" });
    out[col] = r.iso;
    if (r.kind === "invalid") issues.push({ column: col, raw, kind: "unparseable" });
    else if (r.kind === "naive_utc") issues.push({ column: col, raw, kind: "naive_assumed_utc" });
    else if (r.kind === "naive_tz") issues.push({ column: col, raw, kind: "naive_in_timezone" });
    else if (r.kind === "date") {
      issues.push({ column: col, raw, kind: "date_only" });
      // The Google sync's rule: a bare start date is an all-day event.
      if (col === "starts_at" && !Number(row.all_day)) {
        out.all_day = 1;
        issues.push({ column: "all_day", raw: row.all_day ?? 0, kind: "all_day_set" });
      }
    }
  }
  for (const col of cfg.kept) {
    const raw = row[col] ?? null;
    const r = normalizeLegacyTimestamp(raw, { timeZone, dateOnly: "midnight" });
    if (r.iso) out[col] = r.iso;
    else if (r.kind === "invalid") issues.push({ column: col, raw, kind: "unparseable" }); // NOT NULL: original kept
    if (r.kind === "naive_utc") issues.push({ column: col, raw, kind: "naive_assumed_utc" });
    else if (r.kind === "naive_tz") issues.push({ column: col, raw, kind: "naive_in_timezone" });
  }
  return { row: out, issues };
}

/** Normalises a row and, for tables that have the column, records every original time value in legacy_values_json. */
function normalizeWithLegacy(table, row, opts) {
  const { row: out, issues } = normalizeRowTimes(table, row, opts);
  if (table === "calendar_events" || table === "reminders") {
    const cfg = TIME_COLUMNS[table];
    const raw = {};
    for (const col of [...cfg.primary, ...cfg.kept]) if (row[col] !== null && row[col] !== undefined) raw[col] = row[col];
    out.legacy_values_json = JSON.stringify({ version: LEGACY_VERSION, raw, flags: issues.map((i) => `${i.kind}:${i.column}`) });
  }
  return { row: out, issues };
}

const emptyTimeIssues = () => ({ unparseable: [], naive_assumed_utc: [], naive_in_timezone: [], date_only: [], all_day_set: [] });
function countIssues(t) {
  return Object.fromEntries(Object.entries(t).map(([k, v]) => [k, v.length]));
}

/** A column that could carry a credential. The plan must never copy one for users or connected accounts. */
const CREDENTIAL_COLUMN = /password|passwd|token|secret|credential|api_?key/i;
/** Token-bearing keys inside a connection's metadata_json. */
const CREDENTIAL_KEY_IN_JSON = /"(?:access_token|refresh_token|id_token|client_secret|token|secret|api_?key|password)"/i;
const plannedColumns = (rows) => [...new Set(rows.flatMap((r) => Object.keys(r)))].sort();

const pick = (row, cols) => Object.fromEntries(cols.map((c) => [c, row[c] ?? null]));
const sha = (v) => createHash("sha256").update(v).digest("hex");

/** Canonical checksum of a table: rows sorted by id, keys sorted, JSON-encoded. */
export function checksumRows(rows) {
  const canon = [...rows]
    .map((r) => Object.fromEntries(Object.keys(r).sort().map((k) => [k, r[k] === undefined ? null : r[k]])))
    .sort((a, b) => String(a.id).localeCompare(String(b.id)))
    .map((r) => JSON.stringify(r))
    .join("\n");
  return sha(canon);
}

export function sqlLiteral(v) {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "NULL";
  if (typeof v === "boolean") return v ? "1" : "0";
  return `'${String(v).replace(/'/g, "''")}'`;
}

function insert(table, cols, row) {
  return `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map((c) => sqlLiteral(row[c])).join(", ")});`;
}

/** Strips token material and the Composio link; keeps only what the UI needs to say "reconnect". */
export function sanitizeConnection(row) {
  let google_email = null;
  try {
    google_email = JSON.parse(row.metadata_json || "{}").google_email || null;
  } catch {}
  return {
    ...pick(row, CONNECTION_COLUMNS),
    status: "needs_reconnect",
    composio_connected_account_id: null,
    auth_config_id: null,
    metadata_json: google_email ? JSON.stringify({ google_email, migrated_from: "amberone" }) : JSON.stringify({ migrated_from: "amberone" }),
  };
}

/**
 * @param {object} src   { users, calendar_events, reminders, teams, team_members, connected_accounts } arrays of rows
 * @param {string[]} userIds  customers who opted in
 */
export function buildMigration(src, userIds, { now = new Date().toISOString(), sourceLabel = "amberone-site@c222800" } = {}) {
  const selected = new Set(userIds);
  const usersById = new Map((src.users || []).map((u) => [u.id, u]));
  const missing = userIds.filter((id) => !usersById.has(id));

  const timeIssues = emptyTimeIssues();
  const note = (table, id, issues) => {
    for (const i of issues) timeIssues[i.kind].push({ table, id, column: i.column, raw: i.raw });
  };
  const norm = (table, row, opts = {}) => {
    const { row: out, issues } = normalizeWithLegacy(table, row, opts);
    note(table, row.id, issues);
    return out;
  };

  const users = userIds.filter((id) => usersById.has(id)).map((id) => norm("users", pick(usersById.get(id), USER_COLUMNS)));
  const events = (src.calendar_events || []).filter((e) => selected.has(e.user_id)).map((e) => {
    const p = pick(e, EVENT_COLUMNS);
    return norm("calendar_events", { ...p, legacy_values_json: null }, { timeZone: validZone(p.timezone) });
  });
  const eventIds = new Set(events.map((e) => e.id));
  const eventZone = new Map(events.map((e) => [e.id, validZone(e.timezone)]));
  const reminders = (src.reminders || [])
    .filter((r) => selected.has(r.user_id))
    // a reminder pointing at an event that is not migrated keeps the reminder but drops the dangling link
    .map((r) => pick({ ...r, calendar_event_id: r.calendar_event_id && eventIds.has(r.calendar_event_id) ? r.calendar_event_id : null }, REMINDER_COLUMNS))
    .map((r) => norm("reminders", { ...r, legacy_values_json: null }, { timeZone: r.calendar_event_id ? eventZone.get(r.calendar_event_id) ?? null : null }));

  // families: every team a selected user owns or belongs to, plus any team a migrated event is shared with
  const sharedTeamIds = new Set(events.map((e) => e.team_id).filter(Boolean));
  const memberRows = src.team_members || [];
  const teamIds = new Set(sharedTeamIds);
  for (const t of src.teams || []) if (selected.has(t.owner_user_id)) teamIds.add(t.id);
  for (const m of memberRows) if (selected.has(m.user_id) && m.status === "active") teamIds.add(m.team_id);
  const teams = (src.teams || []).filter((t) => teamIds.has(t.id)).map((t) => pick(t, TEAM_COLUMNS));
  // (time columns of teams, members and connections are normalised below, once we know which of them are kept)
  const droppedTeamOwners = teams.filter((t) => !selected.has(t.owner_user_id));
  // A team whose owner did not opt in cannot be created (owner FK); its members re-form a new family in the product.
  const keptTeams = teams.filter((t) => selected.has(t.owner_user_id)).map((t) => norm("teams", t));
  const keptTeamIds = new Set(keptTeams.map((t) => t.id));
  const emailOf = (id) => usersById.get(id)?.email || null;
  const members = memberRows
    .filter((m) => keptTeamIds.has(m.team_id))
    .map((m) => {
      // Members who did not opt in become pending invitations by email: they join by creating their own account.
      if (m.user_id && !selected.has(m.user_id)) {
        return pick({ ...m, user_id: null, status: m.status === "active" ? "pending" : m.status, invited_email: m.invited_email || emailOf(m.user_id) }, MEMBER_COLUMNS);
      }
      return pick(m, MEMBER_COLUMNS);
    })
    .map((m) => norm("team_members", m));
  const events2 = events.map((e) => (e.team_id && !keptTeamIds.has(e.team_id) ? { ...e, team_id: null, visibility: "private" } : e));
  const downgradedEvents = events2.filter((e, i) => e.visibility !== events[i].visibility).map((e) => e.id);

  const connections = (src.connected_accounts || []).filter((c) => selected.has(c.user_id) && c.toolkit === "googlecalendar").map((c) => norm("connected_accounts", sanitizeConnection(c)));

  const tables = { users, teams: keptTeams, team_members: members, calendar_events: events2, reminders, connected_accounts: connections };
  const unusableHash = () => randomBytes(32).toString("hex");
  const stmts = ["PRAGMA foreign_keys = ON;"];
  for (const u of users) {
    stmts.push(
      `INSERT INTO users (id, email, name, password_hash, password_salt, password_iterations, plan_slug, subscription_status, created_at, updated_at) VALUES (${[u.id, u.email, u.name || "", unusableHash(), unusableHash().slice(0, 32), null, null, "none", u.created_at, u.updated_at].map(sqlLiteral).join(", ")});`,
    );
  }
  for (const t of keptTeams) stmts.push(insert("teams", [...TEAM_COLUMNS, "plan_slug"], { ...t, plan_slug: null }));
  for (const m of members) stmts.push(insert("team_members", MEMBER_COLUMNS, m));
  for (const e of events2) stmts.push(insert("calendar_events", EVENT_COLUMNS, e));
  for (const r of reminders) stmts.push(insert("reminders", REMINDER_COLUMNS, r));
  for (const c of connections) stmts.push(insert("connected_accounts", [...CONNECTION_COLUMNS, "composio_connected_account_id", "auth_config_id", "metadata_json"], c));

  const report = {
    source: sourceLabel,
    generated_at: now,
    selected_users: userIds.length,
    missing_users: missing,
    // Columns the plan actually copies from AmberOne rows, per table. `verify` asserts none of them is a credential column.
    planned_columns: Object.fromEntries(Object.entries(tables).map(([name, rows]) => [name, plannedColumns(rows)])),
    tables: Object.fromEntries(Object.entries(tables).map(([name, rows]) => [name, { rows: rows.length, checksum: checksumRows(rows.map(canonicalForVerify(name))) }])),
    // Every time value that was not simply an instant with an offset. `unparseable` rows are KEPT (canonical column NULL,
    // original in legacy_values_json); `naive_assumed_utc` had no offset and no timezone, so UTC was assumed: review them.
    time_issues: { counts: countIssues(timeIssues), ...timeIssues },
    notes: {
      downgraded_to_private: downgradedEvents,
      families_not_migrated_owner_did_not_opt_in: droppedTeamOwners.map((t) => t.id),
      members_converted_to_pending_invites: members.filter((m) => m.status === "pending" && m.invited_email && m.user_id === null).length,
      google_connections_need_reconnect: connections.length,
    },
  };
  for (const [name, t] of Object.entries(report.tables)) {
    stmts.push(insert("migration_log", ["id", "source", "table_name", "source_rows", "imported_rows", "checksum", "created_at"], { id: `mig_${sha(sourceLabel + name + now).slice(0, 24)}`, source: sourceLabel, table_name: name, source_rows: t.rows, imported_rows: t.rows, checksum: t.checksum, created_at: now }));
  }
  return { sql: stmts.join("\n") + "\n", report, tables };
}

/** Columns that must survive the move byte-for-byte; excludes the generated password material on users. */
export function canonicalForVerify(name) {
  const cols = { users: USER_COLUMNS, teams: TEAM_COLUMNS, team_members: MEMBER_COLUMNS, calendar_events: EVENT_COLUMNS, reminders: REMINDER_COLUMNS, connected_accounts: CONNECTION_COLUMNS }[name];
  return (row) => pick(row, cols);
}

/**
 * Rebuilds the AmberOne row from a migrated row (stored time columns replaced by the originals in legacy_values_json)
 * and runs it through the same normaliser, so verify checks parse(original) == stored canonical value.
 */
function reconstructSource(table, row) {
  let legacy = null;
  try {
    legacy = JSON.parse(row.legacy_values_json);
  } catch {}
  if (!legacy || typeof legacy !== "object" || !legacy.raw) return null;
  const cfg = TIME_COLUMNS[table];
  const src = { ...row };
  for (const col of [...cfg.primary, ...cfg.kept]) src[col] = legacy.raw[col] ?? null;
  return src;
}

/**
 * Compares the report's expected rows/checksums with an export of the NEW database (same tables, same users), and checks
 * every migrated time value: the stored canonical instant must equal the parsed original, no non-canonical time text may
 * remain except values the plan listed as unparseable, and the unparseable / naive-assumed counts must match the plan.
 * Read-only: it only reads exports and never touches AmberOne. Returns { ok, problems[], time }.
 */
export function verifyAgainstTarget(report, targetTables) {
  const problems = [];

  // Read-only credential check. The plan may carry no password_hash / token column for users or connected accounts (the
  // new database generates its own unusable password material), and the copied connections must hold no token or Composio link.
  if (!report.planned_columns) problems.push("report has no planned_columns: re-run plan so the credential check can be made");
  else {
    for (const table of ["users", "connected_accounts"]) {
      const bad = (report.planned_columns[table] || []).filter((c) => CREDENTIAL_COLUMN.test(c));
      if (bad.length) problems.push(`${table}: the plan copied credential column(s) ${bad.join(", ")}`);
    }
  }
  for (const row of targetTables.connected_accounts || []) {
    if (row.composio_connected_account_id) problems.push(`connected_accounts ${row.id}: a Composio link was copied (composio_connected_account_id is set)`);
    if (row.auth_config_id) problems.push(`connected_accounts ${row.id}: an auth config id was copied`);
    if (typeof row.metadata_json === "string" && CREDENTIAL_KEY_IN_JSON.test(row.metadata_json)) problems.push(`connected_accounts ${row.id}: metadata_json holds a token or secret`);
  }
  for (const [name, expected] of Object.entries(report.tables)) {
    const rows = (targetTables[name] || []).map(canonicalForVerify(name));
    const got = checksumRows(rows);
    if (rows.length !== expected.rows) problems.push(`${name}: expected ${expected.rows} rows, found ${rows.length}`);
    else if (got !== expected.checksum) problems.push(`${name}: row count matches but checksum differs (content changed)`);
  }

  const planned = report.time_issues || null;
  const listed = new Set((planned?.unparseable || []).map((i) => `${i.table}\u0000${i.id}\u0000${i.column}\u0000${i.raw}`));
  const found = emptyTimeIssues();
  const eventZone = new Map((targetTables.calendar_events || []).map((e) => [e.id, validZone(e.timezone)]));
  for (const table of Object.keys(report.tables)) {
    for (const row of targetTables[table] || []) {
      const cfg = TIME_COLUMNS[table];
      const src = cfg.primary ? reconstructSource(table, row) : null;
      if (src) {
        const zone = table === "calendar_events" ? validZone(row.timezone) : row.calendar_event_id ? eventZone.get(row.calendar_event_id) ?? null : null;
        const { row: expected, issues } = normalizeRowTimes(table, src, { timeZone: zone });
        for (const i of issues) found[i.kind].push({ table, id: row.id, column: i.column, raw: i.raw });
        for (const col of [...cfg.primary, ...cfg.kept, ...(table === "calendar_events" ? ["all_day"] : [])]) {
          if ((row[col] ?? null) !== (expected[col] ?? null)) problems.push(`${table} ${row.id}.${col}: stored ${JSON.stringify(row[col] ?? null)} but the original ${JSON.stringify(src[col])} normalises to ${JSON.stringify(expected[col] ?? null)}`);
        }
      }
      for (const col of [...(cfg.primary || []), ...cfg.kept]) {
        const v = row[col];
        if (v === null || v === undefined || CANONICAL.test(v)) continue;
        // an unparseable original that had to be kept (NOT NULL column) is allowed only when the plan listed it
        if (!listed.has(`${table}\u0000${row.id}\u0000${col}\u0000${v}`)) problems.push(`${table} ${row.id}.${col}: ${JSON.stringify(v)} is not a canonical UTC instant`);
      }
      if (cfg.primary && !src && (targetTables[table] || []).length && table !== "users") {
        // a migrated row must carry its originals; a row without them was not produced by this migration
        problems.push(`${table} ${row.id}: legacy_values_json missing or unreadable (cannot compare against the original)`);
      }
    }
  }
  const counts = countIssues(found);
  if (planned) {
    for (const k of ["unparseable", "naive_assumed_utc"]) {
      // counts over events and reminders are recomputed from the originals; plan-listed bookkeeping columns of other tables are not
      const plannedCount = planned[k].filter((i) => i.table === "calendar_events" || i.table === "reminders").length;
      if (counts[k] !== plannedCount) problems.push(`time issues: plan reported ${plannedCount} ${k} value(s) in events/reminders, verify recomputed ${counts[k]}`);
    }
  }
  return {
    ok: problems.length === 0,
    problems,
    time: { counts, unparseable: found.unparseable, naive_assumed_utc: found.naive_assumed_utc },
  };
}

/** Unwraps a D1 `--json` export or a plain array. With `table`, also rejects the local-wrangler "null" text quirk. */
export function rowsFromExport(parsed, { table = null } = {}) {
  let rows;
  if (Array.isArray(parsed) && parsed[0] && Array.isArray(parsed[0].results)) rows = parsed.flatMap((p) => p.results);
  else rows = Array.isArray(parsed) ? parsed : [];
  return table ? assertNoNullStrings(table, rows) : rows;
}
