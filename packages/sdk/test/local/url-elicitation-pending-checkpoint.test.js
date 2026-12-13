import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { BlobServiceClient } from '@azure/storage-blob';
import { CopilotClient } from '@github/copilot-sdk';
import { ControlledToolDeclarations } from '../../src/url-elicitation/declarations.ts';
import { PendingCallCheckpoint } from '../../src/url-elicitation/pending-checkpoint.ts';
import { operationIdForInvocation } from '../../src/url-elicitation/operation-contract.ts';
import { startControlledFixture } from '../helpers/controlled-mcp-fixture.mjs';
import { startScriptedModel } from '../helpers/scripted-model.mjs';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(read) {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) { const value = await read(); if (value) return value; await sleep(40); }
    throw new Error('pending_checkpoint_observation_timeout');
}
async function harness({ parallel = false, epoch = 0 } = {}) {
    const root = await mkdtemp(join(tmpdir(), 'url-blob-pending-'));
    // Public emulator account only. Never read cloud storage credentials or .env.remote.
    const container = BlobServiceClient.fromConnectionString('UseDevelopmentStorage=true').getContainerClient(`url-pending-${randomUUID()}`);
    await container.create();
    const fixture = await startControlledFixture(join(root, 'server.sqlite'));
    const snapshot = await fixture.client.discover(); await fixture.client.close();
    const declarations = ControlledToolDeclarations.create([{ serverName: 'fixture', source: { id: 'fixture', revision: 'r1' }, snapshot }]);
    const sdkName = declarations.tools()[0].name;
    const model = await startScriptedModel({ respond: (body, position) => position.step === 0 ? {
        tools: Array.from({ length: parallel ? 2 : 1 }, () => ({ name: body.tools.find(tool => tool.function?.name?.endsWith(sdkName)).function.name, args: { value: 'fixture' } })),
    } : { content: 'BLOB_RESULT_RECEIVED' } });
    const config = { model: 'fixture-model', provider: { type: 'openai', baseUrl: model.baseUrl, apiKey: 'synthetic', wireApi: 'completions' },
        availableTools: [sdkName], tools: declarations.tools(), onPermissionRequest: declarations.permissionHandler(() => ({ kind: 'approve-once' }), () => true) };
    const h = { root, container, fixture, declarations, sdkName, model, config, clients: [], session: null, home: join(root, 'first') };
    h.client = (home = h.home) => { const client = new CopilotClient({ baseDirectory: home, workingDirectory: root, logLevel: 'error' }); h.clients.push(client); return client; };
    h.close = async () => { await Promise.allSettled(h.clients.map(client => client.stop())); await fixture.close(); await model.close(); await container.deleteIfExists(); await rm(root, { recursive: true, force: true }); };
    const client = h.client(); h.session = await client.createSession(config);
    await h.session.send({ prompt: 'BLOB_CHECKPOINT Call the protected tool.' });
    h.pending = await until(async () => { const items = (await h.session.rpc.tools.listPendingRequests()).items; return items.length === (parallel ? 2 : 1) && items[0]; });
    const now = Date.now();
    h.binding = { sessionId: h.session.sessionId, turnKey: `committed-${randomUUID()}`, requestId: h.pending.requestId, toolCallId: h.pending.toolCallId, sdkName,
        argumentsDigest: 'a'.repeat(64), configurationDigest: 'b'.repeat(64), serverIdentityDigest: 'c'.repeat(64), startedAt: now, deadline: now + 60_000, epoch };
    h.binding.operationId = operationIdForInvocation(h.binding.sessionId, h.binding.turnKey, h.binding.toolCallId);
    h.context = { inFlightToolCallIds: [h.pending.toolCallId], pendingActions: 0, queuedActions: 0 };
    h.checkpoint = new PendingCallCheckpoint(container, join(h.home, 'session-state'), h.session, client, h.binding.operationId);
    return h;
}
describe('pending controlled calls through real SessionBlobStore and the pinned SDK/CLI', () => {
    it('publishes before downstream admission and restores the same request into a completely fresh CLI home', async () => {
        const h = await harness();
        try {
            const saved = await h.checkpoint.publish(h.binding, h.declarations, 0, () => h.context);
            expect(saved.version).toBe(1); expect(saved.contentHash).toMatch(/^[a-f0-9]{64}$/);
            expect((await h.fixture.command('inspect')).effects).toBe(0);
            const hotArchive = await readFile(join(h.home, 'session-state', h.binding.sessionId, `.ps-url-pending-${h.binding.operationId}.json`), 'utf8');
            expect(hotArchive).not.toContain('endpoint'); expect(hotArchive).not.toContain('fixture-model');
            await h.clients[0].stop(); await rm(h.home, { recursive: true, force: true });
            const coldHome = join(h.root, 'cold');
            const restored = await PendingCallCheckpoint.restore(h.container, join(coldHome, 'session-state'), h.binding.sessionId, h.binding.operationId, 0, false);
            expect(restored.checkpoint.phase).toBe('pending'); expect(restored.checkpoint.binding).toEqual(h.binding); expect(restored.contentHash).toBe(saved.contentHash);
            const declarations = ControlledToolDeclarations.restore(restored.checkpoint.declarations);
            const session = await h.client(coldHome).resumeSession(h.binding.sessionId, { ...h.config, tools: declarations.tools(), continuePendingWork: true });
            const pending = await until(async () => (await session.rpc.tools.listPendingRequests()).items[0]);
            expect(pending.requestId).toBe(h.binding.requestId); expect(pending.toolCallId).toBe(h.binding.toolCallId);
            expect(h.model.sessionRequests()).toHaveLength(1);
            expect((await session.rpc.tools.handlePendingToolCall({ requestId: pending.requestId, result: 'BLOB_DURABLE_RECEIPT' })).success).toBe(true);
            await until(() => h.model.sessionRequests().length === 2);
            expect(h.model.sessionRequests()[1].position.toolResults.some(text => text.includes('BLOB_DURABLE_RECEIPT'))).toBe(true);
            expect((await h.fixture.command('inspect')).effects).toBe(0);
        } finally { await h.close(); }
    }, 45_000);
    it('does not admit parallel calls, queued actions or expired authorizations', async () => {
        const h = await harness({ parallel: true });
        try {
            await expect(h.checkpoint.publish(h.binding, h.declarations, 0, () => h.context)).rejects.toMatchObject({ code: 'unsafe_context' });
            expect((await h.checkpoint.store.probeSnapshot(h.binding.sessionId)).exists).toBe(false);
            await expect(h.checkpoint.publish(h.binding, h.declarations, 0, () => ({ ...h.context, queuedActions: 1 }))).rejects.toMatchObject({ code: 'unsafe_context' });
            await expect(h.checkpoint.publish(h.binding, h.declarations, 0, () => h.context, () => h.binding.deadline)).rejects.toMatchObject({ code: 'invalid_checkpoint' });
            expect((await h.fixture.command('inspect')).effects).toBe(0);
        } finally { await h.close(); }
    }, 45_000);
    it('withholds publication on either side of acknowledgement and retries the exact committed key', async () => {
        const h = await harness();
        try {
            const commit = h.checkpoint.store.commitSnapshot.bind(h.checkpoint.store);
            h.checkpoint.store.commitSnapshot = async () => { throw new Error('before_ack'); };
            await expect(h.checkpoint.publish(h.binding, h.declarations, 0, () => h.context)).rejects.toThrow('before_ack');
            expect((await h.checkpoint.store.probeSnapshot(h.binding.sessionId)).exists).toBe(false);
            h.checkpoint.store.commitSnapshot = async (...args) => { await commit(...args); throw new Error('lost_ack'); };
            await expect(h.checkpoint.publish(h.binding, h.declarations, 0, () => h.context)).rejects.toThrow('lost_ack');
            expect((await h.checkpoint.store.probeSnapshot(h.binding.sessionId)).version).toBe(1);
            h.checkpoint.store.commitSnapshot = commit;
            const saved = await h.checkpoint.publish(h.binding, h.declarations, 0, () => h.context);
            expect(saved.version).toBe(1);
            await expect(h.checkpoint.publish({ ...h.binding, configurationDigest: 'd'.repeat(64) }, h.declarations, 0, () => h.context)).rejects.toMatchObject({ code: 'invalid_checkpoint' });
            expect(h.model.sessionRequests()).toHaveLength(1); expect((await h.fixture.command('inspect')).effects).toBe(0);
        } finally { await h.close(); }
    }, 45_000);
    it('commits owner closure before abort and restores only the post-Stop epoch-1 blob without resurrecting a request', async () => {
        const h = await harness({ epoch: 1 });
        try {
            const pending = await h.checkpoint.publish(h.binding, h.declarations, 0, () => h.context);
            let closed = false;
            const abort = h.session.abort.bind(h.session);
            h.session.abort = async () => { expect(closed).toBe(true); return abort(); };
            const stopped = await h.checkpoint.close(pending.version, async () => { closed = true; });
            expect(stopped.version).toBe(2); expect(stopped.turnKey).not.toBe(pending.turnKey);
            await h.clients[0].stop(); await rm(h.home, { recursive: true, force: true });
            const coldHome = join(h.root, 'stopped-cold');
            const restored = await PendingCallCheckpoint.restore(h.container, join(coldHome, 'session-state'), h.binding.sessionId, h.binding.operationId, 1, true);
            expect(restored.version).toBe(2); expect(restored.checkpoint.phase).toBe('closed');
            const session = await h.client(coldHome).resumeSession(h.binding.sessionId, { ...h.config, continuePendingWork: true });
            await sleep(300);
            expect((await session.rpc.tools.listPendingRequests()).items).toEqual([]); expect(h.model.sessionRequests()).toHaveLength(1);
            const checkpoint = new PendingCallCheckpoint(h.container, join(coldHome, 'session-state'), session, h.clients.at(-1), h.binding.operationId);
            await expect(checkpoint.publish(h.binding, h.declarations, 2, () => h.context)).rejects.toMatchObject({ code: 'checkpoint_closed' });
        } finally { await h.close(); }
    }, 45_000);
    it('rejects fresh owner actions, live native tasks and post-commit expiry with one root call', async () => {
        const h = await harness();
        try {
            await expect(h.checkpoint.publish(h.binding, h.declarations, 0, () => ({ ...h.context, pendingActions: 1 }))).rejects.toMatchObject({ code: 'unsafe_context' });
            await expect(h.checkpoint.publish(h.binding, h.declarations, 0, () => ({ ...h.context, queuedActions: 1 }))).rejects.toMatchObject({ code: 'unsafe_context' });
            expect((await h.checkpoint.store.probeSnapshot(h.binding.sessionId)).exists).toBe(false);
            const task = await h.session.rpc.tasks.register({ type: 'client', clientTaskId: 'live-fixture', description: 'Live client task', cancellable: true });
            await expect(h.checkpoint.publish(h.binding, h.declarations, 0, () => h.context)).rejects.toMatchObject({ code: 'unsafe_context' });
            await h.session.rpc.tasks.update({ id: task.task.id, sequence: 1, update: { kind: 'completed' } });
            expect((await h.session.rpc.tasks.remove({ id: task.task.id })).removed).toBe(true);
            let reads = 0;
            await expect(h.checkpoint.publish(h.binding, h.declarations, 0, () => h.context, () => ++reads === 1 ? h.binding.startedAt : h.binding.deadline)).rejects.toMatchObject({ code: 'invalid_checkpoint' });
            expect((await h.checkpoint.store.probeSnapshot(h.binding.sessionId)).version).toBe(1);
            const stopped = await h.checkpoint.close(0, async () => {});
            expect(stopped.version).toBe(2); expect(h.model.sessionRequests()).toHaveLength(1);
        } finally { await h.close(); }
    }, 45_000);
    it('adopts only its exact lost pending acknowledgement, then retries a lost Stop acknowledgement and cold-restores closed', async () => {
        const h = await harness();
        try {
            const commit = h.checkpoint.store.commitSnapshot.bind(h.checkpoint.store);
            h.checkpoint.store.commitSnapshot = async (...args) => { await commit(...args); throw new Error('lost_ack'); };
            await expect(h.checkpoint.publish(h.binding, h.declarations, 0, () => h.context)).rejects.toThrow('lost_ack');
            await expect(h.checkpoint.close(0, async () => {})).rejects.toThrow('lost_ack');
            h.checkpoint.store.commitSnapshot = commit;
            expect((await h.checkpoint.close(0, async () => {})).version).toBe(2);
            await h.clients[0].stop();
            const cold = join(h.root, 'lost-ack-cold');
            const restored = await PendingCallCheckpoint.restore(h.container, join(cold, 'session-state'), h.binding.sessionId, h.binding.operationId, 0, false);
            expect(restored.version).toBe(2); expect(restored.checkpoint.phase).toBe('closed');
            const session = await h.client(cold).resumeSession(h.binding.sessionId, { ...h.config, continuePendingWork: true });
            await sleep(300); expect((await session.rpc.tools.listPendingRequests()).items).toEqual([]); expect(h.model.sessionRequests()).toHaveLength(1);
        } finally { await h.close(); }
    }, 45_000);
    it('recovers owner closure interrupted before abort from the still-pending blob and publishes a non-resurrecting Stop', async () => {
        const h = await harness();
        try {
            await h.checkpoint.publish(h.binding, h.declarations, 0, () => h.context);
            let ownerClosed = false;
            h.session.abort = async () => { throw new Error('worker_lost_after_owner_close'); };
            await expect(h.checkpoint.close(1, async () => { ownerClosed = true; })).rejects.toThrow('worker_lost_after_owner_close');
            await h.clients[0].stop();
            const cold = join(h.root, 'closure-recovery');
            const restored = await PendingCallCheckpoint.restore(h.container, join(cold, 'session-state'), h.binding.sessionId, h.binding.operationId, 0, ownerClosed);
            expect(restored.checkpoint.phase).toBe('pending'); expect(restored.resume.continuePendingWork).toBe(false); expect(ownerClosed).toBe(true);
            // The durable owner is checked first. Resume only to finish Stop, never dispatch/submit a result.
            const session = await h.client(cold).resumeSession(h.binding.sessionId, { ...h.config, ...restored.resume });
            const checkpoint = new PendingCallCheckpoint(h.container, join(cold, 'session-state'), session, h.clients.at(-1), h.binding.operationId);
            const log = session.log.bind(session);
            session.log = async () => { throw new Error('durable_log_unavailable'); };
            await expect(checkpoint.close(restored.version, async () => { expect(ownerClosed).toBe(true); })).rejects.toThrow('durable_log_unavailable');
            expect((await checkpoint.store.probeSnapshot(h.binding.sessionId)).version).toBe(1);
            session.log = log;
            await checkpoint.close(restored.version, async () => { expect(ownerClosed).toBe(true); });
            await h.clients.at(-1).stop();
            const finalCold = join(h.root, 'closure-verified');
            const final = await PendingCallCheckpoint.restore(h.container, join(finalCold, 'session-state'), h.binding.sessionId, h.binding.operationId, 0, false);
            expect(final.checkpoint.phase).toBe('closed');
            const verified = await h.client(finalCold).resumeSession(h.binding.sessionId, { ...h.config, continuePendingWork: true });
            await sleep(300); expect((await verified.rpc.tools.listPendingRequests()).items).toEqual([]); expect(h.model.sessionRequests()).toHaveLength(1);
            // This is an actual subsequent user turn after Stop, not a nudge/retry of the original operation.
            await verified.send({ prompt: 'REAL_NEXT_USER_TURN Call the protected tool for the new request.' });
            const second = await until(async () => (await verified.rpc.tools.listPendingRequests()).items[0]);
            expect(second.requestId).not.toBe(h.binding.requestId); expect(second.toolCallId).not.toBe(h.binding.toolCallId);
            const now = Date.now(), next = { ...h.binding, turnKey: `next-user-turn-${randomUUID()}`, requestId: second.requestId, toolCallId: second.toolCallId, startedAt: now, deadline: now + 60_000 };
            next.operationId = operationIdForInvocation(next.sessionId, next.turnKey, next.toolCallId);
            const nextCheckpoint = new PendingCallCheckpoint(h.container, join(finalCold, 'session-state'), verified, h.clients.at(-1), next.operationId);
            await nextCheckpoint.publish(next, h.declarations, final.version, () => ({ inFlightToolCallIds: [second.toolCallId], pendingActions: 0, queuedActions: 0 }));
            await h.clients.at(-1).stop();
            const nextCold = join(h.root, 'next-operation-cold');
            const nextSaved = await PendingCallCheckpoint.restore(h.container, join(nextCold, 'session-state'), next.sessionId, next.operationId, 0, false);
            const nextSession = await h.client(nextCold).resumeSession(next.sessionId, { ...h.config, ...nextSaved.resume });
            const requests = (await nextSession.rpc.tools.listPendingRequests()).items;
            expect(requests).toHaveLength(1); expect(requests[0].requestId).toBe(second.requestId);
            expect(requests.some(request => request.requestId === h.binding.requestId)).toBe(false); expect(h.model.sessionRequests()).toHaveLength(2);
            let nextIdle = false; nextSession.on(event => { if (event.type === 'session.idle') nextIdle = true; });
            expect((await nextSession.rpc.tools.handlePendingToolCall({ requestId: second.requestId, result: 'SECOND_DURABLE_RECEIPT' })).success).toBe(true);
            await until(() => nextIdle);
            expect(h.model.sessionRequests()).toHaveLength(3);
            for (const request of h.model.sessionRequests().slice(1)) {
                const calls = request.body.messages.flatMap(message => message.tool_calls ?? []).map(call => call.id);
                const results = request.body.messages.filter(message => message.role === 'tool').map(message => message.tool_call_id);
                expect(results).toEqual(expect.arrayContaining(calls));
                expect(calls).toEqual(expect.arrayContaining(results));
                expect(calls).toContain(h.binding.toolCallId);
            }
            expect(h.model.sessionRequests()[2].position.toolResults.some(text => text.includes('SECOND_DURABLE_RECEIPT'))).toBe(true);
            await h.clients.at(-1).rpc.sessions.save({ sessionId: next.sessionId });
            const deliveredStore = new PendingCallCheckpoint(h.container, join(nextCold, 'session-state'), nextSession, h.clients.at(-1), next.operationId).store;
            await deliveredStore.commitSnapshot(next.sessionId, { baseVersion: nextSaved.version, turnKey: `delivered-${randomUUID()}` }, 0);
            await h.clients.at(-1).stop();
            const deliveredCold = join(h.root, 'second-delivered-cold');
            await PendingCallCheckpoint.restore(h.container, join(deliveredCold, 'session-state'), next.sessionId, next.operationId, 0, false);
            const delivered = await h.client(deliveredCold).resumeSession(next.sessionId, { ...h.config, continuePendingWork: true });
            await sleep(300); expect((await delivered.rpc.tools.listPendingRequests()).items).toEqual([]); expect(h.model.sessionRequests()).toHaveLength(3);


        } finally { await h.close(); }
    }, 45_000);
    it('closes owner and aborts even with a corrupt sidecar, and prunes only known terminal sidecars', async () => {
        const h = await harness();
        try {
            await h.checkpoint.publish(h.binding, h.declarations, 0, () => h.context);
            await expect(h.checkpoint.retire(async () => ({ sessionId: h.binding.sessionId, operationId: h.binding.operationId, phase: 'closed', dispatchStartedAtMs: 1 }))).rejects.toMatchObject({ code: 'unsafe_context' });
            const file = join(h.home, 'session-state', h.binding.sessionId, `.ps-url-pending-${h.binding.operationId}.json`), original = await readFile(file);
            await writeFile(file, '{}');
            let closed = false;
            await expect(h.checkpoint.close(1, async () => { closed = true; })).rejects.toMatchObject({ code: 'invalid_checkpoint' });
            expect(closed).toBe(true); expect((await h.session.rpc.tools.listPendingRequests()).items).toEqual([]);
            const terminal = async () => ({ sessionId: h.binding.sessionId, operationId: h.binding.operationId, phase: 'closed' });
            await expect(h.checkpoint.retire(terminal)).rejects.toMatchObject({ code: 'invalid_checkpoint' });
            await writeFile(file, original);
            await h.checkpoint.close(1, async () => {});
            await h.checkpoint.retire(terminal);
            expect(await h.checkpoint.read()).toBe(null);
        } finally { await h.close(); }
    }, 45_000);

    it('closes the owner during an in-flight publication and returns no pending admission receipt', async () => {
        const h = await harness();
        try {
            const commit = h.checkpoint.store.commitSnapshot.bind(h.checkpoint.store);
            let reached; const entered = new Promise(resolve => { reached = resolve; });
            let release; const gate = new Promise(resolve => { release = resolve; });
            h.checkpoint.store.commitSnapshot = async (...args) => { reached(); await gate; return commit(...args); };
            const publication = h.checkpoint.publish(h.binding, h.declarations, 0, () => h.context);
            const rejected = expect(publication).rejects.toMatchObject({ code: 'checkpoint_closed' });
            await entered;
            let closed = false;
            const stop = h.checkpoint.close(0, async () => { closed = true; });
            expect(closed).toBe(true); release();
            await rejected; expect((await stop).version).toBe(2);
            expect((await h.session.rpc.tools.listPendingRequests()).items).toEqual([]); expect(h.model.sessionRequests()).toHaveLength(1);
        } finally { await h.close(); }
    }, 45_000);

    it.each(['log', 'save'])('keeps the owner closed through %s failure, then recovers Stop in a fresh home', async failure => {
        const h = await harness();
        try {
            const published = await h.checkpoint.publish(h.binding, h.declarations, 0, () => h.context);
            let ownerClosed = false;
            const target = failure === 'log' ? h.session : h.clients[0].rpc.sessions;
            const method = target[failure]; target[failure] = async () => { throw new Error(`failed_${failure}`); };
            await expect(h.checkpoint.close(1, async () => { ownerClosed = true; })).rejects.toThrow(`failed_${failure}`);
            const head = await h.checkpoint.store.probeSnapshot(h.binding.sessionId);
            expect(head.version).toBe(1); expect(head.turnKey).toBe(published.turnKey); expect(ownerClosed).toBe(true);
            target[failure] = method; await h.clients[0].stop();
            const cold = join(h.root, `failed-${failure}-cold`);
            const restored = await PendingCallCheckpoint.restore(h.container, join(cold, 'session-state'), h.binding.sessionId, h.binding.operationId, 0, ownerClosed);
            const session = await h.client(cold).resumeSession(h.binding.sessionId, { ...h.config, ...restored.resume });
            const checkpoint = new PendingCallCheckpoint(h.container, join(cold, 'session-state'), session, h.clients.at(-1), h.binding.operationId);
            expect((await checkpoint.close(restored.version, async () => { expect(ownerClosed).toBe(true); })).version).toBe(2);
            await h.clients.at(-1).stop();
            const verifiedHome = join(h.root, `verified-${failure}-cold`);
            await PendingCallCheckpoint.restore(h.container, join(verifiedHome, 'session-state'), h.binding.sessionId, h.binding.operationId, 0, true);
            const verified = await h.client(verifiedHome).resumeSession(h.binding.sessionId, { ...h.config, continuePendingWork: true });
            await sleep(300); expect((await verified.rpc.tools.listPendingRequests()).items).toEqual([]); expect(h.model.sessionRequests()).toHaveLength(1);
        } finally { await h.close(); }
    }, 45_000);

});
