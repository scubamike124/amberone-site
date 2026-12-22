/* Amber Calendar client helpers. Adapted from amberone-site assets/app.js @ c222800 (api, banners, auth guard, logout);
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
  /** Only same-site relative paths are accepted for ?next= (blocks open redirects). */
  safeNext(fallback = "/app") {
    const next = this.qs("next");
    return next && /^\/(?!\/)/.test(next) ? next : fallback;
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
    location.href = "/";
  },
};
