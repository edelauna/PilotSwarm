import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { McpError, ElicitRequestURLParamsSchema } from '@modelcontextprotocol/sdk/types.js';
import { startControlledFixture as start } from '../helpers/controlled-mcp-fixture.mjs';
import { operationIdForInvocation, CONTROLLED_CORRELATION_META, CONTROLLED_METHODS } from '../../dist/url-elicitation/operation-contract.js';
const input = (generation = 1) => ({
    operationId: operationIdForInvocation('session', 'committed-turn', 'tool-call'), serverKey: 'fixture', generation,
    tool: 'protected_write', argumentsDigest: 'a'.repeat(64), configurationDigest: 'b'.repeat(64), arguments: { value: 'immutable' },
});
const admission = invocation => ({ ...invocation, phase: 'dispatching' });

test('operation identity is invocation-scoped, unambiguous, and independent of generations', () => {
    assert.equal(input(1).operationId, input(9).operationId);
    assert.notEqual(operationIdForInvocation('a', 'bc', 'd'), operationIdForInvocation('ab', 'c', 'd'));
    assert.notEqual(input().operationId, operationIdForInvocation('session', 'committed-turn', 'other-call'));
    assert.throws(() => operationIdForInvocation('', 'turn', 'call'));
});
test('prepare/recovery stays effect-free across a changing grant and dispatch requires matching durable admission', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'controlled-mcp-'));
    const database = join(dir, 'server.sqlite');
    let f = await start(database);
    try {
        const required = await f.client.prepare(input());
        assert.equal(required.kind, 'url_required');
        required.normalizeWith(data => assert.equal(data.elicitations.length, 2));
        assert.throws(() => JSON.stringify(required), /authorization_material_not_serializable/);
        assert.equal((await f.command('inspect')).effects, 0);
        // Lose the prepare response before owner persistence, then recover on a fresh client/server.
        await f.close(); f = await start(database);
        await f.command('grant', true);
        assert.equal((await f.client.prepare(input())).kind, 'url_required');
        assert.equal((await f.client.prepare(input())).kind, 'url_required');
        assert.equal((await f.client.authorizationStatus(input())).value.state, 'authorized');
        await assert.rejects(f.client.dispatch(input(), undefined), error => error.code === 'admission');
        await assert.rejects(f.client.dispatch(input(), { ...admission(input()), generation: 2 }), error => error.code === 'admission');
        // Serialized identity, not an object's pre-serialization appearance, is fenced.
        await assert.rejects(f.client.dispatch({ ...input(), toJSON: () => input(2) }, admission(input())), error => error.code === 'admission');
        const before = await f.command('inspect');
        assert.equal(before.effects, 0);
        assert.deepEqual(before.calls, [CONTROLLED_METHODS.prepare, CONTROLLED_METHODS.prepare, CONTROLLED_METHODS.status]);
        const result = await f.client.dispatch(input(), admission(input()));
        assert.equal(result.value.result.text, 'effect_done');
        assert.equal((await f.command('inspect')).effects, 1);
        await f.close(); f = await start(database);
        const replay = await f.client.dispatch(input(2), admission(input(2)));
        assert.equal(replay.value.result.text, 'effect_done');
        assert.equal((await f.command('inspect')).effects, 1);
        await assert.rejects(f.client.dispatch({ ...input(2), arguments: { value: 'changed' } }, admission(input(2))), error => error.code === 'request');
        assert.equal((await f.command('inspect')).effects, 1);
    } finally { await f.close(); await rm(dir, { recursive: true, force: true }); }
});
test('server process dies after atomic effect/result commit; reconciliation replays one result without repeating effect', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'controlled-crash-'));
    const database = join(dir, 'server.sqlite');
    let f = await start(database);
    try {
        await f.command('grant', true);
        await f.client.prepare(input());
        await f.command('crashAfterEffect');
        const exited = once(f.child, 'exit');
        const dispatch = f.client.dispatch(input(), admission(input()));
        await assert.rejects(dispatch, error => error.code === 'request');
        assert.equal((await exited)[0], 91);
        f = await start(database);
        assert.equal((await f.command('inspect')).effects, 1);
        const known = await f.client.authorizationStatus(input(3));
        assert.equal(known.value.state, 'completed');
        assert.equal(known.value.result.text, 'effect_done');
        await f.client.dispatch(input(3), admission(input(3)));
        const state = await f.command('inspect');
        assert.equal(state.effects, 1);
        assert.deepEqual(state.calls, [CONTROLLED_METHODS.status, CONTROLLED_METHODS.dispatch]);
    } finally { await f.close(); await rm(dir, { recursive: true, force: true }); }
});

