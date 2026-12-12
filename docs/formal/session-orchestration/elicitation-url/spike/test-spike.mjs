// Bounded URL-mode MCP elicitation spike test: real duroxide persistence, real
// MCP SDK over HTTP, real process restart (SIGKILL), server-backed idempotency.
// Run: node test-spike.mjs  (from this directory; node >= 26)
// Writes sanitized evidence to results/evidence.json and results/workers/*.log.
// The test owns its process tree: it reaps orphaned spike processes from an
// earlier run, and kills every worker and the server before it exits.
import assert from "node:assert/strict";
import { spawn, execSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { URL_ELICITATION_ORCHESTRATION_NAME, URL_ELICITATION_ORCHESTRATION_VERSION } from "./urlElicitationOrchestration.ts";
import { withClient } from "./adapter.mjs";

const require = createRequire(import.meta.url);
const { Client, SqliteProvider } = require("duroxide");

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../../../..");
const resultsDir = path.join(here, "results");
const workersLogDir = path.join(resultsDir, "workers");
fs.mkdirSync(workersLogDir, { recursive: true });
fs.mkdirSync(path.join(repoRoot, ".tmp"), { recursive: true });
const scratch = fs.mkdtempSync(path.join(repoRoot, ".tmp", "ue-spike-"));
const dbPath = path.join(scratch, "spike.db");
const AUTH_TOKEN = "spike-test-token";
const evidence = { startedAtUtc: new Date().toISOString(), scratch, dbPath, scenarios: {} };
const t0 = Date.now();
const mark = () => ({ atUtc: new Date().toISOString(), elapsedMs: Date.now() - t0 });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startServer() {
  const child = spawn(process.execPath, [path.join(here, "server.mjs"), "--port=0"], { stdio: ["ignore", "pipe", "pipe"] });
  allChildren.push(child);
  return new Promise((resolve, reject) => {
    let out = "";
    child.stdout.on("data", (d) => {
      out += d;
      const hit = out.match(/SPIKE_SERVER_READY pid=(\d+) port=(\d+) url=(\S+)/);
      if (hit) resolve({ pid: Number(hit[1]), url: hit[3], child });
    });
    child.on("exit", (code) => reject(new Error(`server exited early code=${code} out=${out}`)));
    setTimeout(() => reject(new Error("server ready timeout")), 10000);
  });
}

function startWorker(name, { crashOnEffect = false } = {}) {
  const logPath = path.join(workersLogDir, `${name}.log`);
  const args = [
    path.join(here, "worker.mjs"),
    `--db=sqlite:${dbPath}`,
    `--server-url=${evidence.serverUrl}`,
    `--auth-token=${AUTH_TOKEN}`,
    `--log=${logPath}`,
    ...(crashOnEffect ? ["--crash-on-effect=1"] : []),
  ];
  const child = spawn(process.execPath, args, { stdio: ["ignore", "ignore", "pipe"] });
  allWorkers.push({ pid: child.pid });
  fs.writeFileSync(logPath, "");
  const startedAt = Date.now();
  return { child, name, pid: child.pid, logPath, ready: (async () => {
    while (Date.now() - startedAt < 15000) {
      if (fs.existsSync(logPath) && fs.readFileSync(logPath, "utf8").includes("SPIKE_WORKER_READY")) return;
      await sleep(100);
    }
    throw new Error(`worker ${name} ready timeout`);
  })(), stderr: "" };
}
const allWorkers = [];
const allChildren = [];

// Kill leftovers from an earlier run of this spike only. Their shared worker
// log files and idle runtime pollers would steal activity dispatches from this
// run's crash-injection scenario.
try {
  execSync(`pkill -9 -f "elicitation-url/spike/worker.mjs" 2>/dev/null; pkill -9 -f "elicitation-url/spike/server.mjs" 2>/dev/null`, { shell: "/bin/bash" });
} catch {}

function reapAll() {
  for (const w of allWorkers) {
    try { process.kill(w.pid, "SIGKILL"); } catch {}
  }
  for (const c of allChildren) {
    try { c.kill("SIGKILL"); } catch {}
  }
}
process.on("exit", reapAll);

// Capture stderr without cluttering test output.
function capture(worker) {
  worker.child.stderr.on("data", (d) => { worker.stderr += d; });
}

async function killHard(worker) {
  const at = mark();
  try {
    process.kill(worker.pid, "SIGKILL");
  } catch {
    // Already dead (for example by the crash injection); the exit wait stands.
  }
  await new Promise((r) => {
    if (worker.child.exitCode !== null || worker.child.signalCode) return r();
    worker.child.once("exit", r);
  });
  return { pid: worker.pid, signal: "SIGKILL", ...at };
}

async function waitCustomStatus(client, instanceId, predicate, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const st = await client.getStatus(instanceId);
    last = st;
    if (st.customStatus) {
      const parsed = JSON.parse(st.customStatus);
      if (predicate(parsed, st)) return { parsed, status: st };
    }
    await sleep(80);
  }
  throw new Error(`customStatus timeout for ${instanceId}: ${JSON.stringify(last)}`);
}

