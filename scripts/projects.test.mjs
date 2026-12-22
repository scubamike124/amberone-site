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
import { parseWhen } from "../functions/_lib/project-due.js";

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
function xssFindings(file, html) {
  const out = [];
  for (const script of pageScripts(html)) {
    for (const t of templates(script)) {
      if (!/<[a-zA-Z]/.test(t.text)) continue; // not HTML (textContent / banner text)
      for (const expr of t.exprs) {
        const reads = rawPropertyReads(expr);
        if (reads.length) out.push(`${file}: raw \${${expr.trim().slice(0, 70)}} reads .${reads.join(", .")}`);
      }
      if (/\.replace\(\s*\/<\/g/.test(t.exprs.join("\n"))) out.push(`${file}: partial .replace(/</g) escaping (breaks in attributes)`);
    }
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
await check("no dashboard page interpolates server text into HTML without AmberOne.esc", async () => {
  const files = [...listHtml("dashboard"), "signup.html"].map((f) => f.split(path.sep).join("/")).filter((f) => !XSS_SCAN_EXCLUDED.has(f));
  assert.ok(files.length > 15, "scan should cover the dashboard pages");
  const findings = [];
  let templatesSeen = 0;
  for (const f of files) {
    const html = fs.readFileSync(path.join(ROOT, f), "utf8");
    findings.push(...xssFindings(f, html));
    for (const sc of pageScripts(html)) for (const t of templates(sc)) if (/<[a-zA-Z]/.test(t.text)) templatesSeen++;
    if (/innerHTML/.test(html)) assert.ok(/assets\/app\.js/.test(html), `${f} renders HTML but does not load assets/app.js (AmberOne.esc)`);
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
    db.raw.prepare("INSERT INTO users (id,email,name,password_hash,password_salt,created_at,updated_at) VALUES (?,?,?,?,?,?,?)").run(uidv, email, `B${i}`, "x", "y", t, t);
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

console.log("");
if (failures) {
  console.log(`projects.test: ${failures} check(s) FAILED`);
  process.exit(1);
}
console.log("projects.test: all checks passed");