for (const mode of ['wrongServer', 'wrongOperation', 'staleGeneration', 'unknownState', 'invalidJson', 'multiContent', 'oversize', 'wrongChallenge', 'missingCorrelation', 'malformedChallenge']) {
    test(`rejects ${mode} replies and closes the connection without leaking server material`, async () => {
        const dir = await mkdtemp(join(tmpdir(), 'controlled-invalid-'));
        const f = await start(join(dir, 'server.sqlite'));
        try {
            await f.command('grant', !['wrongChallenge', 'missingCorrelation', 'malformedChallenge'].includes(mode));
            await f.command('replyMode', mode);
            await assert.rejects(f.client.prepare(input()), error => {
                assert.equal(error.code, 'request');
                assert.doesNotMatch(`${error.stack} ${JSON.stringify(error)}`, /URL_SECRET|fixture-only|SECRET_BODY/);
                return true;
            });
            await assert.rejects(f.client.prepare(input()), error => error.code === 'closed');
            const state = await f.command('inspect');
            assert.equal(state.effects, 0);
            assert.deepEqual(state.calls, [CONTROLLED_METHODS.prepare]);
        } finally { await f.close(); await rm(dir, { recursive: true, force: true }); }
    });
}
test('invalid local invocations never issue an HTTP request and concurrent requests return busy', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'controlled-input-'));
    const f = await start(join(dir, 'server.sqlite'));
    try {
        for (const patch of [{ tool: 'unconfigured' }, { arguments: { large: 'x'.repeat(70_000) } }, { argumentsDigest: 'invalid' }, { arguments: [] }, { arguments: null }]) {
            await assert.rejects(f.client.prepare({ ...input(), ...patch }), error => error.code === 'configuration');
        }
        assert.deepEqual((await f.command('inspect')).httpMethods, []);
        const first = f.client.prepare(input());
        await assert.rejects(f.client.prepare(input()), error => error.code === 'busy');
        assert.equal((await first).kind, 'url_required');
        assert.equal((await f.command('inspect')).effects, 0);
    } finally { await f.close(); await rm(dir, { recursive: true, force: true }); }
});
test('revocation after a valid no-effect prepare refuses dispatch without retry or effects', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'controlled-revoked-'));
    const f = await start(join(dir, 'server.sqlite'));
    try {
        await f.command('grant', true);
        assert.equal((await f.client.prepare(input())).value.state, 'ready');
        await f.command('grant', false);
        assert.equal((await f.client.dispatch(input(), admission(input()))).kind, 'url_required');
        const state = await f.command('inspect');
        assert.equal(state.effects, 0);
        assert.deepEqual(state.calls, [CONTROLLED_METHODS.prepare, CONTROLLED_METHODS.dispatch]);
    } finally { await f.close(); await rm(dir, { recursive: true, force: true }); }
});
test('SQLite rolls back an effect when the server process dies before the atomic commit', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'controlled-rollback-'));
    const database = join(dir, 'server.sqlite');
    let f = await start(database);
    try {
        await f.command('grant', true);
        await f.client.prepare(input());
        await f.command('crashBeforeCommit');
        const exited = once(f.child, 'exit');
        await assert.rejects(f.client.dispatch(input(), admission(input())), error => error.code === 'request');
        assert.equal((await exited)[0], 92);
        f = await start(database);
        assert.equal((await f.command('inspect')).effects, 0);
        await f.client.dispatch(input(), admission(input()));
        assert.equal((await f.command('inspect')).effects, 1);
    } finally { await f.close(); await rm(dir, { recursive: true, force: true }); }
});
test('two real server processes racing on the same SQLite store commit one effect and return one result', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'controlled-race-'));
    const database = join(dir, 'server.sqlite');
    const a = await start(database), b = await start(database);
    try {
        await a.command('grant', true);
        await a.client.prepare(input());
        const results = await Promise.all([a.client.dispatch(input(), admission(input())), b.client.dispatch(input(2), admission(input(2)))]);
        assert.equal(results[0].value.result.text, results[1].value.result.text);
        assert.equal((await a.command('inspect')).effects, 1);
        assert.equal((await b.command('inspect')).effects, 1);
    } finally { await a.close(); await b.close(); await rm(dir, { recursive: true, force: true }); }
});

