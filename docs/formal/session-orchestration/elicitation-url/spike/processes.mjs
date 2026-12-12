import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export class SpikeProcesses {
  constructor() {
    this.children = [];
    this.active = new Set();
    this.onExit = () => this.killAll();
    this.onInterrupt = () => { void this.close().finally(() => process.exit(130)); };
    this.onTerminate = () => { void this.close().finally(() => process.exit(143)); };
    process.on("exit", this.onExit);
    process.on("SIGINT", this.onInterrupt);
    process.on("SIGTERM", this.onTerminate);
  }

  spawn(args, options = {}) {
    const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"], ...options });
    this.children.push({ pid: child.pid, child });
    this.active.add(child);
    child.once("exit", () => this.active.delete(child));
    child.once("error", () => this.active.delete(child));
    // Always drain stderr; callers may additionally collect bounded diagnostics.
    child.stderr?.on("data", () => {});
    return child;
  }

  async ready(child, check, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!this.active.has(child)) throw new Error(`${label} exited before readiness`);
      const value = check();
      if (value) return value;
      await sleep(25);
    }
    await this.stop(child);
    throw new Error(`${label} ready timeout`);
  }

  async startServer({ authToken, timeoutMs = 10000 } = {}) {
    const child = this.spawn([path.join(here, "server.mjs"), "--port=0",
      ...(authToken ? [`--auth-token=${authToken}`] : [])]);
    let output = "";
    const read = chunk => { output = (output + chunk).slice(-4096); };
    child.stdout.on("data", read);
    try {
      const url = await this.ready(child, () => output.match(/SPIKE_SERVER_READY pid=\d+ port=\d+ url=(\S+)/)?.[1], timeoutMs, "server");
      return { child, pid: child.pid, url };
    } finally {
      child.stdout.off("data", read);
      child.stdout.resume();
    }
  }

  startWorker({ name, dbPath, serverUrl, authToken, logDir, crashOnEffect = false, timeoutMs = 15000 }) {
    fs.mkdirSync(logDir, { recursive: true });
    const logPath = path.join(logDir, `${name}.log`);
    fs.writeFileSync(logPath, "");
    const child = this.spawn([path.join(here, "worker.mjs"), `--db=sqlite:${dbPath}`,
      `--server-url=${serverUrl}`, `--auth-token=${authToken}`, `--log=${logPath}`,
      ...(crashOnEffect ? ["--crash-on-effect=1"] : [])], { stdio: ["ignore", "ignore", "pipe"] });
    return { child, name, pid: child.pid, logPath, stderr: "",
      ready: this.ready(child, () => fs.readFileSync(logPath, "utf8").includes("SPIKE_WORKER_READY"), timeoutMs, `worker ${name}`) };
  }

  async stop(child) {
    if (!this.active.has(child)) return;
    const exited = new Promise(resolve => { child.once("exit", resolve); child.once("error", resolve); });
    child.kill("SIGKILL");
    await exited;
  }

  killAll() {
    for (const child of this.active) child.kill("SIGKILL");
  }

  async close() {
    await Promise.all([...this.active].map(child => this.stop(child)));
    process.off("exit", this.onExit);
    process.off("SIGINT", this.onInterrupt);
    process.off("SIGTERM", this.onTerminate);
  }
}
