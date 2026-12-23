# CSP follow-up: `script-src`

Status: **`script-src` is now enforced with SHA-256 hashes of the 29 inline scripts (branch `claude/amberone-security-round2`, D7).**
Section "The gap" below is the original analysis; it describes the state before that change. What shipped:

- `scripts/csp.mjs` computes the hash of every served page's inline script and writes the one-line policy into `_headers`
  (`npm run csp`). Only `script-src` was added (`'self'` plus hashes): no `default-src`, so images, styles, fonts and connections
  are not restricted and cannot break. `frame-ancestors`, `object-src` and `base-uri` are unchanged.
- `npm run test:csp` (and `build-check`, and `release-gate`, which deploy-clean runs) fail while `_headers` is stale, when any
  inline script has no matching hash, when a hash allows no page, when the line exceeds 1,950 characters (Cloudflare Pages
  limit: 2,000), or when a page gains an inline event handler, a `javascript:` URL, an external script, `eval`, a string timer,
  `document.write` or a dynamic `<script>`.
- Checked in a real browser (Chrome headless, `scripts/csp-browser-check.mjs`): all 38 served pages load with no CSP violation
  and an injected inline script on the login page is refused.
- Limits: the single line holds about 30 distinct inline scripts, so the next large page should load its code from
  `/assets/*.js` (same origin, already allowed) instead of growing the line. Anything that rewrites HTML at the edge (Rocket
  Loader, a Cloudflare Web Analytics beacon that injects a script, "Auto Minify" if it still exists on the zone) changes or adds
  scripts: `scripts/verify-live.sh --round2` fetches every page as served and compares hashes, so a rewrite is caught after
  deploy. Rollback is reverting `_headers` to the previous CSP line (one commit, one `deploy-clean`).
- Not done (still open, lower risk): `style-src` (inline `style=` attributes), and extracting inline scripts to files, which
  would let the policy drop the hashes.

Original analysis:

## The gap

`_headers` sends this on every response:

```
Content-Security-Policy: frame-ancestors 'self'; object-src 'none'; base-uri 'self'
```

There is no `script-src` (and no `default-src`), so the browser runs any script that reaches the page. Output escaping
(`AmberOne.esc`, `escapeHtml`), the navigation checks (`AmberOne.safeNext` / `safeUrl`) and the static scanners in
`scripts/projects.test.mjs` are the only line of defence against stored or reflected XSS. A missed escape therefore executes.
A real `script-src` is the backstop that turns a missed escape into a blocked script.

## Why it is not a one-line change

Adding `script-src 'self'` breaks the site, because every page ships its logic as an inline `<script>` block:

| Inventory (the page count is asserted by `npm run test:projects`, so this note cannot go stale) | Count |
| --- | --- |
| HTML pages with an inline `<script>` block | **29 pages** (of 38 HTML pages; the other 9 are static legal / marketing pages) |
| Inline `<script>` blocks | 29 (one per page) |
| Inline event-handler attributes (`onclick=` etc.) | 0 |
| `javascript:` URLs | 0 (and the scanner now keeps it that way) |
| External scripts from other origins | 0 (all `<script src>` are same-origin under `/assets/`) |
| Other origins used | `fonts.googleapis.com` (CSS) and `fonts.gstatic.com` (fonts) |
| Pages with inline `style="..."` | about 30 (needs `style-src 'unsafe-inline'` or a follow-up, see below) |

`script-src 'unsafe-inline'` would "fix" the header and protect nothing, so it is not an option.

## Migration plan

Cloudflare Pages serves static HTML, so a per-response nonce needs a Pages Function (or `_worker.js`) in front of the HTML.
Moving the inline code to external files avoids the nonce entirely and is the simpler of the two. Recommended order:

1. **Extract, do not rewrite.** For each of the 29 pages, move the inline block to `assets/pages/<page>.js` and load it with
   `<script src="/assets/pages/<page>.js" defer></script>`. The blocks already use `AmberOne` globals and no inline handlers,
   so this is a mechanical move. Do it in batches of about 5 pages and run `npm run test:projects` after each (the XSS scanner
   and the render probes read the extracted files too, once `pageScripts` is pointed at them).
2. **Report first.** Ship `Content-Security-Policy-Report-Only: default-src 'self'; script-src 'self'; style-src 'self'
   https://fonts.googleapis.com 'unsafe-inline'; font-src https://fonts.gstatic.com; img-src 'self' data: https:; connect-src 'self';
   frame-ancestors 'self'; object-src 'none'; base-uri 'self'` alongside the current header. Watch the reports for a week.
3. **Enforce `script-src 'self'`** (drop `Report-Only`, keep the `frame-ancestors`, `object-src` and `base-uri` directives).
   `style-src 'unsafe-inline'` can stay at first: inline styles are a much smaller risk than inline scripts.
4. **Optional, later:** replace inline `style=` attributes with classes and drop `style-src 'unsafe-inline'`.
5. **Guard it.** Add a `build-check` rule that fails when a page gains an inline `<script>` body or an inline `on*=` handler,
   so the policy cannot silently regress.

If extraction is not possible for a page (a generated or third-party snippet), use a nonce instead: a Pages Function wraps
the HTML response, generates a random nonce per request, injects it into the page's `<script nonce="...">` tags and the
`script-src 'nonce-...'` header. That needs the HTML to be served through a Function rather than as a static asset, so prefer step 1.

## Effort and risk

Step 1 is the bulk of the work (29 files, mechanical). The main risk is script load order: inline blocks run immediately after
`assets/app.js`, so extracted files must keep `defer` order or run on `DOMContentLoaded`. No customer-visible behaviour changes.
No new owner approval gate or recurring action is introduced by any step.
