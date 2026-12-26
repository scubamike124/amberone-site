import { test } from "node:test";
import assert from "node:assert/strict";
import { sha256Hex } from "../functions/_lib/core.js";
import { onRequestPost } from "../functions/api/auth/signup.js";
import { newDb, call, req } from "./helpers.mjs";

const code = "local-test-invite-not-a-real-secret-1234567890";
const signup = (db, body, env = {}) => call(onRequestPost, db, req("/api/auth/signup", {
  method: "POST", body: { email: "private@example.test", password: "long-enough-password", ...body },
  headers: { "CF-Connecting-IP": "192.0.2.19" },
}), env);

test("registration is closed when the invite secret is missing or malformed", async () => {
  const db = await newDb();
  for (const hash of [undefined, "bad", ""]) {
    const r = await signup(db, { invite_code: code }, { PRIVATE_SIGNUP_CODE_HASH: hash });
    assert.equal(r.status, 403);
    assert.equal(r.headers.get("Set-Cookie"), null);
  }
  assert.equal(db.rows("SELECT COUNT(*) n FROM users")[0].n, 0);
});

test("only the configured invitation permits account creation; rejected codes never disclose accounts", async () => {
  const db = await newDb();
  const env = { PRIVATE_SIGNUP_CODE_HASH: await sha256Hex(code) };
  for (const invite of [undefined, "", "wrong", code + "x", 42, "x".repeat(500)]) {
    const r = await signup(db, { invite_code: invite }, env);
    assert.equal(r.status, 403);
    assert.equal(r.headers.get("Set-Cookie"), null);
  }
  assert.equal(db.rows("SELECT COUNT(*) n FROM users")[0].n, 0);
  const good = await signup(db, { invite_code: code }, env);
  assert.equal(good.status, 201);
  assert.equal(db.rows("SELECT COUNT(*) n FROM users")[0].n, 1);
  assert.ok(!JSON.stringify(good.body).includes(code));
  const denied = await signup(db, { invite_code: "wrong" }, env);
  assert.equal(denied.status, 403);
  const other = await signup(db, { email: "other@example.test", invite_code: "wrong" }, env);
  assert.equal(other.status, 403);
  assert.deepEqual(denied.body, other.body);
});
