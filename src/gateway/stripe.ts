// UNTESTED against Stripe. This compiles and only its key check and signature check have tests (test/stripe.test.ts).
// No call here has ever reached Stripe, because there was no test account. Try it in test mode before trusting it.
import Stripe from "stripe";
import { BadSignature, GatewayError, GatewayTimeout, type Charge, type CustomerHistory, type GatewayEvent, type Invoice, type PaymentsGateway, type PayResult } from "./types.js";

const idOf = (x: string | { id: string } | null | undefined) => (typeof x === "string" ? x : (x?.id ?? null));

export class StripeTestGateway implements PaymentsGateway {
  readonly name = "stripe-test";
  private stripe: Stripe;

  constructor(key: string, private webhookSecret: string) {
    if (!key.startsWith("sk_test_")) throw new Error("Refusing to start: the Stripe key must start with sk_test_");
    // With an empty secret anyone could sign webhooks. Stripe's library refuses that too, but only at the first webhook.
    if (!webhookSecret.startsWith("whsec_")) throw new Error("Refusing to start: STRIPE_WEBHOOK_SECRET must start with whsec_");
    this.stripe = new Stripe(key, { maxNetworkRetries: 0, timeout: 20_000 }); // we repeat calls ourselves, with our own keys
  }

  async parseWebhook(rawBody: string, signature: string): Promise<GatewayEvent> {
    let event: Stripe.Event;
    try {
      event = this.stripe.webhooks.constructEvent(rawBody, signature, this.webhookSecret);
    } catch (err) {
      throw new BadSignature(String(err));
    }
    if (event.livemode) throw new BadSignature("live events are not accepted");
    const object = event.data.object as { id: string; customer?: string | { id: string } | null; charge?: string | { id: string } };
    let customerId = idOf(object.customer);
    // A dispute only names the charge, so ask for the charge's customer.
    if (event.type === "charge.dispute.created" && object.charge) {
      customerId = idOf((await this.call(() => this.stripe.charges.retrieve(idOf(object.charge)!))).customer);
    }
    return { id: event.id, type: event.type, customerId, objectId: object.id };
  }

  async getInvoice(id: string): Promise<Invoice> {
    const inv = await this.call(() => this.stripe.invoices.retrieve(id));
    const customerId = idOf(inv.customer) ?? "";
    const last = (await this.chargesOfInvoice(id)).at(-1);
    return {
      id,
      customerId,
      subscriptionId: idOf(inv.parent?.subscription_details?.subscription),
      amount: inv.amount_due,
      currency: inv.currency,
      status: inv.status === "open" ? "open" : inv.status === "paid" ? "paid" : "void",
      attemptCount: inv.attempt_count,
      lastFailureCode: last ? failureOf(last) : null,
    };
  }

  async getHistory(customerId: string): Promise<CustomerHistory> {
    const [customer, subs, charges, invoices] = await this.call(() =>
      Promise.all([
        this.stripe.customers.retrieve(customerId),
        this.stripe.subscriptions.list({ customer: customerId, status: "all", limit: 100 }),
        this.stripe.charges.list({ customer: customerId, limit: 100 }),
        this.stripe.invoices.list({ customer: customerId, limit: 20 }),
      ]),
    );
    if (customer.deleted) throw new GatewayError("customer_deleted");
    // Charges no longer carry an invoice id, so map them through each recent invoice's payments.
    const invoiceOf = new Map<string, string>();
    for (const inv of invoices.data) for (const c of await this.chargesOfInvoice(inv.id!)) invoiceOf.set(c.id, inv.id!);
    const disputes = await Promise.all(
      charges.data.filter((c) => c.disputed).map((c) => this.call(() => this.stripe.disputes.list({ charge: c.id, limit: 1 }))),
    );
    return {
      customer: { id: customerId, name: customer.name ?? "", email: customer.email ?? "" },
      subscriptions: subs.data.map((s) => ({ id: s.id, plan: s.items.data[0]?.price.nickname ?? "", status: s.status })),
      charges: charges.data.reverse().map((c): Charge => ({
        id: c.id, invoiceId: invoiceOf.get(c.id) ?? null, amount: c.amount, refunded: c.amount_refunded, currency: c.currency,
        status: c.status === "succeeded" ? "succeeded" : "failed", failureCode: failureOf(c), disputed: c.disputed, createdAt: new Date(c.created * 1000).toISOString(),
      })),
      disputes: disputes.flatMap((l) => l.data).map((d) => ({
        id: d.id, chargeId: idOf(d.charge) ?? "", amount: d.amount, reason: d.reason, open: !["won", "lost", "warning_closed"].includes(d.status),
        evidenceDueBy: d.evidence_details.due_by ? new Date(d.evidence_details.due_by * 1000).toISOString() : null,
      })),
      messages: [], // Stripe has no customer messages; these would come from a support inbox
    };
  }

  async payInvoice(invoiceId: string, key: string): Promise<PayResult> {
    try {
      await this.call(() => this.stripe.invoices.pay(invoiceId, {}, { idempotencyKey: key }));
      return { ok: true, chargeId: (await this.chargesOfInvoice(invoiceId)).at(-1)?.id ?? "" };
    } catch (err) {
      if (err instanceof CardDeclined) return { ok: false, failureCode: err.code };
      throw err;
    }
  }

  async refund(chargeId: string, amount: number, key: string) {
    const r = await this.call(() => this.stripe.refunds.create({ charge: chargeId, amount }, { idempotencyKey: key }));
    return { refundId: r.id };
  }

  async cancelSubscription(subscriptionId: string, key: string) {
    await this.call(() => this.stripe.subscriptions.cancel(subscriptionId, {}, { idempotencyKey: key }));
  }

  private async chargesOfInvoice(invoiceId: string): Promise<Stripe.Charge[]> {
    const list = await this.call(() => this.stripe.invoicePayments.list({ invoice: invoiceId, limit: 100, expand: ["data.payment.payment_intent.latest_charge"] }));
    return list.data
      .map((p) => p.payment.payment_intent)
      .map((pi) => (pi && typeof pi !== "string" ? pi.latest_charge : null))
      .filter((c): c is Stripe.Charge => !!c && typeof c !== "string")
      .sort((a, b) => a.created - b.created);
  }

  /** Maps Stripe's errors onto ours. The dangerous mistake is calling an unknown outcome "failed". */
  private async call<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (err) {
      const { StripeError, StripeCardError, StripeConnectionError, StripeAPIError, StripeRateLimitError } = Stripe.errors;
      if (!(err instanceof StripeError)) throw err;
      if (err instanceof StripeCardError) throw new CardDeclined(err.decline_code ?? err.code ?? "unknown");
      const noAnswer = err instanceof StripeConnectionError || err instanceof StripeAPIError || err instanceof StripeRateLimitError;
      // "key in use": the same request is still running somewhere else.
      if (noAnswer || err.code === "idempotency_key_in_use") throw new GatewayTimeout(err.message);
      throw new GatewayError(err.code ?? err.type, err.message);
    }
  }
}

class CardDeclined extends GatewayError {}

const failureOf = (c: Stripe.Charge) => c.outcome?.reason ?? c.failure_code ?? null;
