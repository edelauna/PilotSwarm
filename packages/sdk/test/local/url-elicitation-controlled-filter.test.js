import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { join } from 'node:path';
import { useSuiteEnv } from '../helpers/local-env.js';
import { createCatalog } from '../helpers/cms-helpers.js';
import { startControlledFixture } from '../helpers/controlled-mcp-fixture.mjs';
import { FilteredControlledOperation, controlledServerIdentityDigest } from '../../src/url-elicitation/controlled-operation.ts';
import { UrlElicitationKeyring } from '../../src/url-elicitation/secrets.ts';
import { AuthorizationUrlPolicy } from '../../src/url-elicitation/url-policy.ts';
import { operationIdForInvocation } from '../../src/url-elicitation/operation-contract.ts';
import { WITHHELD_COMPLETED_RESULT as withheld } from '../../src/url-elicitation/outcome-safety.ts';
const getEnv = useSuiteEnv(import.meta.url), sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const keys = new UrlElicitationKeyring('fixture', { fixture: Buffer.alloc(32, 27).toString('base64') });
const policy = new AuthorizationUrlPolicy('fixture', ['auth.example.test']);
let env, catalog, fixture, pool, schema, binding, invocation, config, serverIdentityDigest, sequence = 0;
const operation = (options = {}) => new FilteredControlledOperation({ binding, invocation, serverIdentityDigest, requiredIds: ['auth-1', 'auth-2'], keys,
    redactions: catalog.urlResultRedactions, urlPolicy: policy, currentServer: () => config, transportFactory: fixture.transportFactory, ...options });
