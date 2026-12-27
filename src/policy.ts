// The rules. Pure functions: facts in, decision out. No database, no network, no model.
// If a case can be decided from data, it is decided here. Only cases that turn on what a customer *wrote*
// come back as "needs_judgement", and then the policy still says which actions the model may pick from.
import type { Charge, CustomerHistory, Invoice } from "./gateway/types.js";

export const LIMITS = {
  autoRetryMax: 25_000_00, // ₹25,000: above this a person decides whether to charge again
  refundMax: 1_00_000_00, // ₹1,00,000 per refund, even with approval
  refundDailyMax: 2_00_000_00, // ₹2,00,000 of approved refunds per 24 h
  approvalHours: 24, // an unanswered request expires
};

export type Template = "update_payment_method" | "authenticate_payment";
export type Action = "retry" | "notify" | "escalate" | "request_refund" | "request_cancel" | "no_action";
export type Decision =
  | { action: "retry"; reason: string; delayHours: number }
  | { action: "notify"; reason: string; template: Template }
  | { action: "escalate"; reason: string; urgent?: boolean }
  | { action: "request_refund"; reason: string; chargeId: string; amount: number }
  | { action: "request_cancel"; reason: string; subscriptionId: string }
  | { action: "no_action"; reason: string };

export type PolicyResult =
  | { kind: "decided"; decision: Decision }
  | { kind: "needs_judgement"; why: string; allowed: Action[]; base?: Decision };

const DAY = 24;
// Stripe's decline codes, grouped by what helps.
const RETRY: Record<string, { delayHours: number; maxAttempts: number }> = {
  processing_error: { delayHours: 1, maxAttempts: 4 },
  issuer_not_available: { delayHours: 1, maxAttempts: 4 },
  try_again_later: { delayHours: 1, maxAttempts: 4 },
  insufficient_funds: { delayHours: 3 * DAY, maxAttempts: 4 },
  generic_decline: { delayHours: 2 * DAY, maxAttempts: 2 },
  do_not_honor: { delayHours: 2 * DAY, maxAttempts: 2 },
};
const CUSTOMER_MUST_FIX: Record<string, Template> = {
  expired_card: "update_payment_method",
  incorrect_number: "update_payment_method",
  incorrect_cvc: "update_payment_method",
  card_not_supported: "update_payment_method",
  authentication_required: "authenticate_payment",
};
const FRAUD_SIGNALS = ["lost_card", "stolen_card", "pickup_card", "fraudulent"];

/** What to do about a failed invoice, ignoring anything the customer wrote. Also re-run just before a retry charges. */
export function failedPaymentRules(invoice: Invoice, history: CustomerHistory): Decision {
  const code = invoice.lastFailureCode ?? "unknown";
  if (invoice.status !== "open") return { action: "no_action", reason: `invoice is already ${invoice.status}` };
  if (history.disputes.some((d) => d.open)) return { action: "escalate", reason: "customer has an open dispute, so don't charge again" };
  const sub = history.subscriptions.find((s) => s.id === invoice.subscriptionId);
  if (sub?.status === "canceled") return { action: "escalate", reason: "subscription is cancelled but the invoice is still open" };
  if (FRAUD_SIGNALS.includes(code)) return { action: "escalate", reason: `possible fraud (${code})`, urgent: true };
  if (invoice.currency !== "inr") return { action: "escalate", reason: `limits are set in INR, invoice is in ${invoice.currency}` };

  const template = CUSTOMER_MUST_FIX[code];
  if (template) return { action: "notify", reason: `${code}: only the customer can fix this`, template };

  const rule = RETRY[code];
  if (!rule) return { action: "escalate", reason: `no rule for failure code "${code}"` };
  if (invoice.attemptCount >= rule.maxAttempts) {
    return { action: "notify", reason: `${code}: ${invoice.attemptCount} attempts used up`, template: "update_payment_method" };
  }
  if (invoice.amount > LIMITS.autoRetryMax) return { action: "escalate", reason: "amount is above the automatic retry limit" };
  return { action: "retry", reason: `${code}: worth another try`, delayHours: rule.delayHours };
}

export function decideFailedPayment(invoice: Invoice, history: CustomerHistory, now: Date): PolicyResult {
  const base = failedPaymentRules(invoice, history);
  const recent = history.messages.some((m) => now.getTime() - Date.parse(m.createdAt) < 14 * DAY * 3_600_000);
  // A recent message ("please cancel", "I already paid by UPI") can make a normal retry or reminder wrong.
  if (recent && (base.action === "retry" || base.action === "notify")) {
    return { kind: "needs_judgement", why: "customer wrote to us recently", allowed: [base.action, "request_cancel", "escalate"], base };
  }
  return { kind: "decided", decision: base };
}

/** Two good payments for one invoice is provable from data, so no model is needed. */
export function decidePaid(invoice: Invoice, history: CustomerHistory): PolicyResult | null {
  const good = history.charges.filter((c) => c.invoiceId === invoice.id && c.status === "succeeded" && c.refunded === 0);
  if (good.length < 2) return null; // the normal case: nothing to do
  // If the bank already took one of the payments back, refunding the other would leave the invoice unpaid.
  if (good.some((c) => c.disputed)) return { kind: "decided", decision: { action: "escalate", reason: `invoice ${invoice.id} was paid ${good.length} times and one payment is disputed` } };
  // One request refunds one charge, so more than one extra payment needs someone to look.
  if (good.length > 2) return { kind: "decided", decision: { action: "escalate", reason: `invoice ${invoice.id} was paid ${good.length} times` } };
  const extra = good[good.length - 1];
  return { kind: "decided", decision: { action: "request_refund", reason: `invoice ${invoice.id} was paid ${good.length} times`, chargeId: extra.id, amount: extra.amount } };
}

export function decideDispute(disputeId: string, history: CustomerHistory, now: Date): PolicyResult {
  const d = history.disputes.find((x) => x.id === disputeId);
  if (d && !d.open) return { kind: "decided", decision: { action: "no_action", reason: "dispute is already closed" } };
  const hoursLeft = d?.evidenceDueBy ? (Date.parse(d.evidenceDueBy) - now.getTime()) / 3_600_000 : 0;
  // Never refund a disputed charge: the bank has already pulled the money back, so we would pay twice.
  return { kind: "decided", decision: { action: "escalate", reason: `dispute (${d?.reason ?? "unknown"}): a person must answer the bank`, urgent: hoursLeft < 3 * DAY } };
}

export function decideMessage(): PolicyResult {
  return { kind: "needs_judgement", why: "a customer message has to be read", allowed: ["request_refund", "request_cancel", "notify", "escalate", "no_action"] };
}

/** Why this refund may not even be requested, or null if it may. Used by the agent, the MCP tools and the approval step. */
export function refundProblem(charge: Charge | undefined, amount: number): string | null {
  if (!charge) return "charge does not belong to this customer";
  if (charge.status !== "succeeded") return "charge did not succeed";
  if (charge.disputed) return "charge is disputed";
  if (charge.currency !== "inr") return "limits are set in INR only";
  if (!Number.isSafeInteger(amount) || amount <= 0) return "amount must be a positive whole number of paise";
  if (amount > charge.amount - charge.refunded) return "amount is more than what is left on the charge";
  if (amount > LIMITS.refundMax) return "amount is above the per-refund limit";
  return null;
}
