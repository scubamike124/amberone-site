# Veltplan — Day Planner

> Renamed from **Amber Calendar** (2026-12-22). The customer-facing name is now *Veltplan — Day Planner* (short: *Veltplan*). Internal identifiers (directory, package, Pages/D1/Worker names, `ac_session`, the `amber-calendar:<id>` Composio namespace, `/api/*` paths, env var names) are deliberately unchanged so no account, session, connection or data is lost: see [docs/RENAME.md](docs/RENAME.md). The logo is a **placeholder** awaiting owner approval and trademark clearance.

A standalone personal and family calendar (website + installable web app + API), extracted from the calendar that already
runs inside AmberOne. Read [docs/EXTRACTION-PLAN.md](docs/EXTRACTION-PLAN.md) first: it holds the verified inventory of what
existed, the parity matrix, the migration procedure and the open blockers.

## What is here

- `functions/api/` Cloudflare Pages Functions: `calendar`, `reminders`, `teams` (family), `calendar-sync`, `google-calendar-oauth`, `connected-services`, `talk` (conversational scheduling), `notifications`, `auth/*`, `cron/reminders`, `health`.
- `functions/_lib/` shared logic: `events.js` (event rules), `recurrence.js`, `secretbox.js` (token encryption), `core.js` (auth, sessions, audit), `schema.js` (single source of truth for `schema.sql`), Google and Composio clients.
- `public/` the site and web app. `cron-worker/` the once-a-minute reminder trigger. `scripts/` schema generator and the AmberOne to Veltplan migration.

## Store readiness

`/privacy`, `/terms`, `/support` (static pages; blanks the operator must fill are marked OWNER TO FILL and block `preflight --deploy`),
in-app account deletion (`POST /api/account`, the Account tab), and the iPhone-app design notes: [docs/DEPLOY-CHECKLIST.md](docs/DEPLOY-CHECKLIST.md),
[docs/STORE-LISTING.md](docs/STORE-LISTING.md), [docs/IOS-GOOGLE-AUTH.md](docs/IOS-GOOGLE-AUTH.md), [docs/IOS-NATIVE-BRIDGE.md](docs/IOS-NATIVE-BRIDGE.md).

## Run the tests (no network, no credentials)

```
npm test          # Node >= 22.5: real functions against a node:sqlite D1 shim
```

Optional local runtime check with the real Workers runtime (needs `npm install` for wrangler):

```
npx wrangler d1 execute amber-calendar --local --file=./schema.sql
npx wrangler pages dev public --d1=DB=amber-calendar --local --binding TOKEN_ENCRYPTION_KEY=any-local-value-16+ --binding PRIVATE_SIGNUP_CODE_HASH="$(printf %s local-test-journey-invitation-not-a-real-secret | sha256sum | cut -d' ' -f1)"
```

Registration requires a private invitation; the synthetic invite in the local recipe is for local tests only. With the local site running on port 8789 (`npm run dev` uses it), `node scripts/journey-local.mjs http://localhost:8789 <cron secret>` takes three throwaway customers
through accounts and password reset, events, repeats, reminders delivered by the cron endpoint, a family and the Google Calendar
entry points (its header lists the bindings to start the site with). It calls no outside service and deletes what it creates.

## Deploy

[docs/DEPLOY.md](docs/DEPLOY.md) is the exact unattended procedure for an authorized Cloudflare token. Offline checks: `npm run preflight`
(bundle, schema, indexes, headers/CSP, cron, secrets), `npm run rehearse` (AmberOne to Veltplan migration against a real local D1),
and after deploying `node scripts/smoke-live.mjs <base-url>`. After editing an inline `<script>` in `public/*.html` run `npm run csp`
(the Content-Security-Policy in `public/_headers` pins each inline script by hash).

## Configuration (names only; values come from Amber Vault, never from this repo)

`TOKEN_ENCRYPTION_KEY`, `CRON_SECRET_HASH` (SHA-256 of the cron secret), `GOOGLE_CALENDAR_CLIENT_ID`, `GOOGLE_CALENDAR_CLIENT_SECRET`,
`COMPOSIO_API_KEY`, `COMPOSIO_GOOGLE_CALENDAR_AUTH_CONFIG_ID`, `OPENAI_API_KEY`, `RESEND_API_KEY`, `EMAIL_FROM`.
Features whose configuration is missing say so plainly instead of pretending (`/api/health` reports which are on).

## Boundaries

Own accounts, own database, own cookie (`ac_session`), own branding. It never binds AmberOne's database and has no billing,
social, CRM or beta code; `test/boundary-and-schema.test.mjs` enforces this.
