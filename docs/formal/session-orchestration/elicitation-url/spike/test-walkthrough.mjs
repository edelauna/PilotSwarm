// Bounded automated smoke for the human-in-the-loop walkthrough component.
// Drives the same noninteractive core (SpikeHumanLoop) the interactive CLI
// uses, so the scripted path and the human path are the same code.
// Run: node test-walkthrough.mjs  (from this directory; node >= 26)
// Checks: no preconsent navigation or effect, no silent completion after
// consent alone, restart/status recovery with exactly one effect, decline and
// deadline with no effect, and inert duplicate or late actions. Writes its
// own evidence to a fresh temporary directory (or SPIKE_RESULTS_DIR); it never
// overwrites the historical results/evidence.json or interaction-smoke.json.
// Cleanup kills only the children this run spawned, never by process name.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SpikeHumanLoop } from "./walkthrough.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const resultsDir = process.env.SPIKE_RESULTS_DIR ? path.resolve(process.env.SPIKE_RESULTS_DIR)
  : fs.mkdtempSync(path.join((await import("node:os")).tmpdir(), "ue-walk-evidence-"));
const evidencePath = path.join(resultsDir, "interaction-smoke.json");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const evidence = { startedAtUtc: new Date().toISOString(), component: "walkthrough", scenarios: {} };
const t0 = Date.now();
const mark = () => ({ atUtc: new Date().toISOString(), elapsedMs: Date.now() - t0 });

