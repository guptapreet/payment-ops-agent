// A sandbox is one separate world: its own simulator (customers, payments, webhook secret), its own clock and its
// own rows in the database. Locally there is one, "main". In the public demo each visitor gets a fresh one, so
// nobody can see or approve anything of anybody else.
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { tick } from "./agent.js";
import type { Db } from "./db.js";
import { Simulator } from "./gateway/simulator.js";
import type { PaymentsGateway } from "./gateway/types.js";
import { HttpError } from "./http.js";
import type { StartChat } from "./llm.js";
import { errorText, log } from "./log.js";
import { takeModelCall, type ModelLimits } from "./modelBudget.js";
import type { Ops } from "./ops.js";

export const MAIN = "main";
const MAX_LIVE = 100;
const IDLE_MS = 60 * 60_000; // removed after an hour without a visit
const IDLE_WHEN_FULL_MS = 5 * 60_000;
const QUIET_TICK_MS = 5_000; // look for due retries this often when no webhook is waiting

export class Sandbox {
  lastSeen = Date.now();
  private skippedMs = 0; // the demo's "skip 3 days" button
  private lastTick = 0;
  working: Promise<void> | null = null;
  readonly ops: Ops;

  constructor(readonly id: string, shared: Shared, readonly sim: Simulator | null, gateway: PaymentsGateway, private sendWebhook: SendWebhook) {
    this.ops = { db: shared.db, sandbox: id, gateway, startChat: shared.startChat, takeModelCall: () => takeModelCall(shared.db, shared.modelLimits, id), now: this.now };
  }
  now = () => new Date(Date.now() + this.skippedMs);
  skipDays(days: number) {
    this.skippedMs += days * 86_400_000 + 60_000;
    this.lastTick = 0;
  }

  /** Called twice a second. */
  async poll() {
    if (this.sim?.state.outbox.length) await this.deliverWebhooks();
    const nobodyLooks = this.id !== MAIN && Date.now() - this.lastSeen > 2 * 60_000; // their work waits until they return
    if (!nobodyLooks && Date.now() - this.lastTick >= QUIET_TICK_MS) this.work();
  }

  /** One tick at a time per sandbox. Two at once would also be safe, just wasteful. */
  work(): Promise<void> {
    this.lastTick = Date.now();
    return (this.working ??= tick(this.ops)
      .catch((err) => log("error", "worker.error", { sandbox: this.id, error: errorText(err) }))
      .finally(() => (this.working = null)));
  }

  /** The simulator sends its webhooks over real HTTP, like a provider would, and keeps them until we answer 200. */
  private async deliverWebhooks() {
    for (const w of this.sim!.waitingWebhooks()) {
      const ok = await this.sendWebhook(this.id, w.body, w.signature).catch(() => false);
      if (!ok) return log("warn", "webhook.not_delivered", { sandbox: this.id });
      this.sim!.webhookDelivered(w.body);
    }
  }
}

type SendWebhook = (sandbox: string, body: string, signature: string) => Promise<boolean>;
interface Shared {
  db: Db;
  startChat: StartChat | null;
  modelLimits: ModelLimits;
}

export class Sandboxes {
  private live = new Map<string, Sandbox>();
  constructor(private shared: Shared, private sendWebhook: SendWebhook) {}

  get = (id: string) => this.live.get(id);
  all = () => [...this.live.values()];

  /** The one local sandbox. `gateway` is Stripe, or left out for the simulator. */
  openMain(dataDir: string | null, gateway?: PaymentsGateway): Sandbox {
    return this.add(MAIN, gateway, dataDir ? join(dataDir, "simulator.json") : undefined);
  }

  openVisitor(): Sandbox {
    if (this.live.size >= MAX_LIVE) {
      const oldest = this.all().filter((s) => !s.working).sort((a, b) => a.lastSeen - b.lastSeen)[0];
      if (!oldest || Date.now() - oldest.lastSeen < IDLE_WHEN_FULL_MS) throw new HttpError(503, "The demo is full right now. Please try again in a few minutes.", 300);
      this.live.delete(oldest.id);
    }
    return this.add(randomBytes(9).toString("hex"));
  }

  private add(id: string, gateway?: PaymentsGateway, file?: string): Sandbox {
    // The simulator needs the sandbox's clock, and the sandbox needs the simulator.
    let box: Sandbox;
    const sim = gateway ? null : new Simulator({ webhookSecret: randomBytes(16).toString("hex"), now: () => box.now(), file, latencyMs: 30 });
    box = new Sandbox(id, this.shared, sim, gateway ?? sim!, this.sendWebhook);
    this.live.set(id, box);
    return box;
  }

  /** Forgets idle visitors and deletes rows nobody can reach any more. The audit log stays: it is append-only. */
  async cleanUp() {
    for (const s of this.all()) if (s.id !== MAIN && !s.working && Date.now() - s.lastSeen > IDLE_MS) this.live.delete(s.id);
    const keep = [MAIN, ...this.live.keys()];
    await this.shared.db.transaction(async (tx) => {
      await tx.query("DELETE FROM approvals WHERE sandbox <> ALL($1)", [keep]);
      await tx.query("DELETE FROM run_steps WHERE run_id IN (SELECT id FROM runs WHERE sandbox <> ALL($1))", [keep]);
      for (const table of ["runs", "scheduled_retries", "notifications", "webhook_events"]) await tx.query(`DELETE FROM ${table} WHERE sandbox <> ALL($1)`, [keep]);
    });
  }
}
