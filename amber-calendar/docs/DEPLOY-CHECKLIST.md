# Veltplan — Day Planner: deploy-readiness checklist (owner, one ordered list)

Run top to bottom. Commands and rationale for each step are in `DEPLOY.md` (same step numbers in brackets). Nothing here has been
run against a live account; offline checks are green (`npm test`, `npm run preflight`, `npm run rehearse`, local `wrangler pages dev` + smoke).
Never paste a secret value into chat, an issue or this repository; names only.

## A. Decisions only the owner can make (before anything is created)
1. **Host name.** `https://<project>.pages.dev` works with no domain. A custom domain (e.g. a Veltplan domain) is optional and needs the zone in the same Cloudflare account. The iPhone app needs a **live HTTPS host first**, and the host fixes the Google redirect URI and the privacy/terms URLs.
2. **Name and trademark.** "Veltplan" has had no trademark, App Store or domain search. Decide before spending on a build.
3. **Logo.** `brand/` holds a placeholder mark. Approve or replace.
4. **Bundle id** (proposal `com.amberone.veltplan`) and whether the iOS project lives in `amberone-site` (this folder's repo) or a new repo (creating `amber-calendar` was refused 403 earlier).

## B. Cloudflare (free tier is enough; no spend)  [DEPLOY §0, §2–§8]
1. **API token scopes.** The token the vault holds was verified live but its scopes are unknown. Needed: Account → **Cloudflare Pages: Edit**, **D1: Edit**, **Workers Scripts: Edit**, **Account Settings: Read**; for a custom domain also Zone → **DNS: Edit** and **Zone: Read**. If one is missing, that is the single external requirement.
2. **Pages project** (direct upload, production branch `main`). Name `amber-calendar` can stay (customers never see it). [§2]
3. **D1 database** `amber-calendar` (a NEW database, never AmberOne's). Write its id into `wrangler.toml` in the working tree only. [§3] Then `npm run preflight -- --deploy` must show no placeholder-id failure.
4. **Migration order.** There is exactly one schema file and it is idempotent: (a) create the database, (b) `wrangler d1 execute amber-calendar --remote --file=./schema.sql` [§4] (the Functions also apply it on the first request after a cold start, so an older database picks up new indexes), (c) only if the owner wants AmberOne calendar rows copied: `scripts/migrate-from-amberone.mjs plan` then `verify` (offline, needs an export and a user list; `docs/EXTRACTION-PLAN.md`); a new product with no existing users skips (c).
5. **Secrets** (encrypted Pages secrets, names only) [§5]: required `TOKEN_ENCRYPTION_KEY` (generated, stored in the vault first) and `CRON_SECRET_HASH` (SHA-256 of the cron secret); the cron Worker gets `CRON_SECRET` and `CALENDAR_CRON_URL`.
6. **Deploy** `wrangler pages deploy public --project-name amber-calendar --branch main`, then the reminder cron Worker [§6, §7]. `/api/health` must show `db`, `tokenEncryption` and (within a minute) `reminderCron` true.
7. **Custom domain and DNS** if chosen; then redo the cron Worker's `CALENDAR_CRON_URL` with the final host [§8].

## C. Email (Resend)
1. In Resend: add and **verify the sender domain** (DNS records the dashboard lists: SPF, DKIM). Until then only Resend's test sender works.
2. Set secret `RESEND_API_KEY` (already in the vault for AmberOne) and **`EMAIL_FROM` = `Veltplan <address@your-verified-domain>`**. An old "Amber Calendar <…>" value would override the default and also name the reminder emails. Without these two, no email is sent (password reset then only works with the dev fallback, which must never be set in production).

## D. Google Calendar (optional feature; owner in Google Cloud Console)  [DEPLOY §9, `IOS-GOOGLE-AUTH.md`]
1. Authorized redirect URI exactly `https://<host>/api/google-calendar-oauth` on the existing OAuth web client.
2. Consent screen: name **Veltplan — Day Planner**, logo, support email, authorized domain, Privacy `/privacy`, Terms `/terms`.
3. Secrets `GOOGLE_CALENDAR_CLIENT_ID`, `GOOGLE_CALENDAR_CLIENT_SECRET`. Until Google verifies the screen only test users connect. (Interim without a new review: Composio's managed app via `COMPOSIO_API_KEY` + `COMPOSIO_GOOGLE_CALENDAR_AUTH_CONFIG_ID`.)
4. For the iPhone app the web flow must first gain the native branch in `IOS-GOOGLE-AUTH.md`; the console steps above are the same.

## E. The assistant (OpenAI)
`OPENAI_API_KEY` was **rejected** on the credential board (#2164), so "Ask Veltplan" answers that it is off. To switch it on the owner supplies a valid key (through Amber, never in chat) and sets the secret; nothing else changes. Turning it on sends assistant text and the calendar details it reads to OpenAI, which the privacy page already says.

## F. Legal and store pages (blocks deploy)  [`STORE-LISTING.md`]
Fill the blanks marked **OWNER TO FILL** in `public/privacy.html`, `public/terms.html`, `public/support.html`: legal entity, contact email, jurisdiction, effective date, backup retention, regional rights, warranty/liability, termination, minimum age (and fees if ever). `npm run preflight -- --deploy` fails until none remain. Outside-customer onboarding stays disabled until the owner lifts the legal clearance. Private enrollment also requires PRIVATE_SIGNUP_CODE_HASH and a separately held invite from Amber Vault; revoke the invitation after enrollment.

## G. Verify the live site
`curl https://<host>/api/health`, then `node scripts/smoke-live.mjs https://<host>` with the authorized private invite piped on stdin (23 checks; the throwaway account is deleted through the real deletion endpoint, so no row is left behind). Open `/privacy`, `/terms`, `/support` and the Account tab.

## H. Then the iPhone app (not before B6 passes)
Shell generated with the Amber One generator using `/tmp/claude-0/work/veltplan/SHELL-PARAMS.md`; White Glove registry entry (diff in `/tmp/claude-0/work/veltplan/REGISTRY-DIFF.md`); Apple App Store Connect record (owner, signed in); demo account for App Review created on the live site by the owner.

## Rollback  [DEPLOY §11]
Pages deployment rollback, D1 Time Travel restore, delete the cron Worker, or remove the domain. AmberOne is never touched.
