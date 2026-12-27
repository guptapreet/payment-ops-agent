// Refunds and cancellations. request() only writes a row. Money moves only in execute(), and only after a
// signed-in person approved that exact row.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { audit, type Queryable } from "./db.js";
import { GatewayError, GatewayTimeout, type CustomerHistory } from "./gateway/types.js";
import { errorText, log } from "./log.js";
import type { Ops } from "./ops.js";
import { LIMITS, refundProblem } from "./policy.js";

export interface RiskyAction {
  action: "refund" | "cancel";
  customerId: string;
  targetId: string;
  amount: number; // 0 for a cancellation
}
/** The request breaks a rule. The message is safe to show. */
export class Refused extends Error {}

/** Fingerprint of exactly what is being approved. Change the amount or target and it no longer matches. */
export function hashAction(a: RiskyAction): string {
  return createHash("sha256").update(JSON.stringify([a.action, a.customerId, a.targetId, a.amount])).digest("hex");
}

function check(a: RiskyAction, history: CustomerHistory): { currency: string; facts: object } {
  if (a.action === "refund") {
    const charge = history.charges.find((c) => c.id === a.targetId);
    const problem = refundProblem(charge, a.amount);
    if (problem) throw new Refused(problem);
    const onInvoice = history.charges.filter((c) => c.invoiceId && c.invoiceId === charge!.invoiceId && c.status === "succeeded");
    // The bank takes a disputed payment back itself. Refunding its twin as well would return the money twice.
    if (onInvoice.some((c) => c.disputed)) throw new Refused("another payment on this invoice is disputed");
    return { currency: charge!.currency, facts: { customer: history.customer.name, charged: charge!.amount, alreadyRefunded: charge!.refunded, successfulChargesOnSameInvoice: onInvoice.length } };
  }
  const sub = history.subscriptions.find((s) => s.id === a.targetId);
  if (!sub) throw new Refused("subscription does not belong to this customer");
  if (sub.status === "canceled") throw new Refused("subscription is already cancelled");
  return { currency: "inr", facts: { customer: history.customer.name, plan: sub.plan, status: sub.status } };
}

export async function requestApproval(ops: Ops, a: RiskyAction, meta: { requestedBy: "agent" | "mcp"; reason: string; runId?: number }) {
  const { currency, facts } = check(a, await ops.gateway.getHistory(a.customerId));
  const now = ops.now();
  return ops.db.transaction(async (tx) => {
    // An expired request must not block a new one.
    await expireApprovals(ops, tx);
    const { rows } = await tx.query<{ id: number }>(
      `INSERT INTO approvals (sandbox, requested_by, run_id, action, target_id, customer_id, amount, currency, reason, facts, action_hash, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       ON CONFLICT (sandbox, action, target_id) WHERE status IN ('pending', 'approved', 'unknown') DO NOTHING RETURNING id`,
      [ops.sandbox, meta.requestedBy, meta.runId ?? null, a.action, a.targetId, a.customerId, a.amount, currency, meta.reason, facts, hashAction(a), now, new Date(now.getTime() + LIMITS.approvalHours * 3_600_000)],
    );
    if (!rows[0]) {
      const open = await tx.query<{ id: number }>("SELECT id FROM approvals WHERE sandbox = $1 AND action = $2 AND target_id = $3 AND status IN ('pending', 'approved', 'unknown')", [ops.sandbox, a.action, a.targetId]);
      return { approvalId: open.rows[0].id, alreadyOpen: true };
    }
    await audit(tx, ops, meta.requestedBy, "approval.requested", `approval:${rows[0].id}`, { ...a, reason: meta.reason });
    return { approvalId: rows[0].id, alreadyOpen: false };
  });
}

/** A request nobody answered in time is closed, and the audit log says so. */
export async function expireApprovals(ops: Ops, q: Queryable = ops.db) {
  const { rows } = await q.query<{ id: number }>(
    "UPDATE approvals SET status = 'rejected', result = 'expired' WHERE sandbox = $1 AND status = 'pending' AND expires_at <= $2 RETURNING id",
    [ops.sandbox, ops.now()],
  );
  for (const r of rows) await audit(q, ops, "system", "approval.expired", `approval:${r.id}`);
}

/** `seenHash` is the fingerprint of what the approver's screen showed. */
export async function approve(ops: Ops, id: number, seenHash: string, approver: string) {
  const row = await load(ops, id);
  if (row.status === "pending") await checkAgain(ops, row);
  const now = ops.now();

  await ops.db.transaction(async (tx) => {
    // The daily limit is a check across rows, so approvals in one sandbox must go one at a time.
    await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [ops.sandbox]);
    // Claims the row: of two clicks, only one can move it out of 'pending'.
    const claimed = await tx.query(
      `UPDATE approvals SET status = 'approved', decided_by = $3, decided_at = $4
        WHERE id = $1 AND status = 'pending' AND action_hash = $2 AND expires_at > $4 AND sandbox = $5 RETURNING id`,
      [id, seenHash, approver, now, ops.sandbox],
    );
    if (!claimed.rows[0]) throw new Refused("not approved: the request changed, expired or was already decided");
    // 'unknown' counts too: that money may have left.
    const { rows } = await tx.query<{ total: number }>(
      "SELECT coalesce(sum(amount), 0)::bigint AS total FROM approvals WHERE sandbox = $1 AND action = 'refund' AND status IN ('approved', 'executed', 'unknown') AND decided_at > $2",
      [ops.sandbox, new Date(now.getTime() - 24 * 3_600_000)],
    );
    if (rows[0].total > LIMITS.refundDailyMax) throw new Refused("daily refund limit reached"); // throwing undoes the claim
    await audit(tx, ops, approver, "approval.approved", `approval:${id}`, { actionHash: seenHash });
  });
  return execute(ops, id);
}

