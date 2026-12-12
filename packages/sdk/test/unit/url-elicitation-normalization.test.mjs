import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startControlledFixture } from '../helpers/controlled-mcp-fixture.mjs';
import { operationIdForInvocation, EphemeralControlledResult, EphemeralUrlRequired, CONTROLLED_CORRELATION_META } from '../../dist/url-elicitation/operation-contract.js';
import { normalizeControlledReply, normalizedOutcome, queryTrustedStatus } from '../../dist/url-elicitation/normalization.js';
const invocation = { operationId: operationIdForInvocation('s', 't', 'c'), serverKey: 'fixture', generation: 1, tool: 'protected_write', argumentsDigest: 'a'.repeat(64), configurationDigest: 'b'.repeat(64), arguments: {} };
const binding = () => ({ serverKey: invocation.serverKey, operationId: invocation.operationId, generation: invocation.generation });
const item = (elicitationId = 'opaque-id') => ({ mode: 'url', message: 'untrusted <b>text</b>', elicitationId, url: 'https://auth.example.test/?secret=URL_SECRET', _meta: { [CONTROLLED_CORRELATION_META]: binding() } });
const challenge = (items, patch = {}) => new EphemeralUrlRequired({ ...binding(), ...patch, elicitations: items });
const success = fields => ({ kind: 'result', value: { ...binding(), ...fields } });
const invalid = fn => assert.throws(fn, error => error.code === 'invalid_server_response' && !`${error.stack}`.includes('URL_SECRET'));

test('valid challenge is nonserializable, drops server text/metadata, and releases URLs only to explicit encryption callback', async () => {
    const result = normalizeControlledReply('prepare', challenge([item('first'), item('second')]), invocation, [], []);
    assert.equal(result.kind, 'challenge');
    assert.deepEqual(result.challenge.elicitationIds, ['first', 'second']);
    assert.throws(() => JSON.stringify(result), /authorization_material_not_serializable/);
    assert.deepEqual(Object.keys(result.challenge), ['elicitationIds']);
    for (const safe of [inspect(result.challenge), JSON.stringify({ ...result.challenge }), JSON.stringify(structuredClone(result.challenge))]) assert.doesNotMatch(safe, /URL_SECRET|https:/);
    await result.challenge.encryptWith(async urls => {
        assert.equal(urls[0].url.includes('URL_SECRET'), true);
        assert.deepEqual(Object.keys(urls[0]), ['elicitationId', 'url']);
        urls[0].url = 'tampered';
    });
    await result.challenge.encryptWith(async urls => assert.notEqual(urls[0].url, 'tampered'));
});
test('every challenge identity, URL parameter, and required-set invariant is checked', () => {
    for (const items of [[], [item('same'), item('same')], [item('a'), item('b'), item('c')], [{ ...item(), url: 'not a URL' }], [{ ...item(), message: 'x'.repeat(513) }], [{ ...item(), elicitationId: '' }], [{ ...item(), _meta: {} }]]) {
        invalid(() => normalizeControlledReply('prepare', challenge(items), invocation, [], []));
    }
    for (const field of ['serverKey', 'operationId', 'generation']) {
        const mismatched = challenge([item()], { [field]: 'wrong' });
        invalid(() => normalizeControlledReply('prepare', mismatched, invocation, [], []));
        const inner = item(); inner._meta[CONTROLLED_CORRELATION_META][field] = 'wrong';
        invalid(() => normalizeControlledReply('prepare', challenge([inner]), invocation, [], []));
    }
});
test('status accepts only exact completion facts, never trusts the authorized label', () => {
    assert.deepEqual(normalizeControlledReply('status', success({ state: 'authorized', completed: [] }), invocation, ['a', 'b'], []), { kind: 'status', completedIds: [] });
    assert.deepEqual(normalizeControlledReply('status', success({ state: 'pending', completed: ['a'] }), invocation, ['a', 'b'], []), { kind: 'status', completedIds: ['a'] });
    for (const completed of [['wrong'], ['a', 'a'], 'a', null]) invalid(() => normalizeControlledReply('status', success({ state: 'authorized', completed }), invocation, ['a', 'b'], []));
    invalid(() => normalizeControlledReply('dispatch', success({ state: 'ready' }), invocation, [], []));
    invalid(() => normalizeControlledReply('status', { kind: 'result', value: { ...binding(), generation: 0, state: 'authorized', completed: ['a'] } }, invocation, ['a'], []));
});
test('terminal results use exact bounded plain strings and reject reflected URL/credential material', () => {
    assert.equal(normalizedOutcome({ text: 'effect_done\nDetails' }, []), 'effect_done\nDetails');
    for (const text of ['', 'x'.repeat(4097), 'https://auth.example.test/?secret=URL_SECRET', 'Bearer credential', 'text\u0000', 'prefix known-sensitive-token suffix', 'bidi\u202e', 'zero\u200b', 'line\u2028', 'paragraph\u2029', 'bad\ud800']) {
        invalid(() => normalizedOutcome({ text }, ['known-sensitive-token']));
    }
    invalid(() => normalizedOutcome({ text: 'safe', hidden: 'URL_SECRET' }, []));
    assert.deepEqual(normalizeControlledReply('dispatch', success({ state: 'completed', result: { text: 'effect_done' } }), invocation, [], []), { kind: 'completed', result: 'effect_done' });
});
test('trusted authenticated status with two required URLs returns facts and always closes its short-lived client', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'controlled-status-'));
    const f = await startControlledFixture(join(dir, 'server.sqlite'));
    try {
        const prepared = normalizeControlledReply('prepare', await f.client.prepare(invocation), invocation, [], []);
        await f.command('grant', true);
        const status = await queryTrustedStatus(f.client, invocation, prepared.challenge.elicitationIds, []);
        assert.deepEqual(status, { kind: 'status', completedIds: ['auth-1', 'auth-2'] });
        assert.doesNotMatch(JSON.stringify(status), /URL_SECRET|fixture-only|https:/);
        await assert.rejects(f.client.discover(), error => error.code === 'closed');
        assert.equal((await f.command('inspect')).effects, 0);
    } finally { await f.close(); await rm(dir, { recursive: true, force: true }); }
});
test('an unavailable status settles nothing, carries no deadline and closes without leaking the failure', async () => {
    let closed = 0;
    const result = await queryTrustedStatus({ authorizationStatus: async () => { throw new Error('URL_SECRET'); }, close: async () => { closed++; } }, invocation, ['a'], []);
    assert.deepEqual(result, { kind: 'unavailable', reason: 'status_failure' });
    assert.equal(closed, 1);
});

