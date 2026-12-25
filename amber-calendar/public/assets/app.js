/* Veltplan client helpers. Adapted from amberone-site assets/app.js @ c222800 (api, banners, auth guard, logout);
   checkout, beta banner and the sales chat widget are not part of this product. */
window.AmberCalendar = {
  async api(path, options = {}) {
    const res = await fetch(path, {
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", ...(options.headers || {}) },
      ...options,
    });
    const data = await res.json().catch(() => ({}));
    return { res, data };
  },
  esc(value) {
    return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  },
  showBanner(el, message, kind = "warn") {
    if (!el) return;
    el.className = `banner is-on ${kind}`;
    el.textContent = message;
  },
  qs(name) {
    return new URLSearchParams(location.search).get(name);
  },
  /**
   * Only same-site relative paths are accepted for ?next= (blocks open redirects): one leading slash that is not followed
   * by another slash or a backslash (browsers treat "/\\evil.com" like "//evil.com"), and no backslash or control character
   * anywhere (browsers strip tabs and newlines, so "/\t/evil.com" would become "//evil.com").
   */
  isSafeNext(next) {
    return typeof next === "string" && /^\/(?![\/\\])[^\\\u0000-\u001f\u007f]*$/.test(next);
  },
  safeNext(fallback = "/app") {
    const next = this.qs("next");
    return this.isSafeNext(next) ? next : fallback;
  },
  /** YYYY-MM-DD of an ISO instant as seen in `timeZone` (UTC when there is none); "" for an empty or unreadable value. */
  dateInZone(iso, timeZone) {
    const d = new Date(iso);
    if (!iso || isNaN(d)) return "";
    let zone = timeZone || "UTC";
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: zone });
    } catch {
      zone = "UTC";
    }
    return new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
  },
  /**
   * The calendar day (YYYY-MM-DD) an event is shown on. A timed event: the day its start falls on for the person looking.
   * An all-day event is a date, not an instant: the date in the event's own timezone, or UTC when it has none (a Google
   * all-day event is stored as that date's UTC midnight, which is still the day before anywhere west of Greenwich).
   */
  eventDayKey(event) {
    if (event && event.all_day) return this.dateInZone(event.starts_at, event.timezone);
    const d = new Date(event && event.starts_at);
    if (!event || !event.starts_at || isNaN(d)) return "";
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  },
  /**
   * One row of the notifications list. Titles and text come from people (an event title, a family name), so everything is
   * escaped; a link is made only for a same-site path. A shared-event notice carries the start as an ISO instant, shown
   * here as a local date and time.
   */
  notificationItemHtml(n) {
    const esc = this.esc;
    const local = (iso) => (iso && !isNaN(new Date(iso)) ? new Date(iso).toLocaleString() : "");
    const body = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(n.body || "") ? local(n.body) : n.body || "";
    const title = this.isSafeNext(n.href) ? `<a href="${esc(n.href)}">${esc(n.title)}</a>` : esc(n.title);
    return `<li class="list-item ${n.read_at ? "is-read" : "is-unread"}"><div class="meta-col"><strong>${title}</strong>${body ? `<span class="sub">${esc(body)}</span>` : ""}<span class="sub">${esc(local(n.created_at))}</span></div>${n.read_at ? "" : `<div class="row-actions"><button class="btn btn-ghost btn-sm" type="button" data-read="${esc(n.id)}">Mark read</button></div>`}</li>`;
  },
  async requireAuth() {
    const { res, data } = await this.api("/api/auth/me");
    if (!res.ok || !data.user) {
      location.href = `/login?next=${encodeURIComponent(location.pathname + location.search)}`;
      return null;
    }
    return data.user;
  },
  async logout() {
    await this.api("/api/auth/logout", { method: "POST", body: "{}" });
    // On a shared phone, the next person must not get this person's reminder notifications (iPhone app only; no-op in a browser).
    if (window.VeltplanNative) await window.VeltplanNative.clear();
    location.href = "/";
  },
};
