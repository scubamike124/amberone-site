import { ensureSchema, getUserFromRequest, json, nowIso, readJson, uid, writeAudit } from "../_lib/core.js";
import { toIsoInstant } from "../_lib/events.js";
import { composioUserId, executeTool, isComposioConfigured, listConnectedAccounts } from "../_lib/composio.js";
import {
  getGoogleAccessToken,
  isGoogleCalendarOAuthConfigured,
  listGoogleCalendarEvents,
  parseConnectionMeta,
} from "../_lib/google-calendar.js";

const GOOGLE_CALENDAR_TOOLKIT = "googlecalendar";
const LIST_EVENTS_TOOL = "GOOGLECALENDAR_EVENTS_LIST";
const DAY_MS = 86_400_000;
const RECONNECT_MESSAGE = "Google access was revoked or expired. Reconnect Google Calendar.";

/** Composio tool responses vary by SDK version; find the first array that looks like events. */
function findEventArray(payload) {
  if (!payload || typeof payload !== "object") return [];
  const candidates = [
    payload?.data?.items,
    payload?.data?.data?.items,
    payload?.data?.events,
    payload?.data?.event_data?.event_data,
    payload?.items,
    payload?.events,
  ];
  for (const c of candidates) {
    if (Array.isArray(c) && c.length && (c[0].id || c[0].summary || c[0].start)) return c;
    if (Array.isArray(c)) return c;
  }
  return [];
}

function pickTime(node) {
  if (!node) return null;
  return node.dateTime || node.date_time || node.date || null;
}

/** Sync window as UTC instants (AmberOne hard-coded a Pacific -07:00 offset, which was an hour off all winter). */
function defaultWindow() {
  return {
    timeMin: new Date(Date.now() - 7 * 86_400_000).toISOString(),
    timeMax: new Date(Date.now() + 60 * 86_400_000).toISOString(),
  };
}

async function resolveActiveGoogleCalendarAccount(env, db, userId) {
  // Prefer ACTIVE remote Composio account, then fall back to newest local row
  let remoteActiveId = null;
  try {
    const remote = await listConnectedAccounts(env, composioUserId(userId), { toolkitSlugs: [GOOGLE_CALENDAR_TOOLKIT] });
    const items = remote?.items || remote?.data || [];
    const active = items.find((i) => String(i.status || "").toUpperCase() === "ACTIVE");
    if (active?.id) remoteActiveId = active.id;
  } catch {
    // ignore — fall back to local
  }

  let connection = await db
    .prepare(
      `SELECT id, composio_connected_account_id, status, metadata_json, created_at FROM connected_accounts
       WHERE user_id = ? AND toolkit = ?
       ORDER BY CASE WHEN lower(status) = 'active' THEN 0 ELSE 1 END, updated_at DESC
       LIMIT 1`,
    )
    .bind(userId, GOOGLE_CALENDAR_TOOLKIT)
    .first();

  if (remoteActiveId && connection) {
    if (connection.composio_connected_account_id !== remoteActiveId) {
      await db
        .prepare(
          "UPDATE connected_accounts SET composio_connected_account_id = ?, status = 'ACTIVE', updated_at = ? WHERE id = ?",
        )
        .bind(remoteActiveId, nowIso(), connection.id)
        .run();
      connection = { ...connection, composio_connected_account_id: remoteActiveId, status: "ACTIVE" };
    }
  }

  return connection;
}

