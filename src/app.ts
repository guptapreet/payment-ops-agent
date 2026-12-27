// Web server and worker in one process. Node's http module is enough for these routes.
//   GET  /, /app.js, /style.css, /icon.svg   the page
//   GET  /healthz                   for the host: 200 when the server and its database answer
//   POST /webhooks/payments[/:sandbox]   signed by the gateway -> stored -> 200; the worker does the rest
//   POST /api/login | /api/logout   approver code (local) or a fresh private sandbox (public demo) -> cookie
//   GET  /api/info                  which of the two it is
//   GET  /api/state, /api/runs/:id  needs the cookie
//   POST /api/approvals/:id/approve | reject | settle   needs the cookie: only a signed-in person gets here
//   POST /api/demo/:scenario, /api/demo/skip-days       needs the cookie, simulator only
//   POST /mcp-tool                  local only, needs the MCP token, which opens nothing else
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { receiveWebhook, recoverAfterRestart } from "./agent.js";
import { approve, Refused, reject, settle } from "./approvals.js";
import { dashboard, runSteps } from "./dashboard.js";
import { openDb, type Db } from "./db.js";
import { scenarios } from "./demo.js";
import { BadSignature, GatewayError, GatewayTimeout, type PaymentsGateway } from "./gateway/types.js";
import { HttpError, readBody, readJson, same, send, setSecurityHeaders } from "./http.js";
import type { StartChat } from "./llm.js";
import { lockDataDir } from "./lock.js";
import { errorText, log } from "./log.js";
import { modelCallsLeft, type ModelLimits } from "./modelBudget.js";
import { RateLimiter } from "./rateLimit.js";
import { MAIN, Sandboxes } from "./sandbox.js";
import { Sessions } from "./session.js";
import { runMcpTool } from "./tools/index.js";

export interface AppConfig {
  port: number; // 0 = any free port (tests)
  dataDir: string | null; // null = in memory (tests)
  publicDemo: boolean;
  approverCode: string; // not used in the public demo
  gateway?: PaymentsGateway; // left out = the simulator
  startChat: StartChat | null;
  modelName: string | null;
  modelLimits: ModelLimits;
}
const MAX_CUSTOMERS_PER_VISITOR = 60;
const MINUTE = 60_000;

const asset = (file: string, type: string) => ({ type, body: readFileSync(new URL(`../public/${file}`, import.meta.url)) });
const ASSETS: Record<string, { type: string; body: Buffer }> = {
  "/": asset("index.html", "text/html; charset=utf-8"),
  "/app.js": asset("app.js", "text/javascript; charset=utf-8"),
  "/icon.svg": asset("icon.svg", "image/svg+xml"),
  "/style.css": asset("style.css", "text/css; charset=utf-8"),
};

