// Controlled downstream MCP server for the URL-elicitation spike.
// Bound to one required URL per operation. The URL-required error fires before any effect.
// Completion is readable through an authenticated status re-read; the stateless HTTP
// transport carries no server-to-client notifications, which matches the chosen
// contract: recover via status query, never via notification.
// `test_*` tools are the mock OAuth/user acts the test harness calls directly.
// Run: node server.mjs --port 0  (prints SPIKE_SERVER_READY pid=<pid> port=<port> url=<url>)
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  UrlElicitationRequiredError,
} from "@modelcontextprotocol/sdk/types.js";
import { createServer } from "node:http";

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const port = Number(arg("port", "0"));
const AUTH_TOKEN = arg("auth-token", "spike-test-token");
const CONSENT_URL_BASE = arg("consent-url-base", "https://auth.example.test/consent");

const text = (t) => ({ content: [{ type: "text", text: t }] });
const json = (v) => text(JSON.stringify(v));

// operationId -> { operationId, gen, elicitationId, url, authorized, completedAtMs, appliedKeys: Map(key -> result), effects: 0 }
const operations = new Map();

function requireAuthorizedToken(args) {
  if (args.authToken !== AUTH_TOKEN) throw new Error("unauthenticated status or effect call");
}

const TOOLS = [
  {
    name: "needs_auth",
    description: "The logical operation probe. Answers -32042 with one URL elicitation before any effect.",
    inputSchema: {
      type: "object",
      properties: { operationId: { type: "string" }, gen: { type: "number" } },
      required: ["operationId", "gen"],
    },
  },
  {
    name: "apply_operation",
    description: "The mutation. One external effect per idempotency key, only while authorized.",
    inputSchema: {
      type: "object",
      properties: {
        operationId: { type: "string" },
        idempotencyKey: { type: "string" },
        gen: { type: "number" },
        authToken: { type: "string" },
      },
      required: ["operationId", "idempotencyKey", "gen", "authToken"],
    },
  },
  {
    name: "authorization_status",
    description: "Authenticated, mutation-free re-read of the operation's authorization state.",
    inputSchema: {
      type: "object",
      properties: { operationId: { type: "string" }, gen: { type: "number" }, authToken: { type: "string" } },
      required: ["operationId", "gen", "authToken"],
    },
  },
  {
    name: "test_complete_authorization",
    description: "Mock downstream OAuth completion. Test harness only.",
    inputSchema: {
      type: "object",
      properties: { operationId: { type: "string" } },
      required: ["operationId"],
    },
  },
  {
    name: "test_state",
    description: "Full server state for assertions. Test harness only.",
    inputSchema: { type: "object", properties: {} },
  },
];

async function callTool(params) {
  const args = params.arguments ?? {};
  if (params.name === "needs_auth") {
    const op = operations.get(args.operationId) ?? {
      operationId: args.operationId,
      gen: args.gen,
      elicitationId: `el-${args.operationId}`,
      url: `${CONSENT_URL_BASE}?op=${encodeURIComponent(args.operationId)}`,
      authorized: false,
      completedAtMs: null,
      appliedKeys: new Map(),
      effects: 0,
    };
    operations.set(args.operationId, op);
    if (op.authorized) return json({ kind: "ok", operationId: op.operationId });
    // URL-required error before any effect; exactly one URL elicitation.
    throw new UrlElicitationRequiredError([
      { mode: "url", elicitationId: op.elicitationId, url: op.url, message: "Consent needed" },
    ]);
  }
  if (params.name === "apply_operation") {
    requireAuthorizedToken(args);
    const op = operations.get(args.operationId);
    if (!op) throw new Error(`unknown operation ${args.operationId}`);
    if (op.appliedKeys.has(args.idempotencyKey)) {
      return json({ kind: "applied", duplicate: true, effectCount: op.effects });
    }
    if (!op.authorized || op.gen !== args.gen) {
      throw new UrlElicitationRequiredError([
        { mode: "url", elicitationId: op.elicitationId, url: op.url, message: "Consent needed" },
      ]);
    }
    op.appliedKeys.set(args.idempotencyKey, { appliedAtMs: Date.now() });
    op.effects += 1;
    return json({ kind: "applied", duplicate: false, effectCount: op.effects });
  }
  if (params.name === "authorization_status") {
    requireAuthorizedToken(args);
    const op = operations.get(args.operationId);
    if (!op) return json({ kind: "unknown" });
    return json({
      kind: "status",
      operationId: op.operationId,
      serverKey: "controlled-spike-server",
      gen: op.gen,
      authorized: op.authorized,
      completedAtMs: op.completedAtMs,
      effectApplied: op.effects > 0,
    });
  }
  if (params.name === "test_complete_authorization") {
    const op = operations.get(args.operationId);
    if (!op) throw new Error(`unknown operation ${args.operationId}`);
    if (!op.authorized) {
      op.authorized = true;
      op.completedAtMs = Date.now();
    }
    return json({ kind: "completed", operationId: op.operationId, completedAtMs: op.completedAtMs });
  }
  if (params.name === "test_state") {
    const ops = [...operations.values()].map((op) => ({
      ...op,
      appliedKeys: [...op.appliedKeys.keys()],
    }));
    return json({ operations: ops, totalEffects: ops.reduce((n, op) => n + op.effects, 0) });
  }
  throw new Error(`unknown tool ${params.name}`);
}

const httpServer = createServer(async (req, res) => {
  if (req.method !== "POST") {
    res.writeHead(405).end();
    return;
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    res.writeHead(400).end();
    return;
  }
  const server = new Server({ name: "controlled-spike-server", version: "0.0.1" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => callTool(req.params));
  // sessionIdGenerator undefined: stateless per-request transport.
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    transport.close();
    server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
});

httpServer.listen(port, "127.0.0.1", () => {
  const bound = httpServer.address().port;
  console.log(`SPIKE_SERVER_READY pid=${process.pid} port=${bound} url=http://127.0.0.1:${bound}/mcp`);
});
