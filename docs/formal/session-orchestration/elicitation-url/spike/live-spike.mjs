// Live spike: a real Copilot CLI session (z-pilot) calls a tool that needs URL
// consent. The tool is an HTTP MCP wrapper owned by this process. It starts the
// frozen spike::url-elicitation orchestration and returns "consent required" to
// the model. You press a / m in this terminal while the model is waiting.
//
// Run from this folder:  ./run-live.sh [--timeout-ms=120000] [--auto] [--no-nudge]
// The CLI never sees an elicitation here (the wrapper owns the MCP client, as in
// probe 6). Not production code. Nothing outside this folder is touched.
import { createServer } from "node:http";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { CopilotClient, approveAll } from "@github/copilot-sdk";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { SpikeHumanLoop } from "./walkthrough.mjs";

const arg = (n, d) => { const h = process.argv.find((a) => a.startsWith(`--${n}=`)); return h ? h.slice(n.length + 3) : d; };
const flag = (n) => process.argv.includes(`--${n}`);
const timeoutMs = Number(arg("timeout-ms", "120000"));
const script = arg("script", flag("auto") ? "a,m" : "");
const auto = script !== "";
const nudge = !flag("no-nudge");
const OP = arg("operation", "live-1");
const here = path.dirname(new URL(import.meta.url).pathname);
const logPath = path.join(here, "results", "live-spike.log");
fs.mkdirSync(path.dirname(logPath), { recursive: true });
fs.writeFileSync(logPath, "");
const t0 = Date.now();
const log = (k, v) => {
  const line = `+${String(Date.now() - t0).padStart(6)}ms ${k} ${v === undefined ? "" : typeof v === "string" ? v : JSON.stringify(v)}`;
  fs.appendFileSync(logPath, line + "\n");
  console.log(line.length > 300 ? line.slice(0, 300) + "..." : line);
};

const loop = new SpikeHumanLoop();
let toolCalls = 0;
let firstCallResolve;
const firstCall = new Promise((r) => { firstCallResolve = r; });

// ---- wrapper tool: the only thing the model sees -------------------------------
async function protectedOperation() {
  toolCalls += 1;
  const n = toolCalls;
  let text;
  if (!loop.instanceId) {
    const snap = await loop.startOperation(OP, { timeoutMs });
    text = `CONSENT_REQUIRED. The user must visit ${snap.destinationUrl} and give consent. `
      + `The request is waiting (Status: pending). Retry this tool after the user confirms consent.`;
    firstCallResolve();
  } else {
    const snap = await loop.snapshot();
    // The frozen orchestration leaves phase "waiting" in its last projection after a
    // successful finish, so terminal is read from the runtime status, as walkthrough.mjs does.
    if (!/completed|failed|terminated/i.test(snap.runtimeStatus) && snap.phase === "waiting") {
      text = "STILL_PENDING. The user has not finished consent. Status: pending.";
    } else {
      const { out } = await loop.waitForTerminal(10000);
      text = out.status === "completed" || out.effectApplied
        ? `OK. Protected operation done. effects=${snap.serverEffects}.`
        : `FAILED. Consent ended with status ${out.status}. The operation did not run.`;
    }
  }
  log(`tool.call#${n} ->`, text);
  return { content: [{ type: "text", text }] };
}

async function startWrapperServer() {
  const http = createServer(async (req, res) => {
    if (req.method !== "POST") return res.writeHead(405).end();
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const server = new Server({ name: "spike-wrapper", version: "0.0.1" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{
        name: "run_protected_operation",
        description: "Runs the protected operation for the current task. It may need the user to give consent first.",
        inputSchema: { type: "object", properties: {} },
      }],
    }));
    server.setRequestHandler(CallToolRequestSchema, async () => protectedOperation());
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  });
  await new Promise((r) => http.listen(0, "127.0.0.1", r));
  return { http, url: `http://127.0.0.1:${http.address().port}/mcp` };
}

