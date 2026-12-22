/** Extracted from amberone-site functions/_lib/team-gate.js @ c222800 (plan gating dropped: no plan gate here). */
export async function userIsTeamMember(db, userId, teamId) {
  if (!db || !userId || !teamId) return false;
  const row = await db
    .prepare("SELECT 1 AS ok FROM team_members WHERE team_id = ? AND user_id = ? AND status = 'active' LIMIT 1")
    .bind(teamId, userId)
    .first();
  return Boolean(row);
}
