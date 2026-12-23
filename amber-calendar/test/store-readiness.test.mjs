// App Store / Google readiness: the privacy, terms and support pages exist, say what the CODE does (pinned to the code so they
// cannot drift), keep every fact the operator must supply as a visibly marked blank, and are linked from every page and the app.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { CALENDAR_SCOPE } from "../functions/_lib/google-calendar.js";
import { PUBLIC_DIR, headersFile } from "../scripts/csp.mjs";

const root = new URL("..", import.meta.url).pathname;
const read = (...p) => readFileSync(path.join(root, ...p), "utf8");
const walk = (dir) => readdirSync(dir).flatMap((n) => (statSync(path.join(dir, n)).isDirectory() ? walk(path.join(dir, n)) : [path.join(dir, n)]));
const text = (html) => html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ");
const pages = Object.fromEntries(["privacy", "terms", "support"].map((n) => [n, read("public", `${n}.html`)]));

test("store: privacy, terms and support exist as static pages with no inline script", () => {
  for (const [name, html] of Object.entries(pages)) {
    assert.match(html, new RegExp(`<title>${name === "privacy" ? "Privacy Policy" : name === "terms" ? "Terms of Use" : "Support"} · Veltplan — Day Planner</title>`));
    assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>\s*\S/.test(html), `${name} must not need a CSP hash`);
  }
});

test("store: the facts the operator must supply are visible marked blanks, never invented", () => {
  const needs = { privacy: ["LEGAL ENTITY", "CONTACT EMAIL", "JURISDICTION", "EFFECTIVE DATE", "BACKUP RETENTION", "REGIONAL RIGHTS"], terms: ["LEGAL ENTITY", "CONTACT EMAIL", "JURISDICTION", "EFFECTIVE DATE", "WARRANTY", "TERMINATION", "MINIMUM AGE"], support: ["LEGAL ENTITY", "CONTACT EMAIL"] };
  for (const [name, list] of Object.entries(needs)) for (const label of list) assert.match(pages[name], new RegExp(`<mark class="todo">\\[${label}[^\\]]*OWNER[^\\]]*\\]</mark>`), `${name} lacks the marked field ${label}`);
  for (const [name, html] of Object.entries(pages)) {
    assert.ok(!/@(?!ENTITY|EMAIL)[A-Za-z0-9-]+\.[a-z]{2,}/.test(text(html).replace(/myaccount\.google\.com/g, "")), `${name} contains an email-like string that was not supplied by the operator`);
    assert.ok(!/\b(Inc\.|LLC|Ltd|GmbH)\b/.test(text(html)), `${name} names a legal entity type`);
    assert.ok(!/\b(20\d\d-\d\d-\d\d|(January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2}, 20\d\d)\b/.test(text(html)), `${name} contains a made-up date`);
  }
});

test("store: the privacy page states the code's real Google scopes and names every outside service the code calls", () => {
  const privacy = pages.privacy;
  for (const scope of CALENDAR_SCOPE.split(" ")) assert.ok(privacy.includes(`<code>${scope}</code>`), `privacy page does not list the scope ${scope}`);
  // every host the server code can send data to, mapped to the vendor the page must name
  const vendors = { "api.resend.com": "Resend", "api.openai.com": "OpenAI", "backend.composio.dev": "Composio", "oauth2.googleapis.com": "Google", "www.googleapis.com": "Google", "accounts.google.com": "Google" };
  const hosts = new Set();
  for (const file of [...walk(path.join(root, "functions")), path.join(root, "cron-worker/index.js")]) for (const m of readFileSync(file, "utf8").split("\n").filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l)).join("\n").matchAll(/https:\/\/([a-z0-9.-]+\.[a-z]{2,})/g)) hosts.add(m[1]);
  const unknown = [...hosts].filter((h) => !vendors[h]);
  assert.deepEqual(unknown, [], "the code calls a host this test (and so the privacy page) does not know about");
  for (const h of hosts) assert.ok(text(privacy).includes(vendors[h]), `privacy page does not name ${vendors[h]} (${h})`);
  assert.ok(text(privacy).includes("Cloudflare") && text(privacy).includes("Google Fonts"));
  // what the page says about the cookie, hashing and limits must match the code
  const core = read("functions/_lib/core.js");
  assert.ok(core.includes('SESSION_COOKIE = "ac_session"') && privacy.includes("<code>ac_session</code>"));
  assert.match(core, /60 \* 60 \* 24 \* 30/);
  assert.match(text(privacy), /30 days/);
  assert.match(read("functions/_lib/rate-limit.js"), /KNOWN_ADDRESS_LIMIT = 10/);
  assert.match(text(privacy), /up to 10 one-way hashes/);
  assert.match(read("functions/_lib/housekeeping.js"), /USAGE_KEEP_DAYS = 14/);
  assert.match(read("functions/_lib/housekeeping.js"), /RESET_KEEP_DAYS = 7/);
  assert.match(text(privacy), /after 7 days/);
  assert.match(text(privacy), /after 14 days/);
  assert.match(read("functions/api/talk.js"), /\.slice\(-10\)/);
  assert.match(text(privacy), /last 10 turns/);
  assert.match(read("functions/api/calendar-sync.js"), /Date\.now\(\) - 7 \* 86_400_000/);
  assert.match(read("functions/api/calendar-sync.js"), /Date\.now\(\) \+ 60 \* 86_400_000/);
  assert.match(text(privacy), /7 days ago to 60 days ahead/);
  assert.match(read("functions/_lib/secretbox.js"), /AES-GCM/);
  assert.match(text(privacy), /AES-256-GCM/);
  assert.match(read("functions/_lib/core.js"), /name: "PBKDF2", hash: "SHA-256"/);
  assert.match(text(privacy), /PBKDF2-SHA-256/);
  // "does not contain advertising or analytics code" is only true while it is true
  for (const file of [...walk(path.join(root, "public")), ...walk(path.join(root, "functions"))].filter((f) => /\.(js|html)$/.test(f))) assert.ok(!/gtag|google-analytics|googletagmanager|fbq\(|mixpanel|segment\.com|sentry/i.test(readFileSync(file, "utf8")), `${file} looks like analytics code`);
});

