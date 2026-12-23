/**
 * Account deletion (customer self-service; App Store guideline 5.1.1(v), also what the privacy page promises).
 *
 * What is deleted, for the signed-in customer only:
 *   users, sessions, password_resets, calendar_events, reminders (+ reminder_attempts), notifications, connected_accounts
 *   (the Google link, including its sealed tokens), oauth_states, talk_usage, email_usage, talk_delete_confirmations,
 *   login_known_addresses, and every family (team) the customer owns with its
 *   membership rows. The customer's membership of other people's families and any pending invitation to their address are
 *   removed. Audit rows that name the customer lose their user id and detail (the audit trail never stores another person's
 *   address: team.invite records only the role, see teams.js); one non-identifying `account.deleted` row
 *   remains (resource_id is a truncated hash of the id, no email, no name).
 * Not deleted, by design: sign-in attempt counters (auth_attempts) are keyed by a one-way hash of the address (and the network
 * address), hold no account data, and are pruned by the limiter itself within about an hour. Finding them would need a full
 * table scan, which the preflight index check forbids.
 * What happens to other people: events a family member had shared into a family the customer owned become private to
 * that member (same rule as "remove from family"), and each remaining member gets an in-app notice that does not name
 * the customer. Nobody else's events, reminders or accounts are touched.
 * External: the Google grant is revoked at Google (native OAuth: the stored refresh token), and every Composio connected
 * account for the customer's namespaced Composio user is deleted, through the existing composio.js helpers. Those calls
 * happen BEFORE the database change and are best effort: a failure is reported to the customer (so they can revoke at
 * https://myaccount.google.com/permissions) and never blocks deletion. The database change itself is ONE db.batch()
 * transaction, so it is all or nothing, and a failure leaves the account intact for a retry.
 */
import { nowIso, sha256Hex, uid } from "./core.js";
import { composioUserId, deleteConnectedAccount, isComposioConfigured, listConnectedAccounts } from "./composio.js";
import { revokeConnectionGrant } from "./google-calendar.js";

const first = async (db, sql, ...binds) => db.prepare(sql).bind(...binds).first();
const all = async (db, sql, ...binds) => (await db.prepare(sql).bind(...binds).all()).results || [];

/** Counts shown on the Account page and recorded (as numbers only) in the deletion audit row. */
export async function accountSummary(db, user) {
  const count = async (sql, ...b) => Number((await first(db, sql, ...b))?.n || 0);
  const google = await first(db, "SELECT status FROM connected_accounts WHERE user_id = ? AND toolkit = 'googlecalendar' ORDER BY updated_at DESC LIMIT 1", user.id);
  return {
    email: user.email,
    counts: {
      events: await count("SELECT COUNT(*) AS n FROM calendar_events WHERE user_id = ?", user.id),
      reminders: await count("SELECT COUNT(*) AS n FROM reminders WHERE user_id = ?", user.id),
      notifications: await count("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ?", user.id),
      familiesOwned: await count("SELECT COUNT(*) AS n FROM teams WHERE owner_user_id = ?", user.id),
      familiesJoined: await count("SELECT COUNT(*) AS n FROM team_members WHERE user_id = ? AND status = 'active'", user.id),
    },
    googleConnected: Boolean(google && String(google.status).toUpperCase() === "ACTIVE"),
  };
}

/** Revokes the Google grant and deletes Composio accounts. Best effort; returns what happened (numbers only). */
export async function disconnectExternalAccounts(env, db, user) {
  const out = { google: { revoked: 0, failed: 0 }, composio: { deleted: 0, failed: 0 } };
  const rows = await all(db, "SELECT id, composio_connected_account_id, metadata_json FROM connected_accounts WHERE user_id = ?", user.id);

  for (const row of rows) {
    const result = await revokeConnectionGrant(env, row);
    if (result === "revoked") out.google.revoked++;
    else if (result === "failed") out.google.failed++;
  }

  if (isComposioConfigured(env)) {
    const ids = new Set(rows.map((r) => r.composio_connected_account_id).filter(Boolean));
    try {
      // Also what Composio holds for her namespaced user but our table lost track of (a link finished after the row was removed).
      const remote = await listConnectedAccounts(env, composioUserId(user.id));
      for (const item of remote?.items || remote?.data || []) if (item?.id) ids.add(item.id);
    } catch {
      out.composio.failed++;
    }
    for (const id of ids) {
      try {
        await deleteConnectedAccount(env, id);
        out.composio.deleted++;
      } catch {
        out.composio.failed++;
      }
    }
  }
  return out;
}

