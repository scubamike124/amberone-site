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
