import { createRequire } from 'node:module';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createTestEnv } from './local-env.js';
import { PgSessionCatalogProvider } from '../../dist/index.js';
import { startControlledFixture } from './controlled-mcp-fixture.mjs';
import { operationRecord } from './url-operation-record.mjs';
import { UrlElicitationKeyring } from '../../dist/url-elicitation/secrets.js';
import { AuthorizationUrlPolicy } from '../../dist/url-elicitation/url-policy.js';
import { FilteredControlledOperation, controlledServerIdentityDigest } from '../../dist/url-elicitation/controlled-operation.js';
import { decodeOwnerRecord, encodeOwnerRecord, ownerRecordKey, persistOwnerRecord } from '../../dist/url-elicitation/owner-record.js';
import { bindingFor } from '../../dist/url-elicitation/reducer.js';
import { checkLiveDispatch, waitForAuthorizationGate } from '../../dist/url-elicitation/durable-gate.js';
import { recordDispatchOutcome } from '../../dist/url-elicitation/dispatch-outcome.js';
const { PostgresProvider, Runtime, Client } = createRequire(import.meta.url)('duroxide');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export async function urlGateFixture(label) {
    const env = createTestEnv(`url_gate_${label}`), catalog = await PgSessionCatalogProvider.create(env.store, env.cmsSchema);
    await catalog.initialize();
    const fixture = await startControlledFixture(join(env.baseDir, 'controlled.sqlite'));
    const provider = await PostgresProvider.connectWithSchema(env.store, env.duroxideSchema), client = new Client(provider);
    const keys = new UrlElicitationKeyring('fixture', { fixture: Buffer.alloc(32, 13).toString('base64') });
    const policy = new AuthorizationUrlPolicy('fixture', ['auth.example.test']);
    const live = { arguments: { value: 'PRIVATE_ARG_CANARY' }, configuration: { serverKey: 'fixture', endpoint: 'https://fixture.example.test/mcp', headers: { Authorization: 'Bearer fixture-only' }, tools: ['protected_write'] },
        declarationHash: '', grantsAllowed: true, owner: { provider: 'test', subject: 'owner' }, pending: null };
    const h = { env, catalog, fixture, client, keys, live, record: null, instanceId: `url-gate-${env.runId}`, statusDelay: 0, checkDelay: 0, staleChecks: 0,
        statusCalls: 0, checkCalls: 0, effectCalls: 0, abortCalls: 0, abortFailures: 0, skipEffect: false, lastStatusReadAt: 0 };
    const originalArguments = structuredClone(live.arguments);
    const invocation = record => ({ operationId: record.operationId, serverKey: record.serverKey, generation: record.generation, tool: record.tool,
        argumentsDigest: record.argumentsDigest, configurationDigest: record.configurationDigest, arguments: originalArguments });
    const operation = record => new FilteredControlledOperation({ binding: { sessionId: record.sessionId, operationId: record.operationId, serverKey: record.serverKey },
        invocation: invocation(record), serverIdentityDigest: record.serverIdentityDigest, requiredIds: record.requirements.map(item => item.elicitationId), keys, redactions: catalog.urlResultRedactions, urlPolicy: policy,
        currentServer: () => ({ serverKey: 'fixture', endpoint: 'https://fixture.example.test/mcp', headers: { Authorization: 'Bearer fixture-only' }, tools: ['protected_write'] }),
        transportFactory: h.fixture.transportFactory });
    async function currentDeclaration() {
        const adapter = h.fixture.createClient();
        try { return await adapter.discover(); } finally { await adapter.close(); }
    }
    function runtime() {
        const rt = new Runtime(provider, { dispatcherPollIntervalMs: 10, logLevel: 'error', orchestratorLockTimeoutMs: 1000, workerLockTimeoutMs: 10_000 });
        rt.registerActivity('url-test-status', async (_ctx, record) => {
            h.statusCalls++;
            let status; try { status = await operation(record).status(); } catch { status = { kind: 'unavailable', reason: 'status_failure' }; }
            h.lastStatusReadAt = Date.now();
            if (h.statusDelay) await sleep(h.statusDelay);
            return status;
        });
        rt.registerActivity('url-test-check', async (_ctx, record) => {
            h.checkCalls++;
            const declaration = await currentDeclaration();
            const proof = checkLiveDispatch(record, { ...live, declarationHash: declaration.schemaHash }, keys);
            if (h.staleChecks-- > 0) proof.checkedAtMs -= 10_000;
            if (h.checkDelay) await sleep(h.checkDelay);
            return proof;
        });
        rt.registerActivity('url-test-abort', async (_ctx, input) => {
            const record = decodeOwnerRecord(await client.getValue(input.instanceId, ownerRecordKey(input.operationId)));
            if (record.phase !== 'closed') throw new Error('abort_before_durable_close');
            h.abortCalls++; if (h.abortFailures-- > 0) throw new Error('fixture_abort_unavailable'); return { closed: true };
        });
        rt.registerActivity('url-test-effect', async (_ctx, input) => {
            h.effectCalls++;
            if (h.skipEffect) return { ...input.binding, kind: 'unknown' };
            const record = decodeOwnerRecord(await client.getValue(input.instanceId, ownerRecordKey(input.binding.operationId)));
            const binding = bindingFor(record);
            if (Object.keys(binding).some(key => binding[key] !== input.binding[key]) || record.phase !== 'dispatching') return { ...input.binding, kind: 'unknown' };
            const adapter = h.fixture.createClient();
            try {
                const declaration = await adapter.discover();
                const fresh = checkLiveDispatch(record, { ...live, declarationHash: declaration.schemaHash }, keys);
                if (!fresh.grantsAllowed || !fresh.configurationMatches || !fresh.argumentsMatch || !fresh.declarationMatches || !fresh.invocationMatches || !fresh.ownerMatches) return { ...input.binding, kind: 'unknown' };
                const protectedOperation = operation(record);
                const prepared = await protectedOperation.prepare();
                if (prepared.kind === 'challenge') {
                    const original = prepared;
                    if (original.kind !== 'challenge' || original.challenge.elicitationIds.length !== record.requirements.length ||
                        !original.challenge.elicitationIds.every(id => record.requirements.some(item => item.elicitationId === id))) return { ...input.binding, kind: 'unknown' };
                } else if (prepared.kind === 'ready' && record.authorizationRequired) return { ...input.binding, kind: 'unknown' };
                const normalized = prepared.kind === 'completed' ? prepared : await protectedOperation.dispatch({ ...record });
                return normalized.kind === 'completed' ? { ...input.binding, kind: 'completed', content: normalized.result } : { ...input.binding, kind: 'unknown' };
            } catch { return { ...input.binding, kind: 'unknown' }; }
            finally { await adapter.close(); }
        });
        rt.registerActivity('url-test-reconcile', async (_ctx, record) => {
            const adapter = h.fixture.createClient();
            try {
                const result = await operation(record).resolve();
                if (result.kind === 'completed') return { ...bindingFor(record), kind: 'completed', content: result.result };
                if (result.kind === 'not_applied') return { ...bindingFor(record), kind: 'not_applied', content: 'Operation not executed.' };
                return { ...bindingFor(record), kind: 'unknown' };
            } finally { await adapter.close(); }
        });
        rt.registerOrchestration('test-url-gate', function* (ctx, input) {
            let record = decodeOwnerRecord(input.record);
            if (!input.carried) persistOwnerRecord(ctx, record, null, record.sessionId);
            ctx.setValue('test-ready', 'yes');
            record = yield* waitForAuthorizationGate(ctx, record, {
                onCheckpoint: (ctx, value, wakeCount) => input.canEvery && wakeCount >= input.canEvery ? ctx.continueAsNew({ ...input, carried: true, record: encodeOwnerRecord(value) }) : undefined,
                queryStatus: (ctx, value) => ctx.scheduleActivityTyped('url-test-status', value),
                checkDispatch: (ctx, value) => ctx.scheduleActivityTyped('url-test-check', value),
                onOtherMessage: function* (ctx, raw) {
                    let data; try { data = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { data = raw; }
                    if (data?.type === 'test-stop') return 'stopped';
                    const held = JSON.parse(ctx.getValue('test-held') ?? '[]'); held.push(data?.prompt ?? data); ctx.setValue('test-held', JSON.stringify(held));
                },
                onLifecycleClosed: (ctx, value) => ctx.scheduleActivityTyped('url-test-abort', { instanceId: ctx.instanceId, operationId: value.operationId }),
            }, { pollMs: input.pollMs });
            if (record.phase === 'dispatching') {
                let outcome;
                try { outcome = yield ctx.scheduleActivityTyped('url-test-effect', { instanceId: ctx.instanceId, binding: bindingFor(record) }); }
                catch { outcome = { ...bindingFor(record), kind: 'unknown' }; }
                const next = recordDispatchOutcome(record, outcome);
                if (next !== record) persistOwnerRecord(ctx, next, record.revision, record.sessionId);
                record = next;
            }
            if (record.phase === 'effect_unknown') {
                ctx.setValue('test-unknown', 'yes');
                yield ctx.waitForEvent('reconcile');
                // Read-only recovery: never resend a mutation to learn a known server result.
                const recovered = yield ctx.scheduleActivityTyped('url-test-reconcile', record);
                const next = recordDispatchOutcome(record, recovered);
                if (next !== record) persistOwnerRecord(ctx, next, record.revision, record.sessionId);
                record = next;
            }
            return encodeOwnerRecord(record);
        });
        return rt;
    }
    h.runtime = runtime();
    h.start = async ({ ttlMs = 10_000, pollMs = 50, canEvery = 0 } = {}) => {
        await h.runtime.start();
        const createdAtMs = Date.now();
        const first = operationRecord({ createdAtMs, deadlineMs: createdAtMs + ttlMs });
        const bound = { operationId: first.operationId, serverKey: first.serverKey, tool: first.tool };
        const discovery = await currentDeclaration();
        const record = { ...first, argumentsDigest: keys.argumentsDigest(bound, live.arguments), configurationDigest: keys.configurationDigest(bound, live.configuration), declarationHash: discovery.schemaHash, serverIdentityDigest: controlledServerIdentityDigest(keys, bound, live.configuration) };
        live.declarationHash = record.declarationHash;
        live.pending = { sdkSessionId: record.sdkSessionId, sdkRequestId: record.sdkRequestId, toolCallId: record.toolCallId, tool: record.tool, publishedCheckpoint: true };
        await catalog.createSession(record.sessionId, { owner: record.owner });
        const normalized = await operation(record).prepare(true);
        if (normalized.kind !== 'challenge') throw new Error('fixture_challenge_missing');
        const secretBase = { sessionId: record.sessionId, operationId: record.operationId, serverKey: record.serverKey, generation: record.generation, expiresAtMs: record.deadlineMs };
        const refs = await catalog.urlElicitationSecrets.persistChallenge(secretBase, normalized.challenge, policy, keys, null);
        record.requirements = refs.map(item => ({ ...item, consent: false, navigated: false, completed: false }));
        h.record = record;
        await client.startOrchestration(h.instanceId, 'test-url-gate', { record: encodeOwnerRecord(record), pollMs, canEvery });
        await client.waitForValue(h.instanceId, 'test-ready', 10_000);
        return record;
    };
    h.restartServer = async () => { await h.fixture.close(); h.fixture = await startControlledFixture(join(env.baseDir, 'controlled.sqlite')); };
    h.restart = async () => { await h.runtime.shutdown(1000); h.runtime = runtime(); await h.runtime.start(); };
    h.command = async (action, elicitationId, decision = 'approve') => {
        const data = { type: 'url-elicitation', id: randomUUID(), actor: { ...h.record.owner }, ...bindingFor(h.record), action,
            ...(action !== 'cancel' ? { elicitationId } : {}), ...(action === 'consent' ? { decision } : {}) };
        await client.enqueueEvent(h.instanceId, 'messages', JSON.stringify(data)); return data;
    };
    h.read = async () => decodeOwnerRecord(await client.getValue(h.instanceId, ownerRecordKey(h.record.operationId)));
    h.done = async () => { const result = await client.waitForOrchestration(h.instanceId, 20_000); if (result.status !== 'Completed') throw new Error('gate_fixture_failed'); return await h.read(); };
    h.close = async () => { try { await h.runtime.shutdown(1000); } finally { await h.fixture.close(); await catalog.close(); await env.cleanup(); } };
    return h;
}
