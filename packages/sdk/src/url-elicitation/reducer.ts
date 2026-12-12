import { createHash } from 'node:crypto';
import { decodeOwnerRecord, encodeOwnerRecord, type UrlOperationRecord } from './owner-record.js';

export interface AuthorizationBinding {
    operationId: string; serverKey: string; generation: number; authorizationRevision: string; argumentsDigest: string;
}
interface CommandBase extends AuthorizationBinding { type: 'url-elicitation'; id: string; actor: { provider: string; subject: string }; }
export type UrlOperationCommand = CommandBase & (
    { action: 'consent'; elicitationId: string; decision: 'approve' | 'decline' } |
    { action: 'navigate'; elicitationId: string } | { action: 'cancel' }
);
export type GateReason = 'applied' | 'duplicate' | 'invalid_command' | 'stale' | 'wrong_owner' | 'wrong_elicitation' | 'not_consented' | 'closed' | 'expired';
export interface GateTransition { record: UrlOperationRecord; changed: boolean; reason: GateReason; }
const hex = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const token = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
const subject = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= 1024 &&
    Buffer.from(value).toString('utf8') === value && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]|\p{Cf}|:\/\//u.test(value);
const clock = (now: number): void => { if (!Number.isSafeInteger(now) || now < 0) throw new Error('invalid_authorization_clock'); };

