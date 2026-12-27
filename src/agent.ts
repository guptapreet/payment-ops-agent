// One run: webhook event -> facts -> decision -> action.
import { expireApprovals, requestApproval, Refused, resumeApproved } from "./approvals.js";
import { audit } from "./db.js";
import { GatewayError, type GatewayEvent } from "./gateway/types.js";
import { investigate } from "./investigate.js";
import { log } from "./log.js";
import { backoffMs, type Ops } from "./ops.js";
import { decideDispute, decideFailedPayment, decideMessage, decidePaid, failedPaymentRules, type Decision, type PolicyResult, type Template } from "./policy.js";
import { Trace, type DecidedBy } from "./trace.js";

const MAX_EVENT_ATTEMPTS = 8; // with the growing waits this covers a gateway outage of about ten minutes
const MAX_RETRY_TRIES = 12; // about an hour and a half without a clear answer

// Customers only ever get these fixed texts. The model never writes to them.
const TEMPLATES: Record<Template, string> = {
  update_payment_method: "Your last payment didn't go through. Please update your payment method in your account settings.",
  authenticate_payment: "Your bank needs you to confirm this payment. Please open your account settings to finish it.",
};

/** Verify and store. The HTTP handler answers 200 after this; the work happens later. */
export async function receiveWebhook(ops: Ops, body: string, signature: string): Promise<{ duplicate: boolean }> {
  const e = await ops.gateway.parseWebhook(body, signature); // throws BadSignature
  const { rows } = await ops.db.query(
    "INSERT INTO webhook_events (id, sandbox, type, customer_id, object_id, received_at) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (id) DO NOTHING RETURNING id",
    [e.id, ops.sandbox, e.type, e.customerId, e.objectId, ops.now()],
  );
  return { duplicate: rows.length === 0 };
}

/** The worker's loop body: new events, due retries, approvals that were cut off. */
export async function tick(ops: Ops) {
  while (await processNextEvent(ops));
  await runDueRetries(ops);
  await expireApprovals(ops);
  await resumeApproved(ops);
}

/** After a restart nothing is really "in progress", so put it back in the queue. Every effect below is safe to repeat. */
export async function recoverAfterRestart(ops: Pick<Ops, "db">) {
  await ops.db.query("UPDATE webhook_events SET status = 'received' WHERE status = 'processing'");
  await ops.db.query("UPDATE scheduled_retries SET status = 'scheduled' WHERE status = 'running'");
  await ops.db.query("UPDATE runs SET status = 'error', reason = 'server stopped during this run' WHERE status = 'running'");
}

export async function processNextEvent(ops: Ops): Promise<boolean> {
  // Claims one event. Two workers can't take the same one.
  const { rows } = await ops.db.query<{ id: string; type: string; customer_id: string | null; object_id: string; attempts: number }>(
    `UPDATE webhook_events SET status = 'processing', attempts = attempts + 1
      WHERE id = (SELECT id FROM webhook_events WHERE sandbox = $1 AND status = 'received' AND (next_try_at IS NULL OR next_try_at <= $2) ORDER BY received_at LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING id, type, customer_id, object_id, attempts`,
    [ops.sandbox, ops.now()],
  );
  const row = rows[0];
  if (!row) return false;
  const event: GatewayEvent = { id: row.id, type: row.type, customerId: row.customer_id, objectId: row.object_id };
  let status = "done";
  try {
    await handleEvent(ops, event);
  } catch (err) {
    // Usually the gateway is down for a moment, so wait longer each time.
    status = row.attempts < MAX_EVENT_ATTEMPTS ? "received" : "failed";
    log("warn", "event.error", { sandbox: ops.sandbox, eventId: event.id, attempt: row.attempts, error: String(err).slice(0, 300) });
    if (status === "failed") {
      await audit(ops.db, ops, "system", "event.failed", event.id, { error: String(err).slice(0, 300) });
      // A failed payment must never disappear: a person gets it.
      await giveToPerson(ops, event.type, { customerId: event.customerId!, objectId: event.objectId }, `could not be handled after ${row.attempts} tries, please check the gateway`);
    }
  }
  await ops.db.query("UPDATE webhook_events SET status = $2, next_try_at = $3 WHERE id = $1", [event.id, status, new Date(ops.now().getTime() + backoffMs(row.attempts))]);
  return true;
}

