// Human-in-the-loop walkthrough for the URL-elicitation spike.
// Interactive:   node walkthrough.mjs [--timeout-ms=20000] [--operation=walk-1]
// Noninteractive: import { SpikeHumanLoop } from "./walkthrough.mjs";
// Reuses the spike contract unchanged: server.mjs, adapter.mjs, worker.mjs and
// the frozen spike::url-elicitation 1.0.0 orchestration on a real Duroxide
// SQLite store. Human actions here drive the same durable queue and status
// contract the test harness uses; nothing is simulated locally.
// This program never opens a browser and never navigates. Consent is one
// explicit action. Mock authorization is a second, separate explicit action
// that simulates the server-side OAuth completion. A browser return alone is
// not a trusted completion in production.
// Process ownership: this driver kills only the children it spawned
// (server, workers). It never scans or kills by process name.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import readline from "node:readline/promises";
import { URL_ELICITATION_ORCHESTRATION_NAME, URL_ELICITATION_ORCHESTRATION_VERSION } from "./urlElicitationOrchestration.ts";
import { SERVER_KEY, withClient } from "./adapter.mjs";

const require = createRequire(import.meta.url);
const { Client, SqliteProvider } = require("duroxide");

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../../../..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

// Reusable noninteractive core. The interactive CLI and the automated smoke
// both drive this class, so the tested path and the human path are the same.
export class SpikeHumanLoop {
  constructor({ logDir = path.join(here, "results", "walkthrough") } = {}) {
    this.logDir = logDir;
    this.children = [];
    this.workerSeq = 0;
    this.worker = null;
    this.serverUrl = null;
    this.dbPath = null;
    this.scratch = null;
    this.client = null;
    this.provider = null;
    this.operationId = null;
    this.instanceId = null;
    // Temporary capability held in memory only. Passed to the local server and
    // worker at spawn time, never printed, never written to any artifact.
    this.authToken = randomUUID().replace(/-/g, "");
  }

  async up() {
    fs.mkdirSync(this.logDir, { recursive: true });
    fs.mkdirSync(path.join(repoRoot, ".tmp"), { recursive: true });
    this.scratch = fs.mkdtempSync(path.join(repoRoot, ".tmp", "ue-walk-"));
    this.dbPath = path.join(this.scratch, "walk.db");
    await this.startServer();
    this.provider = await SqliteProvider.open(`sqlite:${this.dbPath}`);
    this.client = new Client(this.provider);
    await this.startWorker();
  }

  async startServer() {
    const child = spawn(process.execPath, [
      path.join(here, "server.mjs"),
      "--port=0",
      `--auth-token=${this.authToken}`,
    ], { stdio: ["ignore", "pipe", "pipe"] });
    this.track(child);
    const url = await new Promise((resolve, reject) => {
      let out = "";
      child.stdout.on("data", (d) => {
        out += d;
        const hit = out.match(/SPIKE_SERVER_READY pid=(\d+) port=(\d+) url=(\S+)/);
        if (hit) resolve(hit[3]);
      });
      child.on("exit", (code) => reject(new Error(`server exited early code=${code}`)));
      setTimeout(() => reject(new Error("server ready timeout")), 10000);
    });
    this.serverUrl = url;
    return url;
  }

  async startWorker() {
    const name = `W${++this.workerSeq}`;
    const logPath = path.join(this.logDir, `${name}.log`);
    fs.writeFileSync(logPath, "");
    const child = spawn(process.execPath, [
      path.join(here, "worker.mjs"),
      `--db=sqlite:${this.dbPath}`,
      `--server-url=${this.serverUrl}`,
      `--auth-token=${this.authToken}`,
      `--log=${logPath}`,
    ], { stdio: ["ignore", "ignore", "pipe"] });
    this.track(child);
    const startedAt = Date.now();
    while (Date.now() - startedAt < 15000) {
      if (fs.readFileSync(logPath, "utf8").includes("SPIKE_WORKER_READY")) break;
      await sleep(100);
    }
    if (!fs.readFileSync(logPath, "utf8").includes("SPIKE_WORKER_READY")) {
      throw new Error(`worker ${name} ready timeout`);
    }
    this.worker = { name, pid: child.pid, child, logPath };
    return this.worker;
  }

  track(child) {
    this.children.push({ pid: child.pid, child });
  }

  // Own children only: never a name-based scan, never an unrelated process.
  async killWorker() {
    if (!this.worker) throw new Error("no running worker");
    const { pid, child } = this.worker;
    try { process.kill(pid, "SIGKILL"); } catch { /* already dead */ }
    await new Promise((r) => {
      if (child.exitCode !== null || child.signalCode) return r();
      child.once("exit", r);
    });
    this.worker = null;
    return { pid, signal: "SIGKILL" };
  }

