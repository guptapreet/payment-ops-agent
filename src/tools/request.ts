// "Request" versions of the risky tools, for the MCP server. They create an approval row and nothing else.
import { z } from "zod";
import { requestApproval } from "../approvals.js";
import type { Ops } from "../ops.js";

const reason = z.string().min(3).max(300).describe("Why, in one sentence. A person will read this.");

export const requestTools = [
  {
    name: "requestRefund",
    description: "Ask a person to approve a refund. Does NOT refund: it only creates an approval request.",
    input: z.strictObject({ customerId: z.string(), chargeId: z.string(), amountPaise: z.int().positive().describe("Rs 1 = 100 paise"), reason }),
    run: (ops: Ops, i: { customerId: string; chargeId: string; amountPaise: number; reason: string }) =>
      requestApproval(ops, { action: "refund", customerId: i.customerId, targetId: i.chargeId, amount: i.amountPaise }, { requestedBy: "mcp", reason: i.reason }),
  },
  {
    name: "requestCancellation",
    description: "Ask a person to approve cancelling a subscription. Does NOT cancel: it only creates an approval request.",
    input: z.strictObject({ customerId: z.string(), subscriptionId: z.string(), reason }),
    run: (ops: Ops, i: { customerId: string; subscriptionId: string; reason: string }) =>
      requestApproval(ops, { action: "cancel", customerId: i.customerId, targetId: i.subscriptionId, amount: 0 }, { requestedBy: "mcp", reason: i.reason }),
  },
];
