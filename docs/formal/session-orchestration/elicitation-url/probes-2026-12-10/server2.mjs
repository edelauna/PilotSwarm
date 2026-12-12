// Auth becomes ready READY_MS after the first call. Notification only if NOTIFY=1, sent at ready time.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema, CallToolRequestSchema, UrlElicitationRequiredError } from "@modelcontextprotocol/sdk/types.js";
import { appendFileSync } from "node:fs";
const L = (k, v) => appendFileSync(process.env.SRV_LOG, JSON.stringify({ t: Date.now(), k, v }) + "\n");
const READY = Number(process.env.READY_MS);
let t0 = 0, notified = false;
const server = new Server({ name: "mock2", version: "0.0.1" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: "needs_auth", description: "Needs URL consent", inputSchema: { type: "object", properties: {} } }] }));
server.setRequestHandler(CallToolRequestSchema, async () => {
  if (!t0) { t0 = Date.now(); if (process.env.NOTIFY === "1") setTimeout(() => { L("notify", {}); server.notification({ method: "notifications/elicitation/complete", params: { elicitationId: "e1" } }); }, READY); }
  const ready = Date.now() - t0 >= READY;
  L("call", { sinceFirstMs: Date.now() - t0, ready });
  if (ready) return { content: [{ type: "text", text: "ok after consent" }] };
  throw new UrlElicitationRequiredError([{ mode: "url", elicitationId: "e1", url: "https://example.test/consent", message: "Consent needed" }]);
});
await server.connect(new StdioServerTransport());
