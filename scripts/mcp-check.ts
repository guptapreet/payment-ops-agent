// Starts the MCP server the way Claude or Cursor would, lists its tools and calls one. Needs `npm run dev` running.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
import { DATA_DIR, PORT } from "../src/env.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const client = new Client({ name: "mcp-check", version: "0.1.0" });
await client.connect(new StdioClientTransport({ command: "npx", args: ["tsx", "src/mcp.ts"], cwd: root, env: { ...getDefaultEnvironment(), PORT: String(PORT), DATA_DIR } }));
console.log("tools:", (await client.listTools()).tools.map((t) => t.name).join(", "));
const [name = "listRuns", args = "{}"] = process.argv.slice(2);
console.log(`${name}:`, JSON.stringify(await client.callTool({ name, arguments: JSON.parse(args) })));
await client.close();
