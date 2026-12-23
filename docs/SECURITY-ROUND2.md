# Security round 2 (D3, D4, D7)

Branch `claude/amberone-security-round2`, on top of `claude/amberone-review-fixes` (334d47b). Tests: `npm run test:round2`,
`npm run test:csp`, plus the updated `test:ratelimit` and `test:tokens`.

## D3: nobody can delay the owner's password reset or lock the owner out
- Reset mails are throttled per (account, requesting address) (2 per 15-minute window) and per requesting address (20 per window,
  as before). The old shared per-account limit (one mail per 5 minutes, six per day, whoever asked) let anyone who knew an email
  silence that person's reset.
- A distributed flood is bounded by one mailbox-protection cap: 24 mails per account per 24 hours caused by addresses the account
  has never signed in from or reset from. The account's own known addresses are exempt. A newer request no longer withdraws an
  older link (that was the second way to delay the owner); using any link withdraws all the others. Every reply stays the same
  generic 200 whether or not the address exists, and the work still happens after the reply (no timing or existence oracle).
- A completed reset records the address it came from as the customer's own, so the failed-login ceiling (300+ failures per
  email in 15 minutes refuses UNKNOWN addresses) can no longer keep the owner out: reset, then sign in from the same address.
  The ceiling itself is unchanged (it protects against distributed guessing).
- Signup's per-email counter is per (email, address), like login and forgot-password: strangers cannot use up an address's
  signup attempts.

## D4: invitations need a verified address (nothing else does)
- Signup does not prove that the registrant owns the address, so whoever registered an invited address first could accept its
  pending project or family invitation. Now `users.email_verified_at` must be set to see, accept or decline an invitation
  (`GET ?action=invites` returns `{ invites: [], verification_required: true }`, accept/reject return 403
  `email_unverified`; the reply does not depend on whether an invitation exists). Invitation notifications to unverified accounts
  carry no project, team or inviter name.
- Verification: `POST /api/auth/verify-email {action:"request"}` mails a six-digit code to the account's address; `{action:"confirm", code}`
  checks it. Signed-in only, so a code that reaches the real owner of an address someone else registered cannot verify that
  account; 1 code per minute and 5 per day per account, 5 guesses per code, 15 minutes, stored hashed. Completing a password reset
  also verifies the address (the real owner who resets an address an attacker registered takes the account and ends the
  attacker's sessions). The invitation panels on Projects and Family show the small "email me a code" form.
- Existing accounts are unverified: they verify once, only if and when they are invited. Signup, login and everything else are
  unchanged. This is a customer-side step (no owner approval, no recurring action, no renewal).
- Needs mail to work (`RESEND_API_KEY`); with no mail key the request answers 503 and nothing is stored.

## D7: `script-src`
See docs/CSP-FOLLOWUP.md. Hash-based, generated, tested, release-gated, browser-checked.

## Deployment notes
- New table `email_verifications` and column `users.email_verified_at` are created by `ensureSchema` on first request (same
  mechanism as the other columns); `schema.sql` documents the table.
- After deploy run `scripts/verify-live.sh --round2` (read-only).
