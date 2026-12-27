// The promise that matters most: no double charge and no double refund, whatever is repeated or cut off.
import assert from "node:assert/strict";
import { test } from "node:test";
import { receiveWebhook, recoverAfterRestart, runDueRetries, tick } from "../src/agent.js";
import { approve, reject, requestApproval, Refused, resumeApproved, settle } from "../src/approvals.js";
import { GatewayError, GatewayTimeout } from "../src/gateway/types.js";
import { PRICE, World } from "./world.js";

/** A customer who paid once, with an open refund request for the full amount. */
async function pendingRefund(w: World, amount = PRICE) {
  const c = w.customer([], amount);
  w.sim.collect(c.invoiceId);
  await w.deliver();
  const chargeId = w.goodCharges(c.customerId)[0].id;
  const { approvalId } = await requestApproval(w.ops, { action: "refund", customerId: c.customerId, targetId: chargeId, amount }, { requestedBy: "mcp", reason: "test refund" });
  const [row] = await w.approvals(c.customerId);
  return { ...c, chargeId, approvalId, hash: row.action_hash as string };
}

test("same webhook delivered 5 times at once: one run, one scheduled retry, one extra charge", async () => {
  const w = await World.fresh();
  const c = w.customer(["insufficient_funds"]);
  w.sim.collect(c.invoiceId);
  const [hook] = w.sim.drainWebhooks();
  await Promise.all(Array.from({ length: 5 }, () => receiveWebhook(w.ops, hook.body, hook.signature)));
  await Promise.all([tick(w.ops), tick(w.ops), tick(w.ops)]);
  assert.equal((await w.runs(c.customerId)).length, 1);

  w.clock = new Date(w.clock.getTime() + 73 * 3_600_000);
  await Promise.all([runDueRetries(w.ops), runDueRetries(w.ops), runDueRetries(w.ops)]);
  assert.equal(w.goodCharges(c.customerId).length, 1);
});

test("retry whose answer is lost: charged once, even if the 'paid' webhook is lost too", async () => {
  const w = await World.fresh();
  const c = w.customer(["processing_error"]);
  w.sim.collect(c.invoiceId);
  await w.deliver();
  w.clock = new Date(w.clock.getTime() + 2 * 3_600_000);
  w.sim.loseNextResponse = true;
  const status = async () => (await w.rows("SELECT status FROM scheduled_retries WHERE customer_id = $1", [c.customerId]))[0].status;
  await runDueRetries(w.ops);
  assert.equal(await status(), "scheduled"); // unknown, so it stays in the queue
  w.sim.drainWebhooks(); // never delivered
  await runDueRetries(w.ops);
  assert.equal(await status(), "scheduled"); // waits a little first, so a gateway in trouble isn't hammered
  w.clock = new Date(w.clock.getTime() + 6_000);
  await runDueRetries(w.ops);
  assert.equal(await status(), "done");
  assert.equal(w.goodCharges(c.customerId).length, 1);
});

test("the same charge key used 5 times at once charges once", async () => {
  const w = await World.fresh();
  const c = w.customer();
  const results = await Promise.all(Array.from({ length: 5 }, () => w.sim.payInvoice(c.invoiceId, "k")));
  assert.equal(new Set(results.map((r) => JSON.stringify(r))).size, 1);
  assert.equal(w.goodCharges(c.customerId).length, 1);
});

test("10 approve clicks at once: one refund", async () => {
  const w = await World.fresh();
  const r = await pendingRefund(w);
  const results = await Promise.allSettled(Array.from({ length: 10 }, () => approve(w.ops, r.approvalId, r.hash, "preet")));
  assert.equal(results.filter((x) => x.status === "fulfilled").length, 1);
  assert.equal(w.refunded(r.customerId), PRICE);
});

test("refund whose answer is lost is finished later by the worker: refunded once", async () => {
  const w = await World.fresh();
  // Half the charge, so a second refund would be possible at the gateway and only the key prevents it.
  const c = w.customer();
  w.sim.collect(c.invoiceId);
  await w.deliver();
  const targetId = w.goodCharges(c.customerId)[0].id;
  const { approvalId } = await requestApproval(w.ops, { action: "refund", customerId: c.customerId, targetId, amount: PRICE / 2 }, { requestedBy: "mcp", reason: "half back" });
  w.sim.loseNextResponse = true;
  const first = await approve(w.ops, approvalId, (await w.approvals(c.customerId))[0].action_hash, "preet");
  assert.equal(first.status, "approved"); // honest: we don't know yet
  await recoverAfterRestart(w.ops);
  w.clock = new Date(w.clock.getTime() + 6_000);
  await Promise.all([resumeApproved(w.ops), resumeApproved(w.ops), resumeApproved(w.ops)]);
  assert.equal((await w.approvals(c.customerId))[0].status, "executed");
  assert.equal(w.refunded(c.customerId), PRICE / 2);
  assert.equal((await w.rows("SELECT 1 FROM audit_log WHERE event = 'approval.executed'")).length, 1);
});

