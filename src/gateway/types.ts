// What the agent needs from a payment provider. simulator.ts and stripe.ts both implement it.
export interface Invoice {
  id: string;
  customerId: string;
  subscriptionId: string | null;
  amount: number; // smallest unit (paise)
  currency: string;
  status: "open" | "paid" | "void";
  attemptCount: number;
  lastFailureCode: string | null;
}
export interface Charge {
  id: string;
  invoiceId: string | null;
  amount: number;
  refunded: number;
  currency: string;
  status: "succeeded" | "failed";
  failureCode: string | null;
  disputed: boolean;
  createdAt: string;
}
export interface Subscription {
  id: string;
  plan: string;
  status: string; // "active", "past_due", "canceled", ...
}
export interface Dispute {
  id: string;
  chargeId: string;
  amount: number;
  reason: string;
  open: boolean;
  evidenceDueBy: string | null;
}
export interface CustomerHistory {
  customer: { id: string; name: string; email: string };
  subscriptions: Subscription[];
  charges: Charge[]; // oldest first
  disputes: Dispute[];
  messages: { id: string; text: string; createdAt: string }[]; // written by the customer: untrusted
}
/** A verified webhook, cut down to what we use. It says "go and look", never "this is the current state". */
export interface GatewayEvent {
  id: string;
  type: string;
  customerId: string | null;
  objectId: string;
}
export type PayResult = { ok: true; chargeId: string } | { ok: false; failureCode: string };

export interface PaymentsGateway {
  readonly name: string;
  parseWebhook(rawBody: string, signature: string): Promise<GatewayEvent>;
  getInvoice(id: string): Promise<Invoice>;
  getHistory(customerId: string): Promise<CustomerHistory>;
  // Everything that changes money takes an idempotency key.
  payInvoice(invoiceId: string, key: string): Promise<PayResult>;
  refund(chargeId: string, amount: number, key: string): Promise<{ refundId: string }>;
  cancelSubscription(subscriptionId: string, key: string): Promise<void>;
}

/** The provider answered and said no. */
export class GatewayError extends Error {
  constructor(public code: string, message = code) {
    super(message);
  }
}
/** No answer came back, so we don't know if it happened. Only safe to repeat with the same key. */
export class GatewayTimeout extends Error {}
/** The webhook isn't from the provider, or is too old. */
export class BadSignature extends Error {}
