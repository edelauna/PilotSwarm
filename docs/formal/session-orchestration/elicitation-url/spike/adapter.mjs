// Controlled adapter client. PilotSwarm owns this MCP client; it talks to the
// controlled server over HTTP, so the adapter and the server have independent
// lifetimes and a killed worker loses only the connection, not the record.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpError } from "@modelcontextprotocol/sdk/types.js";

export const SERVER_KEY = "controlled-spike-server";

export async function withClient(url, fn) {
  const client = new Client({ name: "pilotswarm-spike-adapter", version: "0.0.1" }, { capabilities: {} });
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  try {
    return await fn(client);
  } finally {
    await client.close().catch(() => {});
  }
}

// Returns { kind: "ok" } or { kind: "url_required", serverKey, operationId, gen,
// elicitation: { elicitationId, url } } or throws. Rejects more than one URL
// elicitation: the spike is bound to one required URL.
export async function callNeedsAuth(url, { operationId, gen }) {
  return withClient(url, async (client) => {
    try {
      await client.callTool({ name: "needs_auth", arguments: { operationId, gen } });
      return { kind: "ok", serverKey: SERVER_KEY, operationId, gen, elicitation: null };
    } catch (e) {
      if (e instanceof McpError && e.code === -32042) {
        const elicitations = e.data?.elicitations ?? [];
        if (elicitations.length !== 1) {
          throw new Error(`spike is bound to one required URL; server offered ${elicitations.length}`);
        }
        const el = elicitations[0];
        return {
          kind: "url_required",
          serverKey: SERVER_KEY,
          operationId,
          gen,
          elicitation: { elicitationId: el.elicitationId, url: el.url },
        };
      }
      throw e;
    }
  });
}

export async function queryStatus(url, { operationId, gen, authToken }) {
  return withClient(url, async (client) => {
    const res = await client.callTool({
      name: "authorization_status",
      arguments: { operationId, gen, authToken },
    });
    return JSON.parse(res.content[0].text);
  });
}

// One effect per idempotency key, server-backed.
export async function applyOperation(url, { operationId, idempotencyKey, gen, authToken }) {
  return withClient(url, async (client) => {
    try {
      const res = await client.callTool({
        name: "apply_operation",
        arguments: { operationId, idempotencyKey, gen, authToken },
      });
      return JSON.parse(res.content[0].text);
    } catch (e) {
      if (e instanceof McpError && e.code === -32042) {
        return { kind: "url_required_again", serverKey: SERVER_KEY };
      }
      throw e;
    }
  });
}
