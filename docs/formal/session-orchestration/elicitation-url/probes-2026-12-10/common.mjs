import { CopilotClient, approveAll } from "@github/copilot-sdk";
export const log = (k, v) => console.log(JSON.stringify({ k, v }));
const here = new URL(".", import.meta.url).pathname;
export const cfg = (handler) => ({
  model: process.env.COPILOT_MODEL,
  provider: { type: "anthropic", baseUrl: process.env.COPILOT_PROVIDER_BASE_URL, apiKey: process.env.COPILOT_PROVIDER_API_KEY },
  onPermissionRequest: approveAll,
  mcpServers: { "probe-mock": { type: "stdio", command: "node", args: [here + "server.mjs"], tools: ["*"] } },
  onElicitationRequest: handler,
});
export { CopilotClient };
