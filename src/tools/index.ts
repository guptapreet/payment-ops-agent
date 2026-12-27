// The full list the MCP server offers, and the single door all its calls go through. There is no approve,
// refund or cancel tool here, so no MCP client can execute one whatever it is told.
import { z } from "zod";
import { Refused } from "../approvals.js";
import { GatewayError } from "../gateway/types.js";
import type { Ops } from "../ops.js";
import { readTools } from "./read.js";
import { requestTools } from "./request.js";

interface McpTool {
  name: string;
  description: string;
  input: z.ZodObject;
  run(ops: Ops, input: any): Promise<unknown>;
}

export const mcpTools: McpTool[] = [
  ...readTools.map((t) => ({
    name: t.name,
    description: t.description,
    input: z.strictObject({ customerId: z.string() }),
    run: (ops: Ops, i: { customerId: string }) => t.run(ops.gateway, i.customerId),
  })),
  {
    name: "listRuns",
    description: "The latest 20 agent runs: what triggered them, for which customer, and what was decided.",
    input: z.strictObject({}),
    run: async (ops) => (await ops.db.query("SELECT id, trigger, customer_id, object_id, action, reason, decided_by FROM runs WHERE sandbox = $1 ORDER BY id DESC LIMIT 20", [ops.sandbox])).rows,
  },
  {
    name: "listApprovals",
    description: "The latest 20 approval requests and their status.",
    input: z.strictObject({}),
    run: async (ops) => (await ops.db.query("SELECT id, action, target_id, customer_id, amount, reason, status, result FROM approvals WHERE sandbox = $1 ORDER BY id DESC LIMIT 20", [ops.sandbox])).rows,
  },
  ...requestTools,
];

export async function runMcpTool(ops: Ops, name: string, rawInput: unknown): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> {
  const tool = mcpTools.find((t) => t.name === name);
  if (!tool) return { ok: false, error: `Unknown tool "${name}"` };
  const parsed = tool.input.safeParse(rawInput);
  if (!parsed.success) return { ok: false, error: `Invalid input: ${z.prettifyError(parsed.error)}` };
  try {
    return { ok: true, data: await tool.run(ops, parsed.data) };
  } catch (err) {
    if (err instanceof Refused || err instanceof GatewayError) return { ok: false, error: err.message };
    throw err; // a real bug: let it surface
  }
}
