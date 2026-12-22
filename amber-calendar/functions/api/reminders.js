import { ensureSchema, getUserFromRequest, json, nowIso, readJson, uid, writeAudit } from "../_lib/core.js";
import { HttpError, eventVisibleToUser, loadEvent, syncEventReminder, toIsoInstant } from "../_lib/events.js";

/** A reminder whose delivery keeps failing is tried this many times in total, then stops. */
export const MAX_DELIVERY_ATTEMPTS = 3;

/**
 * Reminder emails per customer per UTC day. Reminder email is addressed to the customer's own account address only (never
 * to an address the request names), and this cap bounds what one account can send from the sender domain. The in-app
 * notice is not capped. Per customer, so one account cannot use up another's allowance.
 */
export const EMAIL_DAILY_LIMIT = 20;

/** Counts one email against the customer's daily cap; false when the cap is already used up. */
async function takeEmailAllowance(db, userId, day) {
  const res = await db
    .prepare("INSERT INTO email_usage (user_id, day, sent) VALUES (?, ?, 1) ON CONFLICT(user_id, day) DO UPDATE SET sent = sent + 1 WHERE sent < ?")
    .bind(userId, day, EMAIL_DAILY_LIMIT)
    .run();
  return res?.meta?.changes === 1;
}

async function sendResend({ apiKey, from, to, subject, html }) {
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ from, to: [to], subject, html }),
    });
    return { ok: res.ok, status: res.status };
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
  }
}

const escapeHtml = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/**
 * Delivers one due reminder exactly once, even when several dispatch runs overlap (cron plus a request handler, or two
 * cron ticks). It CLAIMS the reminder first (`pending` -> `sent`, only if still pending, one changed row) and sends only
 * when it won the claim. If delivery then fails it is put back to `pending` for another try, at most
 * MAX_DELIVERY_ATTEMPTS in total; the in-app notice is created once and never repeated by a retry.
 * For a reminder tied to a repeating event it then schedules the next occurrence's reminder (AmberOne reminded once,
 * for the first occurrence only), but only from an event the reminder's own customer owns.
 * Returns null when another run had already claimed the reminder.
 *
 * DELIVERY GUARANTEE: at-most-once for a crash. The claim is committed BEFORE the notice and email go out, so a worker
 * that dies between the claim and the delivery leaves the reminder 'sent' and it is never re-delivered. This is a
 * deliberate choice: the alternative (claim after delivery, or a lease that expires) would duplicate customer-facing
 * notices and emails whenever two runs overlap, which is the failure the claim exists to prevent, and the Cron Trigger
 * runs every minute. Failures that are REPORTED (a provider error, a thrown exception) are retried, up to
 * MAX_DELIVERY_ATTEMPTS; only a hard crash in that few-millisecond window loses one reminder. Behaviour documented, not changed.
 */