  async startOperation(operationId, { timeoutMs = 20000, pollMs = 300 } = {}) {
    this.operationId = operationId;
    this.instanceId = `ue-walk-${operationId}`;
    await this.client.startOrchestrationVersioned(
      this.instanceId,
      URL_ELICITATION_ORCHESTRATION_NAME,
      {
        serverUrl: this.serverUrl,
        serverKey: SERVER_KEY,
        operationId,
        gen: 1,
        timeoutMs,
        pollMs,
        authToken: this.authToken,
      },
      URL_ELICITATION_ORCHESTRATION_VERSION,
    );
    return this.waitForPhase("waiting", 15000);
  }

  async requiredElicitationId(timeoutMs = 8000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const snap = await this.snapshot();
      if (snap.required.length > 0) return snap.required[0];
      await sleep(150);
    }
    throw new Error("no required elicitation id in the status projection");
  }

  async raise(data) {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await this.client.enqueueEvent(this.instanceId, "ue-events", JSON.stringify(data));
        return true;
      } catch (e) {
        if (attempt === 4) { this.lastRaiseError = e.message; return false; }
        await sleep(200);
      }
    }
    return false;
  }

  // Explicit human consent. This is the only local act that records consent.
  async consent() {
    const elicitationId = await this.requiredElicitationId();
    return { elicitationId, delivered: await this.raise({ type: "consent", elicitationId, gen: 1 }) };
  }

  // Second explicit act. Simulates the downstream server recording the OAuth
  // completion after the browser round-trip. Distinct from consent by design.
  async completeMockAuthorization() {
    return withClient(this.serverUrl, (c) =>
      c.callTool({ name: "test_complete_authorization", arguments: { operationId: this.operationId } }),
    ).then((r) => JSON.parse(r.content[0].text));
  }

  // Decline or dismiss closes the local generation. It claims nothing about
  // the external OAuth transaction.
  async decline() {
    return { delivered: await this.raise({ type: "cancel", reason: "user-decline" }) };
  }

  async cancel() {
    return { delivered: await this.raise({ type: "cancel", reason: "user-cancel" }) };
  }

  async serverState() {
    return withClient(this.serverUrl, (c) =>
      c.callTool({ name: "test_state", arguments: {} }),
    ).then((r) => JSON.parse(r.content[0].text));
  }

  // Authoritative state only: the durable status projection and the server
  // record. No optimistic local bookkeeping.
  async snapshot() {
    const st = await this.client.getStatus(this.instanceId);
    let parsed = null;
    if (st?.customStatus) {
      try { parsed = JSON.parse(st.customStatus); } catch { /* between turns */ }
    }
    const opState = (await this.serverState()).operations.find((o) => o.operationId === this.operationId) ?? null;
    return {
      instanceId: this.instanceId,
      runtimeStatus: st?.status ?? "unknown",
      phase: parsed?.phase ?? null,
      required: parsed?.required ?? [],
      consents: parsed?.consents ?? [],
      navigated: parsed?.navigated ?? [],
      settled: parsed?.settled ?? [],
      rejectedCount: parsed?.rejected ?? 0,
      deadline: parsed?.deadline ?? null,
      deadlineMsLeft: parsed?.deadline ? parsed.deadline - Date.now() : null,
      destinationUrl: opState?.url ?? null,
      serverAuthorized: opState?.authorized ?? false,
      serverEffects: opState?.effects ?? 0,
    };
  }

  async waitForPhase(phase, timeoutMs = 15000) {
    const end = Date.now() + timeoutMs;
    let snap = null;
    while (Date.now() < end) {
      snap = await this.snapshot();
      if (snap.phase === phase) return snap;
      await sleep(120);
    }
    throw new Error(`phase ${phase} timeout; last=${JSON.stringify(snap)}`);
  }

  async waitForTerminal(timeoutMs = 30000) {
    const final = await this.client.waitForOrchestration(this.instanceId, timeoutMs);
    const out = typeof final.output === "string" ? JSON.parse(final.output) : final.output;
    return { out, snapshot: await this.snapshot() };
  }

  async down() {
    for (const { pid } of this.children) {
      try { process.kill(pid, "SIGKILL"); } catch { /* already dead */ }
    }
    for (const { child } of this.children) {
      await new Promise((r) => {
        if (child.exitCode !== null || child.signalCode) return r();
        child.once("exit", r);
        setTimeout(r, 2000).unref?.();
      });
    }
    this.children = [];
    this.worker = null;
    try { await this.client?.close(); } catch { /* already closed */ }
    try { await this.provider?.close(); } catch { /* already closed */ }
  }
}

function line(label, value) {
  console.log(`  ${label.padEnd(18)} ${value}`);
}

async function showStatus(loop, verdict = "") {
  const s = await loop.snapshot();
  console.log("");
  console.log(`  ── authoritative status ${verdict} ──────────────────────────`);
  line("operation id", s.instanceId);
  line("server", new URL(loop.serverUrl).host);
  line("destination url", s.destinationUrl ?? "(not yet required)");
  line("deadline", s.deadline ? `${new Date(s.deadline).toISOString()} (ms left ${s.deadlineMsLeft})` : "(none)");
  line("phase", `${s.phase} / runtime ${s.runtimeStatus}`);
  line("consented", s.consents.join(", ") || "(none)");
  line("navigated (sim)", s.navigated.join(", ") || "(none)");
  line("settled", s.settled.join(", ") || "(none)");
  line("rejected", String(s.rejectedCount));
  line("server effects", String(s.serverEffects));
  if (s.serverAuthorized) line("server grant", "authorized (mock)");
  console.log("  ────────────────────────────────────────────────────────────");
  return s;
}

