import test from "node:test";
import assert from "node:assert/strict";
import { onRequestGet } from "../functions/api/health.js";
import worker from "../cron-worker/index.js";
import { newDb } from "./helpers.mjs";

test("health checks actual D1 connectivity and does not claim readiness for broken bindings", async () => {
  for (const DB of [undefined, { prepare() { throw Error("private database detail"); } }]) {
    const response = await onRequestGet({ env: { DB } });
    const body = await response.json();
    assert.equal(response.status, 503);
    assert.equal(body.ok, false);
    assert.equal(body.db, false);
    assert.ok(!JSON.stringify(body).includes("private database detail"));
  }
  const response = await onRequestGet({ env: { DB: await newDb() } });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).db, true);
});

test("scheduled cron surfaces configuration and HTTP failures instead of silently succeeding", async () => {
  const oldFetch = globalThis.fetch;
  try {
    await assert.rejects(worker.scheduled({}, {}), /not configured/);
    globalThis.fetch = async () => new Response("private details", { status: 503 });
    await assert.rejects(worker.scheduled({}, { CRON_SECRET: "local-test", CALENDAR_CRON_URL: "https://example.test/cron" }), /503/);
    globalThis.fetch = async () => new Response(null, { status: 200 });
    await worker.scheduled({}, { CRON_SECRET: "local-test", CALENDAR_CRON_URL: "https://example.test/cron" });
  } finally { globalThis.fetch = oldFetch; }
});
