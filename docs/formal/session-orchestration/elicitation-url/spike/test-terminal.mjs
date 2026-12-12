import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./walkthrough.mjs", import.meta.url));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function terminal(timeoutMs = 20000) {
  const child = spawn(process.execPath, [script, `--timeout-ms=${timeoutMs}`], { stdio: ["pipe", "pipe", "pipe"] });
  let output = "";
  let stderr = "";
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-2000); });
  async function until(check, refresh = false) {
    const deadline = Date.now() + 20000;
    let nextStatus = Date.now() + 500;
    while (Date.now() < deadline) {
      if (check(output)) return output;
      if (child.exitCode !== null) throw new Error(`walkthrough exited ${child.exitCode}: ${stderr}`);
      if (refresh && Date.now() >= nextStatus) {
        child.stdin.write("s\n");
        nextStatus = Date.now() + 500;
      }
      await sleep(25);
    }
    throw new Error("terminal output timeout");
  }
  async function close() {
    if (child.exitCode === null && !child.signalCode) {
      child.stdin.write("q\n");
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { child.kill("SIGTERM"); reject(new Error("walkthrough quit timeout")); }, 5000);
        child.once("exit", () => { clearTimeout(timer); resolve(); });
      });
    }
  }
  return { child, until, close, output: () => output };
}

test("initial menu precedes human input, consent waits and success is authoritative", { timeout: 40000 }, async () => {
  const cli = await terminal();
  try {
    await cli.until(text => text.includes("action>"));
    assert.match(cli.output(), /\[a\] accept/);
    assert.match(cli.output(), /no browser|never opens a browser|no navigation/i);
    cli.child.stdin.write("a\n");
    await cli.until(text => text.includes("waiting for a separate completion"));
    assert.doesNotMatch(cli.output(), /terminal: status=completed/);
    cli.child.stdin.write("m\n");
    await cli.until(text => text.includes("terminal: status=completed"), true);
    assert.match(cli.output(), /effectApplied=true.*effects=1/);
  } finally { await cli.close(); }
});

test("decline reports local cancellation and zero effects", { timeout: 30000 }, async () => {
  const cli = await terminal();
  try {
    await cli.until(text => text.includes("action>"));
    cli.child.stdin.write("d\n");
    await cli.until(text => text.includes("terminal: status=cancelled"));
    assert.match(cli.output(), /effectApplied=false.*effects=0/);
    assert.match(cli.output(), /local generation only/);
  } finally { await cli.close(); }
});

test("timeout reports no applied effect", { timeout: 30000 }, async () => {
  const cli = await terminal(1500);
  try {
    await cli.until(text => text.includes("action>"));
    await sleep(2000);
    cli.child.stdin.write("s\n");
    await cli.until(text => text.includes("terminal: status=timedOut"));
    assert.match(cli.output(), /effectApplied=false.*effects=0/);
  } finally { await cli.close(); }
});
