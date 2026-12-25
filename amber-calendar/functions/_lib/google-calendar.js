import { originFrom, nowIso } from "./core.js";
import { openToken, sealToken } from "./secretbox.js";

/** The scopes the sign-in asks Google for. Exported so the privacy page's scope list is tested against the real value. */
export const CALENDAR_SCOPE =
  "https://www.googleapis.com/auth/calendar https://www.googleapis.com/auth/userinfo.email";

export function isGoogleCalendarOAuthConfigured(env) {
  return Boolean(env?.GOOGLE_CALENDAR_CLIENT_ID && env?.GOOGLE_CALENDAR_CLIENT_SECRET);
}

export function googleOAuthRedirectUri(request) {
  return `${originFrom(request)}/api/google-calendar-oauth`;
}

export function googleAuthUrl({ clientId, redirectUri, state }) {
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", CALENDAR_SCOPE);
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("include_granted_scopes", "true");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("state", state);
  return url.toString();
}

async function tokenRequest(env, body) {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CALENDAR_CLIENT_ID,
      client_secret: env.GOOGLE_CALENDAR_CLIENT_SECRET,
      ...body,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error_description || data.error || `Google token exchange failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

export async function exchangeGoogleCode(env, { code, redirectUri }) {
  return tokenRequest(env, {
    code,
    redirect_uri: redirectUri,
    grant_type: "authorization_code",
  });
}

export async function refreshGoogleAccessToken(env, refreshToken) {
  return tokenRequest(env, {
    refresh_token: refreshToken,
    grant_type: "refresh_token",
  });
}

/**
 * Revokes a Google grant (account deletion). Revoking the refresh token also ends every access token issued from it.
 * Google answers 400 invalid_token for a token that is already revoked or expired: that is the state we want, so it is
 * success. Never throws; returns { ok, status }.
 */
export async function revokeGoogleToken(token) {
  try {
    const res = await fetch("https://oauth2.googleapis.com/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token }),
    });
    if (res.ok) return { ok: true, status: res.status };
    const data = await res.json().catch(() => ({}));
    if (res.status === 400 && data?.error === "invalid_token") return { ok: true, status: res.status, alreadyInvalid: true };
    return { ok: false, status: res.status };
  } catch {
    return { ok: false, status: 0 };
  }
}

/**
 * Revokes the Google grant held in a connected_accounts row (native OAuth: its sealed refresh token, else the access token).
 * 'none' when the row holds no Google token (a pending row, or a Composio-managed link), 'revoked', or 'failed'.
 */
export async function revokeConnectionGrant(env, row) {
  const meta = parseConnectionMeta(row);
  const sealed = meta.refresh_token || meta.access_token;
  if (!sealed) return "none";
  let token;
  try {
    token = await openToken(env, sealed);
  } catch {
    return "failed";
  }
  return (await revokeGoogleToken(token)).ok ? "revoked" : "failed";
}

export function parseConnectionMeta(row) {
  try {
    return JSON.parse(row?.metadata_json || "{}") || {};
  } catch {
    return {};
  }
}

/** Seals the token fields of a connection's metadata (idempotent: already-sealed values are kept). */
export async function sealConnectionMeta(env, meta) {
  const out = { ...meta };
  for (const key of ["access_token", "refresh_token"]) {
    if (out[key] && !String(out[key]).startsWith("enc:v1:")) out[key] = await sealToken(env, out[key]);
  }
  return out;
}

/** `forceRefresh` skips the stored access token even if it has not expired (Google has just refused it). */
export async function getGoogleAccessToken(env, db, connection, { forceRefresh = false } = {}) {
  const meta = parseConnectionMeta(connection);
  const expiry = Number(meta.expiry || 0);
  if (!forceRefresh && meta.access_token && expiry && Date.now() < expiry - 60_000) {
    return { accessToken: await openToken(env, meta.access_token), meta, connection };
  }
  if (!meta.refresh_token) return null;
  const refreshToken = await openToken(env, meta.refresh_token);
  let tokens;
  try {
    tokens = await refreshGoogleAccessToken(env, refreshToken);
  } catch (err) {
    // Google answers invalid_grant when the customer revoked access: mark the link so the UI asks them to reconnect
    // instead of failing every sync forever.
    if (/invalid_grant|revoked|expired/i.test(String(err?.message))) {
      await db
        .prepare("UPDATE connected_accounts SET status = 'needs_reconnect', updated_at = ? WHERE id = ?")
        .bind(nowIso(), connection.id)
        .run();
      err.status = 401;
      err.message = "Google access was revoked or expired. Reconnect Google Calendar.";
    }
    throw err;
  }
  const next = await sealConnectionMeta(env, {
    ...meta,
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token || refreshToken,
    token_type: tokens.token_type || meta.token_type,
    expiry: Date.now() + Number(tokens.expires_in || 3600) * 1000,
  });
  await db
    .prepare("UPDATE connected_accounts SET metadata_json = ?, status = 'ACTIVE', updated_at = ? WHERE id = ?")
    .bind(JSON.stringify(next), nowIso(), connection.id)
    .run();
  return { accessToken: tokens.access_token, meta: next, connection };
}

/**
 * Lists events in the window, following nextPageToken (AmberOne read only the first 100) and keeping cancelled ones so sync
 * can remove them. Returns `{ items, complete }`; `complete` is false when Google had more pages than `maxPages`.
 */
export async function listGoogleCalendarEvents(accessToken, { timeMin, timeMax }, { maxPages = 10 } = {}) {
  const items = [];
  let pageToken = null;
  for (let page = 0; page < maxPages; page++) {
    const url = new URL("https://www.googleapis.com/calendar/v3/calendars/primary/events");
    url.searchParams.set("timeMin", timeMin);
    url.searchParams.set("timeMax", timeMax);
    url.searchParams.set("singleEvents", "true");
    url.searchParams.set("orderBy", "startTime");
    url.searchParams.set("showDeleted", "true");
    url.searchParams.set("maxResults", "250");
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const res = await fetch(url.toString(), { headers: { Authorization: `Bearer ${accessToken}` } });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const err = new Error(data?.error?.message || `Google Calendar list failed (${res.status})`);
      err.status = res.status;
      throw err;
    }
    // A 200 whose body is not an events listing (cut off, a gateway page, an error object) is a fault, not an empty
    // calendar: sync must stop here rather than treat everything it did not see as deleted in Google.
    if (!data || !Array.isArray(data.items)) {
      const err = new Error("Google Calendar returned an answer that could not be read. Nothing was changed; try again.");
      err.status = 502;
      throw err;
    }
    items.push(...data.items);
    pageToken = data.nextPageToken || null;
    if (!pageToken) break;
  }
  return { items, complete: !pageToken };
}

export async function googleUserEmail(accessToken) {
  const res = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const data = await res.json().catch(() => ({}));
  return data.email || null;
}