test("reusing a key for a different amount is refused by the gateway", async () => {
  const w = await World.fresh();
  const r = await pendingRefund(w);
  await w.sim.refund(r.chargeId, 100, "k");
  await assert.rejects(w.sim.refund(r.chargeId, 200, "k"), /different request/);
  assert.equal(w.refunded(r.customerId), 100);
});

test("approval is bound to the exact action: a changed amount can't be approved or executed", async () => {
  const w = await World.fresh();
  const r = await pendingRefund(w);
  await assert.rejects(approve(w.ops, r.approvalId, "0".repeat(64), "preet"), Refused); // screen showed something else
  await w.db.query("UPDATE approvals SET amount = 100 WHERE id = $1", [r.approvalId]); // row edited behind our back
  assert.equal((await approve(w.ops, r.approvalId, r.hash, "preet")).status, "failed");
  assert.equal(w.refunded(r.customerId), 0);
});

test("rejected, expired or since-disputed requests move no money", async () => {
  const w = await World.fresh();
  const a = await pendingRefund(w);
  await reject(w.ops, a.approvalId, "preet");
  await assert.rejects(approve(w.ops, a.approvalId, a.hash, "preet"), Refused);

  const b = await pendingRefund(w);
  w.clock = new Date(w.clock.getTime() + 25 * 3_600_000);
  await assert.rejects(approve(w.ops, b.approvalId, b.hash, "preet"), /expired/);

  const c = await pendingRefund(w);
  w.sim.openDispute(c.chargeId, "fraudulent");
  await assert.rejects(approve(w.ops, c.approvalId, c.hash, "preet"), /disputed/);
  assert.equal(w.refunded(a.customerId) + w.refunded(b.customerId) + w.refunded(c.customerId), 0);
});

test("the daily refund limit holds when approvals arrive together", async () => {
  const w = await World.fresh();
  const reqs = [];
  for (let i = 0; i < 3; i++) reqs.push(await pendingRefund(w, 90_000_00)); // 3 x ₹90,000, limit ₹2,00,000
  const results = await Promise.allSettled(reqs.map((r) => approve(w.ops, r.approvalId, r.hash, "preet")));
  assert.equal(results.filter((x) => x.status === "fulfilled").length, 2);
  assert.equal(reqs.reduce((s, r) => s + w.refunded(r.customerId), 0), 180_000_00);
});

test("asking twice for the same refund gives the same approval", async () => {
  const w = await World.fresh();
  const r = await pendingRefund(w);
  const again = await requestApproval(w.ops, { action: "refund", customerId: r.customerId, targetId: r.chargeId, amount: PRICE }, { requestedBy: "mcp", reason: "again" });
  assert.deepEqual(again, { approvalId: r.approvalId, alreadyOpen: true });
});

test("the audit log can't be changed or emptied", async () => {
  const w = await World.fresh();
  await pendingRefund(w);
  await assert.rejects(w.db.query("UPDATE audit_log SET actor = 'x'"), /append-only/);
  await assert.rejects(w.db.query("DELETE FROM audit_log"), /append-only/);
  await assert.rejects(w.db.query("TRUNCATE audit_log"), /append-only/);
});

const later = (w: World, seconds: number) => void (w.clock = new Date(w.clock.getTime() + seconds * 1000));

test("approve and reject clicked together: exactly one of them wins", async () => {
  const w = await World.fresh();
  const r = await pendingRefund(w);
  const results = await Promise.allSettled([approve(w.ops, r.approvalId, r.hash, "a"), reject(w.ops, r.approvalId, "b"), approve(w.ops, r.approvalId, r.hash, "c"), reject(w.ops, r.approvalId, "d")]);
  assert.equal(results.filter((x) => x.status === "fulfilled").length, 1);
  const [row] = await w.approvals(r.customerId);
  assert.equal(w.refunded(r.customerId), row.status === "executed" ? PRICE : 0);
});

