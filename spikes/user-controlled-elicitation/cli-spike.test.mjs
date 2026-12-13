// Opt-in real-CLI test. The model is scripted locally: no provider credentials or model tokens.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { startScriptedModel } from '../../packages/sdk/test/helpers/scripted-model.mjs';
import { createHarness } from './harness.mjs';
import { NAME } from './cli-orchestration.mjs';

for (const scenario of ['retry', 'restart', 'still-needs-user', 'cancel', 'timeout']) {
    test(`CLI-owned MCP: ${scenario}`, { timeout: 90_000 }, async () => {
        const cliDirectory = await mkdtemp(join(tmpdir(), 'elicitation-cli-'));
        const receipt = `REPORT_${randomUUID()}`;
        const model = await startScriptedModel({ respond(body, position) {
            if (position.step === 0) {
                const tool = body.tools.find(tool => tool.function?.name?.endsWith('read_report'));
                assert.ok(tool, 'CLI offers the native MCP tool');
                return { tools: [{ name: tool.function.name, args: {} }] };
            }
            return { content: position.toolResults.some(text => text.includes(receipt)) ? receipt : 'Waiting for the user external step.' };
        } });
        const h = await createHarness({ reportText: receipt }, {
            script: './cli-worker.mjs', name: NAME, input: { modelUrl: model.baseUrl, cliDirectory },
        });
        try {
            const first = await h.startWorker();
            const id = `cli-${scenario}`;
            const waiting = await h.startSession(id, scenario === 'timeout' ? 1500 : 30_000);
            assert.ok(waiting.sessionId, 'Copilot session ID is durable');
            assert.equal(h.workerEvents.filter(event => event.cliStopped).length, 1, 'CLI runtime stopped before parking');
            assert.equal(h.mcp.calls(), 2, 'accept caused one immediate CLI retry, not authorization completion');
            await h.client.startOrchestration('availability', 'spike::availability', {});
            assert.equal((await h.client.waitForOrchestration('availability', 5000)).output, 'worker available');
            if (scenario === 'restart' || scenario === 'timeout') await h.killWorker(first);
            if (['retry', 'restart', 'still-needs-user'].includes(scenario)) {
                if (scenario !== 'still-needs-user') h.mcp.completeExternalStep();
                await h.answer(id, 'retry');
                if (scenario === 'restart') {
                    assert.equal(h.mcp.calls(), 2, 'no dispatch while worker is absent');
                    await h.answer(id, 'retry');
                    await h.startWorker();
                }
            } else if (scenario === 'cancel') await h.answer(id, 'cancel');
            else {
                await new Promise(resolve => setTimeout(resolve, 1800));
                await h.startWorker();
            }
            const result = await h.result(id);
            assert.equal(result.deadline, waiting.deadline);
            assert.equal(result.sessionId, waiting.sessionId);
            const retry = ['retry', 'restart', 'still-needs-user'].includes(scenario);
            const answered = scenario === 'retry' || scenario === 'restart';
            const expectedStatus = { retry: 'answered', restart: 'answered', 'still-needs-user': 'still-needs-user', cancel: 'cancelled', timeout: 'timed-out' };
            const expectedCalls = { retry: 3, restart: 3, 'still-needs-user': 4, cancel: 2, timeout: 2 };
            assert.equal(result.status, expectedStatus[scenario]);
            assert.equal(h.mcp.calls(), expectedCalls[scenario]);
            if (retry) {
                if (answered) assert.equal(result.result, receipt, 'resumed CLI returned the actual MCP receipt');
                const resumed = h.workerEvents.find(event => event.resumed);
                assert.equal(resumed?.sessionId, waiting.sessionId, 'same CLI session resumed');
                if (scenario === 'restart') {
                    assert.notEqual(resumed.pid, first.pid, 'different worker resumed the session');
                    assert.deepEqual(h.activities.map(event => event.activity), ['spike-cli-request', 'spike-cli-resume']);
                }
            }
            assert.equal(JSON.stringify(model.requests).includes('MOCK_URL_ONLY'), false, 'model requests exclude the private URL marker');
            for (const entry of await readdir(cliDirectory, { recursive: true, withFileTypes: true })) {
                if (!entry.isFile()) continue;
                const contents = await readFile(join(entry.parentPath, entry.name));
                assert.equal(contents.includes('MOCK_URL_ONLY'), false, 'CLI files exclude the private URL marker');
            }
            const prompts = model.sessionRequests().filter(request => request.position.step === 0).map(request => request.position.lastUserText);
            assert.equal(prompts.length, retry ? 2 : 1, 'only the explicit Retry adds a user turn');
            if (retry) assert.match(prompts[1], /^USER_RETRY:/);
        } finally {
            try { await h.close(); }
            finally {
                try { await model.close(); }
                finally { await rm(cliDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
            }
        }
    });
}
