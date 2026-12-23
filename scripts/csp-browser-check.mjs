#!/usr/bin/env node
/**
 * Optional real-browser check of the script-src policy (needs a local Chrome/Chromium; not part of the test suites).
 * Serves the repository's static files with the exact _headers CSP on 127.0.0.1, opens every page in headless Chrome and
 * reports any CSP violation on it. A negative control page with an injected inline script must be refused, which proves the
 * policy is enforced and not just present. External hosts are unreachable on purpose (fonts), only the page's own code runs.
 *   node scripts/csp-browser-check.mjs [/path/to/chrome]
 */
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ROOT, servedHtmlFiles } from "./csp.mjs";

const chrome = process.argv[2] || ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find(existsSync);
if (!chrome) { console.log("no Chrome found; skipped"); process.exit(0); }
const base = path.resolve(ROOT.pathname);
const csp = /Content-Security-Policy: (.*)/.exec(readFileSync(path.join(base, "_headers"), "utf8"))[1];
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png" };
const isFile = (f) => { try { return statSync(f).isFile(); } catch { return false; } };
const server = createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/__injected") {
    const html = readFileSync(path.join(base, "login.html"), "utf8").replace("</body>", "<script>console.log('INJECTED-RAN')</script></body>");
    res.writeHead(200, { "content-type": MIME[".html"], "content-security-policy": csp });
    return res.end(html);
  }
  if (url.pathname.startsWith("/api/")) { res.writeHead(401, { "content-type": "application/json" }); return res.end('{"user":null}'); }
  const rel = decodeURIComponent(url.pathname).replace(/^\/+/, "");
  const hit = [rel, `${rel}.html`, path.join(rel, "index.html")].find((c) => c && path.join(base, c).startsWith(base) && isFile(path.join(base, c)));
  if (!hit) { res.writeHead(404); return res.end("not found"); }
  res.writeHead(200, { "content-type": MIME[path.extname(hit)] || "application/octet-stream", "content-security-policy": csp });
  res.end(readFileSync(path.join(base, hit)));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;

/** Opens one URL in headless Chrome and returns everything it logged (console messages go to stderr). */
function logOf(p) {
  const profile = mkdtempSync(path.join(tmpdir(), "csp-chrome-"));
  return new Promise((resolve) => {
    const child = spawn(chrome, ["--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--disable-breakpad", "--no-first-run",
      `--user-data-dir=${profile}`, "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1", "--enable-logging=stderr", "--v=0",
      "--virtual-time-budget=3000", "--dump-dom", `http://127.0.0.1:${port}${p}`], { stdio: ["ignore", "pipe", "pipe"], detached: true });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const done = () => { try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ } rmSync(profile, { recursive: true, force: true }); resolve(out); };
    const timer = setTimeout(done, 25_000);
    child.on("exit", () => { clearTimeout(timer); done(); });
  });
}

let bad = 0;
const control = await logOf("/__injected");
const refused = /Executing inline script violates the following Content Security Policy|Refused to execute inline script/.test(control);
const ran = /CONSOLE[^\n]*"INJECTED-RAN"/.test(control);
console.log(`negative control (injected inline script): ${refused && !ran ? "REFUSED, as it must be" : "NOT REFUSED: the policy is not enforced"}`);
if (!(refused && !ran)) bad++;
for (const f of servedHtmlFiles()) {
  const p = "/" + f.replace(/(^|\/)index\.html$/, "$1").replace(/\.html$/, "");
  const log = await logOf(p);
  const violations = log.split("\n").filter((l) => /violates the following Content Security Policy|Refused to (execute|load)/i.test(l));
  console.log(`${violations.length ? "FAIL" : "ok  "} ${p}${violations.length ? "\n   " + violations.slice(0, 2).join("\n   ").slice(0, 400) : ""}`);
  if (violations.length) bad++;
}
server.close();
process.exit(bad ? 1 : 0);