export async function onRequestPost(context) {
  const db = context.env.DB;
  if (!db) return json({ error: "Database not configured" }, 503);
  await ensureSchema(db);
  const user = await getUserFromRequest(db, context.request);
  if (!user) return json({ error: "Unauthorized" }, 401);

  const body = await readJson(context.request);
  const defaults = defaultWindow();
  const timeMin = body.from || defaults.timeMin;
  const timeMax = body.to || defaults.timeMax;

  const connection = await resolveActiveGoogleCalendarAccount(context.env, db, user.id);
  if (!connection) {
    return json({ error: "Google Calendar is not connected yet. Connect it first." }, 400);
  }

  let events = [];
  let via = "composio";
  // True only when Google itself returned every page of the window: the one case where "not in the list" means "gone".
  let listingComplete = false;

  const nativeMeta = parseConnectionMeta(connection);
  if (isGoogleCalendarOAuthConfigured(context.env) && (nativeMeta.refresh_token || nativeMeta.access_token)) {
    try {
      let token = await getGoogleAccessToken(context.env, db, connection);
      if (token?.accessToken) {
        let listing;
        try {
          listing = await listGoogleCalendarEvents(token.accessToken, { timeMin, timeMax });
        } catch (err) {
          // Google can refuse a token that has not expired here (access withdrawn in the Google account). Try once with a
          // fresh token; if there is none to be had, the link needs the customer, and the UI says so.
          if (err?.status !== 401) throw err;
          token = nativeMeta.refresh_token ? await getGoogleAccessToken(context.env, db, connection, { forceRefresh: true }) : null;
          try {
            if (!token?.accessToken) throw err;
            listing = await listGoogleCalendarEvents(token.accessToken, { timeMin, timeMax });
          } catch (again) {
            if (again?.status !== 401) throw again;
            await db.prepare("UPDATE connected_accounts SET status = 'needs_reconnect', updated_at = ? WHERE id = ?").bind(nowIso(), connection.id).run();
            return json({ error: RECONNECT_MESSAGE }, 401);
          }
        }
        events = listing.items;
        listingComplete = listing.complete;
        via = "google";
      }
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : String(err) }, err?.status || 502);
    }
  }

  if (via !== "google") {
    if (!isComposioConfigured(context.env)) {
      return json(
        {
          error:
            "Google Calendar is not fully connected yet. Connect Google Calendar, then Sync.",
        },
        503,
      );
    }
    if (!connection.composio_connected_account_id) {
      return json({ error: "Google Calendar is not connected yet. Connect it first." }, 400);
    }
    let toolResult;
    try {
      toolResult = await executeTool(context.env, {
        slug: LIST_EVENTS_TOOL,
        userId: composioUserId(user.id),
        connectedAccountId: connection.composio_connected_account_id,
        arguments: {
          calendarId: "primary",
          timeMin,
          timeMax,
          singleEvents: true,
          showDeleted: true,
          orderBy: "startTime",
          maxResults: 250,
        },
      });
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : String(err) }, err?.status || 502);
    }
    events = findEventArray(toolResult);
  }

  const ts = nowIso();
  let synced = 0;
  let removed = 0;
  const listedIds = new Set();

  for (const evt of events) {
    const externalId = evt.id || evt.eventId || evt.event_id;
    if (!externalId) continue;
    listedIds.add(String(externalId));
    if (String(evt.status || "").toLowerCase() === "cancelled") {
      // Removed or declined-and-deleted in Google: remove the local copy (AmberOne left it behind forever).
      const gone = await db
        .prepare("DELETE FROM calendar_events WHERE user_id = ? AND external_source = ? AND external_id = ?")
        .bind(user.id, GOOGLE_CALENDAR_TOOLKIT, externalId)
        .run();
      removed += Number(gone?.meta?.changes || 0);
      continue;
    }
    const title = evt.summary || evt.title || "(untitled event)";
    // Stored as UTC ISO instants (the SQL compares text). An all-day event arrives as a bare date ("2027-02-02"), which
    // becomes that date's UTC midnight with all_day = 1; its end stays Google's exclusive end date, also UTC midnight.
    // Display and recurrence treat all_day events as floating dates, not as instants in a particular zone.
    let startsAt;
    let endsAt = null;
    try {
      const rawStart = pickTime(evt.start) || evt.starts_at;
      if (!rawStart) continue;
      startsAt = toIsoInstant(rawStart, "start");
      const rawEnd = pickTime(evt.end) || evt.ends_at;
      endsAt = rawEnd && Number.isFinite(Date.parse(rawEnd)) ? new Date(Date.parse(rawEnd)).toISOString() : null;
    } catch {
      continue; // a start that is not a date-time cannot be placed on the calendar; skip it rather than store text that sorts wrongly
    }
    const allDay = Boolean(evt.start?.date && !evt.start?.dateTime);

    const existing = await db
      .prepare("SELECT id FROM calendar_events WHERE user_id = ? AND external_source = ? AND external_id = ?")
      .bind(user.id, GOOGLE_CALENDAR_TOOLKIT, externalId)
      .first();

    if (existing) {
      await db
        .prepare(
          "UPDATE calendar_events SET title = ?, description = ?, location = ?, starts_at = ?, ends_at = ?, all_day = ?, updated_at = ? WHERE id = ?",
        )
        .bind(title, evt.description || null, evt.location || null, startsAt, endsAt, allDay ? 1 : 0, ts, existing.id)
        .run();
    } else {
      await db
        .prepare(
          `INSERT INTO calendar_events (id, user_id, title, description, location, starts_at, ends_at, all_day, recurrence, external_id, external_source, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          uid("evt"),
          user.id,
          title,
          evt.description || null,
          evt.location || null,
          startsAt,
          endsAt,
          allDay ? 1 : 0,
          null,
          externalId,
          GOOGLE_CALENDAR_TOOLKIT,
          ts,
          ts,
        )
        .run();
    }
    synced += 1;
  }

  // Copies Google no longer lists: deleted there long enough ago to have left its bin, moved outside the window, or an
  // occurrence of a repeating event that was rescheduled (its id changes). Left alone they stay on the calendar at a time
  // that is no longer true. Removed only when Google returned the whole window, only one day inside each end of it (an
  // all-day event is stored at UTC midnight, up to a day from where Google places it), and only copies this link has
  // itself seen: an event imported before the current consent may belong to another Google account and is kept.
  if (via === "google" && listingComplete) {
    const fromMs = Date.parse(timeMin);
    const toMs = Date.parse(timeMax);
    const linkedMs = Date.parse(nativeMeta.linked_at || connection.created_at);
    if (Number.isFinite(fromMs) && Number.isFinite(toMs) && toMs - fromMs > 2 * DAY_MS && Number.isFinite(linkedMs)) {
      const local = await db
        .prepare(
          "SELECT id, external_id FROM calendar_events WHERE user_id = ? AND starts_at >= ? AND starts_at <= ? AND external_source = ? AND external_id IS NOT NULL AND updated_at >= ?",
        )
        .bind(user.id, new Date(fromMs + DAY_MS).toISOString(), new Date(toMs - DAY_MS).toISOString(), GOOGLE_CALENDAR_TOOLKIT, new Date(linkedMs).toISOString())
        .all();
      for (const row of local.results || []) {
        if (listedIds.has(String(row.external_id))) continue;
        const gone = await db.prepare("DELETE FROM calendar_events WHERE id = ? AND user_id = ? AND external_source = ?").bind(row.id, user.id, GOOGLE_CALENDAR_TOOLKIT).run();
        removed += Number(gone?.meta?.changes || 0);
      }
    }
  }

  await db
    .prepare("UPDATE connected_accounts SET status = 'ACTIVE', updated_at = ? WHERE id = ?")
    .bind(ts, connection.id)
    .run();

  await writeAudit(db, {
    userId: user.id,
    action: "calendar.sync",
    resourceType: "connected_account",
    resourceId: connection.id,
    meta: { synced, removed, foundEvents: events.length, via },
  });

  return json({
    ok: true,
    synced,
    removed,
    foundEvents: events.length,
    via,
    window: { from: timeMin, to: timeMax },
  });
}

export async function onRequestGet() {
  return json({ error: "POST { from?, to? } to sync Google Calendar" }, 405);
}
