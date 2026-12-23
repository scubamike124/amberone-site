# Connecting Google Calendar from the iPhone app (compliant flow)

## The actual problem
Veltplan's own sign-in is email and password, so there is no "Sign in with Google" for the account itself (and so Apple's
guideline 4.8 is not triggered by a Google login; confirm with App Review notes). Google is used only for the optional
**Google Calendar connection**: the page links to `/api/google-calendar-oauth`, which 302s to `accounts.google.com`. Inside the
iOS shell that navigation happens in the app's WKWebView, and Google refuses OAuth in embedded user agents
(`disallowed_useragent`; its "secure browsers" policy allows only the system browser: SFSafariViewController or
ASWebAuthenticationSession on iOS). Not verified against Google's live policy page (no Google calls were made); verify at the first device test.

## Why the current server flow cannot just be opened in the system browser
`google-calendar-oauth.js` authenticates the callback with the `ac_session` cookie and checks it equals the user who started the
flow. The system browser (Safari) has its own cookie jar, **not** the WKWebView's, so it is signed out: the callback returns
`login?next=/app`. Also never attach a Google account to "whoever the state belongs to" without proof the same device finished
the flow: an attacker could start a flow, send the link to a victim, and receive the victim's calendar.

## Design: system browser for consent, the signed-in app finishes it
1. In the shell, the Connect button does not navigate. The page (feature-detected with `window.Capacitor?.isNativePlatform()`) calls
   `POST /api/google-calendar-oauth` with `{ native: true }` from the WKWebView (cookie-authenticated). The server inserts the usual
   `oauth_states` row (state = nonce, 10-minute TTL, bound to that user) and returns `{ url }`: the Google consent URL with
   `redirect_uri=https://<host>/api/google-calendar-oauth` (unchanged, so the single Google redirect URI still applies) and the nonce
   prefixed `n_` so the callback knows it is a native flow.
2. The page opens `url` in the system browser through the shell (see "Shell side").
3. Google redirects the system browser to `GET /api/google-calendar-oauth?code=…&state=n_…`. With **no session cookie**, and
   a state that begins `n_` and is pending, the server does **not** exchange the code and does not attach anything. It answers with a
   redirect to the app's custom URL scheme: `com.amberone.veltplan://google-calendar?code=…&state=…` (fixed scheme, only those two
   query values, `Cache-Control: no-store`, `Referrer-Policy: no-referrer`).
4. The shell catches the URL (ASWebAuthenticationSession completes with it; for SFSafariViewController the App plugin's `appUrlOpen`
   event, then `Browser.close()`), and hands it to the page.
5. The page, still signed in, calls `POST /api/google-calendar-oauth/complete` with `{ code, state }` (cookie-authenticated). The
   server checks the pending row exists, is unexpired, **belongs to the signed-in user**, deletes it (single use), then exchanges the
   code with the same `redirect_uri` and stores the sealed tokens exactly as the web flow does. A link forwarded to someone else's
   phone fails here: their session is a different user.
6. The page shows "Google Calendar connected" (same banner as today).

## Web/server changes required (about 60 lines + tests; not made here, because they change an OAuth endpoint and need Google/device verification)
- `functions/api/google-calendar-oauth.js`: add the `native` POST branch (step 1), the unauthenticated `n_` callback branch (step 3), and
  a new `functions/api/google-calendar-oauth/complete.js` (step 5). The existing browser flow stays byte-for-byte for non-native use.
- `public/app.html` connections view: in the shell, replace the `<a href="/api/google-calendar-oauth">` navigation with the fetch +
  open + complete sequence; add the `com.amberone.veltplan` scheme to the page's allowed navigation only if SFSafariViewController is used.
- CSP: `connect-src 'self'` already covers the fetches. No inline script change beyond the connections view.
- Tests (offline, fetch mocked): native start returns a Google URL with state `n_…` bound to the user; the unauthenticated callback never
  exchanges the code and redirects only to the fixed scheme; `complete` refuses another user's state, an expired state, a reused
  state, and a code without a pending state; the browser flow is unchanged.

## Independent-review requirements for the implementation (design text only; nothing here is implemented)
An independent review of this design asked for four changes to `google-calendar-oauth.js` when it is built, plus two design upgrades:
1. **Native start.** Add `onRequestPost({ native: true })`, which returns `{ url }` and writes the `oauth_states` row with an `n_` state prefix.
2. **Native callback.** In `GET`, **before** the `getUserFromRequest` check: if the state starts with `n_` and is a pending row, do not exchange
   the code; 302 to the app link (carrying only `code` and `state`).
3. **Error branch.** Route the `error=` branch (the customer cancelled at Google) for `n_` states to the app link as well. Today it goes to
   `https://<origin>/app` inside the authentication sheet, which never closes. The first draft of this design omitted it.
4. **One exchange function.** Extract the exchange-and-store block into a shared function used by both the web `GET` and `/complete`, so the
   two paths cannot drift (same `redirect_uri`, same sealed storage, same audit row).
5. **Prefer a claimed https link over a custom scheme.** Use Apple's `ASWebAuthenticationSession.Callback.https(host:path:)` (iOS 17.4+; needs
   an Associated Domains entitlement and an `apple-app-site-association` file on the host). RFC 8252 section 7.2 prefers claimed https
   because any app can register a custom scheme. Keep `com.amberone.veltplan` only as a fallback for older iOS. (Unverified here: Apple and
   RFC pages were not reachable.)
6. **PKCE S256** as defence in depth: a `code_verifier` column on `oauth_states`, the `code_challenge` in the consent URL and the verifier
   sent at exchange. Even a hijacked scheme then yields a `code` that cannot be redeemed without the server-held verifier (it already needs
   the signed-in user and the server-held client secret).

## Shell side (the shell generator's job; Swift cannot be compiled or tested here)
- Capacitor `@capacitor/browser` (SFSafariViewController) is the zero-Swift option; the custom scheme return needs a user tap on a
  small "Open Veltplan" page, because iOS does not always follow custom-scheme 302s inside SFSafariViewController. **Preferred:**
  ASWebAuthenticationSession (`callbackURLScheme: "com.amberone.veltplan"`), which returns the callback URL to the app automatically;
  Capacitor has no first-party plugin for it, so either a maintained community plugin is chosen after a licence/maintenance check, or
  the shell adds a ~40-line local Capacitor plugin. Use `prefersEphemeralWebBrowserSession = false` so the customer's existing Google
  session can be reused.
- Register the URL scheme `com.amberone.veltplan` in `Info.plist` (`CFBundleURLTypes`); install `@capacitor/app` for `appUrlOpen`.
- `server.allowNavigation` stays empty: the WKWebView never visits Google.

## Owner-only (Google Cloud Console; cannot be automated or done offline)
1. Authorized redirect URI **exactly** `https://<host>/api/google-calendar-oauth` on the existing OAuth web client.
2. OAuth consent screen: app name **Veltplan — Day Planner**, logo, support email, authorized domain, Privacy `/privacy`, Terms `/terms`, home page `/`.
3. Verification (sensitive Calendar scope): Google may ask for a demo video of the consent flow, including on iPhone. Until verified, only test users can connect (the in-app connection will show Google's "unverified app" warning).
4. Decide whether to narrow the scope to read-only (see STORE-LISTING.md).
No iOS-type OAuth client is needed: the token exchange stays on the server with the web client's secret.
