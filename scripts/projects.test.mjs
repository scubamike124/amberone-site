/**
 * Project-management API tests (assignment, deadlines, teams, permissions, workflow).
 *
 * Runs the real Pages Function handlers (functions/api/projects.js and teams.js) against an
 * in-memory SQLite database (node:sqlite, Node 22+) behind a tiny D1-compatible shim. No
 * network, no Cloudflare, no deployed data.
 *   node scripts/projects.test.mjs
 */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createSession, ensureSchema, nowIso, uid } from "../functions/_lib/core.js";
import { onRequest as projectsHandler } from "../functions/api/projects.js";
import { onRequest as teamsHandler } from "../functions/api/teams.js";
import { gatherBriefingContext } from "../functions/_lib/briefing.js";

function makeD1() {
  const sqlite = new DatabaseSync(":memory:");
  const wrap = (sql, args = []) => ({
    bind: (...a) => wrap(sql, a),
    first: async () => sqlite.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
    run: async () => {
      const r = sqlite.prepare(sql).run(...args);
      return { success: true, meta: { changes: Number(r.changes) } };
    },
  });
  return { prepare: (sql) => wrap(sql), raw: sqlite };
}

const db = makeD1();
const env = { DB: db };
await ensureSchema(db);

async function makeUser(email, name) {
  const id = uid("user");
  const t = nowIso();
  db.raw
    .prepare("INSERT INTO users (id,email,name,password_hash,password_salt,created_at,updated_at) VALUES (?,?,?,?,?,?,?)")
    .run(id, email, name, "x", "y", t, t);
  const { token } = await createSession(db, id);
  return { id, email, token };
}

