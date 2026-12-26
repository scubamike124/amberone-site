#!/usr/bin/env node
/**
 * Local end-to-end journey: three throwaway customers go through the real HTTP API on a locally running copy
 * (`wrangler pages dev`, the real Workers runtime and a local D1 database). Wider than scripts/smoke-live.mjs: accounts
 * and password reset, events, repeats across a clock change, reminders delivered through the cron endpoint, a family,
 * one customer against another, and the Google Calendar entry points up to (never including) a call to Google.
 *
 *   node scripts/journey-local.mjs http://localhost:8789 <cron secret>
 *
 * Local only, on purpose: it reads the password-reset link from the reply (the server returns it for localhost alone)
 * and it needs the cron secret, which for a deployed site lives only in the vault. Start the site with
 *   npx wrangler pages dev public --d1=DB=amber-calendar --local --port 8789 --binding TOKEN_ENCRYPTION_KEY=any-local-value-16+ \
 *     --binding CRON_SECRET_HASH=<sha256 hex of the cron secret> --binding GOOGLE_CALENDAR_CLIENT_ID=local.apps.test --binding GOOGLE_CALENDAR_CLIENT_SECRET=local
 * Bind PRIVATE_SIGNUP_CODE_HASH to SHA-256 of "local-test-journey-invitation-not-a-real-secret" (synthetic only).
 * It sends no email and calls no outside service. Every account it creates is deleted at the end. Exit 0 only if every step passed.
 */
import { randomBytes } from "node:crypto";

const [raw, cronSecret] = process.argv.slice(2);
let base = null;
try {
  base = new URL(raw);
} catch {}
if (!base || !cronSecret || process.argv.length !== 4 || base.protocol !== "http:" || !["localhost", "127.0.0.1"].includes(base.hostname) || base.pathname !== "/") {
  console.error("usage: node scripts/journey-local.mjs http://localhost:<port> <cron secret>   (a local site only)");
  process.exit(2);
}
const origin = base.origin;
const localInvite = "local-test-journey-invitation-not-a-real-secret";

