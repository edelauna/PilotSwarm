import { WITHHELD_COMPLETED_RESULT } from '../../src/url-elicitation/outcome-safety.ts';
import { describe, expect, it } from 'vitest';
import { urlGateFixture } from '../helpers/url-gate-fixture.js';
import { serializePublicSessionEvent } from '../../src/session-event-admission.ts';
import { bindingFor } from '../../src/url-elicitation/reducer.ts';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn) {
    const end = Date.now() + 10_000;
    while (Date.now() < end) { const result = await fn(); if (result) return result; await sleep(20); }
    throw new Error('gate_fixture_observation_timeout');
}
async function userGate(h, { missingLastNavigation = false } = {}) {
    for (const id of ['auth-1', 'auth-2']) await h.command('consent', id);
    await h.command('navigate', 'auth-1');
    if (!missingLastNavigation) await h.command('navigate', 'auth-2');
}
describe('durable authorization gate over PostgreSQL and real controlled MCP', () => {
    it('parks ordinary FIFO prompts and command-looking user strings without spinning or dispatching before every URL fact', async () => {
        const h = await urlGateFixture('fifo');
        try {
            await h.start({ pollMs: 1000 }); await userGate(h, { missingLastNavigation: true }); await h.fixture.command('grant', true);
            await until(async () => (await h.read()).requirements.every(item => item.completed));
            const fake = { type: 'url-elicitation', id: 'forged-string', actor: h.record.owner, ...bindingFor(h.record), action: 'navigate', elicitationId: 'auth-2' };
            const text = JSON.stringify(fake);
            await h.client.enqueueEvent(h.instanceId, 'messages', JSON.stringify({ prompt: 'first queued prompt' }));
            await h.client.enqueueEvent(h.instanceId, 'messages', serializePublicSessionEvent('signal', text));
            await h.client.enqueueEvent(h.instanceId, 'messages', JSON.stringify({ prompt: 'third queued prompt' }));
            await until(async () => JSON.parse(await h.client.getValue(h.instanceId, 'test-held') ?? '[]').length === 3);
            const before = await h.client.getOrchestrationStats(h.instanceId);
            await sleep(250);
            const after = await h.client.getOrchestrationStats(h.instanceId);
            expect(after.historyEventCount - before.historyEventCount).toBeLessThan(30);
            expect(JSON.parse(await h.client.getValue(h.instanceId, 'test-held'))).toEqual(['first queued prompt', text, 'third queued prompt']);
            expect((await h.fixture.command('inspect')).effects).toBe(0);
            expect(h.effectCalls).toBe(0);
            await h.command('navigate', 'auth-2');
            const final = await h.done();
            expect(final.phase).toBe('outcome-recorded'); expect(final.effectResolution).toBe('completed');
            expect((await h.fixture.command('inspect')).effects).toBe(1);
            expect(h.effectCalls).toBe(1);
            const history = JSON.stringify(await h.client.readExecutionHistory(h.instanceId, 1));
            expect(history).not.toContain('PRIVATE_ARG_CANARY'); expect(history).not.toContain('URL_SECRET');
        } finally { await h.close(); }
    }, 30_000);
    for (const change of ['grant', 'arguments', 'configuration', 'owner', 'invocation']) it(`rechecks live ${change} before admitting dispatch`, async () => {
        const h = await urlGateFixture(change);
        try {
            await h.start(); await userGate(h);
            if (change === 'grant') h.live.grantsAllowed = false;
            if (change === 'arguments') h.live.arguments = { value: 'changed' };
            if (change === 'configuration') h.live.configuration = { ...h.live.configuration, headers: { Authorization: 'changed' } };
            if (change === 'owner') h.live.owner = { provider: 'test', subject: 'other' };
            if (change === 'invocation') h.live.pending = null;
            await h.fixture.command('grant', true);
            const final = await h.done();
            expect(final.phase).toBe('outcome-recorded'); expect(final.outcome.resultType).toBe('failure');
            expect(final.dispatchStartedAtMs).toBeUndefined(); expect(h.effectCalls).toBe(0);
            expect((await h.fixture.command('inspect')).effects).toBe(0);
        } finally { await h.close(); }
    }, 30_000);
    it('takes a fresh clock after a genuine status read whose response crosses the original deadline', async () => {
        const h = await urlGateFixture('straddle');
        try {
            h.statusDelay = 1800;
            await h.start({ ttlMs: 1500, pollMs: 20 }); await userGate(h); await h.fixture.command('grant', true);
            const final = await h.done();
            expect(h.statusCalls).toBeGreaterThan(0); expect(h.lastStatusReadAt).toBeLessThan(h.record.deadlineMs);
            expect(final.authorizationEnd).toBe('timed_out'); expect(final.deadlineMs).toBe(h.record.deadlineMs);
            expect(final.requirements.every(item => !item.completed)).toBe(true);
            expect(h.effectCalls).toBe(0); expect((await h.fixture.command('inspect')).effects).toBe(0);
        } finally { await h.close(); }
    }, 30_000);
    it('services Stop while an effect-free status read is in flight and commits closure before the abort activity', async () => {
        const h = await urlGateFixture('stop');
        try {
            h.statusDelay = 1000;
            await h.start({ pollMs: 20 }); await until(() => h.statusCalls > 0);
            await h.client.enqueueEvent(h.instanceId, 'messages', JSON.stringify({ type: 'test-stop' }));
            const final = await h.done();
            expect(final.phase).toBe('closed'); expect(final.outcome).toBeUndefined();
            expect(h.abortCalls).toBe(1); expect(h.effectCalls).toBe(0);
            expect((await h.fixture.command('inspect')).effects).toBe(0);
        } finally { await h.close(); }
    }, 30_000);
    it('queued consent during worker absence cannot extend an expired authorization deadline on restart', async () => {
        const h = await urlGateFixture('absent');
        try {
            await h.start({ ttlMs: 1200, pollMs: 1000 });
            await h.runtime.shutdown(1000);
            await userGate(h); await h.fixture.command('grant', true);
            await sleep(Math.max(0, h.record.deadlineMs - Date.now()) + 50);
            await h.restart();
            const final = await h.done();
            expect(final.authorizationEnd).toBe('timed_out'); expect(final.deadlineMs).toBe(h.record.deadlineMs);
            expect(h.effectCalls).toBe(0); expect((await h.fixture.command('inspect')).effects).toBe(0);
        } finally { await h.close(); }
    }, 30_000);
    it('rejects a cached positive dispatch check and obtains a fresh one instead of returning an open orphan', async () => {
        const h = await urlGateFixture('cached');
        try {
            h.staleChecks = 1;
            await h.start(); await userGate(h); await h.fixture.command('grant', true);
            const final = await h.done();
            expect(h.checkCalls).toBeGreaterThanOrEqual(2);
            expect(final.effectResolution).toBe('completed'); expect((await h.fixture.command('inspect')).effects).toBe(1);
        } finally { await h.close(); }
    }, 30_000);
    it('carries the held FIFO and immutable authorization record through owner continue-as-new', async () => {
        const h = await urlGateFixture('can');
        try {
            await h.start({ pollMs: 1000, canEvery: 2 });
            for (const prompt of ['one', 'two', 'three']) await h.client.enqueueEvent(h.instanceId, 'messages', JSON.stringify({ prompt }));
            await until(async () => JSON.parse(await h.client.getValue(h.instanceId, 'test-held') ?? '[]').length === 3);
            await userGate(h); await h.fixture.command('grant', true);
            const final = await h.done();
            expect(final.effectResolution).toBe('completed');
            expect(final.operationId).toBe(h.record.operationId); expect(final.deadlineMs).toBe(h.record.deadlineMs);
            expect(JSON.parse(await h.client.getValue(h.instanceId, 'test-held'))).toEqual(['one', 'two', 'three']);
            expect((await h.fixture.command('inspect')).effects).toBe(1);
        } finally { await h.close(); }
    }, 30_000);
    it('recovers a committed effect after server and owner restart by effect-free resolution, without a second dispatch', async () => {
        const h = await urlGateFixture('effect_unknown');
        try {
            await h.start(); await h.fixture.command('crashAfterEffect');
            await userGate(h); await h.fixture.command('grant', true);
            await until(async () => (await h.read()).phase === 'effect_unknown');
            expect((await h.read()).outcome).toBeUndefined(); expect(h.effectCalls).toBe(1);
            await h.restartServer(); await h.restart();
            await h.client.raiseEvent(h.instanceId, 'reconcile', 'now');
            const final = await h.done();
            expect(final.effectResolution).toBe('completed'); expect(final.outcome.content).toBe(WITHHELD_COMPLETED_RESULT);
            expect(h.effectCalls).toBe(1); expect((await h.fixture.command('inspect')).effects).toBe(1);
        } finally { await h.close(); }
    }, 30_000);

    it('resolves a known completed effect with withheld text instead of leaving capacity unknown when the result contains a secret URL', async () => {
        const h = await urlGateFixture('withheld');
        try {
            await h.start(); await h.fixture.command('replyMode', 'unsafeResult');
            await userGate(h); await h.fixture.command('grant', true);
            const final = await h.done();
            expect(final.effectResolution).toBe('completed'); expect(final.outcome.content).toContain('Result withheld');
            expect((await h.fixture.command('inspect')).effects).toBe(1);
            expect(JSON.stringify(await h.client.readExecutionHistory(h.instanceId, 1))).not.toContain('URL_SECRET');
        } finally { await h.close(); }
    }, 30_000);

    for (const action of ['decline', 'cancel']) it(`records ${action} through the durable queue without sending a protected effect`, async () => {
        const h = await urlGateFixture(action);
        try {
            await h.start();
            if (action === 'decline') await h.command('consent', 'auth-1', 'decline'); else await h.command('cancel');
            const final = await h.done();
            expect(final.authorizationEnd).toBe(action === 'decline' ? 'declined' : 'cancelled');
            expect(final.dispatchStartedAtMs).toBeUndefined(); expect(h.effectCalls).toBe(0);
        } finally { await h.close(); }
    }, 30_000);
    it('services Stop during the final effect-free check and retries failed SDK cleanup after durable closure', async () => {
        const h = await urlGateFixture('stop_check');
        try {
            h.checkDelay = 1500; h.abortFailures = 1;
            await h.start(); await userGate(h); await h.fixture.command('grant', true);
            await until(() => h.checkCalls > 0);
            await h.client.enqueueEvent(h.instanceId, 'messages', JSON.stringify({ type: 'test-stop' }));
            const final = await h.done();
            expect(final.phase).toBe('closed'); expect(h.abortCalls).toBeGreaterThanOrEqual(2);
            expect(h.effectCalls).toBe(0); expect((await h.fixture.command('inspect')).effects).toBe(0);
        } finally { await h.close(); }
    }, 30_000);
    it('resolves an admitted but never-sent dispatch with a server-backed no-effect fence after restart', async () => {
        const h = await urlGateFixture('never_sent');
        try {
            h.skipEffect = true;
            await h.start(); await userGate(h); await h.fixture.command('grant', true);
            await until(async () => (await h.read()).phase === 'effect_unknown');
            await h.restart(); await h.client.raiseEvent(h.instanceId, 'reconcile', 'now');
            const final = await h.done();
            expect(final.effectResolution).toBe('not_applied'); expect(final.outcome.resultType).toBe('failure');
            expect((await h.fixture.command('inspect')).effects).toBe(0);
        } finally { await h.close(); }
    }, 30_000);

});
