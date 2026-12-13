// One disposable Duroxide worker. The tests restart this process against the same SQLite file.
import { createRequire } from 'node:module';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { NAME, VERSION, userControlledElicitation_1_0_0 } from './orchestration.mjs';
const { Runtime, SqliteProvider } = createRequire(import.meta.url)('duroxide');

function userActionOrError(error) {
    if (error.code !== -32042) return { kind: 'error', code: 'mcp_request_failed' };
    const elicitation = error.data?.elicitations?.[0];
    if (!elicitation || elicitation.mode !== 'url') return { kind: 'error', code: 'invalid_elicitation' };
    let url;
    try { url = new URL(elicitation.url); }
    catch { return { kind: 'error', code: 'invalid_url' }; }
    if (url.protocol !== 'https:' || url.hostname !== 'auth.example.test' || url.username || url.password) {
        return { kind: 'error', code: 'url_rejected' };
    }
    // The full URL is discarded. No UI or URL registry is implemented in this spike.
    return { kind: 'user-action-required', hostname: url.hostname };
}

async function callTool({ serverUrl }) {
    const client = new Client({ name: 'durable-wait-spike', version: '1' }, { capabilities: { elicitation: { url: {} } } });
    // This spike exercises ended requests only. It does not keep a live callback open.
    client.setRequestHandler(ElicitRequestSchema, async () => ({ action: 'cancel' }));
    let outcome;
    try {
        await client.connect(new StreamableHTTPClientTransport(new URL(serverUrl)));
        const result = await client.callTool({ name: 'read_report', arguments: {} });
        outcome = result.isError ? { kind: 'error', code: 'mcp_tool_failed' } : { kind: 'result', text: result.content[0].text };
    } catch (error) {
        // Never return raw MCP/URL errors into durable activity history.
        outcome = userActionOrError(error);
    }
    try { await client.close(); }
    catch {
        // Cleanup cannot replace the original bounded failure with a raw exception.
        if (outcome.kind !== 'error') outcome = { kind: 'error', code: 'mcp_cleanup_failed' };
    }
    return outcome;
}

const provider = await SqliteProvider.open(process.argv[2]);
const runtime = new Runtime(provider, {
    workerConcurrency: 1, orchestrationConcurrency: 1, orchestratorLockTimeoutMs: 1000,
});
runtime.registerOrchestrationVersioned(NAME, VERSION, userControlledElicitation_1_0_0);
for (const name of ['spike-request-tool', 'spike-resume-tool']) {
    runtime.registerActivity(name, async (_ctx, input) => {
        process.send?.({ pid: process.pid, activity: name, answer: input.answer ?? null });
        return callTool(input);
    });
}

// A second session proves that a waiting session does not occupy the worker.
runtime.registerActivity('spike-ping', async () => 'worker available');
runtime.registerOrchestration('spike::availability', function* (ctx) {
    return yield ctx.scheduleActivityTyped('spike-ping', {});
});
await runtime.start();
process.send?.({ ready: true });
process.on('SIGTERM', async () => { await runtime.shutdown(2000); process.exit(0); });
