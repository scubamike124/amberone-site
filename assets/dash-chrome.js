/* Shared dashboard chrome — consistent light V3 nav on every page */
(function () {
  const path = location.pathname.replace(/\/$/, "") || "/dashboard";
  // Static labels today; escaped anyway so the nav can never become an injection point.
  const esc = (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  const is = (p) => path === p || path.startsWith(p + "/") || path.endsWith(p);

  const links = [
    { label: "Workspace", type: "label" },
    { href: "/dashboard/", label: "Home", match: (p) => p === "/dashboard" || p.endsWith("/dashboard") },
    { href: "/dashboard/calendar", label: "Calendar" },
    { href: "/dashboard/reminders", label: "Reminders" },
    { href: "/dashboard/memories", label: "Memories" },
    { href: "/dashboard/notes", label: "Notes" },
    { href: "/dashboard/projects", label: "Projects" },
    { href: "/dashboard/files", label: "Files" },
    { href: "/dashboard/connections", label: "Connections" },
    { label: "Account", type: "label" },
    { href: "/dashboard/billing", label: "Billing" },
    { href: "/dashboard/settings", label: "Settings" },
    { href: "/dashboard/notifications", label: "Notifications" },
    { href: "/dashboard/onboarding", label: "Onboarding" },
    { href: "/pricing", label: "Upgrade plan" },
    { label: "Surfaces", type: "label" },
    { href: "/dashboard/family/", label: "Family" },
    { href: "/dashboard/executive/", label: "Executive" },
    { href: "/dashboard/business/", label: "Business" },
    { href: "/dashboard/marketplace", label: "Marketplace" },
  ];

  function renderAside(activeHint) {
    return links
      .map((item) => {
        if (item.type === "label") return `<div class="nav-label">${esc(item.label)}</div>`;
        const on =
          (item.match && item.match(path)) ||
          (!item.match && (is(item.href.replace(/\/$/, "")) || path.includes(item.href.replace(/\/$/, "")))) ||
          (activeHint && item.label.toLowerCase() === activeHint.toLowerCase());
        return `<a class="${on ? "is-on" : ""}" href="${esc(item.href)}">${esc(item.label)}</a>`;
      })
      .join("");
  }

  document.querySelectorAll("[data-dash-nav]").forEach((el) => {
    el.innerHTML = renderAside(el.getAttribute("data-active") || "");
    el.classList.add("panel", "dash-nav");
  });
})();
