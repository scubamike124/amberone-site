/**
 * D7: the script-src policy in _headers matches the code the pages actually ship.
 *   node --no-warnings scripts/csp.test.mjs
 * Offline. A real-browser confirmation is scripts/csp-browser-check.mjs (optional, needs Chrome).
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { INLINE_SCRIPT, MAX_LINE, headersFile, inlineScripts, policy, scriptHash, servedHtmlFiles } from "./csp.mjs";

let failures = 0;
async function check(label, fn) {
  try { await fn(); console.log(`  PASS  ${label}`); } catch (e) { failures++; console.log(`  FAIL  ${label} — ${e.message.split("\n")[0]}`); }
}
const ROOT = path.resolve(new URL("../", import.meta.url).pathname);
const headers = readFileSync(path.join(ROOT, "_headers"), "utf8");
const cspLine = /^\s*Content-Security-Policy: (.*)$/m.exec(headers)?.[1] || "";
const scriptSrc = (/(?:^|; )script-src ([^;]*)/.exec(cspLine) || [])[1] || "";
const hashesInHeader = scriptSrc.split(" ").filter((t) => t.startsWith("'sha256-"));
const scripts = inlineScripts();

console.log("\n=== D7: script-src ===");
await check("_headers carries a script-src, and it is generated from the pages (run `npm run csp` after editing an inline script)", async () => {
  assert.ok(scriptSrc, "no script-src directive in _headers: the page scripts are not restricted");
  assert.equal(headers, headersFile(), "_headers is stale: run npm run csp");
});
await check("every inline script of every served page has its hash in the header (so no page breaks) and the header lists no other hash (so nothing stale is allowed)", async () => {
  assert.ok(scripts.length >= 29, `only ${scripts.length} inline scripts found; the scanner is not reading the pages`);
  for (const s of scripts) assert.ok(hashesInHeader.includes(s.hash), `${s.file}: its inline script's hash is not allowed by the header`);
  const live = new Set(scripts.map((s) => s.hash));
  for (const h of hashesInHeader) assert.ok(live.has(h), `${h} is allowed but no page has that script`);
});
await check("the policy is not weakened: 'self' and hashes only, no unsafe-inline, unsafe-eval, wildcard, data:, blob:, http(s): sources or nonce", async () => {
  assert.match(scriptSrc, /^'self' 'sha256-/);
  for (const t of scriptSrc.split(" ")) assert.ok(t === "'self'" || /^'sha256-[A-Za-z0-9+/]{43}='$/.test(t), `unexpected script-src token ${t}`);
  assert.ok(/frame-ancestors 'self'/.test(cspLine) && /object-src 'none'/.test(cspLine) && /base-uri 'self'/.test(cspLine), "the earlier directives are kept");
});
await check("the header fits Cloudflare Pages' 2,000-character line limit with a margin", async () => {
  const longest = Math.max(...headers.split("\n").map((l) => l.length));
  assert.ok(longest <= MAX_LINE, `longest _headers line is ${longest} characters (limit 2000, margin to ${MAX_LINE}): move inline scripts to /assets/*.js`);
});
await check("the hash is the browser's: computed over the script text with newlines normalised", async () => {
  assert.equal(scriptHash("a\r\nb\rc"), scriptHash("a\nb\nc"));
  // sha256("") is a known value, so the encoding (standard base64, quoted) is the CSP form
  assert.equal(scriptHash(""), "'sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU='");
});

console.log("\n=== D7: nothing a script-src would block is used ===");
const htmlFiles = servedHtmlFiles();
const allJs = [];
(function walk(dir) {
  for (const e of readdirSync(dir)) {
    if (["node_modules", ".git", "dist", "docs", "scripts", "functions", "amber-calendar", "cron-worker", "www-redirect-worker"].includes(e)) continue;
    const f = path.join(dir, e);
    if (statSync(f).isDirectory()) walk(f);
    else if (e.endsWith(".js")) allJs.push(f);
  }
})(ROOT);
await check("no inline event-handler attribute and no javascript: URL on any page (they would be blocked)", async () => {
  for (const f of htmlFiles) {
    const html = readFileSync(path.join(ROOT, f), "utf8").replace(INLINE_SCRIPT, "");
    assert.ok(!/<[a-z][^>]*\s(on[a-z]+)\s*=/i.test(html), `${f}: inline event handler`);
    assert.ok(!/(?:href|src|action|formaction)\s*=\s*["']\s*javascript:/i.test(html), `${f}: javascript: URL`);
  }
});
await check("no inline event-handler attribute inside the HTML that scripts build (innerHTML templates); el.onclick = fn is fine", async () => {
  const sources = [...scripts.map((x) => [x.file, x.text]), ...allJs.map((f) => [path.relative(ROOT, f), readFileSync(f, "utf8")])];
  for (const [file, text] of sources) assert.ok(!/<[a-z][^<>]*\son[a-z]+\s*=/i.test(text.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, "")), `${file}: builds markup with an inline event handler`);
  assert.ok(!/<[a-z][^<>]*\son[a-z]+\s*=/i.test('<button onclick="x()">'.replace(/zzz/, "")) === false, "self-test: the pattern sees a handler");
});
await check("every external <script src> is same-origin (a path), none from another host", async () => {
  for (const f of htmlFiles) {
    const html = readFileSync(path.join(ROOT, f), "utf8");
    for (const m of html.matchAll(/<script[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)) {
      assert.ok(/^\/(?!\/)/.test(m[1]) || !/^(https?:)?\/\//i.test(m[1]), `${f}: script from another origin: ${m[1]}`);
    }
  }
});
await check("no eval, new Function, string timers, document.write, dynamic <script> creation, import() or workers in any page or asset script", async () => {
  const sources = [...scripts.map((s) => [s.file, s.text]), ...allJs.map((f) => [path.relative(ROOT, f), readFileSync(f, "utf8")])];
  const bad = /\beval\s*\(|new\s+Function\s*\(|set(?:Timeout|Interval)\s*\(\s*["'`]|document\.write|createElement\(\s*["']script|\bimport\s*\(|new\s+(?:Shared)?Worker\s*\(|importScripts/;
  for (const [file, text] of sources) assert.ok(!bad.test(text), `${file}: uses something script-src would block`);
});
await check("the scanner is not blind: an injected inline script on a page would not match any allowed hash", async () => {
  const injected = scriptHash("alert(document.cookie)");
  assert.ok(!hashesInHeader.includes(injected));
  const page = `<body><script>alert(document.cookie)</script></body>`;
  assert.equal([...page.matchAll(INLINE_SCRIPT)].length, 1);
});
await check("the policy printed by csp.mjs is the one in _headers", async () => {
  assert.equal(cspLine, policy());
});

console.log(failures ? `\ncsp: ${failures} FAILED` : "\ncsp: all checks passed");
process.exit(failures ? 1 : 0);
