import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { useSuiteEnv } from '../helpers/local-env.js';
import { createCatalog } from '../helpers/cms-helpers.js';
import { UrlElicitationKeyring } from '../../src/url-elicitation/secrets.ts';
import { SecretChallenge } from '../../src/url-elicitation/normalization.ts';
import { RedactionMaterial, extractRedactionMaterial } from '../../src/url-elicitation/result-redaction.ts';
import { AuthorizationUrlPolicy } from '../../src/url-elicitation/url-policy.ts';
import { WITHHELD_COMPLETED_RESULT as withheld } from '../../src/url-elicitation/outcome-safety.ts';
const getEnv = useSuiteEnv(import.meta.url);
const root = Buffer.alloc(32, 23).toString('base64'), freshRoot = Buffer.alloc(32, 24).toString('base64');
const keys = new UrlElicitationKeyring('old', { old: root });
const policy = new AuthorizationUrlPolicy('fixture', ['auth.example.test']);
const id = n => ({ sessionId: 'redaction-session', operationId: n.toString(16).padStart(64, '0'), serverKey: 'fixture' });
let env, catalog, pool, schema;
const material = (...markers) => new RedactionMaterial(markers);
const store = () => catalog.urlResultRedactions;
describe('private result fingerprint manifests over PostgreSQL', () => {
    beforeEach(async () => {
        env = await getEnv(); catalog = await createCatalog(env); schema = `"${env.cmsSchema}"`;
        pool = new pg.Pool({ connectionString: env.store, max: 4 });
        await catalog.createSession(id(1).sessionId, { owner: { provider: 'test', subject: 'owner' } });
    });
    afterEach(async () => { await catalog?.close(); await pool?.end(); });
    it('retains only one-way markers through URL expiry and a fresh catalog without extending URL access', async () => {
        const binding = id(1), url = policy.validate('https://auth.example.test/callback?token=EXPIRED_TOKEN');
        const expiresAtMs = Date.now() + 500;
        await store().append(binding, extractRedactionMaterial([url], { Authorization: 'Bearer ORIGINAL_TOKEN' }, { ...binding, generation: 1 }), keys, true);
        await catalog.urlElicitationSecrets.persistChallenge({ ...binding, generation: 1, expiresAtMs }, new SecretChallenge([{ elicitationId: 'auth-1', url: url.withValue(value => value) }]), policy, keys, null);
        await new Promise(resolve => setTimeout(resolve, Math.max(0, expiresAtMs - Date.now()) + 30));
        await catalog.urlElicitationSecrets.sweepExpired();
        expect(await catalog.urlElicitationSecrets.getEncrypted({ ...binding, generation: 1, elicitationId: 'auth-1' })).toBeNull();
        const old = catalog; catalog = await createCatalog(env); await old.close();
        const filter = await store().loadFilter(binding, keys);
        expect(await filter.sanitize('prefix EXPIRED_TOKEN suffix')).toBe(withheld);
        expect(await filter.sanitize('Receipt R-4567')).toBe('Receipt R-4567');
        const { stdout } = await promisify(execFile)(process.execPath, [fileURLToPath(new URL('../helpers/url-redaction-reader.mjs', import.meta.url)), env.cmsSchema, JSON.stringify(binding)], { timeout: 10_000 });
        expect(JSON.parse(stdout)).toEqual({ reflected: withheld, receipt: 'Receipt R-4567' });
        const dump = JSON.stringify((await pool.query(`SELECT to_jsonb(t) FROM ${schema}.url_result_redactions t`)).rows);
        expect(dump).not.toMatch(/EXPIRED_TOKEN|ORIGINAL_TOKEN|https:/);
        expect((await pool.query(`SELECT count(*) FROM ${schema}.url_elicitation_secrets`)).rows[0].count).toBe('0');
    });
    it('serializes concurrent append-only unions and retains old and newly rotated credentials', async () => {
        const binding = id(2);
        await store().append(binding, material('ORIGINAL_TOKEN'), keys, true);
        await Promise.all(Array.from({ length: 12 }, (_, i) => store().append(binding, material(`ROTATED_TOKEN_${i}`), keys)));
        const filter = await store().loadFilter(binding, keys);
        for (const marker of ['ORIGINAL_TOKEN', ...Array.from({ length: 12 }, (_, i) => `ROTATED_TOKEN_${i}`)]) expect(await filter.sanitize(marker)).toBe(withheld);
        const retained = new UrlElicitationKeyring('new', { old: root, new: freshRoot });
        await store().append(binding, material('LATEST_TOKEN'), retained);
        expect(await store().keyIdsInUse()).toEqual(['old']);
        expect((await pool.query(`SELECT manifest->>'keyId' AS key FROM ${schema}.url_result_redactions`)).rows[0].key).toBe('old');
        expect(await (await store().loadFilter(binding, retained)).sanitize('LATEST_TOKEN')).toBe(withheld);
    });
    it('persists missing-key and aggregate-overflow withholding without blocking effect-free recovery forever', async () => {
        const binding = id(3);
        await store().append(binding, material('OLD_SECRET'), keys, true);
        const lost = new UrlElicitationKeyring('new', { new: freshRoot });
        expect(await (await store().append(binding, material('NEW_SECRET'), lost)).sanitize('safe')).toBe(withheld);
        expect(await (await store().append(binding, material(), keys)).sanitize('safe')).toBe(withheld);
        const other = id(4);
        await store().append(other, material(...Array.from({ length: 100 }, (_, i) => `old-${i}`)), keys, true);
        expect(await (await store().append(other, material(...Array.from({ length: 100 }, (_, i) => `new-${i}`)), keys)).sanitize('safe')).toBe(withheld);
        expect(await store().keyIdsInUse()).toEqual([]);
    });
    it('distinguishes an empty initial row from a recovered missing row', async () => {
        const empty = await store().append(id(5), material(), keys, true);
        expect(await empty.sanitize('safe')).toBe('safe');
        expect(await (await store().loadFilter(id(6), keys)).sanitize('safe')).toBe(withheld);
        expect(await (await store().append(id(6), material(), keys)).sanitize('safe')).toBe(withheld);
        expect(await (await store().append(id(6), material(), keys, true)).sanitize('safe')).toBe(withheld);
    });
    it('keeps markers when URLs close for an unknown effect and prevents late writers after known-outcome cleanup', async () => {
        const binding = id(7);
        await store().append(binding, material('LATE_RESULT_SECRET'), keys, true);
        await catalog.urlElicitationSecrets.closeOperation(binding.sessionId, binding.operationId);
        expect(await (await store().append(binding, material('RECOVERY_TOKEN'), keys)).sanitize('LATE_RESULT_SECRET')).toBe(withheld);
        await store().closeAfterOutcome(binding);
        await expect(store().append(binding, material('LATE_WRITER'), keys, true)).rejects.toMatchObject({ code: 'secret_conflict' });
        expect(await (await store().loadFilter(binding, keys)).sanitize('safe')).toBe(withheld);
        expect((await pool.query(`SELECT manifest FROM ${schema}.url_result_redactions WHERE operation_id=$1`, [binding.operationId])).rows[0].manifest).toBeNull();
    });
    it('atomically erases unknown markers on hard delete, fences old operations, and permits a same-ID session restart', async () => {
        const binding = id(8);
        await store().append(binding, material('UNKNOWN_SECRET'), keys, true);
        await pool.query(`DELETE FROM ${schema}.sessions WHERE session_id=$1`, [binding.sessionId]);
        await expect(store().append(binding, material('LATE_WRITER'), keys)).rejects.toMatchObject({ code: 'secret_conflict' });
        await catalog.createSession(binding.sessionId, { isSystem: true, owner: { provider: 'test', subject: 'owner' } });
        await expect(store().append(binding, material('LATE_WRITER'), keys, true)).rejects.toMatchObject({ code: 'secret_conflict' });
        expect(await (await store().append(id(9), material('FRESH_TOKEN'), keys, true)).sanitize('receipt')).toBe('receipt');
        expect((await pool.query(`SELECT manifest FROM ${schema}.url_result_redactions WHERE operation_id=$1`, [binding.operationId])).rows[0].manifest).toBeNull();
    });
    it('soft deletion closes existing manifests and refuses initial creation without a live session row', async () => {
        await store().append(id(10), material('SOFT_DELETE_SECRET'), keys, true);
        await catalog.softDeleteSession(id(10).sessionId);
        expect(await (await store().loadFilter(id(10), keys)).sanitize('safe')).toBe(withheld);
        await expect(store().append(id(11), material(), keys, true)).rejects.toMatchObject({ code: 'secret_conflict' });
        await expect(store().append({ ...id(12), sessionId: 'absent' }, material(), keys, true)).rejects.toMatchObject({ code: 'secret_conflict' });
    });
    it('serializes close with queued appends and bounds blocked writes without later application', async () => {
        const binding = id(13); await store().append(binding, material('BEFORE_CLOSE'), keys, true);
        const results = await Promise.allSettled([store().closeAfterOutcome(binding), store().append(binding, material('RACING_SECRET'), keys)]);
        expect(results[0].status).toBe('fulfilled');
        expect(await (await store().loadFilter(binding, keys)).sanitize('safe')).toBe(withheld);
        const blocked = id(14), holder = await pool.connect();
        try {
            await holder.query('BEGIN');
            await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`url-secret:${blocked.sessionId}:${blocked.operationId}`]);
            await expect(store().append(blocked, material('MUST_NOT_PERSIST'), keys, true)).rejects.toMatchObject({ code: 'secret_storage' });
        } finally { await holder.query('ROLLBACK'); holder.release(); }
        expect((await pool.query(`SELECT count(*) FROM ${schema}.url_result_redactions WHERE operation_id=$1`, [blocked.operationId])).rows[0].count).toBe('0');
    }, 15_000);
    it('rejects secret-bearing or malformed private SQL manifests without persisting a row', async () => {
        const binding = id(15);
        for (const bad of [{}, { version: 1, keyId: 'old', bindingDigest: 'a'.repeat(64), withholdAll: false, markers: [], url: 'https://auth.test/SECRET_CANARY' },
            { version: 1, keyId: 'old', bindingDigest: 'a'.repeat(64), withholdAll: false, markers: [{ bytes: 1, digest: 'b'.repeat(64), secret: 'SECRET_CANARY' }] },
            { version: 1, keyId: 'old', bindingDigest: 'a'.repeat(64), withholdAll: false, markers: [{ bytes: null, digest: 'b'.repeat(64) }] }]) {
            await expect(pool.query(`SELECT ${schema}.cms_url_redaction_append($1,$2,TRUE)`, [JSON.stringify(binding), JSON.stringify(bad)])).rejects.toBeDefined();
        }
        expect((await pool.query(`SELECT count(*) FROM ${schema}.url_result_redactions WHERE operation_id=$1`, [binding.operationId])).rows[0].count).toBe('0');
    });

    it('merges an overflowing first initializer with a concurrent normal initializer without a false identity conflict', async () => {
        const binding = id(16);
        await Promise.all([store().append(binding, material('NORMAL_TOKEN'), keys, true),
            store().append(binding, material(...Array.from({ length: 129 }, (_, i) => `overflow-${i}`)), keys, true)]);
        expect(await (await store().loadFilter(binding, keys)).sanitize('safe')).toBe(withheld);
    });

});
