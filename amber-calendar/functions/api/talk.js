/**
 * POST /api/talk: conversational scheduling ("put dentist on Tuesday at 3, remind me an hour before").
 *
 * EXTRACTED from amberone-site functions/api/talk.js @ c222800: the OpenAI tool-calling loop, the
 * create_calendar_event / list_calendar_events / create_reminder / list_reminders tool definitions and the
 * 4-round limit are kept. Dropped: memories, notes, lists, Gmail, briefings, social campaigns, plan FAQ and
 * conversation storage (this endpoint is stateless: the client sends recent turns). AmberOne's event tool
 * ignored recurrence, attendees, sharing and reminders and could not edit or delete; the tools here call the
 * same _lib/events.js rules as the REST API so a spoken event behaves exactly like a form-created one.
 * Uses the existing OPENAI_API_KEY configuration; no key means a clear "not configured" reply, never a fake one.
 */
import { ensureSchema, getUserFromRequest, json, nowIso, readJson, uid, writeAudit } from "../_lib/core.js";
import { HttpError, createEvent, deleteEvent, listEvents, loadEvent, toIsoInstant, updateEvent } from "../_lib/events.js";

const MAX_ROUNDS = 4;
/** Requests per customer per UTC day (each can call the model up to MAX_ROUNDS times). Per customer, so one cannot starve another. */
export const TALK_DAILY_LIMIT = 50;

/** Counts one request against the customer's daily cap; false when the cap is already used up. */
async function takeDailyAllowance(db, userId) {
  const day = nowIso().slice(0, 10);
  const res = await db
    .prepare("INSERT INTO talk_usage (user_id, day, requests) VALUES (?, ?, 1) ON CONFLICT(user_id, day) DO UPDATE SET requests = requests + 1 WHERE requests < ?")
    .bind(userId, day, TALK_DAILY_LIMIT)
    .run();
  return res?.meta?.changes === 1;
}