test('empty required sets fail closed and complete subsets are exact for one and two URLs', () => {
    invalid(() => normalizeControlledReply('status', success({ state: 'authorized', completed: [] }), invocation, [], []));
    for (const required of [['a'], ['a', 'b']]) {
        const subsets = required.length === 1 ? [[], ['a']] : [[], ['a'], ['b'], ['a', 'b']];
        for (const completed of subsets) assert.deepEqual(normalizeControlledReply('status', success({ state: 'authorized', completed }), invocation, required, []), { kind: 'status', completedIds: completed });
    }
    assert.deepEqual(normalizeControlledReply('prepare', success({ state: 'completed', result: { text: 'effect_done' } }), invocation, [], []), { kind: 'completed', result: 'effect_done' });
    for (const bad of ['https://auth.test/', 'a'.repeat(129), 'line\n', 'spoof\u202e']) invalid(() => normalizeControlledReply('prepare', challenge([item(bad)]), invocation, [], []));
    invalid(() => normalizedOutcome({ text: 'unfiltered' }));
});

test('raw adapter challenges and successful server results cannot be accidentally serialized or inspected', () => {
    for (const raw of [challenge([item()]), new EphemeralControlledResult({ ...binding(), state: 'completed', result: { text: 'https://auth.test/?secret=URL_SECRET' } })]) {
        assert.throws(() => JSON.stringify(raw), /not_serializable/);
        for (const safe of [inspect(raw), JSON.stringify({ ...raw }), JSON.stringify(structuredClone(raw))]) assert.doesNotMatch(safe, /URL_SECRET|https:/);
    }
});

test('a correlated committed effect resolves with withheld text when its result cannot safely be exposed', () => {
    for (const text of ['HTTPS://auth.test/?token=URL_SECRET', 'prefix known-sensitive-token suffix', 'Bearer secret']) {
        const result = normalizeControlledReply('dispatch', success({ state: 'completed', result: { text } }), invocation, [], ['known-sensitive-token']);
        assert.equal(result.kind, 'completed'); assert.match(result.result, /Result withheld/); assert.doesNotMatch(result.result, /URL_SECRET|known-sensitive-token|Bearer/);
    }
});
