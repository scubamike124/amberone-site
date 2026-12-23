// Fail-closed release gate. Refuses to pass if the public output dir contains any secret-like
// path or file. Run immediately before `wrangler pages deploy dist`.
import { readdirSync, statSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";

const dist = path.resolve(process.argv[2] || "dist");
if (!existsSync(dist)) { console.error(JSON.stringify({ ok: false, error: "output dir missing: " + dist })); process.exit(1); }
const FORBIDDEN_PATH = [/^\.dev\.vars/i, /(^|\/)\.tmp(\/|$)/i, /(^|\/)\.env(\.|$)/i, /(^|\/)backups(\/|$)/i,
  /(^|\/)docs(\/|$)/i, /(^|\/)scripts(\/|$)/i, /\.sql$/i, /wrangler.*\.toml/i, /(^|\/)\.cursor(\/|$)/i,
  /package(-lock)?\.json$/i, /\.env\.example$/i, /^functions(\/|$)/i, /(^|\/)(cron-worker|www-redirect-worker)(\/|$)/i];
const hits = [];
function walk(dir, rel = "") {
  for (const e of readdirSync(dir)) {
    const abs = path.join(dir, e);
    const r = rel ? rel + "/" + e : e;
    if (FORBIDDEN_PATH.some((re) => re.test(r) || re.test(e))) hits.push(r);
    if (statSync(abs).isDirectory()) walk(abs, r);
  }
}
walk(dist);
if (hits.length) {
  console.error(JSON.stringify({ ok: false, blocked: hits.sort() }, null, 2));
  process.exit(1);
}
// The script-src policy must match the pages being shipped: a page whose inline script is not allowed by _headers would be
// blocked by every browser (a broken page), and a header without script-src leaves page scripts unrestricted (D7).
const { inlineScripts } = await import("./csp.mjs");
const headersFile = path.join(dist, "_headers");
const cspLine = existsSync(headersFile) ? (/^\s*Content-Security-Policy: (.*)$/m.exec(readFileSync(headersFile, "utf8")) || [])[1] || "" : "";
const allowed = new Set(((/(?:^|; )script-src ([^;]*)/.exec(cspLine) || [])[1] || "").split(" ").filter((t) => t.startsWith("'sha256-")));
const unmatched = inlineScripts(dist).filter((s) => !allowed.has(s.hash)).map((s) => s.file);
if (!cspLine.includes("script-src") || unmatched.length) {
  console.error(JSON.stringify({ ok: false, error: !cspLine.includes("script-src") ? "_headers has no script-src" : "inline scripts not allowed by the _headers script-src: run npm run csp and commit", pages: [...new Set(unmatched)].sort() }, null, 2));
  process.exit(1);
}
console.log(JSON.stringify({ ok: true, dir: path.basename(dist), note: "no secret paths in output; every inline script is allowed by script-src" }));