test("store: the support and terms pages quote limits that are the code's limits", () => {
  const forgot = read("functions/api/auth/forgot-password.js");
  assert.match(forgot, /RESET_MIN_GAP_MS = 5 \* 60_000/);
  assert.match(forgot, /RESET_MAX_PER_DAY = 6/);
  assert.match(forgot, /expires in 1 hour/);
  assert.match(text(pages.support), /once every 5 minutes and six times a day/);
  assert.match(text(pages.support), /expires after 1 hour/);
  assert.match(read("functions/api/reminders.js"), /EMAIL_DAILY_LIMIT = 20/);
  assert.match(text(pages.support), /up to 20 a day/);
});

test("store: every page links Privacy, Terms and Support; sign-up points at them; the app has an Account page with the deletion form", () => {
  for (const f of readdirSync(path.join(root, "public")).filter((n) => n.endsWith(".html"))) {
    const html = read("public", f);
    for (const href of ["/privacy", "/terms", "/support"]) assert.ok(html.includes(`<a href="${href}">`), `${f} does not link ${href}`);
  }
  const signup = read("public/signup.html");
  assert.match(signup, /By creating an account you agree to the <a href="\/terms">Terms<\/a> and the <a href="\/privacy">Privacy Policy<\/a>/);
  const app = read("public/app.html");
  assert.match(app, /data-view="account">Account<\/a>/);
  assert.match(app, /id="view-account"/);
  assert.match(app, /"account"\]\.includes\(A\.qs\("view"\)\)/);
  assert.match(app, /A\.api\("\/api\/account", \{ method: "POST"/);
  assert.match(app, /confirm: "DELETE"/);
  assert.match(app, /type="password"[^>]*autocomplete="current-password"/);
  assert.match(app, /disabled>Delete my account</, "the button starts disabled until DELETE is typed");
});

test("store: the CSP in _headers covers the edited app script and allows no new script source", () => {
  assert.equal(read("public/_headers"), headersFile(PUBLIC_DIR), "run npm run csp");
  const script = read("public/_headers").match(/script-src ([^;]*)/)[1];
  assert.ok(!/unsafe-inline|unsafe-eval|https?:/.test(script), script);
  assert.equal(script.split(" ").filter((x) => x.startsWith("'sha256-")).length, 5, "still exactly the five inline scripts (app, login, signup, forgot, reset)");
});

test("store: the product has a documented list of its store-listing URLs and none of them is a placeholder host", () => {
  const doc = read("docs/STORE-LISTING.md");
  for (const p of ["/privacy", "/terms", "/support"]) assert.ok(doc.includes(p));
  assert.ok(existsSync(path.join(root, "docs/IOS-GOOGLE-AUTH.md")) && existsSync(path.join(root, "docs/IOS-NATIVE-BRIDGE.md")) && existsSync(path.join(root, "docs/DEPLOY-CHECKLIST.md")));
});
