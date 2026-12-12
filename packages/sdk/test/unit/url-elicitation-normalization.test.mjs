import { UrlElicitationKeyring } from '../../dist/url-elicitation/secrets.js';
import { RedactionMaterial, ResultRedactionFilter, extendRedactionManifest } from '../../dist/url-elicitation/result-redaction.js';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { test } from 'node:test';
import { operationIdForInvocation, EphemeralControlledResult, EphemeralUrlRequired, CONTROLLED_CORRELATION_META } from '../../dist/url-elicitation/operation-contract.js';
import { normalizeControlledReply, normalizedOutcome } from '../../dist/url-elicitation/normalization.js';
const invocation = { operationId: operationIdForInvocation('s', 't', 'c'), serverKey: 'fixture', generation: 1, tool: 'protected_write', argumentsDigest: 'a'.repeat(64), configurationDigest: 'b'.repeat(64), arguments: {} };
const filterKeys = new UrlElicitationKeyring('test', { test: Buffer.alloc(32, 31).toString('base64') });
const safeFilter = (markers = [], patch = {}) => { const b = { sessionId: 's', operationId: invocation.operationId, serverKey: invocation.serverKey, ...patch }; return new ResultRedactionFilter(b, extendRedactionManifest(b, null, new RedactionMaterial(markers), filterKeys), filterKeys); };
const binding = () => ({ serverKey: invocation.serverKey, operationId: invocation.operationId, generation: invocation.generation });
const item = (elicitationId = 'opaque-id') => ({ mode: 'url', message: 'untrusted <b>text</b>', elicitationId, url: 'https://auth.example.test/?secret=URL_SECRET', _meta: { [CONTROLLED_CORRELATION_META]: binding() } });
const challenge = (items, patch = {}) => new EphemeralUrlRequired({ ...binding(), ...patch, elicitations: items });
const success = fields => ({ kind: 'result', value: { ...binding(), ...fields } });
const invalid = fn => assert.rejects(fn, error => error.code === 'invalid_server_response' && !`${error.stack}`.includes('URL_SECRET'));

