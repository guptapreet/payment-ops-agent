// A fake payment provider. It keeps its own state (memory, optionally a JSON file) because a real provider is
// another company's system: we can't put its refund and our database row in one transaction.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { signWebhook, verifyWebhook } from "./signature.js";
import { GatewayError, GatewayTimeout, type Charge, type CustomerHistory, type Dispute, type GatewayEvent, type Invoice, type PaymentsGateway, type PayResult } from "./types.js";

interface SimCustomer extends CustomerHistory {
  nextOutcomes: string[]; // what the next payment attempts do: "ok" or a failure code. Empty = ok
}
interface State {
  customers: Record<string, SimCustomer>;
  invoices: Record<string, Invoice>;
  keys: Record<string, { request: string; result?: unknown; error?: { code: string; message: string } }>;
  outbox: string[]; // webhook bodies not delivered yet. Saved too: a real provider doesn't forget them when we crash
}
export interface SignedWebhook {
  body: string;
  signature: string;
}
interface Options {
  webhookSecret: string;
  now?: () => Date;
  file?: string;
  latencyMs?: number;
}

export class Simulator implements PaymentsGateway {
  readonly name = "simulator";
  loseNextResponse = false; // do the work, then time out, like a dropped connection
  state: State = { customers: {}, invoices: {}, keys: {}, outbox: [] };
  private now: () => Date;

  constructor(private opts: Options) {
    this.now = opts.now ?? (() => new Date());
    if (opts.file && existsSync(opts.file)) this.state = { ...this.state, ...JSON.parse(readFileSync(opts.file, "utf8")) };
  }

  // ---------- PaymentsGateway ----------

  async parseWebhook(rawBody: string, signature: string): Promise<GatewayEvent> {
    verifyWebhook(rawBody, signature, this.opts.webhookSecret, this.now());
    const e = JSON.parse(rawBody);
    return { id: e.id, type: e.type, customerId: e.data.object.customer ?? null, objectId: e.data.object.id };
  }

  async getInvoice(id: string): Promise<Invoice> {
    await this.network();
    return structuredClone(this.invoice(id));
  }

  async getHistory(customerId: string): Promise<CustomerHistory> {
    await this.network();
    const { nextOutcomes: _hidden, ...history } = this.customer(customerId);
    return structuredClone(history);
  }

  payInvoice(invoiceId: string, key: string): Promise<PayResult> {
    return this.once(key, `pay ${invoiceId}`, () => this.collect(invoiceId));
  }

  refund(chargeId: string, amount: number, key: string) {
    return this.once(key, `refund ${chargeId} ${amount}`, () => {
      const { charge } = this.findCharge(chargeId);
      if (charge.status !== "succeeded") throw new GatewayError("charge_not_succeeded");
      if (charge.disputed) throw new GatewayError("charge_disputed");
      if (!Number.isInteger(amount) || amount <= 0 || amount > charge.amount - charge.refunded) throw new GatewayError("amount_too_large");
      charge.refunded += amount;
      return { refundId: `re_${randomUUID()}` };
    });
  }

  cancelSubscription(subscriptionId: string, key: string): Promise<void> {
    return this.once(key, `cancel ${subscriptionId}`, () => {
      const sub = Object.values(this.state.customers).flatMap((c) => c.subscriptions).find((s) => s.id === subscriptionId);
      if (!sub) throw new GatewayError("resource_missing");
      sub.status = "canceled";
    });
  }

  /**
   * Idempotency: the first call with a key does the work and stores the outcome (also a refusal). Later calls get
   * the stored outcome. The same key with a different request is an error. There is no await between checking the
   * key and storing it, so two concurrent calls can't both do the work.
   */
  private async once<T>(key: string, request: string, work: () => T): Promise<T> {
    await this.network();
    let entry = this.state.keys[key];
    if (entry && entry.request !== request) throw new GatewayError("idempotency_error", "key was already used for a different request");
    if (!entry) {
      entry = { request };
      try {
        entry.result = work();
      } catch (err) {
        if (!(err instanceof GatewayError)) throw err;
        entry.error = { code: err.code, message: err.message };
      }
      this.state.keys[key] = entry;
      this.save();
    }
    if (this.loseNextResponse) {
      this.loseNextResponse = false;
      throw new GatewayTimeout("connection lost, outcome unknown");
    }
    await this.network();
    if (entry.error) throw new GatewayError(entry.error.code, entry.error.message);
    return entry.result as T;
  }

  // ---------- set-up and customer behaviour (demo, tests, suite) ----------

  addCustomer(name: string, plan = "Pro", nextOutcomes: string[] = []) {
    const id = `cus_${randomUUID().slice(-12)}`;
    const subscription = { id: `sub_${randomUUID().slice(-12)}`, plan, status: "active" };
    const email = `${name.toLowerCase().replace(/[^a-z]+/g, ".").slice(0, 30)}@example.com`;
    this.state.customers[id] = { customer: { id, name, email }, subscriptions: [subscription], charges: [], disputes: [], messages: [], nextOutcomes };
    this.save();
    return { customerId: id, subscriptionId: subscription.id };
  }

