# Deploying Veltplan — Day Planner (repo name: amber-calendar)

Everything here runs unattended once an authorized Cloudflare API token exists. The offline checks (`npm run preflight`,
`npm test`) pass without one. Nothing in this file has been run against a live Cloudflare account yet; each step says what
was proven offline and what first runs live. Never print, log or commit a secret value.

## 0. What the automation needs (the only inputs)

| Input | Where it comes from |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | The existing authorized Cloudflare token, injected by Amber from the vault. Permissions: **Account → Cloudflare Pages: Edit**, **Account → D1: Edit**, **Account → Workers Scripts: Edit**, **Account → Account Settings: Read**; for a custom domain also **Zone → DNS: Edit** and **Zone → Zone: Read**. If the existing token lacks one of these, that is the single external requirement (see "Remaining external requirements") |
| `CLOUDFLARE_ACCOUNT_ID` | Same vault entry (or `GET /accounts` with the token) |
| Domain (optional) | An owner decision. Until chosen, the site runs on `https://<project>.pages.dev` (Pages prints the exact name; if `amber-calendar` is taken it adds a suffix) |

Secrets (names only; values never appear in this repository):

| Name | Required | Used for |
| --- | --- | --- |
| `TOKEN_ENCRYPTION_KEY` | **yes** | AES-GCM key material for Google tokens (min 16 chars). Generated at deploy. Losing it makes stored Google links unreadable (customers reconnect) |
| `PRIVATE_SIGNUP_CODE_HASH` | **yes for private registration** | SHA-256 hex of a high-entropy invite held in Amber Vault. Missing/invalid hash closes signup; never include the raw invite in a URL, repository, or log. |
| `CRON_SECRET_HASH` | **yes** | SHA-256 hex of the cron secret; `/api/cron/reminders` refuses every call without it |
| `OPENAI_API_KEY` | optional | Veltplan Assistant ("Ask Veltplan"). Absent: that feature says it is off |
| `RESEND_API_KEY`, `EMAIL_FROM` | optional | Password-reset and reminder email. Absent: no email is sent |
| `GOOGLE_CALENDAR_CLIENT_ID`, `GOOGLE_CALENDAR_CLIENT_SECRET` | optional | Native Google Calendar connect (needs the Google steps below) |
| `COMPOSIO_API_KEY`, `COMPOSIO_GOOGLE_CALENDAR_AUTH_CONFIG_ID` | optional | Google Calendar through Composio's managed OAuth app |

The optional values already exist in Amber Vault for AmberOne and are copied across by the same automation; `/api/health`
reports which features are on (`tokenEncryption`, `reminderCron`, `googleCalendarOAuth`).

**Dev-only variables, never set in production:** `ALLOW_RESET_URL_FALLBACK` (returns the password-reset link in the HTTP
response instead of emailing it) and `AUTH_SLOWDOWN_MS` (tests). `scripts/smoke-live.mjs` cannot detect them; do not create them.

Cloudflare Pages Functions have **no Cron Trigger support** (only Workers do), so reminders use the companion Worker in
`cron-worker/` that calls `POST /api/cron/reminders` every minute. That is the supported approach; no fallback is needed.

This follows the convention AmberOne's own deploy scripts already use (`scripts/pages-create-deploy.mjs`, `deploy-from-vault.mjs`,
`deploy-social-cron-worker.mjs`: wrangler with `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` exported from the vault), so the same
automation can run it; no new tool or account is introduced.

## 1. Preflight (offline, no token)

```
cd amber-calendar && npm ci && npm test && npm run preflight
```

`npm run preflight` must show 0 failures (two placeholder-id warnings are expected before step 3). It checks the Functions
bundle builds, schema applies twice, indexes, headers/CSP, `_routes.json`, cron wiring, secret names, committed secrets.

## 2. Create the Pages project (API)

```
curl -sS -X POST "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/pages/projects" \
  -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H "Content-Type: application/json" \
  --data '{"name":"amber-calendar","production_branch":"main"}'
```

Direct-upload project (no Git integration). Idempotent in practice: an "already exists" error means continue.

## 3. Create the D1 database and write its id

```
DB_ID=$(curl -sS -X POST "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/d1/database" \
  -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H "Content-Type: application/json" \
  --data '{"name":"amber-calendar"}' | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).result.uuid))')
sed -i "s/REPLACE_WITH_NEW_D1_ID/$DB_ID/g" wrangler.toml     # working tree only; do not commit the id
npm run preflight -- --deploy                                  # now fails on any remaining placeholder
```