let passed = 0;
let failed = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || detail === "" ? "" : `  (${String(typeof detail === "string" ? detail : JSON.stringify(detail)).slice(0, 300)})`}`);
  if (ok) passed++;
  else failed++;
  return Boolean(ok);
}
function jar() {
  const cookies = new Map();
  return {
    header: () => [...cookies].map(([k, v]) => `${k}=${v}`).join("; "),
    take(res) {
      for (const line of res.headers.getSetCookie?.() ?? []) {
        const [pair, ...attrs] = line.split(";");
        const i = pair.indexOf("=");
        if (attrs.some((a) => /^\s*max-age=0\s*$/i.test(a)) || pair.slice(i + 1).trim() === "") cookies.delete(pair.slice(0, i).trim());
        else cookies.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
      }
    },
  };
}
async function call(j, method, path, body, headers = {}) {
  const res = await fetch(origin + path, {
    method,
    redirect: "manual",
    headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...(j?.header() ? { Cookie: j.header() } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  j?.take(res);
  let data = null;
  try {
    data = await res.clone().json();
  } catch {}
  return { status: res.status, data, res };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = Date.now().toString(36) + randomBytes(3).toString("hex");
const person = (who) => ({ email: `journey-${who}-${stamp}@veltplan-journey.invalid`, password: `Journey-${randomBytes(9).toString("base64url")}`, jar: jar() });
const cron = (secret) => call(null, "POST", "/api/cron/reminders", undefined, secret ? { "X-Cron-Secret": secret } : {});
const titles = async (p, from = "2027-01-01T00:00:00Z", to = "2027-12-31T00:00:00Z") => ((await call(p.jar, "GET", `/api/calendar?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&limit=500`)).data?.events || []).map((e) => e.title);

const ann = person("ann");
const ben = person("ben");
const cat = person("cat");
console.log(`Veltplan local journey against ${origin}`);
try {
  /* ---- accounts ---- */
  for (const p of [ann, ben, cat]) {
    const r = await call(p.jar, "POST", "/api/auth/signup", { email: p.email, password: p.password, name: p.email.split("-")[1], invite_code: localInvite });
    check(`sign-up ${p.email.split("-")[1]}`, r.status === 201 && /HttpOnly/i.test(r.res.headers.get("set-cookie") || "") && /SameSite=Lax/i.test(r.res.headers.get("set-cookie") || ""), r.status);
  }
  let r = await call(null, "POST", "/api/auth/signup", { email: ann.email, password: "another-password-1", invite_code: localInvite });
  check("a second sign-up with the same address is refused (409)", r.status === 409, r.status);
  const annLaptop = jar();
  r = await call(annLaptop, "POST", "/api/auth/login", { email: ann.email.toUpperCase(), password: ann.password });
  check("sign-in on a second device (address in capitals)", r.status === 200, r.status);
  check("a wrong password is refused (401)", (await call(jar(), "POST", "/api/auth/login", { email: ann.email, password: ann.password + "x" })).status === 401);
  await call(annLaptop, "POST", "/api/auth/logout", {});
  check("sign-out ends that device's session only", (await call(annLaptop, "GET", "/api/auth/me")).status === 401 && (await call(ann.jar, "GET", "/api/auth/me")).status === 200);

  r = await call(null, "POST", "/api/auth/forgot-password", { email: ben.email });
  const token = r.data?.resetUrl ? new URL(r.data.resetUrl).searchParams.get("token") : null;
  check("password reset: a link is issued (returned in the reply on localhost only)", r.status === 200 && Boolean(token), r.data);
  const benNew = `Journey-${randomBytes(9).toString("base64url")}`;
  r = await call(null, "POST", "/api/auth/reset-password", { token, password: benNew });
  check("password reset: the link sets a new password", r.status === 200, r.data);
  check("password reset: the link works once", (await call(null, "POST", "/api/auth/reset-password", { token, password: benNew + "2" })).status === 400);
  check("password reset: earlier sessions are ended", (await call(ben.jar, "GET", "/api/auth/me")).status === 401);
  check("password reset: the old password is refused", (await call(jar(), "POST", "/api/auth/login", { email: ben.email, password: ben.password })).status === 401);
  ben.password = benNew;
  ben.jar = jar();
  check("password reset: the new password signs in", (await call(ben.jar, "POST", "/api/auth/login", { email: ben.email, password: ben.password })).status === 200);

  /* ---- events ---- */
  r = await call(ann.jar, "POST", "/api/calendar", { title: "Dentist", starts_at: "2027-05-04T15:00:00Z", ends_at: "2027-05-04T16:00:00Z", timezone: "America/New_York", location: "Main St", people: "Alex, Sam", remind_minutes: 60 });
  const dentist = r.data?.event?.id;
  check("create an event with a reminder", r.status === 201 && dentist && r.data.reminderId, r.data);
  r = await call(ann.jar, "PATCH", "/api/calendar", { id: dentist, title: "Dentist (moved)", starts_at: "2027-05-06T17:30:00Z" });
  check("edit and move it: the length is kept", r.status === 200 && r.data.event.title === "Dentist (moved)" && r.data.event.ends_at === "2027-05-06T18:30:00.000Z", r.data);
  r = await call(ann.jar, "GET", "/api/reminders?status=pending");
  check("its reminder moved with it", (r.data?.reminders || []).some((x) => x.calendar_event_id === dentist && x.due_at === "2027-05-06T16:30:00.000Z"), r.data);
  r = await call(ann.jar, "POST", "/api/calendar", { title: "Birthday", starts_at: "2027-02-02", all_day: true });
  check("an all-day event from a plain date", r.status === 201 && r.data.event.all_day === 1 && r.data.event.starts_at === "2027-02-02T00:00:00.000Z", r.data);
  r = await call(ann.jar, "POST", "/api/calendar", { title: "Standup", starts_at: "2027-03-06T09:00", ends_at: "2027-03-06T09:30", timezone: "America/New_York", recurrence: "weekly", recurrence_until: "2027-03-27" });
  const standup = r.data?.event?.id;
  r = await call(ann.jar, "GET", `/api/calendar?from=${encodeURIComponent("2027-03-01T00:00:00Z")}&to=${encodeURIComponent("2027-04-30T00:00:00Z")}`);
  const starts = (r.data?.events || []).filter((e) => e.series_id === standup).map((e) => e.starts_at);
  check("a weekly 9 am New York event stays 9 am across the March clock change and stops on its last day", JSON.stringify(starts) === JSON.stringify(["2027-03-06T14:00:00.000Z", "2027-03-13T14:00:00.000Z", "2027-03-20T13:00:00.000Z", "2027-03-27T13:00:00.000Z"]), starts);
  r = await call(ann.jar, "POST", "/api/calendar", { title: "Ghost", starts_at: "2027-05-10T15:00:00Z", recurrence: "weekly", recurrence_until: "2027-05-08" });
  check("a repeat that ends before it starts is refused (400)", r.status === 400, r.status);
  check("an impossible date is refused (400)", (await call(ann.jar, "POST", "/api/calendar", { title: "Bad", starts_at: "2027-02-30T10:00:00Z" })).status === 400);
  r = await call(ann.jar, "DELETE", `/api/calendar?id=${encodeURIComponent(standup)}`);
  check("deleting the series removes every repeat", r.status === 200 && !(await titles(ann)).includes("Standup"));

  /* ---- reminders through the cron endpoint ---- */
  check("the cron endpoint refuses a call without the secret (401)", (await cron(null)).status === 401 && (await cron("wrong")).status === 401);
  const soon = (ms) => new Date(Date.now() + ms).toISOString();
  await call(cat.jar, "POST", "/api/reminders", { title: `Call the school ${stamp}`, due_at: soon(1500) });
  await call(cat.jar, "POST", "/api/calendar", { title: `Bus ${stamp}`, starts_at: soon(2000), remind_minutes: 0 });
  r = await call(cat.jar, "POST", "/api/calendar", { title: `Cancelled ${stamp}`, starts_at: soon(2000), remind_minutes: 0 });
  check("delete an event that has a pending reminder", (await call(cat.jar, "DELETE", `/api/calendar?id=${encodeURIComponent(r.data?.event?.id)}`)).status === 200);
  r = await cron(cronSecret);
  check("nothing is delivered before its time", r.status === 200 && r.data.dispatched === 0, r.data);
  await sleep(3500);
  r = await cron(cronSecret);
  check("the cron run delivers the two due reminders with the app closed", r.status === 200 && r.data.dispatched === 2, r.data);
  check("a second run delivers nothing again", (await cron(cronSecret)).data?.dispatched === 0);
  r = await call(cat.jar, "GET", "/api/notifications");
  const notes = (r.data?.notifications || []).filter((n) => n.kind === "reminder").map((n) => n.title).sort();
  check("each arrives once in the app, and none for the deleted event", JSON.stringify(notes) === JSON.stringify([`Call the school ${stamp}`, `Upcoming: Bus ${stamp}`]), notes);
  r = await call(cat.jar, "GET", "/api/reminders");
  check("no reminder is left pending for the deleted event", !(r.data?.reminders || []).some((x) => x.status === "pending"), r.data);

  /* ---- family, and one customer against another ---- */
  r = await call(ann.jar, "POST", "/api/teams", { name: "Home" });
  const teamId = r.data?.id;
  r = await call(ann.jar, "PATCH", "/api/teams", { action: "invite", team_id: teamId, email: ben.email });
  const inviteId = r.data?.id;
  r = await call(ann.jar, "POST", "/api/calendar", { title: "Family dinner", starts_at: "2027-06-01T23:00:00Z", visibility: "shared" });
  const dinner = r.data?.event?.id;
  check("create a family, invite by email, share an event", Boolean(teamId && inviteId && dinner), r.data);
  check("an invitation alone shows nothing", !(await titles(ben)).includes("Family dinner"));
  check("someone else cannot accept the invitation (403)", (await call(cat.jar, "PATCH", "/api/teams", { action: "accept", member_id: inviteId })).status === 403);
  check("the invited person accepts", (await call(ben.jar, "PATCH", "/api/teams", { action: "accept", member_id: inviteId })).status === 200);
  const benSees = await titles(ben);
  check("a member sees the shared event and none of the owner's private ones", benSees.includes("Family dinner") && !benSees.includes("Dentist (moved)") && !benSees.includes("Birthday"), benSees);
  check("a member cannot edit (403) or delete (404) the owner's event", (await call(ben.jar, "PATCH", "/api/calendar", { id: dinner, title: "taken" })).status === 403 && (await call(ben.jar, "DELETE", `/api/calendar?id=${encodeURIComponent(dinner)}`)).status === 404);
  const catSees = await titles(cat);
  check("an outsider sees none of it", !catSees.includes("Family dinner") && !catSees.includes("Dentist (moved)"), catSees);
  check("an outsider cannot change an event (404), list the family (404) or join it by id (403/404)",
    (await call(cat.jar, "PATCH", "/api/calendar", { id: dentist, title: "taken" })).status === 404 &&
    (await call(cat.jar, "DELETE", `/api/calendar?id=${encodeURIComponent(dentist)}`)).status === 404 &&
    (await call(cat.jar, "GET", `/api/teams?action=members&team_id=${encodeURIComponent(teamId)}`)).status === 404 &&
    (await call(cat.jar, "POST", "/api/calendar", { title: "into the family", starts_at: "2027-06-02T10:00:00Z", visibility: "shared", team_id: teamId })).status === 403);
  check("deleting the family: only the owner can", (await call(ben.jar, "DELETE", `/api/teams?id=${encodeURIComponent(teamId)}`)).status === 404 && (await call(ann.jar, "DELETE", `/api/teams?id=${encodeURIComponent(teamId)}`)).status === 200);
  check("the member no longer sees the event", !(await titles(ben)).includes("Family dinner"));
  r = await call(ann.jar, "PATCH", "/api/calendar", { id: dinner, title: "Dinner for two" });
  check("the owner still has it, private, and can edit it", r.status === 200 && r.data.event.visibility === "private" && r.data.event.team_id === null, r.data);

  /* ---- Google Calendar entry points (no call to Google is made) ---- */
  r = await call(ann.jar, "POST", "/api/calendar-sync", {});
  check("sync without a connection says so (400)", r.status === 400 && /not connected/i.test(r.data?.error || ""), r.data);
  r = await call(ann.jar, "GET", "/api/connected-services");
  const connectable = r.data?.availableToolkits?.[0]?.connectable === true;
  if (connectable) {
    r = await call(ann.jar, "GET", "/api/google-calendar-oauth");
    const to = r.status === 302 ? new URL(r.res.headers.get("location")) : null;
    check("Connect sends the browser to Google with this site's callback and a state", Boolean(to) && to.host === "accounts.google.com" && to.searchParams.get("redirect_uri") === `${origin}/api/google-calendar-oauth` && Boolean(to.searchParams.get("state")), r.status);
    r = await call(cat.jar, "GET", `/api/google-calendar-oauth?code=x&state=${encodeURIComponent(to?.searchParams.get("state") || "none")}`);
    check("another customer cannot finish that sign-in (unknown state)", r.status === 302 && /error=unknown_state/.test(r.res.headers.get("location") || ""), r.res.headers.get("location"));
    check("a sign-in page without a session goes to the login page", (await call(null, "GET", "/api/google-calendar-oauth")).res.headers.get("location")?.includes("/login"));
  } else {
    console.log("      (Google Calendar is not configured on this site: connect checks skipped)");
  }
} catch (err) {
  check("no unexpected error", false, err?.stack || err);
}

/* ---- leave nothing behind ---- */
for (const p of [ann, ben, cat]) {
  try {
    const r = await call(p.jar, "POST", "/api/account", { password: p.password, confirm: "DELETE" });
    check(`delete account ${p.email.split("-")[1]}`, r.status === 200 && r.data?.deleted === true && (await call(p.jar, "GET", "/api/auth/me")).status === 401, r.data);
  } catch (err) {
    check(`delete account ${p.email.split("-")[1]}`, false, err?.message || err);
  }
}
console.log(`\n${failed ? "JOURNEY FAILED" : "JOURNEY PASSED"}: ${passed}/${passed + failed} checks passed against ${origin}`);
process.exit(failed ? 1 : 0);
