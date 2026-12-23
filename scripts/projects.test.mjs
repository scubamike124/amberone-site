/**
 * Project-management API tests (assignment, deadlines, teams, permissions, workflow).
 *
 * Runs the real Pages Function handlers (functions/api/projects.js and teams.js) against an
 * in-memory SQLite database (node:sqlite, Node 22+) behind a tiny D1-compatible shim. No
 * network, no Cloudflare, no deployed data.
 *   node scripts/projects.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { DatabaseSync } from "node:sqlite";
import { createSession, ensureSchema, nowIso, uid } from "../functions/_lib/core.js";
import { onRequest as projectsHandler } from "../functions/api/projects.js";
import { onRequest as teamsHandler } from "../functions/api/teams.js";
import { gatherBriefingContext } from "../functions/_lib/briefing.js";
import { dueMs, loadDueTasks, parseWhen } from "../functions/_lib/project-due.js";
import { dispatchDueReminders } from "../functions/api/reminders.js";
import { onRequestPost as forgotPasswordPost } from "../functions/api/auth/forgot-password.js";

function makeD1() {
  const d1ref = {};
  const sqlite = new DatabaseSync(":memory:");
  // d1ref.calls counts D1 round trips (a whole db.batch is one), the unit Workers' subrequest limit counts.
  const wrap = (sql, args = []) => ({
    bind: (...a) => wrap(sql, a),
    first: async () => (d1ref.inBatch || d1ref.calls++, sqlite.prepare(sql).get(...args) ?? null),
    all: async () => (d1ref.inBatch || d1ref.calls++, { results: sqlite.prepare(sql).all(...args) }),
    run: async () => {
      if (!d1ref.inBatch) d1ref.calls++;
      if (d1ref.failSql && d1ref.failSql.test(sql)) throw new Error(`injected failure: ${sql}`);
      const r = sqlite.prepare(sql).run(...args);
      return { success: true, meta: { changes: Number(r.changes) } };
    },
  });
  const d1 = {
    prepare: (sql) => wrap(sql),
    // D1 batch semantics: all statements in one transaction, rolled back together on failure.
    batch: async (stmts) => {
      d1ref.calls++;
      d1ref.beforeBatch?.(); // test hook: a concurrent write landing just before the transaction starts
      d1ref.inBatch = true;
      sqlite.exec("BEGIN");
      try {
        const out = [];
        for (const st of stmts) out.push(await st.run());
        sqlite.exec("COMMIT");
        return out;
      } catch (e) {
        sqlite.exec("ROLLBACK");
        throw e;
      } finally {
        d1ref.inBatch = false;
      }
    },
    raw: sqlite,
    calls: 0,
    inBatch: false,
    failSql: null, // test hook: statements matching this regex throw when executed
  };
  return Object.assign(d1ref, d1);
}

const db = makeD1();
const env = { DB: db };
await ensureSchema(db);

// Fixture accounts have a verified address: invitations are shown and answered only by verified accounts (D4).
async function makeUser(email, name) {
  const id = uid("user");
  const t = nowIso();
  db.raw
    .prepare("INSERT INTO users (id,email,name,password_hash,password_salt,email_verified_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
    .run(id, email, name, "x", "y", t, t, t);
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

console.log("\n=== review-fix regressions ===");
const erin = await makeUser("erin@example.com", "Erin");
const vic = await makeUser("vic@example.com", "Vic");
const fay = await makeUser("fay@example.com", "Fay");
const rp = (await P(erin, "POST", "/api/projects", { name: "Review fixes" })).data.project.id;
const addTo = async (owner, project, user, role) => {
  const inv = await P(owner, "PATCH", "/api/projects", { action: "invite", project_id: project, email: user.email, role });
  assert.equal(inv.status, 200, `invite ${role}`);
  assert.equal((await P(user, "PATCH", "/api/projects", { action: "accept", member_id: inv.data.id })).status, 200);
  return inv.data.id;
};
const rpFay = await addTo(erin, rp, fay, "admin");
const rpVic = await addTo(erin, rp, vic, "viewer");

await check("only the owner can invite an admin (admin inviting admin is refused)", async () => {
  const r = await P(fay, "PATCH", "/api/projects", { action: "invite", project_id: rp, email: "newadmin@example.com", role: "admin" });
  assert.equal(r.status, 403);
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM project_members WHERE invited_email = 'newadmin@example.com'").get().n, 0);
  assert.equal((await P(fay, "PATCH", "/api/projects", { action: "invite", project_id: rp, email: "newmember@example.com", role: "member" })).status, 200);
  assert.equal((await P(erin, "PATCH", "/api/projects", { action: "invite", project_id: rp, email: "newadmin@example.com", role: "admin" })).status, 200);
});

await check("due dates are normalised: date-only kept, date-times and offsets become UTC ISO, junk and free text rejected", async () => {
  const mk = async (due_at) => P(erin, "POST", "/api/projects", { action: "task", project_id: rp, title: `due ${due_at}`, due_at });
  const stored = (r) => db.raw.prepare("SELECT due_at FROM project_tasks WHERE id = ?").get(r.data.id).due_at;
  assert.equal(stored(await mk("2099-03-04")), "2099-03-04");
  assert.equal(stored(await mk("2099-12-01 08:30:00")), "2099-12-01T08:30:00.000Z");
  assert.equal(stored(await mk("2099-12-01T08:30")), "2099-12-01T08:30:00.000Z", "no offset is read as UTC");
  assert.equal(stored(await mk("2099-12-01T08:30:00Z")), "2099-12-01T08:30:00.000Z");
  // Strict rule: only ISO-8601 shapes. V8-lenient free text used to be accepted ("5" parses as May 2001).
  for (const junk of ["Dec 1 2099", "12/25/2030", "5", "task 5", "2026", "2026-12", "Jan 2 2099", "2099-01-01 later", "2099-13-01T00:00:00Z", "2099-02-31T10:00:00Z", {}, 5, true]) {
    assert.equal((await mk(junk)).status, 400, `rejects ${JSON.stringify(junk)}`);
  }
  assert.equal(stored(await mk("2099-01-01T10:00:00+05:00")), "2099-01-01T05:00:00.000Z");
  assert.equal((await mk("2099-02-31")).status, 400, "impossible date-only is rejected");
  assert.equal((await mk("soon")).status, 400);
  const upd = await P(erin, "PATCH", "/api/projects", { action: "task_update", task_id: (await mk("2099-05-05")).data.id, due_at: "2099-01-02" });
  assert.equal(upd.status, 200);
});

await check("action=due and overdue flags treat free-text dates and date-only values consistently", async () => {
  const solo = (await P(erin, "POST", "/api/projects", { name: "Due check" })).data.project.id;
  // A free-text value can no longer be written through the API, but legacy rows may hold one: insert it raw.
  const legacy = await P(erin, "POST", "/api/projects", { action: "task", project_id: solo, title: "text-past", assigned_user_id: erin.id });
  db.raw.prepare("UPDATE project_tasks SET due_at = ? WHERE id = ?").run("Jan 5 2020", legacy.data.id);
  await P(erin, "POST", "/api/projects", { action: "task", project_id: solo, title: "date-past", assigned_user_id: erin.id, due_at: "2020-01-06" });
  await P(erin, "POST", "/api/projects", { action: "task", project_id: solo, title: "offset-past", assigned_user_id: erin.id, due_at: "2020-01-07T09:00:00-08:00" });
  const r = await P(erin, "GET", "/api/projects?action=due&days=0");
  const mine = r.data.tasks.filter((t) => t.project_id === solo);
  assert.deepEqual(mine.map((t) => t.title), ["text-past", "date-past", "offset-past"]);
  assert.ok(mine.every((t) => t.overdue === true));
  const ctx = await gatherBriefingContext(db, { id: erin.id, name: "Erin" }, { mode: "morning", timeZone: "UTC", dayKey: "2026-12-22", weather: null });
  assert.deepEqual(ctx.projectTasks.map((t) => t.title).filter((t) => t.endsWith("-past")), ["text-past", "date-past", "offset-past"]);
});

await check("days=0 is honoured (not turned into 7); days is clamped to 0..365", async () => {
  const solo = (await P(erin, "POST", "/api/projects", { name: "Days check" })).data.project.id;
  const in3 = new Date(Date.now() + 3 * 86400000).toISOString();
  await P(erin, "POST", "/api/projects", { action: "task", project_id: solo, title: "in-3-days", assigned_user_id: erin.id, due_at: in3 });
  const titles = async (q) => (await P(erin, "GET", `/api/projects?action=due&days=${q}`)).data;
  const zero = await titles(0);
  assert.equal(zero.days, 0);
  assert.ok(!zero.tasks.some((t) => t.title === "in-3-days"));
  assert.ok((await titles(7)).tasks.some((t) => t.title === "in-3-days"));
  assert.equal((await titles(9999)).days, 365);
  assert.equal((await titles(-5)).days, 0);
  assert.equal((await titles("abc")).days, 7);
});

await check("task delete requires active non-viewer membership (assignee-only access is not enough)", async () => {
  const mkTask = async (title, creator = erin) => (await P(creator, "POST", "/api/projects", { action: "task", project_id: rp, title })).data.id;
  const exists = (id) => Boolean(db.raw.prepare("SELECT 1 FROM project_tasks WHERE id = ?").get(id));
  // Non-member who is still recorded as assignee.
  const t1 = await mkTask("ghost-assigned");
  db.raw.prepare("UPDATE project_tasks SET assigned_user_id = ? WHERE id = ?").run(mallory.id, t1);
  assert.equal((await P(mallory, "DELETE", `/api/projects?task_id=${t1}`)).status, 404);
  assert.ok(exists(t1));
  // Viewer who is recorded as assignee.
  const t2 = await mkTask("viewer-assigned");
  db.raw.prepare("UPDATE project_tasks SET assigned_user_id = ? WHERE id = ?").run(vic.id, t2);
  assert.equal((await P(vic, "DELETE", `/api/projects?task_id=${t2}`)).status, 404);
  assert.ok(exists(t2));
  // Removed member who is still the assignee.
  const t3 = await mkTask("removed-assigned");
  db.raw.prepare("UPDATE project_tasks SET assigned_user_id = ? WHERE id = ?").run(bob.id, t3);
  assert.equal((await P(bob, "DELETE", `/api/projects?task_id=${t3}`)).status, 404);
  assert.ok(exists(t3));
  // Legitimate paths still work: manager, active-member assignee, active-member creator.
  assert.equal((await P(fay, "DELETE", `/api/projects?task_id=${t1}`)).status, 200);
  const memberUser = await makeUser("gus@example.com", "Gus");
  await addTo(erin, rp, memberUser, "member");
  const t4 = await mkTask("member-assigned");
  db.raw.prepare("UPDATE project_tasks SET assigned_user_id = ? WHERE id = ?").run(memberUser.id, t4);
  assert.equal((await P(memberUser, "DELETE", `/api/projects?task_id=${t4}`)).status, 200);
  const t5 = await mkTask("member-created", memberUser);
  assert.equal((await P(memberUser, "DELETE", `/api/projects?task_id=${t5}`)).status, 200);
  const t6 = await mkTask("someone-elses");
  assert.equal((await P(memberUser, "DELETE", `/api/projects?task_id=${t6}`)).status, 404);
});

await check("a comment cannot reference a task from another project", async () => {
  const other = (await P(alice, "POST", "/api/projects", { name: "Other customer project" })).data.project.id;
  const foreign = (await P(alice, "POST", "/api/projects", { action: "task", project_id: other, title: "foreign" })).data.id;
  const r = await P(erin, "POST", "/api/projects", { action: "comment", project_id: rp, task_id: foreign, body: "cross-project" });
  assert.equal(r.status, 400);
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM project_comments WHERE body = 'cross-project'").get().n, 0);
  const own = (await P(erin, "POST", "/api/projects", { action: "task", project_id: rp, title: "own" })).data.id;
  assert.equal((await P(erin, "POST", "/api/projects", { action: "comment", project_id: rp, task_id: own, body: "ok" })).status, 201);
});

await check("removing a member audits the exact task ids that were unassigned", async () => {
  const proj = (await P(erin, "POST", "/api/projects", { name: "Audit removal" })).data.project.id;
  const gone = await makeUser("hal@example.com", "Hal");
  const goneMember = await addTo(erin, proj, gone, "member");
  const ids = [];
  for (const title of ["a", "b"]) {
    ids.push((await P(erin, "POST", "/api/projects", { action: "task", project_id: proj, title, assigned_user_id: gone.id })).data.id);
  }
  assert.equal((await P(erin, "PATCH", "/api/projects", { action: "member_remove", project_id: proj, member_id: goneMember })).status, 200);
  const row = db.raw.prepare("SELECT meta_json FROM audit_logs WHERE action = 'project.member_remove' AND resource_id = ?").get(proj);
  const meta = JSON.parse(row.meta_json);
  assert.deepEqual([...meta.unassigned_task_ids].sort(), [...ids].sort());
  assert.equal(meta.user_id, gone.id);
});

await check("project delete is all-or-nothing: an injected failure leaves the project intact", async () => {
  const proj = (await P(erin, "POST", "/api/projects", { name: "Atomic" })).data.project.id;
  await P(erin, "POST", "/api/projects", { action: "task", project_id: proj, title: "t" });
  await P(erin, "POST", "/api/projects", { action: "comment", project_id: proj, body: "c" });
  await P(erin, "POST", "/api/projects", { action: "message", project_id: proj, body: "m" });
  db.raw.prepare("INSERT INTO files (id,user_id,project_id,name,size,r2_key,created_at,updated_at) VALUES ('f-atomic',?,?,'z.txt',1,'k2',?,?)").run(erin.id, proj, nowIso(), nowIso());
  const count = (table) => db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE project_id = ?`).get(proj).n;
  db.failSql = /DELETE FROM projects WHERE/;
  let status = null;
  try {
    status = (await P(erin, "DELETE", `/api/projects?id=${proj}`)).status;
  } catch {
    status = "threw";
  } finally {
    db.failSql = null;
  }
  assert.notEqual(status, 200);
  assert.equal(count("project_tasks"), 1, "tasks kept");
  assert.equal(count("project_comments"), 1, "comments kept");
  assert.equal(count("project_messages"), 1, "messages kept");
  assert.equal(count("project_members"), 1, "members kept");
  assert.equal(count("files"), 1, "file still attached");
  assert.equal((await P(erin, "DELETE", `/api/projects?id=${proj}`)).status, 200, "delete works once the fault clears");
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM projects WHERE id = ?").get(proj).n, 0);
});

console.log("\n=== second review round: XSS, due dates, ids, atomicity ===");

// ---- 1. stored XSS: every dashboard renderer must escape server text -----------------------------
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const loadEsc = () => {
  const sandbox = { window: {}, document: { addEventListener() {} }, location: { pathname: "/" } };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, "assets/app.js"), "utf8"), sandbox);
  return sandbox.window.AmberOne?.esc;
};
await check("AmberOne.esc escapes markup for text and attribute contexts (and tolerates null)", async () => {
  const esc = loadEsc();
  assert.equal(typeof esc, "function", "assets/app.js must export AmberOne.esc");
  const payload = `<img src=x onerror=alert(document.domain)> "q" 'a' & </script>`;
  const out = esc(payload);
  assert.ok(!/[<>"']/.test(out), `unescaped characters left in: ${out}`);
  assert.equal(esc(null), "");
  assert.equal(esc(undefined), "");
  assert.equal(esc(0), "0");
  assert.equal(esc("a&b"), "a&amp;b");
});

// Dashboard pages not scanned: none. (calendar.html is covered; see also the render probe below.)
const XSS_SCAN_EXCLUDED = new Set();
const listHtml = (dir) =>
  fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? listHtml(path.join(dir, e.name)) : e.name.endsWith(".html") ? [path.join(dir, e.name)] : [],
  );
/** Parse the template literal that starts at src[i] === "`". Returns { end, text (static parts), exprs[] }. */
function parseTemplate(src, i) {
  let j = i + 1;
  let text = "";
  const exprs = [];
  while (j < src.length) {
    const c = src[j];
    if (c === "\\") { text += src.slice(j, j + 2); j += 2; continue; }
    if (c === "`") return { end: j + 1, text, exprs };
    if (c === "$" && src[j + 1] === "{") {
      let depth = 1;
      let k = j + 2;
      const start = k;
      while (k < src.length && depth > 0) {
        const d = src[k];
        if (d === "`") { k = parseTemplate(src, k).end; continue; }
        if (d === '"' || d === "'") {
          k++;
          while (k < src.length && src[k] !== d) k += src[k] === "\\" ? 2 : 1;
          k++;
          continue;
        }
        if (d === "{") depth++;
        else if (d === "}") depth--;
        k++;
      }
      exprs.push(src.slice(start, k - 1));
      j = k;
      continue;
    }
    text += c;
    j++;
  }
  return { end: j, text, exprs };
}
function* templates(src) {
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === "`") {
      const t = parseTemplate(src, i);
      yield t;
      // nested templates inside ${} are visited too
      for (const e of t.exprs) yield* templates(e);
      i = t.end;
      continue;
    }
    if (c === '"' || c === "'") {
      i++;
      while (i < src.length && src[i] !== c && src[i] !== "\n") i += src[i] === "\\" ? 2 : 1;
      i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "/" && src[i - 1] !== ":") { while (i < src.length && src[i] !== "\n") i++; continue; }
    i++;
  }
}
/** Remove esc(...) calls and nested template literals, leaving only what is interpolated raw. */
function rawPart(expr) {
  let out = expr;
  for (;;) {
    const m = /(?:AmberOne\.)?\besc\(/.exec(out);
    if (!m) break;
    let depth = 1;
    let k = m.index + m[0].length;
    while (k < out.length && depth > 0) { if (out[k] === "(") depth++; else if (out[k] === ")") depth--; k++; }
    out = out.slice(0, m.index) + out.slice(k);
  }
  for (let m; (m = out.indexOf("`")) >= 0; ) out = out.slice(0, m) + out.slice(parseTemplate(out, m).end);
  return out;
}
const SAFE_MEMBERS = new Set(["length", "toLocaleString", "toLocaleDateString", "toLocaleTimeString", "toString", "toFixed", "round", "min", "max", "trim", "join", "entries", "keys", "values"]);
/** Index of the paren/bracket/brace/quote-aware top-level occurrence of `ch` in text (skipping `?.` and `??`), or -1. */
function topLevel(text, ch) {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'") { i++; while (i < text.length && text[i] !== c) i += text[i] === "\\" ? 2 : 1; continue; }
    if (c === "`") { i = parseTemplate(text, i).end - 1; continue; }
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (depth === 0 && c === ch) {
      if (ch === "?" && (text[i + 1] === "." || text[i + 1] === "?" || text[i - 1] === "?")) continue;
      return i;
    }
  }
  return -1;
}
/** The pieces of an interpolation expression that end up in the output: ternary conditions and .map receivers are not output. */
function outputParts(expr) {
  const text = expr.trim();
  const q = topLevel(text, "?");
  if (q >= 0) {
    const rest = text.slice(q + 1);
    const colon = topLevel(rest, ":");
    return colon < 0 ? outputParts(rest) : [...outputParts(rest.slice(0, colon)), ...outputParts(rest.slice(colon + 1))];
  }
  const m = /\.map\(/.exec(text);
  if (m) {
    let depth = 1;
    let k = m.index + m[0].length;
    while (k < text.length && depth > 0) { if (text[k] === "(") depth++; else if (text[k] === ")") depth--; k++; }
    // The callback's templates are scanned on their own; a bare-expression body is output directly. A block body
    // can only output through the templates it returns.
    const callback = text.slice(m.index + m[0].length, k - 1);
    const arrow = callback.indexOf("=>");
    const body = arrow < 0 ? "" : callback.slice(arrow + 2).trim();
    return body && !body.startsWith("{") ? outputParts(body) : [];
  }
  return [text];
}
function rawPropertyReads(expr) {
  const found = [];
  for (const part of outputParts(expr)) {
    const clean = rawPart(part)
      .replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""')
      .replace(/new Date\([^()]*\)/g, "")
      .replace(/\bfmt(?:Time|Clock)\([^()]*\)/g, "") // date formatters: output is a locale date string
      .replace(/[\w$.?\[\]]+\.length\b/g, ""); // counts
    for (const m of clean.matchAll(/[A-Za-z_$\)\]]\??\.([A-Za-z_$][\w$]*)/g)) if (!SAFE_MEMBERS.has(m[1])) found.push(m[1]);
  }
  return found;
}
const pageScripts = (html) => [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
function scriptFindings(file, script) {
  const out = [];
  for (const t of templates(script)) {
    if (!/<[a-zA-Z]/.test(t.text)) continue; // not HTML (textContent / banner text)
    for (const expr of t.exprs) {
      const reads = rawPropertyReads(expr);
      if (reads.length) out.push(`${file}: raw \${${expr.trim().slice(0, 70)}} reads .${reads.join(", .")}`);
    }
    if (/\.replace\(\s*\/</g.test(t.exprs.join("\n"))) out.push(`${file}: partial .replace(/</g) escaping (breaks in attributes)`);
  }
  out.push(...sinkFindings(file, script));
  return out;
}
const xssFindings = (file, html) => pageScripts(html).flatMap((script) => scriptFindings(file, script));
/** Split text at top-level occurrences of `ch` (quote/template/bracket aware). */
function splitTopLevel(text, ch) {
  const parts = [];
  let depth = 0;
  let last = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'") { i++; while (i < text.length && text[i] !== c) i += text[i] === "\\" ? 2 : 1; continue; }
    if (c === "`") { i = parseTemplate(text, i).end - 1; continue; }
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (depth === 0 && c === ch && !(ch === "+" && (text[i + 1] === "+" || text[i - 1] === "+"))) { parts.push(text.slice(last, i)); last = i + 1; }
  }
  parts.push(text.slice(last));
  return parts.map((x) => x.trim()).filter(Boolean);
}
/** The expression text that starts at src[i], up to a top-level ; or newline-terminated statement end (continues across lines while brackets are open or the line ends in an operator). */
function readStatement(src, i) {
  let depth = 0;
  let k = i;
  for (; k < src.length; k++) {
    const c = src[k];
    if (c === '"' || c === "'") { k++; while (k < src.length && src[k] !== c) k += src[k] === "\\" ? 2 : 1; continue; }
    if (c === "`") { k = parseTemplate(src, k).end - 1; continue; }
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) { if (depth === 0) break; depth--; }
    else if (depth === 0 && c === ";") break;
    else if (depth === 0 && c === "\n") {
      const before = src.slice(i, k).trimEnd();
      const after = src.slice(k).trimStart();
      if (!/[+?:,&|=]$/.test(before) && !/^[+?:&|.]/.test(after)) break;
    }
  }
  return src.slice(i, k).trim();
}
/**
 * HTML sinks that are not a plain template literal: `innerHTML +=`, `innerHTML = a + b`, `outerHTML =`,
 * insertAdjacentHTML(pos, html) and document.write(html). Every concatenated operand must be a string literal,
 * a template literal (scanned on its own), an esc(...) call, or free of raw property reads; a bare identifier
 * joined to markup is flagged because it may hold server text.
 */
