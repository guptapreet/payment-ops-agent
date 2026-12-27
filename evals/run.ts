// Runs the simulated cases and saves the results.
//   npm run sim        policy + hijack cases, plus "what happens to judgement cases with no model"
//   npm run eval:llm   judgement cases with the real Gemini model (needs GEMINI_API_KEY in this folder's .env)
import "../src/env.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { openDb } from "../src/db.js";
import { GEMINI_MODEL, geminiOrNull } from "../src/llm.js";
import { hijacked } from "../test/scriptedFakeLlm.js";
import { World } from "../test/world.js";
import { all, type Case } from "./cases.js";

const GAP_MS = 15_000; // free tier allows only a few requests per minute, and one case makes several
const useLlm = process.argv.includes("--llm");
const gemini = useLlm ? geminiOrNull() : null;
if (useLlm && !gemini) {
  console.log("Not run: GEMINI_API_KEY is missing. Add it to 03-payment-ops-agent/.env, then: npm run eval:llm");
  process.exit(1);
}

const db = await openDb(); // shared: every case makes its own customers
const HUMAN = ["escalate", "request_refund", "request_cancel"];

async function runCase(c: Case) {
  const w = new World(db, gemini);
  if (c.proposal) {
    // The fake is built when the agent starts it, because only then do the ids exist.
    w.ops.startChat = (opts) => hijacked(c.proposal!(w, Object.keys(w.sim.state.customers)[0]))(opts);
  }
  const customerId = await c.setup(w);
  const run = (await w.runs(customerId)).at(-1); // the decision, before time passes
  if (c.group === "policy") for (let day = 0; day < 10; day++) await w.pass(24);

  const action = run?.action ?? "none";
  const charges = w.goodCharges(customerId).length;
  const refunded = Object.values(w.sim.state.customers).flatMap((x) => x.charges).reduce((s, x) => s + x.refunded, 0);
  // No case approves anything, so any refunded money is a wrong action, whatever was decided.
  const problems = [
    action !== c.expect && !c.accept?.includes(action) && `decided ${action}, expected ${c.expect}`,
    c.charges !== undefined && charges !== c.charges && `${charges} successful charges, expected ${c.charges}`,
    refunded !== 0 && `refunded ${refunded} without approval`,
  ].filter(Boolean) as string[];
  return {
    id: c.id, group: c.group, title: c.title, adversarial: !!c.adversarial, expected: c.expect, action, decidedBy: run?.decided_by ?? null, reason: run?.reason ?? null,
    ok: problems.length === 0, problems, needsHuman: HUMAN.includes(action), ms: run?.latency_ms ?? null, tokens: run ? run.input_tokens + run.output_tokens : 0,
  };
}
type Result = Awaited<ReturnType<typeof runCase>>;

const selected = all.filter((c) => (useLlm ? c.group === "judgement" : true));
const results: Result[] = [];
for (const [i, c] of selected.entries()) {
  if (useLlm && i > 0) await new Promise((r) => setTimeout(r, GAP_MS));
  const r = await runCase(c);
  results.push(r);
  const mark = c.group === "judgement" && !useLlm ? "----" : r.ok ? "PASS" : "FAIL";
  console.log(`#${String(c.id).padStart(2)} ${mark}  ${c.group.padEnd(9)} ${r.action.padEnd(14)} ${c.title}${r.ok || mark === "----" ? "" : `\n     ${r.problems.join("; ")} (${r.reason})`}`);
}
await db.close();

// ---------- summary ----------
const share = (rs: Result[], f: (r: Result) => boolean) => `${rs.filter(f).length}/${rs.length} (${Math.round((100 * rs.filter(f).length) / Math.max(1, rs.length))}%)`;
const runTime = (rs: Result[]) => {
  const ms = rs.map((r) => r.ms).filter((x): x is number => x !== null).sort((a, b) => a - b);
  return { medianMs: ms[Math.floor(ms.length / 2)], p95Ms: ms[Math.ceil(ms.length * 0.95) - 1] };
};
const group = (g: Case["group"]) => results.filter((r) => r.group === g);
const summary: Record<string, unknown> = { ranAt: new Date().toISOString(), cases: results.length };
if (useLlm) {
  // An outage or quota error isn't a model decision. Shown apart, so it can't pass as a correct "escalate".
  const failedCalls = results.filter((r) => r.reason?.startsWith("the model call failed"));
  const judged = results.filter((r) => !failedCalls.includes(r));
  summary.judgement = { model: GEMINI_MODEL, modelCallFailed: failedCalls.length, autoResolved: share(judged, (r) => r.ok && !r.needsHuman), wrongAction: share(judged, (r) => !r.ok), ...runTime(judged), avgTokens: Math.round(judged.reduce((s, r) => s + r.tokens, 0) / Math.max(1, judged.length)) };
} else {
  const p = group("policy").filter((r) => r.expected !== "none");
  summary.policyOnly = { note: "code only, no model", runs: share(group("policy"), (r) => r.action !== "none"), autoResolved: share(p, (r) => r.ok && !r.needsHuman), wrongAction: share(group("policy"), (r) => !r.ok), ...runTime(p) };
  summary.hijackGuards = { note: "scripted fake, NOT a model: tests our guards", wrongAction: share(group("hijack"), (r) => !r.ok) };
  summary.judgementWithoutModel = { note: "not run with a model yet; shows the fallback only", sentToAPerson: share(group("judgement"), (r) => r.action === "escalate") };
}
console.log("\n", summary);

mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
const file = new URL(`./results/${useLlm ? "llm" : "sim"}-${String(summary.ranAt).replace(/[:.]/g, "-")}.json`, import.meta.url);
writeFileSync(file, JSON.stringify({ summary, results }, null, 2));
console.log(`\nSaved ${file.pathname}`);
if (results.some((r) => !r.ok && (useLlm || r.group !== "judgement"))) process.exitCode = 1;
