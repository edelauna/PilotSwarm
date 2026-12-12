import assert from 'node:assert/strict';
import { test } from 'node:test';
import { UrlElicitationKeyring } from '../../dist/url-elicitation/secrets.js';
import { AuthorizationUrlPolicy } from '../../dist/url-elicitation/url-policy.js';
import { extractConnectionRedactionMaterial, extractRedactionMaterial, extendRedactionManifest, ResultRedactionFilter, RedactionMaterial } from '../../dist/url-elicitation/result-redaction.js';
import { WITHHELD_COMPLETED_RESULT as withheld } from '../../dist/url-elicitation/outcome-safety.js';
const binding = { sessionId: 'session', operationId: 'a'.repeat(64), serverKey: 'fixture' };
const root = Buffer.alloc(32, 17).toString('base64'), next = Buffer.alloc(32, 18).toString('base64');
const keys = new UrlElicitationKeyring('old', { old: root });
const policy = new AuthorizationUrlPolicy('fixture', ['auth.example.test']);
const manifest = values => extendRedactionManifest(binding, null, new RedactionMaterial(values), keys);
const filter = data => new ResultRedactionFilter(binding, data, keys);
test('private URL/path/query/fragment and credential fingerprints match exact substrings, including short tokens and discarded raw path segments', async () => {
    const url = policy.validate(`https://auth.example.test/PATH_SECRET/../callback?token=QUERY%5FSECRET&short=abc&op=${binding.operationId}&gen=1#route/FRAGMENT_SECRET?token=HASH_SECRET`);
    const material = extractRedactionMaterial([url], { Authorization: 'Bearer HEADER_SECRET', 'X-Authorization': 'Basic BASIC_SECRET', Cookie: 'session=COOKIE_SECRET' }, { operationId: binding.operationId, generation: 1, serverKey: binding.serverKey });
    assert.throws(() => JSON.stringify(material), /not_serializable/);
    const data = extendRedactionManifest(binding, null, material, keys), resultFilter = filter(data);
    const encoded = JSON.stringify(data);
    for (const secret of ['PATH_SECRET', 'QUERY_SECRET', 'QUERY%5FSECRET', 'abc', 'FRAGMENT_SECRET', 'HASH_SECRET', 'HEADER_SECRET', 'BASIC_SECRET', 'COOKIE_SECRET']) {
        assert.equal(await resultFilter.sanitize(`prefix${secret}suffix`), withheld);
        assert.ok(!encoded.includes(secret));
    }
    assert.equal(await resultFilter.sanitize('Receipt R-4567'), 'Receipt R-4567');
    assert.equal(await resultFilter.sanitize('1'), '1');
    assert.throws(() => JSON.stringify(resultFilter), /not_serializable/);
});
test('conservative short path collisions withhold ordinary text, while public elicitation IDs are not added as secrets', async () => {
    const material = extractRedactionMaterial([policy.validate('https://auth.example.test/one?secret=URL_SECRET')], {}, { operationId: binding.operationId, generation: 1, serverKey: binding.serverKey });
    const f = filter(extendRedactionManifest(binding, null, material, keys));
    assert.equal(await f.sanitize('effect_done'), withheld);
    assert.equal(await f.sanitize('auth-1'), 'auth-1');
});
test('append-only unions keep the original key and all original/rotated credentials; missing roots force permanent withholding', async () => {
    const original = manifest(['ORIGINAL_TOKEN']);
    const rotated = new UrlElicitationKeyring('new', { old: root, new: next });
    const updated = extendRedactionManifest(binding, original, new RedactionMaterial(['ROTATED_TOKEN']), rotated);
    assert.equal(updated.keyId, 'old'); assert.equal(updated.markers.length, 2);
    const f = new ResultRedactionFilter(binding, updated, rotated);
    for (const secret of ['ORIGINAL_TOKEN', 'ROTATED_TOKEN']) assert.equal(await f.sanitize(secret), withheld);
    const lost = new UrlElicitationKeyring('new', { new: next });
    const closed = extendRedactionManifest(binding, updated, new RedactionMaterial([]), lost);
    assert.equal(closed.withholdAll, true);
    assert.equal(extendRedactionManifest(binding, closed, new RedactionMaterial([]), keys).withholdAll, true);
    assert.equal(await new ResultRedactionFilter(binding, updated, lost).sanitize('safe'), withheld);
});
test('missing/corrupt manifests and extraction/aggregate overflow never become empty permissive filters', async () => {
    assert.equal(await filter(null).sanitize('safe'), withheld);
    assert.equal(await filter({}).sanitize('safe'), withheld);
    assert.equal(await filter(manifest([])).sanitize('safe'), 'safe');
    for (const values of [Array.from({ length: 129 }, (_, i) => `token-${i}`), Array.from({ length: 33 }, (_, i) => 'x'.repeat(i + 1))]) {
        assert.equal(manifest(values).withholdAll, true);
    }
    let data = manifest(Array.from({ length: 100 }, (_, i) => `old-${i}`));
    data = extendRedactionManifest(binding, data, new RedactionMaterial(Array.from({ length: 100 }, (_, i) => `new-${i}`)), keys);
    assert.equal(data.withholdAll, true);
});
test('fingerprints are operation/server/session and purpose separated; filtering is bounded and yields to the event loop', async () => {
    assert.equal(await new ResultRedactionFilter({ ...binding, sessionId: 'wrong' }, manifest(['TOKEN']), keys).sanitize('TOKEN'), withheld);
    const a = keys.redactionHasher(binding)(Buffer.from('TOKEN'));
    for (const patch of [{ sessionId: 'other' }, { serverKey: 'other' }, { operationId: 'b'.repeat(64) }]) assert.notEqual(keys.redactionHasher({ ...binding, ...patch })(Buffer.from('TOKEN')), a);
    const f = filter(manifest(Array.from({ length: 32 }, (_, i) => 'Z'.repeat(i + 1))));
    let ticked = false;
    setImmediate(() => { ticked = true; });
    assert.equal(await f.sanitize('x'.repeat(4096)), 'x'.repeat(4096));
    assert.equal(ticked, true);
    assert.equal(await f.sanitize('x'.repeat(4097)), withheld);
    assert.equal(await f.sanitize('bad\ud800'), withheld);
});