async function dispatchOne(db, env, reminder, now) {
  const claim = await db
    .prepare("UPDATE reminders SET status = 'sent', sent_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'")
    .bind(now, now, reminder.id)
    .run();
  if (claim?.meta?.changes !== 1) return null;

  const attemptRow = await db.prepare("SELECT attempts, notification_id FROM reminder_attempts WHERE reminder_id = ?").bind(reminder.id).first();
  const priorAttempts = Number(attemptRow?.attempts || 0);
  let notificationId = attemptRow?.notification_id || null;
  let emailed = false;
  let failure = null;
  try {
    if (!notificationId) {
      const newId = uid("notif");
      await db
        .prepare("INSERT INTO notifications (id, user_id, kind, title, body, href, read_at, created_at) VALUES (?, ?, 'reminder', ?, ?, ?, NULL, ?)")
        .bind(newId, reminder.user_id, reminder.title, reminder.body || null, "/app?view=reminders", now)
        .run();
      notificationId = newId;
      await db
        .prepare(
          "INSERT INTO reminder_attempts (reminder_id, attempts, notification_id, updated_at) VALUES (?, 0, ?, ?) ON CONFLICT(reminder_id) DO UPDATE SET notification_id = excluded.notification_id, updated_at = excluded.updated_at",
        )
        .bind(reminder.id, notificationId, now)
        .run();
    }
    if (env.RESEND_API_KEY && env.EMAIL_FROM && reminder.notify_email) {
      // The recipient is ALWAYS the reminder owner's own account address, whatever notify_email says (an older row or a
      // direct write may name someone else): a reminder must never be a way to mail a third party from our sender domain.
      const owner = await db.prepare("SELECT email FROM users WHERE id = ?").bind(reminder.user_id).first();
      if (owner?.email) {
        if (await takeEmailAllowance(db, reminder.user_id, now.slice(0, 10))) {
          const result = await sendResend({
            apiKey: env.RESEND_API_KEY,
            from: env.EMAIL_FROM,
            to: owner.email,
            subject: `Reminder: ${reminder.title}`,
            html: `<p>${escapeHtml(reminder.title)}</p>${reminder.body ? `<p>${escapeHtml(reminder.body)}</p>` : ""}<p>Due: ${escapeHtml(reminder.due_at)}</p>`,
          });
          emailed = result.ok;
          if (!result.ok) failure = `email failed (${result.status || result.error || "no response"})`;
        } else {
          // Over the daily cap: the in-app notice already went out; the email is skipped, not retried.
          await writeAudit(db, { userId: reminder.user_id, action: "reminder.email_capped", resourceType: "reminder", resourceId: reminder.id, meta: { limit: EMAIL_DAILY_LIMIT } });
        }
      }
    }
  } catch (err) {
    failure = err instanceof Error ? err.message : String(err);
  }

  if (failure) {
    const attempts = priorAttempts + 1;
    await db
      .prepare(
        "INSERT INTO reminder_attempts (reminder_id, attempts, notification_id, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(reminder_id) DO UPDATE SET attempts = excluded.attempts, notification_id = COALESCE(excluded.notification_id, reminder_attempts.notification_id), updated_at = excluded.updated_at",
      )
      .bind(reminder.id, attempts, notificationId, now)
      .run();
    if (attempts < MAX_DELIVERY_ATTEMPTS) {
      await db.prepare("UPDATE reminders SET status = 'pending', sent_at = NULL, updated_at = ? WHERE id = ? AND status = 'sent'").bind(now, reminder.id).run();
      await writeAudit(db, { userId: reminder.user_id, action: "reminder.dispatch_retry", resourceType: "reminder", resourceId: reminder.id, meta: { attempts, failure } });
      return null;
    }
    // Out of attempts. If the in-app notice went out the reminder stays "sent" (only the email failed); if nothing was
    // delivered at all it is cancelled so it is not shown as delivered.
    if (!notificationId) await db.prepare("UPDATE reminders SET status = 'cancelled', updated_at = ? WHERE id = ?").bind(now, reminder.id).run();
    await writeAudit(db, { userId: reminder.user_id, action: "reminder.dispatch_failed", resourceType: "reminder", resourceId: reminder.id, meta: { attempts, failure, notificationId } });
    return notificationId ? { id: reminder.id, title: reminder.title, emailed: false } : null;
  }

  await writeAudit(db, { userId: reminder.user_id, action: "reminder.dispatch", resourceType: "reminder", resourceId: reminder.id, meta: { emailed, notificationId } });

  if (reminder.calendar_event_id) {
    const event = await loadEvent(db, reminder.calendar_event_id);
    // Only the customer's own event feeds the repeat path: a reminder row that points at someone else's event must never
    // copy that event's title, notes or location into this customer's reminders.
    if (event && event.user_id === reminder.user_id && event.recurrence && event.remind_minutes !== null && event.remind_minutes !== undefined) {
      // Next occurrence strictly after the one just reminded, and after "now + lead time" so occurrences missed during
      // an outage are skipped instead of firing one catch-up reminder each.
      const leadMs = event.remind_minutes * 60_000;
      const afterOccurrenceMs = Math.max(Date.parse(reminder.due_at) + leadMs, Date.now() + leadMs);
      await syncEventReminder(db, { id: reminder.user_id }, event, event.remind_minutes, { afterOccurrenceMs });
    }
  }
  return { id: reminder.id, title: reminder.title, emailed };
}

