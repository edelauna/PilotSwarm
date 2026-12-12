import type { Pool, PoolClient } from 'pg';
import { UrlElicitationKeyring, UrlSecretError, validateSecretIdentity, validateSecretKey, validateSealedUrl,
    type SecretIdentity, type SecretKey, type StoredUrlSecret } from './secrets.js';
import { SecretChallenge } from './normalization.js';
import { AuthorizationUrlPolicy, type ValidatedAuthorizationUrl } from './url-policy.js';

/** Internal CMS boundary. No public transport operation returns ciphertext or accepts secret writes. */
export class UrlElicitationSecretStore {
    readonly #pool: Pool;
    readonly #schema: string;
    constructor(pool: Pool, schema: string) { this.#pool = pool; this.#schema = `"${schema.replace(/"/g, '""')}"`; }
    private async query(text: string, values: unknown[]): Promise<{ rows: Array<{ value: unknown }> }> {
        let expired = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let client: PoolClient;
        try {
            client = await Promise.race([
                this.#pool.connect().then(connection => {
                    if (expired) { connection.release(); throw new Error('secret_connection_deadline'); }
                    return connection;
                }),
                new Promise<never>((_, reject) => {
                    timer = setTimeout(() => { expired = true; reject(new Error('secret_connection_deadline')); }, 5_000);
                }),
            ]);
        } finally { if (timer) clearTimeout(timer); }
        const bounded = (sql: string, parameters: unknown[] = []) => {
            const query = { text: sql, values: parameters, query_timeout: 6_000 };
            return client.query(query);
        };
        try {
            await bounded("BEGIN; SET LOCAL statement_timeout = '5s'; SET LOCAL lock_timeout = '5s'");
            const result = await bounded(text, values);
            await bounded('COMMIT');
            client.release(); return result;
        } catch (error) {
            // Destroy the socket to roll back abandoned writes; do not leave a query queued after its deadline.
            client.release(error instanceof Error ? error : new Error('secret_query_failure'));
            throw error;
        }
    }
    private async call(method: 'put' | 'get' | 'close' | 'sweep', args: unknown[]): Promise<unknown> {
        try {
            const result = await this.query(`SELECT ${this.#schema}.cms_url_secret_${method}(${args.map((_, i) => `$${i + 1}`).join(',')}) AS value`, args);
            return result.rows[0]?.value;
        } catch (error) {
            if (error instanceof Error && error.message === 'URL_SECRET_CONFLICT') throw new UrlSecretError('secret_conflict');
            throw new UrlSecretError('secret_storage');
        }
    }
    private decode(value: unknown): StoredUrlSecret {
        try {
            const row = value as Record<string, unknown>;
            const identity = { sessionId: row.session_id, operationId: row.operation_id, serverKey: row.server_key,
                generation: Number(row.generation), elicitationId: row.elicitation_id, expiresAtMs: Number(row.expires_at_ms) } as SecretIdentity;
            validateSecretIdentity(identity);
            const envelope = row.envelope as StoredUrlSecret['envelope'];
            validateSealedUrl(envelope);
            return { identity, envelope };
        } catch { throw new UrlSecretError('secret_unavailable'); }
    }
    async persist(identity: SecretIdentity, url: ValidatedAuthorizationUrl, keys: UrlElicitationKeyring, requiredIds: readonly string[] = [identity.elicitationId]): Promise<void> {
        validateSecretIdentity(identity);
        identity = { sessionId: identity.sessionId, operationId: identity.operationId, serverKey: identity.serverKey,
            generation: identity.generation, elicitationId: identity.elicitationId, expiresAtMs: identity.expiresAtMs };
        validateSecretIdentity(identity);
        if (!Array.isArray(requiredIds) || requiredIds.length < 1 || requiredIds.length > 2 || new Set(requiredIds).size !== requiredIds.length ||
            !requiredIds.every(id => /^[A-Za-z0-9_.:-]{1,128}$/.test(id)) || !requiredIds.includes(identity.elicitationId)) throw new UrlSecretError('secret_identity');
        const envelope = keys.seal(identity, url);
        const stored = this.decode(await this.call('put', [JSON.stringify(identity), JSON.stringify(envelope), JSON.stringify([...requiredIds].sort())]));
        if (stored.identity.expiresAtMs !== identity.expiresAtMs) throw new UrlSecretError('secret_conflict');
        // Write-once URL binding: retries may rotate encryption nonces, never replace a challenge.
        const original = keys.open(identity, stored.envelope);
        if (!url.withValue(href => href === original)) throw new UrlSecretError('secret_conflict');
    }
    /** All URLs are policy-validated and durably encrypted before any public reference is returned. */
    async persistChallenge(
        binding: Omit<SecretIdentity, 'elicitationId'>, challenge: SecretChallenge, policy: AuthorizationUrlPolicy,
        keys: UrlElicitationKeyring, persistedIds: readonly string[] | null,
    ): Promise<Array<{ elicitationId: string; hostname: string }>> {
        if (!(challenge instanceof SecretChallenge) || policy.serverKey !== binding.serverKey ||
            challenge.elicitationIds.length < 1 || challenge.elicitationIds.length > 2 ||
            new Set(challenge.elicitationIds).size !== challenge.elicitationIds.length ||
            (persistedIds !== null && (!Array.isArray(persistedIds) || new Set(persistedIds).size !== persistedIds.length || persistedIds.length !== challenge.elicitationIds.length ||
                !persistedIds.every(id => challenge.elicitationIds.includes(id))))) throw new UrlSecretError('secret_conflict');
        let references: Array<{ elicitationId: string; hostname: string }> = [];
        await challenge.encryptWith(async urls => {
            const validated = urls.map(item => ({ elicitationId: item.elicitationId, url: policy.validate(item.url) }));
            const writes = await Promise.allSettled(validated.map(item => this.persist({ ...binding, elicitationId: item.elicitationId }, item.url, keys, challenge.elicitationIds)));
            const failed = writes.find(result => result.status === 'rejected');
            if (failed?.status === 'rejected') throw failed.reason;
            references = validated.map(item => ({ elicitationId: item.elicitationId, hostname: item.url.hostname }));
        });
        return references;
    }
    async getEncrypted(key: SecretKey): Promise<StoredUrlSecret | null> {
        validateSecretKey(key);
        key = { sessionId: key.sessionId, operationId: key.operationId, serverKey: key.serverKey, generation: key.generation, elicitationId: key.elicitationId };
        validateSecretKey(key);
        const value = await this.call('get', [JSON.stringify(key)]);
        return value ? this.decode(value) : null;
    }
    async closeOperation(sessionId: string, operationId: string): Promise<void> {
        validateSecretKey({ sessionId, operationId, serverKey: 'validation', generation: 1, elicitationId: 'validation' });
        await this.call('close', [sessionId, operationId]);
    }
    async sweepExpired(limit = 1000): Promise<{ secrets: number; manifests: number; closures: number }> {
        if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new UrlSecretError('secret_identity');
        return await this.call('sweep', [limit]) as { secrets: number; manifests: number; closures: number };
    }
    toJSON(): never { throw new Error('internal_secret_store_not_serializable'); }
}