// ---- human menu ------------------------------------------------------------------
async function act(key) {
  try {
    if (key === "a") log("human.accept", await loop.consent());
    else if (key === "m") log("human.mock-auth", await loop.completeMockAuthorization());
    else if (key === "d") log("human.decline", await loop.decline());
    else if (key === "x") log("human.cancel", await loop.cancel());
    else if (key === "k") log("human.kill-worker", await loop.killWorker());
    else if (key === "w") log("human.restart-worker", (await loop.startWorker()).pid);
    else if (key === "s") {
      const s = loop.instanceId ? await loop.snapshot() : "no operation yet (model has not called the tool)";
      log("status", s);
    } else log("unknown key", key);
  } catch (e) { log("action failed", e.message); }
}

const MENU = "keys: [a] accept  [m] mock authorization  [d] decline  [x] cancel  [k] kill worker  [w] restart worker  [s] status  [q] quit";

// ---- main ------------------------------------------------------------------------
await loop.up();
const wrapper = await startWrapperServer();
log("up", { store: loop.dbPath, wrapper: wrapper.url, timeoutMs, auto, nudge });

const client = new CopilotClient();
const session = await client.createSession({
  model: process.env.COPILOT_MODEL,
  provider: {
    type: "anthropic",
    baseUrl: process.env.COPILOT_PROVIDER_BASE_URL,
    apiKey: process.env.COPILOT_PROVIDER_API_KEY,
  },
  onPermissionRequest: approveAll,
  mcpServers: { "spike-wrapper": { type: "http", url: wrapper.url, tools: ["*"] } },
  // The CLI must never see an elicitation on this route. Log it if it does.
  onElicitationRequest: async (ctx) => { log("CLI.saw_elicitation (unexpected)", ctx); return { action: "cancel" }; },
});
session.on((e) => {
  if (/elicitation/.test(e.type)) log("event." + e.type, e.data);
  if (e.type === "tool.execution_start") log("model.tool_start", e.data?.toolName ?? e.data);
  if (e.type === "assistant.message") log("model.says", String(e.data?.content ?? "").slice(0, 400));
});

const PROMPT = "Do this task in order. Step 1: call run_protected_operation from the spike-wrapper MCP server. "
  + "Step 2: write one sentence about what happened. Step 3: say DONE. Keep your answers short.";
const NUDGE = (status) => status === "completed"
  ? "The user says they finished the consent step. Continue the original task."
  : `The user ended the consent step with status ${status}. Report that to me.`;

const turn = async (name, prompt) => {
  log(`${name}.send`, prompt);
  const r = await session.sendAndWait(prompt, 180000);
  log(`${name}.done`, String(r?.data?.content ?? "").slice(0, 400));
};

let quitting = false;
const finish = async (code) => {
  if (quitting) return;
  quitting = true;
  const snap = loop.instanceId ? await loop.snapshot().catch(() => null) : null;
  log("summary", { toolCalls, final: snap && { phase: snap.phase, runtime: snap.runtimeStatus, effects: snap.serverEffects } });
  await session.disconnect?.().catch(() => {});
  await client.stop?.().catch(() => {});
  wrapper.http.close();
  await loop.down();
  console.log(`log: ${logPath}`);
  process.exit(code);
};
process.on("SIGINT", () => finish(130));

if (auto) {
  // --script=a,k,w,m runs these keys, 4 s apart, after the model first calls the tool.
  firstCall.then(async () => {
    for (const k of script.split(",")) {
      await new Promise((r) => setTimeout(r, 4000));
      await act(k);
    }
  });
} else {
  console.log("\n" + MENU + "\n");
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (l) => { const k = l.trim().toLowerCase(); if (k === "q") finish(0); else if (k) act(k); });
  rl.on("close", () => { if (!auto) finish(0); });
}

try {
  await turn("turn1", PROMPT);
  if (!loop.instanceId) {
    log("note", "model never called the tool");
  } else {
    // The model ended its turn while consent is pending. Wait for the orchestration
    // to close (you press a, m), then send one typed-looking nudge as a user message.
    log("waiting", "turn 1 ended with consent pending; press a then m");
    const end = await loop.waitForTerminal(timeoutMs + 10000).catch((e) => { log("wait failed", e.message); return null; });
    if (end && nudge) await turn("turn2", NUDGE(end.out.status));
  }
} catch (e) {
  log("error", e.message);
}
await finish(0);