test('pinned SDK error reconstruction preserves namespaced URL metadata and drops other top-level data', () => {
    const item = { mode: 'url', message: 'Authorize', elicitationId: 'auth-1', url: 'https://auth.example.test/',
        _meta: { [CONTROLLED_CORRELATION_META]: { serverKey: 'fixture', operationId: input().operationId, generation: 1 } } };
    assert.equal(ElicitRequestURLParamsSchema.safeParse(item).success, true);
    const error = McpError.fromError(-32042, 'fixture', { serverKey: 'dropped', elicitations: [item] });
    assert.deepEqual(Object.keys(error.data), ['elicitations']);
    assert.deepEqual(error.data.elicitations[0]._meta[CONTROLLED_CORRELATION_META], item._meta[CONTROLLED_CORRELATION_META]);
});

test('status cannot manufacture a missing operation and dispatch cannot bypass no-effect preparation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'controlled-unknown-'));
    const f = await start(join(dir, 'server.sqlite'));
    try {
        await f.command('grant', true);
        await assert.rejects(f.client.authorizationStatus(input()), error => error.code === 'request');
        const client = f.createClient();
        await assert.rejects(client.dispatch(input(), admission(input())), error => error.code === 'request');
        assert.equal((await f.command('inspect')).effects, 0);
    } finally { await f.close(); await rm(dir, { recursive: true, force: true }); }
});

test('a lost URL-required response remains replayable after restart even when the grant becomes valid', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'controlled-sticky-'));
    const database = join(dir, 'server.sqlite');
    let f = await start(database);
    try {
        const original = await f.client.prepare(input());
        let first; original.normalizeWith(data => { first = JSON.stringify(data.elicitations); });
        await f.close(); f = await start(database); await f.command('grant', true);
        const recovered = await f.client.prepare(input());
        assert.equal(recovered.kind, 'url_required');
        recovered.normalizeWith(data => assert.equal(JSON.stringify(data.elicitations) === first, true));
        assert.equal((await f.command('inspect')).effects, 0);
    } finally { await f.close(); await rm(dir, { recursive: true, force: true }); }
});

test('refused and stale generations cannot mutate after grant restoration; a fresh generation retains one global result', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'controlled-generation-'));
    const f = await start(join(dir, 'server.sqlite'));
    try {
        await f.client.prepare(input());
        assert.equal((await f.client.dispatch(input(), admission(input()))).kind, 'url_required');
        await f.command('grant', true);
        assert.equal((await f.client.dispatch(input(), admission(input()))).kind, 'url_required');
        assert.equal((await f.command('inspect')).effects, 0);
        assert.equal((await f.client.prepare(input(2))).kind, 'url_required');
        for (const method of ['prepare', 'authorizationStatus']) {
            const old = f.createClient();
            await assert.rejects(old[method](input()), error => error.code === 'request');
        }
        const old = f.createClient();
        await assert.rejects(old.dispatch(input(), admission(input())), error => error.code === 'request');
        assert.equal((await f.command('inspect')).effects, 0);
        const actual = await f.client.dispatch(input(2), admission(input(2)));
        assert.equal(actual.value.result.text, 'effect_done');
        await f.client.dispatch(input(3), admission(input(3)));
        assert.equal((await f.command('inspect')).effects, 1);
    } finally { await f.close(); await rm(dir, { recursive: true, force: true }); }
});

test('generation resolution fences a never-sent or refused dispatch and cannot overwrite a committed result', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'controlled-resolve-'));
    let f = await start(join(dir, 'server.sqlite'));
    try {
        await f.client.prepare(input());
        assert.equal((await f.client.resolveGeneration(input())).value.state, 'not_applied');
        await f.command('grant', true);
        assert.equal((await f.client.dispatch(input(), admission(input()))).kind, 'url_required');
        assert.equal((await f.command('inspect')).effects, 0);
        await f.client.prepare(input(2));
        await f.client.dispatch(input(2), admission(input(2)));
        const resolved = await f.client.resolveGeneration(input(2));
        assert.equal(resolved.value.state, 'completed'); assert.equal(resolved.value.result.text, 'effect_done');
        assert.equal((await f.command('inspect')).effects, 1);
    } finally { await f.close(); await rm(dir, { recursive: true, force: true }); }
});
test('cross-process dispatch and resolution serialize to one effect or a durable no-effect fence', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'controlled-resolve-race-')), database = join(dir, 'server.sqlite');
    const a = await start(database), b = await start(database);
    try {
        await a.client.prepare(input()); await a.command('grant', true);
        const [dispatched, resolved] = await Promise.all([a.client.dispatch(input(), admission(input())), b.client.resolveGeneration(input())]);
        const state = await a.command('inspect');
        if (resolved.value.state === 'not_applied') { assert.equal(dispatched.kind, 'url_required'); assert.equal(state.effects, 0); }
        else { assert.equal(dispatched.value.state, 'completed'); assert.equal(state.effects, 1); }
    } finally { await a.close(); await b.close(); await rm(dir, { recursive: true, force: true }); }
});
