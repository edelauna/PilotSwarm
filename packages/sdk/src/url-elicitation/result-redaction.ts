import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { UrlElicitationKeyring } from './secrets.js';
import { isValidatedAuthorizationUrl, type ValidatedAuthorizationUrl } from './url-policy.js';
import { isPublicOutcomeText, WITHHELD_COMPLETED_RESULT } from './outcome-safety.js';

export interface RedactionBinding { sessionId: string; operationId: string; serverKey: string; }
export interface RedactionManifest {
    version: 1; keyId: string; bindingDigest: string; withholdAll: boolean;
    markers: Array<{ bytes: number; digest: string }>;
}
export const MAX_REDACTION_MARKERS = 128;
export const MAX_REDACTION_LENGTHS = 32;
const MAX_EXTRACTION_BYTES = 128 * 1024;
/** Never put extracted plaintext in activity results or logs. */
export class RedactionMaterial {
    readonly #markers: readonly string[];
    readonly #overflow: boolean;
    constructor(markers: readonly string[], overflow = false) {
        let bytes = 0;
        const unique = new Set<string>();
        for (const marker of markers) {
            if (typeof marker !== 'string' || Buffer.from(marker).toString('utf8') !== marker) { overflow = true; break; }
            bytes += Buffer.byteLength(marker);
            if (bytes > MAX_EXTRACTION_BYTES) { overflow = true; break; }
            if (marker && Buffer.byteLength(marker) <= 4096) unique.add(marker);
            if (unique.size > MAX_REDACTION_MARKERS) { overflow = true; break; }
        }
        this.#markers = overflow ? [] : [...unique]; this.#overflow = overflow; Object.freeze(this);
    }
    use<T>(consume: (markers: readonly string[], overflow: boolean) => T): T { return consume([...this.#markers], this.#overflow); }
    toJSON(): never { throw new Error('redaction_material_not_serializable'); }
}
/** Shared private collector; connection URLs do not borrow browser navigation permissions. */
function collectRedactionMaterial(
    hrefs: readonly string[], headers: Readonly<Record<string, string>>,
    correlation: { operationId: string; generation: number; serverKey: string } | null,
): RedactionMaterial {
    if (hrefs.length > 4 || Object.keys(headers).length > 128) return new RedactionMaterial([], true);
    const markers: string[] = [];
    let overflow = false, sourceBytes = 0;
    const add = (value: string) => {
        sourceBytes += Buffer.byteLength(value);
        if (sourceBytes > MAX_EXTRACTION_BYTES || markers.length > 4 * MAX_REDACTION_MARKERS) { overflow = true; return; }
        if (value) markers.push(value);
    };
    const encoded = (value: string) => {
        add(value);
        try { add(decodeURIComponent(value)); add(decodeURIComponent(value.replace(/\+/g, ' '))); } catch { overflow = true; }
    };
    const pairs = (raw: string) => {
        for (const part of raw.split('&')) {
            const at = part.indexOf('=');
            if (at < 0) { encoded(part); continue; }
            const key = part.slice(0, at), value = part.slice(at + 1);
            if (correlation && ((key === 'op' && value === correlation.operationId) || (key === 'gen' && value === String(correlation.generation)))) continue;
            encoded(value);
        }
    };
    for (const href of hrefs) {
        if (Buffer.byteLength(href) > MAX_EXTRACTION_BYTES) { overflow = true; break; }
        {
            add(href); const parsed = new URL(href);
            for (const segment of (/^https:\/\/[^/?#]+([^?#]*)/i.exec(href)?.[1] ?? parsed.pathname).split('/')) encoded(segment);
            const hashAt = href.indexOf('#'), queryAt = href.indexOf('?');
            if (queryAt >= 0 && (hashAt < 0 || queryAt < hashAt)) pairs(href.slice(queryAt + 1, hashAt < 0 ? undefined : hashAt));
            if (hashAt >= 0) {
                const fragment = href.slice(hashAt + 1);
                encoded(fragment); pairs(fragment.replace(/^\?/, ''));
                for (const segment of fragment.split(/[/?&=]/)) encoded(segment);
            }
        }
        if (overflow) break;
    }
    for (const [name, value] of Object.entries(headers)) {
        if (typeof value !== 'string') { overflow = true; continue; }
        add(value); const trimmed = value.trim(); add(trimmed);
        const authHeader = ['authorization', 'proxy-authorization'].includes(name.toLowerCase());
        const credential = (authHeader ? /^\S+\s+(.+)$/ : /^(?:Bearer|Basic)\s+(.+)$/i).exec(trimmed);
        if (credential) add(credential[1]);
        if (name.toLowerCase() === 'cookie') for (const cookie of trimmed.split(';')) {
            const at = cookie.indexOf('=');
            if (at >= 0) {
                const content = cookie.slice(at + 1).trim(); encoded(content);
                if (content.startsWith('"') && content.endsWith('"')) encoded(content.slice(1, -1));
            }
        }
        if (overflow) break;
    }
    return new RedactionMaterial(markers, overflow);
}
/** Host validation must precede extraction, including challenges whose URLs will be discarded. */
export function extractRedactionMaterial(
    urls: readonly ValidatedAuthorizationUrl[], headers: Readonly<Record<string, string>>,
    correlation: { operationId: string; generation: number; serverKey: string },
): RedactionMaterial {
    if (urls.length > 2) return new RedactionMaterial([], true);
    if (urls.some(url => !isValidatedAuthorizationUrl(url) || url.serverKey !== correlation.serverKey)) throw new Error('redaction_url_not_validated');
    const hrefs = urls.flatMap(url => [url.withOriginalValue(value => value), url.withValue(value => value)]);
    return collectRedactionMaterial(hrefs, headers, correlation);
}
/** Process-private HTTPS MCP endpoint path/query credentials, separate from browser URL host policy. */
export function extractConnectionRedactionMaterial(endpoint: string, headers: Readonly<Record<string, string>>): RedactionMaterial {
    try {
        if (Buffer.byteLength(endpoint) > MAX_EXTRACTION_BYTES) return new RedactionMaterial([], true);
        const parsed = new URL(endpoint);
        if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash) throw new Error();
        return collectRedactionMaterial([endpoint, parsed.href], headers, null);
    } catch { throw new Error('redaction_connection_configuration'); }
}
export function validRedactionManifest(value: unknown): value is RedactionManifest {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const item = value as RedactionManifest;
    return Object.keys(item).sort().join(',') === 'bindingDigest,keyId,markers,version,withholdAll' && item.version === 1 && /^[a-f0-9]{64}$/.test(item.bindingDigest) &&
        typeof item.keyId === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(item.keyId) && typeof item.withholdAll === 'boolean' &&
        Array.isArray(item.markers) && item.markers.length <= MAX_REDACTION_MARKERS && item.markers.every(marker =>
            marker && Object.keys(marker).sort().join(',') === 'bytes,digest' && Number.isSafeInteger(marker.bytes) && marker.bytes > 0 && marker.bytes <= 4096 && /^[a-f0-9]{64}$/.test(marker.digest)) &&
        new Set(item.markers.map(marker => marker.bytes)).size <= MAX_REDACTION_LENGTHS;
}
/** Always retain the original key ID. Missing retained roots permanently force withholding. */
export function extendRedactionManifest(binding: RedactionBinding, prior: RedactionManifest | null, material: RedactionMaterial, keys: UrlElicitationKeyring): RedactionManifest {
    if (prior && !validRedactionManifest(prior)) throw new Error('invalid_redaction_manifest');
    const keyId = prior?.keyId ?? keys.redactionKeyId();
    const withheld = (): RedactionManifest => ({ version: 1, keyId, bindingDigest: prior?.bindingDigest ?? '0'.repeat(64), withholdAll: true, markers: [] });
    if (prior?.withholdAll) return withheld();
    let hash: (bytes: Uint8Array) => string;
    try { hash = keys.redactionHasher(binding, keyId); if (prior && prior.bindingDigest !== hash(Buffer.alloc(0))) return withheld(); } catch { return withheld(); }
    return material.use((values, overflow) => {
        if (overflow) return withheld();
        const union = new Map((prior?.markers ?? []).map(marker => [`${marker.bytes}:${marker.digest}`, { ...marker }]));
        for (const value of values) {
            const bytes = Buffer.byteLength(value), digest = hash(Buffer.from(value));
            union.set(`${bytes}:${digest}`, { bytes, digest });
        }
        if (union.size > MAX_REDACTION_MARKERS || new Set([...union.values()].map(marker => marker.bytes)).size > MAX_REDACTION_LENGTHS) return withheld();
        return { version: 1, keyId, bindingDigest: hash(Buffer.alloc(0)), withholdAll: false, markers: [...union.values()].sort((a, b) => a.bytes - b.bytes || a.digest.localeCompare(b.digest)) };
    });
}
/** Async filtering stays private and yields even for a maximum-sized, non-matching result. */
export class ResultRedactionFilter {
    readonly #binding: RedactionBinding;
    readonly #hash: ((bytes: Uint8Array) => string) | null;
    readonly #byLength = new Map<number, Set<string>>();
    constructor(binding: RedactionBinding, manifest: RedactionManifest | null, keys: UrlElicitationKeyring) {
        this.#binding = Object.freeze({ sessionId: binding.sessionId, operationId: binding.operationId, serverKey: binding.serverKey });
        let hash = null;
        if (validRedactionManifest(manifest) && !manifest.withholdAll) {
            try { hash = keys.redactionHasher(binding, manifest.keyId); if (manifest.bindingDigest !== hash(Buffer.alloc(0))) hash = null; } catch { /* Missing keys never expose text. */ }
            for (const marker of manifest.markers) {
                if (!this.#byLength.has(marker.bytes)) this.#byLength.set(marker.bytes, new Set());
                this.#byLength.get(marker.bytes)!.add(marker.digest);
            }
        }
        this.#hash = hash; Object.freeze(this);
    }
    matchesOperation(expected: { operationId: string; serverKey: string }): boolean {
        return expected.operationId === this.#binding.operationId && expected.serverKey === this.#binding.serverKey;
    }
    async sanitize(value: unknown): Promise<string> {
        if (!isPublicOutcomeText(value) || !this.#hash) return WITHHELD_COMPLETED_RESULT;
        const bytes = Buffer.from(value); let windows = 0;
        for (const [length, digests] of this.#byLength) {
            for (let offset = 0; offset + length <= bytes.length; offset++) {
                if (++windows % 1024 === 0) await yieldToEventLoop();
                if (digests.has(this.#hash(bytes.subarray(offset, offset + length)))) return WITHHELD_COMPLETED_RESULT;
            }
        }
        return value;
    }
    toJSON(): never { throw new Error('redaction_filter_not_serializable'); }
}