test("outcome still unknown after 23 hours: a person settles it, and no second refund can be requested meanwhile", async () => {
  const w = await World.fresh();
  const r = await pendingRefund(w, PRICE);
  await reject(w.ops, r.approvalId, "x");
  const half = { action: "refund" as const, customerId: r.customerId, targetId: r.chargeId, amount: PRICE / 2 };
  const { approvalId } = await requestApproval(w.ops, half, { requestedBy: "mcp", reason: "half back" });
  w.sim.loseNextResponse = true; // the refund happens, we just don't hear about it
  await approve(w.ops, approvalId, (await w.approvals(r.customerId))[1].action_hash, "preet");
  later(w, 24 * 3600);
  await tick(w.ops);
  assert.equal((await w.approvals(r.customerId))[1].status, "unknown");
  // Before this status existed it was "failed", and a new request got a new key: the other half would go out too.
  assert.deepEqual(await requestApproval(w.ops, half, { requestedBy: "mcp", reason: "again" }), { approvalId, alreadyOpen: true });
  await settle(w.ops, approvalId, true, "preet");
  assert.equal((await w.approvals(r.customerId))[1].status, "executed");
  assert.equal(w.refunded(r.customerId), PRICE / 2);
  await assert.rejects(settle(w.ops, approvalId, false, "preet"), Refused);
});

test("a refusal after an unanswered call is 'unknown', not 'failed'; a refusal on the first call is 'failed'", async () => {
  const w = await World.fresh();
  const a = await pendingRefund(w), b = await pendingRefund(w);
  const answers = [new GatewayTimeout("lost"), new GatewayError("api_key_expired"), new GatewayError("charge_disputed")];
  w.ops.gateway = Object.assign(Object.create(w.sim), { refund: async () => { throw answers.shift(); } });
  assert.equal((await approve(w.ops, a.approvalId, a.hash, "p")).status, "approved");
  later(w, 6);
  await resumeApproved(w.ops);
  assert.equal((await w.approvals(a.customerId))[0].status, "unknown");
  assert.equal((await approve(w.ops, b.approvalId, b.hash, "p")).status, "failed");
});

test("an unknown refund still counts towards the daily limit", async () => {
  const w = await World.fresh();
  const reqs = [];
  for (let i = 0; i < 3; i++) reqs.push(await pendingRefund(w, 90_000_00));
  await w.db.query("UPDATE approvals SET status = 'unknown', decided_at = $2 WHERE id = $1", [reqs[0].approvalId, w.clock]);
  await approve(w.ops, reqs[1].approvalId, reqs[1].hash, "p");
  await assert.rejects(approve(w.ops, reqs[2].approvalId, reqs[2].hash, "p"), /daily refund limit/);
});

test("money refunded elsewhere since the request: the approver must look again", async () => {
  const w = await World.fresh();
  const c = w.customer();
  w.sim.collect(c.invoiceId);
  await w.deliver();
  const targetId = w.goodCharges(c.customerId)[0].id;
  const { approvalId } = await requestApproval(w.ops, { action: "refund", customerId: c.customerId, targetId, amount: PRICE / 2 }, { requestedBy: "mcp", reason: "half back" });
  const [{ action_hash }] = await w.approvals(c.customerId);
  await w.sim.refund(targetId, PRICE / 2, "a colleague in the gateway's own dashboard");
  await assert.rejects(approve(w.ops, approvalId, action_hash, "preet"), /facts changed/);
  assert.equal(w.refunded(c.customerId), PRICE / 2);
  assert.equal((await w.approvals(c.customerId))[0].facts.alreadyRefunded, PRICE / 2); // the card now shows it
  assert.equal((await approve(w.ops, approvalId, action_hash, "preet")).status, "executed"); // a decision with open eyes
});

test("paid twice and one payment disputed: no refund, the bank already returned that money", async () => {
  const w = await World.fresh();
  const c = w.customer();
  w.sim.collect(c.invoiceId);
  w.sim.payTwice(c.invoiceId);
  const [first, second] = w.goodCharges(c.customerId);
  w.sim.openDispute(first.id, "duplicate");
  await w.deliver();
  assert.equal((await w.approvals(c.customerId)).length, 0);
  assert.deepEqual([...new Set((await w.runs(c.customerId)).map((r) => r.action))], ["escalate"]);
  await assert.rejects(requestApproval(w.ops, { action: "refund", customerId: c.customerId, targetId: second.id, amount: PRICE }, { requestedBy: "mcp", reason: "x" }), /another payment/);
});

