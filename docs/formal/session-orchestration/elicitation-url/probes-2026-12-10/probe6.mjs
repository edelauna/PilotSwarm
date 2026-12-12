import { CopilotClient, approveAll } from "@github/copilot-sdk";
const log = (k, v) => console.log(JSON.stringify({ k, v }));
const here = new URL(".", import.meta.url).pathname;
const client = new CopilotClient();
const session = await client.createSession({
  model: process.env.COPILOT_MODEL,
  provider: { type: "anthropic", baseUrl: process.env.COPILOT_PROVIDER_BASE_URL, apiKey: process.env.COPILOT_PROVIDER_API_KEY },
  onPermissionRequest: approveAll,
  mcpServers: { "probe-wrapper": { type: "stdio", command: "node", args: [here + "wrapper.mjs"], env: { WRAP_LOG: process.env.WRAP_LOG }, tools: ["*"] } },
  onElicitationRequest: async (ctx) => { log("CLI.saw_elicitation", ctx); return { action: "cancel" }; },
});
session.on((e) => {
  if (/elicitation/.test(e.type)) log("event." + e.type, e.data);
  if (e.type === "tool.execution_complete") log("tool.complete", { success: e.data.success, result: e.data.result?.content, error: e.data.error?.message });
});
const turn = async (name, p) => { const r = await session.sendAndWait(p, 120000); log(name, r?.data?.content); };
await turn("turn1", "Call the tool needs_auth from the probe-wrapper MCP server now. Then say what happened.");
await new Promise((r) => setTimeout(r, 1500));
await turn("turn2", "The user says they finished the consent step. Continue the original task.");
process.exit(0);
