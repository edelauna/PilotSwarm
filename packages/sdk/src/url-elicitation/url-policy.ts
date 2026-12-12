import { isIP } from 'node:net';

export class AuthorizationUrlPolicyError extends Error {
    constructor(readonly code: 'url_policy_configuration' | 'unsafe_authorization_url') {
        super(`Authorization URL refused: ${code}`); this.name = 'AuthorizationUrlPolicyError';
    }
}
function dnsHost(value: string): boolean {
    return value.length > 0 && value.length <= 253 && /^[\x21-\x7e]+$/.test(value) &&
        !isIP(value) && value.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
}
class ValidatedUrl {
    readonly #href: string;
    readonly #original: string;
    constructor(readonly hostname: string, readonly serverKey: string, href: string, original: string) { this.#href = href; this.#original = original; Object.freeze(this); }
    /** Trusted encryption/authorized POST boundary only. Never put this value in a durable owner record. */
    withValue<T>(use: (href: string) => T): T { return use(this.#href); }
    /** Fingerprint discarded raw segments too, without exposing them through serialization. */
    withOriginalValue<T>(use: (href: string) => T): T { return use(this.#original); }
    toJSON(): never { throw new Error('authorization_material_not_serializable'); }
}
export type ValidatedAuthorizationUrl = ValidatedUrl;
export function isValidatedAuthorizationUrl(value: unknown): value is ValidatedAuthorizationUrl { return value instanceof ValidatedUrl; }

/** Initial-hop policy only. No destination is ever fetched by this validator. */
export class AuthorizationUrlPolicy {
    readonly #hosts: ReadonlySet<string>;
    constructor(readonly serverKey: string, allowedHosts: readonly string[]) {
        if (!/^[A-Za-z0-9_.-]{1,128}$/.test(serverKey) || !Array.isArray(allowedHosts) || allowedHosts.length < 1 || allowedHosts.length > 32 ||
            !allowedHosts.every(host => typeof host === 'string' && dnsHost(host))) throw new AuthorizationUrlPolicyError('url_policy_configuration');
        const canonical = allowedHosts.map(host => host.toLowerCase());
        if (new Set(canonical).size !== canonical.length) throw new AuthorizationUrlPolicyError('url_policy_configuration');
        // Reject numeric/obfuscated addresses that the URL parser canonicalizes into an IP literal.
        try {
            if (canonical.some(host => { const parsed = new URL(`https://${host}/`); return parsed.hostname !== host || isIP(parsed.hostname); })) throw new Error();
        } catch { throw new AuthorizationUrlPolicyError('url_policy_configuration'); }
        this.#hosts = new Set(canonical);
        Object.freeze(this);
    }
    validate(raw: string): ValidatedAuthorizationUrl {
        try {
            if (typeof raw !== 'string' || raw.length > 2048 || /[\u0000-\u0020\u007f-\u009f\u2028\u2029\\]|\p{Cf}/u.test(raw)) throw new Error();
            const authority = /^https:\/\/([^/?#]+)/i.exec(raw)?.[1];
            if (!authority || !/^[\x21-\x7e]+$/.test(authority) || /[%@\[\]]/.test(authority)) throw new Error();
            const hostPort = /^([^:]+)(?::([0-9]{1,5}))?$/.exec(authority);
            if (!hostPort || !dnsHost(hostPort[1]) || (hostPort[2] && Number(hostPort[2]) < 1)) throw new Error();
            const parsed = new URL(raw);
            if (parsed.protocol !== 'https:' || parsed.username || parsed.password || isIP(parsed.hostname) ||
                parsed.hostname !== hostPort[1].toLowerCase() || !this.#hosts.has(parsed.hostname)) throw new Error();
            // Compare and display the same ASCII canonical hostname; retain only this parsed href.
            return new ValidatedUrl(parsed.hostname, this.serverKey, parsed.href, raw);
        } catch { throw new AuthorizationUrlPolicyError('unsafe_authorization_url'); }
    }
}
