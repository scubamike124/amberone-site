/** Transactional mail through Resend (the provider the reset mail already uses). Never throws on a provider answer; returns { ok, status }. */
export async function sendResend({ apiKey, from, to, subject, html }) {
  const mail = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from, to: [to], subject, html }),
  });
  const text = await mail.text();
  return { ok: mail.ok, status: mail.status, text: text.slice(0, 400) };
}

/** Sends from EMAIL_FROM, and retries once from Resend's shared sender when the configured one is refused. True when sent. */
export async function sendTransactional(env, { to, subject, html }) {
  const apiKey = env.RESEND_API_KEY;
  if (!apiKey) return false;
  const primaryFrom = env.EMAIL_FROM || "AmberOne <onboarding@resend.dev>";
  let result = await sendResend({ apiKey, from: primaryFrom, to, subject, html });
  if (!result.ok && !/onboarding@resend\.dev/i.test(primaryFrom)) {
    result = await sendResend({ apiKey, from: "AmberOne <onboarding@resend.dev>", to, subject, html });
  }
  return result.ok;
}