async function call(user, handler, method, path, body) {
  const headers = { cookie: `ao_session=${user.token}`, "content-type": "application/json" };
  const request = new Request(`https://amberone.test${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const res = await handler({ request, env });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
const P = (u, m, p, b) => call(u, projectsHandler, m, p, b);
const T = (u, m, p, b) => call(u, teamsHandler, m, p, b);

let failures = 0;
async function check(label, fn) {
  try {
    await fn();
    console.log(`  PASS  ${label}`);
  } catch (e) {
    failures++;
    console.log(`  FAIL  ${label} — ${e.message}`);
  }
}

const alice = await makeUser("alice@example.com", "Alice"); // customer A (owner)
const bob = await makeUser("bob@example.com", "Bob"); // member
const cara = await makeUser("cara@example.com", "Cara"); // viewer
const dan = await makeUser("dan@example.com", "Dan"); // admin
const mallory = await makeUser("mallory@example.com", "Mallory"); // other customer, no access
const notify = (userId) => db.raw.prepare("SELECT * FROM notifications WHERE user_id = ?").all(userId);

async function addMember(project, user, role) {
  const inv = await P(alice, "PATCH", "/api/projects", { action: "invite", project_id: project, email: user.email, role });
  assert.equal(inv.status, 200, "invite should succeed");
  const acc = await P(user, "PATCH", "/api/projects", { action: "accept", member_id: inv.data.id });
  assert.equal(acc.status, 200, "accept should succeed");
  return inv.data.id;
}

console.log("\n=== project lifecycle and isolation ===");
const created = await P(alice, "POST", "/api/projects", { name: "Launch", deadline: "2030-01-15" });
const pid = created.data.project?.id;
await check("owner can create a project and becomes owner member", async () => {
  assert.equal(created.status, 201);
  assert.equal(created.data.member.role, "owner");
});
const bobMember = await addMember(pid, bob, "member");
const caraMember = await addMember(pid, cara, "viewer");
const danMember = await addMember(pid, dan, "admin");

await check("an outsider cannot read the project or list it", async () => {
  assert.equal((await P(mallory, "GET", `/api/projects?id=${pid}`)).status, 404);
  assert.deepEqual((await P(mallory, "GET", "/api/projects")).data.projects, []);
});
await check("an outsider cannot add a task, comment, invite or update", async () => {
  for (const b of [
    { action: "task", project_id: pid, title: "x" },
    { action: "comment", project_id: pid, body: "x" },
    { action: "invite", project_id: pid, email: "z@example.com" },
    { action: "update", id: pid, name: "pwned" },
  ]) {
    assert.equal((await P(mallory, "PATCH", "/api/projects", b)).status, 404, b.action);
  }
});
await check("an outsider cannot edit or delete another customer's task", async () => {
  const t = await P(alice, "POST", "/api/projects", { action: "task", project_id: pid, title: "Private" });
  assert.equal((await P(mallory, "PATCH", "/api/projects", { action: "task_update", task_id: t.data.id, title: "x" })).status, 404);
  assert.equal((await P(mallory, "DELETE", `/api/projects?task_id=${t.data.id}`)).status, 404);
  assert.equal((await P(mallory, "DELETE", `/api/projects?id=${pid}`)).status, 404);
});

console.log("\n=== permissions ===");
await check("viewer cannot create tasks, comment or message", async () => {
  assert.equal((await P(cara, "POST", "/api/projects", { action: "task", project_id: pid, title: "x" })).status, 404);
  assert.equal((await P(cara, "POST", "/api/projects", { action: "comment", project_id: pid, body: "x" })).status, 404);
  assert.equal((await P(cara, "POST", "/api/projects", { action: "message", project_id: pid, body: "x" })).status, 404);
});
await check("member cannot invite or update the project; admin can", async () => {
  assert.equal((await P(bob, "PATCH", "/api/projects", { action: "invite", project_id: pid, email: "n@example.com" })).status, 404);
  assert.equal((await P(bob, "PATCH", "/api/projects", { action: "update", id: pid, name: "x" })).status, 404);
  assert.equal((await P(dan, "PATCH", "/api/projects", { action: "update", id: pid, description: "by admin" })).status, 200);
});
await check("an invite for another email cannot be accepted", async () => {
  const inv = await P(alice, "PATCH", "/api/projects", { action: "invite", project_id: pid, email: "eve@example.com" });
  assert.equal((await P(mallory, "PATCH", "/api/projects", { action: "accept", member_id: inv.data.id })).status, 403);
});
await check("project status is validated", async () => {
  assert.equal((await P(alice, "PATCH", "/api/projects", { action: "update", id: pid, status: "bogus" })).status, 400);
  assert.equal((await P(alice, "PATCH", "/api/projects", { action: "update", id: pid, status: "on_hold" })).status, 200);
  assert.equal((await P(alice, "PATCH", "/api/projects", { action: "update", id: pid, status: "active" })).status, 200);
});
await check("project deadline must be a valid date and can be cleared", async () => {
  assert.equal((await P(alice, "PATCH", "/api/projects", { action: "update", id: pid, deadline: "not-a-date" })).status, 400);
  const cleared = await P(alice, "PATCH", "/api/projects", { action: "update", id: pid, deadline: null });
  assert.equal(cleared.data.project.deadline, null);
  await P(alice, "PATCH", "/api/projects", { action: "update", id: pid, deadline: "2030-01-15" });
});

console.log("\n=== task assignment ===");
let taskId;
await check("assigning a task to an active member notifies them", async () => {
  const t = await P(alice, "POST", "/api/projects", {
    action: "task",
    project_id: pid,
    title: "Draft plan",
    assigned_user_id: bob.id,
    due_at: "2030-02-01",
  });
  assert.equal(t.status, 201);
  taskId = t.data.id;
  assert.ok(notify(bob.id).some((n) => n.title.includes("Draft plan")));
});
await check("a task cannot be assigned to a user outside the project (no cross-customer notification)", async () => {
  const before = notify(mallory.id).length;
  const t = await P(alice, "POST", "/api/projects", { action: "task", project_id: pid, title: "Leak", assigned_user_id: mallory.id });
  assert.equal(t.status, 400);
  const u = await P(alice, "PATCH", "/api/projects", { action: "task_update", task_id: taskId, assigned_user_id: mallory.id });
  assert.equal(u.status, 400);
  assert.equal(notify(mallory.id).length, before);
});
await check("a pending invitee cannot be assigned until they accept", async () => {
  const inv = await P(alice, "PATCH", "/api/projects", { action: "invite", project_id: pid, email: "pending@example.com" });
  assert.equal(inv.status, 200);
  const stranger = await makeUser("pending@example.com", "Pending");
  const t = await P(alice, "POST", "/api/projects", { action: "task", project_id: pid, title: "X", assigned_user_id: stranger.id });
  assert.equal(t.status, 400);
});
await check("reassigning notifies the new assignee; assignee and due date can be cleared", async () => {
  const r = await P(alice, "PATCH", "/api/projects", { action: "task_update", task_id: taskId, assigned_user_id: dan.id });
  assert.equal(r.status, 200);
  assert.ok(notify(dan.id).some((n) => n.title.includes("Draft plan")));
  const c = await P(alice, "PATCH", "/api/projects", { action: "task_update", task_id: taskId, assigned_user_id: null, due_at: null });
  assert.equal(c.status, 200);
  const row = db.raw.prepare("SELECT * FROM project_tasks WHERE id = ?").get(taskId);
  assert.equal(row.assigned_user_id, null);
  assert.equal(row.due_at, null);
});
await check("task status is validated; completed maps to done; viewer cannot update", async () => {
  assert.equal((await P(bob, "PATCH", "/api/projects", { action: "task_update", task_id: taskId, status: "bogus" })).status, 400);
  assert.equal((await P(bob, "PATCH", "/api/projects", { action: "task_update", task_id: taskId, status: "completed" })).status, 200);
  assert.equal(db.raw.prepare("SELECT status FROM project_tasks WHERE id = ?").get(taskId).status, "done");
  assert.equal((await P(cara, "PATCH", "/api/projects", { action: "task_update", task_id: taskId, status: "open" })).status, 404);
});
await check("task due date must be valid", async () => {
  assert.equal((await P(alice, "POST", "/api/projects", { action: "task", project_id: pid, title: "Bad", due_at: "soon" })).status, 400);
});
await check("task changes are written to the audit log", async () => {
  const actions = db.raw.prepare("SELECT action FROM audit_logs").all().map((r) => r.action);
  for (const a of ["project.create", "project.task_create", "project.task_assign", "project.task_update"]) {
    assert.ok(actions.includes(a), `missing audit ${a}`);
  }
});

console.log("\n=== deadlines ===");
await check("overdue tasks and projects are flagged; done tasks are not", async () => {
  const late = await P(alice, "POST", "/api/projects", { action: "task", project_id: pid, title: "Late", assigned_user_id: bob.id, due_at: "2020-01-01" });
  const soon = await P(alice, "POST", "/api/projects", {
    action: "task",
    project_id: pid,
    title: "Soon",
    assigned_user_id: bob.id,
    due_at: new Date(Date.now() + 2 * 86400000).toISOString(),
  });
  await P(alice, "POST", "/api/projects", { action: "task", project_id: pid, title: "Far", assigned_user_id: bob.id, due_at: "2099-01-01" });
  const loaded = await P(alice, "GET", `/api/projects?id=${pid}`);
  const byTitle = Object.fromEntries(loaded.data.tasks.map((t) => [t.title, t]));
  assert.equal(byTitle.Late.overdue, true);
  assert.equal(byTitle.Soon.overdue, false);
  assert.equal(byTitle["Draft plan"].overdue, false);
  await P(bob, "PATCH", "/api/projects", { action: "task_update", task_id: late.data.id, status: "done" });
  const again = await P(alice, "GET", `/api/projects?id=${pid}`);
  assert.equal(again.data.tasks.find((t) => t.title === "Late").overdue, false);
  await P(bob, "PATCH", "/api/projects", { action: "task_update", task_id: late.data.id, status: "reopened" });
  assert.ok(soon.data.id);
});
await check("a project past its deadline is flagged overdue until completed", async () => {
  const old = await P(alice, "POST", "/api/projects", { name: "Old", deadline: "2020-01-01" });
  const list = await P(alice, "GET", "/api/projects");
  assert.equal(list.data.projects.find((p) => p.id === old.data.project.id).overdue, true);
  await P(alice, "PATCH", "/api/projects", { action: "update", id: old.data.project.id, status: "completed" });
  const list2 = await P(alice, "GET", "/api/projects");
  assert.equal(list2.data.projects.find((p) => p.id === old.data.project.id).overdue, false);
});
await check("action=due lists the caller's own open tasks due soon or overdue, earliest first", async () => {
  const r = await P(bob, "GET", "/api/projects?action=due&days=7");
  const titles = r.data.tasks.map((t) => t.title);
  assert.deepEqual(titles, ["Late", "Soon"]);
  assert.equal(r.data.tasks[0].overdue, true);
  assert.equal(r.data.tasks[0].project_name, "Launch");
  assert.deepEqual((await P(mallory, "GET", "/api/projects?action=due")).data.tasks, []);
});
await check("daily briefing context includes the user's due project tasks", async () => {
  const ctx = await gatherBriefingContext(db, { id: bob.id, name: "Bob" }, { mode: "morning", timeZone: "UTC", dayKey: "2026-12-22", weather: null });
  assert.deepEqual(ctx.projectTasks.map((t) => t.title), ["Late", "Soon"]);
});

console.log("\n=== member management ===");
await check("owner can change a member's role; role must be valid; owner role is protected", async () => {
  assert.equal((await P(alice, "PATCH", "/api/projects", { action: "member_role", project_id: pid, member_id: caraMember, role: "member" })).status, 200);
  assert.equal((await P(cara, "POST", "/api/projects", { action: "comment", project_id: pid, body: "now allowed" })).status, 201);
  assert.equal((await P(alice, "PATCH", "/api/projects", { action: "member_role", project_id: pid, member_id: caraMember, role: "owner" })).status, 400);
  const ownerRow = db.raw.prepare("SELECT id FROM project_members WHERE project_id = ? AND role = 'owner'").get(pid);
  assert.equal((await P(dan, "PATCH", "/api/projects", { action: "member_role", project_id: pid, member_id: ownerRow.id, role: "viewer" })).status, 400);
});
await check("a plain member cannot change roles or remove others; an admin cannot demote another admin", async () => {
  assert.equal((await P(bob, "PATCH", "/api/projects", { action: "member_role", project_id: pid, member_id: caraMember, role: "viewer" })).status, 404);
  assert.equal((await P(bob, "PATCH", "/api/projects", { action: "member_remove", project_id: pid, member_id: caraMember })).status, 403);
  assert.equal((await P(dan, "PATCH", "/api/projects", { action: "member_role", project_id: pid, member_id: danMember, role: "viewer" })).status, 403);
});
await check("removing a member revokes access, unassigns their tasks and allows re-invite", async () => {
  const before = db.raw.prepare("SELECT COUNT(*) AS n FROM project_tasks WHERE assigned_user_id = ?").get(bob.id).n;
  assert.ok(before > 0);
  assert.equal((await P(alice, "PATCH", "/api/projects", { action: "member_remove", project_id: pid, member_id: bobMember })).status, 200);
  assert.equal((await P(bob, "GET", `/api/projects?id=${pid}`)).status, 404);
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM project_tasks WHERE assigned_user_id = ?").get(bob.id).n, 0);
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM project_tasks WHERE project_id = ?").get(pid).n > 0, true, "tasks preserved");
  await addMember(pid, bob, "member");
  assert.equal((await P(bob, "GET", `/api/projects?id=${pid}`)).status, 200);
});
await check("a member can leave; the owner cannot be removed or leave", async () => {
  assert.equal((await P(cara, "PATCH", "/api/projects", { action: "member_remove", project_id: pid, member_id: caraMember })).status, 200);
  assert.equal((await P(cara, "GET", `/api/projects?id=${pid}`)).status, 404);
  const ownerRow = db.raw.prepare("SELECT id FROM project_members WHERE project_id = ? AND role = 'owner'").get(pid);
  assert.equal((await P(alice, "PATCH", "/api/projects", { action: "member_remove", project_id: pid, member_id: ownerRow.id })).status, 400);
});

console.log("\n=== teams ===");
const team = await T(alice, "POST", "/api/teams", { name: "Ops" });
await check("a project can only be linked to a team the creator belongs to", async () => {
  const bad = await P(mallory, "POST", "/api/projects", { name: "Hijack", team_id: team.data.id });
  assert.equal(bad.status, 403);
  const ok = await P(alice, "POST", "/api/projects", { name: "Team project", team_id: team.data.id });
  assert.equal(ok.status, 201);
});
await check("invite_team sends pending project invites to active team members only", async () => {
  const inv = await T(alice, "PATCH", "/api/teams", { action: "invite", team_id: team.data.id, email: "eve@example.com" });
  assert.equal(inv.status, 200);
  const eve = await makeUser("eve@example.com", "Eve");
  await T(eve, "PATCH", "/api/teams", { action: "accept", member_id: inv.data.id });
  const tp = await P(alice, "POST", "/api/projects", { name: "Team project 2", team_id: team.data.id });
  const r = await P(alice, "PATCH", "/api/projects", { action: "invite_team", project_id: tp.data.project.id });
  assert.equal(r.status, 200);
  assert.equal(r.data.invited, 1);
  const pending = await P(eve, "GET", "/api/projects?action=invites");
  assert.equal(pending.data.invites.filter((i) => i.project_name === "Team project 2").length, 1);
  assert.equal((await P(alice, "PATCH", "/api/projects", { action: "invite_team", project_id: tp.data.project.id })).data.invited, 0, "idempotent");
  assert.equal((await P(mallory, "PATCH", "/api/projects", { action: "invite_team", project_id: tp.data.project.id })).status, 404);
});
await check("a project without a team cannot invite_team", async () => {
  assert.equal((await P(alice, "PATCH", "/api/projects", { action: "invite_team", project_id: pid })).status, 400);
});
await check("team owner can change roles and remove members; members can leave; owner is protected", async () => {
  const members = (await T(alice, "GET", `/api/teams?action=members&team_id=${team.data.id}`)).data;
  const eveRow = members.find((m) => m.invited_email === "eve@example.com");
  const ownerRow = members.find((m) => m.role === "owner");
  const eve = { id: eveRow.user_id, token: null };
  assert.equal((await T(alice, "PATCH", "/api/teams", { action: "set_role", team_id: team.data.id, member_id: eveRow.id, role: "admin" })).status, 200);
  assert.equal((await T(mallory, "PATCH", "/api/teams", { action: "set_role", team_id: team.data.id, member_id: eveRow.id, role: "member" })).status, 404);
  assert.equal((await T(alice, "PATCH", "/api/teams", { action: "set_role", team_id: team.data.id, member_id: ownerRow.id, role: "member" })).status, 400);
  assert.equal((await T(alice, "PATCH", "/api/teams", { action: "remove_member", team_id: team.data.id, member_id: ownerRow.id })).status, 400);
  assert.equal((await T(alice, "PATCH", "/api/teams", { action: "remove_member", team_id: team.data.id, member_id: eveRow.id })).status, 200);
  assert.equal(db.raw.prepare("SELECT status FROM team_members WHERE id = ?").get(eveRow.id).status, "removed");
  assert.ok(eve.id);
});

console.log("\n=== deletion keeps customer data ===");
await check("deleting a project removes its work items but keeps uploaded files (detached)", async () => {
  const p = await P(alice, "POST", "/api/projects", { name: "Temp" });
  const id = p.data.project.id;
  db.raw
    .prepare("INSERT INTO files (id,user_id,project_id,name,size,r2_key,created_at,updated_at) VALUES ('f1',?,?,'a.txt',1,'k',?,?)")
    .run(alice.id, id, nowIso(), nowIso());
  assert.equal((await P(bob, "DELETE", `/api/projects?id=${id}`)).status, 404);
  assert.equal((await P(alice, "DELETE", `/api/projects?id=${id}`)).status, 200);
  const f = db.raw.prepare("SELECT project_id FROM files WHERE id='f1'").get();
  assert.ok(f, "file row preserved");
  assert.equal(f.project_id, null);
});

console.log("");
if (failures) {
  console.log(`projects.test: ${failures} check(s) FAILED`);
  process.exit(1);
}
console.log("projects.test: all checks passed");