/**
 * Dispatches reminders due now-or-earlier. With `user` it covers that user only (called opportunistically from
 * request handlers, as in AmberOne). Without it, it covers every customer (the cron path). Best-effort: never throws.
 */
export async function dispatchDueReminders(db, env, user = null, { limit = 25 } = {}) {
  const dispatched = [];
  try {
    const now = nowIso();
    const sql = user
      ? "SELECT id, user_id, title, body, due_at, channel, notify_email, calendar_event_id FROM reminders WHERE user_id = ? AND status = 'pending' AND due_at <= ? ORDER BY due_at ASC LIMIT ?"
      : "SELECT id, user_id, title, body, due_at, channel, notify_email, calendar_event_id FROM reminders WHERE status = 'pending' AND due_at <= ? ORDER BY due_at ASC LIMIT ?";
    const due = await (user ? db.prepare(sql).bind(user.id, now, limit) : db.prepare(sql).bind(now, limit)).all();
    for (const reminder of due.results || []) {
      try {
        const result = await dispatchOne(db, env, reminder, now);
        if (result) dispatched.push(result);
      } catch (err) {
        console.error("reminder dispatch failed", reminder.id, err);
      }
    }
  } catch (err) {
    console.error("reminder dispatch query failed", err);
  }
  return dispatched;
}

/** True for an absent value or a string; reminders only take text for title and body. */
const optionalText = (v) => v === undefined || v === null || typeof v === "string";

export async function onRequestGet(context) {
  const db = context.env.DB;
  if (!db) return json({ error: "Database not configured" }, 503);
  await ensureSchema(db);
  const user = await getUserFromRequest(db, context.request);
  if (!user) return json({ error: "Unauthorized" }, 401);

  const dispatched = await dispatchDueReminders(db, context.env, user);

  const url = new URL(context.request.url);
  const status = url.searchParams.get("status");
  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 100));

  let query = "SELECT id, title, body, due_at, status, channel, notify_email, calendar_event_id, sent_at, created_at, updated_at FROM reminders WHERE user_id = ?";
  const binds = [user.id];
  if (status) {
    query += " AND status = ?";
    binds.push(status);
  }
  query += " ORDER BY due_at ASC LIMIT ?";
  binds.push(limit);

  const rows = await db.prepare(query).bind(...binds).all();
  return json({ reminders: rows.results || [], dispatched });
}

export async function onRequestPost(context) {
  const db = context.env.DB;
  if (!db) return json({ error: "Database not configured" }, 503);
  await ensureSchema(db);
  const user = await getUserFromRequest(db, context.request);
  if (!user) return json({ error: "Unauthorized" }, 401);

  const body = await readJson(context.request);
  if (!optionalText(body.title) || !optionalText(body.body)) return json({ error: "title and body must be text" }, 400);
  const title = String(body.title || "").trim();
  const dueAt = body.due_at || body.dueAt;
  if (!title || !dueAt) return json({ error: "title and due_at are required" }, 400);
  const channel = body.channel === "email" ? "email" : "app";
  // Email goes to the signed-in customer's own address only. A different address is refused outright rather than
  // silently replaced, so a client that thinks it is mailing someone else finds out.
  const requestedEmail = body.notify_email === undefined || body.notify_email === null || body.notify_email === "" ? null : String(body.notify_email).trim().toLowerCase();
  if (requestedEmail !== null && requestedEmail !== String(user.email || "").trim().toLowerCase()) {
    return json({ error: "Reminder emails can only be sent to your own account address" }, 400);
  }
  let dueIso;
  try {
    dueIso = toIsoInstant(dueAt, "due_at");
  } catch (err) {
    if (err instanceof HttpError) return json({ error: err.message }, err.status);
    throw err;
  }
  // A reminder may only point at an event this customer can see (their own, or a family event shared with them).
  const calendarEventId = body.calendar_event_id || body.calendarEventId || null;
  if (calendarEventId) {
    const linked = await loadEvent(db, String(calendarEventId));
    if (!(await eventVisibleToUser(db, user, linked))) return json({ error: "Event not found" }, 404);
  }

  const id = uid("rem");
  const ts = nowIso();
  await db
    .prepare(
      `INSERT INTO reminders (id, user_id, title, body, due_at, status, channel, notify_email, calendar_event_id, sent_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, NULL, ?, ?)`,
    )
    .bind(
      id,
      user.id,
      title.slice(0, 200),
      String(body.body || "").slice(0, 10_000) || null,
      dueIso,
      channel,
      channel === "email" ? user.email : null,
      calendarEventId ? String(calendarEventId) : null,
      ts,
      ts,
    )
    .run();

  await writeAudit(db, { userId: user.id, action: "reminder.create", resourceType: "reminder", resourceId: id });

  const dispatched = await dispatchDueReminders(db, context.env, user);

  const reminder = await db.prepare("SELECT * FROM reminders WHERE id = ?").bind(id).first();
  return json({ ok: true, reminder, dispatched }, 201);
}

