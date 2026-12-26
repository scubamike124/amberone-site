import {

  createSession,

  hashPassword,

  json,

  nowIso,

  publicUser,

  randomSaltHex,

  readJson,

  sessionCookie,

  uid,

  ensureSchema,

  targetIterations,
  sha256Hex,
  timingSafeEqual,

} from "../../_lib/core.js";
import { RATE_LIMITED_MESSAGE, allowAuthAttempt, recordKnownAddress, retryAfterSeconds } from "../../_lib/rate-limit.js";



export async function onRequestPost(context) {

  try {

    const db = context.env.DB;

    if (!db) return json({ error: "Database not configured" }, 503);



    await ensureSchema(db);



    const body = await readJson(context.request);

    const email = String(body.email || "")

      .trim()

      .toLowerCase();

    const password = String(body.password || "");

    const name = String(body.name || "").trim();

    // Per-IP and per-email limit on every attempt (valid or not), so signup cannot be used to flood accounts or probe emails.
    if (!(await allowAuthAttempt(db, context.request, "signup", email))) {
      return json({ error: RATE_LIMITED_MESSAGE }, 429, { "Retry-After": retryAfterSeconds() });
    }




    // Private testing only. Missing/malformed configuration closes enrolment.
    // Check after rate limiting, before looking up existing accounts or hashing passwords.
    const expectedInviteHash = String(context.env.PRIVATE_SIGNUP_CODE_HASH || "");
    const invite = body.invite_code;
    if (!/^[a-f0-9]{64}$/.test(expectedInviteHash) ||
        typeof invite !== "string" || invite.length < 32 || invite.length > 128 ||
        !timingSafeEqual(await sha256Hex(invite), expectedInviteHash)) {
      return json({ error: "An active private invitation is required." }, 403);
    }

    if (!email || !email.includes("@")) return json({ error: "Valid email required" }, 400);

    if (password.length < 8) return json({ error: "Password must be at least 8 characters" }, 400);



    const existing = await db.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();

    if (existing) return json({ error: "An account with that email already exists" }, 409);



    const salt = randomSaltHex();

    // New accounts are created at the current target and record it, so they
    // never need the lazy upgrade on login.
    const iterations = targetIterations(context.env);

    const passwordHash = await hashPassword(password, salt, iterations);

    const id = uid("user");

    const ts = nowIso();



    await db

      .prepare(

        `INSERT INTO users (id, email, name, password_hash, password_salt, password_iterations, plan_slug, subscription_status, created_at, updated_at)

         VALUES (?, ?, ?, ?, ?, ?, ?, 'none', ?, ?)`,

      )

      .bind(id, email, name || email.split("@")[0], passwordHash, salt, iterations, null, ts, ts)

      .run();



    const session = await createSession(db, id);
    await recordKnownAddress(db, id, context.request);

    const user = await db

      .prepare(

        "SELECT id, email, name, plan_slug, subscription_status FROM users WHERE id = ?",

      )

      .bind(id)

      .first();



    return json(

      { ok: true, user: publicUser(user), next: "/app" },

      201,

      { "Set-Cookie": sessionCookie(session.token, context.request) },

    );

  } catch (err) {

    // The message and error name used to be returned to the caller. On an
    // unauthenticated endpoint that hands anyone who can trigger an exception
    // the underlying D1 error text — table and column names, constraint names,
    // sometimes the failing statement. It belongs in the logs.
    console.error("signup failed", err);

    return json({ error: "Signup failed" }, 500);

  }

}


