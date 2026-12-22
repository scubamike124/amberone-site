import {
  createNotification,
  ensureSchema,
  getUserFromRequest,
  isValidEmail,
  json,
  normalizeEmail,
  nowIso,
  readJson,
  uid,
  writeAudit,
} from "../_lib/core.js";
import { userIsTeamMember } from "../_lib/team-gate.js";

const ASSIGNABLE_ROLES = new Set(["admin", "member", "viewer"]);
const TASK_STATUS = new Set(["open", "done", "reopened"]);
const PROJECT_STATUS = new Set(["active", "on_hold", "completed", "archived"]);
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

const has = (body, key) => Object.prototype.hasOwnProperty.call(body, key);

/**
 * A date/time the API accepts. Empty/null clears. Stored in exactly two canonical forms so SQL and JS
 * comparisons agree: date-only "YYYY-MM-DD" (kept as is) or a full UTC ISO string (toISOString()).
 */
function parseWhen(value) {
  if (value === null || value === undefined || value === "") return { ok: true, value: null };
  const text = String(value).trim().slice(0, 100);
  if (DATE_ONLY.test(text)) {
    const d = new Date(`${text}T00:00:00.000Z`);
    if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== text) return { ok: false };
    return { ok: true, value: text };
  }
  const t = Date.parse(text);
  if (Number.isNaN(t)) return { ok: false };
  return { ok: true, value: new Date(t).toISOString() };
}

/** SQL for a due value: date-only values are due through the end of that (UTC) day, matching isPastDue. */
export const DUE_END_SQL = "(CASE WHEN length(t.due_at) = 10 THEN t.due_at || 'T23:59:59.999Z' ELSE t.due_at END)";

/** Date-only values are due through the end of that (UTC) day. */
export function isPastDue(due, now = Date.now()) {
  if (!due) return false;
  if (DATE_ONLY.test(due)) return due < new Date(now).toISOString().slice(0, 10);
  const t = Date.parse(due);
  return !Number.isNaN(t) && t < now;
}

const taskOverdue = (t) => t.status !== "done" && isPastDue(t.due_at);
const projectOverdue = (p) => (p.status === "active" || p.status === "on_hold") && isPastDue(p.deadline);

async function isActiveMember(db, projectId, userId) {
  if (!projectId || !userId) return false;
  const row = await db
    .prepare("SELECT 1 AS ok FROM project_members WHERE project_id = ? AND user_id = ? AND status = 'active' LIMIT 1")
    .bind(projectId, userId)
    .first();
  return Boolean(row);
}

async function membership(db, projectId, user) {
  return db
    .prepare(
      `SELECT * FROM project_members
       WHERE project_id = ? AND status = 'active'
         AND (user_id = ? OR lower(invited_email) = lower(?))
       LIMIT 1`,
    )
    .bind(projectId, user.id, user.email)
    .first();
}

async function requireMember(db, projectId, user) {
  const row = await membership(db, projectId, user);
  if (!row) return null;
  return row;
}

function canManage(member) {
  return member && (member.role === "owner" || member.role === "admin");
}

async function loadProject(db, projectId, user) {
  const project = await db.prepare("SELECT * FROM projects WHERE id = ?").bind(projectId).first();
  if (!project) return null;
  const member = await requireMember(db, projectId, user);
  if (!member) return null;
  const members = await db
    .prepare(
      "SELECT id, project_id, user_id, role, invited_email, status, created_at FROM project_members WHERE project_id = ? ORDER BY created_at",
    )
    .bind(projectId)
    .all();
  const tasks = await db
    .prepare("SELECT * FROM project_tasks WHERE project_id = ? ORDER BY position ASC, created_at ASC")
    .bind(projectId)
    .all();
  const comments = await db
    .prepare("SELECT * FROM project_comments WHERE project_id = ? ORDER BY created_at ASC LIMIT 200")
    .bind(projectId)
    .all();
  const messages = await db
    .prepare("SELECT * FROM project_messages WHERE project_id = ? ORDER BY created_at ASC LIMIT 200")
    .bind(projectId)
    .all();
  const files = await db
    .prepare("SELECT id, user_id, project_id, name, content_type, size, created_at, updated_at FROM files WHERE project_id = ? ORDER BY created_at DESC")
    .bind(projectId)
    .all()
    .catch(() => ({ results: [] }));
  return {
    project: { ...project, overdue: projectOverdue(project) },
    member,
    members: members.results || [],
    tasks: (tasks.results || []).map((t) => ({ ...t, overdue: taskOverdue(t) })),
    comments: comments.results || [],
    messages: messages.results || [],
    files: files.results || [],
  };
}

