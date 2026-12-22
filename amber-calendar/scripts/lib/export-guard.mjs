/** Guard against the local-wrangler export quirk: SQL NULL written as the text "null". Text only; it reads and writes nothing. */
/**
 * Columns that the schema defines as nullable and whose value is never free text, so the exact string "null" can only be
 * a SQL NULL that an exporter wrote as text. Local `wrangler d1 execute --local --json` (3.114.15) does this for every
 * NULL; remote D1 emits a real JSON null. Free-text columns (title, description, location, body, name) are not listed:
 * "null" can be a genuine value there.
 */
export const NULLABLE_NON_TEXT_COLUMNS = {
  calendar_events: ["starts_at", "ends_at", "recurrence", "recurrence_until", "timezone", "remind_minutes", "attendees", "team_id", "external_id", "external_source", "legacy_values_json"],
  reminders: ["due_at", "notify_email", "calendar_event_id", "sent_at", "legacy_values_json"],
  team_members: ["user_id", "invited_email"],
  connected_accounts: ["composio_connected_account_id", "auth_config_id", "metadata_json"],
};

export class ExportNullStringError extends Error {
  constructor(problems) {
    const lines = problems.map((p) => `  ${p.table}.${p.column}: ${p.count} cell(s) hold the text "null" (e.g. row id ${p.ids.map((i) => JSON.stringify(i)).join(", ")})`);
    super(
      `Export rejected: SQL NULLs were written as the text "null", which would be imported as the literal string 'null' instead of NULL.\n${lines.join("\n")}\n` +
        "This is a quirk of local `wrangler d1 execute --local --json` (3.114.15). Re-export from the remote D1 database (`--remote`), which emits real JSON nulls, " +
        "or export through a path that preserves NULL. See docs/EXTRACTION-PLAN.md, section 4, step 2.",
    );
    this.name = "ExportNullStringError";
    this.problems = problems;
  }
}

/** Throws ExportNullStringError when `rows` of `table` carry the string "null" in a column listed in NULLABLE_NON_TEXT_COLUMNS. */
export function assertNoNullStrings(table, rows) {
  const problems = [];
  for (const column of NULLABLE_NON_TEXT_COLUMNS[table] || []) {
    const bad = rows.filter((r) => r && r[column] === "null");
    if (bad.length) problems.push({ table, column, count: bad.length, ids: bad.slice(0, 3).map((r) => r.id ?? null) });
  }
  if (problems.length) throw new ExportNullStringError(problems);
  return rows;
}