test("a gateway that is down for a minute loses no failed payment, and one that stays down hands it to a person", async () => {
  const w = await World.fresh();
  const c = w.customer(["insufficient_funds"]);
  w.sim.collect(c.invoiceId);
  const down = Object.assign(Object.create(w.sim), { getInvoice: async () => { throw new GatewayTimeout("down"); } });
  w.ops.gateway = down;
  await w.deliver();
  for (let i = 0; i < 6; i++) { later(w, 10); await tick(w.ops); }
  w.ops.gateway = w.sim;
  later(w, 60);
  await tick(w.ops);
  assert.equal((await w.runs(c.customerId)).at(-1).action, "retry");

  const d = w.customer(["insufficient_funds"]);
  w.sim.collect(d.invoiceId);
  w.ops.gateway = down;
  await w.deliver();
  for (let i = 0; i < 10; i++) { later(w, 1800); await tick(w.ops); }
  const last = (await w.runs(d.customerId)).at(-1);
  assert.deepEqual([last.action, last.status], ["escalate", "done"]);
});

test("one retry without an answer doesn't hold up another customer's retry, and is given to a person in the end", async () => {
  const w = await World.fresh();
  const stuck = w.customer(["processing_error"]), fine = w.customer(["processing_error"]);
  w.sim.collect(stuck.invoiceId);
  w.sim.collect(fine.invoiceId);
  await w.deliver();
  w.ops.gateway = Object.assign(Object.create(w.sim), { payInvoice: (id: string, key: string) => (id === stuck.invoiceId ? Promise.reject(new GatewayTimeout("lost")) : w.sim.payInvoice(id, key)) });
  later(w, 2 * 3600);
  await runDueRetries(w.ops);
  assert.equal(w.goodCharges(fine.customerId).length, 1);
  for (let i = 0; i < 12; i++) { later(w, 1801); await runDueRetries(w.ops); }
  assert.match((await w.runs(stuck.customerId)).at(-1).reason, /no clear answer from the gateway after 12 tries/);
  assert.equal(w.goodCharges(stuck.customerId).length, 0);
});

test("no charge while a cancellation is waiting, or when the customer wrote during the decision", async () => {
  const w = await World.fresh();
  const c = w.customer(["processing_error"]);
  w.sim.collect(c.invoiceId);
  await w.deliver();
  await requestApproval(w.ops, { action: "cancel", customerId: c.customerId, targetId: c.subscriptionId, amount: 0 }, { requestedBy: "mcp", reason: "phoned us" });
  await w.pass(2); // the retry was due after one hour
  assert.equal(w.goodCharges(c.customerId).length, 0);

  const d = w.customer(["insufficient_funds"]);
  w.sim.collect(d.invoiceId);
  const real = w.sim.getHistory.bind(w.sim);
  w.ops.gateway = Object.assign(Object.create(w.sim), {
    getHistory: async (id: string) => {
      const history = await real(id);
      later(w, 1);
      w.sim.sendMessage(d.customerId, "please stop my plan", false); // arrives just after we looked
      later(w, 1);
      return history;
    },
  });
  await w.deliver();
  w.ops.gateway = w.sim;
  await w.pass(80);
  assert.equal(w.goodCharges(d.customerId).length, 0);
});

test("expired requests are closed by the worker and written to the audit log", async () => {
  const w = await World.fresh();
  const r = await pendingRefund(w);
  later(w, 25 * 3600);
  await tick(w.ops);
  assert.equal((await w.approvals(r.customerId))[0].status, "rejected");
  assert.equal((await w.rows("SELECT 1 FROM audit_log WHERE event = 'approval.expired'")).length, 1);
});

test("an approval doesn't exist for another sandbox, even on the same gateway", async () => {
  const w = await World.fresh();
  const r = await pendingRefund(w);
  const stranger = { ...w.ops, sandbox: "other" };
  await assert.rejects(approve(stranger, r.approvalId, r.hash, "x"), /no such approval/);
  await assert.rejects(reject(stranger, r.approvalId, "x"), Refused);
  await tick(stranger); // their worker must not touch it either
  assert.equal((await w.approvals(r.customerId))[0].status, "pending");
});
