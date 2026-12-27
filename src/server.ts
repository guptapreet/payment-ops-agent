// The program that `npm run dev` and `npm start` run: settings in, app started, clean stop on a signal.
import { DATA_DIR, GATEWAY, MODEL_LIMITS, PORT, PUBLIC_DEMO } from "./env.js";
import { randomBytes } from "node:crypto";
import { startApp } from "./app.js";
import { StripeTestGateway } from "./gateway/stripe.js";
import { GEMINI_MODEL, geminiOrNull } from "./llm.js";
import { errorText, log } from "./log.js";

const STOP_WITHIN_MS = 25_000; // hosts kill the process soon after asking (Render: 30 s)
const approverCode = process.env.APPROVER_CODE || randomBytes(6).toString("hex");
const startChat = geminiOrNull();

const app = await startApp({
  port: PORT,
  dataDir: DATA_DIR,
  publicDemo: PUBLIC_DEMO,
  approverCode,
  gateway: GATEWAY === "stripe" ? new StripeTestGateway(process.env.STRIPE_SECRET_KEY ?? "", process.env.STRIPE_WEBHOOK_SECRET ?? "") : undefined,
  startChat,
  modelName: startChat && GEMINI_MODEL,
  modelLimits: MODEL_LIMITS,
}).catch((err) => {
  log("error", "start.failed", { error: errorText(err) });
  process.exit(1);
});
log("info", "started", { port: app.port, publicDemo: PUBLIC_DEMO, gateway: GATEWAY, model: startChat ? GEMINI_MODEL : "none, judgement cases go to a person" });
// On your own terminal only. In the public demo there is no code.
if (!PUBLIC_DEMO) console.log(`Payment Ops Agent: http://localhost:${app.port}${process.env.APPROVER_CODE ? "" : `\nApprover code for this start: ${approverCode}`}`);

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    log("info", "stopping", { signal });
    // If something hangs we leave anyway. That is safe: unfinished work is picked up at the next start.
    setTimeout(() => process.exit(1), STOP_WITHIN_MS).unref();
    await app.stop();
    process.exit(0);
  });
}
process.on("unhandledRejection", (err) => log("error", "unhandled", { error: errorText(err) }));