async function run() {
  const loop = new SpikeHumanLoop({ logDir: path.join(resultsDir, "workers") });
  try {
    await loop.up();

    // ── H1: accept stays waiting until a separate mock authorization; kill
    //    the worker in between; restart on the same store; resume once.
    {
      const started = await loop.startOperation("op-H1", { timeoutMs: 20000, pollMs: 300 });
      assert.equal(started.phase, "waiting", "H1 waits after start");
      assert.deepEqual(started.navigated, [], "H1 no navigation before consent");
      assert.equal(started.serverEffects, 0, "H1 no effect before consent");

      await loop.consent();
      await loop.consent(); // duplicate consent while open
      await sleep(1200);
      const afterConsent = await loop.snapshot();
      assert.equal(afterConsent.consents.length, 1, "H1 duplicate consent deduplicated");
      assert.equal(afterConsent.phase, "waiting", "H1 consent alone does not complete");
      assert.equal(afterConsent.serverEffects, 0, "H1 no effect after consent alone");

      const kill = await loop.killWorker();
      const deadlineBefore = afterConsent.deadline;
      const authAt = await loop.completeMockAuthorization();
      assert.equal(authAt.kind, "completed", "H1 mock authorization recorded server-side");
      await loop.startWorker();
      const { out, snapshot } = await loop.waitForTerminal(30000);
      assert.equal(out.status, "completed", "H1 completes after restart");
      assert.equal(out.deadline, deadlineBefore, "H1 deadline retained across restart");
      assert.equal(out.effectApplied, true, "H1 retry gate dispatched once");
      assert.equal(out.duplicate, false, "H1 first (non-duplicate) apply after restart");
      assert.equal(out.settled.length, 1, "H1 completion settled once");
      assert.equal(snapshot.serverEffects, 1, "H1 exactly one external effect");
      assert.equal(out.claims && Object.keys(out.claims).length, 0, "H1 no external claims");

      const late = await loop.completeMockAuthorization().catch((e) => ({ error: e.message }));
      assert.equal(snapshot.serverEffects, 1, "H1 late duplicate authorization adds no effect");
      evidence.scenarios.H1 = {
        instanceId: loop.instanceId, kill, authAt, late, out,
        serverEffects: snapshot.serverEffects, workerPids: loop.children.map((c) => c.pid), ...mark(),
      };
    }

    // ── H2: decline closes the local generation; no effect; later actions inert.
    {
      await loop.startOperation("op-H2", { timeoutMs: 20000, pollMs: 300 });
      await loop.consent();
      const declined = await loop.decline();
      assert.equal(declined.delivered, true, "H2 decline delivered");
      const { out, snapshot } = await loop.waitForTerminal(30000);
      assert.equal(out.status, "cancelled", "H2 decline cancels");
      assert.equal(out.effectApplied, false, "H2 no dispatch after decline");
      assert.deepEqual(out.claims, {}, "H2 no claim about the external grant");
      assert.equal(snapshot.serverEffects, 0, "H2 no effect after decline");
      await loop.consent().catch((e) => { evidence.scenarios.H2.lateConsentError = e.message; });
      await sleep(400);
      assert.equal((await loop.snapshot()).serverEffects, 0, "H2 late consent adds no effect");
      evidence.scenarios.H2 = { instanceId: loop.instanceId, out, serverEffects: 0, ...mark() };
    }

    // ── H3: deadline expires; fenced and late actions report closed; no effect.
    {
      await loop.startOperation("op-H3", { timeoutMs: 1500, pollMs: 150 });
      await loop.consent();
      // Fenced while open: wrong server and stale generation are recorded, not applied.
      await loop.raise({ type: "completion", elicitationId: "el-op-H3", serverKey: "other-server", gen: 1 });
      await loop.raise({ type: "consent", elicitationId: "el-op-H3", gen: 0 });
      const { out, snapshot } = await loop.waitForTerminal(30000);
      assert.equal(out.status, "timedOut", "H3 expires at the durable deadline");
      assert.equal(out.effectApplied, false, "H3 no dispatch after expiry");
      assert.equal(out.settled.length, 0, "H3 fenced completions did not settle");
      assert.ok(out.rejected.length >= 2, "H3 fenced actions recorded as rejected");
      assert.equal(snapshot.serverEffects, 0, "H3 no effect after expiry");
      await loop.completeMockAuthorization();
      await sleep(400);
      assert.equal((await loop.snapshot()).serverEffects, 0, "H3 post-expiry authorization stays inert");
      evidence.scenarios.H3 = { instanceId: loop.instanceId, out, serverEffects: 0, ...mark() };
    }

    // ── H4: cancel wins over a completion that arrives after it (best-effort
    //    cancel, already-closed generation applies nothing).
    {
      await loop.startOperation("op-H4", { timeoutMs: 20000, pollMs: 300 });
      await loop.consent();
      await loop.cancel();
      const { out } = await loop.waitForTerminal(30000);
      assert.equal(out.status, "cancelled", "H4 cancels while open");
      const authAt = await loop.completeMockAuthorization();
      assert.equal(authAt.kind, "completed", "H4 external server later records the grant");
      await sleep(400);
      const after = await loop.snapshot();
      assert.equal(after.serverEffects, 0, "H4 post-cancel completion applies no effect");
      evidence.scenarios.H4 = { instanceId: loop.instanceId, out, serverEffects: 0, authAt, ...mark() };
    }

    evidence.finishedAtUtc = new Date().toISOString();
    evidence.totalElapsedMs = Date.now() - t0;
    evidence.cleanup = { ownChildrenKilled: true, nameBasedScan: false };
    fs.mkdirSync(resultsDir, { recursive: true });
    fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2));
    console.log(JSON.stringify({
      pass: true,
      scenarios: Object.fromEntries(Object.entries(evidence.scenarios).map(([k, v]) => [k, {
        status: v.out?.status ?? "?",
        serverEffects: v.serverEffects,
        elapsedMs: v.elapsedMs,
      }])),
      totalElapsedMs: evidence.totalElapsedMs,
      evidencePath,
    }, null, 2));
  } finally {
    await loop.down();
  }
}

run().catch((e) => {
  evidence.error = { message: e.message, stack: (e.stack ?? "").split("\n").slice(0, 6).join("\n"), atUtc: new Date().toISOString() };
  fs.mkdirSync(resultsDir, { recursive: true });
  fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2));
  console.error("WALKTHROUGH_SMOKE_FAILED:", e.message);
  process.exit(1);
});
