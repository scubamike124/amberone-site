// Test harness: a D1-compatible shim over node:sqlite so the real Pages Functions run against real SQL.
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { ensureSchema, hashPassword, randomSaltHex, sessionCookie, createSession, uid } from "../functions/_lib/core.js";

const norm = (v) => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : v);

class Stmt {
  constructor(db, sql, args = []) {
    this.db = db;
    this.sql = sql;
    this.args = args;
  }
  bind(...args) {
    return new Stmt(this.db, this.sql, args.map(norm));
  }
  async first() {
    return this.db.prepare(this.sql).get(...this.args) ?? null;
  }
  async all() {
    return { results: this.db.prepare(this.sql).all(...this.args) };
  }
  async run() {
    const r = this.db.prepare(this.sql).run(...this.args);
    return { success: true, meta: { changes: Number(r.changes) } };
  }
}

export class TestD1 {
  constructor() {
    this.db = new DatabaseSync(":memory:");
    this.db.exec("PRAGMA foreign_keys = ON");
  }
  prepare(sql) {
    return new Stmt(this.db, sql);
  }
  exec(sql) {
    this.db.exec(sql);
  }
  /** D1's db.batch(): every statement runs in one transaction and all of them roll back if one fails. */
  async batch(statements) {
    const out = [];
    this.db.exec("BEGIN");
    try {
      for (const s of statements) out.push(await s.run());
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return out;
  }
  rows(sql, ...args) {
    return this.db.prepare(sql).all(...args);
  }
}

export async function newDb() {
  const db = new TestD1();
  ensureSchema._done = false;
  await ensureSchema(db);
  return db;
}

export async function addUser(db, { email, name = "" } = {}) {
  const id = uid("user");
  const salt = randomSaltHex();
  const ts = new Date().toISOString();
  const addr = email || `${id}@example.test`;
  await db
    .prepare(
      "INSERT INTO users (id,email,name,password_hash,password_salt,password_iterations,plan_slug,subscription_status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
    )
    .bind(id, addr, name || id, await hashPassword("password-123", salt, 1000), salt, 1000, null, "none", ts, ts)
    .run();
  const session = await createSession(db, id);
  return { id, email: addr, cookie: sessionCookie(session.token).split(";")[0] };
}

export function req(url, { method = "GET", body, cookie, headers = {} } = {}) {
  return new Request(`https://cal.test${url}`, {
    method,
    headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

export const ctx = (db, request, env = {}) => ({ env: { DB: db, ...env }, request });

export async function call(handler, db, request, env) {
  const res = await handler(ctx(db, request, env));
  return { status: res.status, headers: res.headers, body: await res.json().catch(() => null), location: res.headers.get("Location") };
}

export function makeTeam(db, ownerId, memberIds = []) {
  const teamId = uid("team");
  const ts = new Date().toISOString();
  db.exec(`INSERT INTO teams (id,owner_user_id,name,created_at,updated_at) VALUES ('${teamId}','${ownerId}','Home','${ts}','${ts}')`);
  [ownerId, ...memberIds].forEach((userId, i) =>
    db.exec(
      `INSERT INTO team_members (id,team_id,user_id,role,invited_email,status,created_at) VALUES ('tm_${teamId}_${i}','${teamId}','${userId}','${i ? "member" : "owner"}','x','active','${ts}')`,
    ),
  );
  return teamId;
}

// Explicit synthetic private-testing configuration for signup-specific regression tests.
export const TEST_SIGNUP_INVITE = "local-test-invitation-not-a-real-secret-1234567890";
export const TEST_SIGNUP_ENV = { PRIVATE_SIGNUP_CODE_HASH: createHash("sha256").update(TEST_SIGNUP_INVITE).digest("hex") };
