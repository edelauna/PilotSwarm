import { isPublicOutcomeText } from './outcome-safety.js';
import { isIP } from 'node:net';
import { createHash } from 'node:crypto';
import { operationIdForInvocation } from './operation-contract.js';
import { MAX_AUTHORIZATION_TTL_MS } from './secrets.js';
import { URL_ELICITATION_RECORD_PREFIX } from '../session-event-admission.js';

export const MAX_OWNER_RECORD_BYTES = 16 * 1024;
export const MAX_RETAINED_OPERATIONS = 16;
const INDEX_KEY = `${URL_ELICITATION_RECORD_PREFIX}index`;
export type OperationPhase = 'open' | 'dispatching' | 'effect_unknown' | 'outcome-recorded' | 'delivering' | 'delivered' | 'delivery_unknown' | 'closed';
export interface UrlOperationRecord {
    version: 1;
    revision: number;
    sessionId: string;
    operationId: string;
    serverKey: string;
    tool: string;
    owner: { provider: string; subject: string };
    generation: number;
    argumentsDigest: string;
    configurationDigest: string;
    serverIdentityDigest: string;
    declarationHash: string;
    turnKey: string;
    sdkSessionId: string;
    sdkRequestId: string;
    toolCallId: string;
    checkpoint: { version: number; epoch: number; blobKey: string; published: true };
    createdAtMs: number;
    deadlineMs: number;
    phase: OperationPhase;
    authorizationRequired: boolean;
    requirements: Array<{ elicitationId: string; hostname: string; consent: boolean; navigated: boolean; completed: boolean }>;
    dispatchStartedAtMs?: number;
    effectResolution?: 'not_applied' | 'completed';
    authorizationEnd?: 'declined' | 'cancelled' | 'timed_out' | 'authorization_unavailable' | 'permission_changed' | 'unsupported_context';
    closedBy?: 'stopped' | 'deleted' | 'session_closed';
    deliveryEvidence?: { toolCallId: string; resultDigest: string; eventId: string };
    outcome?: { resultType: 'success' | 'failure'; content: string; digest: string };
}
export class OwnerRecordError extends Error {
    constructor(readonly code: 'invalid_record' | 'record_conflict' | 'operation_capacity') {
        super(`URL operation refused: ${code}`); this.name = 'OwnerRecordError';
    }
}
function object(value: unknown, required: readonly string[], optional: readonly string[] = []): asserts value is Record<string, any> {
    if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
        required.some(key => !Object.hasOwn(value, key)) || Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) throw new Error();
}
const hex = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const token = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
const identifier = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= 1024 && Buffer.from(value).toString('utf8') === value && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]|\p{Cf}|:\/\//u.test(value);
const integer = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const factKeys = ['consent', 'navigated', 'completed'] as const;
const same = (left: unknown, right: unknown): boolean => {
    const canonical = (value: unknown) => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
        ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
    return canonical(left) === canonical(right);
};
const phases: OperationPhase[] = ['open', 'dispatching', 'effect_unknown', 'outcome-recorded', 'delivering', 'delivered', 'delivery_unknown', 'closed'];
function validate(value: unknown): asserts value is UrlOperationRecord {
    object(value, ['version', 'revision', 'sessionId', 'operationId', 'serverKey', 'tool', 'owner', 'generation', 'argumentsDigest', 'configurationDigest', 'serverIdentityDigest', 'declarationHash',
       'turnKey', 'sdkSessionId', 'sdkRequestId', 'toolCallId', 'checkpoint', 'createdAtMs', 'deadlineMs', 'phase', 'authorizationRequired', 'requirements'],
    ['dispatchStartedAtMs', 'effectResolution', 'authorizationEnd', 'closedBy', 'outcome', 'deliveryEvidence']);
    if (value.version !== 1 || !integer(value.revision) || value.revision < 1 || !identifier(value.sessionId) ||
        !hex(value.operationId) || !token(value.serverKey) || !token(value.tool) || !integer(value.generation) || value.generation < 1 ||
        !hex(value.argumentsDigest) || !hex(value.configurationDigest) || !hex(value.serverIdentityDigest) || !hex(value.declarationHash) ||
        ![value.turnKey, value.sdkSessionId, value.sdkRequestId, value.toolCallId].every(identifier) ||
        !integer(value.createdAtMs) || !integer(value.deadlineMs) || value.deadlineMs <= value.createdAtMs || value.deadlineMs - value.createdAtMs > MAX_AUTHORIZATION_TTL_MS ||
        !phases.includes(value.phase) || typeof value.authorizationRequired !== 'boolean') throw new Error();
    if (operationIdForInvocation(value.sessionId, value.turnKey, value.toolCallId) !== value.operationId) throw new Error();
    object(value.owner, ['provider', 'subject']);
    if (!token(value.owner.provider) || value.owner.provider === 'none' || !identifier(value.owner.subject)) throw new Error();
    object(value.checkpoint, ['version', 'epoch', 'blobKey', 'published']);
    if (!integer(value.checkpoint.version) || value.checkpoint.version < 1 || !integer(value.checkpoint.epoch) || (!identifier(value.checkpoint.blobKey) || !/^[A-Za-z0-9_./:%-]{1,1024}$/.test(value.checkpoint.blobKey)) || value.checkpoint.published !== true) throw new Error();
    if (!Array.isArray(value.requirements) || value.requirements.length > 2 ||
        (value.authorizationRequired ? value.requirements.length < 1 : value.requirements.length !== 0)) throw new Error();
    for (const item of value.requirements) {
        object(item, ['elicitationId', 'hostname', 'consent', 'navigated', 'completed']);
        if (!token(item.elicitationId) || typeof item.hostname !== 'string' || item.hostname.length > 253 ||
            isIP(item.hostname) || new URL(`https://${item.hostname}/`).hostname !== item.hostname ||
            !item.hostname.split('.').every((label: string) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
            ![item.consent, item.navigated, item.completed].every(flag => typeof flag === 'boolean') || (item.navigated && !item.consent)) throw new Error();
    }
    if (new Set(value.requirements.map(item => item.elicitationId)).size !== value.requirements.length) throw new Error();
    if (value.dispatchStartedAtMs !== undefined && (!integer(value.dispatchStartedAtMs) || value.dispatchStartedAtMs < value.createdAtMs || value.dispatchStartedAtMs >= value.deadlineMs)) throw new Error();
    if (value.effectResolution !== undefined && (value.dispatchStartedAtMs === undefined || !['not_applied', 'completed'].includes(value.effectResolution))) throw new Error();
    if (value.authorizationEnd !== undefined && !['declined', 'cancelled', 'timed_out', 'authorization_unavailable', 'permission_changed', 'unsupported_context'].includes(value.authorizationEnd)) throw new Error();
    if (value.closedBy !== undefined && !['stopped', 'deleted', 'session_closed'].includes(value.closedBy)) throw new Error();
    if ((value.phase === 'closed') !== (value.closedBy !== undefined)) throw new Error();
    if (value.outcome !== undefined) {
        object(value.outcome, ['resultType', 'content', 'digest']);
        if (!['success', 'failure'].includes(value.outcome.resultType) || !isPublicOutcomeText(value.outcome.content) ||
            value.outcome.digest !== createHash('sha256').update(value.outcome.content).digest('hex')) throw new Error();
    }
    if (['outcome-recorded', 'delivering', 'delivered', 'delivery_unknown'].includes(value.phase) && !value.outcome) throw new Error();
    if (['open', 'dispatching'].includes(value.phase) && (value.outcome || value.authorizationEnd)) throw new Error();
    if (value.outcome?.resultType === 'success' && (value.dispatchStartedAtMs === undefined || value.effectResolution !== 'completed')) throw new Error();
    if (value.phase === 'dispatching' && (value.dispatchStartedAtMs === undefined || value.requirements.some(item => !item.consent || !item.navigated || !item.completed))) throw new Error();
    if (value.outcome && value.dispatchStartedAtMs !== undefined && !value.effectResolution) throw new Error();
    if (value.phase === 'effect_unknown' && (value.outcome || value.dispatchStartedAtMs === undefined || value.effectResolution)) throw new Error();
    if (value.phase === 'dispatching' && value.effectResolution) throw new Error();
    if (value.phase === 'open' && value.dispatchStartedAtMs !== undefined && value.effectResolution !== 'not_applied') throw new Error();
    if (value.deliveryEvidence !== undefined) {
        object(value.deliveryEvidence, ['toolCallId', 'resultDigest', 'eventId']);
        if (!value.outcome || value.deliveryEvidence.toolCallId !== value.toolCallId || value.deliveryEvidence.resultDigest !== value.outcome.digest || !identifier(value.deliveryEvidence.eventId)) throw new Error();
    }
    if (value.phase === 'delivered' && !value.deliveryEvidence) throw new Error();
}
export function encodeOwnerRecord(record: UrlOperationRecord): string {
    try {
        validate(record);
        const encoded = JSON.stringify(record);
        if (Buffer.byteLength(encoded) > MAX_OWNER_RECORD_BYTES) throw new Error();
        validate(JSON.parse(encoded));
        return encoded;
    } catch { throw new OwnerRecordError('invalid_record'); }
}
export function decodeOwnerRecord(encoded: string): UrlOperationRecord {
    try {
        if (typeof encoded !== 'string' || Buffer.byteLength(encoded) > MAX_OWNER_RECORD_BYTES) throw new Error();
        const record = JSON.parse(encoded); validate(record); return record;
    } catch { throw new OwnerRecordError('invalid_record'); }
}
export const ownerRecordKey = (operationId: string): string => {
    if (!hex(operationId)) throw new OwnerRecordError('invalid_record');
    return `${URL_ELICITATION_RECORD_PREFIX}${operationId}`;
};
/** Only the versioned session owner may supply this context. Public APIs expose no writer. */
export interface OwnerRecordContext {
    getValue(key: string): string | undefined | null;
    setValue(key: string, value: string): void;
    clearValue(key: string): void;
}
function indexOf(ctx: OwnerRecordContext): { current: string; retained: string[] } | null {
    const encoded = ctx.getValue(INDEX_KEY);
    if (encoded == null) return null;
    try {
        if (encoded.length > 2048) throw new Error();
        const index = JSON.parse(encoded); object(index, ['current', 'retained']);
        if (!hex(index.current) || !Array.isArray(index.retained) || index.retained.length < 1 || index.retained.length > MAX_RETAINED_OPERATIONS ||
            !index.retained.every(hex) || new Set(index.retained).size !== index.retained.length || !index.retained.includes(index.current)) throw new Error();
        return { current: index.current, retained: index.retained };
    } catch { throw new OwnerRecordError('invalid_record'); }
}
export function readOwnerRecord(ctx: Pick<OwnerRecordContext, 'getValue'>, operationId: string): UrlOperationRecord | null {
    const raw = ctx.getValue(ownerRecordKey(operationId));
    return raw == null ? null : decodeOwnerRecord(raw);
}
export function isUnresolved(record: UrlOperationRecord): boolean {
    return record.phase === 'closed' ? record.dispatchStartedAtMs !== undefined && !record.effectResolution : record.phase !== 'delivered';
}
const immutable: Array<keyof UrlOperationRecord> = ['version', 'sessionId', 'operationId', 'serverKey', 'tool', 'owner', 'argumentsDigest', 'configurationDigest', 'serverIdentityDigest', 'declarationHash',
    'turnKey', 'sdkSessionId', 'sdkRequestId', 'toolCallId', 'checkpoint', 'createdAtMs', 'deadlineMs'];
const transitions: Record<OperationPhase, OperationPhase[]> = {
    open: ['open', 'dispatching', 'effect_unknown', 'outcome-recorded', 'closed'],
    dispatching: ['dispatching', 'effect_unknown', 'open', 'outcome-recorded', 'closed'],
    effect_unknown: ['effect_unknown', 'outcome-recorded', 'closed'],
    'outcome-recorded': ['outcome-recorded', 'delivering', 'closed'],
    delivering: ['delivering', 'delivered', 'delivery_unknown', 'closed'],
    delivered: ['delivered'], delivery_unknown: ['delivery_unknown', 'delivered', 'closed'], closed: ['closed'],
};
/** Synchronous KV writes join the owner's durable decision, before any actionable projection. */
export function persistOwnerRecord(ctx: OwnerRecordContext, input: UrlOperationRecord, expectedRevision: number | null, ownerSessionId: string): void {
    const encoded = encodeOwnerRecord(input), record = decodeOwnerRecord(encoded);
    if (record.sessionId !== ownerSessionId) throw new OwnerRecordError('record_conflict');
    const prior = readOwnerRecord(ctx, record.operationId);
    if (expectedRevision === null ? prior !== null || record.revision !== 1 : !prior || prior.revision !== expectedRevision || record.revision !== expectedRevision + 1) throw new OwnerRecordError('record_conflict');
    if (!prior && (record.phase !== 'open' || record.generation !== 1 || record.dispatchStartedAtMs !== undefined || record.outcome || record.authorizationEnd || record.closedBy ||
        record.requirements.some(item => item.consent || item.navigated || item.completed))) throw new OwnerRecordError('record_conflict');
    if (prior) {
        if (immutable.some(key => !same(prior[key], record[key])) || !transitions[prior.phase].includes(record.phase) ||
            (prior.phase === 'dispatching' && record.phase === 'open' && record.generation !== prior.generation + 1) ||
            (prior.effectResolution === 'completed' && record.effectResolution !== 'completed') ||
            (prior.effectResolution === 'not_applied' && record.effectResolution !== 'not_applied' && !(prior.phase === 'open' && record.phase === 'dispatching')) ||
            (prior.outcome && !same(prior.outcome, record.outcome)) ||
            (prior.dispatchStartedAtMs !== undefined && prior.dispatchStartedAtMs !== record.dispatchStartedAtMs) ||
            (prior.deliveryEvidence && !same(prior.deliveryEvidence, record.deliveryEvidence)) ||
            (prior.authorizationEnd && prior.authorizationEnd !== record.authorizationEnd) || (prior.closedBy && prior.closedBy !== record.closedBy)) throw new OwnerRecordError('record_conflict');
        if (record.generation === prior.generation) {
            if (JSON.stringify(prior.requirements.map(({ elicitationId, hostname }) => ({ elicitationId, hostname }))) !== JSON.stringify(record.requirements.map(({ elicitationId, hostname }) => ({ elicitationId, hostname }))) ||
                prior.authorizationRequired !== record.authorizationRequired || prior.requirements.some((item, i) => factKeys.some(key => item[key] && !record.requirements[i][key]))) throw new OwnerRecordError('record_conflict');
        } else if (record.generation !== prior.generation + 1 || prior.phase !== 'dispatching' || record.phase !== 'open') throw new OwnerRecordError('record_conflict');
    }
    let index = indexOf(ctx);
    if (index && index.current === record.operationId && !prior) throw new OwnerRecordError('record_conflict');
    if (index && index.current !== record.operationId) {
        const current = readOwnerRecord(ctx, index.current);
        if (!current) throw new OwnerRecordError('invalid_record');
        if (prior) {
            if (isUnresolved(prior) || isUnresolved(record) || prior.phase !== record.phase) throw new OwnerRecordError('record_conflict');
            ctx.setValue(ownerRecordKey(record.operationId), encoded);
            return; // A retained terminal update cannot become the current operation again.
        }
        if (isUnresolved(current)) throw new OwnerRecordError('operation_capacity');
    }
    index ??= { current: record.operationId, retained: [] };
    const retained = [...index.retained.filter(id => id !== record.operationId), record.operationId];
    const removed = retained.splice(0, Math.max(0, retained.length - MAX_RETAINED_OPERATIONS));
    ctx.setValue(ownerRecordKey(record.operationId), encoded);
    ctx.setValue(INDEX_KEY, JSON.stringify({ current: record.operationId, retained }));
    for (const id of removed) ctx.clearValue(ownerRecordKey(id));
}
export function readCurrentOwnerRecord(ctx: OwnerRecordContext): UrlOperationRecord | null {
    const index = indexOf(ctx);
    if (!index) return null;
    const current = readOwnerRecord(ctx, index.current);
    if (!current) throw new OwnerRecordError('invalid_record');
    return current;
}
