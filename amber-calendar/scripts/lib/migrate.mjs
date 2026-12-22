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
 */
import { createHash, randomBytes } from "node:crypto";

export const EVENT_COLUMNS = ["id", "user_id", "title", "description", "location", "starts_at", "ends_at", "all_day", "recurrence", "recurrence_until", "timezone", "remind_minutes", "attendees", "visibility", "team_id", "external_id", "external_source", "created_at", "updated_at"];
export const REMINDER_COLUMNS = ["id", "user_id", "title", "body", "due_at", "status", "channel", "notify_email", "calendar_event_id", "sent_at", "created_at", "updated_at"];
export const USER_COLUMNS = ["id", "email", "name", "created_at", "updated_at"];
export const TEAM_COLUMNS = ["id", "owner_user_id", "name", "created_at", "updated_at"];
export const MEMBER_COLUMNS = ["id", "team_id", "user_id", "role", "invited_email", "status", "created_at"];
export const CONNECTION_COLUMNS = ["id", "user_id", "provider", "toolkit", "status", "created_at", "updated_at"];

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

  const users = userIds.filter((id) => usersById.has(id)).map((id) => pick(usersById.get(id), USER_COLUMNS));
  const events = (src.calendar_events || []).filter((e) => selected.has(e.user_id)).map((e) => pick(e, EVENT_COLUMNS));
  const eventIds = new Set(events.map((e) => e.id));
  const reminders = (src.reminders || [])
    .filter((r) => selected.has(r.user_id))
    // a reminder pointing at an event that is not migrated keeps the reminder but drops the dangling link
    .map((r) => pick({ ...r, calendar_event_id: r.calendar_event_id && eventIds.has(r.calendar_event_id) ? r.calendar_event_id : null }, REMINDER_COLUMNS));

  // families: every team a selected user owns or belongs to, plus any team a migrated event is shared with
  const sharedTeamIds = new Set(events.map((e) => e.team_id).filter(Boolean));
  const memberRows = src.team_members || [];
  const teamIds = new Set(sharedTeamIds);
  for (const t of src.teams || []) if (selected.has(t.owner_user_id)) teamIds.add(t.id);
  for (const m of memberRows) if (selected.has(m.user_id) && m.status === "active") teamIds.add(m.team_id);
  const teams = (src.teams || []).filter((t) => teamIds.has(t.id)).map((t) => pick(t, TEAM_COLUMNS));
  const droppedTeamOwners = teams.filter((t) => !selected.has(t.owner_user_id));
  // A team whose owner did not opt in cannot be created (owner FK); its members re-form a new family in the product.
  const keptTeams = teams.filter((t) => selected.has(t.owner_user_id));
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
    });
  const events2 = events.map((e) => (e.team_id && !keptTeamIds.has(e.team_id) ? { ...e, team_id: null, visibility: "private" } : e));
  const downgradedEvents = events2.filter((e, i) => e.visibility !== events[i].visibility).map((e) => e.id);

  const connections = (src.connected_accounts || []).filter((c) => selected.has(c.user_id) && c.toolkit === "googlecalendar").map(sanitizeConnection);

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
    tables: Object.fromEntries(Object.entries(tables).map(([name, rows]) => [name, { rows: rows.length, checksum: checksumRows(rows.map(canonicalForVerify(name))) }])),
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
 * Compares the report's expected rows/checksums with an export of the NEW database (same tables, same users).
 * Returns { ok, problems[] }.
 */
export function verifyAgainstTarget(report, targetTables) {
  const problems = [];
  for (const [name, expected] of Object.entries(report.tables)) {
    const rows = (targetTables[name] || []).map(canonicalForVerify(name));
    const got = checksumRows(rows);
    if (rows.length !== expected.rows) problems.push(`${name}: expected ${expected.rows} rows, found ${rows.length}`);
    else if (got !== expected.checksum) problems.push(`${name}: row count matches but checksum differs (content changed)`);
  }
  return { ok: problems.length === 0, problems };
}

/** Unwraps `wrangler d1 execute --json` output or a plain array. */
export function rowsFromExport(parsed) {
  if (Array.isArray(parsed) && parsed[0] && Array.isArray(parsed[0].results)) return parsed.flatMap((p) => p.results);
  return Array.isArray(parsed) ? parsed : [];
}
