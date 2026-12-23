/* Veltplan device reminders: the web side of the bridge to the iPhone app's native shell.
 *
 * Feature-detected. In a normal browser (no Capacitor native platform) this file defines NOTHING: window.VeltplanNative is
 * never created, so every page behaves exactly as before. Inside the iPhone app it schedules the customer's upcoming
 * pending reminders as local notifications through the Capacitor LocalNotifications plugin, so a reminder reaches the
 * phone when the app is closed. The server stays the source of truth (it still creates the in-app notice and the optional
 * email); this only mirrors reminders that are still pending. It talks to nothing but this site's own /api/reminders.
 *
 * Only after the customer turns it on (enable() asks iOS for permission from their tap, never at launch).
 * Design notes and the shell side: docs/IOS-NATIVE-BRIDGE.md.
 */
(function () {
  "use strict";
  var FLAG = "veltplan.deviceReminders";
  /** iOS keeps at most 64 pending local notifications per app; stay under it. */
  var MAX_SCHEDULED = 60;
  var HORIZON_MS = 30 * 86400000;
  var MIN_LEAD_MS = 5000;
  var SAFE_TAP_TARGET = /^\/app\?view=[a-z]{1,20}$/;

  function nativePlatform() {
    try {
      var C = window.Capacitor;
      return Boolean(C && typeof C.isNativePlatform === "function" && C.isNativePlatform());
    } catch (e) {
      return false;
    }
  }
  if (!nativePlatform()) return;

  function plugin() {
    try {
      var p = window.Capacitor.Plugins && window.Capacitor.Plugins.LocalNotifications;
      return p && typeof p.schedule === "function" ? p : null;
    } catch (e) {
      return null;
    }
  }
  function flagGet() {
    try { return window.localStorage.getItem(FLAG) === "1"; } catch (e) { return false; }
  }
  function flagSet(on) {
    try { if (on) window.localStorage.setItem(FLAG, "1"); else window.localStorage.removeItem(FLAG); } catch (e) { /* storage unavailable: treated as off */ }
  }

  /** Stable positive 31-bit id for a reminder (FNV-1a), so rescheduling the same reminder yields the same notification id. */
  function stableId(text) {
    var h = 0x811c9dc5;
    for (var i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return (h & 0x7fffffff) || 1;
  }
  function clip(v, n) {
    return v === null || v === undefined ? "" : String(v).slice(0, n);
  }

  /** The notifications to hold on the device: pending reminders due within the horizon, soonest first, at most MAX_SCHEDULED. */
  function plan(reminders, now) {
    var t = now === undefined ? Date.now() : now;
    var rows = (Array.isArray(reminders) ? reminders : [])
      .map(function (r) { return { r: r, due: r && r.due_at ? Date.parse(r.due_at) : NaN }; })
      .filter(function (x) { return x.r && x.r.id && x.r.status === "pending" && isFinite(x.due) && x.due >= t + MIN_LEAD_MS && x.due <= t + HORIZON_MS; })
      .sort(function (a, b) { return a.due - b.due; })
      .slice(0, MAX_SCHEDULED);
    var used = {};
    return rows.map(function (x) {
      var id = stableId(String(x.r.id));
      while (used[id]) id = (id % 0x7fffffff) + 1;
      used[id] = true;
      return {
        id: id,
        title: clip(x.r.title, 120) || "Reminder",
        body: clip(x.r.body, 200),
        schedule: { at: new Date(x.due), allowWhileIdle: true },
        extra: { reminderId: String(x.r.id), href: "/app?view=reminders" },
      };
    });
  }

  async function fetchPending() {
    var res = await fetch("/api/reminders?status=pending&limit=200", { credentials: "same-origin", headers: { "Content-Type": "application/json" } });
    if (!res.ok) return null; // signed out or server trouble: leave what is already scheduled alone
    var data = await res.json().catch(function () { return {}; });
    return Array.isArray(data.reminders) ? data.reminders : null;
  }

  async function cancelAll(p) {
    var pending = await p.getPending();
    var list = (pending && pending.notifications) || [];
    if (list.length) await p.cancel({ notifications: list.map(function (n) { return { id: n.id }; }) });
  }

  var running = null;
  var again = false;
  async function runSync() {
    var p = plugin();
    if (!p || !flagGet()) return { skipped: true, scheduled: 0 };
    var perm = await p.checkPermissions();
    if (!perm || perm.display !== "granted") return { skipped: true, scheduled: 0 };
    var reminders = await fetchPending();
    if (!reminders) return { skipped: true, scheduled: 0 };
    var notifications = plan(reminders);
    await cancelAll(p);
    if (notifications.length) await p.schedule({ notifications: notifications });
    return { skipped: false, scheduled: notifications.length };
  }

  var api = {
    isNative: function () { return Boolean(plugin()); },
    isEnabled: async function () {
      var p = plugin();
      if (!p || !flagGet()) return false;
      try {
        var perm = await p.checkPermissions();
        return Boolean(perm && perm.display === "granted");
      } catch (e) {
        return false;
      }
    },
    /** Called from the customer's tap. Asks iOS for permission, then mirrors their reminders. */
    enable: async function () {
      var p = plugin();
      if (!p) return { ok: false, reason: "unavailable" };
      try {
        var perm = await p.requestPermissions();
        if (!perm || perm.display !== "granted") return { ok: false, reason: "denied" };
        flagSet(true);
        await api.sync();
        return { ok: true };
      } catch (e) {
        return { ok: false, reason: "unavailable" };
      }
    },
    disable: async function () {
      flagSet(false);
      return api.clear();
    },
    /**
     * Removes every notification this app has scheduled (sign-out, account deletion, turning the feature off) and forgets the
     * opt-in, so the next person to sign in on a shared phone is not synced without choosing it. Never throws.
     */
    clear: async function () {
      flagSet(false);
      var p = plugin();
      if (!p) return;
      try { await cancelAll(p); } catch (e) { /* nothing more to do */ }
    },
    /** Re-mirrors pending reminders. Calls that overlap are coalesced into one follow-up run. Never throws. */
    sync: function () {
      if (running) { again = true; return running; }
      running = (async function () {
        try {
          var out = await runSync();
          while (again) { again = false; out = await runSync(); }
          return out;
        } catch (e) {
          return { skipped: true, scheduled: 0, error: true };
        } finally {
          running = null;
          again = false;
        }
      })();
      return running;
    },
    _plan: plan,
    _stableId: stableId,
  };
  window.VeltplanNative = api;

  // Tapping a reminder notification opens the reminders view. Only a fixed in-app path is ever followed.
  try {
    var p0 = plugin();
    if (p0 && typeof p0.addListener === "function") {
      p0.addListener("localNotificationActionPerformed", function (event) {
        var href = event && event.notification && event.notification.extra && event.notification.extra.href;
        if (typeof href === "string" && SAFE_TAP_TARGET.test(href)) window.location.href = href;
      });
    }
  } catch (e) { /* listener unavailable: the notification still shows */ }
})();