This is a **new** database; never bind AmberOne's (preflight fails if the binding looks like AmberOne's). The same id is used for
`preview_database_id`, so a deployment from any branch other than `main` would write to this database: deploy only with `--branch main`.

## 4. Apply the schema

```
npx wrangler d1 execute amber-calendar --remote --file=./schema.sql
```

`schema.sql` is generated from `functions/_lib/schema.js`, was applied twice to an empty database by preflight (identical result)
and by `wrangler d1 execute --local`. Re-running it on the live database is safe (`IF NOT EXISTS`). The Functions also apply it on
first request after each cold start, so an older database picks up new indexes automatically.

> **Existing database with audit history (not needed for a fresh one):** before this release, `team.invite` audit rows stored the
> invitee's email address in `meta_json` (`{"email": ...}`), and account deletion cannot find those by user id. A brand-new database
> has none. If you ever migrate a database that was written by an older build, first run
> `UPDATE audit_logs SET meta_json = NULL WHERE action = 'team.invite' AND meta_json LIKE '%"email"%';` (review the count with a
> `SELECT COUNT(*)` first). Rows written by this build contain only the role.

## 5. Set the generated secrets (encrypted Pages secrets) and the Worker secret

```
openssl rand -base64 32 | tr -d '\n' > /dev/shm/tek      # store in Amber Vault as TOKEN_ENCRYPTION_KEY BEFORE continuing
openssl rand -hex 32    | tr -d '\n' > /dev/shm/cron     # store in Amber Vault as CRON_SECRET BEFORE continuing
npx wrangler pages secret put TOKEN_ENCRYPTION_KEY --project-name amber-calendar < /dev/shm/tek
sha256sum /dev/shm/cron | cut -d' ' -f1 | tr -d '\n' | npx wrangler pages secret put CRON_SECRET_HASH --project-name amber-calendar
shred -u /dev/shm/tek /dev/shm/cron
```

Before any private test deploy, generate a distinct random 32-byte (64 hex-character) invite in the existing authorized Vault, store it only there, and install its SHA-256 hex as the encrypted Pages secret `PRIVATE_SIGNUP_CODE_HASH`. Deliver the invite privately to the authorized tester or provision the owner via the authorized automation. Revoke/rotate the invite after enrollment; removing the hash closes registration without invalidating existing sessions. Never put the raw value in CLI arguments, logs, URLs, or Git. Do not enable a public release. An app invitation protects account creation; if the landing page itself must be inaccessible, require an independently verified existing private access policy before deploying.

The Worker secret in step 7 reads the same `/dev/shm/cron` file, so do step 7 before the `shred`, or re-read the value from the vault. The optional secrets (table above) are put the same way, value from the vault on stdin. `CRON_SECRET_HASH` is the SHA-256 of
`CRON_SECRET` exactly as `api/cron/reminders.js` compares them.

## 6. Deploy the site and Functions

```
npx wrangler pages deploy public --project-name amber-calendar --branch main
```

Run from `amber-calendar/`. Wrangler compiles `functions/` (`_routes.json` limits Functions to `/api/*`, everything else is static)
and applies the D1 binding from `wrangler.toml`. The bundle is ~158 KB (36 KB gzip) against the 3 MiB Workers Free limit.

## 7. Reminder cron (companion Worker)

```
cd cron-worker
npx wrangler deploy --var CALENDAR_CRON_URL:https://<site-host>/api/cron/reminders
npx wrangler secret put CRON_SECRET --name amber-calendar-cron < /dev/shm/cron     # run before step 5's shred, or re-read the value from the vault on stdin
```

`crons = ["* * * * *"]` is in `cron-worker/wrangler.toml` (1,440 invocations a day, inside Workers Free). (`wrangler deploy --dry-run --var`
was run offline and accepted the syntax.) Check: `curl https://amber-calendar-cron.<workers-subdomain>.workers.dev` returns
`{"ok":true,"service":"amber-calendar-reminders-cron",...}`; `/api/health` reports whether the cron secret is configured, not whether a trigger ran. Verify the actual scheduled invocation and successful callback in the existing Cloudflare logs; a failed HTTP callback now fails the scheduled invocation.

## 8. Domain and DNS (only once a domain is chosen)