async function notifyProjectMembers(db, projectId, exceptUserId, payload) {
  const rows = await db
    .prepare("SELECT user_id FROM project_members WHERE project_id = ? AND status = 'active' AND user_id IS NOT NULL")
    .bind(projectId)
    .all();
  for (const row of rows.results || []) {
    if (row.user_id === exceptUserId) continue;
    await createNotification(db, { ...payload, userId: row.user_id });
  }
}

/** Create or re-open a pending invite (shared by single and team invites). */
async function inviteEmail(db, { projectId, email, role, inviter }) {
  const existing = await db
    .prepare("SELECT id, status FROM project_members WHERE project_id = ? AND lower(invited_email) = lower(?) LIMIT 1")
    .bind(projectId, email)
    .first();
  if (existing && existing.status !== "rejected" && existing.status !== "removed") return { conflict: true };
  const id = existing?.id || uid("pm");
  if (existing) {
    await db
      .prepare("UPDATE project_members SET role = ?, status = 'pending', user_id = NULL, created_at = ? WHERE id = ?")
      .bind(role, nowIso(), id)
      .run();
  } else {
    await db
      .prepare("INSERT INTO project_members (id, project_id, user_id, role, invited_email, status, created_at) VALUES (?,?,?,?,?,?,?)")
      .bind(id, projectId, null, role, email, "pending", nowIso())
      .run();
  }
  const project = await db.prepare("SELECT name FROM projects WHERE id = ?").bind(projectId).first();
  const account = await db.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
  if (account) {
    await createNotification(db, {
      userId: account.id,
      kind: "invite",
      title: `Project invite: ${project?.name || "AmberOne"}`,
      body: `${inviter.name || inviter.email} invited you as ${role}.`,
      href: "/dashboard/projects",
    });
  }
  return { id };
}

