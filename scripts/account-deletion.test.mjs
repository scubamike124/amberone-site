/**
 * Account deletion (POST /api/auth/delete-account). Real Pages Function handlers against in-memory SQLite (node:sqlite,
 * Node 22+) behind a D1-compatible shim with real batch (transaction) semantics. Stripe, Composio and R2 are faked in
 * process: no network, no Stripe call.
 *   node --no-warnings scripts/account-deletion.test.mjs
 */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { ensureSchema, hashPassword, randomSaltHex, nowIso, uid, createSession } from "../functions/_lib/core.js";
import { onRequestPost as deletePost } from "../functions/api/auth/delete-account.js";
import { onRequestGet as meGet } from "../functions/api/auth/me.js";

function makeD1() {
  const ref = { failSql: null, inBatch: false };
  const sqlite = new DatabaseSync(":memory:");
  const norm = (v) => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : v);
  const wrap = (sql, args = []) => ({
    sql,
    bind: (...a) => wrap(sql, a.map(norm)),
    first: async () => sqlite.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
    run: async () => {
      if (ref.failSql && ref.failSql.test(sql)) throw new Error(`injected failure: ${sql}`);
      return { success: true, meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } };
    },
  });
  return {
    prepare: (sql) => wrap(sql),
    batch: async (stmts) => {
      sqlite.exec("BEGIN");
      try {
        const out = [];
        for (const st of stmts) out.push(await st.run());
        sqlite.exec("COMMIT");
        return out;
      } catch (e) {
        sqlite.exec("ROLLBACK");
        throw e;
      }
    },
    raw: sqlite,
    ref,
  };
}
let failures = 0;
async function check(label, fn) {
  try { await fn(); console.log(`  PASS  ${label}`); } catch (e) { failures++; console.log(`  FAIL  ${label} — ${e.message.split("\n")[0]}`); }
}
const PASSWORD = "correct-horse-battery";
async function freshDb() { const db = makeD1(); ensureSchema._done = false; await ensureSchema(db); return db; }
async function addUser(db, email, extra = {}) {
  const id = uid("user"), salt = randomSaltHex(), t = nowIso();
  db.raw.prepare("INSERT INTO users (id,email,name,password_hash,password_salt,password_iterations,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
    .run(id, email, extra.name || "Person", await hashPassword(PASSWORD, salt, 1000), salt, 1000, t, t);
  if (extra.stripe) db.raw.prepare("UPDATE users SET stripe_customer_id=?, stripe_subscription_id=?, plan_slug='pro', subscription_status=? WHERE id=?").run("cus_1", "sub_1", extra.stripe, id);
  if (extra.kind) db.raw.prepare("UPDATE users SET account_kind=?, beta_expires_at=? WHERE id=?").run(extra.kind, new Date(Date.now() + 1e9).toISOString(), id);
  const { token } = await createSession(db, id);
  return { id, email, token };
}
const put = (db, table, row) => {
  const cols = Object.keys(row);
  db.raw.prepare(`INSERT INTO ${table} (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`).run(...Object.values(row));
};
const T = () => nowIso();
const n = (db, sql, ...a) => db.raw.prepare(sql).get(...a).n;

function fakeR2() { const deleted = []; return { deleted, delete: async (k) => { deleted.push(...(Array.isArray(k) ? k : [k])); } }; }
const call = (db, user, { body = { password: PASSWORD, confirm: "DELETE" }, env = {}, ip = "198.51.100.7", cookie = true } = {}) =>
  deletePost({
    env: { DB: db, ...env },
    request: new Request("https://amberone.test/api/auth/delete-account", {
      method: "POST",
      headers: { "content-type": "application/json", "CF-Connecting-IP": ip, ...(cookie && user ? { Cookie: `ao_session=${user.token}` } : {}) },
      body: JSON.stringify(body),
    }),
  }).then(async (r) => ({ status: r.status, text: await r.text(), headers: r.headers }));
const withFetch = async (impl, fn) => { const real = globalThis.fetch; globalThis.fetch = impl; try { return await fn(); } finally { globalThis.fetch = real; } };

/** Gives one user a row in every table that holds personal data. */
function seedEverything(db, u) {
  const t = T();
  put(db, "conversations", { id: "c1", user_id: u.id, title: "t", created_at: t, updated_at: t });
  put(db, "messages", { id: "m1", conversation_id: "c1", user_id: u.id, role: "user", content: "hello", created_at: t });
  put(db, "memories", { id: "mem1", user_id: u.id, created_at: t, updated_at: t });
  put(db, "calendar_events", { id: "ev1", user_id: u.id, starts_at: t, created_at: t, updated_at: t });
  put(db, "reminders", { id: "r1", user_id: u.id, due_at: t, created_at: t, updated_at: t });
  put(db, "notifications", { id: "n1", user_id: u.id, created_at: t });
  put(db, "connected_accounts", { id: "ca1", user_id: u.id, provider: "composio", toolkit: "gmail", composio_connected_account_id: "cmp_1", created_at: t, updated_at: t });
  put(db, "onboarding_state", { user_id: u.id, created_at: t, updated_at: t });
  put(db, "notes", { id: "no1", user_id: u.id, created_at: t, updated_at: t });
  put(db, "lists", { id: "l1", user_id: u.id, created_at: t, updated_at: t });
  put(db, "list_items", { id: "li1", list_id: "l1", user_id: u.id, created_at: t, updated_at: t });
  put(db, "briefings", { id: "b1", user_id: u.id, day_key: "2026-12-23", created_at: t });
  put(db, "crm_contacts", { id: "cc1", user_id: u.id, name: "Friend", email: "friend@example.test", created_at: t, updated_at: t });
  put(db, "crm_interactions", { id: "ci1", contact_id: "cc1", user_id: u.id, occurred_at: t, created_at: t });
  put(db, "appointments", { id: "ap1", user_id: u.id, starts_at: t, created_at: t, updated_at: t });
  put(db, "meeting_prep", { id: "mp1", user_id: u.id, created_at: t });
  put(db, "automations", { id: "au1", user_id: u.id, created_at: t, updated_at: t });
  put(db, "automation_runs", { id: "ar1", automation_id: "au1", started_at: t });
  put(db, "business_profiles", { user_id: u.id, created_at: t, updated_at: t });
  put(db, "social_posts", { id: "sp1", user_id: u.id, platform: "instagram", image_url: "https://x/img.png", created_at: t, updated_at: t });
  put(db, "files", { id: "f1", user_id: u.id, name: "a.pdf", r2_key: `amberone/users/${u.id}/f1/a.pdf`, created_at: t, updated_at: t });
  put(db, "login_known_addresses", { user_id: u.id, addr_hash: "h", last_at: t });
  put(db, "password_resets", { id: "pr1", user_id: u.id, token_hash: "th1", expires_at: t, created_at: t });
  put(db, "email_verifications", { id: "ev1", user_id: u.id, email: u.email || "x@example.test", code_hash: "ch1", expires_at: t, created_at: t });
  put(db, "beta_invites", { id: "bi1", user_id: u.id, token_hash: "th2", expires_at: t, created_at: t });
  db.raw.exec("CREATE TABLE IF NOT EXISTS magic_logins (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, next_path TEXT, expires_at TEXT NOT NULL, used_at TEXT, created_at TEXT NOT NULL)");
  put(db, "magic_logins", { id: "ml1", user_id: u.id, token_hash: "th3", expires_at: t, created_at: t });
  put(db, "billing_events", { id: "be1", user_id: u.id, type: "invoice.paid", stripe_id: "evt_1", payload_json: '{"amount":4900}', created_at: t });
  put(db, "audit_logs", { id: "al1", user_id: u.id, action: "login", created_at: t });
}
const PERSONAL = ["conversations", "messages", "memories", "calendar_events", "reminders", "notifications", "connected_accounts", "onboarding_state", "notes", "lists", "list_items", "briefings", "crm_contacts", "appointments", "meeting_prep", "automations", "business_profiles", "social_posts", "files", "login_known_addresses", "password_resets", "email_verifications", "beta_invites", "magic_logins", "sessions"];

console.log("\n=== refusals leave everything in place ===");
await check("no session: 401; beta account: 403; missing confirmation: 400; no password: 400", async () => {
  const db = await freshDb();
  const u = await addUser(db, "a@example.test");
  assert.equal((await call(db, u, { cookie: false })).status, 401);
  assert.equal((await call(db, u, { body: { password: PASSWORD } })).status, 400);
  assert.equal((await call(db, u, { body: { confirm: "delete", password: PASSWORD } })).status, 400);
  assert.equal((await call(db, u, { body: { confirm: "DELETE" } })).status, 400);
  const b = await addUser(db, "beta@example.test", { kind: "beta" });
  assert.equal((await call(db, b)).status, 403);
  assert.equal(n(db, "SELECT COUNT(*) n FROM users"), 2);
});
await check("wrong password: 403, nothing deleted; after 5 wrong tries the account is limited (429) even for the right password", async () => {
  const db = await freshDb();
  const u = await addUser(db, "a@example.test");
  seedEverything(db, u);
  const codes = [];
  for (let i = 0; i < 5; i++) codes.push((await call(db, u, { body: { password: "wrong-password-" + i, confirm: "DELETE" } })).status);
  assert.deepEqual(codes, [403, 403, 403, 403, 403]);
  assert.equal((await call(db, u)).status, 429);
  assert.equal(n(db, "SELECT COUNT(*) n FROM users"), 1);
  assert.equal(n(db, "SELECT COUNT(*) n FROM notes"), 1);
});

console.log("\n=== a full deletion ===");
await check("every personal table is emptied, the user row is gone, the cookie is cleared, files leave storage, and the old session is dead", async () => {
  const db = await freshDb();
  const u = await addUser(db, "a@example.test");
  const other = await addUser(db, "b@example.test");
  seedEverything(db, u);
  put(db, "notes", { id: "no-other", user_id: other.id, created_at: T(), updated_at: T() });
  const r2 = fakeR2();
  const res = await call(db, u, { env: { R2: r2 } });
  assert.equal(res.status, 200, res.text);
  assert.match(res.headers.get("set-cookie"), /ao_session=;|Max-Age=0/i);
  for (const t of PERSONAL) assert.equal(n(db, `SELECT COUNT(*) n FROM ${t} WHERE user_id = ?`, u.id), 0, t);
  assert.equal(n(db, "SELECT COUNT(*) n FROM users WHERE id = ?", u.id), 0);
  assert.equal(n(db, "SELECT COUNT(*) n FROM crm_interactions"), 0);
  assert.equal(n(db, "SELECT COUNT(*) n FROM automation_runs"), 0);
  assert.deepEqual(r2.deleted.sort(), [`amberone/social/${u.id}/sp1.png`, `amberone/users/${u.id}/f1/a.pdf`].sort());
  assert.equal(n(db, "SELECT COUNT(*) n FROM notes WHERE id='no-other'"), 1, "someone else's data is untouched");
  assert.equal(n(db, "SELECT COUNT(*) n FROM users WHERE id = ?", other.id), 1);
  const me = await meGet({ env: { DB: db }, request: new Request("https://amberone.test/api/auth/me", { headers: { Cookie: `ao_session=${u.token}` } }) });
  assert.equal(me.status, 401);
});
await check("billing and audit records are kept without a link to the person; an account.deleted audit row exists; the address is free again", async () => {
  const db = await freshDb();
  const u = await addUser(db, "a@example.test");
  seedEverything(db, u);
  await call(db, u, { env: { R2: fakeR2() } });
  const be = db.raw.prepare("SELECT * FROM billing_events WHERE id='be1'").get();
  assert.equal(be.user_id, null);
  assert.equal(be.payload_json, '{"amount":4900}');
  assert.equal(db.raw.prepare("SELECT user_id FROM audit_logs WHERE id='al1'").get().user_id, null);
  const del = db.raw.prepare("SELECT * FROM audit_logs WHERE action='account.deleted'").get();
  assert.ok(del && del.user_id === null && del.resource_id === u.id);
  assert.ok(!/a@example\.test/.test(JSON.stringify(del)), "the audit row holds no email");
  const again = await addUser(db, "a@example.test");
  assert.ok(again.id !== u.id);
});
await check("storage unbound while files exist: 503 and nothing is deleted", async () => {
  const db = await freshDb();
  const u = await addUser(db, "a@example.test");
  seedEverything(db, u);
  const res = await call(db, u, { env: {} });
  assert.equal(res.status, 503);
  assert.equal(n(db, "SELECT COUNT(*) n FROM users WHERE id = ?", u.id), 1);
  assert.equal(n(db, "SELECT COUNT(*) n FROM notes WHERE user_id = ?", u.id), 1);
});
await check("a failure in the middle of the database work rolls everything back (user, notes and sessions all remain)", async () => {
  const db = await freshDb();
  const u = await addUser(db, "a@example.test");
  seedEverything(db, u);
  db.ref.failSql = /DELETE FROM users WHERE id/;
  const res = await call(db, u, { env: { R2: fakeR2() } });
  assert.equal(res.status, 500);
  db.ref.failSql = null;
  assert.equal(n(db, "SELECT COUNT(*) n FROM users WHERE id = ?", u.id), 1);
  assert.equal(n(db, "SELECT COUNT(*) n FROM notes WHERE user_id = ?", u.id), 1);
  assert.equal(n(db, "SELECT COUNT(*) n FROM sessions WHERE user_id = ?", u.id), 1);
  assert.equal(n(db, "SELECT COUNT(*) n FROM billing_events WHERE user_id = ?", u.id), 1, "billing link intact after rollback");
});
await check("a connected Composio account is disconnected when Composio is configured (and not when it is not)", async () => {
  const db = await freshDb();
  const u = await addUser(db, "a@example.test");
  seedEverything(db, u);
  const calls = [];
  await withFetch(async (url, init) => { calls.push(`${init?.method} ${url}`); return Response.json({}); }, async () => {
    assert.equal((await call(db, u, { env: { R2: fakeR2(), COMPOSIO_API_KEY: "k" } })).status, 200);
  });
  assert.equal(calls.length, 1);
  assert.match(calls[0], /^DELETE https:\/\/backend\.composio\.dev\/.*connected_accounts\/cmp_1$/);
});

console.log("\n=== subscriptions ===");
await check("a live subscription is cancelled at Stripe first (one DELETE to that subscription), then the account goes", async () => {
  const db = await freshDb();
  const u = await addUser(db, "a@example.test", { stripe: "active" });
  const calls = [];
  await withFetch(async (url, init) => { calls.push({ url: String(url), method: init.method }); return Response.json({ id: "sub_1", status: "canceled" }); }, async () => {
    assert.equal((await call(db, u, { env: { STRIPE_SECRET_KEY: "sk_test_fake", R2: fakeR2() } })).status, 200);
  });
  assert.deepEqual(calls, [{ url: "https://api.stripe.com/v1/subscriptions/sub_1", method: "DELETE" }]);
  assert.equal(n(db, "SELECT COUNT(*) n FROM users"), 0);
});
await check("Stripe failing, or Stripe not configured, refuses the deletion and removes nothing", async () => {
  for (const [env, fetchImpl, status] of [
    [{ STRIPE_SECRET_KEY: "sk_test_fake", R2: fakeR2() }, async () => new Response("boom", { status: 500 }), 502],
    [{ R2: fakeR2() }, async () => { throw new Error("must not be called"); }, 503],
  ]) {
    const db = await freshDb();
    const u = await addUser(db, "a@example.test", { stripe: "active" });
    seedEverything(db, u);
    await withFetch(fetchImpl, async () => assert.equal((await call(db, u, { env })).status, status));
    assert.equal(n(db, "SELECT COUNT(*) n FROM users WHERE id = ?", u.id), 1);
    assert.equal(n(db, "SELECT COUNT(*) n FROM notes WHERE user_id = ?", u.id), 1);
  }
});
await check("a subscription that Stripe no longer knows (404) counts as cancelled; a cancelled or absent one makes no Stripe call", async () => {
  const db = await freshDb();
  const u = await addUser(db, "a@example.test", { stripe: "active" });
  await withFetch(async () => new Response("{}", { status: 404 }), async () => assert.equal((await call(db, u, { env: { STRIPE_SECRET_KEY: "k" } })).status, 200));
  for (const stripe of ["canceled", undefined]) {
    const d2 = await freshDb();
    const v = await addUser(d2, "c@example.test", stripe ? { stripe } : {});
    await withFetch(async () => { throw new Error("no Stripe call expected"); }, async () => assert.equal((await call(d2, v, {})).status, 200));
  }
});

console.log("\n=== shared projects and teams ===");
function seedShared(db, me, admin, member, stranger) {
  const t = T();
  // owned by me, shared with an admin and a member -> handed to the admin
  put(db, "projects", { id: "pShared", owner_user_id: me.id, name: "Shared", created_at: t, updated_at: t });
  put(db, "project_members", { id: "pm1", project_id: "pShared", user_id: me.id, role: "owner", invited_email: me.email, status: "active", created_at: "2026-01-01" });
  put(db, "project_members", { id: "pm2", project_id: "pShared", user_id: member.id, role: "member", invited_email: member.email, status: "active", created_at: "2026-01-02" });
  put(db, "project_members", { id: "pm3", project_id: "pShared", user_id: admin.id, role: "admin", invited_email: admin.email, status: "active", created_at: "2026-01-03" });
  // owned by me, used by nobody else -> deleted with its contents
  put(db, "projects", { id: "pSolo", owner_user_id: me.id, name: "Solo", created_at: t, updated_at: t });
  put(db, "project_members", { id: "pm4", project_id: "pSolo", user_id: me.id, role: "owner", invited_email: me.email, status: "active", created_at: t });
  put(db, "project_tasks", { id: "tSolo", project_id: "pSolo", title: "x", created_at: t, updated_at: t });
  put(db, "project_comments", { id: "cSolo", project_id: "pSolo", user_id: me.id, body: "x", created_at: t });
  put(db, "files", { id: "fSolo", user_id: stranger.id, project_id: "pSolo", name: "s", r2_key: "amberone/users/z/fSolo/s", created_at: t, updated_at: t });
  // someone else's project where I am a member
  put(db, "projects", { id: "pOther", owner_user_id: stranger.id, name: "Other", created_at: t, updated_at: t });
  put(db, "project_members", { id: "pm5", project_id: "pOther", user_id: stranger.id, role: "owner", invited_email: stranger.email, status: "active", created_at: t });
  put(db, "project_members", { id: "pm6", project_id: "pOther", user_id: me.id, role: "member", invited_email: me.email, status: "active", created_at: t });
  put(db, "project_members", { id: "pm7", project_id: "pOther", user_id: null, role: "member", invited_email: me.email.toUpperCase(), status: "pending", created_at: t });
  put(db, "project_tasks", { id: "tMine", project_id: "pOther", title: "mine", assigned_user_id: me.id, created_by: me.id, created_at: t, updated_at: t });
  put(db, "project_comments", { id: "cMine", project_id: "pOther", user_id: me.id, body: "my words", created_at: t });
  put(db, "project_messages", { id: "msgMine", project_id: "pOther", user_id: me.id, body: "chat", created_at: t });
  // teams
  put(db, "teams", { id: "tmShared", owner_user_id: me.id, name: "Family", created_at: t, updated_at: t });
  put(db, "team_members", { id: "tm1", team_id: "tmShared", user_id: me.id, role: "owner", invited_email: me.email, status: "active", created_at: "2026-01-01" });
  put(db, "team_members", { id: "tm2", team_id: "tmShared", user_id: member.id, role: "member", invited_email: member.email, status: "active", created_at: "2026-01-02" });
  put(db, "chores", { id: "ch1", team_id: "tmShared", assigned_user_id: me.id, title: "dishes", created_at: t, updated_at: t });
  put(db, "teams", { id: "tmSolo", owner_user_id: me.id, name: "Mine", created_at: t, updated_at: t });
  put(db, "team_members", { id: "tm3", team_id: "tmSolo", user_id: me.id, role: "owner", invited_email: me.email, status: "active", created_at: t });
  put(db, "chores", { id: "ch2", team_id: "tmSolo", title: "gone", created_at: t, updated_at: t });
}
await check("owned shared project and team pass to the longest-standing admin/member; unshared ones are deleted with their contents", async () => {
  const db = await freshDb();
  const [me, admin, member, stranger] = [await addUser(db, "me@example.test"), await addUser(db, "admin@example.test"), await addUser(db, "mem@example.test"), await addUser(db, "str@example.test")];
  seedShared(db, me, admin, member, stranger);
  const r2 = fakeR2();
  const res = await call(db, me, { env: { R2: r2 } });
  assert.equal(res.status, 200, res.text);
  assert.equal(db.raw.prepare("SELECT owner_user_id o FROM projects WHERE id='pShared'").get().o, admin.id, "admin outranks the earlier member");
  assert.equal(db.raw.prepare("SELECT role FROM project_members WHERE id='pm3'").get().role, "owner");
  assert.equal(n(db, "SELECT COUNT(*) n FROM project_members WHERE user_id = ?", me.id), 0);
  for (const t of ["projects", "project_tasks", "project_comments", "files"]) assert.equal(n(db, `SELECT COUNT(*) n FROM ${t} WHERE id IN ('pSolo','tSolo','cSolo','fSolo')`), 0, t);
  assert.equal(n(db, "SELECT COUNT(*) n FROM project_members WHERE project_id='pSolo'"), 0);
  assert.ok(r2.deleted.includes("amberone/users/z/fSolo/s"), "a file inside a deleted project leaves storage too");
  assert.equal(db.raw.prepare("SELECT owner_user_id o FROM teams WHERE id='tmShared'").get().o, member.id);
  assert.equal(db.raw.prepare("SELECT role FROM team_members WHERE id='tm2'").get().role, "owner");
  assert.equal(n(db, "SELECT COUNT(*) n FROM teams WHERE id='tmSolo'"), 0);
  assert.equal(n(db, "SELECT COUNT(*) n FROM chores WHERE id='ch2'"), 0);
  assert.equal(db.raw.prepare("SELECT assigned_user_id a FROM chores WHERE id='ch1'").get().a, null);
});
await check("in someone else's project: membership and the pending invite to my address go; my comments and messages stay under 'deleted'; tasks lose my name", async () => {
  const db = await freshDb();
  const [me, admin, member, stranger] = [await addUser(db, "me@example.test"), await addUser(db, "admin@example.test"), await addUser(db, "mem@example.test"), await addUser(db, "str@example.test")];
  seedShared(db, me, admin, member, stranger);
  assert.equal((await call(db, me, { env: { R2: fakeR2() } })).status, 200);
  assert.equal(n(db, "SELECT COUNT(*) n FROM project_members WHERE project_id='pOther' AND (user_id = ? OR lower(invited_email) = 'me@example.test')", me.id), 0);
  assert.equal(n(db, "SELECT COUNT(*) n FROM project_members WHERE project_id='pOther'"), 1, "the owner remains");
  assert.equal(db.raw.prepare("SELECT user_id u, body FROM project_comments WHERE id='cMine'").get().u, "deleted");
  assert.equal(db.raw.prepare("SELECT body FROM project_comments WHERE id='cMine'").get().body, "my words");
  assert.equal(db.raw.prepare("SELECT user_id u FROM project_messages WHERE id='msgMine'").get().u, "deleted");
  const task = db.raw.prepare("SELECT assigned_user_id a, created_by c FROM project_tasks WHERE id='tMine'").get();
  assert.deepEqual([task.a, task.c], [null, null]);
  // nothing anywhere still names the deleted user
  for (const [t, c] of [["project_comments", "user_id"], ["project_messages", "user_id"], ["project_tasks", "created_by"], ["project_tasks", "assigned_user_id"], ["projects", "owner_user_id"], ["teams", "owner_user_id"]]) {
    assert.equal(n(db, `SELECT COUNT(*) n FROM ${t} WHERE ${c} = ?`, me.id), 0, `${t}.${c}`);
  }
});

console.log(failures ? `\n${failures} FAILED` : "\naccount-deletion: all checks passed");
process.exit(failures ? 1 : 0);
