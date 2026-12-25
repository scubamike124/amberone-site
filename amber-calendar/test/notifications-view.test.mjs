// A delivered reminder has to be somewhere the customer can see it: the unread count the app shows on every view and the
// Notifications list. The API half runs against the D1 shim on a fake clock; the list row is the real client helper.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { addUser, call, makeTeam, newDb, req } from "./helpers.mjs";
import { sha256Hex } from "../functions/_lib/core.js";
import * as calendar from "../functions/api/calendar.js";
import * as notifications from "../functions/api/notifications.js";
import * as cron from "../functions/api/cron/reminders.js";

const unread = (db, u) => call(notifications.onRequestGet, db, req("/api/notifications?unread=1&limit=1", { cookie: u.cookie }));
const mark = (db, u, body) => call(notifications.onRequestPost, db, req("/api/notifications", { method: "POST", cookie: u.cookie, body }));

function loadClient() {
  const ctx = { window: {}, location: { search: "", pathname: "/app" }, URLSearchParams, Intl, Date };
  vm.runInNewContext(readFileSync(new URL("../public/assets/app.js", import.meta.url), "utf8"), ctx);
  return ctx.window.AmberCalendar;
}

test("a reminder delivered by the cron run raises the unread count the app shows, for that customer only, until it is read", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-05-03T12:00:00Z") });
  const db = await newDb();
  const ann = await addUser(db);
  const ben = await addUser(db);
  makeTeam(db, ann.id, [ben.id]);
  await call(calendar.onRequestPost, db, req("/api/calendar", { method: "POST", cookie: ann.cookie, body: { title: "Dentist", starts_at: "2027-05-04T15:00:00Z", location: "Main St", remind_minutes: 60 } }));
  assert.equal((await unread(db, ann)).body.unreadCount, 0);

  t.mock.timers.setTime(Date.parse("2027-05-04T14:00:20Z"));
  const run = await call(cron.onRequestPost, db, req("/api/cron/reminders", { method: "POST", headers: { "X-Cron-Secret": "k" } }), { CRON_SECRET_HASH: await sha256Hex("k") });
  assert.equal(run.body.dispatched, 1);

  const seen = await unread(db, ann);
  assert.equal(seen.body.unreadCount, 1);
  const [newest] = seen.body.notifications;
  assert.deepEqual([newest.kind, newest.title, newest.body, newest.href, newest.read_at], ["reminder", "Upcoming: Dentist", "Main St", "/app?view=reminders", null]);
  assert.equal((await unread(db, ben)).body.unreadCount, 0, "nobody else is told");

  assert.equal((await mark(db, ben, { action: "read", id: newest.id })).status, 404, "and nobody else can mark it");
  assert.equal((await mark(db, ann, { action: "read", id: newest.id })).status, 200);
  assert.equal((await unread(db, ann)).body.unreadCount, 0);

  // a shared event tells the family; "mark all read" clears only the caller's
  await call(calendar.onRequestPost, db, req("/api/calendar", { method: "POST", cookie: ann.cookie, body: { title: "Picnic", starts_at: "2027-05-08T17:00:00Z", visibility: "shared" } }));
  const bens = await unread(db, ben);
  assert.deepEqual([bens.body.unreadCount, bens.body.notifications[0].title, bens.body.notifications[0].body], [1, "Shared event: Picnic", "2027-05-08T17:00:00.000Z"]);
  assert.equal((await mark(db, ann, { action: "read_all" })).status, 200);
  assert.equal((await unread(db, ben)).body.unreadCount, 1);
  assert.equal((await mark(db, ben, { action: "read_all" })).status, 200);
  assert.equal((await unread(db, ben)).body.unreadCount, 0);
});

