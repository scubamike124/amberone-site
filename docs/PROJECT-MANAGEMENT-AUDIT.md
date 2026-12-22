# Amber One project management: audit and calendar-extraction record (2026-12-22)

Scope: assignment, deadlines, teams, permissions and project workflows in this repository. Calendar code is **not** modified.

## What exists (reused, not rebuilt)

| Area | Implementation |
|---|---|
| Projects, members, tasks, comments, messages, files | `functions/api/projects.js`, tables created by `ensureSchema` in `functions/_lib/core.js`, UI `dashboard/projects.html`, files via `functions/api/files.js` (project membership enforced) |
| Roles | project: owner / admin / member / viewer. Viewers are read-only; admins manage; the owner is protected |
| Teams (family / household / business roster) | `functions/api/teams.js`, `functions/_lib/team-gate.js` |
| Notifications, audit log, plan gating | `createNotification`, `writeAudit`, `requirePlan` in the shared core |

## Gaps found and fixed in this change

1. A task could be assigned to **any user id**, including a user in another customer's account, which also sent them a notification. Assignees must now be active members of the project.
2. Assignee and due date could never be cleared (`COALESCE` update). Updates now apply only the fields sent; `null` clears.
3. Project and task statuses/dates were unvalidated. Project status is now `active|on_hold|completed|archived`; task status `open|done|reopened` (`complete`/`completed` map to `done`); dates must parse.
4. Deadlines were stored but never surfaced. Added `overdue` flags, `GET /api/projects?action=due&days=N` (the caller's own open tasks, earliest first, overdue included), a "due soon" panel, and a "Project tasks due" line in the daily briefing (`functions/_lib/briefing.js`).
5. No way to change a member's role, remove a member, leave a project or cancel an invite. Added `member_role` and `member_remove` (status becomes `removed`, so the audit trail stays and the person can be re-invited; the removed person's tasks are unassigned, not deleted).
6. `team_id` on a project was accepted without checking membership. It now requires active membership of that team. Added `invite_team` (pending invites to the linked team's active members, idempotent).
7. Teams had no role change or removal. Added `set_role` and `remove_member` (owner removes or changes roles; members can leave; the owner is protected).
8. Deleting a project left uploaded files pointing at a dead project; they are now detached and kept.
9. Task and project changes were mostly unaudited. Added `project.task_create`, `task_assign`, `task_update`, `task_delete`, `member_role`, `member_remove`, `member_leave`, `invite_accept`, `invite_team`, `update`, `delete`.
10. `schema.sql` lacked the project tables that `ensureSchema` creates, so a fresh `db:migrate` database differed. Mirrored (all `IF NOT EXISTS`, no change to existing data).

## Still missing (not done here)

- Invites and assignment notices are in-app only. Email delivery needs the existing optional Resend integration to be configured by the account owner.
- No scheduled push of deadline reminders (the cron worker only runs social posting). Deadlines surface in the dashboard, API and briefing instead. A reminder cron would be a new scheduled workflow: out of scope without owner approval.
- No recurring tasks, task dependencies, kanban or Gantt views, time tracking. If these are wanted, evaluate an open-source engine (for example OpenProject, GPL-3) before building. No OpenProject integration and no "Amber One split blueprint" exist in `amberone-site`, `amberone-api` or `amberai` (searched the code, docs and issue/PR titles), so none could be reused.
- `schema.sql` still lacks the `files` table that `ensureSchema` creates (pre-existing drift).
- Team roster changes do not automatically change project membership (project membership is explicit by design).

## Calendar extraction: what removal would touch (nothing changed here)

Surfaces: `dashboard/calendar.html`, nav links in `assets/dash-chrome.js` and `dashboard/index.html` (preview card), `dashboard/onboarding.html`, executive/business dashboard pages.
API: `functions/api/calendar.js`, `calendar-sync.js`, `google-calendar-oauth.js`, `meeting-prep.js`, plus calendar tools in `talk.js`, calendar blocks in `home.js`, `search.js`, `briefing.js`, `onboarding.js`, `connected-services.js`, `social-posts.js` / `social-schedule.js` (`calendar_event_id`), and `_lib/google-calendar.js`, `_lib/composio.js`.
Data: `calendar_events` (with `team_id`, `attendees`, `visibility`), `meeting_prep` (FK to `calendar_events`), `reminders`, the `calendar_event_id` column on `social_posts`, Google Calendar connections in `connected_accounts`.
Preconditions before any removal: (1) the standalone product serves every current calendar feature (CRUD, Google sync, recurrence, reminders, team/family sharing, meeting prep); (2) all `calendar_events`, `meeting_prep` and connection rows are copied and verified by count and checksum, with the original tables left untouched until sign-off; (3) Amber One keeps working through a compatibility path (redirect or API proxy) during a transition window, so briefings, search, talk tools, social scheduling and onboarding do not break; (4) customers are told and calendar-bearing subscriptions are honoured; (5) rollback is possible.
