import { isPublicOutcomeText, WITHHELD_COMPLETED_RESULT } from './outcome-safety.js';
import { ElicitRequestURLParamsSchema } from '@modelcontextprotocol/sdk/types.js';
import { ControlledMcpClient, ControlledServerError } from './adapter.js';
import { CONTROLLED_CORRELATION_META, EphemeralUrlRequired, type ControlledInvocation, type ControlledReply } from './operation-contract.js';

export class InvalidControlledReply extends Error {
    readonly code = 'invalid_server_response';
    constructor() { super('Invalid controlled server response'); this.name = 'InvalidControlledReply'; }
}
export interface ChallengeUrl { readonly elicitationId: string; readonly url: string; }
/** Raw URL material cannot accidentally serialize into an activity result, log or status. */
export class SecretChallenge {
    readonly elicitationIds: readonly string[];
    readonly #urls: readonly ChallengeUrl[];
    constructor(urls: readonly ChallengeUrl[]) {
        this.#urls = structuredClone(urls);
        this.elicitationIds = Object.freeze(urls.map(item => item.elicitationId));
        Object.freeze(this);
    }
    async encryptWith(encrypt: (urls: readonly ChallengeUrl[]) => Promise<void>): Promise<void> {
        await encrypt(structuredClone(this.#urls));
    }
    toJSON(): never { throw new Error('authorization_material_not_serializable'); }
}
export type NormalizedControlledReply =
    | { kind: 'ready' }
    | { kind: 'not_applied' }
    | { kind: 'challenge'; challenge: SecretChallenge }
    | { kind: 'completed'; result: string }
    | { kind: 'status'; completedIds: readonly string[] };

function record(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new InvalidControlledReply();
    return value as Record<string, unknown>;
}
function identity(value: unknown, expected: ControlledInvocation): Record<string, unknown> {
    const data = record(value);
    if ((['serverKey', 'operationId', 'generation'] as const).some(key => data[key] !== expected[key])) throw new InvalidControlledReply();
    return data;
}
function id(value: unknown): value is string {
    return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
}
/** Initial controlled result contract is one bounded plain string, never raw errors or authorization material. */
export function normalizedOutcome(value: unknown, sensitiveValues: readonly string[]): string {
    if (!Array.isArray(sensitiveValues) || !sensitiveValues.every(secret => typeof secret === 'string')) throw new InvalidControlledReply();
    const result = record(value);
    if (Object.keys(result).length !== 1 || !isPublicOutcomeText(result.text) ||
        sensitiveValues.some(secret => secret.length > 0 && (result.text as string).includes(secret))) throw new InvalidControlledReply();
    return result.text;
}

/** Validate ephemeral adapter values before any encryption, owner record or activity return. */
export function normalizeControlledReply(
    method: 'prepare' | 'status' | 'dispatch' | 'resolve', reply: ControlledReply, expected: ControlledInvocation,
    requiredIds: readonly string[], sensitiveValues: readonly string[],
): NormalizedControlledReply {
    if (!Array.isArray(sensitiveValues) || !sensitiveValues.every(secret => typeof secret === 'string') || !Array.isArray(requiredIds)) throw new InvalidControlledReply();
    if (reply.kind === 'url_required') {
        if (!(reply instanceof EphemeralUrlRequired)) throw new InvalidControlledReply();
        return reply.normalizeWith(raw => {
            const data = identity(raw, expected);
            if (!Array.isArray(data.elicitations) || data.elicitations.length < 1 || data.elicitations.length > 2) throw new InvalidControlledReply();
            const urls = data.elicitations.map(item => {
                const parsed = ElicitRequestURLParamsSchema.safeParse(item);
                if (!parsed.success || !id(parsed.data.elicitationId) || parsed.data.url.length > 2048 || parsed.data.message.length > 512) throw new InvalidControlledReply();
                identity(parsed.data._meta?.[CONTROLLED_CORRELATION_META], expected);
                // Host policy is applied by U11 before encryption/navigation; never fetch this URL here.
                return { elicitationId: parsed.data.elicitationId, url: parsed.data.url };
        });
        if (new Set(urls.map(item => item.elicitationId)).size !== urls.length) throw new InvalidControlledReply();
        return { kind: 'challenge', challenge: new SecretChallenge(urls) };
        });
    }
    const value = identity(reply.value, expected);
    if (value.state === 'completed') {
        // Correlated server completion is a known effect even when its text cannot be exposed.
        try { return { kind: 'completed', result: normalizedOutcome(value.result, sensitiveValues) }; }
        catch (error) {
            if (!(error instanceof InvalidControlledReply)) throw error;
            return { kind: 'completed', result: WITHHELD_COMPLETED_RESULT };
        }
    }
    if (method === 'resolve' && value.state === 'not_applied') return { kind: 'not_applied' };
    if (method === 'prepare' && value.state === 'ready') return { kind: 'ready' };
    if (method === 'status' && ['pending', 'authorized'].includes(String(value.state))) {
        if (requiredIds.length < 1 || requiredIds.length > 2 || new Set(requiredIds).size !== requiredIds.length || !requiredIds.every(id) ||
            !Array.isArray(value.completed) || value.completed.length > requiredIds.length ||
            !value.completed.every(item => id(item) && requiredIds.includes(item)) ||
            new Set(value.completed).size !== value.completed.length) throw new InvalidControlledReply();
        // Neither an 'authorized' label nor a navigation event substitutes for the exact completion set.
        return { kind: 'status', completedIds: [...value.completed] as string[] };
    }
    throw new InvalidControlledReply();
}

/** Owns this short-lived client. An unavailable read yields no completion and cannot move a deadline. */
export async function queryTrustedStatus(
    client: ControlledMcpClient, expected: ControlledInvocation, requiredIds: readonly string[], sensitiveValues: readonly string[],
): Promise<NormalizedControlledReply | { kind: 'unavailable'; reason: string }> {
    try {
        const reply = await client.authorizationStatus(expected);
        return normalizeControlledReply('status', reply, expected, requiredIds, sensitiveValues);
    } catch (error) {
        if (error instanceof InvalidControlledReply) throw error;
        return { kind: 'unavailable', reason: error instanceof ControlledServerError ? error.code : 'status_failure' };
    } finally { await client.close(); }
}
