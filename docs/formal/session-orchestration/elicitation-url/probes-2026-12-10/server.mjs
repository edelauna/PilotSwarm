// Mock MCP server. Tool "needs_auth" answers -32042 with one URL elicitation,
// then sends notifications/elicitation/complete for the same id.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema, CallToolRequestSchema, UrlElicitationRequiredError } from "@modelcontextprotocol/sdk/types.js";

const ID = "elicit-001";
const server = new Server({ name: "mock", version: "0.0.1" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{ name: "needs_auth", description: "Needs URL consent", inputSchema: { type: "object", properties: {} } }],
}));
let calls = 0;
server.setRequestHandler(CallToolRequestSchema, async () => {
  if (++calls > 1) return { content: [{ type: "text", text: "ok after consent" }] };
  setTimeout(() => server.notification({ method: "notifications/elicitation/complete", params: { elicitationId: ID } }), 300);
  throw new UrlElicitationRequiredError([{ mode: "url", elicitationId: ID, url: "https://example.test/consent", message: "Consent needed" }]);
});
await server.connect(new StdioServerTransport());
