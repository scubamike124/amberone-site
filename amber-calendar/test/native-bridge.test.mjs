// The web side of the iPhone app's device-reminder bridge. It must be inert in a browser, and inside the shell it must only
// mirror pending reminders, ask for permission from the customer's tap, and clean up on sign-out and account deletion.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const SRC = readFileSync(new URL("../public/assets/native-bridge.js", import.meta.url), "utf8");

// values created inside the vm context have another realm's prototypes; compare them as plain data
const plain = (x) => JSON.parse(JSON.stringify(x));

function load({ native = true, perm = "prompt", reminders = [], status = 200, plugin = true } = {}) {
  const log = { scheduled: [], cancelled: [], requested: 0, fetched: [], listeners: {}, href: null };
  const pendingOnDevice = [{ id: 111 }, { id: 222 }];
  const store = new Map();
  const LocalNotifications = {
    checkPermissions: async () => ({ display: perm }),
    requestPermissions: async () => { log.requested++; if (perm === "prompt") perm = "granted"; return { display: perm }; },
    getPending: async () => ({ notifications: log.scheduled.length ? log.scheduled.flat() : pendingOnDevice }),
    cancel: async (a) => { log.cancelled.push(a.notifications.map((n) => n.id)); log.scheduled = []; },
    schedule: async (a) => { log.scheduled.push(a.notifications); },
    addListener: (name, fn) => { log.listeners[name] = fn; },
  };
  const window = {
    Capacitor: native ? { isNativePlatform: () => true, Plugins: plugin ? { LocalNotifications } : {} } : undefined,
    localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) },
    location: { set href(v) { log.href = v; } },
  };
  const fetch = async (url) => { log.fetched.push(url); return { ok: status === 200, json: async () => ({ reminders }) }; };
  vm.runInNewContext(SRC, { window, fetch, Date, Math, Array, String, Number, Object, isFinite, Promise });
  return { window, log, store };
}
const inMin = (m) => new Date(Date.now() + m * 60_000).toISOString();
const rem = (id, m, extra = {}) => ({ id, title: "R " + id, status: "pending", due_at: inMin(m), ...extra });

test("native bridge: in a normal browser it defines nothing at all", () => {
  assert.equal(load({ native: false }).window.VeltplanNative, undefined);
  const noWindowCap = load({ native: true, plugin: false });
  assert.equal(noWindowCap.window.VeltplanNative.isNative(), false, "shell without the plugin: reports not native, schedules nothing");
});

test("native bridge: nothing is scheduled, and no permission asked, until the customer turns it on", async () => {
  const { window, log } = load({ reminders: [rem("a", 30)] });
  const N = window.VeltplanNative;
  assert.equal(N.isNative(), true);
  assert.equal(await N.isEnabled(), false);
  const out = await N.sync();
  assert.equal(out.skipped, true);
  assert.equal(log.requested, 0);
  assert.deepEqual(log.scheduled, []);
  assert.deepEqual(log.fetched, [], "does not even fetch reminders while off");
});

test("native bridge: enable() asks iOS from the tap, then mirrors only future pending reminders, soonest first, replacing what was there", async () => {
  const reminders = [rem("late", 600), rem("soon", 10), rem("past", -5), rem("done", 20, { status: "completed" }), rem("nodate", 0, { due_at: null }), rem("far", 60 * 24 * 40), rem("now", 0.01)];
  const { window, log } = load({ reminders });
  const r = await window.VeltplanNative.enable();
  assert.deepEqual(plain(r), { ok: true });
  assert.equal(log.requested, 1);
  assert.deepEqual(plain(log.cancelled[0]), [111, 222], "the previous schedule is cleared first, so nothing is duplicated");
  const sent = log.scheduled[0];
  assert.deepEqual(plain(sent.map((n) => n.extra.reminderId)), ["soon", "late"]);
  assert.ok(sent.every((n) => Number.isInteger(n.id) && n.id > 0 && n.id <= 0x7fffffff));
  assert.ok(sent[0].schedule.at instanceof Date && sent[0].schedule.at.getTime() > Date.now());
  assert.equal(sent[0].extra.href, "/app?view=reminders");
  assert.equal(await window.VeltplanNative.isEnabled(), true);
  assert.deepEqual(plain(log.fetched), ["/api/reminders?status=pending&limit=200"]);
});