test("a notification row escapes what people wrote, links only inside the site, and offers Mark read while unread", () => {
  const A = loadClient();
  const row = A.notificationItemHtml({ id: "notif_1", kind: "reminder", title: "Upcoming: Dentist", body: "Main St", href: "/app?view=reminders", read_at: null, created_at: "2027-05-04T14:00:20.000Z" });
  assert.match(row, /^<li class="list-item is-unread">/);
  assert.match(row, /<strong><a href="\/app\?view=reminders">Upcoming: Dentist<\/a><\/strong>/);
  assert.ok(row.includes(`<span class="sub">Main St · ${new Date("2027-05-04T14:00:20.000Z").toLocaleString()}</span>`), "the note, then when it arrived in the viewer's own time, on one line like the other lists");
  assert.match(row, /data-read="notif_1">Mark read<\/button>/);

  const read = A.notificationItemHtml({ id: "notif_2", title: "Shared event: Picnic", body: "2027-05-08T17:00:00.000Z", href: "/app", read_at: "2027-05-04T15:00:00.000Z", created_at: "2027-05-04T14:00:00.000Z" });
  assert.match(read, /^<li class="list-item is-read">/);
  assert.equal(read.includes("data-read"), false, "nothing to mark once read");
  assert.equal(read.includes("2027-05-08T17:00:00.000Z"), false, "a start time is not shown as a raw timestamp");
  assert.ok(read.includes(new Date("2027-05-08T17:00:00.000Z").toLocaleString()));

  const hostile = A.notificationItemHtml({ id: 'x" onclick="alert(1)', title: "<img src=x onerror=alert(1)>", body: "<script>alert(2)</script>", href: "//evil.example/x", read_at: null, created_at: "not a date" });
  assert.equal(/<img|<script|<a /.test(hostile), false, "no markup from a title or body, and no link to another site");
  assert.match(hostile, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(hostile, /data-read="x&quot; onclick=&quot;alert\(1\)"/);
  assert.equal(A.notificationItemHtml({ id: "n", title: "t", href: "javascript:alert(1)", read_at: null }).includes("<a "), false);
});

test("the app has a Notifications view with an unread count, fed by /api/notifications", () => {
  const html = readFileSync(new URL("../public/app.html", import.meta.url), "utf8");
  assert.match(html, /<a class="nav-notif" href="\/app\?view=notifications" data-view="notifications">Notifications<span class="badge" id="notif-badge" hidden>0<\/span><\/a>/);
  assert.match(html, /<section id="view-notifications" hidden>/);
  assert.match(html, /\["calendar", "reminders", "notifications", "family", "connections", "account"\]/);
  assert.match(html, /A\.api\("\/api\/notifications\?unread=1&limit=1"\)/);
  assert.match(html, /rows\.map\(\(n\) => A\.notificationItemHtml\(n\)\)/, "rows are built by the escaping helper");
  assert.match(html, /action: "read_all"/);
  assert.match(html, /if \(res\.status === 401\) return A\.requireAuth\(\);/, "a session that ended while the page was open leads back to the sign-in page");
  // ... except after the customer deleted the account: the "Account deleted" message (with its note about Google) must stay
  assert.match(html, /if \(badgeOff\) return;/);
  assert.ok(html.indexOf("badgeOff = true;") > 0 && html.indexOf("badgeOff = true;") < html.indexOf('A.api("/api/account", { method: "POST"'), "the refresh is switched off before the deletion request is sent");
  assert.match(html, /if \(!res\.ok\) \{ delBtn\.disabled = false; badgeOff = false;/, "and back on if the deletion was refused");
  const css = readFileSync(new URL("../public/assets/styles.css", import.meta.url), "utf8");
  for (const rule of [".badge {", ".list-item.is-unread", ".list-item.is-read"]) assert.ok(css.includes(rule), `${rule} is styled`);
});

test("the event and reminder forms are laid out to fit their panel and a phone screen", () => {
  // Two date-time fields side by side need about 30rem; the panel beside the month grid and every phone are narrower, so
  // the Ends field was cut off and the page was wider than the screen. Measured in headless Chrome at eight widths.
  const app = readFileSync(new URL("../public/app.html", import.meta.url), "utf8");
  assert.match(app, /grid-template-columns:repeat\(auto-fit,minmax\(min\(100%,15rem\),1fr\)\)">\s*<div><label class="label" for="starts_at">/, "Starts and Ends wrap onto two lines when there is no room for both");
  assert.match(app, /grid-template-columns:repeat\(2,minmax\(0,1fr\)\)">\s*<div><label class="label" for="recurrence">/, "the four choices keep two columns that can shrink");
  assert.equal(/grid-template-columns:1fr 1fr/.test(app), false, "no row is left that cannot shrink below its widest field");
  const css = readFileSync(new URL("../public/assets/calendar.css", import.meta.url), "utf8");
  assert.match(css, /@media \(max-width: 640px\) \{ #reminder-form \{ grid-template-columns: minmax\(0, 1fr\) !important; \} \}/);
});

test("what the pages mark hidden is not displayed, whatever class it carries", () => {
  // .btn and .badge set display, which beats the browser's own rule for the hidden attribute: without this rule the
  // unread count showed "0", and Cancel, Sync now and Disconnect were on screen when they should not be.
  const css = readFileSync(new URL("../public/assets/calendar.css", import.meta.url), "utf8");
  assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/);
  for (const page of ["app.html", "index.html", "login.html", "signup.html", "forgot-password.html", "reset-password.html"]) {
    const html = readFileSync(new URL(`../public/${page}`, import.meta.url), "utf8");
    if (/\shidden[\s>]/.test(html) || /\.hidden = /.test(html)) assert.match(html, /href="\/assets\/calendar\.css"/, `${page} uses hidden, so it loads the rule`);
  }
  const app = readFileSync(new URL("../public/app.html", import.meta.url), "utf8");
  for (const id of ["cancel-edit", "gcal-disconnect", "notif-badge"]) assert.match(app, new RegExp(`id="${id}"[^>]*\\shidden`), `${id} starts hidden`);
});