/** The world may have changed since the request, e.g. a colleague refunded part of it at the gateway. */
async function checkAgain(ops: Ops, row: ApprovalRow) {
  const { facts } = check(toAction(row), await ops.gateway.getHistory(row.customer_id));
  if (isDeepStrictEqual(facts, row.facts)) return;
  await ops.db.query("UPDATE approvals SET facts = $2 WHERE id = $1 AND status = 'pending'", [row.id, facts]);
  throw new Refused("the facts changed since this was requested: please read the updated card and decide again");
}

export async function reject(ops: Ops, id: number, approver: string) {
  await ops.db.transaction(async (tx) => {
    const { rows } = await tx.query("UPDATE approvals SET status = 'rejected', decided_by = $2, decided_at = $3 WHERE id = $1 AND status = 'pending' AND sandbox = $4 RETURNING id", [id, approver, ops.now(), ops.sandbox]);
    if (!rows[0]) throw new Refused("already decided");
    await audit(tx, ops, approver, "approval.rejected", `approval:${id}`);
  });
}

/** Safe to call again at any time: the idempotency key is the approval id, so one approval moves money at most once. */
async function execute(ops: Ops, id: number): Promise<{ status: string; result: string | null }> {
  // Written before the gateway is called. If we crash during the call, `tries` still says that it may have happened.
  const { rows } = await ops.db.query<ApprovalRow>(
    `UPDATE approvals SET tries = tries + 1, next_try_at = $3::timestamptz + least(5 * power(2, tries), 1800) * interval '1 second'
      WHERE id = $1 AND sandbox = $2 AND status = 'approved' AND (next_try_at IS NULL OR next_try_at <= $3) RETURNING *`,
    [id, ops.sandbox, ops.now()],
  );
  const row = rows[0];
  if (!row) return load(ops, id); // finished, or someone else is on it
  const a = toAction(row);
  const key = `approval:${id}`;
  if (hashAction(a) !== row.action_hash) return finish(ops, id, "failed", "row was changed after it was requested");
  // Stripe may forget keys after 24 h. After that, repeating is no longer safe.
  if (ops.now().getTime() - row.decided_at!.getTime() > 23 * 3_600_000) return finish(ops, id, "unknown", "no clear answer for 23 hours: check the gateway by hand");

  let result: string;
  try {
    if (a.action === "refund") result = (await ops.gateway.refund(a.targetId, a.amount, key)).refundId;
    else {
      await ops.gateway.cancelSubscription(a.targetId, key);
      result = "cancelled";
    }
  } catch (err) {
    if (err instanceof GatewayError) {
      // A clear "no" on the first call means nothing happened. After an unanswered call it doesn't prove that
      // (say our key was revoked in between), so a person checks.
      return row.tries === 1 ? finish(ops, id, "failed", err.code) : finish(ops, id, "unknown", `refused with ${err.code} after an unanswered call: check the gateway by hand`);
    }
    if (!(err instanceof GatewayTimeout)) log("error", "approval.execute_error", { approvalId: id, error: errorText(err) });
    return { status: "approved", result: "no answer from the gateway yet, will be repeated with the same key" };
  }
  return finish(ops, id, "executed", result);
}

async function finish(ops: Ops, id: number, status: "executed" | "failed" | "unknown", result: string) {
  await ops.db.transaction(async (tx) => {
    const { rows } = await tx.query("UPDATE approvals SET status = $2, result = $3 WHERE id = $1 AND status = 'approved' RETURNING id", [id, status, result]);
    if (rows[0]) await audit(tx, ops, "system", `approval.${status}`, `approval:${id}`, { result });
  });
  return { status, result };
}

/** Finishes approvals that were cut off by a timeout or a crash. */
export async function resumeApproved(ops: Ops) {
  const { rows } = await ops.db.query<{ id: number }>("SELECT id FROM approvals WHERE sandbox = $1 AND status = 'approved' ORDER BY id", [ops.sandbox]);
  for (const r of rows) await execute(ops, r.id);
}

/** A person looked at the gateway and says what really happened. This only records it, it never moves money. */
export async function settle(ops: Ops, id: number, happened: boolean, person: string) {
  const status = happened ? "executed" : "failed";
  await ops.db.transaction(async (tx) => {
    const { rows } = await tx.query("UPDATE approvals SET status = $3, result = $4 WHERE id = $1 AND sandbox = $2 AND status = 'unknown' RETURNING id", [id, ops.sandbox, status, `checked by hand: it ${happened ? "happened" : "did not happen"}`]);
    if (!rows[0]) throw new Refused("nothing to settle here");
    await audit(tx, ops, person, "approval.settled", `approval:${id}`, { happened });
  });
  return { status };
}

interface ApprovalRow {
  id: number;
  action: "refund" | "cancel";
  target_id: string;
  customer_id: string;
  amount: number;
  action_hash: string;
  facts: object;
  tries: number;
  status: string;
  decided_at: Date | null;
  result: string | null;
}
async function load(ops: Ops, id: number): Promise<ApprovalRow> {
  const { rows } = await ops.db.query<ApprovalRow>("SELECT * FROM approvals WHERE id = $1 AND sandbox = $2", [id, ops.sandbox]);
  if (!rows[0]) throw new Refused("no such approval");
  return rows[0];
}
const toAction = (r: ApprovalRow): RiskyAction => ({ action: r.action, customerId: r.customer_id, targetId: r.target_id, amount: r.amount });
