#!/usr/bin/env node
/**
 * Content-Security-Policy `script-src` for the static site (_headers).
 *
 * 29 pages carry one inline <script> each, and no page has an inline event handler, a javascript: URL, a script from another
 * origin, eval or a dynamically built <script>. So instead of 'unsafe-inline' the policy lists the SHA-256 of each inline
 * script: only the exact code in the repository runs, and an injected script (a missed escape) is blocked by the browser.
 * Other resource types are not restricted (no default-src), so nothing but scripts can be affected by this header.
 *
 * Editing an inline script changes its hash: run `npm run csp` to rewrite _headers. `npm run test:csp` and build-check
 * fail while _headers is stale, so a page can never ship with a hash that does not match.
 *
 * Cloudflare Pages allows 2,000 characters per _headers line; the policy is one line (MAX_LINE below keeps a margin), so the
 * practical limit is about 30 distinct inline scripts. Past that, move inline scripts to /assets/*.js files (same-origin).
 *
 *   node scripts/csp.mjs           print the policy
 *   node scripts/csp.mjs --write   rewrite _headers
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

export const ROOT = new URL("../", import.meta.url);
/** Not served (see scripts/assemble-dist.mjs PRUNE), or not this product. */
const SKIP_DIRS = new Set([".git", "node_modules", "dist", "docs", "scripts", "functions", "cron-worker", "www-redirect-worker", "amber-calendar", ".cursor"]);
export const MAX_LINE = 1950;
export const INLINE_SCRIPT = /<script(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/gi;

export function servedHtmlFiles(root = ROOT) {
  const base = path.resolve(root.pathname ?? root);
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      if (SKIP_DIRS.has(entry)) continue;
      const full = path.join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (entry.endsWith(".html")) out.push(path.relative(base, full).split(path.sep).join("/"));
    }
  };
  walk(base);
  return out.sort();
}

/** The hash the browser computes: SHA-256 of the script text after the HTML parser's newline normalisation (CRLF/CR become LF). */
export const scriptHash = (text) => `'sha256-${createHash("sha256").update(text.replace(/\r\n?/g, "\n"), "utf8").digest("base64")}'`;

/** Every inline script of every served page: [{ file, hash, text, attrs }]. */
export function inlineScripts(root = ROOT) {
  const base = path.resolve(root.pathname ?? root);
  const out = [];
  for (const file of servedHtmlFiles(root)) {
    const html = readFileSync(path.join(base, file), "utf8");
    for (const m of html.matchAll(INLINE_SCRIPT)) {
      if (!m[2].trim()) continue;
      out.push({ file, attrs: m[1].trim(), text: m[2], hash: scriptHash(m[2]) });
    }
  }
  return out;
}

export function policy(root = ROOT) {
  const hashes = [...new Set(inlineScripts(root).map((s) => s.hash))].sort();
  return ["frame-ancestors 'self'", "object-src 'none'", "base-uri 'self'", `script-src 'self' ${hashes.join(" ")}`.trim()].join("; ");
}

export function headersFile(root = ROOT) {
  return `/*
  X-Content-Type-Options: nosniff
  X-Frame-Options: SAMEORIGIN
  Referrer-Policy: strict-origin-when-cross-origin
  Permissions-Policy: camera=(), microphone=(), geolocation=()
  Strict-Transport-Security: max-age=31536000
  Content-Security-Policy: ${policy(root)}
`;
}

if (process.argv[1] && process.argv[1].endsWith("csp.mjs")) {
  if (process.argv.includes("--write")) {
    writeFileSync(new URL("_headers", ROOT), headersFile());
    console.log("_headers written");
  } else console.log(policy());
}