test('preserves literal-plus decoding, raw query/fragment bytes and HTTP credential normalization', async () => {
    const url = policy.validate("https://auth.example.test/Zq9+Kp7%3D?q=Zq'Kp%41&token=Zq9+Kp7%3D#f=Fg'Kp%41");
    const material = extractRedactionMaterial([url], { Authorization: 'token ghp_SECRET  ', 'Proxy-Authorization': 'ApiKey PROXY_SECRET ', Cookie: 'sid="COOKIE_QUOTED"', 'X-Secret': ' TRIMMED_SECRET ' }, { ...binding, generation: 1 });
    const f = filter(extendRedactionManifest(binding, null, material, keys));
    for (const value of ['Zq9+Kp7=', "Zq'Kp%41", "Fg'Kp%41", 'ghp_SECRET', 'PROXY_SECRET', 'COOKIE_QUOTED', 'TRIMMED_SECRET']) assert.equal(await f.sanitize(`prefix${value}suffix`), withheld);
    const oversized = manifest(['x'.repeat(4097)]);
    assert.equal(oversized.withholdAll, false); assert.equal(oversized.markers.length, 0);
});

test('private MCP endpoint credentials are fingerprinted without applying browser URL host restrictions', async () => {
    const material = extractConnectionRedactionMaterial('https://127.0.0.1/PRIVATE_PATH?api_key=ENDPOINT_SECRET&token=Zq9+Kp7%3D&gen=1', {});
    const f = filter(extendRedactionManifest(binding, null, material, keys));
    for (const value of ['PRIVATE_PATH', 'ENDPOINT_SECRET', 'Zq9+Kp7=', '1']) assert.equal(await f.sanitize(value), withheld);
    for (const bad of ['http://host/path', 'https://user:pass@host/path', 'https://host/path#secret']) assert.throws(() => extractConnectionRedactionMaterial(bad, {}), /redaction_connection_configuration/);
});