export async function onRequestPatch(context) {
  const db = context.env.DB;
  if (!db) return json({ error: "Database not configured" }, 503);
  await ensureSchema(db);
  const user = await getUserFromRequest(db, context.request);
  if (!user) return json({ error: "Unauthorized" }, 401);

  const body = await readJson(context.request);
  const id = String(body.id || "");
  if (!id) return json({ error: "id is required" }, 400);

  const existing = await db.prepare("SELECT * FROM reminders WHERE id = ? AND user_id = ?").bind(id, user.id).first();
  if (!existing) return json({ error: "Reminder not found" }, 404);

  if (!optionalText(body.title) || !optionalText(body.body)) return json({ error: "title and body must be text" }, 400);
  let status = existing.status;
  if (body.complete) status = "completed";
  else if (body.reopen) status = "pending";
  else if (body.status) status = String(body.status);
  if (!["pending", "sent", "completed", "cancelled"].includes(status)) {
    return json({ error: "Invalid reminder status" }, 400);
  }

  const ts = nowIso();
  const title = body.title !== undefined ? String(body.title).slice(0, 200) : existing.title;
  const reminderBody = body.body !== undefined ? String(body.body ?? "").slice(0, 10_000) || null : existing.body;
  // A migrated reminder whose time could not be read has a NULL due_at. It can still be completed, renamed or deleted
  // without inventing a time; it only needs a real one to be put back to pending.
  let dueAt;
  try {
    const dueRaw = body.due_at || body.dueAt;
    dueAt = dueRaw ? toIsoInstant(dueRaw, "due_at") : existing.due_at || null;
  } catch (err) {
    if (err instanceof HttpError) return json({ error: err.message }, err.status);
    throw err;
  }
  if (status === "pending" && existing.status !== "pending" && !dueAt) return json({ error: "due_at is required to reopen a reminder that has no date" }, 400);
  const sentAt = status === "pending" ? null : existing.sent_at;

  await db
    .prepare("UPDATE reminders SET title = ?, body = ?, due_at = ?, status = ?, sent_at = ?, updated_at = ? WHERE id = ? AND user_id = ?")
    .bind(title, reminderBody, dueAt, status, sentAt, ts, id, user.id)
    .run();

  await writeAudit(db, { userId: user.id, action: "reminder.update", resourceType: "reminder", resourceId: id, meta: { status } });

  const reminder = await db.prepare("SELECT * FROM reminders WHERE id = ?").bind(id).first();
  return json({ ok: true, reminder });
}

export async function onRequestDelete(context) {
  const db = context.env.DB;
  if (!db) return json({ error: "Database not configured" }, 503);
  await ensureSchema(db);
  const user = await getUserFromRequest(db, context.request);
  if (!user) return json({ error: "Unauthorized" }, 401);

  const url = new URL(context.request.url);
  const id = url.searchParams.get("id");
  if (!id) return json({ error: "id query parameter required" }, 400);

  const existing = await db.prepare("SELECT id FROM reminders WHERE id = ? AND user_id = ?").bind(id, user.id).first();
  if (!existing) return json({ error: "Reminder not found" }, 404);

  await db.prepare("DELETE FROM reminders WHERE id = ? AND user_id = ?").bind(id, user.id).run();
  await writeAudit(db, { userId: user.id, action: "reminder.delete", resourceType: "reminder", resourceId: id });

  return json({ ok: true });
}
