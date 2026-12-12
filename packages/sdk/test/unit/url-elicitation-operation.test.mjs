import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpError, ElicitRequestURLParamsSchema } from '@modelcontextprotocol/sdk/types.js';
import { ControlledMcpClient } from '../../dist/url-elicitation/adapter.js';
import { operationIdForInvocation, CONTROLLED_CORRELATION_META, CONTROLLED_METHODS } from '../../dist/url-elicitation/operation-contract.js';
const input = (generation = 1) => ({
    operationId: operationIdForInvocation('session', 'committed-turn', 'tool-call'), serverKey: 'fixture', generation,
    tool: 'protected_write', argumentsDigest: 'a'.repeat(64), configurationDigest: 'b'.repeat(64), arguments: { value: 'immutable' },
});
const admission = invocation => ({ ...invocation, phase: 'dispatching' });
async function start(database) {
    const child = fork(fileURLToPath(new URL('../helpers/controlled-mcp-server.mjs', import.meta.url)), [database], { execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const ready = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('fixture_start_timeout')); }, 5000);
        child.once('message', message => { clearTimeout(timer); resolve(message.ready); });
        child.once('error', () => { clearTimeout(timer); reject(new Error('fixture_start_failure')); });
        child.once('exit', () => { clearTimeout(timer); reject(new Error('fixture_early_exit')); });
    });
    const client = new ControlledMcpClient({ serverKey: 'fixture', endpoint: 'https://fixture.example.test/mcp', headers: { Authorization: 'Bearer fixture-only' }, tools: ['protected_write'] },
        (_url, headers, fetch) => new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${ready}/mcp`), { fetch, requestInit: { headers } }));
    child.once('exit', () => { void client.close(); });
    let sequence = 0;
    return { client, child, command(command, value) {
        const id = ++sequence;
        return new Promise((resolve, reject) => {
            const listener = message => { if (message.id === id) { clearTimeout(timer); child.off('message', listener); resolve(message); } };
            const timer = setTimeout(() => { child.off('message', listener); reject(new Error('fixture_command_timeout')); }, 3000);
            child.on('message', listener); child.send({ command, value, id });
        });
    }, async close() {
        await client.close();
        if (child.exitCode === null && child.signalCode === null) { const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited; }
    } };
}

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
        assert.equal(required.data.elicitations.length, 2);
        assert.equal((await f.command('inspect')).effects, 0);
        // Lose the prepare response before owner persistence, then recover on a fresh client/server.
        await f.close(); f = await start(database);
        await f.command('grant', true);
        assert.equal((await f.client.prepare(input())).value.state, 'ready');
        assert.equal((await f.client.prepare(input())).value.state, 'ready');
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