const admitted = () => ({ ...invocation, phase: 'dispatching' });
async function effects(count) {
    const end = Date.now() + 10_000;
    while (Date.now() < end) { if ((await fixture.command('inspect')).effects === count) return; await sleep(10); }
    throw new Error('controlled_effect_observation_timeout');
}
describe('mandatory private controlled request/result filtering', () => {
    beforeEach(async () => {
        env = await getEnv(); catalog = await createCatalog(env); schema = `"${env.cmsSchema}"`;
        pool = new pg.Pool({ connectionString: env.store, max: 2 });
        binding = { sessionId: 'filtered-session', serverKey: 'fixture', operationId: operationIdForInvocation('filtered-session', 'committed-turn', `call-${++sequence}`) };
        await catalog.createSession(binding.sessionId, { owner: { provider: 'test', subject: 'owner' } });
        fixture = await startControlledFixture(join(env.baseDir, `filter-${sequence}.sqlite`));
        config = { serverKey: 'fixture', endpoint: 'https://fixture.example.test/mcp', headers: { Authorization: 'Bearer fixture-only' }, tools: ['protected_write'] };
        const argBinding = { operationId: binding.operationId, serverKey: binding.serverKey, tool: 'protected_write' };
        invocation = { ...argBinding, generation: 1, arguments: { value: 'original' }, argumentsDigest: keys.argumentsDigest(argBinding, { value: 'original' }), configurationDigest: keys.configurationDigest(argBinding, config) };
        serverIdentityDigest = controlledServerIdentityDigest(keys, argBinding, config);
    });
    afterEach(async () => { await fixture?.close(); await catalog?.close(); await pool?.end(); });
    it('returns a useful safe receipt while keeping invocation identity and private operation material', async () => {
        expect((await operation().prepare(true)).kind).toBe('challenge');
        await fixture.command('grant', true); await fixture.command('resultText', 'Receipt R-4567');
        expect(await operation().dispatch(admitted())).toEqual({ kind: 'completed', result: 'Receipt R-4567' });
        expect((await fixture.command('inspect')).effects).toBe(1);
        expect(() => JSON.stringify(operation())).toThrow(/not_serializable/);
    });
    it('reloads markers after the reply when another worker appends a rotated credential during effect I/O', async () => {
        await fixture.command('grant', true);
        expect(await operation().prepare(true)).toEqual({ kind: 'ready' });
        await fixture.command('resultText', 'RACE_CREDENTIAL'); await fixture.command('replyDelayMs', 600);
        const dispatched = operation().dispatch(admitted());
        await effects(1);
        await fixture.command('credential', 'Bearer RACE_CREDENTIAL');
        config = { ...config, headers: { Authorization: 'Bearer RACE_CREDENTIAL' } };
        const status = operation().status();
        expect(await dispatched).toEqual({ kind: 'completed', result: withheld });
        expect(await status).toEqual({ kind: 'completed', result: withheld });
        expect((await fixture.command('inspect')).effects).toBe(1);
    });
    it('recovers a committed original result after URL expiry and server/catalog restart with newly rotated credentials', async () => {
        const prepared = await operation().prepare(true);
        const expiresAtMs = Date.now() + 350;
        await catalog.urlElicitationSecrets.persistChallenge({ ...binding, generation: 1, expiresAtMs }, prepared.challenge, policy, keys, null);
        await fixture.command('grant', true); await fixture.command('resultText', 'URL_SECRET and ROTATED_SECRET'); await fixture.command('crashAfterEffect');
        await expect(operation().dispatch(admitted())).rejects.toBeDefined();
        await fixture.close(); fixture = await startControlledFixture(join(env.baseDir, `filter-${sequence}.sqlite`));
        await fixture.command('credential', 'Bearer ROTATED_SECRET');
        config = { ...config, headers: { Authorization: 'Bearer ROTATED_SECRET' } };
        const old = catalog; catalog = await createCatalog(env); await old.close();
        await sleep(Math.max(0, expiresAtMs - Date.now()) + 30);
        await catalog.urlElicitationSecrets.sweepExpired();
        expect(await catalog.urlElicitationSecrets.getEncrypted({ ...binding, generation: 1, elicitationId: 'auth-1' })).toBeNull();
        const { stdout } = await promisify(execFile)(process.execPath, [fileURLToPath(new URL('../helpers/url-controlled-reader.mjs', import.meta.url)), env.cmsSchema,
            JSON.stringify(binding), JSON.stringify(invocation), fixture.transportUrl, serverIdentityDigest], { timeout: 15_000 });
        expect(JSON.parse(stdout)).toEqual({ kind: 'completed', result: withheld });
        const recoveredFilter = await catalog.urlResultRedactions.loadFilter(binding, keys);
        expect(await recoveredFilter.sanitize('URL_SECRET')).toBe(withheld);
        expect(await recoveredFilter.sanitize('ROTATED_SECRET')).toBe(withheld);
        expect((await fixture.command('inspect')).effects).toBe(1);
    });
    it('captures a newly received dispatch-time challenge before its caller discards it', async () => {
        await operation().prepare(true);
        // A deliberately changed challenge violates sticky-URL binding; privacy still captures it before owner rejection.
        await fixture.command('challengeSecret', 'DISCARDED_CHALLENGE_SECRET');
        expect((await operation().dispatch(admitted())).kind).toBe('challenge');
        const filter = await catalog.urlResultRedactions.loadFilter(binding, keys);
        expect(await filter.sanitize('DISCARDED_CHALLENGE_SECRET')).toBe(withheld);
        expect((await fixture.command('inspect')).effects).toBe(0);
    });
    it('sends no initialize/discovery/operation request when the pre-send manifest append cannot commit', async () => {
        const holder = await pool.connect();
        try {
            await holder.query('BEGIN');
            await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`url-secret:${binding.sessionId}:${binding.operationId}`]);
            await expect(operation().prepare(true)).rejects.toMatchObject({ code: 'secret_storage' });
            const inspected = await fixture.command('inspect');
            expect(inspected.httpMethods).toEqual([]); expect(inspected.effects).toBe(0);
        } finally { await holder.query('ROLLBACK'); holder.release(); }
    }, 15_000);
    it('keeps a post-reply database failure unresolved, then resolves under the same key without another effect', async () => {
        await fixture.command('grant', true); await operation().prepare(true);
        await fixture.command('resultText', 'Receipt R-4567'); await fixture.command('replyDelayMs', 600);
        const dispatched = operation().dispatch(admitted());
        await effects(1);
        await pool.query(`ALTER FUNCTION ${schema}.cms_url_redaction_get(JSONB) RENAME TO disabled_redaction_get`);
        try { await expect(dispatched).rejects.toMatchObject({ code: 'secret_storage' }); }
        finally { await pool.query(`ALTER FUNCTION ${schema}.disabled_redaction_get(JSONB) RENAME TO cms_url_redaction_get`); }
        expect(await operation().resolve()).toEqual({ kind: 'completed', result: 'Receipt R-4567' });
        expect((await fixture.command('inspect')).effects).toBe(1);
    });
    it('withholds after manifest loss and refuses recovery when the original identity key is unavailable', async () => {
        await fixture.command('grant', true); await operation().prepare(true);
        await fixture.command('replyDelayMs', 600); const dispatched = operation().dispatch(admitted());
        await effects(1);
        await pool.query(`DELETE FROM ${schema}.url_result_redactions WHERE session_id=$1 AND operation_id=$2`, [binding.sessionId, binding.operationId]);
        expect(await dispatched).toEqual({ kind: 'completed', result: withheld });
        const lost = new UrlElicitationKeyring('other', { other: Buffer.alloc(32, 28).toString('base64') });
        const beforeLost = await fixture.command('inspect');
        await expect(operation({ keys: lost }).resolve()).rejects.toMatchObject({ code: 'admission' });
        expect((await fixture.command('inspect')).httpMethods).toEqual(beforeLost.httpMethods);
        expect(await operation().resolve()).toEqual({ kind: 'completed', result: withheld });
        expect((await fixture.command('inspect')).effects).toBe(1);
    });
    it('fingerprints unexpected status/resolve challenges but refuses to treat them as status or resolution evidence', async () => {
        await operation().prepare(true);
        await fixture.command('challengeSecret', 'UNEXPECTED_CHALLENGE_SECRET');
        await fixture.command('replyMode', 'unexpectedChallenge');
        await expect(operation().status()).rejects.toMatchObject({ code: 'request' });
        await expect(operation().resolve()).rejects.toMatchObject({ code: 'request' });
        expect(await (await catalog.urlResultRedactions.loadFilter(binding, keys)).sanitize('UNEXPECTED_CHALLENGE_SECRET')).toBe(withheld);
        expect((await fixture.command('inspect')).effects).toBe(0);
    });

    it('fingerprints private endpoint query/path credentials without narrowing supported endpoint URLs', async () => {
        config = { ...config, endpoint: 'https://fixture.example.test/ENDPOINT_PATH?api_key=ENDPOINT_QUERY' };
        invocation = { ...invocation, configurationDigest: keys.configurationDigest({ operationId: invocation.operationId, serverKey: invocation.serverKey, tool: invocation.tool }, config) };
        serverIdentityDigest = controlledServerIdentityDigest(keys, invocation, config);
        await fixture.command('grant', true); await operation().prepare(true);
        await fixture.command('resultText', 'ENDPOINT_QUERY');
        expect(await operation().dispatch(admitted())).toEqual({ kind: 'completed', result: withheld });
        expect(await (await catalog.urlResultRedactions.loadFilter(binding, keys)).sanitize('ENDPOINT_PATH')).toBe(withheld);
    });
    it('checks the exact captured dispatch configuration before sending, while permitting rotated credentials for resolution', async () => {
        await operation().prepare(true); await fixture.command('grant', true);
        const before = await fixture.command('inspect');
        config = { ...config, endpoint: 'https://changed.example.test/mcp' };
        await expect(operation().dispatch(admitted())).rejects.toMatchObject({ code: 'admission' });
        await expect(operation().resolve()).rejects.toMatchObject({ code: 'admission' });
        const after = await fixture.command('inspect');
        expect(after.httpMethods).toEqual(before.httpMethods); expect(after.effects).toBe(0);
    });

    it('keeps recovery available after timeout changes while the full dispatch configuration remains fenced', async () => {
        await operation().prepare(true); await fixture.command('grant', true);
        config = { ...config, timeoutMs: 2000 };
        expect((await operation().status()).kind).toBe('status');
        await expect(operation().dispatch(admitted())).rejects.toMatchObject({ code: 'admission' });
        expect(await operation().resolve()).toEqual({ kind: 'not_applied' });
        expect((await fixture.command('inspect')).effects).toBe(0);
    });

});