test('valid challenge is nonserializable, drops server text/metadata, and releases URLs only to explicit encryption callback', async () => {
    const result = await normalizeControlledReply('prepare', challenge([item('first'), item('second')]), invocation, [], safeFilter());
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
test('every challenge identity, URL parameter, and required-set invariant is checked', async () => {
    for (const items of [[], [item('same'), item('same')], [item('a'), item('b'), item('c')], [{ ...item(), url: 'not a URL' }], [{ ...item(), message: 'x'.repeat(513) }], [{ ...item(), elicitationId: '' }], [{ ...item(), _meta: {} }]]) {
        await invalid(() => normalizeControlledReply('prepare', challenge(items), invocation, [], safeFilter()));
    }
    for (const field of ['serverKey', 'operationId', 'generation']) {
        const mismatched = challenge([item()], { [field]: 'wrong' });
        await invalid(() => normalizeControlledReply('prepare', mismatched, invocation, [], safeFilter()));
        const inner = item(); inner._meta[CONTROLLED_CORRELATION_META][field] = 'wrong';
        await invalid(() => normalizeControlledReply('prepare', challenge([inner]), invocation, [], safeFilter()));
    }
});
test('status accepts only exact completion facts, never trusts the authorized label', async () => {
    assert.deepEqual(await normalizeControlledReply('status', success({ state: 'authorized', completed: [] }), invocation, ['a', 'b'], safeFilter()), { kind: 'status', completedIds: [] });
    assert.deepEqual(await normalizeControlledReply('status', success({ state: 'pending', completed: ['a'] }), invocation, ['a', 'b'], safeFilter()), { kind: 'status', completedIds: ['a'] });
    for (const completed of [['wrong'], ['a', 'a'], 'a', null]) await invalid(() => normalizeControlledReply('status', success({ state: 'authorized', completed }), invocation, ['a', 'b'], safeFilter()));
    await invalid(() => normalizeControlledReply('dispatch', success({ state: 'ready' }), invocation, [], safeFilter()));
    await invalid(() => normalizeControlledReply('status', { kind: 'result', value: { ...binding(), generation: 0, state: 'authorized', completed: ['a'] } }, invocation, ['a'], safeFilter()));
});
test('terminal results use exact bounded plain strings and reject reflected URL/credential material', async () => {
    assert.equal(await normalizedOutcome({ text: 'effect_done\nDetails' }, safeFilter()), 'effect_done\nDetails');
    for (const text of ['', 'x'.repeat(4097), 'https://auth.example.test/?secret=URL_SECRET', 'Bearer credential', 'text\u0000', 'prefix known-sensitive-token suffix', 'bidi\u202e', 'zero\u200b', 'line\u2028', 'paragraph\u2029', 'bad\ud800']) {
        await invalid(() => normalizedOutcome({ text }, safeFilter(['known-sensitive-token'])));
    }
    await invalid(() => normalizedOutcome({ text: 'safe', hidden: 'URL_SECRET' }, safeFilter()));
    assert.deepEqual(await normalizeControlledReply('dispatch', success({ state: 'completed', result: { text: 'effect_done' } }), invocation, [], safeFilter()), { kind: 'completed', result: 'effect_done' });
});
test('empty required sets fail closed and complete subsets are exact for one and two URLs', async () => {
    await invalid(() => normalizeControlledReply('status', success({ state: 'authorized', completed: [] }), invocation, [], safeFilter()));
    for (const required of [['a'], ['a', 'b']]) {
        const subsets = required.length === 1 ? [[], ['a']] : [[], ['a'], ['b'], ['a', 'b']];
        for (const completed of subsets) assert.deepEqual(await normalizeControlledReply('status', success({ state: 'authorized', completed }), invocation, required, safeFilter()), { kind: 'status', completedIds: completed });
    }
    assert.deepEqual(await normalizeControlledReply('prepare', success({ state: 'completed', result: { text: 'effect_done' } }), invocation, [], safeFilter()), { kind: 'completed', result: 'effect_done' });
    for (const bad of ['https://auth.test/', 'a'.repeat(129), 'line\n', 'spoof\u202e']) await invalid(() => normalizeControlledReply('prepare', challenge([item(bad)]), invocation, [], safeFilter()));
    await invalid(() => normalizedOutcome({ text: 'unfiltered' }));
});

test('raw adapter challenges and successful server results cannot be accidentally serialized or inspected', async () => {
    for (const raw of [challenge([item()]), new EphemeralControlledResult({ ...binding(), state: 'completed', result: { text: 'https://auth.test/?secret=URL_SECRET' } })]) {
        assert.throws(() => JSON.stringify(raw), /not_serializable/);
        for (const safe of [inspect(raw), JSON.stringify({ ...raw }), JSON.stringify(structuredClone(raw))]) assert.doesNotMatch(safe, /URL_SECRET|https:/);
    }
});

test('a correlated committed effect resolves with withheld text when its result cannot safely be exposed', async () => {
    for (const text of ['HTTPS://auth.test/?token=URL_SECRET', 'prefix known-sensitive-token suffix', 'Bearer secret']) {
        const result = await normalizeControlledReply('dispatch', success({ state: 'completed', result: { text } }), invocation, [], safeFilter(['known-sensitive-token']));
        assert.equal(result.kind, 'completed'); assert.match(result.result, /Result withheld/); assert.doesNotMatch(result.result, /URL_SECRET|known-sensitive-token|Bearer/);
    }
});

test('normalization refuses a missing, string-list or wrong-operation filter even for completion', async () => {
    const reply = success({ state: 'completed', result: { text: 'safe' } });
    for (const bad of [undefined, [], ['sensitive']]) await invalid(() => normalizeControlledReply('dispatch', reply, invocation, [], bad));
    await invalid(() => normalizeControlledReply('dispatch', reply, invocation, [], safeFilter([], { operationId: 'f'.repeat(64) })));
});