async function raise(client, instanceId, _event, data) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await client.enqueueEvent(instanceId, "ue-events", JSON.stringify(data));
      return;
    } catch (e) {
      if (attempt === 4) throw e;
      await sleep(200);
    }
  }
}

const serverState = () => withClient(evidence.serverUrl, (c) => c.callTool({ name: "test_state", arguments: {} })).then((r) => JSON.parse(r.content[0].text));
const completeAuth = (operationId) => withClient(evidence.serverUrl, (c) => c.callTool({ name: "test_complete_authorization", arguments: { operationId } })).then((r) => JSON.parse(r.content[0].text));

// The friendly Client may hand back the orchestration output already parsed.
function outOf(final) {
  return typeof final.output === "string" ? JSON.parse(final.output) : final.output;
}

async function historyKinds(client, instanceId) {
  const executions = await client.listExecutions(instanceId);
  const last = executions[executions.length - 1];
  const events = await client.readExecutionHistory(instanceId, last);
  return events.map((e) => ({ kind: e.kind, ts: e.timestampMs }));
}

async function run() {
  const server = await startServer();
  evidence.serverPid = server.pid;
  evidence.serverUrl = server.url;

  const provider = await SqliteProvider.open(`sqlite:${dbPath}`);
  const client = new Client(provider);

  // The friendly Client serializes the input; pass the plain object.
  const startInstance = (instanceId, input) =>
    client.startOrchestrationVersioned(instanceId, URL_ELICITATION_ORCHESTRATION_NAME, input, URL_ELICITATION_ORCHESTRATION_VERSION);

  const baseInput = (operationId, timeoutMs) => ({
    serverUrl: evidence.serverUrl,
    serverKey: "controlled-spike-server",
    operationId,
    gen: 1,
    timeoutMs,
    pollMs: 300,
    authToken: AUTH_TOKEN,
  });

  // ── Scenario A: restart while parked; recover via status query; one effect.
  {
    const id = "ue-spike-A";
    const w1 = startWorker("A1");
    allWorkers.push(w1);
    capture(w1);
    await w1.ready;
    await startInstance(id, baseInput("op-A", 20000));
    const waiting = await waitCustomStatus(client, id, (p) => p.phase === "waiting");
    const deadline0 = waiting.parsed.deadline;
    const kill = await killHard(w1);
    const consentAt = mark();
    await raise(client, id, "ue-event", { type: "consent", elicitationId: `el-op-A`, gen: 1 });
    const authAt = await completeAuth("op-A");
    const w2 = startWorker("A2");
    allWorkers.push(w2);
    capture(w2);
    await w2.ready;
    const final = await client.waitForOrchestration(id, 30000);
    const out = outOf(final);
    const state = await serverState();
    const opA = state.operations.find((o) => o.operationId === "op-A");
    assert.equal(out.status, "completed", "A completes after restart");
    assert.equal(out.deadline, deadline0, "deadline retained across restart (Inv_DeadlineOnce)");
    assert.equal(out.consents.length, 1, "consent recorded");
    assert.equal(out.settled.length, 1, "completion settled");
    assert.equal(out.effectApplied, true, "retry gate opened and dispatched");
    assert.equal(opA.effects, 1, "exactly one external effect (Inv_EffectOnce)");
    assert.notEqual(w1.pid, w2.pid, "new worker process");
    evidence.scenarios.A = {
      instanceId: id, waiting, deadline0, kill, consentAt, authAt,
      pids: [w1.pid, w2.pid], w1StderrTail: w1.stderr.slice(-400), out, effectCount: opA.effects,
      history: await historyKinds(client, id), ...mark(),
    };
    // Free the worker pool: an idle registered worker would otherwise take
    // later scenarios' activity dispatches.
    try { process.kill(w2.pid, "SIGKILL"); } catch {}
    await new Promise((r) => w2.child.once("exit", r));
  }

  // ── Scenario B: consent but no completion; expiry; no external claim.
  {
    const id = "ue-spike-B";
    const w = startWorker("B1");
    capture(w);
    await w.ready;
    await startInstance(id, baseInput("op-B", 2000));
    await waitCustomStatus(client, id, (p) => p.phase === "waiting");
    await raise(client, id, "ue-event", { type: "consent", elicitationId: `el-op-B`, gen: 1 });
    const final = await client.waitForOrchestration(id, 30000);
    const out = outOf(final);
    const state = await serverState();
    assert.equal(out.status, "timedOut", "B expires");
    assert.equal(out.effectApplied, false, "no dispatch after expiry");
    assert.deepEqual(out.claims, {}, "no claim about the external grant (Inv_ClaimsBoundToLocal)");
    assert.equal(out.settled.length, 0, "nothing settled");
    assert.equal(state.operations.find((o) => o.operationId === "op-B").effects, 0, "no effect after expiry");
    await raise(client, id, "ue-event", { type: "completion", elicitationId: `el-op-B`, serverKey: "controlled-spike-server", gen: 1 });
    evidence.scenarios.B = { instanceId: id, out, effects: 0, ...mark() };
    w.child.kill("SIGKILL");
  }

  // ── Scenario B2: completion without consent; gate holds; no effect.
  {
    const id = "ue-spike-B2";
    const w = startWorker("B21");
    capture(w);
    await w.ready;
    await startInstance(id, baseInput("op-B2", 2000));
    await waitCustomStatus(client, id, (p) => p.phase === "waiting");
    await completeAuth("op-B2");
    const final = await client.waitForOrchestration(id, 30000);
    const out = outOf(final);
    const state = await serverState();
    assert.equal(out.status, "timedOut", "B2 expires: completion cannot replace consent");
    assert.equal(out.settled.length, 1, "genuine completion recorded");
    assert.equal(out.consents.length, 0, "consent still missing (Inv_SettleGenuine: consent is not completion)");
    assert.equal(out.effectApplied, false, "gate blocked the dispatch");
    assert.equal(state.operations.find((o) => o.operationId === "op-B2").effects, 0, "no effect without consent");
    evidence.scenarios.B2 = { instanceId: id, out, effects: 0, ...mark() };
    w.child.kill("SIGKILL");
  }

  // ── Scenario C: wrong-server and stale-generation completions are inert; cancel ends the local generation.
  {
    const id = "ue-spike-C";
    const w = startWorker("C1");
    capture(w);
    await w.ready;
    await startInstance(id, baseInput("op-C", 20000));
    await waitCustomStatus(client, id, (p) => p.phase === "waiting");
    await raise(client, id, "ue-event", { type: "completion", elicitationId: `el-op-C`, serverKey: "other-server", gen: 1 });
    await raise(client, id, "ue-event", { type: "completion", elicitationId: `el-op-C`, serverKey: "controlled-spike-server", gen: 0 });
    await raise(client, id, "ue-event", { type: "cancel", reason: "user-cancel" });
    const final = await client.waitForOrchestration(id, 30000);
    const out = outOf(final);
    const state = await serverState();
    assert.equal(out.status, "cancelled", "C cancels");
    assert.equal(out.settled.length, 0, "wrong-server and stale-gen completions did not settle (Inv_SettleGenuine)");
    assert.ok(out.rejected.length >= 2, "both fenced completions recorded as rejected");
    assert.equal(out.effectApplied, false, "no dispatch after cancel");
    assert.deepEqual(out.claims, {}, "cancel claims nothing about the external grant");
    assert.equal(state.operations.find((o) => o.operationId === "op-C").effects, 0, "no effect after cancel");
    evidence.scenarios.C = { instanceId: id, out, effects: 0, ...mark() };
    w.child.kill("SIGKILL");
  }

  // ── Scenario D: SIGKILL after the server effect, before the durable result commit; replay is idempotent.
  {
    const id = "ue-spike-D";
    const w1 = startWorker("D1", { crashOnEffect: true });
    capture(w1);
    await w1.ready;
    await startInstance(id, baseInput("op-D", 20000));
    await waitCustomStatus(client, id, (p) => p.phase === "waiting");
    await raise(client, id, "ue-event", { type: "consent", elicitationId: `el-op-D`, gen: 1 });
    await completeAuth("op-D");
    // Wait for the server-side effect to land (the activity will SIGKILL itself
    // right after this), then make sure the worker is dead before replaying.
    let effectLanded = false;
    for (let i = 0; i < 80 && !effectLanded; i++) {
      const st = await serverState();
      effectLanded = st.operations.find((o) => o.operationId === "op-D")?.effects === 1;
      if (!effectLanded) await sleep(100);
    }
    assert.ok(effectLanded, "server effect landed before the crash");
    const kill = await killHard(w1);
    const stateMid = await serverState();
    assert.equal(stateMid.operations.find((o) => o.operationId === "op-D").effects, 1, "effect applied exactly once before the crash");
    const w2 = startWorker("D2");
    capture(w2);
    await w2.ready;
    // duroxide backs off the retry of the crashed activity attempt; wait past it.
    const final = await client.waitForOrchestration(id, 90000);
    const out = outOf(final);
    const state = await serverState();
    assert.equal(out.status, "completed", "D completes after crash replay");
    assert.equal(out.duplicate, true, "replayed dispatch hit the server-backed idempotency key");
    assert.equal(state.operations.find((o) => o.operationId === "op-D").effects, 1, "one external effect across the crash (Inv_EffectOnce)");
    evidence.scenarios.D = {
      instanceId: id, kill, pids: [w1.pid, w2.pid], out, midStateEffects: 1, finalEffects: 1,
      crashWindow: "server mutation committed, activity result not committed; fenced by key ue:op-D:g1",
      ...mark(),
    };
  }

  evidence.finishedAtUtc = new Date().toISOString();
  evidence.totalElapsedMs = Date.now() - t0;
  evidence.finalServerState = await serverState();
  fs.writeFileSync(path.join(resultsDir, "evidence.json"), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({
    pass: true,
    scenarios: Object.fromEntries(Object.entries(evidence.scenarios).map(([k, v]) => [k, {
      status: v.out?.status ?? "ok",
      pids: v.pids ?? [],
      effects: v.finalEffects ?? v.effectCount ?? v.effects ?? 0,
      deadline0: v.deadline0 ?? null,
    }])),
    totalElapsedMs: evidence.totalElapsedMs,
    resultsDir,
  }, null, 2));
  process.exit(0);
}

run().catch((e) => {
  evidence.error = { message: e.message, stack: (e.stack ?? "").split("\n").slice(0, 6).join("\n"), atUtc: new Date().toISOString() };
  fs.mkdirSync(resultsDir, { recursive: true });
  fs.writeFileSync(path.join(resultsDir, "evidence.json"), JSON.stringify(evidence, null, 2));
  console.error("SPIKE_TEST_FAILED:", e.message);
  process.exit(1);
});