test("native bridge: a denied permission leaves everything off and says why", async () => {
  const { window, log } = load({ perm: "denied", reminders: [rem("a", 30)] });
  const r = await window.VeltplanNative.enable();
  assert.deepEqual(plain(r), { ok: false, reason: "denied" });
  assert.deepEqual(log.scheduled, []);
  assert.equal(await window.VeltplanNative.isEnabled(), false);
});

test("native bridge: never exceeds iOS's pending-notification limit and ids are stable and unique", async () => {
  const many = Array.from({ length: 150 }, (_, i) => rem("r" + i, 10 + i));
  const { window } = load({ reminders: many });
  const plan = window.VeltplanNative._plan(many);
  assert.equal(plan.length, 60);
  assert.equal(new Set(plan.map((n) => n.id)).size, 60);
  assert.deepEqual(plain(window.VeltplanNative._plan(many).map((n) => n.id)), plain(plan.map((n) => n.id)), "same reminder, same id");
  assert.equal(plan[0].extra.reminderId, "r0");
});

test("native bridge: a signed-out or failing server leaves the existing schedule alone; clear() and disable() remove everything", async () => {
  const on = load({ reminders: [rem("a", 30)] });
  await on.window.VeltplanNative.enable();
  const fail = load({ status: 401, perm: "granted" });
  fail.store.set("veltplan.deviceReminders", "1");
  const out = await fail.window.VeltplanNative.sync();
  assert.equal(out.skipped, true);
  assert.deepEqual(fail.log.cancelled, [], "401 must not wipe the schedule");

  await on.window.VeltplanNative.clear();
  assert.deepEqual(on.log.cancelled.at(-1).length > 0, true);
  const off = load({ reminders: [rem("a", 30)] });
  await off.window.VeltplanNative.enable();
  await off.window.VeltplanNative.disable();
  assert.equal(await off.window.VeltplanNative.isEnabled(), false);
  assert.deepEqual(off.log.scheduled, []);
});

test("native bridge: overlapping syncs are coalesced, and a notification tap only follows a fixed in-app path", async () => {
  const { window, log, store } = load({ reminders: [rem("a", 30)], perm: "granted" });
  store.set("veltplan.deviceReminders", "1");
  const a = window.VeltplanNative.sync();
  const b = window.VeltplanNative.sync();
  const c = window.VeltplanNative.sync();
  await Promise.all([a, b, c]);
  assert.equal(log.fetched.length, 2, "one run plus one follow-up, not three");
  const tap = log.listeners.localNotificationActionPerformed;
  tap({ notification: { extra: { href: "https://evil.example/x" } } });
  tap({ notification: { extra: { href: "//evil.example" } } });
  tap({ notification: { extra: { href: "/app?view=reminders&x=1" } } });
  assert.equal(log.href, null);
  tap({ notification: { extra: { href: "/app?view=reminders" } } });
  assert.equal(log.href, "/app?view=reminders");
});

test("native bridge: the page wires it in only where intended, and sign-out and account deletion clear it", () => {
  const app = readFileSync(new URL("../public/app.html", import.meta.url), "utf8");
  const appJs = readFileSync(new URL("../public/assets/app.js", import.meta.url), "utf8");
  assert.match(app, /<script src="\/assets\/native-bridge\.js"><\/script>/);
  assert.match(appJs, /window\.VeltplanNative\) await window\.VeltplanNative\.clear\(\)/);
  assert.match(app, /VeltplanNative\.clear\(\)/, "account deletion clears device notifications");
  assert.ok(!/native-bridge/.test(readFileSync(new URL("../public/login.html", import.meta.url), "utf8")));
});

test("native bridge: sign-out and deletion (clear) forget the opt-in, so the next person on a shared phone is not auto-synced", async () => {
  const first = load({ reminders: [rem("a", 30)] });
  await first.window.VeltplanNative.enable();
  assert.equal(first.store.get("veltplan.deviceReminders"), "1");
  await first.window.VeltplanNative.clear();
  assert.equal(first.store.has("veltplan.deviceReminders"), false, "the flag is removed");
  assert.equal(await first.window.VeltplanNative.isEnabled(), false);
  const out = await first.window.VeltplanNative.sync();
  assert.equal(out.skipped, true, "a later sync does nothing until that person turns it on themselves");
  assert.deepEqual(first.log.fetched.filter((u) => /reminders/.test(u)).length, 1, "only the first person's own enable() fetched reminders");
});
