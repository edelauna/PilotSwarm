import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { SpikeProcesses } from "../../../../docs/formal/session-orchestration/elicitation-url/spike/processes.mjs";

const exited = child => child.exitCode !== null || child.signalCode
  ? Promise.resolve() : new Promise(resolve => child.once("exit", resolve));

test("cleanup reaps owned children and leaves a matching unrelated process alive", async () => {
  const sentinel = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "elicitation-url/spike/worker.mjs"], { stdio: "ignore" });
  const owned = new SpikeProcesses();
  const child = owned.spawn(["-e", "setInterval(() => {}, 1000)"]);
  try {
    await owned.close();
    await owned.close();
    assert.ok(child.signalCode || child.exitCode !== null);
    assert.equal(sentinel.exitCode, null);
    assert.equal(sentinel.signalCode, null);
    assert.doesNotThrow(() => process.kill(sentinel.pid, 0));
  } finally {
    sentinel.kill("SIGKILL");
    await exited(sentinel);
    await owned.close();
  }
});

test("readiness failure is bounded and reaps only the failed child", async () => {
  const owned = new SpikeProcesses();
  try {
    const earlyExit = owned.spawn(["-e", "process.exit(1)"]);
    await assert.rejects(owned.ready(earlyExit, () => false, 2000, "fixture"), /exited before readiness/);
    const wedged = owned.spawn(["-e", "setInterval(() => {}, 1000)"]);
    await assert.rejects(owned.ready(wedged, () => false, 50, "fixture"), /ready timeout/);
    assert.ok(wedged.signalCode || wedged.exitCode !== null);
    assert.equal(owned.active.size, 0);
  } finally { await owned.close(); }
});

test("SIGINT cleanup reaps the interrupted driver's tracked child", { skip: process.platform === "win32" ? "POSIX signal delivery; Windows contributors run the spike in WSL" : false }, async () => {
  const helper = new URL("../../../../docs/formal/session-orchestration/elicitation-url/spike/processes.mjs", import.meta.url).href;
  const driver = spawn(process.execPath, ["--input-type=module", "-e", `
    import { SpikeProcesses } from ${JSON.stringify(helper)};
    const owned = new SpikeProcesses();
    const child = owned.spawn(["-e", "setInterval(() => {}, 1000)"]);
    console.log("OWNED_PID=" + child.pid);
  `], { stdio: ["ignore", "pipe", "pipe"] });
  let text = "";
  try {
    const pid = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("driver readiness timeout")), 3000);
      driver.stdout.on("data", chunk => {
        text += chunk;
        const found = text.match(/OWNED_PID=(\d+)/);
        if (found) { clearTimeout(timer); resolve(Number(found[1])); }
      });
      driver.once("error", reject);
    });
    driver.kill("SIGINT");
    await exited(driver);
    assert.equal(driver.exitCode, 130);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  } finally {
    driver.kill("SIGKILL");
    await exited(driver);
  }
});
