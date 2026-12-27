// Offline only. Nothing here talks to Stripe.
import assert from "node:assert/strict";
import { test } from "node:test";
import { signWebhook } from "../src/gateway/signature.js";
import { StripeTestGateway } from "../src/gateway/stripe.js";

test("refuses any key that isn't a test key", () => {
  for (const key of ["", "sk_live_x", "rk_test_x", " sk_test_x"]) assert.throws(() => new StripeTestGateway(key, "whsec_x"), /sk_test_/);
});

test("our simulator signs webhooks in the format Stripe's own library accepts", async () => {
  const gateway = new StripeTestGateway("sk_test_not_a_real_key", "whsec_x");
  const body = JSON.stringify({ id: "evt_1", object: "event", type: "invoice.payment_failed", data: { object: { id: "in_1", customer: "cus_1" } } });
  assert.deepEqual(await gateway.parseWebhook(body, signWebhook(body, "whsec_x", new Date())), { id: "evt_1", type: "invoice.payment_failed", customerId: "cus_1", objectId: "in_1" });
  await assert.rejects(gateway.parseWebhook(body, signWebhook(body, "whsec_wrong", new Date())));
});

test("refuses to start without a webhook secret", () => {
  assert.throws(() => new StripeTestGateway("sk_test_not_a_real_key", ""), /whsec_/);
});

test("refuses events from live mode, even when signed correctly", async () => {
  const gateway = new StripeTestGateway("sk_test_not_a_real_key", "whsec_x");
  const body = JSON.stringify({ id: "evt_1", object: "event", livemode: true, type: "invoice.paid", data: { object: { id: "in_1", customer: "cus_1" } } });
  await assert.rejects(gateway.parseWebhook(body, signWebhook(body, "whsec_x", new Date())), /live events/);
});
