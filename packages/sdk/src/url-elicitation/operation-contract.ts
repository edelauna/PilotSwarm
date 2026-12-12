import { createHash } from 'node:crypto';

export interface ControlledInvocation {
    operationId: string;
    serverKey: string;
    generation: number;
    tool: string;
    argumentsDigest: string;
    configurationDigest: string;
    arguments: Record<string, unknown>;
}
/** Issued only by the durable owner's open -> dispatching transition, never public input. */
export interface CommittedDispatch {
    phase: 'dispatching';
    tool: string;
    operationId: string;
    serverKey: string;
    generation: number;
    argumentsDigest: string;
    configurationDigest: string;
}
export function operationIdForInvocation(sessionId: string, committedTurnKey: string, toolCallId: string): string {
    if ([sessionId, committedTurnKey, toolCallId].some(value => typeof value !== 'string' || !value.length || value.length > 1024)) {
        throw new Error('invalid_invocation_identity');
    }
    return createHash('sha256').update(JSON.stringify(['pilotswarm/url-operation/v1', sessionId, committedTurnKey, toolCallId])).digest('hex');
}
export const CONTROLLED_CORRELATION_META = 'io.pilotswarm/url-operation';
export const CONTROLLED_METHODS = Object.freeze({
    prepare: 'pilotswarm_prepare', status: 'pilotswarm_authorization_status', dispatch: 'pilotswarm_dispatch', resolve: 'pilotswarm_resolve_generation',
});
/** Ephemeral adapter-only value. Encrypt challenges before activity return/history/publication. */
export class EphemeralUrlRequired {
    readonly kind = 'url_required' as const;
    readonly #data: unknown;
    constructor(data: unknown) { this.#data = structuredClone(data); Object.freeze(this); }
    normalizeWith<T>(normalize: (data: unknown) => T): T { return normalize(structuredClone(this.#data)); }
    toJSON(): never { throw new Error('authorization_material_not_serializable'); }
}
export class EphemeralControlledResult {
    readonly kind = 'result' as const;
    readonly #value: unknown;
    constructor(value: unknown) { this.#value = structuredClone(value); Object.freeze(this); }
    /** Only the typed normalizer should consume the raw server result. */
    get value(): unknown { return structuredClone(this.#value); }
    toJSON(): never { throw new Error('unvalidated_server_result_not_serializable'); }
}
export type ControlledReply = EphemeralControlledResult | EphemeralUrlRequired;
