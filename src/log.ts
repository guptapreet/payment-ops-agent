// One JSON object per line, so a host's log search can filter on any field.
// Callers pass ids, codes and timings. Never bodies, cookies, headers or customer text.
const SECRET_NAMES = ["GEMINI_API_KEY", "APPROVER_CODE", "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"];

/** Second line of defence: if a library puts one of our keys into an error text, it is cut out here. */
export function redact(text: string): string {
  for (const name of SECRET_NAMES) {
    const value = process.env[name];
    if (value && value.length >= 6) text = text.replaceAll(value, `[${name}]`);
  }
  return text;
}

export function log(level: "info" | "warn" | "error", event: string, fields: Record<string, unknown> = {}) {
  if (process.env.LOG === "off") return; // tests
  process.stdout.write(redact(JSON.stringify({ at: new Date().toISOString(), level, event, ...fields })) + "\n");
}

export const errorText = (err: unknown) => String(err instanceof Error ? (err.stack ?? err) : err).slice(0, 1500);
