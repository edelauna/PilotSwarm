import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { test } from 'node:test';
import { AuthorizationUrlPolicy, isValidatedAuthorizationUrl } from '../../dist/url-elicitation/url-policy.js';
const policy = () => new AuthorizationUrlPolicy('fixture', ['auth.example.test', 'xn--bcher-kva.example']);
test('compares and displays one canonical ASCII hostname and hides the parsed URL until an explicit trusted callback', () => {
    const validated = policy().validate('HTTPS://AUTH.Example.Test:443/authorize?secret=URL_SECRET#fragment');
    assert.equal(validated.hostname, 'auth.example.test');
    assert.equal(validated.serverKey, 'fixture');
    assert.equal(isValidatedAuthorizationUrl(validated), true);
    assert.equal(isValidatedAuthorizationUrl({ hostname: 'auth.example.test' }), false);
    validated.withValue(href => assert.equal(href, 'https://auth.example.test/authorize?secret=URL_SECRET#fragment'));
    assert.throws(() => JSON.stringify(validated), /not_serializable/);
    assert.doesNotMatch(inspect(validated), /URL_SECRET|https:/);
    assert.doesNotMatch(JSON.stringify({ ...validated }), /URL_SECRET|https:/);
    assert.equal(policy().validate('https://xn--bcher-kva.example/').hostname, 'xn--bcher-kva.example');
    assert.equal(policy().validate('https://auth.example.test:8443/').hostname, 'auth.example.test');
});
test('rejects insecure, credential-bearing, ambiguous and non-allowlisted URLs without reflecting input', () => {
    for (const raw of [
        'http://auth.example.test/', 'javascript:alert(1)', 'data:text/plain,test', '//auth.example.test/',
        'https://user:password@auth.example.test/', 'https://user@auth.example.test/',
        'https://auth.example.test.evil.test/', 'https://evil.test/auth.example.test', 'https://sub.auth.example.test/',
        'https://auth.example.test./', 'https://auth%2eexample.test/', 'https://%61uth.example.test/',
        'https://auth.example.test\\@evil.test/', 'https://auth.example.test\\evil', 'https:\\auth.example.test/',
        'https://bücher.example/', 'https://аuth.example.test/', 'https://auth.example.test\n/',
        'https://auth.example.test/\u202e', 'https://auth.example.test/\u200b', ' https://auth.example.test/',
        'https://auth.example.test:0/', 'https://auth.example.test:65536/', 'https://auth.example.test:abc/',
    ]) assert.throws(() => policy().validate(raw), error => error.code === 'unsafe_authorization_url' && !error.message.includes(raw));
});
test('all literal and obfuscated IP forms fail even if operator tries to allowlist them', () => {
    for (const host of ['127.0.0.1', '127.1', '2130706433', '0177.0.0.1', '0x7f000001', '[::1]', '[::ffff:127.0.0.1]', '0', '0xffffffff']) {
        assert.throws(() => new AuthorizationUrlPolicy('fixture', [host]), error => error.code === 'url_policy_configuration');
        assert.throws(() => policy().validate(`https://${host}/`), error => error.code === 'unsafe_authorization_url');
    }
});
test('trusted host configuration is exact, bounded ASCII with no wildcard, port, credentials, Unicode or duplicates', () => {
    for (const hosts of [[], ['*.example.test'], ['https://auth.example.test'], ['auth.example.test:443'], ['user@auth.example.test'], ['bücher.example'], ['auth.example.test.'], ['auth.example.test', 'AUTH.EXAMPLE.TEST'], ['a'.repeat(64)+'.test'], Array.from({ length: 33 }, (_, i) => `host${i}.test`)]) {
        assert.throws(() => new AuthorizationUrlPolicy('fixture', hosts), error => error.code === 'url_policy_configuration');
    }
});
test('validation makes no backend request and server policies remain separate', async () => {
    const prior = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async () => { calls++; throw new Error('must_not_fetch'); };
    try {
        policy().validate('https://auth.example.test/?secret=URL_SECRET');
        const other = new AuthorizationUrlPolicy('other', ['other.example.test']);
        assert.throws(() => other.validate('https://auth.example.test/'), /unsafe_authorization_url/);
        assert.equal(calls, 0);
    } finally { globalThis.fetch = prior; }
});