/** Deletes the customer's data in one transaction. Throws if the transaction fails (nothing is then deleted). */
export async function deleteAccountData(db, user, { external = null, summary = null } = {}) {
  const userId = user.id;
  const email = String(user.email || "").trim().toLowerCase();
  const now = nowIso();
  const stmt = (sql, ...binds) => db.prepare(sql).bind(...binds);
  const statements = [];

  const owned = await all(db, "SELECT id, name FROM teams WHERE owner_user_id = ?", userId);
  for (const team of owned) {
    const members = await all(db, "SELECT DISTINCT user_id FROM team_members WHERE team_id = ? AND status = 'active' AND user_id IS NOT NULL AND user_id != ?", team.id, userId);
    for (const m of members) {
      statements.push(
        stmt(
          "INSERT INTO notifications (id, user_id, kind, title, body, href, read_at, created_at) VALUES (?, ?, 'family', ?, ?, '/app?view=family', NULL, ?)",
          uid("notif"),
          m.user_id,
          `Family closed: ${String(team.name || "Family").slice(0, 120)}`,
          "The family's owner closed their account, so the family was deleted. Events you had shared with it are now private to you.",
          now,
        ),
      );
    }
    statements.push(stmt("UPDATE calendar_events SET visibility = 'private', team_id = NULL, updated_at = ? WHERE team_id = ? AND user_id != ?", now, team.id, userId));
    statements.push(stmt("DELETE FROM team_members WHERE team_id = ?", team.id));
    statements.push(stmt("DELETE FROM teams WHERE id = ? AND owner_user_id = ?", team.id, userId));
  }

  const deletionRecord = {
    ...(summary?.counts || {}),
    googleRevoked: external?.google?.revoked ?? 0,
    googleRevokeFailed: external?.google?.failed ?? 0,
    composioDeleted: external?.composio?.deleted ?? 0,
    composioFailed: external?.composio?.failed ?? 0,
  };
  statements.push(
    // membership in other people's families, and invitations to this address in ANY state (pending, rejected, removed):
    // the invitee's address is personal data, and a declined or revoked invitation still holds it
    stmt("UPDATE team_members SET status = 'removed', user_id = NULL, invited_email = NULL WHERE user_id = ?", userId),
    stmt("DELETE FROM team_members WHERE user_id IS NULL AND lower(invited_email) = ?", email),
    stmt("DELETE FROM reminder_attempts WHERE reminder_id IN (SELECT id FROM reminders WHERE user_id = ?)", userId),
    stmt("DELETE FROM reminders WHERE user_id = ?", userId),
    stmt("DELETE FROM calendar_events WHERE user_id = ?", userId),
    stmt("DELETE FROM notifications WHERE user_id = ?", userId),
    stmt("DELETE FROM talk_delete_confirmations WHERE user_id = ?", userId),
    stmt("DELETE FROM talk_usage WHERE user_id = ?", userId),
    stmt("DELETE FROM email_usage WHERE user_id = ?", userId),
    stmt("DELETE FROM oauth_states WHERE user_id = ?", userId),
    stmt("DELETE FROM connected_accounts WHERE user_id = ?", userId),
    stmt("DELETE FROM password_resets WHERE user_id = ?", userId),
    stmt("DELETE FROM login_known_addresses WHERE user_id = ?", userId),
    stmt("DELETE FROM sessions WHERE user_id = ?", userId),
    stmt("UPDATE audit_logs SET user_id = NULL, meta_json = NULL WHERE user_id = ?", userId),
    stmt("DELETE FROM users WHERE id = ?", userId),
    stmt(
      "INSERT INTO audit_logs (id, user_id, action, resource_type, resource_id, meta_json, created_at) VALUES (?, NULL, 'account.deleted', 'account', ?, ?, ?)",
      uid("audit"),
      (await sha256Hex(userId)).slice(0, 16),
      JSON.stringify(deletionRecord),
      now,
    ),
  );

  // One transaction or nothing: never fall back to running the statements one by one, which would lose atomicity silently.
  if (typeof db.batch !== "function") throw new Error("account deletion requires db.batch (atomic transaction)");
  await db.batch(statements);
}
