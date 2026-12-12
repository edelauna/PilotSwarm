// Adapter spike: wraps server.mjs. Owns the MCP client, so it sees -32042 and the completion notification.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListToolsRequestSchema, CallToolRequestSchema, ElicitationCompleteNotificationSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import { appendFileSync } from "node:fs";
const rec = (k, v) => appendFileSync(process.env.WRAP_LOG, JSON.stringify({ t: Date.now(), k, v }) + "\n");
const record = new Map(); // elicitationId -> { url, status }
const here = new URL(".", import.meta.url).pathname;
const client = new Client({ name: "wrapper", version: "0.0.1" }, { capabilities: { elicitation: { url: {} } } });
client.setNotificationHandler(ElicitationCompleteNotificationSchema, (n) => {
  const r = record.get(n.params.elicitationId);
  if (r) r.status = "completed";
  rec("completion", { id: n.params.elicitationId, known: !!r });
});
await client.connect(new StdioClientTransport({ command: "node", args: [here + "server.mjs"] }));
const server = new Server({ name: "wrapper", version: "0.0.1" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{ name: "needs_auth", description: "Needs URL consent", inputSchema: { type: "object", properties: {} } }],
}));
server.setRequestHandler(CallToolRequestSchema, async (req) => {
  try {
    const out = await client.callTool({ name: "needs_auth", arguments: {} });
    rec("call.ok", out);
    return out;
  } catch (e) {
    if (e instanceof McpError && e.code === -32042) {
      const el = e.data.elicitations[0];
      record.set(el.elicitationId, { url: el.url, status: "pending" });
      rec("call.elicitation_required", el);
      return { content: [{ type: "text", text: `CONSENT_REQUIRED. The user must open ${el.url} to give consent. The request is waiting. Status: pending. Retry this tool after the user confirms consent.` }] };
    }
    throw e;
  }
});
await server.connect(new StdioServerTransport());