const HANDLED = ["invoice.payment_failed", "invoice.paid", "charge.dispute.created", "support.message"];

async function handleEvent(ops: Ops, event: GatewayEvent) {
  if (!HANDLED.includes(event.type) || !event.customerId) return;
  const customerId = event.customerId;
  const lookedAt = ops.now(); // before the look-up: a message written while the model thinks counts as new
  if (event.type === "invoice.paid") {
    await ops.db.query("UPDATE scheduled_retries SET status = 'cancelled' WHERE invoice_id = $1 AND sandbox = $2 AND status = 'scheduled'", [event.objectId, ops.sandbox]);
    // The normal "it was paid" event needs no decision, so it isn't counted as a run.
    if (!decidePaid(await ops.gateway.getInvoice(event.objectId), await ops.gateway.getHistory(customerId))) return;
  }

  const trace = await Trace.start(ops, { trigger: event.type, eventId: event.id, customerId, objectId: event.objectId });
  try {
    // Always the current state from the gateway, never the event's content: events arrive late and out of order.
    const { invoice, history } = await trace.step(
      "look_up",
      async () => ({
        invoice: event.type.startsWith("invoice.") ? await ops.gateway.getInvoice(event.objectId) : null,
        history: await ops.gateway.getHistory(customerId),
      }),
      (r) => ({ invoice: r.invoice, charges: r.history.charges.length, disputes: r.history.disputes.length, messages: r.history.messages.length }),
    );

    const policy = await trace.step("policy", async (): Promise<PolicyResult> => {
      if (event.type === "invoice.payment_failed") return decideFailedPayment(invoice!, history, ops.now());
      if (event.type === "charge.dispute.created") return decideDispute(event.objectId, history, ops.now());
      if (event.type === "support.message") return decideMessage();
      return decidePaid(invoice!, history) ?? { kind: "decided", decision: { action: "no_action", reason: "paid once, nothing to do" } };
    }, (r) => r);

    const { decision, decidedBy } = policy.kind === "decided"
      ? { decision: policy.decision, decidedBy: "policy" as DecidedBy }
      : await investigate(ops, trace, event, policy, history);
    await carryOut(ops, trace, { customerId, objectId: event.objectId, attempt: (invoice?.attemptCount ?? 0) + 1, lookedAt }, decision, decidedBy);
  } catch (err) {
    await trace.fail(err);
    throw err;
  }
}

/** Does the decision. Each branch is safe to run twice. */
async function carryOut(ops: Ops, trace: Trace, on: { customerId: string; objectId: string; attempt: number; lookedAt: Date }, d: Decision, decidedBy: DecidedBy) {
  const now = ops.now();
  let final = d;
  await trace.step("act", async () => {
    switch (d.action) {
      case "retry":
        await ops.db.query(
          "INSERT INTO scheduled_retries (invoice_id, attempt, sandbox, customer_id, due_at, created_at) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING",
          [on.objectId, on.attempt, ops.sandbox, on.customerId, new Date(now.getTime() + d.delayHours * 3_600_000), on.lookedAt],
        );
        break;
      case "notify":
        await ops.db.query("INSERT INTO notifications (dedupe_key, sandbox, customer_id, template, body, created_at) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING", [`${on.objectId}:${d.template}`, ops.sandbox, on.customerId, d.template, TEMPLATES[d.template], now]);
        break;
      case "request_refund":
      case "request_cancel":
        try {
          const a = d.action === "request_refund"
            ? { action: "refund" as const, customerId: on.customerId, targetId: d.chargeId, amount: d.amount }
            : { action: "cancel" as const, customerId: on.customerId, targetId: d.subscriptionId, amount: 0 };
          await requestApproval(ops, a, { requestedBy: "agent", reason: d.reason, runId: trace.runId });
        } catch (err) {
          if (!(err instanceof Refused)) throw err;
          final = { action: "escalate", reason: `could not request ${d.action}: ${err.message}` };
        }
        break;
      // escalate: the run itself shows up under "Needs a person". no_action: nothing.
    }
    await audit(ops.db, ops, "agent", `decision.${final.action}`, on.objectId, { runId: trace.runId, decidedBy, reason: final.reason });
  }, () => ({ did: final.action }));
  await trace.finish(final, final === d ? decidedBy : "fallback");
}

