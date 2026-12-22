#!/usr/bin/env node
/**
 * Content-Security-Policy for the static site (public/_headers).
 *
 * Five pages carry one inline <script> each (app, login, signup, forgot-password, reset-password). Instead of
 * 'unsafe-inline' the policy lists the SHA-256 of each inline script, so only the exact code in the repository runs.
 * Editing an inline script changes its hash: `npm run csp` rewrites public/_headers, and `npm run preflight` and the
 * test suite fail if the file is stale. No external script host is allowed.
 *
 * Styles: the pages use style="" attributes (and JavaScript-built markup does too), so style-src-attr allows inline
 * style attributes; <style> elements are NOT allowed (style-src-elem: own files plus Google Fonts CSS only).
 *
 *   node scripts/csp.mjs           print the policy
 *   node scripts/csp.mjs --write   rewrite public/_headers
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";

export const PUBLIC_DIR = new URL("../public/", import.meta.url);
const INLINE_SCRIPT = /<script(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/gi;

export function inlineScriptHashes(dir = PUBLIC_DIR) {
  const hashes = new Map();
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".html")).sort()) {
    const html = readFileSync(new URL(file, dir), "utf8");
    for (const m of html.matchAll(INLINE_SCRIPT)) {
      if (!m[2].trim()) continue;
      hashes.set(`'sha256-${createHash("sha256").update(m[2], "utf8").digest("base64")}'`, file);
    }
  }
  return hashes;
}

export function policy(dir = PUBLIC_DIR) {
  return [
    "default-src 'self'",
    `script-src 'self' ${[...inlineScriptHashes(dir).keys()].join(" ")}`.trim(),
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "style-src-elem 'self' https://fonts.googleapis.com",
    "style-src-attr 'unsafe-inline'",
    "font-src https://fonts.gstatic.com",
    "img-src 'self' data:",
    "connect-src 'self'",
    "manifest-src 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "object-src 'none'",
  ].join("; ");
}

export function headersFile(dir = PUBLIC_DIR) {
  return `/*
  X-Content-Type-Options: nosniff
  X-Frame-Options: DENY
  Referrer-Policy: strict-origin-when-cross-origin
  Permissions-Policy: camera=(), microphone=(), geolocation=()
  Strict-Transport-Security: max-age=31536000
  Cross-Origin-Opener-Policy: same-origin
  Content-Security-Policy: ${policy(dir)}
`;
}

if (process.argv[1] && process.argv[1].endsWith("csp.mjs")) {
  if (process.argv.includes("--write")) {
    writeFileSync(new URL("_headers", PUBLIC_DIR), headersFile());
    console.log("public/_headers written");
  } else console.log(policy());
}
