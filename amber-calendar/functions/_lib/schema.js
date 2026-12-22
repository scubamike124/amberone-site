/**
 * Amber Calendar D1 schema: the single source of truth.
 *
 * Column names and types match the AmberOne tables they were extracted from (amberone-site
 * schema.sql / ensureSchema @ c222800) so a verified copy can be loaded row-for-row. Only
 * calendar-product tables exist here: no billing columns, no social, CRM, notes, files or projects.
 * Timestamps are UTC ISO instants (functions/_lib/timestamps.js). `starts_at` and `due_at` are nullable ONLY so the
 * AmberOne migration can keep a row whose original value was not a date-time (NULL never matches a time window or the
 * reminder cron; the original text is in `legacy_values_json`, which is NULL for every natively created row). The API
 * still requires both on create.
 * `schema.sql` is generated from this list (npm run schema) and a test fails if they drift.
 */
export const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  password_iterations INTEGER,
  plan_slug TEXT,
  subscription_status TEXT NOT NULL DEFAULT 'none',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS password_resets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS teams (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL DEFAULT '',
  plan_slug TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS team_members (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  role TEXT NOT NULL DEFAULT 'member',
  invited_email TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS calendar_events (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '',
  description TEXT,
  location TEXT,
  starts_at TEXT,
  ends_at TEXT,
  all_day INTEGER NOT NULL DEFAULT 0,
  recurrence TEXT,
  recurrence_until TEXT,
  timezone TEXT,
  remind_minutes INTEGER,
  attendees TEXT,
  visibility TEXT NOT NULL DEFAULT 'private',
  team_id TEXT,
  external_id TEXT,
  external_source TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  legacy_values_json TEXT
)`,
  `CREATE TABLE IF NOT EXISTS reminders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '',
  body TEXT,
  due_at TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  channel TEXT NOT NULL DEFAULT 'app',
  notify_email TEXT,
  calendar_event_id TEXT REFERENCES calendar_events(id) ON DELETE SET NULL,
  sent_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  legacy_values_json TEXT
)`,
  `CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'info',
  title TEXT NOT NULL DEFAULT '',
  body TEXT,
  href TEXT,
  read_at TEXT,
  created_at TEXT NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS connected_accounts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  toolkit TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  composio_connected_account_id TEXT,
  auth_config_id TEXT,
  metadata_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  action TEXT NOT NULL,
  resource_type TEXT,
  resource_id TEXT,
  meta_json TEXT,
  created_at TEXT NOT NULL
)`,
  // Written only by the AmberOne -> Amber Calendar import so every copied table is auditable.
  `CREATE TABLE IF NOT EXISTS migration_log (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  table_name TEXT NOT NULL,
  source_rows INTEGER NOT NULL,
  imported_rows INTEGER NOT NULL,
  checksum TEXT NOT NULL,
  created_at TEXT NOT NULL
)`,
  // Review fixes: pending OAuth state lives on its own (10-minute TTL) so a stray start request never touches a live
  // connection; delivery attempts bound reminder retries; talk_usage is the per-customer daily request counter.
  `CREATE TABLE IF NOT EXISTS oauth_states (
  state TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  toolkit TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS reminder_attempts (
  reminder_id TEXT PRIMARY KEY REFERENCES reminders(id) ON DELETE CASCADE,
  attempts INTEGER NOT NULL DEFAULT 0,
  notification_id TEXT,
  updated_at TEXT NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS talk_usage (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
)`,
  // Second review: single-use, per-customer delete confirmations (created by the model's delete tool, redeemed only by the
  // customer's own request); a per-customer daily reminder-email counter; fixed-window auth attempt counters.
  `CREATE TABLE IF NOT EXISTS talk_delete_confirmations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL,
  title TEXT,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS email_usage (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  sent INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
)`,
  `CREATE TABLE IF NOT EXISTS auth_attempts (
  bucket TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket, window_start)
)`,
  // Fourth review: the last few addresses each customer signed in from (hashed, at most 10 per customer). While one email is
  // under a distributed guessing attack, only these addresses may still try it.
  `CREATE TABLE IF NOT EXISTS login_known_addresses (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  addr_hash TEXT NOT NULL,
  last_at TEXT NOT NULL,
  PRIMARY KEY (user_id, addr_hash)
)`,
  "CREATE INDEX IF NOT EXISTS idx_auth_attempts_window ON auth_attempts(window_start)",
  "CREATE INDEX IF NOT EXISTS idx_talk_delete_confirmations_user ON talk_delete_confirmations(user_id)",
  "CREATE INDEX IF NOT EXISTS idx_talk_delete_confirmations_expires ON talk_delete_confirmations(expires_at)",
  "CREATE INDEX IF NOT EXISTS idx_talk_usage_day ON talk_usage(day)",
  "CREATE INDEX IF NOT EXISTS idx_email_usage_day ON email_usage(day)",
  "CREATE INDEX IF NOT EXISTS idx_resets_created ON password_resets(created_at)",
  "CREATE INDEX IF NOT EXISTS idx_oauth_states_user ON oauth_states(user_id)",
  "CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)",
  "CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at)",
  "CREATE INDEX IF NOT EXISTS idx_resets_user ON password_resets(user_id)",
  "CREATE INDEX IF NOT EXISTS idx_calendar_events_user ON calendar_events(user_id)",
  "CREATE INDEX IF NOT EXISTS idx_calendar_events_starts ON calendar_events(user_id, starts_at)",
  "CREATE INDEX IF NOT EXISTS idx_calendar_events_team ON calendar_events(team_id, starts_at)",
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_calendar_events_external ON calendar_events(user_id, external_source, external_id) WHERE external_id IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS idx_reminders_user ON reminders(user_id)",
  "CREATE INDEX IF NOT EXISTS idx_reminders_due ON reminders(user_id, due_at, status)",
  "CREATE INDEX IF NOT EXISTS idx_reminders_pending_due ON reminders(status, due_at)",
  // reminders.calendar_event_id is ON DELETE SET NULL: without this index every event delete scans the whole reminders table.
  "CREATE INDEX IF NOT EXISTS idx_reminders_event ON reminders(calendar_event_id)",
  // GET /api/teams?action=invites matches lower(invited_email); without an expression index it scans every team member row.
  "CREATE INDEX IF NOT EXISTS idx_team_members_invited ON team_members(lower(invited_email))",
  "CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, read_at)",
  "CREATE INDEX IF NOT EXISTS idx_connected_accounts_user ON connected_accounts(user_id)",
  "CREATE INDEX IF NOT EXISTS idx_audit_logs_user ON audit_logs(user_id, created_at)",
  "CREATE INDEX IF NOT EXISTS idx_teams_owner ON teams(owner_user_id)",
  "CREATE INDEX IF NOT EXISTS idx_team_members_team ON team_members(team_id)",
  "CREATE INDEX IF NOT EXISTS idx_team_members_user ON team_members(user_id)",
];
