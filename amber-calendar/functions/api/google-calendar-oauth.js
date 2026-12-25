import { ensureSchema, getUserFromRequest, json, nowIso, originFrom, uid } from "../_lib/core.js";
import { isTokenEncryptionConfigured } from "../_lib/secretbox.js";
import {
  exchangeGoogleCode,
  sealConnectionMeta,
  googleAuthUrl,
  googleOAuthRedirectUri,
  googleUserEmail,
  isGoogleCalendarOAuthConfigured,
} from "../_lib/google-calendar.js";

const TOOLKIT = "googlecalendar";
/** How long a started Google sign-in may take to come back. */
const OAUTH_STATE_TTL_MS = 10 * 60_000;

function htmlRedirect(location) {
  return new Response(null, {
    status: 302,
    headers: { Location: location, "Cache-Control": "no-store" },
  });
}

export async function onRequestGet(context) {
  const env = context.env;
  const db = env.DB;
  if (!db) return json({ error: "Database not configured" }, 503);
  await ensureSchema(db);

  if (!isGoogleCalendarOAuthConfigured(env)) {
    return json(
      {
        error:
          "Google Calendar connection is not configured on this site yet.",
      },
      503,
    );
  }

  const url = new URL(context.request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const error = url.searchParams.get("error");
  const redirectUri = googleOAuthRedirectUri(context.request);
  const origin = originFrom(context.request);

  if (error) {
    return htmlRedirect(`${origin}/app?view=connections&connected=${TOOLKIT}&error=${encodeURIComponent(error)}`);
  }

  if (!code) {
    const user = await getUserFromRequest(db, context.request);
    if (!user) {
      return htmlRedirect(`${origin}/login?next=/app`);
    }
    if (!isTokenEncryptionConfigured(env)) {
      return json({ error: "Google Calendar cannot be connected until TOKEN_ENCRYPTION_KEY is configured for this site." }, 503);
    }
    const nonce = uid("gcal");
    const ts = nowIso();
    // The pending state lives in its own table with a short TTL. It never touches an existing connection: AmberOne
    // overwrote the live link's metadata here, so a stray GET to this URL silently disconnected an ACTIVE Google link.
    await db.prepare("DELETE FROM oauth_states WHERE user_id = ? AND (toolkit = ? OR expires_at <= ?)").bind(user.id, TOOLKIT, ts).run();
    await db
      .prepare("INSERT INTO oauth_states (state, user_id, toolkit, expires_at, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind(nonce, user.id, TOOLKIT, new Date(Date.now() + OAUTH_STATE_TTL_MS).toISOString(), ts)
      .run();
    const existing = await db
      .prepare("SELECT id FROM connected_accounts WHERE user_id = ? AND toolkit = ? ORDER BY updated_at DESC LIMIT 1")
      .bind(user.id, TOOLKIT)
      .first();
    if (!existing) {
      await db
        .prepare(
          `INSERT INTO connected_accounts (id, user_id, provider, toolkit, status, composio_connected_account_id, auth_config_id, metadata_json, created_at, updated_at)
           VALUES (?, ?, 'google', ?, 'pending', NULL, NULL, NULL, ?, ?)`,
        )
        .bind(uid("conn"), user.id, TOOLKIT, ts, ts)
        .run();
    }
    return htmlRedirect(
      googleAuthUrl({
        clientId: env.GOOGLE_CALENDAR_CLIENT_ID,
        redirectUri,
        state: nonce,
      }),
    );
  }

  if (!state) {
    return htmlRedirect(`${origin}/app?view=connections&connected=${TOOLKIT}&error=missing_state`);
  }

  // Exact match on the stored nonce (AmberOne used LIKE '%...%', where a "%" in state matched other users' pending links),
  // and the signed-in user must be the one who started the flow, so a stolen link cannot attach someone else's Google account.
  const user = await getUserFromRequest(db, context.request);
  if (!user) return htmlRedirect(`${origin}/login?next=/app`);
  const pending = await db
    .prepare("SELECT state, user_id FROM oauth_states WHERE state = ? AND toolkit = ? AND expires_at > ?")
    .bind(state, TOOLKIT, nowIso())
    .first();
  if (!pending || pending.user_id !== user.id) {
    return htmlRedirect(`${origin}/app?view=connections&connected=${TOOLKIT}&error=unknown_state`);
  }
  if (!isTokenEncryptionConfigured(env)) {
    return htmlRedirect(`${origin}/app?view=connections&connected=${TOOLKIT}&error=token_encryption_not_configured`);
  }

  // A state is single-use.
  await db.prepare("DELETE FROM oauth_states WHERE state = ?").bind(state).run();

  try {
    const tokens = await exchangeGoogleCode(env, { code, redirectUri });
    const email = tokens.access_token ? await googleUserEmail(tokens.access_token) : null;
    const meta = await sealConnectionMeta(env, {
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token || null,
      token_type: tokens.token_type || "Bearer",
      expiry: Date.now() + Number(tokens.expires_in || 3600) * 1000,
      google_email: email,
      native: true,
      // When this consent was given. Sync only tidies up copies it has seen since then, so events imported from an
      // earlier link (possibly another Google account) are left alone.
      linked_at: nowIso(),
    });
    const ts = nowIso();
    const connection = await db
      .prepare("SELECT id FROM connected_accounts WHERE user_id = ? AND toolkit = ? ORDER BY updated_at DESC LIMIT 1")
      .bind(user.id, TOOLKIT)
      .first();
    if (connection) {
      await db
        .prepare("UPDATE connected_accounts SET status = 'ACTIVE', metadata_json = ?, updated_at = ? WHERE id = ?")
        .bind(JSON.stringify(meta), ts, connection.id)
        .run();
    } else {
      await db
        .prepare(
          `INSERT INTO connected_accounts (id, user_id, provider, toolkit, status, composio_connected_account_id, auth_config_id, metadata_json, created_at, updated_at)
           VALUES (?, ?, 'google', ?, 'ACTIVE', NULL, NULL, ?, ?, ?)`,
        )
        .bind(uid("conn"), user.id, TOOLKIT, JSON.stringify(meta), ts, ts)
        .run();
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : "token_exchange_failed";
    return htmlRedirect(
      `${origin}/app?view=connections&connected=${TOOLKIT}&error=${encodeURIComponent(message.slice(0, 120))}`,
    );
  }

  return htmlRedirect(`${origin}/app?view=connections&connected=${TOOLKIT}`);
}