```
curl -sS -X POST ".../accounts/$CLOUDFLARE_ACCOUNT_ID/pages/projects/amber-calendar/domains" -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  -H "Content-Type: application/json" --data '{"name":"calendar.example.com"}'
curl -sS -X POST ".../zones/$ZONE_ID/dns_records" -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H "Content-Type: application/json" \
  --data '{"type":"CNAME","name":"calendar","content":"amber-calendar.pages.dev","proxied":true}'
```

(Use the project's real `*.pages.dev` name from step 2.) The zone must be in the same Cloudflare account. Then redo step 7's
`--var CALENDAR_CRON_URL` with the new host and the Google redirect URI below.

## 9. Google Calendar (external requirement, cannot be automated)

The native connect uses the scope `https://www.googleapis.com/auth/calendar` plus `userinfo.email` (a Google *sensitive* scope).
1. In Google Cloud Console, on the existing OAuth client, add the authorized redirect URI **exactly** `https://<site-host>/api/google-calendar-oauth` (Google offers no API for editing a standard web OAuth client).
2. On the OAuth consent screen set the app name to **Veltplan — Day Planner**, with the new domain as an authorized domain, the privacy policy URL on that domain, and a support email.
3. Until Google **verifies** the consent screen, only listed test users (up to 100) can connect natively. Public use needs Google's verification (days to weeks, the calendar scope can require a demo video).
The interim path needing no new Google review is the Composio managed app (`COMPOSIO_API_KEY` + auth config id): customers connect through it; nothing else changes.

## 10. Verify, then smoke test

```
curl -sS https://<site-host>/api/health        # {"ok":true,"db":true,"tokenEncryption":true,"reminderCron":true,...}
# Pipe the invite from the authorized vault via stdin, not as a command-line argument.
node scripts/smoke-live.mjs https://<site-host> < /path/to/secure-temporary-invite
```

The smoke test (exit 0 only if all 23 checks pass) refuses to run unless the URL is given on the command line. It signs up
`smoke-<random>@amber-calendar-smoke.invalid`, logs in with a second session, creates / lists / deletes an event, logs out and
proves the session is rejected afterwards; it sends no email. It deletes its throwaway account through the real account-deletion endpoint . If a run dies before that step, remove leftovers with
`npx wrangler d1 execute amber-calendar --remote --command "DELETE FROM users WHERE email LIKE 'smoke-%@amber-calendar-smoke.invalid'"`
(sessions, events and reminders cascade). Local rehearsal: `npx wrangler d1 execute amber-calendar --local --file=./schema.sql`, then
`npx wrangler pages dev public --d1=DB=amber-calendar --local --port 8789 --binding TOKEN_ENCRYPTION_KEY=any-local-value-16+ --binding CRON_SECRET_HASH=<64 hex>`,
also bind `PRIVATE_SIGNUP_CODE_HASH` to a SHA-256 of a distinct synthetic local invite, and pipe that invite on stdin to `node scripts/smoke-live.mjs http://localhost:8789`.

## 11. Rollback

| Problem | Command |
| --- | --- |
| Bad deployment | `npx wrangler pages deployment list --project-name amber-calendar`, then roll back with `curl -X POST ".../accounts/$CLOUDFLARE_ACCOUNT_ID/pages/projects/amber-calendar/deployments/<previous-id>/rollback" -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN"` (or redeploy the previous commit with step 6) |
| Bad data change | D1 Time Travel: `npx wrangler d1 time-travel info amber-calendar` then `... restore amber-calendar --timestamp=<ISO time>` (30-day window) |
| Reminder cron misbehaving | `npx wrangler delete --name amber-calendar-cron` (the site keeps working; reminders are only dispatched when customers open the app) |
| Take the product offline | Remove the custom domain, or delete the Pages project; D1 data stays until the database is deleted. AmberOne is never touched by any step |

## Remaining external requirements

1. **A Cloudflare API token with the permissions in section 0.** Whether the existing token has Pages, D1 and Workers edit scopes is not knowable offline.
2. **A domain decision** (owner) and DNS in the same Cloudflare account; optional, `*.pages.dev` works meanwhile.
3. **Google:** the redirect URI and consent-screen branding edits in Google Cloud Console (owner or an authorized Google account), and Google verification before public use.
4. Legal clearance for outside customers stays disabled until the owner lifts it (repository directive); deployment does not enable public sign-up.