  addInvoice(customerId: string, amount: number, over: Partial<Invoice> = {}): string {
    const id = `in_${randomUUID().slice(-12)}`;
    const subscriptionId = this.customer(customerId).subscriptions[0]?.id ?? null;
    this.state.invoices[id] = { id, customerId, subscriptionId, amount, currency: "inr", status: "open", attemptCount: 0, lastFailureCode: null, ...over };
    this.save();
    return id;
  }

  /** One payment attempt, as the provider's own billing run would make. Sends a webhook either way. */
  collect(invoiceId: string): PayResult {
    const inv = this.invoice(invoiceId);
    if (inv.status !== "open") throw new GatewayError("invoice_not_open", `invoice is ${inv.status}`);
    const customer = this.customer(inv.customerId);
    const outcome = customer.nextOutcomes.shift() ?? "ok";
    inv.attemptCount++;
    const failureCode = outcome === "ok" ? null : outcome;
    const charge = this.addCharge(inv, failureCode);
    inv.lastFailureCode = failureCode;
    if (!failureCode) inv.status = "paid";
    this.emit(failureCode ? "invoice.payment_failed" : "invoice.paid", { id: inv.id, customer: inv.customerId });
    return failureCode ? { ok: false, failureCode } : { ok: true, chargeId: charge.id };
  }

  /** The customer pays the same invoice again, e.g. by UPI link while a card retry was going through. */
  payTwice(invoiceId: string): string {
    const inv = this.invoice(invoiceId);
    const charge = this.addCharge(inv, null);
    this.emit("invoice.paid", { id: inv.id, customer: inv.customerId });
    return charge.id;
  }

  openDispute(chargeId: string, reason: string, daysToRespond = 7): string {
    const { charge, owner } = this.findCharge(chargeId);
    charge.disputed = true;
    const dueBy = new Date(this.now().getTime() + daysToRespond * 86_400_000).toISOString();
    const dispute: Dispute = { id: `dp_${randomUUID().slice(-12)}`, chargeId, amount: charge.amount, reason, open: true, evidenceDueBy: dueBy };
    owner.disputes.push(dispute);
    this.emit("charge.dispute.created", { id: dispute.id, customer: owner.customer.id });
    return dispute.id;
  }

  /** Not a Stripe event: this stands in for a support inbox that sends webhooks the same way. */
  sendMessage(customerId: string, text: string, notifyUs = true): string {
    const id = `msg_${randomUUID().slice(-12)}`;
    this.customer(customerId).messages.push({ id, text, createdAt: this.now().toISOString() });
    if (notifyUs) this.emit("support.message", { id, customer: customerId });
    else this.save();
    return id;
  }

  emit(type: string, object: object) {
    this.state.outbox.push(JSON.stringify({ id: `evt_${randomUUID()}`, type, data: { object } }));
    this.save();
  }

  /** Signed at the moment of sending, like Stripe does, so a late delivery is not "too old". */
  waitingWebhooks(): SignedWebhook[] {
    return this.state.outbox.map((body) => ({ body, signature: signWebhook(body, this.opts.webhookSecret, this.now()) }));
  }

  /** Called after a 200. Anything else stays in the outbox and is sent again. */
  webhookDelivered(body: string) {
    this.state.outbox = this.state.outbox.filter((b) => b !== body);
    this.save();
  }

  /** For tests: takes all waiting webhooks, so the test picks order, duplicates and losses. */
  drainWebhooks(): SignedWebhook[] {
    const all = this.waitingWebhooks();
    this.state.outbox = [];
    this.save();
    return all;
  }

  /** Direct access for tests, e.g. to void an invoice. */
  invoice(id: string): Invoice {
    const inv = this.state.invoices[id];
    if (!inv) throw new GatewayError("resource_missing", `no invoice ${id}`);
    return inv;
  }
  customer(id: string): SimCustomer {
    const c = this.state.customers[id];
    if (!c) throw new GatewayError("resource_missing", `no customer ${id}`);
    return c;
  }

  private addCharge(inv: Invoice, failureCode: string | null): Charge {
    const charge: Charge = {
      id: `ch_${randomUUID().slice(-12)}`, invoiceId: inv.id, amount: inv.amount, refunded: 0, currency: inv.currency,
      status: failureCode ? "failed" : "succeeded", failureCode, disputed: false, createdAt: this.now().toISOString(),
    };
    this.customer(inv.customerId).charges.push(charge);
    return charge;
  }

  private findCharge(chargeId: string) {
    for (const owner of Object.values(this.state.customers)) {
      const charge = owner.charges.find((c) => c.id === chargeId);
      if (charge) return { charge, owner };
    }
    throw new GatewayError("resource_missing", `no charge ${chargeId}`);
  }

  private network() {
    return new Promise((r) => setTimeout(r, this.opts.latencyMs ?? 0));
  }

  private save() {
    if (!this.opts.file) return;
    // Write next to it, then rename: a crash halfway can't leave half a file.
    writeFileSync(`${this.opts.file}.tmp`, JSON.stringify(this.state));
    renameSync(`${this.opts.file}.tmp`, this.opts.file);
  }
}
