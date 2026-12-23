#!/usr/bin/env node
/**
 * Read-only verification of a deployed AmberOne site (#1257 step 5). Sends only HEAD requests for the sensitive paths (no body
 * is ever downloaded), and a few GETs of public pages, public assets and two status-only API probes. It writes nothing except
 * the limiter's own counter rows (magic-login and forgot-password count every attempt). No credential is used or needed.
 *
 *   node scripts/verify-live.mjs [BASE_URL] [--round2] [--static-only] [--local DIR]
 *   scripts/verify-live.sh        (same, from a shell)
 *
 *   BASE_URL      default https://amberoneai.com (also run it against the pages.dev alias and every historical deployment host)
 *   --round2      also expect the security-round-2 build: a script-src whose hashes match every page's inline script as SERVED
 *                 (this catches an edge feature that rewrites HTML), the verify-email endpoint, and the new asset
 *   --static-only skip the API probes (for a local static server)
 *   --local DIR   the checkout of the DEPLOYED commit, to compare served assets byte for byte (default: this repository)
 *
 * Exit 0: every check passed. 1: a check failed. 2: nothing could be decided (host unreachable or blocked from here): run it
 * from a machine that can reach the site; "unverified" is never reported as a pass.
 * Run it from the owner's own machine or any normal network. From restricted sandboxes the host may be blocked.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { INLINE_SCRIPT, scriptHash, servedHtmlFiles } from "./csp.mjs";

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const base = (args.find((a) => /^https?:\/\//.test(a)) || "https://amberoneai.com").replace(/\/+$/, "");
const ROUND2 = flag("--round2");
const STATIC_ONLY = flag("--static-only");
const localIdx = args.indexOf("--local");
const localDir = path.resolve(localIdx >= 0 ? args[localIdx + 1] : path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));

let failed = 0, unverified = 0, passed = 0;
const say = (kind, label, detail = "") => {
  if (kind === "PASS") passed++; else if (kind === "FAIL") failed++; else unverified++;
  console.log(`${kind.padEnd(10)} ${label}${detail ? " — " + detail : ""}`);
};
async function fetchSafe(url, init = {}) {
  try {
    return await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(25_000), headers: { "user-agent": "amberone-verify-live/1" }, ...init });
  } catch (e) {
    return { error: String(e?.cause?.code || e?.code || e?.message || e).slice(0, 80) };
  }
}
const h = (res, name) => res.headers.get(name) || "";

console.log(`verify-live: ${base}${ROUND2 ? " (round 2)" : ""}${STATIC_ONLY ? " (static only)" : ""}\n`);

// 0. reachable at all?
const root = await fetchSafe(`${base}/`, { method: "HEAD" });
if (root.error) {
  say("UNVERIFIED", "host reachable", `${root.error}: this host is not reachable from here (blocked or offline). Nothing was checked.`);
  process.exit(2);
}
say(root.status === 200 ? "PASS" : "FAIL", "GET / answers 200", `got ${root.status}`);

// 1. the exposed files are not served (HEAD only: no body is downloaded)
const SENSITIVE = ["/.dev.vars", "/.tmp/cf-env.json", "/.env", "/schema.sql", "/wrangler.toml", "/wrangler.local.toml", "/wrangler.toml.bak", "/package.json",
  "/functions/api/auth/login.js", "/functions/_lib/core.js", "/docs/", "/scripts/", "/cron-worker/", "/backups/"];
for (const p of SENSITIVE) {
  const r = await fetchSafe(`${base}${p}`, { method: "HEAD" });
  if (r.error) say("UNVERIFIED", `HEAD ${p}`, r.error);
  else say([403, 404, 410].includes(r.status) ? "PASS" : "FAIL", `HEAD ${p} is not served`, `got ${r.status}`);
}

// 2. headers on a page
const login = await fetchSafe(`${base}/login`, { method: "GET" });
let cspHeader = "";
if (login.error) say("UNVERIFIED", "GET /login", login.error);
else {
  cspHeader = h(login, "content-security-policy");
  const want = [["x-frame-options", /sameorigin|deny/i], ["strict-transport-security", /max-age=\d{7,}/i], ["x-content-type-options", /nosniff/i],
    ["referrer-policy", /./], ["permissions-policy", /camera=\(\)/]];
  for (const [name, re] of want) say(re.test(h(login, name)) ? "PASS" : "FAIL", `/login sends ${name}`, h(login, name) ? h(login, name).slice(0, 60) : "missing");
  say(/frame-ancestors/.test(cspHeader) && /object-src 'none'/.test(cspHeader) && /base-uri/.test(cspHeader) ? "PASS" : "FAIL", "/login sends a Content-Security-Policy with frame-ancestors, object-src and base-uri", cspHeader ? "" : "missing");
}

// 3. script-src: every page's inline script, as served, is allowed by the header (round 2)
if (ROUND2 && !login.error) {
  const allowed = new Set(((/(?:^|; )script-src ([^;]*)/.exec(cspHeader) || [])[1] || "").split(" ").filter((t) => t.startsWith("'sha256-")));
  say(allowed.size > 0 && !/unsafe-inline|unsafe-eval/.test(cspHeader) ? "PASS" : "FAIL", "CSP has a script-src of hashes (no unsafe-inline / unsafe-eval)", `${allowed.size} hashes`);
  for (const file of servedHtmlFiles()) {
    const urlPath = "/" + file.replace(/(^|\/)index\.html$/, "$1").replace(/\.html$/, "");
    const r = await fetchSafe(`${base}${urlPath}`, { method: "GET" });
    if (r.error || r.status !== 200) { say(r.error ? "UNVERIFIED" : "FAIL", `page ${urlPath}`, r.error || `status ${r.status}`); continue; }
    const pageCsp = h(r, "content-security-policy");
    const body = await r.text();
    const served = [...body.matchAll(INLINE_SCRIPT)].filter((m) => m[2].trim()).map((m) => scriptHash(m[2]));
    const missing = served.filter((x) => !pageCsp.includes(x));
    say(missing.length === 0 && /script-src/.test(pageCsp) ? "PASS" : "FAIL", `page ${urlPath}: ${served.length} inline script(s) allowed by its own header`, missing.length ? `${missing.length} hash(es) differ: the edge rewrites the HTML or the deploy is stale` : "");
  }
}

// 4. assets: byte for byte with the checkout (stale deploys differ)
for (const rel of ["assets/app.js", "assets/dash-chrome.js", "assets/site-footer.js", "assets/styles.css"]) {
  const r = await fetchSafe(`${base}/${rel}`, { method: "GET" });
  const file = path.join(localDir, rel);
  if (r.error) { say("UNVERIFIED", `asset ${rel}`, r.error); continue; }
  if (r.status !== 200) { say("FAIL", `asset ${rel}`, `status ${r.status}`); continue; }
  const body = Buffer.from(await r.arrayBuffer());
  const sha = createHash("sha256").update(body).digest("hex");
  if (!existsSync(file)) { say("UNVERIFIED", `asset ${rel}`, `served sha256 ${sha.slice(0, 16)}, no local file to compare`); continue; }
  const mine = createHash("sha256").update(readFileSync(file)).digest("hex");
  say(sha === mine ? "PASS" : "FAIL", `asset ${rel} equals the checkout`, `served ${sha.slice(0, 16)}${sha === mine ? "" : ` local ${mine.slice(0, 16)}`}`);
  if (rel === "assets/app.js") {
    const text = body.toString("utf8");
    say(/AmberOne|esc\(value\)/.test(text) && /esc\(value\)/.test(text) ? "PASS" : "FAIL", "assets/app.js has the escape helper (AmberOne.esc)");
    if (ROUND2) say(text.includes("verifyEmailBox") ? "PASS" : "FAIL", "assets/app.js is the round-2 build (verifyEmailBox)");
  }
}

// 5. API probes (status only)
if (!STATIC_ONLY) {
  const health = await fetchSafe(`${base}/api/health`, { method: "GET" });
  if (health.error) say("UNVERIFIED", "GET /api/health", health.error);
  else {
    let keys = "";
    try { keys = Object.keys(JSON.parse(await health.text())).slice(0, 12).join(", "); } catch { /* not JSON */ }
    say(health.status === 200 ? "PASS" : "FAIL", "GET /api/health answers 200 (it reports which bindings exist: check D1 and R2 are still bound after a deploy)", `${health.status} keys: ${keys}`);
  }
  const magic = await fetchSafe(`${base}/api/auth/magic-login?token=verify-live-probe`, { method: "GET" });
  if (magic.error) say("UNVERIFIED", "magic-login probe", magic.error);
  else say(magic.status === 302 && /no-referrer/i.test(h(magic, "referrer-policy")) && /no-store/i.test(h(magic, "cache-control")) ? "PASS" : "FAIL",
    "magic-login with a bad token: 302, Referrer-Policy no-referrer, Cache-Control no-store (PR #9)", `${magic.status} ${h(magic, "referrer-policy")} ${h(magic, "cache-control")}`);
  const ask = (email) => fetchSafe(`${base}/api/auth/forgot-password`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email }) });
  const [a, b] = [await ask("verify-live-1@example.invalid"), await ask("verify-live-2@example.invalid")];
  if (a.error || b.error) say("UNVERIFIED", "forgot-password generic reply", a.error || b.error);
  else {
    const [ta, tb] = [await a.text(), await b.text()];
    say(a.status === 200 && ta === tb && /If that email exists/.test(ta) ? "PASS" : (a.status === 429 ? "UNVERIFIED" : "FAIL"), "forgot-password answers the same generic 200 for two unknown addresses (review fix D1)", `${a.status}`);
  }
  if (ROUND2) {
    const v = await fetchSafe(`${base}/api/auth/verify-email`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    if (v.error) say("UNVERIFIED", "verify-email endpoint", v.error);
    else say(v.status === 401 ? "PASS" : "FAIL", "POST /api/auth/verify-email without a session is 401 (round-2 endpoint is deployed)", `got ${v.status}`);
  }
}

console.log(`\n${passed} passed, ${failed} failed, ${unverified} unverified`);
process.exit(failed ? 1 : unverified ? 2 : 0);
