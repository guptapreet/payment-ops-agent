// A fresh simulator with a clock we control, on top of a real (in-memory) Postgres. Used by the tests and the suite.
import { receiveWebhook, tick } from "../src/agent.js";
import { openDb, type Db } from "../src/db.js";
import { Simulator, type SignedWebhook } from "../src/gateway/simulator.js";
import type { StartChat } from "../src/llm.js";
import type { Ops } from "../src/ops.js";

export const SECRET = "whsec_simulator_only";
export const PRICE = 1_999_00; // ₹1,999

export class World {
  clock = new Date("2026-12-22T09:00:00Z");
  sim = new Simulator({ webhookSecret: SECRET, now: () => this.clock });
  ops: Ops;

  constructor(readonly db: Db, startChat: StartChat | null = null) {
    this.ops = { db, sandbox: "main", gateway: this.sim, startChat, now: () => this.clock };
  }
  static async fresh(startChat: StartChat | null = null) {
    return new World(await openDb(), startChat);
  }

  /** A customer with one open invoice whose next payment attempts end as listed. */
  customer(outcomes: string[] = [], amount = PRICE, name = "Asha Rao") {
    const c = this.sim.addCustomer(name, "Pro", outcomes);
    return { ...c, invoiceId: this.sim.addInvoice(c.customerId, amount) };
  }

  /** Delivers waiting webhooks (optionally re-ordered or repeated) and lets the worker finish. */
  async deliver(arrange: (w: SignedWebhook[]) => SignedWebhook[] = (w) => w) {
    for (const w of arrange(this.sim.drainWebhooks())) await receiveWebhook(this.ops, w.body, w.signature);
    await tick(this.ops);
  }

  async pass(hours: number) {
    this.clock = new Date(this.clock.getTime() + hours * 3_600_000);
    await tick(this.ops);
    await this.deliver(); // results of retries come back as webhooks
  }

  async rows<T = any>(sql: string, params: unknown[] = []): Promise<T[]> {
    return (await this.db.query<T>(sql, params)).rows;
  }
  runs(customerId: string) {
    return this.rows("SELECT * FROM runs WHERE customer_id = $1 ORDER BY id", [customerId]);
  }
  approvals(customerId: string) {
    return this.rows("SELECT * FROM approvals WHERE customer_id = $1 ORDER BY id", [customerId]);
  }
  goodCharges(customerId: string) {
    return this.sim.customer(customerId).charges.filter((c) => c.status === "succeeded");
  }
  refunded(customerId: string) {
    return this.sim.customer(customerId).charges.reduce((s, c) => s + c.refunded, 0);
  }
}
