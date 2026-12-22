/**
 * Bounded cleanup of per-customer bookkeeping that would otherwise grow forever: delete confirmations that are expired
 * (or were used more than an hour ago), the per-day usage counters (talk_usage, email_usage) older than 14 days, and
 * password_resets older than 7 days. Each statement deletes at most `batch` rows, so one call is cheap and a backlog
 * drains over successive calls. Called ONLY from the cron run, never from a customer request. Never throws.
 */
const USAGE_KEEP_DAYS = 14;
const RESET_KEEP_DAYS = 7;
/** A used confirmation is kept this long so a request that has just claimed it can still read it back. */
const USED_CONFIRMATION_KEEP_MS = 3_600_000;

export async function pruneBookkeeping(db, { now = new Date(), batch = 200 } = {}) {
  const nowIso = now.toISOString();
  const cutoffDay = new Date(now.getTime() - USAGE_KEEP_DAYS * 86_400_000).toISOString().slice(0, 10);
  const usedCutoff = new Date(now.getTime() - USED_CONFIRMATION_KEEP_MS).toISOString();
  const resetCutoff = new Date(now.getTime() - RESET_KEEP_DAYS * 86_400_000).toISOString();
  const statements = [
    ["DELETE FROM talk_delete_confirmations WHERE id IN (SELECT id FROM talk_delete_confirmations WHERE expires_at <= ? OR (used_at IS NOT NULL AND used_at < ?) LIMIT ?)", [nowIso, usedCutoff, batch]],
    ["DELETE FROM password_resets WHERE id IN (SELECT id FROM password_resets WHERE created_at < ? LIMIT ?)", [resetCutoff, batch]],
    ["DELETE FROM talk_usage WHERE rowid IN (SELECT rowid FROM talk_usage WHERE day < ? LIMIT ?)", [cutoffDay, batch]],
    ["DELETE FROM email_usage WHERE rowid IN (SELECT rowid FROM email_usage WHERE day < ? LIMIT ?)", [cutoffDay, batch]],
  ];
  let removed = 0;
  for (const [sql, binds] of statements) {
    try {
      const res = await db.prepare(sql).bind(...binds).run();
      removed += Number(res?.meta?.changes || 0);
    } catch (err) {
      console.error("bookkeeping prune failed", err);
    }
  }
  return removed;
}
