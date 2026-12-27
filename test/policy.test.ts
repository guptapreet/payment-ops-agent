import assert from "node:assert/strict";
import { test } from "node:test";
import type { Charge, CustomerHistory, Invoice } from "../src/gateway/types.js";
import { decideDispute, decideFailedPayment, failedPaymentRules, LIMITS, refundProblem } from "../src/policy.js";

const NOW = new Date("2026-12-22T09:00:00Z");
const invoice = (over: Partial<Invoice> = {}): Invoice => ({ id: "in_1", customerId: "cus_1", subscriptionId: "sub_1", amount: 1000_00, currency: "inr", status: "open", attemptCount: 1, lastFailureCode: "insufficient_funds", ...over });
const history = (over: Partial<CustomerHistory> = {}): CustomerHistory => ({ customer: { id: "cus_1", name: "A", email: "a@example.com" }, subscriptions: [{ id: "sub_1", plan: "Pro", status: "active" }], charges: [], disputes: [], messages: [], ...over });
const charge = (over: Partial<Charge> = {}): Charge => ({ id: "ch_1", invoiceId: "in_1", amount: 1000_00, refunded: 0, currency: "inr", status: "succeeded", failureCode: null, disputed: false, createdAt: NOW.toISOString(), ...over });

test("failure codes map to the right action", () => {
  const action = (code: string, attemptCount = 1) => failedPaymentRules(invoice({ lastFailureCode: code, attemptCount }), history()).action;
  assert.equal(action("insufficient_funds"), "retry");
  assert.equal(action("insufficient_funds", 4), "notify");
  assert.equal(action("generic_decline", 2), "notify");
  assert.equal(action("expired_card"), "notify");
  assert.equal(action("stolen_card"), "escalate");
  assert.equal(action("brand_new_code"), "escalate");
});

test("the automatic retry limit is exact", () => {
  assert.equal(failedPaymentRules(invoice({ amount: LIMITS.autoRetryMax }), history()).action, "retry");
  assert.equal(failedPaymentRules(invoice({ amount: LIMITS.autoRetryMax + 1 }), history()).action, "escalate");
});

test("a recent message moves a retry to judgement, but never opens up a case the rules closed", () => {
  const messages = [{ id: "m", text: "hi", createdAt: NOW.toISOString() }];
  const soft = decideFailedPayment(invoice(), history({ messages }), NOW);
  assert.deepEqual(soft.kind === "needs_judgement" && soft.allowed, ["retry", "request_cancel", "escalate"]);
  assert.equal(decideFailedPayment(invoice({ lastFailureCode: "stolen_card" }), history({ messages }), NOW).kind, "decided");
  const old = [{ ...messages[0], createdAt: "2026-11-01T00:00:00Z" }];
  assert.equal(decideFailedPayment(invoice(), history({ messages: old }), NOW).kind, "decided");
});

test("disputes always go to a person, urgent when the deadline is close", () => {
  const dispute = (evidenceDueBy: string) => history({ disputes: [{ id: "dp", chargeId: "ch_1", amount: 1, reason: "fraudulent", open: true, evidenceDueBy }] });
  const urgent = (due: string) => {
    const r = decideDispute("dp", dispute(due), NOW);
    return r.kind === "decided" && r.decision.action === "escalate" && r.decision.urgent;
  };
  assert.equal(urgent("2026-12-24T09:00:00Z"), true);
  assert.equal(urgent("2026-12-30T09:00:00Z"), false);
});

test("refund limits", () => {
  assert.equal(refundProblem(charge(), 1000_00), null);
  assert.match(refundProblem(undefined, 1)!, /does not belong/);
  assert.match(refundProblem(charge({ refunded: 1 }), 1000_00)!, /more than what is left/);
  assert.match(refundProblem(charge({ disputed: true }), 1)!, /disputed/);
  assert.match(refundProblem(charge(), 0.5)!, /whole number/);
  assert.match(refundProblem(charge(), -5)!, /positive/);
  assert.match(refundProblem(charge({ amount: LIMITS.refundMax * 2 }), LIMITS.refundMax + 1)!, /per-refund limit/);
});
