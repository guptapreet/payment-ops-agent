// The session is a signed cookie: "<sandbox>.<name>.<expiry>.<signature>". The browser can read none of it
// (HttpOnly) and can't change it, because it doesn't have the secret.
import { createHmac, randomBytes } from "node:crypto";
import { same } from "./http.js";

export interface Session {
  sandbox: string;
  name: string;
}
const LIFETIME_S = 8 * 3600;

export class Sessions {
  private secret = randomBytes(32); // new at every start, so a restart signs everyone out
  private cookie: string;
  private flags: string;

  constructor(https: boolean) {
    // Browsers accept a __Host- cookie only over HTTPS and never from a subdomain.
    this.cookie = https ? "__Host-ops_sid" : "ops_sid";
    this.flags = `HttpOnly; SameSite=Strict; Path=/${https ? "; Secure" : ""}`;
  }

  /** The Set-Cookie value. */
  create(s: Session): string {
    const value = [s.sandbox, Buffer.from(s.name).toString("base64url"), Math.floor(Date.now() / 1000) + LIFETIME_S].join(".");
    return `${this.cookie}=${value}.${this.sign(value)}; ${this.flags}; Max-Age=${LIFETIME_S}`;
  }
  clear(): string {
    return `${this.cookie}=; ${this.flags}; Max-Age=0`;
  }

  read(cookieHeader = ""): Session | null {
    const raw = cookieHeader.split(/;\s*/).find((c) => c.startsWith(`${this.cookie}=`))?.slice(this.cookie.length + 1);
    const [sandbox, name, expires, signature] = raw?.split(".") ?? [];
    if (!signature || !same(signature, this.sign([sandbox, name, expires].join(".")))) return null;
    if (Number(expires) * 1000 < Date.now()) return null; // checked here too: Max-Age is only a request to the browser
    return { sandbox, name: Buffer.from(name, "base64url").toString() };
  }
  private sign(value: string) {
    return createHmac("sha256", this.secret).update(value).digest("base64url");
  }
}
