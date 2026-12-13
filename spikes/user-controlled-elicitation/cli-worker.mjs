// Real Copilot CLI owns MCP. No SDK external tool or direct MCP client is registered here.
import { createRequire } from 'node:module';
import { CopilotClient, approveAll } from '@github/copilot-sdk';
import { NAME, VERSION, cliOwnedElicitation_1_0_0 } from './cli-orchestration.mjs';
const { Runtime, SqliteProvider } = createRequire(import.meta.url)('duroxide');

async function runTurn(input, resume) {
    const client = new CopilotClient({ baseDirectory: input.cliDirectory, logLevel: 'error' });
    let interaction;
    try {
        const config = {
            model: 'fixture-model',
            provider: { type: 'openai', baseUrl: input.modelUrl, apiKey: 'synthetic', wireApi: 'completions' },
            onPermissionRequest: approveAll,
            mcpServers: { 'url-spike': { type: 'http', url: input.serverUrl, tools: ['read_report'] } },
            onElicitationRequest: context => {
                // Mock user consent to Open is supplied by the test. It is not authorization completion.
                const url = new URL(context.url);
                if (url.protocol !== 'https:' || url.hostname !== 'auth.example.test') return { action: 'cancel' };
                interaction = { hostname: url.hostname };
                process.send?.({ elicitation: true, pid: process.pid });
                return { action: 'accept' };
            },
        };
        const session = resume
            ? await client.resumeSession(input.sessionId, { ...config, continuePendingWork: false })
            : await client.createSession(config);
        process.send?.({ sessionId: session.sessionId, resumed: resume, pid: process.pid });
        const result = await session.sendAndWait({ prompt: resume ? 'USER_RETRY: I finished the external step. Retry read_report.' : 'INITIAL_REQUEST: Call read_report once.' }, 30_000);
        // Save the ended turn before the Duroxide activity can commit the wait.
        await client.rpc.sessions.save({ sessionId: session.sessionId });
        return interaction
            ? { kind: resume ? 'still-needs-user' : 'waiting', sessionId: session.sessionId, ...interaction }
            : { kind: 'answered', sessionId: session.sessionId, text: result?.data?.content ?? '' };
    } catch {
        return { kind: 'error', code: 'cli_turn_failed' };
    } finally {
        // No CLI runtime is kept alive solely for the human wait.
        await client.forceStop();
        process.send?.({ cliStopped: true, pid: process.pid });
    }
}

const runtime = new Runtime(await SqliteProvider.open(process.argv[2]), {
    workerConcurrency: 1, orchestrationConcurrency: 1, orchestratorLockTimeoutMs: 1000,
});
runtime.registerOrchestrationVersioned(NAME, VERSION, cliOwnedElicitation_1_0_0);
for (const [name, resume] of [['spike-cli-request', false], ['spike-cli-resume', true]]) {
    runtime.registerActivity(name, async (_ctx, input) => {
        process.send?.({ activity: name, pid: process.pid });
        return runTurn(input, resume);
    });
}
runtime.registerActivity('spike-ping', async () => 'worker available');
runtime.registerOrchestration('spike::availability', function* (ctx) {
    return yield ctx.scheduleActivityTyped('spike-ping', {});
});
await runtime.start();
process.send?.({ ready: true });
process.on('SIGTERM', async () => { await runtime.shutdown(2000); process.exit(0); });
