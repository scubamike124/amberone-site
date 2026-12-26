// Cloudflare Cron Trigger (every minute) that calls POST /api/cron/reminders. Adapted from amberone-site
// cron-worker/index.js @ c222800. Deploying it is a separate, explicitly authorized step.
export default {
  async scheduled(_event, env) {
    const secret = env.CRON_SECRET;
    if (!secret || !env.CALENDAR_CRON_URL) throw new Error("Calendar cron not configured");
    const response = await fetch(env.CALENDAR_CRON_URL, { method: "POST", headers: { "X-Cron-Secret": secret } });
    // A failed callback must fail the scheduled invocation, not appear successful.
    if (!response.ok) throw new Error(`Calendar cron callback failed: HTTP ${response.status}`);
  },
  async fetch() {
    return Response.json({ ok: true, service: "amber-calendar-reminders-cron", cadence: "* * * * *" });
  },
};
