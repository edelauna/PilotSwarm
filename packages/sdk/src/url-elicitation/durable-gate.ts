import { UrlElicitationKeyring } from './secrets.js';
import type { OrchestrationContext, ScheduledTask } from 'duroxide';
import { persistOwnerRecord, type UrlOperationRecord } from './owner-record.js';
import { applyAuthenticatedCompletion, bindingFor, closeAuthorizationForLifecycle, expireAuthorization, isAuthorizationGateReady,
    recordAuthorizationFailure, reduceUrlOperationCommand, type AuthorizationBinding } from './reducer.js';

export interface DispatchCheck extends AuthorizationBinding {
    checkedAtMs: number;
    grantsAllowed: boolean; configurationMatches: boolean; argumentsMatch: boolean; declarationMatches: boolean; invocationMatches: boolean; ownerMatches: boolean;
}
/** Read only from current process-private sources inside the check activity, never its input. */
export interface LiveDispatchContext {
    arguments: Record<string, unknown>;
    configuration: Record<string, unknown>;
    declarationHash: string;
    grantsAllowed: boolean;
    owner: { provider: string; subject: string } | null;
    pending: { sdkSessionId: string; sdkRequestId: string; toolCallId: string; tool: string; publishedCheckpoint: boolean } | null;
}
export function checkLiveDispatch(record: UrlOperationRecord, live: LiveDispatchContext, keys: UrlElicitationKeyring, checkedAtMs = Date.now()): DispatchCheck {
    const binding = { operationId: record.operationId, serverKey: record.serverKey, tool: record.tool };
    return { ...bindingFor(record), checkedAtMs, grantsAllowed: live.grantsAllowed === true,
        configurationMatches: keys.matchesConfiguration(record.configurationDigest, binding, live.configuration),
        argumentsMatch: keys.matchesArguments(record.argumentsDigest, binding, live.arguments),
        declarationMatches: live.declarationHash === record.declarationHash,
        ownerMatches: live.owner?.provider === record.owner.provider && live.owner?.subject === record.owner.subject,
        invocationMatches: !!live.pending && live.pending.publishedCheckpoint === true && live.pending.sdkSessionId === record.sdkSessionId &&
            live.pending.sdkRequestId === record.sdkRequestId && live.pending.toolCallId === record.toolCallId && live.pending.tool === record.tool,
    };
}
export type GateStatus = { kind: 'status'; completedIds: readonly string[] } | { kind: 'unavailable'; reason: string };
export interface AuthorizationGatePorts {
    queryStatus(ctx: OrchestrationContext, record: UrlOperationRecord): ScheduledTask;
    checkDispatch(ctx: OrchestrationContext, record: UrlOperationRecord): ScheduledTask;
    /** May park ordinary FIFO work or return lifecycle closure; never dispatch a model while held. */
    onOtherMessage(ctx: OrchestrationContext, rawMessage: unknown, record: UrlOperationRecord): Generator<ScheduledTask, UrlOperationRecord['closedBy'] | void, unknown>;
    /** Owner may continue-as-new here, carrying this record and its parked FIFO. */
    onCheckpoint(ctx: OrchestrationContext, record: UrlOperationRecord, wakeCount: number): ScheduledTask | undefined;
    /** Projection is optional and follows KV persistence; U10 owns its implementation. */
    onRecord?(ctx: OrchestrationContext, record: UrlOperationRecord): ScheduledTask;
    /** SDK abort/snapshot work starts only after the closed record has committed. */
    onLifecycleClosed(ctx: OrchestrationContext, record: UrlOperationRecord): ScheduledTask;
}
const sameBinding = (record: UrlOperationRecord, proof: AuthorizationBinding): boolean => {
    const expected = bindingFor(record);
    return !!proof && (Object.keys(expected) as Array<keyof AuthorizationBinding>).every(key => proof[key] === expected[key]);
};
/** Called after a fresh clock, in the same owner decision that persists dispatching. */
export function admitDispatch(record: UrlOperationRecord, check: DispatchCheck | null, now: number): UrlOperationRecord {
    const expired = expireAuthorization(record, now);
    if (expired.changed) return expired.record;
    if (!isAuthorizationGateReady(record) || now < record.createdAtMs) return record;
    if (check && (!Number.isSafeInteger(check.checkedAtMs) || check.checkedAtMs < now - 5000 || check.checkedAtMs > now + 1000)) return record;
    if (!check || !sameBinding(record, check)) return recordAuthorizationFailure(record, 'authorization_unavailable').record;
    if (check.grantsAllowed !== true || check.configurationMatches !== true || check.argumentsMatch !== true || check.declarationMatches !== true || check.ownerMatches !== true) {
        return recordAuthorizationFailure(record, 'permission_changed').record;
    }
    if (check.invocationMatches !== true) return recordAuthorizationFailure(record, 'unsupported_context').record;
    return { ...structuredClone(record), phase: 'dispatching', revision: record.revision + 1, dispatchStartedAtMs: record.dispatchStartedAtMs ?? now, effectResolution: undefined };
}
function decodeMessage(raw: unknown): unknown {
    if (typeof raw !== 'string') return raw;
    try { return JSON.parse(raw); } catch { return raw; }
}
function* publish(ctx: OrchestrationContext, record: UrlOperationRecord, priorRevision: number, ports: AuthorizationGatePorts): Generator<ScheduledTask, void, unknown> {
    persistOwnerRecord(ctx, record, priorRevision, record.sessionId);
    if (ports.onRecord) {
        try { yield ports.onRecord(ctx, record); } catch { /* Projection failure cannot rewrite authorization state. */ }
    }
}
function* finishLifecycleClose(ctx: OrchestrationContext, record: UrlOperationRecord, ports: AuthorizationGatePorts): Generator<ScheduledTask, void, unknown> {
    let attempts = 0;
    while (true) {
        try { yield ports.onLifecycleClosed(ctx, record); return; }
        catch {
            // Closure stays authoritative even when SDK cleanup is temporarily unavailable.
            yield ctx.scheduleTimer(1000);
            const checkpoint = ports.onCheckpoint(ctx, record, ++attempts);
            if (checkpoint) yield checkpoint;
        }
    }
}
function* message(
    ctx: OrchestrationContext, record: UrlOperationRecord, raw: unknown, now: number, ports: AuthorizationGatePorts,
): Generator<ScheduledTask, UrlOperationRecord, unknown> {
    const decoded = decodeMessage(raw);
    let next = record;
    if (decoded && typeof decoded === 'object' && !Array.isArray(decoded) && (decoded as Record<string, unknown>).type === 'url-elicitation') {
        next = reduceUrlOperationCommand(record, decoded, now).record;
    } else if (ports.onOtherMessage) {
        // Pass original queue bytes to the existing owner parser: never decode a user string twice.
        const reason = yield* ports.onOtherMessage(ctx, raw, record);
        if (reason) next = closeAuthorizationForLifecycle(record, reason).record;
    }
    if (next !== record) {
        yield* publish(ctx, next, record.revision, ports);
        if (next.phase === 'closed') yield* finishLifecycleClose(ctx, next, ports);
    }
    return next;
}
interface WorkResult { record: UrlOperationRecord; completed: boolean; value?: unknown; }
/** Only effect-free work may lose this race. An effectful dispatch must never be cancelled by a prompt arrival. */
function* readWithControls(
    ctx: OrchestrationContext, record: UrlOperationRecord, task: ScheduledTask, queue: string, ports: AuthorizationGatePorts,
): Generator<ScheduledTask, WorkResult, unknown> {
    let winner: { index: number; value: unknown };
    try {
        winner = (yield ctx.race(ctx.dequeueEvent(queue), task)) as { index: number; value: unknown };
    } catch {
        // Only effect-free activity errors are unavailable; never swallow a persisted lifecycle/record failure.
        const now = (yield ctx.utcNow()) as number;
        const expired = expireAuthorization(record, now);
        if (expired.changed) { yield* publish(ctx, expired.record, record.revision, ports); return { record: expired.record, completed: false }; }
        return { record, completed: false };
    }
    const now = (yield ctx.utcNow()) as number;
    if (winner.index === 0) return { record: yield* message(ctx, record, winner.value, now, ports), completed: false };
    const expired = expireAuthorization(record, now);
    if (expired.changed) { yield* publish(ctx, expired.record, record.revision, ports); return { record: expired.record, completed: false }; }
    // Keep the race untyped: auto-parsing queue strings here would let message() decode a user string twice.
    return { record, completed: true, value: decodeMessage(winner.value) };
}
/** Unreachable from deployed owners until U13. Owns no UI state and sends no model prompt. */
export function* waitForAuthorizationGate(
    ctx: OrchestrationContext, initial: UrlOperationRecord, ports: AuthorizationGatePorts,
    options: { queue?: string; pollMs?: number } = {},
): Generator<ScheduledTask, UrlOperationRecord, unknown> {
    const queue = options.queue ?? 'messages', pollMs = options.pollMs ?? 1000;
    if (!Number.isInteger(pollMs) || pollMs < 10 || pollMs > 10_000) throw new Error('invalid_authorization_poll');
    let record = initial;
    let wakeCount = 0;
    if (record.phase === 'closed') { yield* finishLifecycleClose(ctx, record, ports); return record; }
    while (record.phase === 'open') {
        if (wakeCount > 0 && ports.onCheckpoint) {
            const checkpoint = ports.onCheckpoint(ctx, record, wakeCount);
            if (checkpoint) yield checkpoint;
        }
        wakeCount++;
        let now = (yield ctx.utcNow()) as number;
        const expired = expireAuthorization(record, now);
        if (expired.changed) { yield* publish(ctx, expired.record, record.revision, ports); return expired.record; }
        if (isAuthorizationGateReady(record)) {
            const checked = yield* readWithControls(ctx, record, ports.checkDispatch(ctx, record), queue, ports);
            record = checked.record;
            if (record.phase !== 'open') return record;
            if (checked.completed) {
                now = (yield ctx.utcNow()) as number;
                const next = admitDispatch(record, checked.value as DispatchCheck | null, now);
                if (next !== record) yield* publish(ctx, next, record.revision, ports);
                record = next;
                if (record.phase !== 'open') return record;
            }
        }
        if (record.phase !== 'open') return record;
        now = (yield ctx.utcNow()) as number;
        if (now >= record.deadlineMs) continue;
        const winner = (yield ctx.race(ctx.dequeueEvent(queue), ctx.scheduleTimer(Math.min(pollMs, record.deadlineMs - now)))) as { index: number; value: unknown };
        now = (yield ctx.utcNow()) as number;
        if (winner.index === 0) {
            record = yield* message(ctx, record, winner.value, now, ports);
            continue;
        }
        const timedOut = expireAuthorization(record, now);
        if (timedOut.changed) { yield* publish(ctx, timedOut.record, record.revision, ports); return timedOut.record; }
        if (record.requirements.length) {
            const queried = yield* readWithControls(ctx, record, ports.queryStatus(ctx, record), queue, ports);
            record = queried.record;
            if (record.phase !== 'open') return record;
            if (queried.completed) {
                const status = queried.value as GateStatus;
                if (status?.kind === 'status') {
                    const fresh = (yield ctx.utcNow()) as number;
                    const next = applyAuthenticatedCompletion(record, { ...bindingFor(record), completedIds: status.completedIds }, fresh).record;
                    if (next !== record) yield* publish(ctx, next, record.revision, ports);
                    record = next;
                }
            }
        }
    }
    return record;
}
