// Webhook signing in the same format Stripe uses: header "t=<unix seconds>,v1=<HMAC-SHA256 of `t.body`>".
import { createHmac, timingSafeEqual } from "node:crypto";
import { BadSignature } from "./types.js";

const TOLERANCE_S = 300; // an old captured webhook can't be replayed later

const hmac = (secret: string, t: number, body: string) => createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");

export function signWebhook(body: string, secret: string, now: Date): string {
  const t = Math.floor(now.getTime() / 1000);
  return `t=${t},v1=${hmac(secret, t, body)}`;
}

export function verifyWebhook(body: string, header: string, secret: string, now: Date): void {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header);
  if (!m) throw new BadSignature("malformed signature header");
  const t = Number(m[1]);
  if (!timingSafeEqual(Buffer.from(m[2]), Buffer.from(hmac(secret, t, body)))) throw new BadSignature("signature does not match");
  if (Math.abs(now.getTime() / 1000 - t) > TOLERANCE_S) throw new BadSignature("signature is too old");
}
