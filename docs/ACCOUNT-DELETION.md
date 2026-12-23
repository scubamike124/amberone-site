# Account deletion

`POST /api/auth/delete-account` with `{ "password": "...", "confirm": "DELETE" }` (button: Dashboard → Settings → Delete account).
Needed for App Store guideline 5.1.1(v) and good practice anyway. Code: `functions/_lib/account-deletion.js`; tests:
`npm run test:deletion` (`scripts/account-deletion.test.mjs`, fakes Stripe, Composio and R2, no network).

| Data | What happens |
|---|---|
| Sign-in row, sessions, reset and magic-login tokens, beta invites, known addresses | deleted |
| Conversations/messages, memories, notes, lists, reminders, calendar, notifications, briefings, onboarding, business profile, CRM contacts and interactions, appointments, meeting prep, automations, social posts, connected-service rows | deleted |
| Uploaded files and generated social images | deleted from the database and from R2 (after the database commit; failures are logged) |
| Composio connections | disconnected at Composio when `COMPOSIO_API_KEY` is set (best effort) |
| Live Stripe subscription | cancelled at Stripe first (`DELETE /v1/subscriptions/{id}`, no proration, no final invoice). If Stripe is unreachable or unconfigured the deletion is refused and nothing is removed |
| Project or team the person owns that other active members use | handed to the longest-standing admin, else member |
| Project or team nobody else uses | deleted with tasks, comments, messages, chores and files |
| Comments and messages written in other people's projects | kept, author shown as `deleted`; tasks lose their assignee/creator |
| Memberships and pending invitations to the person's email | deleted |
| `billing_events` (payment records) | kept, link to the person removed |
| `audit_logs` (security trail) | kept, link removed; an `account.deleted` row records counts only |
| Stripe customer, invoices at Stripe | not touched here (Stripe keeps them for tax/legal retention) |

Safeguards: current password required (5 wrong tries per account per 15 minutes, per-address limit), typed `DELETE`, beta
accounts excluded (the owner revokes the invite), all database work in one transaction.

Open owner decisions: how long payment records are kept (legal/tax advice, not decided here); whether the privacy policy page
should describe deletion (policy wording is not drafted here); whether shared-project text written by a deleted person should
be removed instead of anonymised.