export async function onRequest(context) {
  const { request, env } = context;
  const db = env.DB;
  if (!db) return json({ error: "Database not configured" }, 503);
  await ensureSchema(db);
  const user = await getUserFromRequest(db, request);
  if (!user) return json({ error: "Unauthorized" }, 401);
  const method = request.method;
  const url = new URL(request.url);

  if (method === "GET") {
    const action = url.searchParams.get("action");
    if (action === "invites") {
      const rows = await db
        .prepare(
          `SELECT pm.id, pm.project_id, pm.role, pm.status, pm.created_at, p.name AS project_name
           FROM project_members pm JOIN projects p ON p.id = pm.project_id
           WHERE lower(pm.invited_email) = lower(?) AND pm.status = 'pending'
           ORDER BY pm.created_at DESC`,
        )
        .bind(user.email)
        .all();
      return json({ invites: rows.results || [] });
    }

    if (action === "due") {
      const parsedDays = Number.parseInt(url.searchParams.get("days") ?? "7", 10);
      const days = Math.min(365, Math.max(0, Number.isNaN(parsedDays) ? 7 : parsedDays));
      const horizon = new Date(Date.now() + days * 86400000).toISOString();
      const rows = await db
        .prepare(
          `SELECT t.*, p.name AS project_name
           FROM project_tasks t
           JOIN projects p ON p.id = t.project_id
           JOIN project_members pm ON pm.project_id = t.project_id AND pm.user_id = ? AND pm.status = 'active'
           WHERE t.assigned_user_id = ? AND t.status != 'done' AND t.due_at IS NOT NULL
             AND p.status IN ('active', 'on_hold')
             AND ${DUE_END_SQL} <= ?
           ORDER BY ${DUE_END_SQL} ASC LIMIT 100`,
        )
        .bind(user.id, user.id, horizon)
        .all();
      return json({
        days,
        tasks: (rows.results || []).map((t) => ({ ...t, overdue: taskOverdue(t) })),
      });
    }

    const id = url.searchParams.get("id");
    if (id) {
      const packed = await loadProject(db, id, user);
      if (!packed) return json({ error: "Not found" }, 404);
      return json(packed);
    }

    const rows = await db
      .prepare(
        `SELECT p.* FROM projects p
         JOIN project_members pm ON pm.project_id = p.id
         WHERE pm.status = 'active' AND (pm.user_id = ? OR lower(pm.invited_email) = lower(?))
         ORDER BY p.updated_at DESC`,
      )
      .bind(user.id, user.email)
      .all();
    return json({ projects: (rows.results || []).map((p) => ({ ...p, overdue: projectOverdue(p) })) });
  }

  if (method === "POST" || method === "PATCH") {
    const body = await readJson(request);
    const action = String(body.action || (method === "POST" && !body.id ? "create" : "") || "");

    if (action === "create" || (method === "POST" && !body.action && !body.id && body.name)) {
      const name = String(body.name || "").trim();
      if (!name) return json({ error: "name is required" }, 400);
      const deadline = parseWhen(body.deadline);
      if (!deadline.ok) return json({ error: "deadline must be a valid date" }, 400);
      const teamId = body.team_id || null;
      if (teamId && !(await userIsTeamMember(db, user.id, teamId))) {
        return json({ error: "You can only link a project to a team you belong to" }, 403);
      }
      const id = uid("proj");
      const now = nowIso();
      await db
        .prepare(
          "INSERT INTO projects (id, owner_user_id, team_id, name, description, deadline, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
        )
        .bind(id, user.id, teamId, name.slice(0, 200), body.description || null, deadline.value, "active", now, now)
        .run();
      await db
        .prepare(
          "INSERT INTO project_members (id, project_id, user_id, role, invited_email, status, created_at) VALUES (?,?,?,?,?,?,?)",
        )
        .bind(uid("pm"), id, user.id, "owner", user.email, "active", now)
        .run();
      await writeAudit(db, { userId: user.id, action: "project.create", resourceType: "project", resourceId: id });
      return json(await loadProject(db, id, user), 201);
    }

    if (action === "invite") {
      const member = await requireMember(db, body.project_id, user);
      if (!canManage(member)) return json({ error: "Not found" }, 404);
      const email = normalizeEmail(body.email);
      if (!isValidEmail(email)) return json({ error: "A valid email address is required" }, 400);
      const role = ASSIGNABLE_ROLES.has(String(body.role)) ? String(body.role) : "member";
      // Same rule as member_role: only the owner may grant admin.
      if (role === "admin" && member.role !== "owner") {
        return json({ error: "Only the project owner can invite admins" }, 403);
      }
      const result = await inviteEmail(db, { projectId: body.project_id, email, role, inviter: user });
      if (result.conflict) return json({ error: "That person is already invited or is a member" }, 409);
      await writeAudit(db, { userId: user.id, action: "project.invite", resourceType: "project", resourceId: body.project_id });
      return json({ id: result.id, status: "pending" });
    }

    if (action === "invite_team") {
      const member = await requireMember(db, body.project_id, user);
      if (!canManage(member)) return json({ error: "Not found" }, 404);
      const project = await db.prepare("SELECT id, team_id FROM projects WHERE id = ?").bind(body.project_id).first();
      if (!project?.team_id) return json({ error: "This project is not linked to a team" }, 400);
      // The inviter must still belong to the team whose roster is being invited.
      if (!(await userIsTeamMember(db, user.id, project.team_id))) return json({ error: "Not found" }, 404);
      const people = await db
        .prepare(
          `SELECT u.email FROM team_members tm JOIN users u ON u.id = tm.user_id
           WHERE tm.team_id = ? AND tm.status = 'active' AND u.id != ? LIMIT 200`,
        )
        .bind(project.team_id, user.id)
        .all();
      let invited = 0;
      let skipped = 0;
      for (const row of people.results || []) {
        const r = await inviteEmail(db, { projectId: project.id, email: normalizeEmail(row.email), role: "member", inviter: user });
        if (r.conflict) skipped++;
        else invited++;
      }
      await writeAudit(db, {
        userId: user.id,
        action: "project.invite_team",
        resourceType: "project",
        resourceId: project.id,
        meta: { invited, skipped },
      });
      return json({ invited, skipped });
    }

    if (action === "accept" || action === "reject") {
      const invite = await db.prepare("SELECT * FROM project_members WHERE id = ?").bind(body.member_id).first();
      if (!invite || invite.status !== "pending") return json({ error: "Invite not found" }, 404);
      if (normalizeEmail(invite.invited_email) !== normalizeEmail(user.email)) {
        return json({ error: "This invite belongs to a different email address" }, 403);
      }
      if (action === "reject") {
        await db.prepare("UPDATE project_members SET status = 'rejected' WHERE id = ?").bind(invite.id).run();
        return json({ ok: true, status: "rejected" });
      }
      await db.prepare("UPDATE project_members SET user_id = ?, status = 'active' WHERE id = ?").bind(user.id, invite.id).run();
      const project = await db.prepare("SELECT owner_user_id, name FROM projects WHERE id = ?").bind(invite.project_id).first();
      if (project?.owner_user_id) {
        await createNotification(db, {
          userId: project.owner_user_id,
          kind: "invite",
          title: `${user.name || user.email} joined ${project.name}`,
          href: "/dashboard/projects",
        });
      }
      await writeAudit(db, { userId: user.id, action: "project.invite_accept", resourceType: "project", resourceId: invite.project_id });
      return json({ ok: true, status: "active" });
    }

    if (action === "member_role" || action === "member_remove") {
      const actor = await requireMember(db, body.project_id, user);
      if (!actor) return json({ error: "Not found" }, 404);
      const target = await db
        .prepare("SELECT * FROM project_members WHERE id = ? AND project_id = ? AND status IN ('active', 'pending')")
        .bind(body.member_id, body.project_id)
        .first();
      if (!target) return json({ error: "Member not found" }, 404);
      if (target.role === "owner") return json({ error: "The project owner cannot be changed or removed" }, 400);
      const isSelf = target.user_id === user.id;

      if (action === "member_role") {
        const role = String(body.role || "");
        if (!ASSIGNABLE_ROLES.has(role)) return json({ error: "role must be admin, member or viewer" }, 400);
        if (!canManage(actor)) return json({ error: "Not found" }, 404);
        // Only the owner may grant admin or change an admin; admins manage members and viewers.
        if (actor.role !== "owner" && (role === "admin" || target.role === "admin")) {
          return json({ error: "Only the project owner can change admin roles" }, 403);
        }
        await db.prepare("UPDATE project_members SET role = ? WHERE id = ?").bind(role, target.id).run();
        await writeAudit(db, {
          userId: user.id,
          action: "project.member_role",
          resourceType: "project",
          resourceId: body.project_id,
          meta: { member_id: target.id, role },
        });
        return json({ ok: true, role });
      }

      if (!isSelf) {
        if (!canManage(actor)) return json({ error: "You can only remove yourself" }, 403);
        if (actor.role !== "owner" && target.role === "admin") {
          return json({ error: "Only the project owner can remove an admin" }, 403);
        }
      }
      // Status change (not delete) keeps the audit trail; the person can be re-invited later.
      await db.prepare("UPDATE project_members SET status = 'removed' WHERE id = ?").bind(target.id).run();
      let unassignedTaskIds = [];
      if (target.user_id) {
        const affected = await db
          .prepare("SELECT id FROM project_tasks WHERE project_id = ? AND assigned_user_id = ?")
          .bind(body.project_id, target.user_id)
          .all();
        unassignedTaskIds = (affected.results || []).map((r) => r.id);
        if (unassignedTaskIds.length) {
          await db
            .prepare("UPDATE project_tasks SET assigned_user_id = NULL, updated_at = ? WHERE project_id = ? AND assigned_user_id = ?")
            .bind(nowIso(), body.project_id, target.user_id)
            .run();
        }
      }
      await writeAudit(db, {
        userId: user.id,
        action: isSelf ? "project.member_leave" : "project.member_remove",
        resourceType: "project",
        resourceId: body.project_id,
        // The unassigned task ids (and their previous assignee) let the removal be undone.
        meta: { member_id: target.id, user_id: target.user_id || null, unassigned_task_ids: unassignedTaskIds },
      });
      return json({ ok: true, status: "removed" });
    }

    if (action === "update") {
      const id = body.id || body.project_id;
      const member = await requireMember(db, id, user);
      if (!canManage(member)) return json({ error: "Not found" }, 404);
      const existing = await db.prepare("SELECT * FROM projects WHERE id = ?").bind(id).first();
      if (!existing) return json({ error: "Not found" }, 404);
      const sets = [];
      const vals = [];
      if (has(body, "name")) {
        const name = String(body.name || "").trim();
        if (!name) return json({ error: "name cannot be empty" }, 400);
        sets.push("name = ?");
        vals.push(name.slice(0, 200));
      }
      if (has(body, "description")) {
        sets.push("description = ?");
        vals.push(body.description || null);
      }
      if (has(body, "deadline")) {
        const deadline = parseWhen(body.deadline);
        if (!deadline.ok) return json({ error: "deadline must be a valid date" }, 400);
        sets.push("deadline = ?");
        vals.push(deadline.value);
      }
      if (has(body, "status")) {
        if (!PROJECT_STATUS.has(String(body.status))) {
          return json({ error: "status must be active, on_hold, completed or archived" }, 400);
        }
        sets.push("status = ?");
        vals.push(String(body.status));
      }
      sets.push("updated_at = ?");
      vals.push(nowIso(), id);
      await db.prepare(`UPDATE projects SET ${sets.join(", ")} WHERE id = ?`).bind(...vals).run();
      await writeAudit(db, { userId: user.id, action: "project.update", resourceType: "project", resourceId: id });
      return json(await loadProject(db, id, user));
    }

    if (action === "task") {
      const member = await requireMember(db, body.project_id, user);
      if (!member || member.role === "viewer") return json({ error: "Not found" }, 404);
      const title = String(body.title || "").trim();
      if (!title) return json({ error: "title is required" }, 400);
      const due = parseWhen(body.due_at ?? body.deadline);
      if (!due.ok) return json({ error: "due_at must be a valid date" }, 400);
      const assignee = body.assigned_user_id || null;
      if (assignee && !(await isActiveMember(db, body.project_id, assignee))) {
        return json({ error: "Tasks can only be assigned to active project members" }, 400);
      }
      const id = uid("ptask");
      const now = nowIso();
      await db
        .prepare(
          "INSERT INTO project_tasks (id, project_id, assigned_user_id, title, body, due_at, status, position, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
        )
        .bind(id, body.project_id, assignee, title.slice(0, 200), body.body || body.description || null, due.value, "open", Number(body.position) || 0, now, now)
        .run();
      await db.prepare("UPDATE projects SET updated_at = ? WHERE id = ?").bind(now, body.project_id).run();
      await writeAudit(db, { userId: user.id, action: "project.task_create", resourceType: "project", resourceId: body.project_id, meta: { task_id: id } });
      if (assignee) {
        await writeAudit(db, { userId: user.id, action: "project.task_assign", resourceType: "project", resourceId: body.project_id, meta: { task_id: id, assignee } });
        if (assignee !== user.id) {
          await createNotification(db, {
            userId: assignee,
            kind: "task",
            title: `Assigned: ${title}`,
            body: due.value ? `Due ${due.value}` : null,
            href: "/dashboard/projects",
          });
        }
      }
      return json({ id, status: "open" }, 201);
    }

    if (action === "task_update") {
      const task = await db.prepare("SELECT * FROM project_tasks WHERE id = ?").bind(body.task_id || body.id).first();
      if (!task) return json({ error: "Task not found" }, 404);
      const member = await requireMember(db, task.project_id, user);
      if (!member || member.role === "viewer") return json({ error: "Not found" }, 404);
      const sets = [];
      const vals = [];
      if (has(body, "title")) {
        const title = String(body.title || "").trim();
        if (!title) return json({ error: "title cannot be empty" }, 400);
        sets.push("title = ?");
        vals.push(title.slice(0, 200));
      }
      if (has(body, "body") || has(body, "description")) {
        sets.push("body = ?");
        vals.push((has(body, "body") ? body.body : body.description) || null);
      }
      if (has(body, "due_at")) {
        const due = parseWhen(body.due_at);
        if (!due.ok) return json({ error: "due_at must be a valid date" }, 400);
        sets.push("due_at = ?");
        vals.push(due.value);
      }
      let newAssignee;
      if (has(body, "assigned_user_id")) {
        newAssignee = body.assigned_user_id || null;
        if (newAssignee && !(await isActiveMember(db, task.project_id, newAssignee))) {
          return json({ error: "Tasks can only be assigned to active project members" }, 400);
        }
        sets.push("assigned_user_id = ?");
        vals.push(newAssignee);
      }
      if (has(body, "status")) {
        const raw = String(body.status);
        const status = raw === "complete" || raw === "completed" ? "done" : raw;
        if (!TASK_STATUS.has(status)) return json({ error: "status must be open, done or reopened" }, 400);
        sets.push("status = ?");
        vals.push(status);
      }
      if (!sets.length) return json({ error: "Nothing to update" }, 400);
      const now = nowIso();
      sets.push("updated_at = ?");
      vals.push(now, task.id);
      await db.prepare(`UPDATE project_tasks SET ${sets.join(", ")} WHERE id = ?`).bind(...vals).run();
      await db.prepare("UPDATE projects SET updated_at = ? WHERE id = ?").bind(now, task.project_id).run();
      await writeAudit(db, { userId: user.id, action: "project.task_update", resourceType: "project", resourceId: task.project_id, meta: { task_id: task.id } });
      if (newAssignee !== undefined && newAssignee !== task.assigned_user_id) {
        await writeAudit(db, { userId: user.id, action: "project.task_assign", resourceType: "project", resourceId: task.project_id, meta: { task_id: task.id, assignee: newAssignee } });
        if (newAssignee && newAssignee !== user.id) {
          await createNotification(db, {
            userId: newAssignee,
            kind: "task",
            title: `Assigned: ${has(body, "title") ? String(body.title).trim() : task.title}`,
            href: "/dashboard/projects",
          });
        }
      }
      return json({ ok: true });
    }

    if (action === "comment") {
      const member = await requireMember(db, body.project_id, user);
      if (!member || member.role === "viewer") return json({ error: "Not found" }, 404);
      const text = String(body.body || "").trim();
      if (!text) return json({ error: "body is required" }, 400);
      if (body.task_id) {
        const own = await db
          .prepare("SELECT 1 AS ok FROM project_tasks WHERE id = ? AND project_id = ?")
          .bind(String(body.task_id), body.project_id)
          .first();
        if (!own) return json({ error: "task_id does not belong to this project" }, 400);
      }
      const id = uid("pcom");
      await db
        .prepare("INSERT INTO project_comments (id, project_id, task_id, user_id, body, created_at) VALUES (?,?,?,?,?,?)")
        .bind(id, body.project_id, body.task_id || null, user.id, text.slice(0, 4000), nowIso())
        .run();
      await notifyProjectMembers(db, body.project_id, user.id, {
        kind: "comment",
        title: `${user.name || user.email} commented`,
        body: text.slice(0, 140),
        href: "/dashboard/projects",
      });
      return json({ id }, 201);
    }

    if (action === "message") {
      const member = await requireMember(db, body.project_id, user);
      if (!member || member.role === "viewer") return json({ error: "Not found" }, 404);
      const text = String(body.body || "").trim();
      if (!text) return json({ error: "body is required" }, 400);
      const id = uid("pmsg");
      await db
        .prepare("INSERT INTO project_messages (id, project_id, user_id, body, created_at) VALUES (?,?,?,?,?)")
        .bind(id, body.project_id, user.id, text.slice(0, 4000), nowIso())
        .run();
      await notifyProjectMembers(db, body.project_id, user.id, {
        kind: "message",
        title: `Project message from ${user.name || user.email}`,
        body: text.slice(0, 140),
        href: "/dashboard/projects",
      });
      return json({ id }, 201);
    }

    return json({ error: "Unknown action" }, 400);
  }

  if (method === "DELETE") {
    const taskId = url.searchParams.get("task_id");
    if (taskId) {
      const task = await db.prepare("SELECT * FROM project_tasks WHERE id = ?").bind(taskId).first();
      if (!task) return json({ error: "Task not found" }, 404);
      // Everyone needs current, non-viewer membership: owner/admin, or the assignee or creator while still a member.
      const member = await requireMember(db, task.project_id, user);
      if (!member || member.role === "viewer") return json({ error: "Not found" }, 404);
      if (!canManage(member) && task.assigned_user_id !== user.id) {
        const created = await db
          .prepare("SELECT 1 AS ok FROM audit_logs WHERE action = 'project.task_create' AND resource_id = ? AND user_id = ? AND meta_json LIKE ? LIMIT 1")
          .bind(task.project_id, user.id, `%"task_id":${JSON.stringify(taskId)}%`)
          .first();
        if (!created) return json({ error: "Not found" }, 404);
      }
      await db.prepare("DELETE FROM project_tasks WHERE id = ?").bind(taskId).run();
      await writeAudit(db, { userId: user.id, action: "project.task_delete", resourceType: "project", resourceId: task.project_id, meta: { task_id: taskId } });
      return json({ ok: true });
    }
    const id = url.searchParams.get("id");
    if (!id) return json({ error: "id is required" }, 400);
    const project = await db.prepare("SELECT * FROM projects WHERE id = ? AND owner_user_id = ?").bind(id, user.id).first();
    if (!project) return json({ error: "Not found" }, 404);
    // One D1 batch (a single transaction): all of it happens or none of it, so a failure cannot half-delete.
    // Uploaded files belong to their uploader: detach them from the project instead of orphaning or deleting them.
    await db.batch([
      db.prepare("UPDATE files SET project_id = NULL WHERE project_id = ?").bind(id),
      db.prepare("DELETE FROM project_comments WHERE project_id = ?").bind(id),
      db.prepare("DELETE FROM project_messages WHERE project_id = ?").bind(id),
      db.prepare("DELETE FROM project_tasks WHERE project_id = ?").bind(id),
      db.prepare("DELETE FROM project_members WHERE project_id = ?").bind(id),
      db.prepare("DELETE FROM projects WHERE id = ?").bind(id),
    ]);
    await writeAudit(db, { userId: user.id, action: "project.delete", resourceType: "project", resourceId: id });
    return json({ ok: true });
  }

  return json({ error: "Method not allowed" }, 405);
}
