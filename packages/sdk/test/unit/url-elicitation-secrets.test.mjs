import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { test } from 'node:test';
import { UrlElicitationKeyring, readUrlElicitationKeyring } from '../../dist/url-elicitation/secrets.js';
import { AuthorizationUrlPolicy } from '../../dist/url-elicitation/url-policy.js';
const root = Buffer.alloc(32, 7).toString('base64');
const newer = Buffer.alloc(32, 8).toString('base64');
const ring = () => new UrlElicitationKeyring('old', { old: root });
const identity = () => ({ sessionId: 'session', operationId: 'a'.repeat(64), serverKey: 'fixture', generation: 1, elicitationId: 'auth-1', expiresAtMs: 2000 });
const url = () => new AuthorizationUrlPolicy('fixture', ['auth.example.test']).validate('https://auth.example.test/?token=URL_SECRET');
const binding = { operationId: 'a'.repeat(64), serverKey: 'fixture', tool: 'protected_write' };
const secretError = fn => assert.throws(fn, error => /^secret_/.test(error.code) && !`${error.stack} ${JSON.stringify(error)}`.includes('URL_SECRET'));

test('AES-GCM uses a random nonce and authenticates every identity field and absolute expiry', () => {
    const keys = ring(), id = identity();
    const first = keys.seal(id, url(), 1000), second = keys.seal(id, url(), 1000);
    assert.notEqual(first.nonce, second.nonce);
    assert.notEqual(first.ciphertext, second.ciphertext);
    assert.equal(keys.open(id, first, 1001), 'https://auth.example.test/?token=URL_SECRET');
    for (const patch of [{ sessionId: 'other' }, { operationId: 'b'.repeat(64) }, { serverKey: 'other' }, { generation: 2 }, { elicitationId: 'auth-2' }, { expiresAtMs: 2001 }]) {
        secretError(() => keys.open({ ...id, ...patch }, first, 1001));
    }
    for (const field of ['nonce', 'tag', 'ciphertext']) {
        const bytes = Buffer.from(first[field], 'base64'); bytes[0] ^= 1;
        secretError(() => keys.open(id, { ...first, [field]: bytes.toString('base64') }, 1001));
    }
    assert.doesNotMatch(JSON.stringify(first), /URL_SECRET|https:/);
});
test('rotation keeps old ciphertext and argument digests usable only while the original key is retained', () => {
    const old = ring(), id = identity(), sealed = old.seal(id, url(), 1000);
    const digest = old.argumentsDigest(binding, { b: 2, a: 1 });
    const rotated = new UrlElicitationKeyring('new', { old: root, new: newer });
    assert.equal(rotated.open(id, sealed, 1001), 'https://auth.example.test/?token=URL_SECRET');
    assert.equal(rotated.matchesArguments(digest, binding, { a: 1, b: 2 }), true);
    assert.notEqual(rotated.argumentsDigest(binding, { a: 1, b: 2 }), digest);
    const removed = new UrlElicitationKeyring('new', { new: newer });
    secretError(() => removed.open(id, sealed, 1001));
    assert.equal(removed.matchesArguments(digest, binding, { a: 1, b: 2 }), false);
});
test('purpose-separated keyed canonical argument binding detects changed operation/tool/server/arguments', () => {
    const keys = ring(), args = { nested: { z: [1, true, null], a: 'value' } };
    const digest = keys.argumentsDigest(binding, args);
    assert.equal(keys.matchesArguments(digest, binding, { nested: { a: 'value', z: [1, true, null] } }), true);
    for (const changed of [{ ...binding, operationId: 'b'.repeat(64) }, { ...binding, serverKey: 'other' }, { ...binding, tool: 'other' }]) assert.equal(keys.matchesArguments(digest, changed, args), false);
    assert.equal(keys.matchesArguments(digest, binding, { nested: { z: [1, false, null], a: 'value' } }), false);
    for (const bad of [{ value: undefined }, { value: NaN }, { value: new Date() }, { value: 'x'.repeat(70_000) }]) secretError(() => keys.argumentsDigest(binding, bad));
    const cycle = {}; cycle.self = cycle; secretError(() => keys.argumentsDigest(binding, cycle));
});
test('expiry wins ties, excessive TTL is refused, and unvalidated/wrong-server URLs cannot be sealed', () => {
    const keys = ring(), id = identity(), sealed = keys.seal(id, url(), 1000);
    secretError(() => keys.open(id, sealed, 2000));
    secretError(() => keys.seal(id, url(), 2000));
    secretError(() => keys.seal({ ...id, expiresAtMs: 1_202_000 }, url(), 1000));
    secretError(() => keys.seal(id, { hostname: 'auth.example.test', withValue: fn => fn('http://unsafe') }, 1000));
    secretError(() => keys.seal({ ...id, serverKey: 'other' }, url(), 1000));
});
test('key material is private, nonserializable, canonical base64 and explicitly loaded from process secrets', () => {
    const keys = readUrlElicitationKeyring({ PILOTSWARM_URL_ELICITATION_KEYS: JSON.stringify({ activeKeyId: 'old', keys: { old: root } }) });
    assert.throws(() => JSON.stringify(keys), /not_serializable/);
    assert.doesNotMatch(inspect(keys), new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.deepEqual(Object.keys(keys), []);
    for (const env of [{}, { PILOTSWARM_URL_ELICITATION_KEYS: 'malformed URL_SECRET' }, { PILOTSWARM_URL_ELICITATION_KEYS: JSON.stringify({ activeKeyId: 'old', keys: { old: 'invalid' } }) }]) secretError(() => readUrlElicitationKeyring(env));
    secretError(() => new UrlElicitationKeyring('missing', { old: root }));
    secretError(() => keys.seal({ ...identity(), toJSON: () => ({ url: 'URL_SECRET' }) }, url(), 1000));
});
