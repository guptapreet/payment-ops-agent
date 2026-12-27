// Everything the page shows, for one sandbox. Reads only.
import type { Ops } from "./ops.js";

export async function dashboard(ops: Ops) {
  const q = async (sql: string) => (await ops.db.query<any>(sql, [ops.sandbox])).rows;
  const [stats] = await q(`
    SELECT count(*)::int AS runs,
           count(*) FILTER (WHERE action IN ('retry', 'notify', 'no_action'))::int AS auto,
           count(*) FILTER (WHERE action IN ('escalate', 'request_refund', 'request_cancel'))::int AS person,
           count(*) FILTER (WHERE status = 'error')::int AS errors,
           percentile_cont(0.5) WITHIN GROUP (ORDER BY latency_ms)::int AS median_ms,
           coalesce(sum(model_calls), 0)::int AS model_calls
      FROM runs WHERE sandbox = $1 AND status <> 'running'`);
  return {
    stats,
    now: ops.now().toISOString(),
    // Open ones first; they must never be cut off by the limit.
    approvals: await q(`SELECT id, requested_by, run_id, action, target_id, customer_id, amount, reason, facts, action_hash, status, tries, decided_by, result, expires_at
                          FROM approvals WHERE sandbox = $1 ORDER BY (status IN ('pending', 'approved', 'unknown')) DESC, id DESC LIMIT 60`),
    runs: await q("SELECT id, trigger, customer_id, object_id, status, decided_by, action, reason, urgent, latency_ms, model_calls FROM runs WHERE sandbox = $1 ORDER BY id DESC LIMIT 40"),
    retries: await q("SELECT invoice_id, customer_id, attempt, due_at, tries FROM scheduled_retries WHERE sandbox = $1 AND status IN ('scheduled', 'running') ORDER BY due_at LIMIT 30"),
    notifications: await q("SELECT customer_id, body, created_at FROM notifications WHERE sandbox = $1 ORDER BY created_at DESC LIMIT 20"),
    audit: await q("SELECT id, at, actor, event, subject, detail FROM audit_log WHERE sandbox = $1 ORDER BY id DESC LIMIT 60"),
  };
}

export async function runSteps(ops: Ops, runId: string) {
  return (await ops.db.query("SELECT n, name, detail, ms, tokens FROM run_steps JOIN runs ON runs.id = run_id WHERE run_id = $1 AND sandbox = $2 ORDER BY n", [runId, ops.sandbox])).rows;
}
