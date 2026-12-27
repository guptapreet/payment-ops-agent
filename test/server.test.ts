// The real HTTP server on a free port, with an in-memory database and the scripted fake model.
import assert from "node:assert/strict";
import { request } from "node:http";
import { after, test } from "node:test";
import { startApp, type AppConfig } from "../src/app.js";
import { openDb } from "../src/db.js";
import { signWebhook } from "../src/gateway/signature.js";
import { ModelUnavailable, withRetry } from "../src/llm.js";
import { modelCallsLeft, takeModelCall } from "../src/modelBudget.js";
import { RateLimiter } from "../src/rateLimit.js";
import { hijacked } from "./scriptedFakeLlm.js";

const stops: (() => Promise<void>)[] = [];
after(async () => { for (const stop of stops) await stop(); });

async function start(over: Partial<AppConfig> = {}) {
  const app = await startApp({ port: 0, dataDir: null, publicDemo: true, approverCode: "test-code", startChat: null, modelName: null, modelLimits: { perDay: 100, perSandbox: 50 }, ...over });
  stops.push(app.stop);
  const url = `http://127.0.0.1:${app.port}`;
  /** One browser: keeps its cookie. */
  const visitor = () => {
    let cookie = "";
    const call = async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const res = await fetch(url + path, body === undefined ? { headers: { cookie, ...headers } } : { method: "POST", headers: { cookie, "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
      const set = res.headers.get("set-cookie");
      if (set) cookie = set.split(";")[0];
      return { status: res.status, headers: res.headers, data: res.headers.get("content-type")?.includes("json") ? ((await res.json()) as any) : await res.text() };
    };
    const until = async (ok: (s: any) => boolean) => {
      for (let i = 0; i < 100; i++) {
        const { data } = await call("/api/state");
        if (ok(data)) return data;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error("waited 10 s for nothing");
    };
    return { call, until, cookie: () => cookie, use: (c: string) => void (cookie = c) };
  };
  return { ...app, url, visitor };
}

test("one visitor can't see, approve, reject or open anything of another", async () => {
  const { visitor, boxes } = await start();
  const alice = visitor(), bob = visitor();
  await alice.call("/api/login", {});
  await bob.call("/api/login", {});
  await alice.call("/api/demo/twice", {});
  const state = await alice.until((s) => s.approvals.length === 1);
  const [a] = state.approvals;

  const seen = await bob.call("/api/state");
  for (const list of ["approvals", "runs", "retries", "notifications", "audit"]) assert.deepEqual(seen.data[list], []);
  assert.deepEqual((await bob.call(`/api/runs/${state.runs[0].id}`)).data, []);
  assert.equal((await bob.call(`/api/approvals/${a.id}/approve`, { actionHash: a.action_hash })).status, 409);
  assert.equal((await bob.call(`/api/approvals/${a.id}/reject`, {})).status, 409);
  assert.equal((await bob.call(`/api/approvals/${a.id}/settle`, { happened: true })).status, 409);

  // Ten clicks at once by the owner, over HTTP: one refund.
  const clicks = await Promise.all(Array.from({ length: 10 }, () => alice.call(`/api/approvals/${a.id}/approve`, { actionHash: a.action_hash })));
  assert.equal(clicks.filter((c) => c.status === 200).length, 1);
  const refunded = boxes.all().map((b) => Object.values(b.sim!.state.customers).flatMap((c) => c.charges).reduce((s, c) => s + c.refunded, 0));
  assert.deepEqual(refunded.sort((x, y) => x - y), [0, a.amount]);
});

test("nothing works without a session, with a changed cookie, or with a cookie for another sandbox", async () => {
  const { visitor } = await start();
  const v = visitor(), other = visitor();
  for (const path of ["/api/state", "/api/runs/1"]) assert.equal((await v.call(path)).status, 401);
  assert.equal((await v.call("/api/approvals/1/approve", { actionHash: "x" })).status, 401);
  await v.call("/api/login", {});
  await other.call("/api/login", {});
  const [name, value] = v.cookie().split("="), parts = value.split("."), otherBox = other.cookie().split("=")[1].split(".")[0];
  v.use(`${name}=${[otherBox, ...parts.slice(1)].join(".")}`);
  assert.equal((await v.call("/api/state")).status, 401);
});

test("the public demo has no MCP door; locally its token opens tools but never an approval", async () => {
  const open = await start();
  assert.notEqual((await open.visitor().call("/mcp-tool", { name: "listRuns", args: {} }, { "x-mcp-token": open.mcpToken })).status, 200);

  const local = await start({ publicDemo: false });
  const mcp = local.visitor(), token = { "x-mcp-token": local.mcpToken };
  assert.equal((await mcp.call("/mcp-tool", { name: "listRuns", args: {} }, token)).data.ok, true);
  assert.equal((await mcp.call("/mcp-tool", { name: "approve", args: { id: 1 } }, token)).data.ok, false);
  assert.equal((await mcp.call("/api/approvals/1/approve", { actionHash: "x" }, token)).status, 401);
  assert.equal((await mcp.call("/mcp-tool", { name: "listRuns", args: {} }, { "x-mcp-token": "wrong" })).status, 401);
});

test("local sign-in: wrong codes are refused and limited", async () => {
  const { visitor } = await start({ publicDemo: false });
  const v = visitor();
  assert.equal((await v.call("/api/login", { name: "Preet", code: "ééééééééé" })).status, 401); // same length as the code
  for (let i = 0; i < 8; i++) assert.equal((await v.call("/api/login", { name: "Preet", code: String(i) })).status, 401);
  assert.equal((await v.call("/api/login", { name: "Preet", code: "test-code" })).status, 200);
  assert.equal((await v.call("/api/state")).data.approver, "Preet");
  const limited = await v.call("/api/login", { name: "Preet", code: "test-code" });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
});

test("webhooks over HTTP: a wrong signature, or one made for another sandbox, is refused and stores nothing", async () => {
  const { url, boxes, db, visitor } = await start();
  await visitor().call("/api/login", {});
  await visitor().call("/api/login", {});
  const [a, b] = boxes.all();
  const body = JSON.stringify({ id: "evt_forged", type: "invoice.paid", data: { object: { id: "in_1", customer: "cus_1" } } });
  const post = (box: string, signature: string) => fetch(`${url}/webhooks/payments/${box}`, { method: "POST", headers: { "stripe-signature": signature }, body });
  assert.equal((await post(a.id, signWebhook(body, "guess", new Date()))).status, 400);
  b.sim!.emit("customer.updated", { id: "x", customer: "x" });
  const [real] = b.sim!.drainWebhooks();
  const replay = await fetch(`${url}/webhooks/payments/${a.id}`, { method: "POST", headers: { "stripe-signature": real.signature }, body: real.body });
  assert.equal(replay.status, 400);
  assert.equal((await post("nobody", "x")).status, 404);
  assert.equal((await db.query("SELECT 1 FROM webhook_events WHERE sandbox = $1", [a.id])).rows.length, 0);
});

test("bad input gets a clear 4xx, never a 500", async () => {
  const { visitor } = await start();
  const v = visitor();
  await v.call("/api/login", {});
  assert.equal((await v.call("/api/demo/funds", "null")).status, 400);
  assert.equal((await v.call("/api/demo/funds", "{oops")).status, 400);
  assert.equal((await v.call("/api/demo/funds", "{}", { "content-type": "text/plain" })).status, 415);
  assert.equal((await v.call("/api/demo/constructor", {})).status, 404);
  assert.equal((await v.call("/api/approvals/99999999999999999999/approve", {})).status, 404);
  assert.equal((await v.call("/api/approvals/5/settle", { happened: "yes" })).status, 400);
  assert.equal((await v.call("/api/demo/funds", { x: "y".repeat(120_000) })).status, 413);
});

test("security headers, request id, cookie flags and health", async () => {
  const { visitor, url } = await start();
  const v = visitor();
  const page = await v.call("/");
  assert.match(page.headers.get("content-security-policy")!, /script-src 'self'.*frame-ancestors 'none'/);
  assert.doesNotMatch(page.data, /<script>|style="/); // the policy would block inline code
  assert.match(page.headers.get("x-request-id")!, /^[0-9a-f-]{36}$/);
  const login = await fetch(`${url}/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.match(login.headers.get("set-cookie")!, /^__Host-ops_sid=.*HttpOnly; SameSite=Strict; Path=\/; Secure/);
  assert.deepEqual((await v.call("/healthz")).data, { ok: true });
});

test("the local server refuses a foreign Host header (DNS rebinding)", async () => {
  const { port } = await start({ publicDemo: false });
  const status = await new Promise((done) => request({ port, host: "127.0.0.1", path: "/", headers: { host: "evil.example" } }, (res) => { res.resume(); done(res.statusCode); }).end());
  assert.equal(status, 403);
});

test("new sandboxes per address and actions per sandbox are limited", async () => {
  const { visitor } = await start();
  const statuses = [];
  for (let i = 0; i < 11; i++) statuses.push((await visitor().call("/api/login", {})).status);
  assert.deepEqual([statuses.filter((s) => s === 200).length, statuses.at(-1)], [10, 429]);

  let t = 0;
  const limiter = new RateLimiter(() => t);
  assert.deepEqual([limiter.hit("a", 2, 1000), limiter.hit("a", 2, 1000), limiter.hit("a", 2, 1000), limiter.hit("b", 2, 1000)], [0, 0, 1, 0]);
  t = 1000;
  assert.equal(limiter.hit("a", 2, 1000), 0);
});

test("when the model calls are used up, the case goes to a person with a friendly reason", async () => {
  const { visitor } = await start({ startChat: hijacked({ action: "no_action", reason: "thanks" }), modelName: "fake", modelLimits: { perDay: 3, perSandbox: 50 } });
  const v = visitor();
  await v.call("/api/login", {});
  await v.call("/api/demo/cancel", {}); // two calls
  await v.until((s) => s.runs[0]?.status === "done");
  await v.call("/api/demo/cancel", {}); // one more, then the limit
  const s = await v.until((x) => x.runs.length === 2 && x.runs[0].status === "done");
  assert.equal(s.runs[0].action, "escalate");
  assert.match(s.runs[0].reason, /demo has used its model calls for today, so a person takes this case/);
  assert.equal(s.model.callsLeft, 0);
});

test("the daily model limit holds when 20 calls come at once, and one visitor can't use up everybody's", async () => {
  const db = await openDb();
  stops.push(() => db.close());
  const limits = { perDay: 5, perSandbox: 3 };
  const take = (box: string) => takeModelCall(db, limits, box);
  const a = await Promise.allSettled(Array.from({ length: 10 }, () => take("a")));
  const b = await Promise.allSettled(Array.from({ length: 10 }, () => take("b")));
  const ok = (r: PromiseSettledResult<void>[]) => r.filter((x) => x.status === "fulfilled").length;
  assert.deepEqual([ok(a), ok(b)], [3, 2]);
  assert.equal(await modelCallsLeft(db, limits, "c"), 0);
  await assert.rejects(takeModelCall(db, { perDay: 0, perSandbox: 0 }, "new"), ModelUnavailable);
});

test("model errors: outages are repeated and counted, a used-up quota and a bad request are not repeated", async () => {
  const run = async (statuses: (number | undefined)[]) => {
    let calls = 0, counted = 0;
    const result = await withRetry(async () => {
      const status = statuses[calls++];
      if (status !== 200) throw Object.assign(new Error("provider text with details"), { status });
      return "ok";
    }, async () => void counted++, [1, 1]).catch((err) => err);
    assert.equal(calls, counted);
    return { calls, result };
  };
  assert.deepEqual(await run([503, undefined, 200]), { calls: 3, result: "ok" });
  for (const [statuses, calls] of [[[503, 503, 503, 200], 3], [[429, 200], 1], [[400, 200], 1]] as const) {
    const r = await run([...statuses]);
    assert.equal(r.calls, calls);
    assert.ok(r.result instanceof ModelUnavailable);
    assert.doesNotMatch(r.result.message, /provider text/);
  }
});

test("a stop waits for the running request, and forgets nothing", async () => {
  const app = await start();
  const v = app.visitor();
  await v.call("/api/login", {});
  await v.call("/api/demo/twice", {});
  const { approvals: [a] } = await v.until((s) => s.approvals.length === 1);
  const answer = v.call(`/api/approvals/${a.id}/approve`, { actionHash: a.action_hash });
  await new Promise((r) => setTimeout(r, 15)); // the gateway call is on its way (it takes 30 ms and more)
  await app.stop();
  assert.equal((await answer).data.status, "executed");
  await assert.rejects(fetch(app.url));
});