/** Stable consent revision: status/consent facts do not invalidate another queued action on the same flow. */
export function authorizationRevision(record: UrlOperationRecord): string {
    const required = record.requirements.map(({ elicitationId, hostname }) => [elicitationId, hostname]).sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    return createHash('sha256').update(JSON.stringify(['pilotswarm/authorization-revision/v1', record.operationId, record.serverKey, record.tool,
        record.generation, record.argumentsDigest, record.configurationDigest, record.declarationHash, record.deadlineMs, required])).digest('hex');
}
export function bindingFor(record: UrlOperationRecord): AuthorizationBinding {
    return { operationId: record.operationId, serverKey: record.serverKey, generation: record.generation,
        authorizationRevision: authorizationRevision(record), argumentsDigest: record.argumentsDigest };
}
/** Only dedicated authorized admission creates this envelope. There is no completion/wake action. */
export function parseUrlOperationCommand(value: unknown): UrlOperationCommand | null {
    try {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
        const raw = value as Record<string, unknown>;
        const fields = ['type', 'id', 'actor', 'action', 'operationId', 'serverKey', 'generation', 'authorizationRevision', 'argumentsDigest'];
        const action = raw.action;
        const extra = action === 'consent' ? ['elicitationId', 'decision'] : action === 'navigate' ? ['elicitationId'] : action === 'cancel' ? [] : null;
        if (!extra || Object.keys(raw).some(key => ![...fields, ...extra].includes(key)) || [...fields, ...extra].some(key => !Object.hasOwn(raw, key))) return null;
        // Queue bytes, rather than getters/toJSON, are the only values used after validation.
        const data = JSON.parse(JSON.stringify(value));
        if (Object.keys(data).some(key => ![...fields, ...extra].includes(key)) || [...fields, ...extra].some(key => !Object.hasOwn(data, key)) ||
            data.type !== 'url-elicitation' || !token(data.id) || !hex(data.operationId) || !token(data.serverKey) ||
            !Number.isSafeInteger(data.generation) || data.generation < 1 || !hex(data.authorizationRevision) || !hex(data.argumentsDigest) ||
            !data.actor || typeof data.actor !== 'object' || Array.isArray(data.actor) || Object.keys(data.actor).sort().join(',') !== 'provider,subject' ||
            !token(data.actor.provider) || data.actor.provider === 'none' || !subject(data.actor.subject) ||
            (data.action !== action) || (data.action !== 'cancel' && !token(data.elicitationId)) ||
            (data.action === 'consent' && !['approve', 'decline'].includes(data.decision))) return null;
        return data as UrlOperationCommand;
    } catch { return null; }
}
function inert(record: UrlOperationRecord, reason: GateReason): GateTransition { return { record, changed: false, reason }; }
function changed(record: UrlOperationRecord, patch: Partial<UrlOperationRecord>, reason: GateReason = 'applied'): GateTransition {
    const next = { ...structuredClone(record), ...patch, revision: record.revision + 1 };
    return { record: decodeOwnerRecord(encodeOwnerRecord(next)), changed: true, reason };
}
const failureText = {
    declined: 'Authorization declined.', cancelled: 'Authorization cancelled.', timed_out: 'Authorization timed out.',
    authorization_unavailable: 'Authorization unavailable.', permission_changed: 'Operation permissions changed.', unsupported_context: 'Operation context unsupported.',
} as const;
export function recordAuthorizationFailure(record: UrlOperationRecord, reason: NonNullable<UrlOperationRecord['authorizationEnd']>): GateTransition {
    if (record.phase !== 'open') return inert(record, 'closed');
    if (!Object.hasOwn(failureText, reason)) throw new Error('invalid_authorization_failure');
    const content = failureText[reason];
    return changed(record, { phase: 'outcome-recorded', authorizationEnd: reason,
        outcome: { resultType: 'failure', content, digest: createHash('sha256').update(content).digest('hex') } }, reason === 'timed_out' ? 'expired' : 'applied');
}
export function expireAuthorization(record: UrlOperationRecord, now: number): GateTransition {
    clock(now);
    return record.phase === 'open' && now >= record.deadlineMs ? recordAuthorizationFailure(record, 'timed_out') : inert(record, 'duplicate');
}
function matches(record: UrlOperationRecord, value: AuthorizationBinding): boolean {
    const binding = bindingFor(record);
    return (Object.keys(binding) as Array<keyof AuthorizationBinding>).every(key => value[key] === binding[key]);
}
export function reduceUrlOperationCommand(record: UrlOperationRecord, input: unknown, now: number): GateTransition {
    clock(now);
    const command = parseUrlOperationCommand(input);
    if (!command) return inert(record, 'invalid_command');
    if (!matches(record, command)) return inert(record, 'stale');
    if (command.actor.provider !== record.owner.provider || command.actor.subject !== record.owner.subject) return inert(record, 'wrong_owner');
    if (record.phase !== 'open') return inert(record, 'closed');
    if (now < record.createdAtMs) return inert(record, 'stale');
    if (now >= record.deadlineMs) return recordAuthorizationFailure(record, 'timed_out');
    if (command.action === 'cancel') return recordAuthorizationFailure(record, 'cancelled');
    const index = record.requirements.findIndex(item => item.elicitationId === command.elicitationId);
    if (index < 0) return inert(record, 'wrong_elicitation');
    if (command.action === 'consent' && command.decision === 'decline') return recordAuthorizationFailure(record, 'declined');
    const current = record.requirements[index];
    if (command.action === 'navigate' && !current.consent) return inert(record, 'not_consented');
    const key = command.action === 'navigate' ? 'navigated' : 'consent';
    if (current[key]) return inert(record, 'duplicate');
    const requirements = structuredClone(record.requirements); requirements[index][key] = true;
    return changed(record, { requirements });
}
/** Internal authenticated-status result only; deliberately not a public queue command. */
export function applyAuthenticatedCompletion(record: UrlOperationRecord, facts: AuthorizationBinding & { completedIds: readonly string[] }, now: number): GateTransition {
    clock(now);
    if (!matches(record, facts)) return inert(record, 'stale');
    if (record.phase !== 'open') return inert(record, 'closed');
    if (now < record.createdAtMs) return inert(record, 'stale');
    if (now >= record.deadlineMs) return recordAuthorizationFailure(record, 'timed_out');
    if (!Array.isArray(facts.completedIds) || new Set(facts.completedIds).size !== facts.completedIds.length ||
        facts.completedIds.some(id => !record.requirements.some(item => item.elicitationId === id))) return inert(record, 'wrong_elicitation');
    const requirements = record.requirements.map(item => ({ ...item, completed: item.completed || facts.completedIds.includes(item.elicitationId) }));
    return requirements.some((item, i) => item.completed !== record.requirements[i].completed) ? changed(record, { requirements }) : inert(record, 'duplicate');
}
export function isAuthorizationGateReady(record: UrlOperationRecord): boolean {
    return record.phase === 'open' && (record.authorizationRequired ? record.requirements.length >= 1 && record.requirements.length <= 2 : record.requirements.length === 0) &&
        new Set(record.requirements.map(item => item.elicitationId)).size === record.requirements.length && record.requirements.every(item => item.consent && item.navigated && item.completed);
}
/** Session lifecycle never delivers a failure that could wake the stopped model. */
export function closeAuthorizationForLifecycle(record: UrlOperationRecord, reason: NonNullable<UrlOperationRecord['closedBy']>): GateTransition {
    if (record.phase === 'closed' || record.phase === 'delivered') return inert(record, 'closed');
    return changed(record, { phase: 'closed', closedBy: reason });
}
