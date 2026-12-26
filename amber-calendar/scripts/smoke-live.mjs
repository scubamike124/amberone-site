#!/usr/bin/env node
/**
 * Post-deploy smoke test: one throwaway customer goes through the real HTTP API.
 *
 *   node scripts/smoke-live.mjs <base-url>        e.g. https://amber-calendar.pages.dev  or  http://localhost:8789
 *
 * Safety: the base URL must be passed explicitly on the command line (no environment variable, no default, so it cannot
 * hit production by accident); it must be an origin only (no path); plain http is accepted for localhost only.
 * It signs up a throwaway address (smoke-<random>@amber-calendar-smoke.invalid, never a real mailbox), logs in with a
 * second session, creates, lists and deletes one event, logs out and proves the session is dead. It sends no email.
 * It finishes by deleting the throwaway account through the real account-deletion endpoint (so the smoke test also proves
 * deletion works on the deployed site and leaves no row behind). If a run dies before that step, docs/DEPLOY.md has the cleanup SQL.
 * Exit 0 only if every step passed.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

const raw = process.argv[2];
if (!raw || process.argv.length !== 3) {
  console.error("usage: node scripts/smoke-live.mjs <base-url>   (the URL must be passed explicitly)");
  process.exit(2);
}
let base;
try {
  base = new URL(raw);
} catch {
  console.error(`not a URL: ${raw}`);
  process.exit(2);
}
const local = ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname);
if (!(base.protocol === "https:" || (base.protocol === "http:" && local))) {
  console.error("refusing: the URL must be https (http is accepted for localhost only)");
  process.exit(2);
}
if ((base.pathname !== "/" && base.pathname !== "") || base.search || base.hash || base.username) {
  console.error("refusing: pass the site origin only (for example https://example.com), no path, query or credentials");
  process.exit(2);
}
const origin = base.origin;
// The invite is supplied on stdin from the authorized vault, never a URL, command-line argument, log or source file.
if (process.stdin.isTTY) {
  console.error("refusing: pipe the private invitation from the authorized vault on stdin");
  process.exit(2);
}
const inviteCode = readFileSync(0, "utf8").trim();
if (inviteCode.length < 32 || inviteCode.length > 128) {
  console.error("refusing: a valid-length private invitation is required on stdin");
  process.exit(2);
}

const results = [];
let failed = false;
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok), detail: ok ? "" : String(detail).slice(0, 300) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `  (${String(detail).slice(0, 300)})`}`);
  if (!ok) failed = true;
  return ok;
}

/** A tiny cookie jar: one per simulated browser session. */
function jar() {
  const cookies = new Map();
  return {
    header: () => [...cookies].map(([k, v]) => `${k}=${v}`).join("; "),
    take(res) {
      for (const line of res.headers.getSetCookie?.() ?? []) {
        const [pair, ...attrs] = line.split(";");
        const i = pair.indexOf("=");
        const name = pair.slice(0, i).trim();
        const value = pair.slice(i + 1).trim();
        const expired = attrs.some((a) => /^\s*max-age=0\s*$/i.test(a)) || value === "";
        if (expired) cookies.delete(name);
        else cookies.set(name, value);
      }
    },
    has: (n) => cookies.has(n),
  };
}
async function call(j, method, path, body) {
  const res = await fetch(origin + path, {
    method,
    redirect: "manual",
    headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(j?.header() ? { Cookie: j.header() } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  j?.take(res);
  let data = null;
  try {
    data = await res.clone().json();
  } catch {}
  return { res, data };
}

const stamp = Date.now().toString(36) + randomBytes(3).toString("hex");
const email = `smoke-${stamp}@amber-calendar-smoke.invalid`;
const password = `Smoke-${randomBytes(9).toString("base64url")}`; // generated per run, never logged
const title = `smoke event ${stamp}`;

console.log(`Veltplan smoke test against ${origin} as ${email}`);
try {
  let r = await call(null, "GET", "/api/health");
  check("health: up with database", r.res.status === 200 && r.data?.ok === true && r.data?.db === true, `status ${r.res.status} ${JSON.stringify(r.data)}`);
  check("health: token encryption key configured", r.data?.tokenEncryption === true, "TOKEN_ENCRYPTION_KEY secret missing");
  check("health: reminder cron secret configured", r.data?.reminderCron === true, "CRON_SECRET_HASH secret missing");
  console.log(`      (googleCalendarOAuth: ${r.data?.googleCalendarOAuth === true ? "on" : "off"}; informational)`);

  r = await call(null, "GET", "/");
  check("static site served with CSP and nosniff", r.res.status === 200 && /default-src 'self'/.test(r.res.headers.get("content-security-policy") || "") && r.res.headers.get("x-content-type-options") === "nosniff", `status ${r.res.status}`);
  r = await call(null, "GET", "/api/calendar");
  check("calendar API refuses an anonymous caller (401)", r.res.status === 401, `status ${r.res.status}`);

  const a = jar();
  r = await call(a, "POST", "/api/auth/signup", { email, password, name: "Smoke Test" });
  check("signup without invitation is denied (403)", r.res.status === 403 && !a.has("ac_session"), `status ${r.res.status}`);
  if (r.res.status !== 403 || a.has("ac_session")) throw new Error("private registration is not enforced; stopping");
  r = await call(a, "POST", "/api/auth/signup", { email, password, name: "Smoke Test", invite_code: inviteCode });
  check("signup", r.res.status === 200 || r.res.status === 201, `status ${r.res.status} ${JSON.stringify(r.data)}`);
  check("signup sets the ac_session cookie", a.has("ac_session"));
  r = await call(a, "GET", "/api/auth/me");
  check("me after signup returns the new user", r.res.status === 200 && r.data?.user?.email === email, `status ${r.res.status}`);

  const b = jar(); // a second, independent session: proves the stored password works
  r = await call(b, "POST", "/api/auth/login", { email, password });
  check("login with the new password", r.res.status === 200 && b.has("ac_session"), `status ${r.res.status} ${JSON.stringify(r.data)}`);
  r = await call(jar(), "POST", "/api/auth/login", { email, password: password + "x" });
  check("login with a wrong password is refused (401)", r.res.status === 401, `status ${r.res.status}`);

  const startsAt = new Date(Date.now() + 7 * 86_400_000);
  startsAt.setUTCMinutes(0, 0, 0);
  r = await call(b, "POST", "/api/calendar", { title, starts_at: startsAt.toISOString(), ends_at: new Date(startsAt.getTime() + 3_600_000).toISOString(), timezone: "UTC" });
  const eventId = r.data?.event?.id;
  check("create event", r.res.status === 201 && eventId, `status ${r.res.status} ${JSON.stringify(r.data)}`);
  const from = new Date(startsAt.getTime() - 86_400_000).toISOString();
  const to = new Date(startsAt.getTime() + 86_400_000).toISOString();
  r = await call(b, "GET", `/api/calendar?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
  check("list shows the event (persisted)", r.res.status === 200 && (r.data?.events || []).some((e) => e.id === eventId && e.title === title), `status ${r.res.status}`);
  r = await call(a, "GET", `/api/calendar?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
  check("the other session of the same customer sees it too", (r.data?.events || []).some((e) => e.id === eventId));
  r = await call(b, "DELETE", `/api/calendar?id=${encodeURIComponent(eventId || "none")}`);
  check("delete event", r.res.status === 200, `status ${r.res.status} ${JSON.stringify(r.data)}`);
  r = await call(b, "GET", `/api/calendar?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
  check("list no longer shows it", r.res.status === 200 && !(r.data?.events || []).some((e) => e.id === eventId), `status ${r.res.status}`);

  r = await call(b, "POST", "/api/auth/logout");
  check("logout", r.res.status === 200, `status ${r.res.status}`);
  const stale = await call(a, "GET", "/api/auth/me"); // session `a` is still valid: logout only ends `b`
  check("logout ends only that session", stale.res.status === 200);
  r = await call(b, "GET", "/api/auth/me");
  check("after logout the session is rejected (401)", r.res.status === 401, `status ${r.res.status}`);

  // Account deletion (App Store 5.1.1(v)): a wrong password changes nothing, the right one deletes the account and ends the session.
  r = await call(a, "POST", "/api/account", { password: password + "x", confirm: "DELETE" });
  check("account deletion with a wrong password is refused (401)", r.res.status === 401, `status ${r.res.status}`);
  r = await call(a, "POST", "/api/account", { password, confirm: "DELETE" });
  check("account deletion succeeds", r.res.status === 200 && r.data?.deleted === true, `status ${r.res.status} ${JSON.stringify(r.data)}`);
  r = await call(a, "GET", "/api/auth/me");
  check("after account deletion the session is rejected (401)", r.res.status === 401, `status ${r.res.status}`);
  r = await call(jar(), "POST", "/api/auth/login", { email, password });
  check("after account deletion the address cannot sign in (401)", r.res.status === 401, `status ${r.res.status}`);
} catch (err) {
  check("no unexpected error", false, err?.message || err);
}

const passed = results.filter((x) => x.ok).length;
console.log(`\n${failed ? "SMOKE FAILED" : "SMOKE PASSED"}: ${passed}/${results.length} checks passed against ${origin}`);
process.exit(failed ? 1 : 0);
