/**
 * Opportunistic, bounded cleanup of per-customer bookkeeping that would otherwise grow forever: delete confirmations
 * that are expired or already used, and the per-day usage counters (talk_usage, email_usage) older than 14 days.
 * Each statement deletes at most `batch` rows, so one call is cheap and a backlog drains over successive calls.
 * Called when a delete confirmation is created and from the cron run. Never throws.
 */
const USAGE_KEEP_DAYS = 14;

export async function pruneBookkeeping(db, { now = new Date(), batch = 200 } = {}) {
  const nowIso = now.toISOString();
  const cutoffDay = new Date(now.getTime() - USAGE_KEEP_DAYS * 86_400_000).toISOString().slice(0, 10);
  const statements = [
    ["DELETE FROM talk_delete_confirmations WHERE id IN (SELECT id FROM talk_delete_confirmations WHERE expires_at <= ? OR used_at IS NOT NULL LIMIT ?)", [nowIso, batch]],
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
