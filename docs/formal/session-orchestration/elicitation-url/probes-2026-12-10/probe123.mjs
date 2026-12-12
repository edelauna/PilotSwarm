import { CopilotClient, approveAll } from "@github/copilot-sdk";
const log = (k, v) => console.log(JSON.stringify({ k, v }));
const here = new URL(".", import.meta.url).pathname;
const client = new CopilotClient();
const session = await client.createSession({
  model: process.env.COPILOT_MODEL,
  provider: { type: "anthropic", baseUrl: process.env.COPILOT_PROVIDER_BASE_URL, apiKey: process.env.COPILOT_PROVIDER_API_KEY },
  onPermissionRequest: approveAll,
  mcpServers: { "probe-mock": { type: "stdio", command: "node", args: [here + "server.mjs"], tools: ["*"] } },
  onElicitationRequest: async (ctx) => { log("handler.context", ctx); await new Promise(r=>setTimeout(r,1500)); return { action: "accept" }; },
});
session.on((e) => {
  if (/elicitation|mcp|tool\.execution/.test(e.type)) log("event." + e.type, { data: e.data, ephemeral: e.ephemeral });
});
try {
  const r = await session.sendAndWait("Call the tool needs_auth from the probe-mock MCP server now. Then say what happened.", 120000);
  log("final", r?.data?.content);
} catch (e) { log("error", String(e)); }
await session.disconnect?.();
await client.stop();
process.exit(0);
