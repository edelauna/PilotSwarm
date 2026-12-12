import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { isValidatedAuthorizationUrl, type ValidatedAuthorizationUrl } from './url-policy.js';

export const MAX_AUTHORIZATION_TTL_MS = 20 * 60_000;
export class UrlSecretError extends Error {
    constructor(readonly code: 'secret_configuration' | 'secret_identity' | 'secret_expired' | 'secret_unavailable' | 'secret_conflict' | 'secret_storage') {
        super(`Authorization material unavailable: ${code}`); this.name = 'UrlSecretError';
    }
}
export interface SecretIdentity {
    sessionId: string;
    operationId: string;
    serverKey: string;
    generation: number;
    elicitationId: string;
    expiresAtMs: number;
}
export type SecretKey = Omit<SecretIdentity, 'expiresAtMs'>;
export interface SealedUrl {
    version: 1;
    keyId: string;
    nonce: string;
    ciphertext: string;
    tag: string;
}
export interface StoredUrlSecret { identity: SecretIdentity; envelope: SealedUrl; }
export function validateSecretKey(identity: SecretKey): void {
    if (!identity || Object.keys(identity).some(key => !['sessionId', 'operationId', 'serverKey', 'generation', 'elicitationId', 'expiresAtMs'].includes(key)) || typeof identity.sessionId !== 'string' || !identity.sessionId.length || Buffer.byteLength(identity.sessionId) > 1024 ||
        (typeof identity.operationId !== 'string' || !/^[a-f0-9]{64}$/.test(identity.operationId)) || (typeof identity.serverKey !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(identity.serverKey)) ||
        !Number.isSafeInteger(identity.generation) || identity.generation < 1 || (typeof identity.elicitationId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(identity.elicitationId))) throw new UrlSecretError('secret_identity');
}
export function validateSecretIdentity(identity: SecretIdentity): void {
    validateSecretKey(identity);
    if (!Number.isSafeInteger(identity.expiresAtMs) || identity.expiresAtMs < 1) throw new UrlSecretError('secret_identity');
}
function base64(value: unknown, bytes?: number): Buffer {
    if (typeof value !== 'string' || value.length > 8192) throw new UrlSecretError('secret_unavailable');
    const decoded = Buffer.from(value, 'base64');
    if (decoded.toString('base64') !== value || (bytes !== undefined && decoded.length !== bytes)) throw new UrlSecretError('secret_unavailable');
    return decoded;
}
export function validateSealedUrl(value: SealedUrl): void {
    if (!value || value.version !== 1 || !/^[A-Za-z0-9_.-]{1,64}$/.test(value.keyId) ||
        Object.keys(value).sort().join(',') !== 'ciphertext,keyId,nonce,tag,version') throw new UrlSecretError('secret_unavailable');
    base64(value.nonce, 12); base64(value.tag, 16);
    const bytes = base64(value.ciphertext);
    if (!bytes.length || bytes.length > 4096) throw new UrlSecretError('secret_unavailable');
}
function aad(identity: SecretIdentity): Buffer {
    return Buffer.from(JSON.stringify(['pilotswarm/url-secret/v1', identity.sessionId, identity.operationId, identity.serverKey,
        identity.generation, identity.elicitationId, identity.expiresAtMs]));
}
function canonicalArguments(value: unknown, omitUnsetProperties = false): string {
    let nodes = 0;
    const seen = new Set<object>();
    function visit(item: unknown, depth: number): unknown {
        if (++nodes > 4096 || depth > 32) throw new UrlSecretError('secret_identity');
        if (item === null || typeof item === 'string' || typeof item === 'boolean') return item;
        if (typeof item === 'number' && Number.isFinite(item)) return item;
        if (!item || typeof item !== 'object' || seen.has(item)) throw new UrlSecretError('secret_identity');
        if (!Array.isArray(item) && ![Object.prototype, null].includes(Object.getPrototypeOf(item))) throw new UrlSecretError('secret_identity');
        seen.add(item);
        const result = Array.isArray(item) ? item.map(child => visit(child, depth + 1)) : Object.fromEntries(Object.keys(item).filter(key => !omitUnsetProperties || (item as Record<string, unknown>)[key] !== undefined).sort().map(key => [key, visit((item as Record<string, unknown>)[key], depth + 1)]));
        seen.delete(item); return result;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new UrlSecretError('secret_identity');
    const text = JSON.stringify(visit(value, 0));
    if (Buffer.byteLength(text) > 64 * 1024) throw new UrlSecretError('secret_identity');
    return text;
}
export interface ArgumentBinding { operationId: string; serverKey: string; tool: string; }
/** Process-private key material shared by worker and portal deployments, never SerializableSessionConfig. */
export class UrlElicitationKeyring {
    readonly #keys = new Map<string, Buffer>();
    readonly #activeKeyId: string;
    constructor(activeKeyId: string, keys: Readonly<Record<string, string>>) {
        try {
            const entries = Object.entries(keys);
            if (entries.length < 1 || entries.length > 8 || !/^[A-Za-z0-9_.-]{1,64}$/.test(activeKeyId)) throw new Error();
            for (const [id, encoded] of entries) {
                if (!/^[A-Za-z0-9_.-]{1,64}$/.test(id)) throw new Error();
                this.#keys.set(id, base64(encoded, 32));
            }
            if (!this.#keys.has(activeKeyId)) throw new Error();
            this.#activeKeyId = activeKeyId;
        } catch { throw new UrlSecretError('secret_configuration'); }
        Object.freeze(this);
    }
    private derive(id: string, purpose: 'encryption' | 'arguments' | 'configuration' | 'redaction'): Buffer {
        const root = this.#keys.get(id);
        if (!root) throw new UrlSecretError('secret_unavailable');
        return Buffer.from(hkdfSync('sha256', root, 'pilotswarm/url-elicitation/v1', purpose, 32));
    }
    seal(identity: SecretIdentity, url: ValidatedAuthorizationUrl, now = Date.now()): SealedUrl {
        validateSecretIdentity(identity);
        if (!Number.isSafeInteger(now) || identity.expiresAtMs <= now || identity.expiresAtMs - now > MAX_AUTHORIZATION_TTL_MS) throw new UrlSecretError('secret_expired');
        if (!isValidatedAuthorizationUrl(url) || url.serverKey !== identity.serverKey) throw new UrlSecretError('secret_identity');
        return url.withValue(href => {
            if (Buffer.byteLength(href) > 4096) throw new UrlSecretError('secret_identity');
            const nonce = randomBytes(12);
            const cipher = createCipheriv('aes-256-gcm', this.derive(this.#activeKeyId, 'encryption'), nonce);
            cipher.setAAD(aad(identity));
            const ciphertext = Buffer.concat([cipher.update(href, 'utf8'), cipher.final()]);
            return { version: 1, keyId: this.#activeKeyId, nonce: nonce.toString('base64'), ciphertext: ciphertext.toString('base64'), tag: cipher.getAuthTag().toString('base64') };
        });
    }
    open(identity: SecretIdentity, sealed: SealedUrl, now = Date.now()): string {
        validateSecretIdentity(identity);
        if (!Number.isSafeInteger(now) || now >= identity.expiresAtMs) throw new UrlSecretError('secret_expired');
        try {
            validateSealedUrl(sealed);
            const decipher = createDecipheriv('aes-256-gcm', this.derive(sealed.keyId, 'encryption'), base64(sealed.nonce, 12));
            decipher.setAAD(aad(identity)); decipher.setAuthTag(base64(sealed.tag, 16));
            return Buffer.concat([decipher.update(base64(sealed.ciphertext)), decipher.final()]).toString('utf8');
        } catch { throw new UrlSecretError('secret_unavailable'); }
    }
    /** Internal result-filter boundary; the returned closure never exposes root or derived key bytes. */
    redactionHasher(binding: { sessionId: string; operationId: string; serverKey: string }, keyId: string = this.#activeKeyId): (bytes: Uint8Array) => string {
        validateSecretKey({ ...binding, generation: 1, elicitationId: 'redaction' });
        const key = this.derive(keyId, 'redaction');
        const prefix = JSON.stringify(['pilotswarm/redaction/v1', binding.sessionId, binding.operationId, binding.serverKey]);
        return bytes => createHmac('sha256', key).update(prefix).update(bytes).digest('hex');
    }
    redactionKeyId(): string { return this.#activeKeyId; }
    argumentsDigest(binding: ArgumentBinding, args: Record<string, unknown>): string {
        return this.digest(this.#activeKeyId, binding, args);
    }
    matchesArguments(expected: string, binding: ArgumentBinding, args: Record<string, unknown>): boolean {
        if (!/^[a-f0-9]{64}$/.test(expected)) return false;
        return [...this.#keys.keys()].some(id => timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(this.digest(id, binding, args), 'hex')));
    }
    configurationDigest(binding: ArgumentBinding, config: Record<string, unknown>): string {
        return this.digest(this.#activeKeyId, binding, config, 'configuration');
    }
    matchesConfiguration(expected: string, binding: ArgumentBinding, config: Record<string, unknown>): boolean {
        if (!/^[a-f0-9]{64}$/.test(expected)) return false;
        return [...this.#keys.keys()].some(id => timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(this.digest(id, binding, config, 'configuration'), 'hex')));
    }
    private digest(keyId: string, binding: ArgumentBinding, args: Record<string, unknown>, purpose: 'arguments' | 'configuration' = 'arguments'): string {
        if (!/^[a-f0-9]{64}$/.test(binding.operationId) || !/^[A-Za-z0-9_.-]{1,128}$/.test(binding.serverKey) || !/^[A-Za-z0-9_.-]{1,128}$/.test(binding.tool)) throw new UrlSecretError('secret_identity');
        return createHmac('sha256', this.derive(keyId, purpose)).update(JSON.stringify([
            `pilotswarm/${purpose}/v1`, binding.operationId, binding.serverKey, binding.tool, canonicalArguments(args, purpose === 'configuration'),
        ])).digest('hex');
    }
    toJSON(): never { throw new Error('secret_keyring_not_serializable'); }
}
export function readUrlElicitationKeyring(env: Readonly<Record<string, string | undefined>> = process.env): UrlElicitationKeyring {
    try {
        const value = env.PILOTSWARM_URL_ELICITATION_KEYS;
        if (!value || value.length > 4096) throw new Error();
        const parsed = JSON.parse(value);
        return new UrlElicitationKeyring(parsed.activeKeyId, parsed.keys);
    } catch { throw new UrlSecretError('secret_configuration'); }
}
