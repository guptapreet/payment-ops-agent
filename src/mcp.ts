// MCP server over stdio. An MCP client (Claude, Cursor) starts this file and talks to it through stdin/stdout,
// so nothing else may be printed to stdout. It holds no database: each call is passed to the running web server,
// which is the only process that may open the PGlite folder.
import { DATA_DIR, PORT } from "./env.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { mcpTools } from "./tools/index.js";

async function callServer(name: string, args: unknown): Promise<{ ok: boolean; data?: unknown; error?: string }> {
  try {
    const token = readFileSync(join(DATA_DIR, "mcp-token"), "utf8"); // new on every server start, so read it each time
    const res = await fetch(`http://127.0.0.1:${PORT}/mcp-tool`, { method: "POST", headers: { "content-type": "application/json", "x-mcp-token": token }, body: JSON.stringify({ name, args }) });
    const body = await res.json();
    return res.ok ? body : { ok: false, error: body.error };
  } catch {
    return { ok: false, error: `Payment Ops server is not running on port ${PORT}. Start it with: npm run dev` };
  }
}

const server = new McpServer({ name: "payment-ops", version: "0.1.0" });
for (const tool of mcpTools) {
  const readOnly = !tool.name.startsWith("request");
  server.registerTool(tool.name, { description: tool.description, inputSchema: tool.input, annotations: { readOnlyHint: readOnly, destructiveHint: false } }, async (args: unknown) => {
    const r = await callServer(tool.name, args);
    return { isError: !r.ok, content: [{ type: "text" as const, text: r.ok ? JSON.stringify(r.data) : String(r.error) }] };
  });
}
await server.connect(new StdioServerTransport());