async function giveToPerson(ops: Ops, trigger: string, on: { customerId: string; objectId: string }, reason: string) {
  const trace = await Trace.start(ops, { trigger, ...on });
  await carryOut(ops, trace, { ...on, attempt: 0, lookedAt: ops.now() }, { action: "escalate", reason }, "policy");
}

export async function runDueRetries(ops: Ops) {
  for (;;) {
    // Claims one due retry. `tries` is saved before the gateway is called.
    const { rows } = await ops.db.query<{ invoice_id: string; attempt: number; customer_id: string; created_at: Date; tries: number }>(
      `UPDATE scheduled_retries SET status = 'running', tries = tries + 1
        WHERE (invoice_id, attempt) = (SELECT invoice_id, attempt FROM scheduled_retries
                                        WHERE sandbox = $1 AND status = 'scheduled' AND due_at <= $2 AND (next_try_at IS NULL OR next_try_at <= $2)
                                        ORDER BY due_at LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING invoice_id, attempt, customer_id, created_at, tries`,
      [ops.sandbox, ops.now()],
    );
    const r = rows[0];
    if (!r) return;
    const setStatus = (s: string, nextTry: Date | null = null) =>
      ops.db.query("UPDATE scheduled_retries SET status = $3, next_try_at = $4 WHERE invoice_id = $1 AND attempt = $2", [r.invoice_id, r.attempt, s, nextTry]);
    const stop = async (reason: string) => {
      await giveToPerson(ops, "retry_worker", { customerId: r.customer_id, objectId: r.invoice_id }, reason);
      await setStatus("cancelled"); // last, so a crash in between repeats the hand-over instead of losing it
    };

    try {
      const invoice = await ops.gateway.getInvoice(r.invoice_id);
      const history = await ops.gateway.getHistory(r.customer_id);
      if (invoice.status !== "open" || invoice.attemptCount >= r.attempt) {
        await setStatus("done"); // paid meanwhile, or this attempt already happened before a timeout
        await audit(ops.db, ops, "agent", "retry.not_needed", r.invoice_id, { attempt: r.attempt, invoiceStatus: invoice.status, attemptCount: invoice.attemptCount });
        continue;
      }
      // Days have passed since the decision, so the rules run again right before charging.
      const again = failedPaymentRules(invoice, history);
      const newMessage = history.messages.some((m) => Date.parse(m.createdAt) > r.created_at.getTime());
      const leaving = await ops.db.query("SELECT 1 FROM approvals WHERE sandbox = $1 AND customer_id = $2 AND action = 'cancel' AND status IN ('pending', 'approved', 'unknown')", [ops.sandbox, r.customer_id]);
      const problem = again.action !== "retry" ? `retry stopped: ${again.reason}`
        : newMessage ? "customer wrote to us before the retry was due"
        : leaving.rows.length ? "retry stopped: a cancellation is waiting for this customer"
        : null;
      if (problem) {
        await stop(problem);
        continue;
      }
      const result = await ops.gateway.payInvoice(r.invoice_id, `retry:${r.invoice_id}:${r.attempt}`);
      await setStatus("done");
      await audit(ops.db, ops, "agent", "retry.attempted", r.invoice_id, { attempt: r.attempt, amount: invoice.amount, ...result });
    } catch (err) {
      if (err instanceof GatewayError) {
        await stop(`the gateway refused the retry: ${err.code}`);
        continue;
      }
      // No clear answer (timeout, network). Repeat later with the same key; other customers' retries go on meanwhile.
      await audit(ops.db, ops, "system", "retry.no_answer", r.invoice_id, { attempt: r.attempt, tries: r.tries, error: String(err).slice(0, 300) });
      if (r.tries >= MAX_RETRY_TRIES) await stop(`no clear answer from the gateway after ${r.tries} tries: check there whether the customer was charged`);
      else await setStatus("scheduled", new Date(ops.now().getTime() + backoffMs(r.tries)));
    }
  }
}
