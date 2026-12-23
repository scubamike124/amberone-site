/**
 * Account deletion: what is removed, what is handed over, what is anonymised and what is kept. One place, so the policy is
 * reviewable (docs/ACCOUNT-DELETION.md mirrors it) and the endpoint stays thin.
 *
 *  DELETED (hard): the sign-in row, every session, reset and magic-login token, beta invites, known addresses, the person's
 *    conversations, memories, notes, lists, reminders, calendar events, notifications, briefings, onboarding state,
 *    business profile, CRM contacts, appointments, meeting prep, automations, social posts, connected-service rows (and the
 *    Composio link, best effort), uploaded files (R2 objects as well), pending invitations addressed to their email.
 *  HANDED OVER: a project or team they own that other active members use passes to the longest-standing admin, else the
 *    longest-standing member, so other people's work is not destroyed. A project or team nobody else uses is deleted
 *    with everything inside it.
 *  ANONYMISED: what they wrote inside someone else's project (comments, messages) stays with the author set to "deleted";
 *    tasks they created or were assigned lose that link.
 *  KEPT: billing_events (payment and tax records, user link removed), audit_logs (security trail, user link removed), and
 *    the Stripe customer and invoices at Stripe. A live subscription is cancelled first; if that cannot be done the
 *    deletion is refused and nothing is removed.
 */
import { auditStatement, nowIso } from "./core.js";

export const DELETED_AUTHOR = "deleted";
const LIVE_SUBSCRIPTION = new Set(["active", "trialing", "past_due", "unpaid", "incomplete"]);

/** Does this account have a Stripe subscription that is still live (so it must be cancelled before the account goes)? */
export function hasLiveSubscription(user) {
  return Boolean(user?.stripe_subscription_id) && LIVE_SUBSCRIPTION.has(String(user.subscription_status || "").toLowerCase());
}

