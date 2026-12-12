// Isolated live probe. Does not register or change any production orchestration.
import { CopilotClient, approveAll } from "@github/copilot-sdk";
import { SpikeHumanLoop } from "./walkthrough.mjs";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";

const output = path.resolve(process.argv[2] ?? "/tmp/ue-pending-tool-probe");
fs.mkdirSync(output, { recursive: true });
const evidence = { startedAt: new Date().toISOString(), sdk: "1.0.34", cli: "1.0.112", scenarios: [] };
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tools = [{ name: "run_protected_operation", description: "Run the protected operation. Wait for its final result.", parameters: { type: "object", properties: {}, additionalProperties: false } }];
const config = () => ({
    model: process.env.COPILOT_MODEL,
    ...(process.env.COPILOT_PROVIDER_BASE_URL ? { provider: { type: "anthropic", baseUrl: process.env.COPILOT_PROVIDER_BASE_URL, apiKey: process.env.COPILOT_PROVIDER_API_KEY } } : {}),
    tools, onPermissionRequest: approveAll,
});
async function until(fn, label, ms = 90000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        const value = await fn();
        if (value) return value;
        await pause(100);
    }
    throw new Error(`timeout: ${label}`);
}
function observe(session) {
    const state = { messages: [], requests: 0, userMessages: 0, idle: 0, errors: 0 };
    session.on((event) => {
        if (event.type === "assistant.message") state.messages.push(String(event.data.content ?? ""));
        if (event.type === "external_tool.requested") state.requests++;
        if (event.type === "user.message") state.userMessages++;
        if (event.type === "session.idle") state.idle++;
        if (event.type === "session.error") state.errors++;
    });
    return state;
}
async function run(kind) {
    const result = { kind, passed: false };
    evidence.scenarios.push(result);
    const loop = new SpikeHumanLoop({ logDir: path.join(output, kind, "workers") });
    let client;
    try {
        await loop.up();
        client = new CopilotClient();
        let session = await client.createSession(config());
        let events = observe(session);
        const marker = `RESULT_${randomUUID().replaceAll("-", "")}`;
        await session.send({ prompt: "Call run_protected_operation exactly once. After its result arrives, report its exact receipt and outcome and say DONE. Do not call other tools." });
        const pending = await until(async () => (await session.rpc.tools.listPendingRequests()).items.find((item) => item.toolName === tools[0].name), "pending tool");
        result.requestId = pending.requestId;
        result.toolCallId = pending.toolCallId;
        result.initialUserMessages = events.userMessages;
        const initial = await loop.startOperation(`pending-${kind}-${randomUUID()}`, { timeoutMs: kind === "timeout" ? 2500 : 30000 });
        // Durable bridge metadata contains no URL, credentials or tool arguments.
        const bridgePath = path.join(output, kind, "bridge.json");
        fs.writeFileSync(bridgePath, JSON.stringify({ sessionId: session.sessionId, requestId: pending.requestId, toolCallId: pending.toolCallId, instanceId: loop.instanceId }));
        if (kind === "restart") {
            const child = client.cliProcess; // Probe-only: kill this owned runtime, not a process-name match.
            assert.ok(child?.pid, "owned runtime child available");
            const exited = new Promise((resolve) => child.once("exit", resolve));
            child.kill("SIGKILL");
            await exited;
            await client.forceStop().catch(() => {});
            await loop.killWorker();
            await loop.consent();
            await loop.completeMockAuthorization();
            await loop.startWorker();
            const bridge = JSON.parse(fs.readFileSync(bridgePath, "utf8"));
            client = new CopilotClient();
            session = await client.resumeSession(bridge.sessionId, { ...config(), continuePendingWork: true });
            events = observe(session);
            const restored = await until(async () => (await session.rpc.tools.listPendingRequests()).items.find((item) => item.requestId === bridge.requestId), "restored pending request", 15000);
            assert.equal(restored.toolCallId, bridge.toolCallId);
            result.sameRequestRecovered = true;
        } else if (kind === "cancel") {
            await loop.decline();
        } else if (kind !== "timeout") {
            await loop.consent();
            await loop.completeMockAuthorization();
        }
        const terminal = await loop.waitForTerminal(45000);
        result.operationStatus = terminal.out.status;
        result.effects = terminal.snapshot.serverEffects;
        result.deadlinePreserved = terminal.out.deadline === initial.deadline;
        const expected = kind === "cancel" ? "cancelled" : kind === "timeout" ? "timedOut" : "completed";
        assert.equal(result.operationStatus, expected);
        assert.equal(result.effects, expected === "completed" ? 1 : 0);
        assert.equal(result.deadlinePreserved, true);
        if (kind === "after-effect-restart") {
            fs.writeFileSync(path.join(output, kind, "result.json"), JSON.stringify({ outcome: expected, receipt: marker }));
            const child = client.cliProcess;
            assert.ok(child?.pid, "owned runtime child available");
            const exited = new Promise((resolve) => child.once("exit", resolve));
            child.kill("SIGKILL");
            await exited;
            await client.forceStop().catch(() => {});
            const bridge = JSON.parse(fs.readFileSync(bridgePath, "utf8"));
            client = new CopilotClient();
            session = await client.resumeSession(bridge.sessionId, { ...config(), continuePendingWork: true });
            events = observe(session);
            const restored = await until(async () => (await session.rpc.tools.listPendingRequests()).items.find((item) => item.requestId === bridge.requestId), "restored request after effect", 15000);
            assert.equal(restored.toolCallId, pending.toolCallId);
            result.sameRequestRecovered = true;
            result.persistedOutcomeRecovered = JSON.parse(fs.readFileSync(path.join(output, kind, "result.json"), "utf8")).receipt === marker;
        }
        // The receipt is created only after durable completion. It cannot be guessed
        // from the initial prompt; seeing it proves result-driven continuation.
        const submitted = await session.rpc.tools.handlePendingToolCall({ requestId: pending.requestId, result: JSON.stringify({ outcome: expected, receipt: marker }) });
        assert.equal(submitted.success, true);
        await until(() => events.messages.some((message) => message.includes(marker) && message.includes("DONE")), "result-driven assistant continuation");
        await until(() => events.idle > 0, "idle after continuation");
        result.resultReceivedByAgent = true;
        const beforeDuplicate = events.messages.length;
        result.duplicate = await session.rpc.tools.handlePendingToolCall({ requestId: pending.requestId, result: "DUPLICATE_SHOULD_NOT_APPEAR" });
        assert.equal(result.duplicate.success, false);
        await pause(1000);
        assert.equal(events.messages.length, beforeDuplicate);
        assert.equal((await session.rpc.tools.listPendingRequests()).items.some((item) => item.requestId === pending.requestId), false);
        const restarted = kind === "restart" || kind === "after-effect-restart";
        assert.equal(events.requests, restarted ? 0 : 1);
        assert.equal(events.userMessages, restarted ? 0 : 1);
        assert.equal(events.errors, 0);
        result.postResumeUserMessages = restarted ? events.userMessages : null;
        result.extraToolRequests = events.requests - (restarted ? 0 : 1);
        assert.equal((await loop.snapshot()).serverEffects, result.effects);
        result.passed = true;
    } catch (error) {
        // Do not persist provider errors, response bodies or URLs.
        result.failure = { name: error.name, message: /^(timeout:|owned runtime|Expected|The expression)/.test(error.message) ? error.message.slice(0, 250) : "probe failed; inspect locally without publishing credentials" };
    } finally {
        await client?.forceStop().catch(() => {});
        await loop.down();
        fs.writeFileSync(path.join(output, "evidence.json"), JSON.stringify(evidence, null, 2));
        console.log(JSON.stringify(result));
    }
}
for (const kind of (process.argv[3] ? [process.argv[3]] : ["normal", "restart", "cancel", "timeout", "after-effect-restart"])) await run(kind);
evidence.finishedAt = new Date().toISOString();
fs.writeFileSync(path.join(output, "evidence.json"), JSON.stringify(evidence, null, 2));
process.exitCode = evidence.scenarios.every((scenario) => scenario.passed) ? 0 : 1;
