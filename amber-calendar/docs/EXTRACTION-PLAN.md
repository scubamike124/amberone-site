# Amber Calendar: extraction plan, parity matrix and migration

> Historical document, written when the product was called Amber Calendar. The product is now **Veltplan — Day Planner**; see [RENAME.md](RENAME.md). Names below are left as written.

Amber Calendar is a **separate personal and family calendar product** (website, installable web app, API) extracted from
the calendar that already works inside AmberOne. It is not a calendar added to AmberOne. This file records what the current
AmberOne implementation actually is (verified from source), what was extracted, what was added, what is still open and
how customer data moves without loss.

Source of truth for the extraction: `scubamike124/amberone-site` @ `c222800` (public repo, Cloudflare Pages Functions + D1).
Nothing in AmberOne was changed except two lines that keep this folder out of AmberOne's deployed files (see Safety).

## 1. Where the current calendar actually lives (verified by reading source)

| Repo | Calendar? | Evidence |
| --- | --- | --- |
| `amberone-site` | **Yes, this is the working calendar** | `functions/api/calendar.js`, `calendar-sync.js`, `google-calendar-oauth.js`, `functions/_lib/google-calendar.js`, `reminders.js`, `teams.js`, `talk.js`, `dashboard/calendar.html`, `schema.sql` / `ensureSchema` in `functions/_lib/core.js` |
| `amberone-api` | No | It is the separate Amber Autonomous API product (README, `openapi.json`); no calendar code |
| `amberai` (HQ) | Infrastructure and a different "calendar" only | `src/app/dashboard/calendar/page.tsx` is a **project-management due-date view** (milestones, tasks, deadlines, risks), not the personal calendar; it stays with Amber One project management. HQ provisions the Google Calendar auth config used by the Composio path: `scripts/setup-composio-auth-configs.ts`, vault key `COMPOSIO_GOOGLE_CALENDAR_AUTH_CONFIG_ID`. Blueprint (`docs/blueprints/AMBERONE_BLUEPRINT.md`, "Calendar Engine"): personal / family / executive / business, shared, recurring, smart reminders, conflict detection, travel time |

No written calendar-separation decision exists in any repository (it was recorded in the owner's memory, which this lane
cannot read). No native mobile app exists for AmberOne.

## 2. Inventory and parity matrix

Status uses: **implemented** (works as designed in source), **partial** (exists but with a real gap), **missing**.
"Verified" below means exercised by the tests in `test/` (120 tests, run locally, plus a local `wrangler pages dev` smoke).
Recorded production runs in the AmberOne repo (`docs/HANDS-ON-E2E.json`, 2026-08-19) are cited as prior evidence only; this lane did not re-run them.