export const TOOLS = [
  {
    type: "function",
    function: {
      name: "create_calendar_event",
      description: "Create a calendar event. Resolve relative dates ('next Tuesday') against the current date and the user's timezone before calling.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string" },
          starts_at: { type: "string", description: "ISO 8601 start, e.g. 2026-12-24T15:00:00-08:00." },
          ends_at: { type: "string", description: "ISO 8601 end (optional)." },
          location: { type: "string" },
          description: { type: "string" },
          all_day: { type: "boolean" },
          recurrence: { type: "string", enum: ["none", "daily", "weekly", "monthly", "yearly"] },
          recurrence_until: { type: "string", description: "ISO date the repeat stops (optional)." },
          attendees: { type: "array", items: { type: "string" }, description: "Names of people involved." },
          shared_with_family: { type: "boolean", description: "True to share with the user's family." },
          remind_minutes: { type: "integer", description: "Minutes before the start to remind (optional)." },
          timezone: { type: "string", description: "IANA timezone, e.g. America/Los_Angeles." },
        },
        required: ["title", "starts_at"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_calendar_events",
      description: "List the user's events (including family-shared events and each occurrence of repeating events) in a range.",
      parameters: {
        type: "object",
        properties: {
          from: { type: "string", description: "ISO 8601 range start (default now)." },
          to: { type: "string", description: "ISO 8601 range end (default 14 days out)." },
          limit: { type: "integer", minimum: 1, maximum: 50 },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "update_calendar_event",
      description: "Reschedule or edit one of the user's own events. Call list_calendar_events first to get its id.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string" },
          title: { type: "string" },
          starts_at: { type: "string" },
          ends_at: { type: "string" },
          location: { type: "string" },
          description: { type: "string" },
          recurrence: { type: "string", enum: ["none", "daily", "weekly", "monthly", "yearly"] },
          remind_minutes: { type: "integer" },
        },
        required: ["id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_calendar_event",
      description: "Delete one of the user's own events (and every future occurrence if it repeats). Only after the user clearly asked, and pass confirm: true only once the user has explicitly confirmed this exact deletion; without it nothing is deleted.",
      parameters: {
        type: "object",
        properties: { id: { type: "string" }, confirm: { type: "boolean", description: "Must be true, and only after the user explicitly confirmed deleting this event." } },
        required: ["id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_reminder",
      description: "Create a standalone reminder that notifies the user when due.",
      parameters: {
        type: "object",
        properties: { title: { type: "string" }, due_at: { type: "string", description: "ISO 8601." }, body: { type: "string" } },
        required: ["title", "due_at"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_reminders",
      description: "List the user's reminders.",
      parameters: { type: "object", properties: { status: { type: "string", enum: ["pending", "sent", "completed", "cancelled"] } } },
    },
  },
];

function compactEvent(e) {
  return { id: e.series_id || e.id, title: e.title, starts_at: e.starts_at, ends_at: e.ends_at, all_day: Boolean(e.all_day), location: e.location, recurrence: e.recurrence, shared: e.visibility === "shared" };
}

export async function runTool(name, args, { db, user }) {
  switch (name) {
    case "create_calendar_event": {
      const { event, reminderId } = await createEvent(db, user, {
        ...args,
        recurrence: args.recurrence === "none" ? null : args.recurrence,
        visibility: args.shared_with_family ? "shared" : "private",
        _via: "talk",
      });
      return { data: { ...compactEvent(event), reminder_set: Boolean(reminderId) }, summary: `Created "${event.title}" on ${event.starts_at}.` };
    }
    case "list_calendar_events": {
      const from = args.from || nowIso();
      const to = args.to || new Date(Date.now() + 14 * 86_400_000).toISOString();
      const { events } = await listEvents(db, user, { from, to, limit: Math.min(50, Math.max(1, Number(args.limit) || 20)) });
      return { data: events.map(compactEvent), summary: `Found ${events.length} events.` };
    }
    case "update_calendar_event": {
      const { event } = await updateEvent(db, user, { ...args, recurrence: args.recurrence === "none" ? null : args.recurrence, _via: "talk" });
      return { data: compactEvent(event), summary: `Updated "${event.title}".` };
    }
    case "delete_calendar_event": {
      if (args.confirm !== true) {
        const target = await loadEvent(db, String(args.id || ""));
        return {
          data: { confirmation_needed: true, id: String(args.id || ""), title: target && target.user_id === user.id ? target.title : null },
          summary: "Confirmation needed before deleting. Ask the user to confirm, then call again with confirm: true.",
        };
      }
      await deleteEvent(db, user, String(args.id || ""), { via: "talk" });
      return { data: { deleted: true }, summary: "Deleted the event." };
    }
    case "create_reminder": {
      if (!args.title || !args.due_at || !Number.isFinite(Date.parse(args.due_at))) {
        return { data: { error: "title and a valid due_at are required" }, summary: "Missing required fields for the reminder." };
      }
      const id = uid("rem");
      const ts = nowIso();
      await db
        .prepare(
          `INSERT INTO reminders (id, user_id, title, body, due_at, status, channel, notify_email, calendar_event_id, sent_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'pending', 'app', NULL, NULL, NULL, ?, ?)`,
        )
        .bind(id, user.id, String(args.title).slice(0, 200), args.body || null, toIsoInstant(args.due_at, "due_at"), ts, ts)
        .run();
      await writeAudit(db, { userId: user.id, action: "reminder.create", resourceType: "reminder", resourceId: id, meta: { via: "talk" } });
      return { data: { id, title: args.title, due_at: toIsoInstant(args.due_at, "due_at") }, summary: `Set a reminder for "${args.title}".` };
    }
    case "list_reminders": {
      let query = "SELECT id, title, due_at, status FROM reminders WHERE user_id = ?";
      const binds = [user.id];
      if (args.status) {
        query += " AND status = ?";
        binds.push(String(args.status));
      }
      query += " ORDER BY due_at ASC LIMIT 50";
      const rows = await db.prepare(query).bind(...binds).all();
      return { data: rows.results || [], summary: `Found ${(rows.results || []).length} reminders.` };
    }
    default:
      return { data: { error: `Unknown tool ${name}` }, summary: "Unknown tool." };
  }
}

async function callOpenAI(key, messages, tools) {
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gpt-4o-mini", temperature: 0.2, messages, tools, tool_choice: "auto" }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || `OpenAI request failed (${res.status})`);
  return data;
}

export async function onRequestPost(context) {
  const db = context.env.DB;
  if (!db) return json({ error: "Database not configured" }, 503);
  await ensureSchema(db);
  const user = await getUserFromRequest(db, context.request);
  if (!user) return json({ error: "Unauthorized" }, 401);

  const body = await readJson(context.request);
  const message = String(body.message || "").trim();
  if (!message) return json({ error: "Message required" }, 400);
  const key = context.env.OPENAI_API_KEY;
  if (!key) {
    return json({ reply: "Conversational scheduling is not switched on for this site yet. You can still add events with the form.", source: "not_configured", toolsUsed: [] });
  }

  if (!(await takeDailyAllowance(db, user.id))) {
    return json({ error: `Daily limit of ${TALK_DAILY_LIMIT} assistant requests reached. It resets at midnight UTC; the calendar form still works.`, source: "rate_limited", toolsUsed: [] }, 429);
  }

  const tz = typeof body.timezone === "string" ? body.timezone.slice(0, 64) : "UTC";
  const history = (Array.isArray(body.history) ? body.history : [])
    .slice(-10)
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
    .map((m) => ({ role: m.role, content: m.content.slice(0, 2000) }));
  const system =
    `You are Amber, the scheduling assistant inside Amber Calendar, a personal and family calendar. Right now it is ${nowIso()} and the user's timezone is ${tz}. ` +
    "Use the tools to create, list, move and delete events and to set reminders; never claim something was scheduled unless a tool succeeded. " +
    "Ask one short question when the date, time or which event is ambiguous. Deleting is destructive: name the event and ask the user to confirm in words, and call delete_calendar_event with confirm: true only after they explicitly say yes.";
  const messages = [{ role: "system", content: system }, ...history, { role: "user", content: message }];
  const toolsUsed = [];
  let reply = null;
  try {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const data = await callOpenAI(key, messages, TOOLS);
      const choice = data?.choices?.[0]?.message;
      if (!choice) break;
      if (choice.tool_calls?.length) {
        messages.push(choice);
        for (const call of choice.tool_calls) {
          let args = {};
          try {
            args = JSON.parse(call.function?.arguments || "{}");
          } catch {
            args = {};
          }
          let result;
          try {
            result = await runTool(call.function?.name, args, { db, user });
          } catch (err) {
            result = { data: { error: err instanceof HttpError ? err.message : "Tool failed" }, summary: "Tool failed." };
          }
          toolsUsed.push({ name: call.function?.name, summary: result.summary });
          messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result.data ?? {}) });
        }
        continue;
      }
      reply = choice.content || null;
      break;
    }
  } catch (err) {
    console.error("talk failed", err);
  }
  if (!reply) reply = toolsUsed.length ? toolsUsed.map((t) => t.summary).join(" ") : "Sorry, I couldn't reach the assistant just now. Please try again, or use the form.";
  return json({ reply, source: "openai", toolsUsed });
}

export async function onRequestGet() {
  return json({ error: "POST { message, history?, timezone? }" }, 405);
}