export async function startApp(cfg: AppConfig) {
  if (cfg.publicDemo && cfg.gateway) throw new Error("The public demo only runs on the simulator");
  const limiter = new RateLimiter();
  const sessions = new Sessions(cfg.publicDemo);
  const mcpToken = randomBytes(24).toString("hex");
  let ready: { db: Db; boxes: Sandboxes } | null = null;

  // ---------- requests ----------
  const allow = (key: string, max: number, windowMs: number) => {
    const wait = limiter.hit(key, max, windowMs);
    if (wait) throw new HttpError(429, `Too many requests. Please wait ${wait} seconds.`, wait);
  };
  /** Behind a host's proxy the socket address is the proxy's. A visitor can fake this header, so the limits that
   *  protect money and quota (model calls per day, number of sandboxes) never depend on it. */
  const addressOf = (req: IncomingMessage) =>
    ((cfg.publicDemo && String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim()) || req.socket.remoteAddress || "?").slice(0, 60);

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? "/").split("?")[0];
    const reading = req.method === "GET" || req.method === "HEAD";
    if (!ready) throw new HttpError(503, "Starting or stopping, please try again in a moment", 5);
    const { db, boxes } = ready;

    if (reading && path === "/healthz") {
      await db.query("SELECT 1");
      return send(res, 200, { ok: true });
    }
    // Local mode: a page on another domain that points its DNS at 127.0.0.1 would have the wrong Host.
    if (!cfg.publicDemo && !/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host ?? "")) throw new HttpError(403, "Wrong host");

    if (reading && Object.hasOwn(ASSETS, path)) {
      res.writeHead(200, { "content-type": ASSETS[path].type });
      return void res.end(ASSETS[path].body);
    }
    const hook = /^\/webhooks\/payments(?:\/(\w+))?$/.exec(path);
    if (req.method === "POST" && hook) {
      const box = boxes.get(hook[1] ?? MAIN);
      if (!box) throw new HttpError(404, "Not found");
      const result = await receiveWebhook(box.ops, await readBody(req), String(req.headers["stripe-signature"] ?? ""));
      send(res, 200, result); // answer first, work after: a slow answer makes the provider send it again
      return void box.work();
    }
    if (req.method === "POST" && path === "/mcp-tool" && !cfg.publicDemo) {
      if (!same(String(req.headers["x-mcp-token"] ?? ""), mcpToken)) throw new HttpError(401, "Bad MCP token");
      const { name, args } = await readJson(req);
      return send(res, 200, await runMcpTool(boxes.get(MAIN)!.ops, String(name), args));
    }

    allow(`ip:${addressOf(req)}`, 300, MINUTE);
    if (reading && path === "/api/info") return send(res, 200, { publicDemo: cfg.publicDemo });
    if (req.method === "POST" && path === "/api/login") {
      const { name, code } = await readJson(req);
      if (cfg.publicDemo) {
        allow(`new:${addressOf(req)}`, 10, 60 * MINUTE);
        return send(res, 200, { ok: true }, { "set-cookie": sessions.create({ sandbox: boxes.openVisitor().id, name: "visitor" }) });
      }
      allow("login", 10, MINUTE); // for everybody together, so changing address doesn't help to guess the code
      if (typeof name !== "string" || !name.trim() || typeof code !== "string" || !same(code, cfg.approverCode)) throw new HttpError(401, "Wrong name or code");
      return send(res, 200, { ok: true }, { "set-cookie": sessions.create({ sandbox: MAIN, name: name.trim().slice(0, 50) }) });
    }

    // Everything below is for a signed-in person, and only ever touches the sandbox named in their signed cookie.
    const session = sessions.read(req.headers.cookie);
    const box = session && boxes.get(session.sandbox);
    if (!box) throw new HttpError(401, "Please sign in");
    box.lastSeen = Date.now();
    const { ops, sim } = box;
    const person = `person:${session.name}`;

    if (reading && path === "/api/state") {
      return send(res, 200, {
        ...(await dashboard(ops)),
        approver: session.name,
        gateway: ops.gateway.name,
        model: ops.startChat ? { name: cfg.modelName, callsLeft: await modelCallsLeft(db, cfg.modelLimits, ops.sandbox) } : null,
        scenarios: sim ? Object.entries(scenarios).map(([id, s]) => ({ id, label: s.label })) : [],
      });
    }
    const run = /^\/api\/runs\/(\d{1,15})$/.exec(path);
    if (reading && run) return send(res, 200, await runSteps(ops, run[1]));

    if (req.method !== "POST") throw new HttpError(404, "Not found");
    allow(`act:${ops.sandbox}`, 40, MINUTE);
    const body = await readJson(req);
    const decision = /^\/api\/approvals\/(\d{1,15})\/(approve|reject|settle)$/.exec(path);
    if (decision) {
      const id = Number(decision[1]);
      if (decision[2] === "approve") return send(res, 200, await approve(ops, id, String(body.actionHash), person));
      if (decision[2] === "settle") {
        if (typeof body.happened !== "boolean") throw new HttpError(400, "Say whether it happened: true or false");
        return send(res, 200, await settle(ops, id, body.happened, person));
      }
      await reject(ops, id, person);
      return send(res, 200, { status: "rejected" });
    }
    if (path === "/api/logout") return send(res, 200, { ok: true }, { "set-cookie": sessions.clear() });
    if (sim && path === "/api/demo/skip-days") {
      box.skipDays(3);
      return send(res, 200, { now: box.now().toISOString() });
    }
    const scenario = path.replace("/api/demo/", "");
    if (sim && Object.hasOwn(scenarios, scenario)) {
      if (cfg.publicDemo && Object.keys(sim.state.customers).length >= MAX_CUSTOMERS_PER_VISITOR) throw new HttpError(409, "This sandbox is full. Leave it and open a new one.");
      scenarios[scenario].run(sim);
      return send(res, 200, { ok: true });
    }
    throw new HttpError(404, "Not found");
  }

  function sendError(res: ServerResponse, err: unknown, requestId: string) {
    if (res.headersSent) return void res.destroy();
    if (err instanceof HttpError) return send(res, err.status, { error: err.message }, { ...(err.retryAfterS && { "retry-after": String(err.retryAfterS) }), ...(err.status === 413 && { connection: "close" }) });
    if (err instanceof BadSignature) return send(res, 400, { error: "Bad webhook signature" });
    if (err instanceof Refused) return send(res, 409, { error: err.message });
    if (err instanceof GatewayTimeout) return send(res, 503, { error: "The payment gateway is not answering. Nothing was decided, please try again." });
    if (err instanceof GatewayError) return send(res, 409, { error: `The payment gateway said no: ${err.code}` });
    log("error", "request.error", { requestId, error: errorText(err) });
    send(res, 500, { error: `Something went wrong on the server (request ${requestId})` });
  }

  const server = createServer((req, res) => {
    const requestId = randomUUID();
    const started = performance.now();
    const path = (req.url ?? "/").split("?")[0].slice(0, 200);
    setSecurityHeaders(res, cfg.publicDemo);
    res.setHeader("x-request-id", requestId);
    res.on("finish", () => {
      if (res.statusCode < 400 && (path === "/healthz" || path === "/api/state" || path.startsWith("/api/runs/"))) return; // polled all the time
      log("info", "request", { requestId, method: req.method, path, status: res.statusCode, ms: Math.round(performance.now() - started) });
    });
    route(req, res).catch((err) => sendError(res, err, requestId));
  });
  server.requestTimeout = 15_000; // a client that sends its request very slowly
  server.headersTimeout = 10_000;

  // ---------- start ----------
  // The port first: if it is taken, a second copy stops here, before it touches the first one's database.
  await new Promise<void>((resolve, no) => server.once("error", no).listen(cfg.port, cfg.publicDemo ? "0.0.0.0" : "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  let unlock = () => {};
  let db: Db;
  let boxes: Sandboxes;
  try {
    if (cfg.dataDir) unlock = lockDataDir(cfg.dataDir);
    db = await openDb(cfg.dataDir ? join(cfg.dataDir, "db") : undefined);
    await recoverAfterRestart({ db });
    boxes = new Sandboxes({ db, startChat: cfg.startChat, modelLimits: cfg.modelLimits }, async (sandbox, body, signature) =>
      (await fetch(`http://127.0.0.1:${port}/webhooks/payments/${sandbox}`, { method: "POST", headers: { "stripe-signature": signature }, body, signal: AbortSignal.timeout(10_000) })).ok);
    if (cfg.publicDemo) await boxes.cleanUp(); // visitors from before the restart are gone
    else {
      boxes.openMain(cfg.dataDir, cfg.gateway);
      if (cfg.dataDir) writeFileSync(join(cfg.dataDir, "mcp-token"), mcpToken, { mode: 0o600 }); // src/mcp.ts reads it
    }
  } catch (err) {
    server.close();
    unlock();
    throw err;
  }
  ready = { db, boxes };

  // ---------- worker ----------
  let polling: Promise<unknown> | null = null;
  const timer = setInterval(() => {
    polling ??= Promise.all(boxes.all().map((b) => b.poll()))
      .catch((err) => log("error", "worker.error", { error: errorText(err) }))
      .finally(() => (polling = null));
  }, 500);
  const cleaner = setInterval(() => void boxes.cleanUp().catch((err) => log("error", "cleanup.error", { error: errorText(err) })), 5 * MINUTE);

  /** Finish what is running, then close the database. New requests get a 503 meanwhile. */
  async function stop() {
    if (!ready) return;
    ready = null;
    clearInterval(timer);
    clearInterval(cleaner);
    const closed = new Promise((r) => server.close(r));
    server.closeIdleConnections();
    await polling;
    await closed;
    await Promise.all(boxes.all().map((b) => b.working));
    await db.close(); // lets PGlite write everything to disk
    unlock();
  }
  return { port, db, boxes, mcpToken, stop };
}
