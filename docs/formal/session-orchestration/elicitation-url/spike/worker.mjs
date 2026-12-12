// Spike worker child process. One duroxide Runtime against the shared SQLite
// store, the isolated spike orchestration registry, and the typed activities.
// Run: node worker.mjs --db sqlite:/abs/path.db --server-url http://127.0.0.1:PORT/mcp
//      [--auth-token t] [--crash-on-effect 1] --log /abs/path.log
// Prints SPIKE_WORKER_READY pid=<pid> once registered, then blocks in runtime.start().
import { createRequire } from "node:module";
import { appendFileSync } from "node:fs";
import { registerSpikeOrchestration } from "./urlElicitationOrchestration.ts";
import { SERVER_KEY, callNeedsAuth, queryStatus, applyOperation } from "./adapter.mjs";

const require = createRequire(import.meta.url);
const { Runtime, SqliteProvider } = require("duroxide");

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const db = arg("db");
const serverUrl = arg("server-url");
const authToken = arg("auth-token", "spike-test-token");
const logPath = arg("log");
const crashOnEffect = arg("crash-on-effect", "0") === "1";
const log = (msg) => {
  const line = `${new Date().toISOString()} ${msg}`;
  if (logPath) appendFileSync(logPath, line + "\n");
  else console.log(line);
};

const provider = await SqliteProvider.open(db);
const runtime = new Runtime(provider, { orchestratorLockTimeoutMs: 5000 });

const activity = (name, fn) =>
  runtime.registerActivity(name, async (_ctx, input) => {
    log(`activity-start ${name} op=${input.operationId}`);
    const out = await fn(input);
    log(`activity-end ${name} op=${input.operationId} kind=${out?.kind ?? "?"}`);
    return out;
  });

activity("ue_mcp_call", (input) => callNeedsAuth(input.serverUrl, { operationId: input.operationId, gen: input.gen }));

activity("ue_query_status", (input) =>
  queryStatus(input.serverUrl, { operationId: input.operationId, gen: input.gen, authToken }),
);

activity("ue_apply_effect", async (input) => {
  const out = await applyOperation(input.serverUrl, {
    operationId: input.operationId,
    idempotencyKey: input.idempotencyKey,
    gen: input.gen,
    authToken,
  });
  if (crashOnEffect && out.kind === "applied" && !out.duplicate) {
    // Crash injection: the server applied the effect; this process dies before
    // the activity result can commit to the durable store.
    log(`crash-inject ue_apply_effect op=${input.operationId} pid=${process.pid}`);
    process.kill(process.pid, "SIGKILL");
  }
  return out;
});

registerSpikeOrchestration(runtime);
void SERVER_KEY;
log(`SPIKE_WORKER_READY pid=${process.pid} db=${db}`);
await runtime.start();