/** Cancels a Stripe subscription (idempotent: one that is already gone counts as cancelled). Throws on any other failure. */
export async function cancelStripeSubscription(secret, subscriptionId) {
  const res = await fetch(`https://api.stripe.com/v1/subscriptions/${encodeURIComponent(subscriptionId)}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: "invoice_now=false&prorate=false",
  });
  if (res.ok || res.status === 404) return true;
  throw new Error(`Stripe cancel failed (${res.status})`);
}

async function successor(db, table, keyCol, id, userId) {
  const row = await db
    .prepare(
      `SELECT user_id FROM ${table}
       WHERE ${keyCol} = ? AND status = 'active' AND user_id IS NOT NULL AND user_id != ? AND role IN ('admin','member')
       ORDER BY CASE role WHEN 'admin' THEN 0 ELSE 1 END, created_at, id LIMIT 1`,
    )
    .bind(id, userId)
    .first();
  return row?.user_id || null;
}

/**
 * Reads what the deletion will touch and builds every write as an unexecuted statement, so the caller runs them in ONE
 * db.batch (a single transaction: all or nothing). Returns { statements, r2Keys, composioIds, summary }.
 */
export async function planAccountDeletion(db, user) {
  const uid = user.id;
  const email = String(user.email || "").toLowerCase();
  const ts = nowIso();
  const st = [];
  const run = (sql, ...args) => st.push(db.prepare(sql).bind(...args));

  const ownedProjects = (await db.prepare("SELECT id FROM projects WHERE owner_user_id = ?").bind(uid).all()).results || [];
  const handedProjects = [];
  const removedProjects = [];
  for (const p of ownedProjects) {
    const next = await successor(db, "project_members", "project_id", p.id, uid);
    if (next) {
      handedProjects.push(p.id);
      run("UPDATE projects SET owner_user_id = ?, updated_at = ? WHERE id = ?", next, ts, p.id);
      run("UPDATE project_members SET role = 'owner' WHERE project_id = ? AND user_id = ?", p.id, next);
    } else {
      removedProjects.push(p.id);
    }
  }
  const ownedTeams = (await db.prepare("SELECT id FROM teams WHERE owner_user_id = ?").bind(uid).all()).results || [];
  const handedTeams = [];
  const removedTeams = [];
  for (const t of ownedTeams) {
    const next = await successor(db, "team_members", "team_id", t.id, uid);
    if (next) {
      handedTeams.push(t.id);
      run("UPDATE teams SET owner_user_id = ?, updated_at = ? WHERE id = ?", next, ts, t.id);
      run("UPDATE team_members SET role = 'owner' WHERE team_id = ? AND user_id = ?", t.id, next);
    } else {
      removedTeams.push(t.id);
    }
  }

  // Files to remove from storage: everything the person uploaded, plus anything inside a project that is being deleted.
  const r2Keys = new Set();
  const fileRows = (await db.prepare("SELECT r2_key FROM files WHERE user_id = ?").bind(uid).all()).results || [];
  for (const f of fileRows) if (f.r2_key) r2Keys.add(f.r2_key);
  for (const id of removedProjects) {
    const rows = (await db.prepare("SELECT r2_key FROM files WHERE project_id = ?").bind(id).all()).results || [];
    for (const f of rows) if (f.r2_key) r2Keys.add(f.r2_key);
  }
  const posts = (await db.prepare("SELECT id FROM social_posts WHERE user_id = ? AND image_url IS NOT NULL").bind(uid).all()).results || [];
  for (const p of posts) r2Keys.add(`amberone/social/${uid}/${p.id}.png`);
  const composioIds = (
    (await db.prepare("SELECT composio_connected_account_id AS id FROM connected_accounts WHERE user_id = ?").bind(uid).all()).results || []
  )
    .map((r) => r.id)
    .filter(Boolean);

  // Projects and teams nobody else uses go away completely.
  for (const id of removedProjects) {
    run("DELETE FROM project_comments WHERE project_id = ?", id);
    run("DELETE FROM project_messages WHERE project_id = ?", id);
    run("DELETE FROM project_tasks WHERE project_id = ?", id);
    run("DELETE FROM project_members WHERE project_id = ?", id);
    run("DELETE FROM files WHERE project_id = ?", id);
    run("DELETE FROM projects WHERE id = ?", id);
  }
  for (const id of removedTeams) {
    for (const table of ["calendar_events", "reminders", "lists", "list_items", "crm_contacts"]) {
      run(`UPDATE ${table} SET team_id = NULL WHERE team_id = ?`, id);
    }
    run("UPDATE projects SET team_id = NULL WHERE team_id = ?", id);
    run("DELETE FROM chores WHERE team_id = ?", id);
    run("DELETE FROM appointments WHERE team_id = ?", id);
    run("DELETE FROM automation_runs WHERE automation_id IN (SELECT id FROM automations WHERE team_id = ?)", id);
    run("DELETE FROM automations WHERE team_id = ?", id);
    run("DELETE FROM team_members WHERE team_id = ?", id);
    run("DELETE FROM teams WHERE id = ?", id);
  }

  // Their footprint in other people's projects and teams: membership goes, what they wrote stays under no name.
  run("UPDATE project_comments SET user_id = ? WHERE user_id = ?", DELETED_AUTHOR, uid);
  run("UPDATE project_messages SET user_id = ? WHERE user_id = ?", DELETED_AUTHOR, uid);
  run("UPDATE project_tasks SET assigned_user_id = NULL WHERE assigned_user_id = ?", uid);
  run("UPDATE project_tasks SET created_by = NULL WHERE created_by = ?", uid);
  run("DELETE FROM project_members WHERE user_id = ? OR lower(invited_email) = ?", uid, email);
  run("UPDATE chores SET assigned_user_id = NULL WHERE assigned_user_id = ?", uid);
  run("DELETE FROM team_members WHERE user_id = ? OR lower(invited_email) = ?", uid, email);

  // Personal data.
  run("DELETE FROM messages WHERE user_id = ?", uid);
  run("DELETE FROM conversations WHERE user_id = ?", uid);
  run("DELETE FROM list_items WHERE user_id = ?", uid);
  run("DELETE FROM lists WHERE user_id = ?", uid);
  run("DELETE FROM crm_interactions WHERE contact_id IN (SELECT id FROM crm_contacts WHERE user_id = ?)", uid);
  run("UPDATE crm_interactions SET user_id = NULL WHERE user_id = ?", uid);
  run("UPDATE appointments SET contact_id = NULL WHERE contact_id IN (SELECT id FROM crm_contacts WHERE user_id = ?)", uid);
  run("DELETE FROM crm_contacts WHERE user_id = ?", uid);
  run("DELETE FROM appointments WHERE user_id = ?", uid);
  run("DELETE FROM meeting_prep WHERE user_id = ?", uid);
  run("DELETE FROM reminders WHERE user_id = ?", uid);
  run("DELETE FROM calendar_events WHERE user_id = ?", uid);
  run("DELETE FROM automation_runs WHERE automation_id IN (SELECT id FROM automations WHERE user_id = ?)", uid);
  run("DELETE FROM automations WHERE user_id = ?", uid);
  for (const table of [
    "memories",
    "notes",
    "notifications",
    "briefings",
    "onboarding_state",
    "business_profiles",
    "social_posts",
    "connected_accounts",
    "files",
    "login_known_addresses",
    "password_resets",
    "email_verifications",
    "beta_invites",
    "sessions",
  ]) {
    run(`DELETE FROM ${table} WHERE user_id = ?`, uid);
  }

  // Records kept for payment and security reasons lose their link to the person.
  run("UPDATE billing_events SET user_id = NULL WHERE user_id = ?", uid);
  run("UPDATE audit_logs SET user_id = NULL WHERE user_id = ?", uid);
  const summary = {
    projectsHandedOver: handedProjects.length,
    projectsDeleted: removedProjects.length,
    teamsHandedOver: handedTeams.length,
    teamsDeleted: removedTeams.length,
    filesToRemove: r2Keys.size,
  };
  st.push(auditStatement(db, { userId: null, action: "account.deleted", resourceType: "user", resourceId: uid, meta: summary }));
  run("DELETE FROM users WHERE id = ?", uid);
  return { statements: st, r2Keys: [...r2Keys], composioIds, summary };
}
