# Veltplan — Day Planner: store-listing inputs

Everything below is derived from the code in this folder (file names given) so it can be pasted into App Store Connect and the
Google consent screen. Items marked **OWNER** cannot be derived and are not invented here.

## URLs (host not chosen yet; the paths are fixed)

| Field | Path on the live host | Notes |
| --- | --- | --- |
| Privacy Policy URL (Apple, Google consent screen) | `/privacy` | `public/privacy.html`. 16 fields marked "OWNER TO FILL" |
| Terms of Use URL (Google consent screen; Apple EULA field if custom) | `/terms` | `public/terms.html`. Blanks: entity, contact, jurisdiction, date, warranty/liability, termination, minimum age, fees |
| Support URL (Apple, required) | `/support` | `public/support.html`. Needs the contact address filled |
| Marketing URL (Apple, optional) / Google "application home page" | `/` | `public/index.html` |
| Account deletion (Apple 5.1.1(v)) | in the app: **Account** tab (`/app?view=account`) | `POST /api/account` (`functions/api/account.js`); password + typed DELETE |

`npm run preflight` warns while any blank remains and **fails with `--deploy`**, so a live site cannot ship with blanks.

## App Store Connect fields

- **Name:** Veltplan — Day Planner (22 of 30 characters). Name availability on the App Store is unchecked; trademark clearance has not been done.
- **Subtitle idea (≤30):** Family calendar & reminders.
- **Bundle id (proposal):** `com.amberone.veltplan` (**OWNER** decision; must also be registered with Apple).
- **Primary category / age rating / pricing / territories:** **OWNER**. The code has no payment, ads or analytics. Family sharing means invited people can see events a customer chooses to share (relevant to the age-rating questions).
- **Review notes (draft):** "Veltplan is a personal and family calendar. Sign in with the demo account below. Device reminders: Account tab → Turn on device reminders (iOS notification permission is asked only then). Delete account: Account tab → Delete account." The **demo account must be created by the owner on the live site**; no credentials are written anywhere in this repository.
- **App Review 4.2 note:** the native additions are local notifications for reminders (see `IOS-NATIVE-BRIDGE.md`).
- **Encryption (export compliance):** the app only uses HTTPS and the platform's standard cryptography; whether that qualifies for the exemption is **OWNER** to confirm in the questionnaire.

## App Privacy ("nutrition label") answers, from the code

Data is **not used for tracking**; there is no advertising or analytics code (a test pins this). All of it is linked to the customer's account and used for **App Functionality**.

| Apple data type | Collected? | Where in the code |
| --- | --- | --- |
| Contact Info: Email Address | Yes | `users.email`; reminder and reset email go to it (Resend) |
| Contact Info: Name | Yes (optional) | `users.name` |
| User Content: Other User Content (events, notes, places, reminders, family names, names of people) | Yes | `calendar_events`, `reminders`, `teams` |
| User Content: Google Calendar events (title, notes, place, times) copied in by one-way sync | Only if the customer connects Google | `calendar-sync.js` |
| Identifiers: User ID | Yes | `users.id`, session cookie `ac_session` |
| Other: network address | Yes, transiently, for rate limiting and as hashes of up to 10 sign-in addresses | `rate-limit.js` |
| Usage Data, Diagnostics, Location, Contacts, Photos, Health, Financial, Browsing/Search history | No | no code collects them |
| Sent to a third party | OpenAI (assistant text and the calendar details it reads, only while the assistant is enabled), Resend (email address and message), Google (Calendar; and Google Fonts receives the IP address when a page loads), Composio (only if configured) | `talk.js`, `forgot-password.js`, `reminders.js`, `google-calendar.js`, `composio.js`, page `<link>` to fonts |

Recommended follow-up (not done here): self-host the two web fonts so Google Fonts receives nothing, which removes one third-party disclosure.

## Google OAuth consent screen (OWNER; Google console)

- App name **Veltplan — Day Planner**; support email; developer contact email.
- Application home page: `/`. Privacy policy: `/privacy`. Terms: `/terms`. Authorized domain: the chosen host's registrable domain.
- Scopes the code requests (`functions/_lib/google-calendar.js`, pinned by a test against the privacy page): `https://www.googleapis.com/auth/calendar` (**sensitive**) and `https://www.googleapis.com/auth/userinfo.email`. The code only **reads** events. A narrower scope (`calendar.readonly` or `calendar.events.readonly`) would match what the code does and may ease Google's verification; changing it means editing the constant and the privacy page together (the test enforces that). Not changed here because the choice is the owner's.
- Redirect URI to authorize: `https://<host>/api/google-calendar-oauth`.
- Until Google verifies the consent screen only listed test users can connect.

## Decisions that belong to the owner or counsel (not changed in code)
- **Google scope.** The code requests the full `https://www.googleapis.com/auth/calendar` scope but only reads events. The independent
  review recommends `calendar.events.readonly`, which eases Google verification. Changing it means changing the constant and the privacy
  page list together (a test enforces that both agree). Owner decision.
- **Ownership wording.** The terms say events "remain yours". That is an ownership/licence statement and needs counsel's review.
