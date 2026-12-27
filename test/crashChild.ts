// Started by crash.test.ts. Does a refund or a retry, and kills itself right after the gateway has done its part.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { receiveWebhook, tick } from "../src/agent.js";
import { approve, requestApproval } from "../src/approvals.js";
import { openDb } from "../src/db.js";
import { Simulator } from "../src/gateway/simulator.js";

const [dir, what] = process.argv.slice(2);
let clock = new Date();
const db = await openDb(join(dir, "db"));
const sim = new Simulator({ webhookSecret: "s", now: () => clock, file: join(dir, "simulator.json") });

const dieAfter = <A extends unknown[], R>(work: (...a: A) => Promise<R>, statusSql: string) => async (...a: A): Promise<R> => {
  await work(...a); // the money has moved, and the simulator has saved that
  const before = (await db.query<{ status: string }>(statusSql)).rows[0].status;
  writeFileSync(join(dir, "facts.json"), JSON.stringify({ now: clock.toISOString(), before }));
  process.kill(process.pid, "SIGKILL");
  return new Promise(() => {}); // never answers
};
const gateway = Object.assign(Object.create(sim) as Simulator, {
  refund: dieAfter(sim.refund.bind(sim), "SELECT status FROM approvals"),
  payInvoice: dieAfter(sim.payInvoice.bind(sim), "SELECT status FROM scheduled_retries"),
});
const ops = { db, sandbox: "main", gateway, startChat: null, now: () => clock };

const { customerId } = sim.addCustomer("Asha Rao", "Pro", what === "retry" ? ["processing_error"] : []);
sim.collect(sim.addInvoice(customerId, 1_999_00));
for (const w of sim.drainWebhooks()) await receiveWebhook(ops, w.body, w.signature);
await tick(ops);

if (what === "retry") {
  clock = new Date(clock.getTime() + 2 * 3_600_000);
  await tick(ops);
} else {
  const { approvalId } = await requestApproval(ops, { action: "refund", customerId, targetId: sim.customer(customerId).charges[0].id, amount: 999_50 }, { requestedBy: "mcp", reason: "half back" });
  const { rows } = await db.query<{ action_hash: string }>("SELECT action_hash FROM approvals");
  await approve(ops, approvalId, rows[0].action_hash, "preet");
}
