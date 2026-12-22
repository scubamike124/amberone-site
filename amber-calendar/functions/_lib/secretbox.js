/**
 * Encrypts third-party OAuth tokens before they are written to D1.
 *
 * AmberOne stored Google access and refresh tokens as plaintext JSON in connected_accounts.metadata_json,
 * so anyone with read access to the database (a backup, a support query, an export) held a long-lived
 * key to a customer's calendar. Amber Calendar seals them with AES-256-GCM using a key derived from the
 * TOKEN_ENCRYPTION_KEY secret. Values carry a version prefix so legacy plaintext rows stay readable and
 * the scheme can change later.
 */
const PREFIX = "enc:v1:";

export function isTokenEncryptionConfigured(env) {
  return Boolean(env?.TOKEN_ENCRYPTION_KEY && String(env.TOKEN_ENCRYPTION_KEY).length >= 16);
}

async function importKey(env) {
  const raw = new TextEncoder().encode(String(env.TOKEN_ENCRYPTION_KEY));
  const digest = await crypto.subtle.digest("SHA-256", raw);
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

const b64 = (bytes) => btoa(String.fromCharCode(...bytes));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export async function sealToken(env, plaintext) {
  if (!isTokenEncryptionConfigured(env)) {
    const err = new Error("Token encryption is not configured (TOKEN_ENCRYPTION_KEY).");
    err.status = 503;
    throw err;
  }
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await importKey(env), new TextEncoder().encode(String(plaintext))),
  );
  return `${PREFIX}${b64(iv)}.${b64(ct)}`;
}

/** Returns plaintext; values without the prefix are returned unchanged (legacy rows). */
export async function openToken(env, value) {
  if (typeof value !== "string" || !value.startsWith(PREFIX)) return value;
  if (!isTokenEncryptionConfigured(env)) {
    const err = new Error("Token encryption is not configured (TOKEN_ENCRYPTION_KEY).");
    err.status = 503;
    throw err;
  }
  const [iv, ct] = value.slice(PREFIX.length).split(".");
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv) }, await importKey(env), unb64(ct));
  return new TextDecoder().decode(pt);
}
