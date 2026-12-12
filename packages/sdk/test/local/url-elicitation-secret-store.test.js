import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { useSuiteEnv } from '../helpers/local-env.js';
import { createCatalog } from '../helpers/cms-helpers.js';
import { UrlElicitationKeyring } from '../../src/url-elicitation/secrets.ts';
import { SecretChallenge } from '../../src/url-elicitation/normalization.ts';
import { AuthorizationUrlPolicy } from '../../src/url-elicitation/url-policy.ts';
const getEnv = useSuiteEnv(import.meta.url);
const keys = new UrlElicitationKeyring('fixture-key', { 'fixture-key': Buffer.alloc(32, 9).toString('base64') });
const policy = new AuthorizationUrlPolicy('fixture', ['auth.example.test']);
const rawUrl = 'https://auth.example.test/authorize?token=AUTH_URL_CANARY';
let catalog, pool, schema, env;
const id = number => ({ sessionId: 'synthetic-session', operationId: number.toString(16).padStart(64, '0'), serverKey: 'fixture', generation: 1, elicitationId: 'auth-1', expiresAtMs: Date.now() + 60_000 });
describe('encrypted URL storage in real PostgreSQL', () => {
    beforeEach(async () => {
        env = await getEnv(); catalog = await createCatalog(env); schema = `"${env.cmsSchema}"`;
        pool = new pg.Pool({ connectionString: env.store, max: 2 });
    });
    afterEach(async () => { await catalog?.close(); await pool?.end(); });
    it('persists only ciphertext before exposure and survives a fresh catalog instance', async () => {
        const identity = id(1);
        await catalog.urlElicitationSecrets.persist(identity, policy.validate(rawUrl), keys);
        const dump = JSON.stringify((await pool.query(`SELECT to_jsonb(t) FROM ${schema}.url_elicitation_secrets t`)).rows);
        expect(dump).not.toContain('AUTH_URL_CANARY'); expect(dump).not.toContain('https://');
        const old = catalog; catalog = await createCatalog(env); await old.close();
        const stored = await catalog.urlElicitationSecrets.getEncrypted(identity);
        expect(keys.open(stored.identity, stored.envelope)).toBe(rawUrl);
        expect(stored.identity.expiresAtMs).toBe(identity.expiresAtMs);
    });
    it('retains write-once URL/deadline binding on retry and rejects conflicting recovery', async () => {
        const identity = id(2), store = catalog.urlElicitationSecrets;
        await store.persist(identity, policy.validate(rawUrl), keys);
        await store.persist(identity, policy.validate(rawUrl), keys);
        await expect(store.persist(identity, policy.validate(rawUrl + '-changed'), keys)).rejects.toMatchObject({ code: 'secret_conflict' });
        await expect(store.persist({ ...identity, expiresAtMs: identity.expiresAtMs + 1 }, policy.validate(rawUrl), keys)).rejects.toMatchObject({ code: 'secret_conflict' });
        const stored = await store.getEncrypted(identity);
        expect(keys.open(stored.identity, stored.envelope)).toBe(rawUrl);
    });
    it('terminal cleanup races with a late writer safely, is idempotent, and prevents reinsertion', async () => {
        const identity = id(3), store = catalog.urlElicitationSecrets;
        await Promise.allSettled([store.persist(identity, policy.validate(rawUrl), keys), store.closeOperation(identity.sessionId, identity.operationId)]);
        await store.closeOperation(identity.sessionId, identity.operationId);
        expect(await store.getEncrypted(identity)).toBe(null);
        await expect(store.persist(identity, policy.validate(rawUrl), keys)).rejects.toMatchObject({ code: 'secret_storage' });
        expect(await store.getEncrypted(identity)).toBe(null);
    });
    it('expires reads and sweeps independently of any session row or retention schedule', async () => {
        const identity = id(4), store = catalog.urlElicitationSecrets;
        await store.persist(identity, policy.validate(rawUrl), keys);
        await pool.query(`UPDATE ${schema}.url_elicitation_secrets SET expires_at_ms=0 WHERE operation_id=$1`, [identity.operationId]);
        expect(await store.getEncrypted(identity)).toBe(null);
        expect((await store.sweepExpired(1)).secrets).toBe(1);
        const count = (await pool.query(`SELECT count(*) FROM ${schema}.url_elicitation_secrets WHERE operation_id=$1`, [identity.operationId])).rows[0].count;
        expect(count).toBe('0');
        await expect(store.sweepExpired(1001)).rejects.toMatchObject({ code: 'secret_identity' });
    });
    it('persists the complete required set before returning safe references and refuses changed recovery even before owner publication', async () => {
        const identity = id(6), store = catalog.urlElicitationSecrets;
        const { elicitationId, ...binding } = identity;
        const challenge = new SecretChallenge([{ elicitationId: 'auth-1', url: rawUrl }, { elicitationId: 'auth-2', url: rawUrl + '&second=1' }]);
        const refs = await store.persistChallenge(binding, challenge, policy, keys, null);
        expect(refs).toEqual([{ elicitationId: 'auth-1', hostname: 'auth.example.test' }, { elicitationId: 'auth-2', hostname: 'auth.example.test' }]);
        expect(JSON.stringify(refs)).not.toContain('AUTH_URL_CANARY');
        // A crash before owner publication leaves a manifest, so null persistedIds cannot shrink the gate.
        const changed = new SecretChallenge([{ elicitationId: 'auth-1', url: rawUrl }]);
        await expect(store.persistChallenge(binding, changed, policy, keys, null)).rejects.toMatchObject({ code: 'secret_conflict' });
        await expect(store.persistChallenge(binding, challenge, policy, keys, ['auth-1', 'auth-1'])).rejects.toMatchObject({ code: 'secret_conflict' });
        await store.persistChallenge(binding, challenge, policy, keys, ['auth-2', 'auth-1']);
    });
    it('validates all hosts before writing any secret or required-set manifest', async () => {
        const identity = id(7), { elicitationId, ...binding } = identity;
        const unsafe = new SecretChallenge([{ elicitationId: 'auth-1', url: rawUrl }, { elicitationId: 'auth-2', url: 'http://unsafe.example.test/' }]);
        await expect(catalog.urlElicitationSecrets.persistChallenge(binding, unsafe, policy, keys, null)).rejects.toMatchObject({ code: 'unsafe_authorization_url' });
        expect((await pool.query(`SELECT count(*) FROM ${schema}.url_elicitation_secrets`)).rows[0].count).toBe('0');
        expect((await pool.query(`SELECT count(*) FROM ${schema}.url_elicitation_secret_manifests`)).rows[0].count).toBe('0');
    });
    it('a blocked write times out and cannot apply later after the lock is released', async () => {
        const identity = id(8), store = catalog.urlElicitationSecrets;
        const locker = await pool.connect();
        try {
            await locker.query('BEGIN');
            await locker.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ['url-secret:' + identity.sessionId + ':' + identity.operationId]);
            await expect(store.persist(identity, policy.validate(rawUrl), keys)).rejects.toMatchObject({ code: 'secret_storage' });
            await locker.query('ROLLBACK');
            expect(await store.getEncrypted(identity)).toBe(null);
            expect((await pool.query(`SELECT count(*) FROM ${schema}.url_elicitation_secret_manifests`)).rows[0].count).toBe('0');
        } finally { await locker.query('ROLLBACK').catch(() => {}); locker.release(); }
    }, 15_000);
    it('stored identity tampering cannot decrypt and missing generations/IDs cannot read another challenge', async () => {
        const identity = id(5), store = catalog.urlElicitationSecrets;
        await store.persist(identity, policy.validate(rawUrl), keys);
        expect(await store.getEncrypted({ ...identity, generation: 2 })).toBe(null);
        expect(await store.getEncrypted({ ...identity, elicitationId: 'other' })).toBe(null);
        await pool.query(`UPDATE ${schema}.url_elicitation_secrets SET expires_at_ms=expires_at_ms+1 WHERE operation_id=$1`, [identity.operationId]);
        const stored = await store.getEncrypted(identity);
        expect(() => keys.open(stored.identity, stored.envelope)).toThrow('secret_unavailable');
    });
});