| Capability | AmberOne today (path) | AmberOne status | Amber Calendar |
| --- | --- | --- | --- |
| Events: create / list / edit / delete, all-day, location, notes, people | `functions/api/calendar.js`, UI `dashboard/calendar.html` | implemented | Extracted into `_lib/events.js` + `api/calendar.js`. Verified |
| Month view | none (a flat "Upcoming" list) | missing | **New** month grid + day agenda in `public/app.html` (UI, not unit-tested) |
| Recurrence | keyword stored (`daily/weekly/monthly/yearly`); **never expanded**, so a weekly event showed once; no end date; no timezone | partial | **New** `_lib/recurrence.js`: expansion, `recurrence_until`, per-event IANA `timezone` (DST-correct), month-end clamping. Verified. Not an RRULE engine: exceptions to a single occurrence and RRULE import are open (below) |
| Reminders | `reminders.js`; linked to an event at create/edit | partial | Delivery fired **only when that customer opened the app** (`dispatchDueReminders` called from reminders/home/briefing); a repeating event reminded once. **New** `api/cron/reminders.js` + `cron-worker/` (all customers, every minute) and re-arming for repeating events (skips missed occurrences after an outage). HTML-escaped email body. Verified in tests; the Cron Trigger itself is **not deployed** |
| Sharing / family | `teams.js` (create, invite by email, accept, reject), `calendar_events.visibility` + `team_id`, in-app notification on share | implemented | Extracted. **New**: leave / remove member (AmberOne had none); a departing person's shared events become private. Verified, including isolation between customers |
| Family permissions | roles `owner/member/admin`; only the event owner edits or deletes | partial | Same rules kept (parity). `admin` carries no extra rights and there is no view-only or per-event editor role: open product decision |
| Conversational scheduling | `functions/api/talk.js`: OpenAI tool loop; `create_calendar_event` ignored recurrence, attendees, sharing and reminders; list ignored family events; no edit or delete | partial | `api/talk.js`: same loop (4 rounds), tools now call the same rules as the form (recurrence, attendees, reminder, update). The model has no authority it could be talked out of: it cannot delete (the customer's own Delete click does, see section 9), cannot share or change visibility, and reads event text as labelled untrusted data. Verified against a scripted model; **never run against live OpenAI** |
| Google Calendar: native OAuth | `google-calendar-oauth.js`; tokens stored as **plaintext JSON** in `connected_accounts.metadata_json`; callback matched `state` with `LIKE '%…%'` and did not bind it to the signed-in user | implemented, with security gaps | Extracted and hardened: tokens sealed with AES-GCM (`_lib/secretbox.js`, key `TOKEN_ENCRYPTION_KEY`, fails closed), exact single-use state bound to the user, `invalid_grant` flips the link to `needs_reconnect`. Verified (mocked Google) |
| Google Calendar: Composio path | `connected-services.js`, `composio.js`, `calendar-sync.js` | implemented | Extracted, Google Calendar only; Composio user id namespaced `amber-calendar:<id>` so AmberOne links are not reused. Verified (mocked) |
| Google sync | pull only, first 100 events, window hard-coded to -07:00, deletions never propagated | partial | Pagination, UTC window, cancelled events removed locally. **Still one-way (Google to Amber Calendar)**: push to Google is missing |
| Data model | `calendar_events`, `reminders`, `teams`, `team_members`, `connected_accounts`, `notifications`, `audit_logs`, `users`, `sessions`, `password_resets` | implemented | Same columns; **added** `recurrence_until`, `timezone`, `remind_minutes` (nullable); `migration_log`; unique index on `(user_id, external_source, external_id)`; billing and beta columns dropped. A test diffs every AmberOne column against this schema |
| Tests | **none for the calendar** (only scripts that hit live production with credentials: `scripts/verify-phase1-core.mjs`, `e2e-hands-on-full.mjs`) | missing | 120 local tests (none skipped), no network, no credentials |
| Accounts / auth | shared AmberOne accounts, cookie `ao_session`, plan gating and Stripe | implemented | Own accounts, cookie `ac_session`, hardened PBKDF2 and login code extracted unchanged. No billing |
| Website | `dashboard/*.html` inside AmberOne chrome | implemented | Own branded site: `public/` (landing, sign-in, sign-up, password reset, app) |
| Installable app | none | missing | Web app manifest and icon (home-screen install). Native store apps are **not built** (below) |
| Notifications, audit log | `notifications.js`, `writeAudit` | implemented | Extracted |
| Conflict detection, travel time, Microsoft / Outlook, executive / business calendars | blueprint only | missing | Out of scope; not started |

## 3. Extraction plan

1. **Reuse, do not rewrite.** Code was copied from `amberone-site` and edited in place; each file's header names its source and what changed. Reused as-is: auth/session/PBKDF2 (`_lib/core.js`), Composio client, Google token helpers, reminders dispatch, teams/invites, notifications, styles. Shared infrastructure: the same Cloudflare account, the existing Google OAuth client and Composio project, Resend, OpenAI, all through Amber Vault. No new service, library or paid API.
2. **Separate the product boundary.** Own folder, `package.json`, `wrangler.toml`, `schema.sql`, D1 database, Pages project, cookie, accounts, branding (`calendar.css`) and copy. A test fails the build if AmberOne cookies, billing, social, CRM, beta code or AmberOne's D1 id appear.
3. **Own repository.** The integration used by this lane cannot create repositories, so the code lives on a branch of `amberone-site` as `amber-calendar/`, kept out of AmberOne's deployed output. To move it, after the owner (or the coordinator) creates private `scubamike124/amber-calendar` (free): `git subtree split -P amber-calendar -b amber-calendar-only && git push <new-repo-url> amber-calendar-only:main`. The folder is self-contained; nothing imports from outside it. (The migration and parity tests run against a vendored AmberOne schema fixture, `test/fixtures/amberone-schema.sql`, so they never skip when the folder stands alone.)
4. **Do not touch AmberOne until parity is verified** (Section 5). AmberOne's calendar page, API and data remain exactly as they are.

## 4. Migration plan (no deletion anywhere)

Principles: read-only against AmberOne; opt-in per customer (separate product, separate accounts); ids preserved; no credential
or consent transferred; every copied table is counted and checksummed; every time value is normalised to the product's canonical UTC instant, with the original kept.

1. **Freeze nothing.** AmberOne keeps serving. Customers are migrated one by one, by request.
2. **Export (read-only, one command per table, owner-authorized credentials, run by automation):**
2. **Export (read-only, one command per table, owner-authorized credentials, run by automation).** Never `SELECT *` from `users` or `connected_accounts`: those tables hold password hashes, salts and OAuth/Composio tokens, and an export file must never contain them. Use explicit column lists (`<ids>` is the opted-in customers' ids):
   - `users`: `SELECT id, email, name, created_at, updated_at FROM users WHERE id IN (<ids>)` (no `password_hash`, `password_salt`, `password_iterations`, billing or plan columns).
   - `connected_accounts`: `SELECT id, user_id, provider, toolkit, status, created_at, updated_at, json_object('google_email', json_extract(metadata_json, '$.google_email')) AS metadata_json FROM connected_accounts WHERE toolkit = 'googlecalendar' AND user_id IN (<ids>)` (the tokens in `metadata_json` and the Composio ids are never selected; only the Google address shown on the "reconnect" card is kept).
   - `calendar_events` and `reminders`: `SELECT * FROM calendar_events WHERE user_id IN (<ids>)`, and the same for `reminders` (no secrets in these tables).
   - `teams`: `SELECT id, owner_user_id, name, created_at, updated_at FROM teams WHERE id IN (SELECT team_id FROM team_members WHERE user_id IN (<ids>) AND status = 'active') OR owner_user_id IN (<ids>)`.
   - `team_members`: every row of those same teams, including members who did **not** opt in: `SELECT id, team_id, user_id, role, invited_email, status, created_at FROM team_members WHERE team_id IN (<the team ids above>)`. The plan step turns a non-opted-in member's row into a **pending invitation**: `user_id` is cleared, `status` becomes `pending`, and `invited_email` is that member's existing `invited_email`, or, when it is empty, their address from `SELECT id, email FROM users WHERE id IN (<non-opted-in member ids>)` appended to `users.json` (id and email only; they are not migrated as users, so no account or data is created for them). They join by accepting the invitation with their own new account.
   Save as `<table>.json`.
   **Export from the remote D1 database (`wrangler d1 execute amberone --remote --json --command "<SELECT>"`).** It emits SQL NULL as JSON `null`, which is what the plan expects. Local `wrangler d1 execute --local --json` (3.114.15) is different: it writes every SQL NULL as the **text** `"null"`, which would be imported as the literal string `'null'` (a recurrence of `'null'`, an `external_id` of `'null'`, an `ends_at` that is not a time). So `plan` and `verify` read each table with a guard and refuse an export (exit 1, naming the table, column, count and example row ids) when a nullable, non-free-text column (`starts_at`, `ends_at`, `recurrence`, `recurrence_until`, `timezone`, `remind_minutes`, `attendees`, `team_id`, `external_id`, `external_source`, `due_at`, `notify_email`, `calendar_event_id`, `sent_at`, `invited_email`, `user_id` on team members, and the connection metadata columns) holds exactly `"null"`. Free-text columns (title, description, location, body, name) are not checked, since "null" can be a real value there. If you only have a local export, re-export it from the remote database; do not edit the files by hand.
3. **Plan:** `node scripts/migrate-from-amberone.mjs plan --export <dir> --users <ids.txt> --out <out>` writes `import.sql` and `report.json` (row counts and checksums, notes, `time_issues`). It touches no network.
   **Timestamps.** The product stores every time as a UTC ISO instant (`2027-03-01T18:00:00.000Z`) and compares them as text, so the plan normalises each time column it copies with the product's own helper (`functions/_lib/timestamps.js`, the code behind `toIsoInstant` and `normalizeUntil`; it is imported, not copied): `calendar_events.starts_at`, `ends_at`, `recurrence_until`, `reminders.due_at`, `sent_at`, and `created_at` / `updated_at` / `sent_at` on every copied table. Rules, in order:
   - offset or `Z` (`-08:00`, `-0800`, `Z`, RFC 2822 with GMT/UTC): converted exactly;
   - naive (`2027-01-13 09:00:00`, no offset): read as wall-clock time in the event's own `timezone` column when it has a valid one (a reminder uses its linked event's zone); a DST gap resolves forward (02:30 becomes 03:30), an overlap to the first occurrence. With no usable zone it is read as **UTC and flagged `naive_assumed_utc`**. The machine's own time zone is never used;
   - date-only (`2027-02-02`): that date's UTC midnight and `all_day = 1`, the same rule the Google sync uses (an end date stays the exclusive end, also UTC midnight). A date-only `recurrence_until` is the last millisecond of that day in the event's zone, as the API does on write;
   - anything else (`soon`, `2027-02-30`, a zone-less free-text date, a number): **the row is kept**, the canonical column is NULL, and it is listed in `report.time_issues.unparseable`. A NULL `starts_at` or `due_at` never matches a time window or the reminder cron; the customer (or support) repairs it through the normal edit, which requires a real value. The NOT NULL bookkeeping columns (`created_at`, `updated_at`) keep their original text instead and are listed the same way.
   Every original time value of an event or reminder is stored in the new nullable `legacy_values_json` column (`{"version":1,"raw":{...},"flags":[...]}`), so nothing is lost; it is NULL for rows created in the product. `starts_at` and `due_at` are nullable in the schema only for this case; the API still requires them on create. `social_posts` and other AmberOne tables are not copied, so none of their schedule columns are involved. **Before applying, read `report.time_issues`:** review `naive_assumed_utc` (the customer's zone is unknown; ask them) and `unparseable`.
4. **Precheck the target:** the new D1 must not already contain those emails (`SELECT email FROM users WHERE email IN (…)`); conflicts are resolved by hand, never overwritten.
5. **Apply:** `wrangler d1 execute amber-calendar --remote --file import.sql` (new database only).
6. **Verify:** export the same tables from the new database and run `node scripts/migrate-from-amberone.mjs verify --report <out>/report.json --target <dir>`. Exit 0 means every table's row count and checksum match **and** every migrated time value is right: the stored instant equals the parsed original (rebuilt from `legacy_values_json` with the same helper), no non-canonical time text remains except values the plan listed as unparseable, and the unparseable and naive-assumed counts equal the plan's. The output lists both (`time.unparseable`, `time.naive_assumed_utc`). Verify also checks, read-only, that the plan's `planned_columns` for users and connected accounts hold no password, token or secret column and that the copied connections carry no token or Composio link (a report from before this check, with no `planned_columns`, fails and must be re-planned). Verify only reads exports and never writes to or deletes from AmberOne or the new database. Spot check: each customer's next 30 days of events in AmberOne vs Amber Calendar (recurring events now show every occurrence, so compare series, not rows).
7. **Customer claims the account:** migrated accounts have an unusable password; the customer uses "Forgot password" to set one. No password hash is copied.
8. **Reconnect Google:** Google links arrive as `needs_reconnect` with tokens and Composio ids removed. The customer reconnects in one click (fresh consent for the new product). Flip to carrying tokens only if the owner decides same-consent continuity is acceptable (`--carry-google-connections` is intentionally not implemented).
9. **Families:** a family migrates only if its owner opted in. Members who did not opt in become pending invitations by email; events shared with a family that cannot be created become private (listed in `report.notes`).
10. **Transition:** run both for a full cycle (one reminder cycle and one Google sync). Only after verification passes for every migrated customer, and the owner approves, add an in-product pointer from AmberOne's calendar page to Amber Calendar. **Removing the AmberOne calendar surface or its data is a separate, later decision and is not part of this work.**

Rollback: because AmberOne is never modified, rolling back is "stop using the new product"; the new D1 can be dropped.

## 5. Parity gate before AmberOne's calendar surface may change

- [ ] Every migrated customer's `verify` run exits 0.
- [ ] Reminder cron deployed and one reminder per customer observed delivered with the app closed.
- [ ] Google reconnect and sync observed live for the owner's own account.
- [ ] Talk to Amber observed live once (create, move, delete).
- [ ] Owner approves the transition.

## 6. Blockers and external requirements (not worked around)

| Item | External requirement |
| --- | --- |
| Create `scubamike124/amber-calendar` (private, free) | This lane's GitHub integration cannot create repositories (HTTP 403). Needs the owner or coordinator session |
| New Cloudflare resources: Pages project, D1 database, Cron Trigger, domain | Deployment is not authorized in this task. `wrangler.toml` holds placeholders. Domain choice and DNS are an owner decision |
| Google OAuth for a new brand and domain | The existing OAuth client must list the new redirect URI `https://<domain>/api/google-calendar-oauth`, and its consent screen must name Amber Calendar. The calendar scope is a Google "sensitive" scope, so a changed consent screen can require **Google OAuth verification** before more than a handful of customers can connect. Composio's managed OAuth app (existing auth config) is the interim path that needs no new Google review |
| New secrets: `TOKEN_ENCRYPTION_KEY`, `CRON_SECRET_HASH` | Generated and stored through Amber Vault by automation; Google connect refuses to run without the first, the cron endpoint refuses every call without the second |
| Native iPhone / Android apps | Apple Developer and Google Play registration and review are external. The web app installs to the home screen today; a store app would wrap it |
| Pricing and billing | No decision exists, so no billing was built and none is required for sign-up. Charging needs a payment processor account decision |
| Outside-customer onboarding | Stays disabled until the owner lifts the existing legal clearance (repository directive). Nothing here enables public sign-up |

## 7. Open product work (not done)

Push changes to Google (two-way sync); exceptions to a single occurrence of a repeating event; RRULE/iCal import and export; reminders for family members on shared events (only the event owner is reminded; members get one notification when it is shared); view-only members and admin rights; conflict detection and travel time; notification preferences; Microsoft calendars.

## 8. Safety notes

- `scripts/assemble-dist.mjs` and `.assetsignore` in AmberOne gained `amber-calendar` so this folder cannot be published as static files with AmberOne. AmberOne's Pages Functions come from the repository-root `functions/` directory only.
- No workflow was added or changed. AmberOne's only workflow is a hand-run `workflow_dispatch`, so pushing this branch and opening a draft pull request starts no CI.
- No credential value is present in any file; a test scans for common key shapes.

## 9. Delivery and trust decisions (second independent review)

- **Reminders are at-most-once across a crash.** A due reminder is claimed (`pending` to `sent`, one changed row) before its in-app notice and email go out. If the worker dies between the claim and the delivery, that reminder stays `sent` and is not re-delivered. This is chosen on purpose: the claim is what stops two overlapping runs (a request handler and the every-minute cron) from sending the same reminder twice, and a duplicate customer-facing email is judged worse than the rare loss of one reminder to a hard crash in a window of a few milliseconds. Failures that are *reported* (provider error, thrown exception) are retried, up to 3 attempts. Behaviour unchanged; documented here and in the header of `dispatchOne` in `functions/api/reminders.js`.
- **Reminder email goes only to the customer's own account address**, never to an address a request names, and at most `EMAIL_DAILY_LIMIT` (20) per customer per UTC day; the in-app notice is not capped.
- **Talk to Amber cannot delete or share.** `delete_calendar_event` only records a single-use confirmation (15 minutes, bound to the signed-in customer); the customer's own request `{ "confirm_delete_id": ... }` performs the delete, and the id is never shown to the model. Tool arguments are copied from a field whitelist, so visibility, team, owner and source cannot be set by the model; events it creates are private. Everything read back to the model (titles, locations, notes that other people or Google wrote) is wrapped in `<untrusted_calendar_data>` and the system prompt says never to follow it.
- **Login, signup and forgot-password are rate limited** in D1 (`auth_attempts`). Third review: login counts failures only, per (email, client address) (10 per 15 minutes) and per address (20); IPv6 is keyed by /64. Knowing an email therefore cannot lock its owner out from another address; a per-email failure total across all addresses (100) only slows the answer by about a second, never refuses. Forgot-password is limited per (email, address) and per address and never drops the first request an address makes for an email in a window; over the limit it returns its normal generic reply without sending anything. Signup is unchanged (per email 10, per IP 20; a registered email is a 409 anyway).
- **Timestamps are strict on write.** Impossible dates, bare numbers and out-of-range years are 400s; a value with no offset is read in the event's timezone. `remind_minutes` must be a whole number from 0 to 40320. A migrated event or reminder whose time could not be read (NULL) can still be completed, renamed, deleted or given a date; the UI lists it as "Needs a date".

## 10. Residual risk (third independent review): model-driven edits

A model that reads injected event text (a title, location or note that someone else wrote, for example on a shared family event) can still **create or edit the signed-in customer's own events and reminders** through Talk to Amber, because those tools run with that customer's session. Deletes are not affected: they need the customer's own click. The untrusted-data wrapping and the field whitelist reduce the chance and the reach (private events only, never visibility, team or owner), but they do not remove it. This is documented, not changed. One mitigation is available as a **product decision** for the owner: require the customer's confirmation (the same single-use pattern as delete) for model-driven edits to events that are shared with a family, or for any model-driven edit at all.