function makeLineSource() {
  const rl = readline.createInterface({ input: process.stdin });
  const queue = [];
  let waiting = null;
  let done = false;
  const settle = (value) => {
    if (waiting) {
      const resolve = waiting;
      waiting = null;
      resolve(value);
    }
  };
  rl.on("line", (l) => {
    if (waiting) {
      const resolve = waiting;
      waiting = null;
      resolve(l);
    } else {
      queue.push(l);
    }
  });
  rl.on("close", () => {
    done = true;
    settle(null);
  });
  return () => new Promise((resolve) => {
    if (queue.length > 0) return resolve(queue.shift());
    if (done) return resolve(null);
    waiting = resolve;
  });
}

async function runInteractive() {
  const timeoutMs = Number(arg("timeout-ms", "20000"));
  const operationId = arg("operation", "walk-1");
  const loop = new SpikeHumanLoop();
  const bye = () => { void loop.down(); };
  process.on("exit", bye);
  process.on("SIGINT", () => { bye(); process.exit(130); });

  console.log("URL elicitation spike: human walkthrough");
  console.log("");
  console.log("  Safety model:");
  console.log("  - No browser is opened and no navigation is performed by this program.");
  console.log("  - The destination URL below is a mock on this machine's loopback or a");
  console.log("    reserved example domain. It holds no real grant. Opening it is");
  console.log("    optional and manual.");
  console.log("  - [a] consent is one explicit local act.");
  console.log("  - [m] mock authorization is a separate explicit act that simulates the");
  console.log("    downstream server recording the OAuth completion. In production a");
  console.log("    browser return alone is never a trusted completion.");
  console.log("  - [d] decline and [x] cancel close the local generation only.");
  console.log("");

  await loop.up();
  console.log(`  store:    ${loop.dbPath}`);
  console.log(`  worker:   pid ${loop.worker.pid} log ${loop.worker.logPath}`);
  await loop.startOperation(operationId, { timeoutMs });
  await showStatus(loop, "after start");

   const nextLine = makeLineSource();
   const menu = `
   [a] accept (consent)     [m] complete mock authorization
   [d] decline / dismiss    [x] cancel
  [k] kill worker          [w] restart worker (same store)
  [s] show status          [q] quit
  action>`;
  for (;;) {
    let answer;
    try {
      const raw = await nextLine();
      if (raw === null) break;
      process.stdout.write(menu);
      answer = raw.trim().toLowerCase();
    } catch {
      break;
    }
    try {
      if (answer === "q") break;
      else if (answer === "a") {
        const r = await loop.consent();
        console.log(`  consent event delivered=${r.delivered} elicitation=${r.elicitationId}; waiting for a separate completion`);
        await sleep(800);
      } else if (answer === "m") {
        const r = await loop.completeMockAuthorization();
        console.log(`  mock authorization on server: kind=${r.kind} completedAtMs=${r.completedAtMs}`);
        await sleep(800);
      } else if (answer === "d") {
        const r = await loop.decline();
        console.log(`  decline event delivered=${r.delivered}; closes the local generation only`);
        await sleep(800);
      } else if (answer === "x") {
        const r = await loop.cancel();
        console.log(`  cancel event delivered=${r.delivered}; closes the local generation only`);
        await sleep(800);
      } else if (answer === "k") {
        const r = await loop.killWorker();
        console.log(`  worker pid ${r.pid} killed (${r.signal}); the durable record stays`);
      } else if (answer === "w") {
        const w = await loop.startWorker();
        console.log(`  worker pid ${w.pid} restarted on the same store`);
      } else if (answer === "s") {
        // fall through to the snapshot below
      } else if (answer === "") {
        // fall through to the snapshot below
      } else {
        console.log("  unknown action");
        continue;
      }
      const s = await showStatus(loop);
      const terminal = s.phase === "closed" || /completed|failed|terminated/i.test(s.runtimeStatus);
      if (terminal) {
        const { out } = await loop.waitForTerminal(30000);
        console.log("");
        console.log(`  terminal: status=${out.status} effectApplied=${out.effectApplied} duplicate=${out.duplicate ?? false} effects=${s.serverEffects}`);
        console.log(`  claims about the external grant: ${JSON.stringify(out.claims)}`);
        console.log("  (terminal; further actions are inert). Press q to quit, or");
        console.log("  start a new walkthrough with --operation=<id>.");
      }
    } catch (e) {
      console.log(`  action failed: ${e.message}`);
    }
  }
  await loop.down();
  console.log("  walkthrough closed; own processes stopped.");
  process.exit(0);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  runInteractive().catch((e) => {
    console.error("WALKTHROUGH_FAILED:", e.message);
    process.exitCode = 1;
  });
}
