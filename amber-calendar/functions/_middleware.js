/**
 * Runs for every /api/* request (public/_routes.json). It ensures the D1 schema exists, then adds the security headers that
 * public/_headers cannot add: Cloudflare Pages applies `_headers` to static assets only, never to Functions responses.
 */
import { ensureSchema } from "./_lib/core.js";

const API_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
};

export async function onRequest(context) {
  if (context.env.DB) {
    try {
      await ensureSchema(context.env.DB);
    } catch {
      // continue; handlers will surface DB errors
    }
  }
  const res = await context.next();
  // A fresh Response so the headers are mutable even when the upstream one is not.
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(API_HEADERS)) if (!out.headers.has(k)) out.headers.set(k, v);
  return out;
}
