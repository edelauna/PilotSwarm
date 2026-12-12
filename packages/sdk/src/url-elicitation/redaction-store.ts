import type { Pool } from 'pg';
import { boundedPrivateCmsQuery } from './private-cms-query.js';
import { validateSecretKey, UrlElicitationKeyring, UrlSecretError } from './secrets.js';
import { RedactionMaterial, ResultRedactionFilter, extendRedactionManifest, validRedactionManifest, type RedactionBinding, type RedactionManifest } from './result-redaction.js';
/** Internal CMS API only: never return markers through public session operations. */
export class ResultRedactionStore {
    readonly #pool: Pool;
    readonly #schema: string;
    constructor(pool: Pool, schema: string) { this.#pool = pool; this.#schema = `"${schema.replace(/"/g, '""')}"`; }
    private identity(binding: RedactionBinding): RedactionBinding {
        const copy = { sessionId: binding.sessionId, operationId: binding.operationId, serverKey: binding.serverKey };
        validateSecretKey({ ...copy, generation: 1, elicitationId: 'redaction' }); return copy;
    }
    private async call(method: 'append' | 'get' | 'close' | 'keys', args: unknown[]): Promise<unknown> {
        try {
            const result = await boundedPrivateCmsQuery(this.#pool, `SELECT ${this.#schema}.cms_url_redaction_${method}(${args.map((_, i) => `$${i + 1}`).join(',')}) AS value`, args);
            return result.rows[0]?.value;
        } catch (error) {
            if (error instanceof Error && ['REDACTION_CLOSED', 'REDACTION_SESSION_CLOSED', 'REDACTION_CONFLICT'].includes(error.message)) throw new UrlSecretError('secret_conflict');
            throw new UrlSecretError('secret_storage');
        }
    }
    private decode(row: unknown, binding: RedactionBinding): { closed: boolean; manifest: RedactionManifest | null } | null {
        if (row == null) return null;
        const item = row as Record<string, unknown>;
        if (item.session_id !== binding.sessionId || item.operation_id !== binding.operationId || item.server_key !== binding.serverKey ||
            typeof item.closed !== 'boolean' || (item.closed ? item.manifest !== null : !validRedactionManifest(item.manifest))) throw new UrlSecretError('secret_unavailable');
        return { closed: item.closed, manifest: item.closed ? null : item.manifest as RedactionManifest };
    }
    /** Initial is permitted only before owner publication; recovered missing rows are permanently withholding. */
    async append(binding: RedactionBinding, material: RedactionMaterial, keys: UrlElicitationKeyring, initial = false): Promise<ResultRedactionFilter> {
        binding = this.identity(binding);
        if (!(material instanceof RedactionMaterial) || typeof initial !== 'boolean') throw new UrlSecretError('secret_identity');
        let prior = this.decode(await this.call('get', [JSON.stringify(binding)]), binding);
        for (let retry = 0; retry < 3; retry++) {
            if (prior?.closed) throw new UrlSecretError('secret_conflict');
            const manifest = extendRedactionManifest(binding, prior?.manifest ?? null, material, keys);
            const stored = this.decode(await this.call('append', [JSON.stringify(binding), JSON.stringify(manifest), initial]), binding);
            if (!stored || stored.closed || !stored.manifest) throw new UrlSecretError('secret_unavailable');
            if (stored.manifest.keyId === manifest.keyId) return new ResultRedactionFilter(binding, stored.manifest, keys);
            prior = stored; // A concurrent initializer picked a retained key; recompute with that original key.
        }
        throw new UrlSecretError('secret_conflict');
    }
    /** DB errors remain errors. A genuinely missing/closed row produces a withholding filter. */
    async loadFilter(binding: RedactionBinding, keys: UrlElicitationKeyring): Promise<ResultRedactionFilter> {
        binding = this.identity(binding);
        const row = this.decode(await this.call('get', [JSON.stringify(binding)]), binding);
        return new ResultRedactionFilter(binding, row?.manifest ?? null, keys);
    }
    /** Caller must persist the known sanitized outcome first. Stop with an unknown effect must not call this. */
    async closeAfterOutcome(binding: RedactionBinding): Promise<void> {
        binding = this.identity(binding); await this.call('close', [JSON.stringify(binding)]);
    }
    async keyIdsInUse(): Promise<readonly string[]> {
        const value = await this.call('keys', []);
        if (!Array.isArray(value) || !value.every(id => typeof id === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(id))) throw new UrlSecretError('secret_unavailable');
        return value;
    }
    toJSON(): never { throw new Error('internal_redaction_store_not_serializable'); }
}
