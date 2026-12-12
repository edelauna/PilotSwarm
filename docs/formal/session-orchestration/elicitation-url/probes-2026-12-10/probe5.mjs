// Probe 5: direct MCP client reads -32042 and the completion notification.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ElicitationCompleteNotificationSchema, McpError } from "@modelcontextprotocol/sdk/types.js";

const client = new Client({ name: "probe", version: "0.0.1" }, { capabilities: { elicitation: { url: {} } } });
const done = new Promise((res) => client.setNotificationHandler(ElicitationCompleteNotificationSchema, (n) => res(n.params.elicitationId)));
await client.connect(new StdioClientTransport({ command: "node", args: [new URL("./server.mjs", import.meta.url).pathname] }));
let errId;
try { await client.callTool({ name: "needs_auth", arguments: {} }); }
catch (e) { if (e instanceof McpError && e.code === -32042) errId = e.data?.elicitations?.[0]?.elicitationId; else throw e; }
const doneId = await Promise.race([done, new Promise((r) => setTimeout(() => r(null), 3000))]);
console.log({ errId, doneId, pass: !!errId && errId === doneId });
await client.close();
process.exit(errId && errId === doneId ? 0 : 1);
