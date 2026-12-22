/**
 * /api/calendar. EXTRACTED from amberone-site functions/api/calendar.js @ c222800; the business rules now
 * live in _lib/events.js so conversational scheduling (api/talk.js) enforces the same ones.
 */
import { ensureSchema, getUserFromRequest, json, readJson } from "../_lib/core.js";
import { HttpError, createEvent, deleteEvent, listEvents, updateEvent } from "../_lib/events.js";

async function handle(context, fn) {
  const db = context.env.DB;
  if (!db) return json({ error: "Database not configured" }, 503);
  await ensureSchema(db);
  const user = await getUserFromRequest(db, context.request);
  if (!user) return json({ error: "Unauthorized" }, 401);
  try {
    return await fn(db, user);
  } catch (err) {
    if (err instanceof HttpError) return json({ error: err.message }, err.status);
    console.error("calendar failed", err);
    return json({ error: "Calendar request failed" }, 500);
  }
}

export const onRequestGet = (context) =>
  handle(context, async (db, user) => {
    const q = new URL(context.request.url).searchParams;
    return json(await listEvents(db, user, { from: q.get("from"), to: q.get("to"), limit: q.get("limit"), scope: q.get("scope") }));
  });

export const onRequestPost = (context) =>
  handle(context, async (db, user) => json({ ok: true, ...(await createEvent(db, user, await readJson(context.request))) }, 201));

export const onRequestPatch = (context) =>
  handle(context, async (db, user) => json({ ok: true, ...(await updateEvent(db, user, await readJson(context.request))) }));

export const onRequestDelete = (context) =>
  handle(context, async (db, user) => json(await deleteEvent(db, user, new URL(context.request.url).searchParams.get("id"))));
