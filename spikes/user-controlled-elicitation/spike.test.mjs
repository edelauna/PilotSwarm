import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createHarness } from './harness.mjs';

const options = { timeout: 30_000 };

test('the session parks, frees the worker for another session, and resumes with the user answer', options, async () => {
    const h = await createHarness();
    try {
        await h.startWorker();
        const waiting = await h.startSession('first-session');
        assert.equal(waiting.hostname, 'auth.example.test');
        assert.equal(h.mcp.calls(), 1);

        await h.client.startOrchestration('other-session', 'spike::availability', {});
        assert.equal((await h.client.waitForOrchestration('other-session', 5000)).output, 'worker available');
        assert.equal((await h.waiting('first-session')).deadline, waiting.deadline);

        // Simulate the external site separately. Retry itself does not set authorization.
        h.mcp.completeExternalStep();
        await h.answer('first-session', 'retry');
        assert.deepEqual(await h.result('first-session'), {
            status: 'answered', answer: 'retry', deadline: waiting.deadline, result: 'Report ready.',
        });
        assert.equal(h.mcp.calls(), 2);
    } finally { await h.close(); }
});

test('a queued answer survives SIGKILL with no worker running and resumes on a replacement worker', options, async () => {
    const h = await createHarness();
    try {
        const first = await h.startWorker();
        const waiting = await h.startSession('restart-session');
        await h.killWorker(first);
        assert.equal(first.signalCode, 'SIGKILL');

        h.mcp.completeExternalStep();
        await h.answer('restart-session', 'retry');
        await h.answer('restart-session', 'retry'); // A duplicate cannot cause a second continuation.
        assert.equal(h.mcp.calls(), 1);
        assert.equal((await h.waiting('restart-session')).deadline, waiting.deadline);

        const replacement = await h.startWorker();
        assert.notEqual(replacement.pid, first.pid);
        assert.deepEqual(await h.result('restart-session'), {
            status: 'answered', answer: 'retry', deadline: waiting.deadline, result: 'Report ready.',
        });
        assert.deepEqual(h.activities.filter(item => item.pid === replacement.pid).map(item => [item.activity, item.answer]), [
            ['spike-resume-tool', 'retry'],
        ]);
        assert.equal(h.mcp.calls(), 2); // The original completed activity was replayed, not called again.
    } finally { await h.close(); }
});

test('the durable deadline produces a timeout without an answer', options, async () => {
    const h = await createHarness();
    try {
        await h.startWorker();
        const waiting = await h.startSession('timeout-session', 500);
        assert.deepEqual(await h.result('timeout-session'), { status: 'timed-out', deadline: waiting.deadline });
        assert.equal(h.mcp.calls(), 1);
    } finally { await h.close(); }
});

test('the deadline does not restart when a worker returns after expiry, even with a late answer', options, async () => {
    const h = await createHarness();
    try {
        const first = await h.startWorker();
        const waiting = await h.startSession('expired-offline', 700);
        await h.killWorker(first);
        await delay(Math.max(0, waiting.deadline - Date.now()) + 100);
        h.mcp.completeExternalStep();
        await h.answer('expired-offline', 'retry');
        await h.startWorker();
        assert.deepEqual(await h.result('expired-offline'), { status: 'timed-out', deadline: waiting.deadline });
        assert.equal(h.mcp.calls(), 1);
    } finally { await h.close(); }
});

test('Cancel closes the local wait without calling the tool again', options, async () => {
    const h = await createHarness();
    try {
        await h.startWorker();
        const waiting = await h.startSession('cancel-session');
        await h.answer('cancel-session', 'cancel');
        assert.deepEqual(await h.result('cancel-session'), { status: 'cancelled', deadline: waiting.deadline });
        assert.equal(h.mcp.calls(), 1);
    } finally { await h.close(); }
});

test('Retry is a user instruction, not proof that the external step succeeded', options, async () => {
    const h = await createHarness();
    try {
        await h.startWorker();
        const waiting = await h.startSession('not-ready-session');
        await h.answer('not-ready-session', 'retry');
        assert.deepEqual(await h.result('not-ready-session'), {
            status: 'still-needs-user', answer: 'retry', deadline: waiting.deadline, result: null,
        });
        assert.equal(h.mcp.calls(), 2);
    } finally { await h.close(); }
});

for (const [label, payload] of [
    ['wrong interaction ID', JSON.stringify({ interactionId: 'other-session', action: 'retry' })],
    ['unknown action', JSON.stringify({ interactionId: 'invalid-answer', action: 'complete' })],
    ['malformed JSON', '{not-json'],
    ['null payload', 'null'],
]) test(`ignores ${label} without resuming or changing the deadline`, options, async () => {
    const h = await createHarness();
    try {
        await h.startWorker();
        const waiting = await h.startSession('invalid-answer');
        await h.client.enqueueEvent('invalid-answer', 'user-answers', payload);
        await h.answer('invalid-answer', 'cancel');
        assert.deepEqual(await h.result('invalid-answer'), { status: 'cancelled', deadline: waiting.deadline });
        assert.equal(h.mcp.calls(), 1);
    } finally { await h.close(); }
});

for (const stage of ['initial', 'resume']) test(`${stage} MCP failure produces a bounded terminal error`, options, async () => {
    const h = await createHarness({ failureAtCall: stage === 'initial' ? 1 : 2 });
    try {
        await h.startWorker();
        let deadline;
        if (stage === 'initial') await h.beginSession('error-session');
        else {
            deadline = (await h.startSession('error-session')).deadline;
            await h.answer('error-session', 'retry');
        }
        const expected = { status: 'error', code: 'mcp_request_failed' };
        if (stage === 'resume') Object.assign(expected, { answer: 'retry', deadline });
        assert.deepEqual(await h.result('error-session'), expected);
        const projection = JSON.parse((await h.client.getStatus('error-session')).customStatus);
        assert.equal(projection.phase, 'error');
        assert.equal(projection.code, 'mcp_request_failed');
    } finally { await h.close(); }
});

for (const [url, code] of [
    ['not a URL MOCK_URL_ONLY', 'invalid_url'],
    ['https://other.example.test/start?marker=MOCK_URL_ONLY', 'url_rejected'],
]) test(`rejects ${code} without persisting the URL`, options, async () => {
    const h = await createHarness({ elicitationUrl: url });
    try {
        await h.startWorker();
        await h.beginSession('invalid-url');
        assert.deepEqual(await h.result('invalid-url'), { status: 'error', code });
        assert.equal(JSON.parse((await h.client.getStatus('invalid-url')).customStatus).phase, 'error');
        assert.equal(h.mcp.calls(), 1);
    } finally { await h.close(); }
});
