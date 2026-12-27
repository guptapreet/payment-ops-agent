// One row per run, one row per step. Steps are written as they happen, so a crashed run still shows how far it got.
import { GatewayError, GatewayTimeout } from "./gateway/types.js";
import { ModelUnavailable } from "./llm.js";
import type { Ops } from "./ops.js";
import type { Decision } from "./policy.js";

export type DecidedBy = "policy" | "llm" | "fallback";

export class Trace {
  private n = 0;
  private started = performance.now();
  usage = { modelCalls: 0, inputTokens: 0, outputTokens: 0 };
  private constructor(private ops: Ops, readonly runId: number) {}

  static async start(ops: Ops, about: { trigger: string; eventId?: string; customerId: string | null; objectId: string }) {
    const { rows } = await ops.db.query<{ id: number }>(
      "INSERT INTO runs (sandbox, trigger, event_id, customer_id, object_id, started_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
      [ops.sandbox, about.trigger, about.eventId ?? null, about.customerId, about.objectId, ops.now()],
    );
    return new Trace(ops, rows[0].id);
  }

  /** Runs `work`, times it and records what `describe` says about the result. */
  async step<T>(name: string, work: () => Promise<T>, describe: (r: T) => object, tokens: (r: T) => number = () => 0): Promise<T> {
    const t = performance.now();
    try {
      const result = await work();
      await this.write(name, describe(result), performance.now() - t, tokens(result));
      return result;
    } catch (err) {
      await this.write(name, { error: err instanceof GatewayError || err instanceof GatewayTimeout || err instanceof ModelUnavailable ? err.message : "internal error" }, performance.now() - t, 0);
      throw err;
    }
  }

  private async write(name: string, detail: object, ms: number, tokens: number) {
    await this.ops.db.query("INSERT INTO run_steps (run_id, n, name, detail, ms, tokens) VALUES ($1, $2, $3, $4, $5, $6)", [this.runId, ++this.n, name, detail, Math.round(ms), tokens]);
  }

  async finish(d: Decision, decidedBy: DecidedBy) {
    const u = this.usage;
    await this.ops.db.query(
      `UPDATE runs SET status = 'done', action = $2, reason = $3, decided_by = $4, urgent = $5, latency_ms = $6,
              model_calls = $7, input_tokens = $8, output_tokens = $9 WHERE id = $1`,
      [this.runId, d.action, d.reason, decidedBy, d.action === "escalate" && !!d.urgent, Math.round(performance.now() - this.started), u.modelCalls, u.inputTokens, u.outputTokens],
    );
  }

  async fail(err: unknown) {
    await this.ops.db.query("UPDATE runs SET status = 'error', reason = $2, latency_ms = $3 WHERE id = $1", [this.runId, err instanceof GatewayError || err instanceof GatewayTimeout ? `gateway problem, will be tried again: ${err.message}` : "internal error, will be tried again", Math.round(performance.now() - this.started)]);
  }
}
