import { CopilotClient, approveAll } from "@github/copilot-sdk";
import { appendFileSync } from "node:fs";
const L = (k, v) => appendFileSync(process.env.SRV_LOG, JSON.stringify({ t: Date.now(), k, v }) + "\n");
const here = new URL(".", import.meta.url).pathname;
const client = new CopilotClient();
const session = await client.createSession({
  model: process.env.COPILOT_MODEL,
  provider: { type: "anthropic", baseUrl: process.env.COPILOT_PROVIDER_BASE_URL, apiKey: process.env.COPILOT_PROVIDER_API_KEY },
  onPermissionRequest: approveAll,
  mcpServers: { "probe-mock": { type: "stdio", command: "node", args: [here + "server2.mjs"], env: { SRV_LOG: process.env.SRV_LOG, READY_MS: process.env.READY_MS, NOTIFY: process.env.NOTIFY }, tools: ["*"] } },
  onElicitationRequest: async (ctx) => { L("handler.start", { url: ctx.url }); await new Promise((r) => setTimeout(r, 1000)); L("handler.return_accept", {}); return { action: "accept" }; },
});
session.on((e) => { if (/elicitation|tool\.execution_(start|complete)/.test(e.type)) L("event." + e.type, { success: e.data.success, err: e.data.error?.message, action: e.data.action }); });
const r = await session.sendAndWait("Call the tool needs_auth from the probe-mock MCP server now. Then say what happened.", 90000).catch((e) => ({ data: { content: "ERR " + e } }));
L("final", String(r?.data?.content).slice(0, 300));
process.exit(0);