function sinkFindings(file, src) {
  const out = [];
  const operandFindings = (sink, expr, concatenated) => {
    for (const operand of splitTopLevel(expr, "+")) {
      if (/^(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')$/.test(operand)) continue;
      const reads = rawPropertyReads(operand);
      if (reads.length) out.push(`${file}: ${sink} concatenates raw .${reads.join(", .")} (${operand.slice(0, 50)})`);
      else if (concatenated && /^[A-Za-z_$][\w$]*$/.test(operand)) out.push(`${file}: ${sink} concatenates bare identifier ${operand}`);
    }
  };
  for (let m, re = /\.(?:inner|outer)HTML\s*(\+?=)(?!=)/g; (m = re.exec(src)); ) {
    const expr = readStatement(src, m.index + m[0].length);
    const operands = splitTopLevel(expr, "+");
    if (m[1] === "+=" || operands.length > 1) operandFindings(`${m[0].trim()}`, expr, true);
  }
  for (let m, re = /\binsertAdjacentHTML\(|\bdocument\.write(?:ln)?\(/g; (m = re.exec(src)); ) {
    // The call's argument text (up to its closing paren); insertAdjacentHTML(position, HTML) takes its HTML from the 2nd argument.
    let depth = 0;
    let k = m.index + m[0].length;
    const start = k;
    for (; k < src.length; k++) {
      const c = src[k];
      if (c === '"' || c === "'") { k++; while (k < src.length && src[k] !== c) k += src[k] === "\\" ? 2 : 1; continue; }
      if (c === "`") { k = parseTemplate(src, k).end - 1; continue; }
      if ("([{".includes(c)) depth++;
      else if (")]}".includes(c)) { if (depth === 0) break; depth--; }
    }
    const args = splitTopLevel(src.slice(start, k), ",");
    const html = m[0].startsWith("insertAdjacentHTML") ? args.slice(1).join(",") : args.join(",");
    operandFindings(m[0].replace("(", ""), html, false);
  }
  return out;
}
await check("the scanner itself flags an unescaped interpolation (self-test)", async () => {
  assert.equal(xssFindings("x", "<script>el.innerHTML = `<b>${n.title}</b>`;</script>").length, 1);
  assert.equal(xssFindings("x", "<script>el.innerHTML = `<b>${AmberOne.esc(n.title)}</b>`;</script>").length, 0);
  assert.equal(xssFindings("x", "<script>el.innerHTML = `<b>${list.map((n) => `<i>${n.body}</i>`).join('')}</b>`;</script>").length, 1);
  assert.ok(xssFindings("x", "<script>el.innerHTML = `<b>${String(n.body).replace(/</g, '&lt;')}</b>`;</script>").length > 0);
  assert.equal(xssFindings("x", "<script>el.textContent = `Hi ${user.name}`;</script>").length, 0);
});
await check("the scanner flags string-concatenation sinks, insertAdjacentHTML and document.write (self-test)", async () => {
  const bad = [
    "el.innerHTML += '<li>' + n.title + '</li>';",
    "el.innerHTML = '<li>' + n.title + '</li>';",
    "el.innerHTML = '<b>' + name;",
    "el.innerHTML += name;",
    "el.innerHTML = '<ul>' + items.map((n) => '<li>' + n.title + '</li>').join('') + '</ul>';",
    "el.insertAdjacentHTML('beforeend', n.title);",
    "el.insertAdjacentHTML('beforeend', '<i>' + n.title + '</i>');",
    "document.write('<p>' + AmberOne.qs('name') + '</p>');",
    "document.write(data.html);",
    "el.outerHTML = '<div>' + n.title + '</div>';",
    "el.innerHTML = `<b>${n.title}</b>`;",
  ];
  for (const code of bad) assert.ok(xssFindings("x", `<script>${code}</script>`).length > 0, `scanner missed: ${code}`);
  const good = [
    "el.innerHTML = '<li>' + AmberOne.esc(n.title) + '</li>';",
    "el.innerHTML += '<li>' + esc(n.title) + '</li>';",
    "el.innerHTML = '<option value=\"\">None</option>' + list.map((m) => `<option>${esc(m.name)}</option>`).join('');",
    "el.insertAdjacentHTML('beforeend', list.map((t) => `<option>${esc(t.name)}</option>`).join(''));",
    "el.insertAdjacentHTML('beforeend', '<hr>');",
    "el.innerHTML = '';",
    "el.innerHTML = rows.join('');",
    "document.write('<p>static</p>');",
  ];
  for (const code of good) assert.deepEqual(xssFindings("x", `<script>${code}</script>`), [], `scanner false positive: ${code}`);
});
const rootHtml = () => fs.readdirSync(ROOT).filter((f) => f.endsWith(".html"));
const assetScripts = () => fs.readdirSync(path.join(ROOT, "assets")).filter((f) => f.endsWith(".js")).map((f) => `assets/${f}`);
await check("no page or shared script renders server text into HTML without AmberOne.esc (dashboard, login/signup/public pages, assets/*.js, concatenation sinks)", async () => {
  const pages = [...rootHtml(), ...listHtml("dashboard").map((f) => f.split(path.sep).join("/"))].filter((f) => !XSS_SCAN_EXCLUDED.has(f));
  assert.ok(pages.length > 30, "scan should cover the root pages and the dashboard pages");
  assert.ok(pages.includes("login.html") && pages.includes("signup.html") && pages.includes("forgot-password.html"), "login/signup/forgot-password are scanned");
  const findings = [];
  let templatesSeen = 0;
  for (const f of pages) {
    const html = fs.readFileSync(path.join(ROOT, f), "utf8");
    findings.push(...xssFindings(f, html));
    for (const sc of pageScripts(html)) for (const t of templates(sc)) if (/<[a-zA-Z]/.test(t.text)) templatesSeen++;
    if (/innerHTML|insertAdjacentHTML/.test(pageScripts(html).join("\n"))) assert.ok(/assets\/app\.js/.test(html), `${f} renders HTML but does not load assets/app.js (AmberOne.esc)`);
  }
  const scripts = assetScripts();
  assert.ok(scripts.includes("assets/app.js") && scripts.includes("assets/dash-chrome.js"), "assets/*.js are scanned");
  for (const f of scripts) {
    const src = fs.readFileSync(path.join(ROOT, f), "utf8");
    findings.push(...scriptFindings(f, src));
    for (const t of templates(src)) if (/<[a-zA-Z]/.test(t.text)) templatesSeen++;
  }
  assert.ok(templatesSeen > 60, `scanner saw only ${templatesSeen} HTML templates; the parser is not reading the pages`);
  assert.deepEqual(findings, [], `unescaped interpolations:\n${findings.join("\n")}`);
});
await check("calendar page renders hostile event text and errors inert (render probe)", async () => {
  const html = fs.readFileSync(path.join(ROOT, "dashboard/calendar.html"), "utf8");
  const script = pageScripts(html).find((x) => /loadEvents/.test(x));
  assert.ok(script, "calendar page script found");
  const evil = "<img src=x onerror=1>";
  const nodes = {};
  const el = (id) => (nodes[id] ??= { id, value: "", innerHTML: "", textContent: "", hidden: false, checked: false, dataset: {}, focus() {}, reset() {} });
  const events = [{ id: `7"><img src=x onerror=1>`, user_id: "u1", title: evil, description: evil, location: evil, attendees: JSON.stringify([{ name: evil }]), recurrence: evil, starts_at: "2026-12-25T10:00:00.000Z", visibility: "shared" }];
  const run = async (apiResult) => {
    const sandbox = {
      document: { getElementById: el, querySelectorAll: () => [] },
      AmberOne: { esc: loadEsc(), requireAuth: async () => ({ id: "u1" }), api: async () => apiResult, showBanner() {} },
      console, Date, JSON, String, Number, Boolean, Array, encodeURIComponent,
    };
    vm.runInNewContext(`(function(){ ${script} })()`, sandbox);
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    return nodes["events-list"].innerHTML;
  };
  const list = await run({ res: { ok: true }, data: { events } });
  assert.ok(list.includes("&lt;img src=x onerror=1&gt;"), "title text is shown escaped");
  assert.ok(!list.includes(evil), `raw markup reached innerHTML: ${list}`);
  assert.ok(!/<img/i.test(list), "no <img element is created");
  const attrs = [...list.matchAll(/data-(?:edit|delete)="([^"]*)"/g)].map((m) => m[1]);
  assert.equal(attrs.length, 2, "edit and delete attributes stay well-formed (no attribute breakout)");
  assert.ok(attrs.every((v) => !/[<>]/.test(v)), "attribute values hold no raw angle brackets");
  const err = await run({ res: { ok: false }, data: { error: evil } });
  assert.ok(!/<img/i.test(err) && err.includes("&lt;img"), `error text rendered inert: ${err}`);
});
await check("notifications and dashboard home escape notification title and body", async () => {
  for (const f of ["dashboard/notifications.html", "dashboard/index.html"]) {
    const html = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert.ok(/esc\(n\.title\)/.test(html), `${f} escapes n.title`);
    assert.ok(/esc\(n\.body/.test(html), `${f} escapes n.body`);
  }
});

// ---- 2. due dates: strict writes, JS-computed ranges over legacy rows ---------------------------
await check("parseWhen accepts only ISO-8601 date / date-time shapes", async () => {
  for (const bad of ["5", "task 5", "2026", "Dec 1 2099", "12/25/2030", "2026-1-5", "", "soon", "2026-02-31", "2026-12-23T25:00:00Z"]) {
    if (bad === "") { assert.deepEqual(parseWhen(bad), { ok: true, value: null }); continue; }
    assert.equal(parseWhen(bad).ok, false, `rejects ${bad}`);
  }
  assert.deepEqual(parseWhen("2026-12-23"), { ok: true, value: "2026-12-23" });
  assert.deepEqual(parseWhen("2026-12-23T23:09:02+14:00"), { ok: true, value: "2026-12-23T09:09:02.000Z" });
  assert.deepEqual(parseWhen("2026-12-23 23:00:00"), { ok: true, value: "2026-12-23T23:00:00.000Z" });
});
{
  const gus = await makeUser("gus2@example.com", "Gus2");
  const gp = (await P(gus, "POST", "/api/projects", { name: "Legacy dues" })).data.project.id;
  const day = 86400000;
  const now = Date.now();
  const at = (ms) => new Date(now + ms);
  const mdY = (d) => `${String(d.getUTCMonth() + 1).padStart(2, "0")}/${String(d.getUTCDate()).padStart(2, "0")}/${d.getUTCFullYear()}`;
  const monDY = (d) => d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
  const sqlStamp = (d) => d.toISOString().slice(0, 19).replace("T", " ");
  const rows = [
    ["legacy-mon-d-y-past", monDY(at(-3 * day))], // "Dec 20, 2026": text, sorts after every ISO string in SQL
    ["legacy-sql-stamp", sqlStamp(at(2 * day))], // "2026-12-23 23:00:00": space, not T
    ["offset-plus14", at(4 * day).toISOString().slice(0, 19) + "+14:00"],
    ["iso", at(1 * day).toISOString()],
    ["date-only", at(5 * day).toISOString().slice(0, 10)],
    ["legacy-slash-far", mdY(at(30 * day))],
    ["garbage", "whenever"],
  ];
  for (const [title, due] of rows) {
    const t = await P(gus, "POST", "/api/projects", { action: "task", project_id: gp, title, assigned_user_id: gus.id });
    assert.equal(t.status, 201);
    db.raw.prepare("UPDATE project_tasks SET due_at = ? WHERE id = ?").run(due, t.data.id);
  }
  await check("action=due reads legacy due formats in JS: right window, earliest first, bad rows surfaced", async () => {
    const r = await P(gus, "GET", "/api/projects?action=due&days=7");
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.tasks.map((t) => t.title), ["legacy-mon-d-y-past", "iso", "legacy-sql-stamp", "offset-plus14", "date-only"]);
    assert.equal(r.data.tasks[0].overdue, true);
    assert.ok(r.data.tasks.slice(1).every((t) => t.overdue === false));
    assert.deepEqual(r.data.needs_valid_due.map((t) => t.title), ["garbage"], "unreadable due dates are listed, not dropped");
    assert.equal(r.data.needs_valid_due[0].needs_valid_due, true);
    assert.ok(!r.data.tasks.some((t) => t.title === "garbage"));
    const wide = await P(gus, "GET", "/api/projects?action=due&days=60");
    assert.ok(wide.data.tasks.some((t) => t.title === "legacy-slash-far"), "MM/DD/YYYY is read as a date");
    assert.equal(wide.data.tasks.at(-1).title, "legacy-slash-far");
    const narrow = await P(gus, "GET", "/api/projects?action=due&days=0");
    assert.deepEqual(narrow.data.tasks.map((t) => t.title), ["legacy-mon-d-y-past"]);
  });
  await check("the daily briefing uses the same JS due rule and lists tasks that need a valid due date", async () => {
    const ctx = await gatherBriefingContext(db, { id: gus.id, name: "Gus" }, { mode: "morning", timeZone: "UTC", dayKey: "2026-12-22", weather: null });
    assert.deepEqual(ctx.projectTasks.map((t) => t.title), ["legacy-mon-d-y-past", "iso", "legacy-sql-stamp"]);
    assert.deepEqual(ctx.projectTasksNeedingDate.map((t) => t.title), ["garbage"]);
  });
}

// ---- 3. non-primitive ids are a 400, never a 500 --------------------------------------------------
await check("object/array/boolean ids are rejected with 400 on every action (numbers are just unknown ids)", async () => {
  const bads = [{}, [], true, { $ne: 1 }];
  const attempts = [
    ["POST", { action: "task", title: "x", project_id: rp }, "assigned_user_id"],
    ["POST", { action: "task", title: "x" }, "project_id"],
    ["POST", { action: "create", name: "x" }, "team_id"],
    ["PATCH", { action: "invite", email: "q@example.com" }, "project_id"],
    ["PATCH", { action: "invite_team" }, "project_id"],
    ["PATCH", { action: "update", name: "n" }, "id"],
    ["PATCH", { action: "update", name: "n" }, "project_id"],
    ["PATCH", { action: "task_update", title: "n" }, "task_id"],
    ["PATCH", { action: "member_remove", project_id: rp }, "member_id"],
    ["PATCH", { action: "member_role", project_id: rp, role: "member" }, "member_id"],
    ["PATCH", { action: "accept" }, "member_id"],
    ["POST", { action: "comment", body: "x" }, "project_id"],
    ["POST", { action: "message", body: "x" }, "project_id"],
  ];
  for (const [method, base, field] of attempts) {
    for (const bad of bads) {
      const r = await P(erin, method, "/api/projects", { ...base, [field]: bad });
      assert.equal(r.status, 400, `${base.action}.${field}=${JSON.stringify(bad)} -> ${r.status}`);
    }
  }
  assert.equal((await P(erin, "POST", "/api/projects", { action: "task", project_id: 424242, title: "x" })).status, 404, "number id is a clean not-found");
  assert.equal((await P(erin, "POST", "/api/projects", { action: "task", project_id: rp, title: "x", assigned_user_id: 7 })).status, 400, "unknown assignee");
  assert.equal((await T(erin, "PATCH", "/api/teams", { action: "invite", team_id: {}, email: "z@example.com" })).status, 400);
});

// ---- 4. member removal is one transaction ---------------------------------------------------------
await check("member_remove is atomic: a failing audit row rolls back the removal and the unassignment", async () => {
  const proj = (await P(erin, "POST", "/api/projects", { name: "Atomic removal" })).data.project.id;
  const mate = await makeUser("mate@example.com", "Mate");
  await addTo(erin, proj, mate, "member");
  const memberRow = db.raw.prepare("SELECT id FROM project_members WHERE project_id = ? AND user_id = ?").get(proj, mate.id).id;
  const t = await P(erin, "POST", "/api/projects", { action: "task", project_id: proj, title: "owned", assigned_user_id: mate.id });
  db.failSql = /INSERT INTO audit_logs/;
  let status;
  try {
    status = (await P(erin, "PATCH", "/api/projects", { action: "member_remove", project_id: proj, member_id: memberRow })).status;
  } catch {
    status = "threw";
  } finally {
    db.failSql = null;
  }
  assert.notEqual(status, 200);
  assert.equal(db.raw.prepare("SELECT status FROM project_members WHERE id = ?").get(memberRow).status, "active", "member still active");
  assert.equal(db.raw.prepare("SELECT assigned_user_id FROM project_tasks WHERE id = ?").get(t.data.id).assigned_user_id, mate.id, "task still assigned");
  assert.equal((await P(erin, "PATCH", "/api/projects", { action: "member_remove", project_id: proj, member_id: memberRow })).status, 200);
  assert.equal(db.raw.prepare("SELECT status FROM project_members WHERE id = ?").get(memberRow).status, "removed");
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'project.member_remove' AND resource_id = ?").get(proj).n, 1);
});

// ---- 5. task-delete creator right does not depend on an audit row ---------------------------------
await check("the creator may delete their own task via created_by even with no audit row; legacy rows fall back to the audit row", async () => {
  const proj = (await P(erin, "POST", "/api/projects", { name: "Creator right" })).data.project.id;
  const maker = await makeUser("maker@example.com", "Maker");
  const other = await makeUser("other@example.com", "Other");
  await addTo(erin, proj, maker, "member");
  await addTo(erin, proj, other, "member");
  const mkTask = async (title) => (await P(maker, "POST", "/api/projects", { action: "task", project_id: proj, title })).data.id;
  const col = (id) => db.raw.prepare("SELECT created_by FROM project_tasks WHERE id = ?").get(id).created_by;
  const exists = (id) => Boolean(db.raw.prepare("SELECT 1 FROM project_tasks WHERE id = ?").get(id));
  // created_by is set on create and survives losing the audit trail.
  const t1 = await mkTask("mine");
  assert.equal(col(t1), maker.id);
  db.raw.prepare("DELETE FROM audit_logs WHERE resource_id = ?").run(proj);
  assert.equal((await P(other, "DELETE", `/api/projects?task_id=${t1}`)).status, 404, "another plain member cannot delete it");
  assert.equal((await P(maker, "DELETE", `/api/projects?task_id=${t1}`)).status, 200);
  assert.equal(exists(t1), false);
  // Legacy row (no created_by): the audit row still grants the right; without it, no.
  const t2 = await mkTask("legacy-with-audit");
  db.raw.prepare("UPDATE project_tasks SET created_by = NULL WHERE id = ?").run(t2);
  assert.equal((await P(maker, "DELETE", `/api/projects?task_id=${t2}`)).status, 200);
  const t3 = await mkTask("legacy-no-audit");
  db.raw.prepare("UPDATE project_tasks SET created_by = NULL WHERE id = ?").run(t3);
  db.raw.prepare("DELETE FROM audit_logs WHERE resource_id = ?").run(proj);
  assert.equal((await P(maker, "DELETE", `/api/projects?task_id=${t3}`)).status, 404);
  assert.equal(exists(t3), true);
  // created_by naming someone else is not the caller's right.
  const t4 = await mkTask("someone-elses");
  db.raw.prepare("UPDATE project_tasks SET created_by = ? WHERE id = ?").run(other.id, t4);
  assert.equal((await P(maker, "DELETE", `/api/projects?task_id=${t4}`)).status, 404);
});
await check("ensureSchema adds created_by to a project_tasks table that predates it", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  assert.ok(db.raw.prepare("PRAGMA table_info(project_tasks)").all().some((c) => c.name === "created_by"));
  assert.match(fs.readFileSync(path.join(ROOT, "schema.sql"), "utf8"), /CREATE TABLE IF NOT EXISTS project_tasks \([^;]*created_by TEXT/);
  assert.ok(DatabaseSync);
});

// ---- 6. invite_team stays inside the subrequest budget -------------------------------------------
await check("invite_team batches: 120 people take a handful of D1 calls, not hundreds", async () => {
  const lead = await makeUser("lead@example.com", "Lead");
  const bigTeam = (await T(lead, "POST", "/api/teams", { name: "Big" })).data.id;
  const N = 120;
  const t = nowIso();
  for (let i = 0; i < N; i++) {
    const uidv = uid("user");
    const email = `bulk${i}@example.com`;
    db.raw.prepare("INSERT INTO users (id,email,name,password_hash,password_salt,email_verified_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)").run(uidv, email, `B${i}`, "x", "y", t, t, t);
    db.raw.prepare("INSERT INTO team_members (id,team_id,user_id,role,invited_email,status,created_at) VALUES (?,?,?,?,?,?,?)").run(uid("tm"), bigTeam, uidv, "member", email, "active", t);
  }
  const bp = (await P(lead, "POST", "/api/projects", { name: "Bulk project", team_id: bigTeam })).data.project.id;
  // One of them was invited before and removed: it must be re-invited (UPDATE path), not skipped.
  db.raw.prepare("INSERT INTO project_members (id,project_id,user_id,role,invited_email,status,created_at) VALUES (?,?,?,?,?,?,?)").run(uid("pm"), bp, null, "member", "bulk3@example.com", "removed", t);
  db.raw.prepare("INSERT INTO project_members (id,project_id,user_id,role,invited_email,status,created_at) VALUES (?,?,?,?,?,?,?)").run(uid("pm"), bp, null, "member", "bulk4@example.com", "pending", t);
  const before = db.calls;
  const r = await P(lead, "PATCH", "/api/projects", { action: "invite_team", project_id: bp });
  const used = db.calls - before;
  assert.equal(r.status, 200);
  assert.deepEqual({ invited: r.data.invited, skipped: r.data.skipped }, { invited: N - 1, skipped: 1 });
  assert.ok(used <= 30, `invite_team used ${used} D1 calls for ${N} people (limit 30)`);
  const pendingCount = db.raw.prepare("SELECT COUNT(*) AS n FROM project_members WHERE project_id = ? AND status = 'pending'").get(bp).n;
  assert.equal(pendingCount, N, "everyone but the inviter is pending (bulk4 was already)");
  assert.equal(db.raw.prepare("SELECT status FROM project_members WHERE project_id = ? AND invited_email = 'bulk3@example.com'").get(bp).status, "pending");
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM notifications WHERE kind = 'invite' AND title = 'Project invite: Bulk project'").get().n, N - 1, "accounts are notified (bulk4 already invited, so skipped)");
  const again = await P(lead, "PATCH", "/api/projects", { action: "invite_team", project_id: bp });
  assert.deepEqual({ invited: again.data.invited, skipped: again.data.skipped }, { invited: 0, skipped: N });
});

// ---- 7. team invite without a role ----------------------------------------------------------------
await check("a team invite with no role stores 'member', not the string 'undefined'", async () => {
  const lead2 = await makeUser("lead2@example.com", "Lead2");
  const tm = (await T(lead2, "POST", "/api/teams", { name: "Roles" })).data.id;
  const inv = await T(lead2, "PATCH", "/api/teams", { action: "invite", team_id: tm, email: "norole@example.com" });
  assert.equal(inv.status, 200);
  assert.equal(db.raw.prepare("SELECT role FROM team_members WHERE id = ?").get(inv.data.id).role, "member");
  const inv2 = await T(lead2, "PATCH", "/api/teams", { action: "invite", team_id: tm, email: "badrole@example.com", role: "emperor" });
  assert.equal(db.raw.prepare("SELECT role FROM team_members WHERE id = ?").get(inv2.data.id).role, "member");
  const inv3 = await T(lead2, "PATCH", "/api/teams", { action: "invite", team_id: tm, email: "adm@example.com", role: "admin" });
  assert.equal(db.raw.prepare("SELECT role FROM team_members WHERE id = ?").get(inv3.data.id).role, "admin");
});

console.log("\n=== third review round: redirects, absent ids, text fields, due-date reads, emails ===");

// ---- 1. login redirect: ?next= must be a same-site path -----------------------------------------
const loadApp = (location) => {
  const sandbox = { document: { addEventListener() {} }, location, URL, URLSearchParams, console, fetch: async () => ({ ok: true, json: async () => ({}) }) };
  sandbox.window = sandbox;
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, "assets/app.js"), "utf8"), sandbox);
  return sandbox;
};
const makeLocation = (search, pathname = "/login") => ({ search, pathname, href: `https://amberone.test${pathname}${search}`, assign(u) { this.href = u; }, replace(u) { this.href = u; } });
async function submitLogin(search) {
  const html = fs.readFileSync(path.join(ROOT, "login.html"), "utf8");
  const script = pageScripts(html).find((x) => /login-form/.test(x));
  assert.ok(script, "login page script found");
  const loc = makeLocation(search);
  const form = {};
  const sandbox = loadApp(loc);
  sandbox.document = { addEventListener() {}, getElementById: (id) => (id === "login-form" ? form : { id, value: "x" }) };
  vm.runInNewContext(script, sandbox);
  await form.onsubmit({ preventDefault() {} });
  return loc.href;
}
await check("login: a hostile ?next= (javascript:, //host, /\\host, tab tricks, absolute URL) falls back to /dashboard/", async () => {
  const hostile = ["javascript:alert(document.domain)", "JaVaScRiPt:alert(1)", " javascript:alert(1)", "//evil.com", "//evil.com/dashboard/", "/\\evil.com", "\\\\evil.com", "/\t/evil.com", "/\n/evil.com", "/\r/evil.com", "https://evil.com", "http://evil.com/dashboard/", "data:text/html,<script>alert(1)</script>", "dashboard/", "evil.com", ""];
  for (const next of hostile) {
    assert.equal(await submitLogin(`?next=${encodeURIComponent(next)}`), "/dashboard/", `next=${JSON.stringify(next)}`);
  }
  assert.equal(await submitLogin(""), "/dashboard/");
});
await check("login: a same-site ?next= path is honoured", async () => {
  for (const next of ["/dashboard/projects", "/dashboard/projects?id=proj_1#tasks", "/dashboard/"]) {
    assert.equal(await submitLogin(`?next=${encodeURIComponent(next)}`), next);
  }
});
await check("AmberOne.safeUrl accepts same-site paths and https URLs only (server-supplied redirects)", async () => {
  const { AmberOne } = loadApp(makeLocation(""));
  assert.equal(typeof AmberOne.safeUrl, "function");
  assert.equal(AmberOne.safeUrl("/dashboard/billing"), "/dashboard/billing");
  assert.equal(AmberOne.safeUrl("https://checkout.stripe.com/c/pay/cs_test_1"), "https://checkout.stripe.com/c/pay/cs_test_1");
  for (const bad of ["javascript:alert(1)", "//evil.com", "http://evil.com", "data:text/html,x", "https://user:pw@evil.com/", "", null, undefined, {}, 5]) {
    assert.equal(AmberOne.safeUrl(bad), null, `rejects ${JSON.stringify(bad)}`);
  }
  assert.equal(AmberOne.safeHref("javascript:alert(1)"), "#");
  assert.equal(AmberOne.safeHref("/api/files?id=1"), "/api/files?id=1");
});

/** The text of the expression that starts at src[i] (up to a top-level ; newline , or unbalanced closer). */
function readExpr(src, i) {
  let depth = 0;
  let k = i;
  for (; k < src.length; k++) {
    const c = src[k];
    if (c === '"' || c === "'") { k++; while (k < src.length && src[k] !== c) k += src[k] === "\\" ? 2 : 1; continue; }
    if (c === "`") { k = parseTemplate(src, k).end - 1; continue; }
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) { if (depth === 0) break; depth--; }
    else if (depth === 0 && (c === ";" || c === "\n" || c === ",")) break;
  }
  return src.slice(i, k).trim();
}
/** Navigation sinks (location / href assignment, location.assign|replace, window.open) must take a literal site path or go through AmberOne.safeNext/safeUrl. */
function navSinkFindings(file, src) {
  const out = [];
  const re = /(?<!\b(?:const|let|var)\s)(?:\b(?:window\.|document\.)?location(?:\.href)?|\.href)\s*=(?![=>])|\blocation\.(?:assign|replace)\(|\bwindow\.open\(/g;
  for (let m; (m = re.exec(src)); ) {
    const rhs = readExpr(src, m.index + m[0].length);
    if (/^["'`]\/(?![\/\\])/.test(rhs)) continue;
    if (/\bsafe(?:Next|Url|Href)\(/.test(rhs)) continue;
    out.push(`${file}: ${m[0].trim()} ${rhs.slice(0, 60)}`);
  }
  return out;
}
await check("navigation sink scanner flags unvalidated query/server values (self-test)", async () => {
  assert.equal(navSinkFindings("x", "const next = AmberOne.qs('next'); location.href = next;").length, 1);
  assert.equal(navSinkFindings("x", "location.href = AmberOne.safeNext(AmberOne.qs('next'));").length, 0);
  assert.equal(navSinkFindings("x", "location.href = '/dashboard/';").length, 0);
  assert.equal(navSinkFindings("x", "location.assign('//evil.com');").length, 1);
  assert.equal(navSinkFindings("x", "a.href = data.resetUrl;").length, 1);
  assert.equal(navSinkFindings("x", "window.open(url);").length, 1);
  assert.equal(navSinkFindings("x", "const location = document.getElementById('location').value;").length, 0);
  assert.equal(navSinkFindings("x", "location.replace('/api/auth/beta-invite?token=' + encodeURIComponent(t));").length, 0);
});
await check("no javascript: / open-redirect value can reach location or href from query params or server responses (static)", async () => {
  const files = [...rootHtml(), ...listHtml("dashboard")];
  const assets = assetScripts();
  const findings = [];
  for (const f of [...files, ...assets]) {
    const src = fs.readFileSync(path.join(ROOT, f), "utf8");
    findings.push(...navSinkFindings(f, f.endsWith(".js") ? src : pageScripts(src).join("\n")));
  }
  assert.deepEqual(findings, [], `unvalidated navigation sinks:\n${findings.join("\n")}`);
});

// ---- 2. absent id fields are a 400, never an uncaught 500 -----------------------------------------
await check("absent ids are a 400 on every projects action and on teams invite/accept/reject/set_role/remove_member", async () => {
  const u = await makeUser("absent@example.com", "Absent");
  const pCases = [
    { action: "invite", email: "a@example.com" },
    { action: "invite_team" },
    { action: "accept" },
    { action: "reject" },
    { action: "member_role", role: "member" },
    { action: "member_remove" },
    { action: "update" },
    { action: "update", name: "n" },
    { action: "task", title: "t" },
    { action: "task_update" },
    { action: "task_update", title: "t" },
    { action: "comment", body: "b" },
    { action: "message", body: "b" },
  ];
  for (const b of pCases) {
    let r;
    try { r = await P(u, "PATCH", "/api/projects", b); } catch (e) { assert.fail(`projects ${JSON.stringify(b)} threw: ${e.message}`); }
    assert.equal(r.status, 400, `projects ${JSON.stringify(b)} -> ${r.status}`);
    for (const nullish of [null, ""]) {
      const key = b.action === "accept" || b.action === "reject" || b.action === "member_role" || b.action === "member_remove" ? "member_id" : b.action === "task_update" ? "task_id" : "project_id";
      const r2 = await P(u, "PATCH", "/api/projects", { ...b, [key]: nullish });
      assert.equal(r2.status, 400, `projects ${JSON.stringify(b)} with ${key}=${JSON.stringify(nullish)} -> ${r2.status}`);
    }
  }
  const tCases = [
    { action: "invite", email: "a@example.com" },
    { action: "invite" },
    { action: "accept" },
    { action: "reject" },
    { action: "set_role", role: "admin" },
    { action: "remove_member" },
  ];
  for (const b of tCases) {
    let r;
    try { r = await T(u, "PATCH", "/api/teams", b); } catch (e) { assert.fail(`teams ${JSON.stringify(b)} threw: ${e.message}`); }
    assert.equal(r.status, 400, `teams ${JSON.stringify(b)} -> ${r.status}`);
  }
  // A body that is not an object stays a clean 400 too.
  assert.equal((await P(u, "PATCH", "/api/projects", [])).status, 400);
  assert.equal((await T(u, "PATCH", "/api/teams", null)).status, 400);
});

// ---- 3. object/array/boolean description and body ------------------------------------------------
await check("non-string description/body is stored as null (never a 500) and over-long text is a 400", async () => {
  const u = await makeUser("textfields@example.com", "Text");
  const bads = [{}, [], true, { a: 1 }, [1, 2], 5];
  for (const bad of bads) {
    const label = JSON.stringify(bad);
    let r;
    try { r = await P(u, "POST", "/api/projects", { name: `Text ${label}`, description: bad }); } catch (e) { assert.fail(`create description=${label} threw: ${e.message}`); }
    assert.equal(r.status, 201, `create description=${label}`);
    assert.equal(r.data.project.description, null);
    const pid = r.data.project.id;
    assert.equal((await P(u, "PATCH", "/api/projects", { action: "update", id: pid, description: "keep me" })).status, 200);
    const up = await P(u, "PATCH", "/api/projects", { action: "update", id: pid, description: bad });
    assert.equal(up.status, 200, `update description=${label}`);
    assert.equal(up.data.project.description, null);
    const tk = await P(u, "POST", "/api/projects", { action: "task", project_id: pid, title: "t", body: bad });
    assert.equal(tk.status, 201, `task body=${label}`);
    assert.equal(db.raw.prepare("SELECT body FROM project_tasks WHERE id = ?").get(tk.data.id).body, null);
    const tk2 = await P(u, "POST", "/api/projects", { action: "task", project_id: pid, title: "t2", description: bad });
    assert.equal(tk2.status, 201, `task description=${label}`);
    const tu = await P(u, "PATCH", "/api/projects", { action: "task_update", task_id: tk.data.id, body: bad });
    assert.equal(tu.status, 200, `task_update body=${label}`);
    const tu2 = await P(u, "PATCH", "/api/projects", { action: "task_update", task_id: tk.data.id, description: bad });
    assert.equal(tu2.status, 200, `task_update description=${label}`);
    assert.equal(db.raw.prepare("SELECT body FROM project_tasks WHERE id = ?").get(tk.data.id).body, null);
  }
  const pid = (await P(u, "POST", "/api/projects", { name: "Limits", description: "x".repeat(10000) })).data.project?.id;
  assert.ok(pid, "a description at the limit is accepted");
  const tooLong = "x".repeat(10001);
  assert.equal((await P(u, "POST", "/api/projects", { name: "Too long", description: tooLong })).status, 400);
  assert.equal((await P(u, "PATCH", "/api/projects", { action: "update", id: pid, description: tooLong })).status, 400);
  assert.equal((await P(u, "POST", "/api/projects", { action: "task", project_id: pid, title: "t", body: tooLong })).status, 400);
  const t1 = (await P(u, "POST", "/api/projects", { action: "task", project_id: pid, title: "t" })).data.id;
  assert.equal((await P(u, "PATCH", "/api/projects", { action: "task_update", task_id: t1, body: tooLong })).status, 400);
});

// ---- 4. due lookups never truncate silently -------------------------------------------------------
{
  const day = 86400000;
  const insertTask = (project, userId, title, due) =>
    db.raw
      .prepare("INSERT INTO project_tasks (id, project_id, assigned_user_id, title, status, position, created_by, due_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .run(uid("ptask"), project, userId, title, "open", 0, userId, due, nowIso(), nowIso());
  const monDY = (d) => d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
  const trunc = await makeUser("trunc@example.com", "Trunc");
  const tp = (await P(trunc, "POST", "/api/projects", { name: "Many dues" })).data.project.id;
  for (let i = 0; i < 520; i++) insertTask(tp, trunc.id, `future-${i}`, new Date(Date.now() + (400 + i) * day).toISOString());
  insertTask(tp, trunc.id, "junk-whenever", "whenever");
  insertTask(tp, trunc.id, "junk-task5", "task 5");
  insertTask(tp, trunc.id, "legacy-overdue", monDY(new Date(Date.now() - 3 * day)));
  await check("520 far-future tasks cannot hide legacy junk rows or a legacy overdue row (and the response says whether it truncated)", async () => {
    const r = await P(trunc, "GET", "/api/projects?action=due&days=7");
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.tasks.map((t) => t.title), ["legacy-overdue"]);
    assert.deepEqual(r.data.needs_valid_due.map((t) => t.title).sort(), ["junk-task5", "junk-whenever"]);
    assert.equal(typeof r.data.truncated, "boolean", "truncated is always present");
    assert.equal(r.data.truncated, false, "nothing that could be due in this window was cut off");
  });
  const many = await makeUser("manydue@example.com", "Many");
  const mp = (await P(many, "POST", "/api/projects", { name: "Many soon" })).data.project.id;
  for (let i = 0; i < 520; i++) insertTask(mp, many.id, `soon-${String(i).padStart(3, "0")}`, new Date(Date.now() + 3600000 + i * 60000).toISOString());
  for (let i = 0; i < 25; i++) insertTask(mp, many.id, `junk-${i}`, `whenever ${i}`);
  await check("more due tasks than the caps: truncated is true for tasks and for needs_valid_due, earliest first", async () => {
    const r = await P(many, "GET", "/api/projects?action=due&days=7");
    assert.equal(r.data.tasks.length, 100);
    assert.equal(r.data.tasks[0].title, "soon-000");
    assert.equal(r.data.needs_valid_due.length, 20);
    assert.equal(r.data.truncated, true);
    assert.equal(r.data.tasks_truncated, true);
    assert.equal(r.data.needs_valid_due_truncated, true);
  });
  await check("the daily briefing carries the same truncated flags", async () => {
    const ctx = await gatherBriefingContext(db, { id: many.id, name: "Many" }, { mode: "morning", timeZone: "UTC", dayKey: "2026-12-22", weather: null });
    assert.equal(ctx.projectTasksTruncated, true);
    assert.equal(ctx.projectTasksNeedingDateTruncated, true);
    const quiet = await gatherBriefingContext(db, { id: trunc.id, name: "Trunc" }, { mode: "morning", timeZone: "UTC", dayKey: "2026-12-22", weather: null });
    assert.equal(quiet.projectTasksTruncated, false);
    assert.equal(quiet.projectTasksNeedingDateTruncated, false);
  });
  await check("loadDueTasks reports truncation when the scan cap is hit", async () => {
    const r = await loadDueTasks(db, many.id, { horizonMs: Date.now() + 7 * day, limit: 1000, needsLimit: 1000 });
    assert.equal(r.truncated, true);
    assert.ok(r.tasks.length >= 500 - 1, `scanned the earliest ${r.tasks.length}`);
  });
}

// ---- 5. dueMs applies the same strictness as parseWhen -------------------------------------------
await check("dueMs: V8-lenient junk and impossible dates are unreadable; known legacy shapes are still honoured", async () => {
  for (const bad of ["5", "task 5", "2026", "soon", "2026-02-30", "2026-13-01", "2026-12-23T25:00:00Z", "13/45/2030", "02/30/2030", "Feb 30, 2030", "Dec 2026", "9999-12-31T23:59:59-23:59", "0000-01-01T00:00:00+23:59"]) {
    assert.equal(dueMs(bad), null, `dueMs(${JSON.stringify(bad)}) must be null`);
  }
  assert.equal(dueMs("12/25/2030"), Date.UTC(2030, 11, 25, 23, 59, 59, 999));
  assert.equal(dueMs("1/5/2031"), Date.UTC(2031, 0, 5, 23, 59, 59, 999));
  assert.equal(dueMs("Dec 20, 2026"), Date.UTC(2026, 11, 20, 23, 59, 59, 999));
  assert.equal(dueMs("December 20 2026"), Date.UTC(2026, 11, 20, 23, 59, 59, 999));
  assert.equal(dueMs("2026-12-23 23:00:00"), Date.UTC(2026, 11, 23, 23, 0, 0));
  assert.equal(dueMs("2026-12-23T23:09:02+14:00"), Date.UTC(2026, 11, 23, 9, 9, 2));
  assert.equal(dueMs("2026-12-23"), Date.UTC(2026, 11, 23, 23, 59, 59, 999));
  assert.equal(dueMs(""), null);
  assert.equal(dueMs(null), null);
});
await check("tasks with '5', 'task 5' or 2026-02-30 are listed as needing a valid due date, never overdue or due", async () => {
  const u = await makeUser("lenient@example.com", "Lenient");
  const p = (await P(u, "POST", "/api/projects", { name: "Lenient" })).data.project.id;
  for (const [title, due] of [["five", "5"], ["task-five", "task 5"], ["feb30", "2026-02-30"], ["slash", "12/25/2099"]]) {
    const t = await P(u, "POST", "/api/projects", { action: "task", project_id: p, title, assigned_user_id: u.id });
    db.raw.prepare("UPDATE project_tasks SET due_at = ? WHERE id = ?").run(due, t.data.id);
  }
  const r = await P(u, "GET", "/api/projects?action=due&days=7");
  assert.deepEqual(r.data.tasks, [], "none of them is due or overdue");
  assert.deepEqual(r.data.needs_valid_due.map((t) => t.title).sort(), ["feb30", "five", "task-five"]);
  const detail = await P(u, "GET", `/api/projects?id=${p}`);
  const flags = Object.fromEntries(detail.data.tasks.map((t) => [t.title, t.overdue]));
  assert.deepEqual(flags, { five: false, "task-five": false, feb30: false, slash: false });
});

// ---- 6. parseWhen cannot store a non-canonical extended-year string ------------------------------
await check("parseWhen rejects years outside 0000-9999 after normalising the offset", async () => {
  assert.equal(parseWhen("9999-12-31T23:59:59-23:59").ok, false);
  assert.equal(parseWhen("0000-01-01T00:00:00+23:59").ok, false);
  assert.deepEqual(parseWhen("9999-12-31T23:59:59Z"), { ok: true, value: "9999-12-31T23:59:59.000Z" });
  assert.deepEqual(parseWhen("9999-12-31T23:59:59-00:00"), { ok: true, value: "9999-12-31T23:59:59.000Z" });
  const u = await makeUser("year9999@example.com", "Year");
  const r = await P(u, "POST", "/api/projects", { name: "Y", deadline: "9999-12-31T23:59:59-23:59" });
  assert.equal(r.status, 400);
});

// ---- 7. member_remove audit list is exact; invite_team pages through big rosters --------------------
await check("member_remove: a task assigned between the lookup and the removal is still unassigned and listed in the audit row", async () => {
  const owner = await makeUser("rmowner@example.com", "RmOwner");
  const mate = await makeUser("rmmate@example.com", "RmMate");
  const proj = (await P(owner, "POST", "/api/projects", { name: "Race" })).data.project.id;
  await addTo(owner, proj, mate, "member");
  const memberRow = db.raw.prepare("SELECT id FROM project_members WHERE project_id = ? AND user_id = ?").get(proj, mate.id).id;
  const first = (await P(owner, "POST", "/api/projects", { action: "task", project_id: proj, title: "before", assigned_user_id: mate.id })).data.id;
  let late = null;
  db.beforeBatch = () => {
    db.beforeBatch = null;
    late = uid("ptask");
    db.raw
      .prepare("INSERT INTO project_tasks (id, project_id, assigned_user_id, title, status, position, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(late, proj, mate.id, "late", "open", 0, mate.id, nowIso(), nowIso());
  };
  try {
    assert.equal((await P(owner, "PATCH", "/api/projects", { action: "member_remove", project_id: proj, member_id: memberRow })).status, 200);
  } finally {
    db.beforeBatch = null;
  }
  assert.ok(late, "the concurrent write ran");
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM project_tasks WHERE project_id = ? AND assigned_user_id = ?").get(proj, mate.id).n, 0, "no task stays assigned to the removed member");
  const meta = JSON.parse(db.raw.prepare("SELECT meta_json FROM audit_logs WHERE action = 'project.member_remove' AND resource_id = ?").get(proj).meta_json);
  assert.deepEqual([...meta.unassigned_task_ids].sort(), [first, late].sort(), "the audit list is exactly the tasks that were unassigned");
});
await check("member_remove with no assigned tasks at lookup still leaves nothing assigned and records an empty list", async () => {
  const owner = await makeUser("rmowner2@example.com", "RmOwner2");
  const mate = await makeUser("rmmate2@example.com", "RmMate2");
  const proj = (await P(owner, "POST", "/api/projects", { name: "Race2" })).data.project.id;
  await addTo(owner, proj, mate, "member");
  const memberRow = db.raw.prepare("SELECT id FROM project_members WHERE project_id = ? AND user_id = ?").get(proj, mate.id).id;
  let late = null;
  db.beforeBatch = () => {
    db.beforeBatch = null;
    late = uid("ptask");
    db.raw
      .prepare("INSERT INTO project_tasks (id, project_id, assigned_user_id, title, status, position, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(late, proj, mate.id, "late", "open", 0, mate.id, nowIso(), nowIso());
  };
  try {
    assert.equal((await P(owner, "PATCH", "/api/projects", { action: "member_remove", project_id: proj, member_id: memberRow })).status, 200);
  } finally {
    db.beforeBatch = null;
  }
  assert.equal(db.raw.prepare("SELECT assigned_user_id FROM project_tasks WHERE id = ?").get(late).assigned_user_id, null);
  const meta = JSON.parse(db.raw.prepare("SELECT meta_json FROM audit_logs WHERE action = 'project.member_remove' AND resource_id = ?").get(proj).meta_json);
  assert.deepEqual(meta.unassigned_task_ids, [late]);
});
await check("invite_team pages through rosters over 200 (and says so when it stops at its ceiling)", async () => {
  const lead = await makeUser("biglead@example.com", "BigLead");
  const team = (await T(lead, "POST", "/api/teams", { name: "Huge" })).data.id;
  const N = 1100;
  const t = nowIso();
  db.raw.exec("BEGIN");
  for (let i = 0; i < N; i++) {
    const uidv = uid("user");
    const email = `huge${i}@example.com`;
    db.raw.prepare("INSERT INTO users (id,email,name,password_hash,password_salt,email_verified_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)").run(uidv, email, `H${i}`, "x", "y", t, t, t);
    db.raw.prepare("INSERT INTO team_members (id,team_id,user_id,role,invited_email,status,created_at) VALUES (?,?,?,?,?,?,?)").run(uid("tm"), team, uidv, "member", email, "active", t);
  }
  db.raw.exec("COMMIT");
  const small = (await P(lead, "POST", "/api/projects", { name: "Huge project", team_id: team })).data.project.id;
  const r = await P(lead, "PATCH", "/api/projects", { action: "invite_team", project_id: small });
  assert.equal(r.status, 200);
  assert.ok(r.data.invited > 200, `invited ${r.data.invited} (the old cap was 200)`);
  assert.equal(r.data.invited + r.data.skipped >= 1000, true);
  assert.equal(typeof r.data.truncated, "boolean");
  assert.equal(r.data.truncated, N > 1000, "truncated reports a roster larger than the ceiling");
  const pending = db.raw.prepare("SELECT COUNT(*) AS n FROM project_members WHERE project_id = ? AND status = 'pending'").get(small).n;
  assert.equal(pending, r.data.invited);
  const mid = await makeUser("midlead@example.com", "MidLead");
  const midTeam = (await T(mid, "POST", "/api/teams", { name: "Mid" })).data.id;
  const t2 = nowIso();
  for (let i = 0; i < 450; i++) {
    const uidv = uid("user");
    const email = `mid${i}@example.com`;
    db.raw.prepare("INSERT INTO users (id,email,name,password_hash,password_salt,email_verified_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)").run(uidv, email, `M${i}`, "x", "y", t2, t2, t2);
    db.raw.prepare("INSERT INTO team_members (id,team_id,user_id,role,invited_email,status,created_at) VALUES (?,?,?,?,?,?,?)").run(uid("tm"), midTeam, uidv, "member", email, "active", t2);
  }
  const mp = (await P(mid, "POST", "/api/projects", { name: "Mid project", team_id: midTeam })).data.project.id;
  const mr = await P(mid, "PATCH", "/api/projects", { action: "invite_team", project_id: mp });
  assert.deepEqual({ invited: mr.data.invited, skipped: mr.data.skipped, truncated: mr.data.truncated }, { invited: 450, skipped: 0, truncated: false });
});

// ---- 8. emails escape user-controlled text ---------------------------------------------------------
async function captureEmails(fn) {
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    sent.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response("{}", { status: 200 });
  };
  try {
    await fn();
  } finally {
    globalThis.fetch = realFetch;
  }
  return sent;
}
await check("reminder emails escape the title and body", async () => {
  const u = await makeUser("remind@example.com", "Remind");
  const evil = `<img src=x onerror=alert(1)> & "q"`;
  db.raw
    .prepare("INSERT INTO reminders (id,user_id,title,body,due_at,status,channel,notify_email,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run(uid("rem"), u.id, evil, `<script>alert(2)</script>`, "2020-01-01T00:00:00.000Z", "pending", "in_app", "remind@example.com", nowIso(), nowIso());
  const sent = await captureEmails(() => dispatchDueReminders(db, { RESEND_API_KEY: "test-key", EMAIL_FROM: "AmberOne <a@example.com>" }, u));
  assert.equal(sent.length, 1, "one email was sent");
  const html = sent[0].body.html;
  assert.ok(!/<img|<script/i.test(html), `raw markup in reminder email: ${html}`);
  assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt; &amp; &quot;q&quot;"), html);
  assert.ok(html.includes("&lt;script&gt;alert(2)&lt;/script&gt;"), html);
});
await check("password-reset emails escape the user's name", async () => {
  const u = await makeUser("resetme@example.com", "x");
  db.raw.prepare("UPDATE users SET name = ? WHERE id = ?").run(`<script>alert(1)</script>"><img src=x onerror=1>`, u.id);
  const request = new Request("https://amberone.test/api/auth/forgot-password", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "resetme@example.com" }) });
  const sent = await captureEmails(async () => {
    const res = await forgotPasswordPost({ request, env: { DB: db, RESEND_API_KEY: "test-key", EMAIL_FROM: "AmberOne <a@example.com>" } });
    assert.equal(res.status, 200);
  });
  assert.equal(sent.length, 1, "one email was sent");
  const html = sent[0].body.html;
  assert.ok(!/<script|<img/i.test(html), `raw markup in reset email: ${html}`);
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;&quot;&gt;&lt;img src=x onerror=1&gt;"), html);
  assert.ok(/href="https:\/\/amberone\.test\/reset-password\?token=[^"<>]+"/.test(html), "the reset link is intact");
});

// ---- 10. CSP follow-up note ----------------------------------------------------------------------------
await check("docs/CSP-FOLLOWUP.md documents the script-src gap with the real inline-script page count", async () => {
  const doc = fs.readFileSync(path.join(ROOT, "docs/CSP-FOLLOWUP.md"), "utf8");
  const all = [...rootHtml(), ...listHtml("dashboard")];
  const pages = all
    .filter((f) => pageScripts(fs.readFileSync(path.join(ROOT, f), "utf8")).some((s) => s.trim()));
  assert.ok(pages.length > 20);
  assert.ok(doc.includes(`${pages.length} pages`), `CSP-FOLLOWUP.md should state "${pages.length} pages" with inline scripts`);
  assert.ok(/nonce/i.test(doc) && /unsafe-inline/i.test(doc), "explains the nonce migration and the unsafe-inline gap");
});

console.log("");
if (failures) {
  console.log(`projects.test: ${failures} check(s) FAILED`);
  process.exit(1);
}
console.log("projects.test: all checks passed");
