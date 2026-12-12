import { bindingFor, type AuthorizationBinding } from './reducer.js';
import { createHash } from 'node:crypto';
import { decodeOwnerRecord, encodeOwnerRecord, type UrlOperationRecord } from './owner-record.js';
export type DispatchOutcome = AuthorizationBinding & ({ kind: 'completed'; content: string } | { kind: 'not_applied'; content: string } | { kind: 'unknown' });
/** No raw driver error or ambiguous effect becomes a fabricated tool failure/result. */
export function recordDispatchOutcome(record: UrlOperationRecord, outcome: DispatchOutcome): UrlOperationRecord {
    const expected = bindingFor(record);
    if ((Object.keys(expected) as Array<keyof AuthorizationBinding>).some(key => outcome[key] !== expected[key])) return record;
    if (!['completed', 'not_applied', 'unknown'].includes(outcome.kind)) throw new Error('invalid_dispatch_outcome');
    if (record.effectResolution) {
        if (outcome.kind === 'unknown') return record;
        const resolution = outcome.kind === 'completed' ? 'completed' : 'not_applied';
        if (record.effectResolution !== resolution || (record.outcome && record.outcome.content !== outcome.content)) throw new Error('conflicting_dispatch_outcome');
        if (record.outcome) return record;
    }
    if (!['dispatching', 'effect_unknown', 'closed'].includes(record.phase) || record.dispatchStartedAtMs === undefined) throw new Error('invalid_dispatch_outcome_state');
    if (outcome.kind === 'unknown') {
        if (record.phase === 'closed' || record.phase === 'effect_unknown') return record;
        return decodeOwnerRecord(encodeOwnerRecord({ ...record, phase: 'effect_unknown', revision: record.revision + 1 }));
    }
    const content = outcome.content;
    if (typeof content !== 'string') throw new Error('invalid_dispatch_outcome');
    return decodeOwnerRecord(encodeOwnerRecord({ ...record, revision: record.revision + 1,
        phase: record.phase === 'closed' ? 'closed' : 'outcome-recorded',
        effectResolution: outcome.kind === 'completed' ? 'completed' : 'not_applied',
        outcome: { resultType: outcome.kind === 'completed' ? 'success' : 'failure', content,
            digest: createHash('sha256').update(content).digest('hex') },
    }));
}

/** Only a correlated, definitive server refusal may reopen authorization for the same logical operation. */
export function reopenAfterConfirmedRefusal(
    record: UrlOperationRecord, refusal: AuthorizationBinding,
    requirements: ReadonlyArray<{ elicitationId: string; hostname: string }>, now: number,
): UrlOperationRecord {
    const expected = bindingFor(record);
    if ((Object.keys(expected) as Array<keyof AuthorizationBinding>).some(key => refusal[key] !== expected[key])) return record;
    if (record.phase !== 'dispatching' || record.dispatchStartedAtMs === undefined || record.outcome || !Number.isSafeInteger(now) || now < record.createdAtMs || now >= record.deadlineMs) return record;
    // The next generation's challenge must already be policy-validated and durably encrypted by the caller.
    return decodeOwnerRecord(encodeOwnerRecord({ ...record, phase: 'open', revision: record.revision + 1,
        generation: record.generation + 1, authorizationRequired: true, effectResolution: 'not_applied',
        requirements: requirements.map(item => ({ ...item, consent: false, navigated: false, completed: false })),
    }));
}
