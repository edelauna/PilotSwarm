import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { operationRecord } from '../helpers/url-operation-record.mjs';
import { persistOwnerRecord, readOwnerRecord, readCurrentOwnerRecord, encodeOwnerRecord, decodeOwnerRecord, ownerRecordKey, MAX_RETAINED_OPERATIONS } from '../../dist/url-elicitation/owner-record.js';
const context = () => {
    const values = new Map();
    return { values, getValue: key => values.get(key), setValue: (key, value) => values.set(key, value), clearValue: key => values.delete(key) };
};
const invalid = fn => assert.throws(fn, error => ['invalid_record', 'record_conflict', 'operation_capacity'].includes(error.code));
const closed = record => ({ ...record, revision: record.revision + 1, phase: 'closed', closedBy: 'stopped' });

test('roundtrip is public-safe, correlated to the committed invocation and rejects unknown secret-bearing fields at every level', () => {
    const original = operationRecord();
    assert.deepEqual(decodeOwnerRecord(encodeOwnerRecord(original)), original);
    for (const patch of [{ url: 'https://auth.test/?token=URL_SECRET' }, { keyId: 'private' }, { arguments: { secret: 'private' } }, { operationId: 'f'.repeat(64) }, { checkpoint: { ...original.checkpoint, published: false } }, { owner: { ...original.owner, headers: {} } }, { requirements: [{ ...original.requirements[0], ciphertext: 'private' }] }]) invalid(() => encodeOwnerRecord({ ...original, ...patch }));
    invalid(() => decodeOwnerRecord(encodeOwnerRecord(original) + ' '.repeat(16 * 1024)));
    invalid(() => encodeOwnerRecord({ ...original, toJSON: () => ({ url: 'URL_SECRET' }) }));
});
test('initial records cannot claim prior consent, effects, outcomes or unauthenticated ownership', () => {
    for (const patch of [{ owner: { provider: 'none', subject: 'owner' } }, { phase: 'dispatching', dispatchStartedAtMs: 1100 }, { generation: 2 }, { requirements: operationRecord().requirements.map(item => ({ ...item, consent: true })) }, { deadlineMs: 1_202_000 }]) {
        const ctx = context(); invalid(() => persistOwnerRecord(ctx, operationRecord(patch), null, 'owner-session')); assert.equal(ctx.values.size, 0);
    }
});
test('revision/correlation checks reject stale writes, deadline changes, lost checkpoints and downgraded facts', () => {
    const ctx = context(), first = operationRecord(); persistOwnerRecord(ctx, first, null, first.sessionId);
    const consented = { ...first, revision: 2, requirements: first.requirements.map(item => ({ ...item, consent: true })) };
    persistOwnerRecord(ctx, consented, 1, first.sessionId);
    for (const next of [first, { ...consented, revision: 3, deadlineMs: consented.deadlineMs + 1 }, { ...consented, revision: 3, sdkRequestId: 'other' }, { ...consented, revision: 3, serverIdentityDigest: 'e'.repeat(64) }, { ...first, revision: 3 }]) invalid(() => persistOwnerRecord(ctx, next, next.revision - 1, first.sessionId));
    assert.deepEqual(readCurrentOwnerRecord(ctx), consented);
});
test('one unresolved operation per owner prevents capacity rejection from leaving an orphan', () => {
    const ctx = context(), first = operationRecord(); persistOwnerRecord(ctx, first, null, first.sessionId);
    const second = operationRecord({ toolCallId: 'second' });
    assert.throws(() => persistOwnerRecord(ctx, second, null, first.sessionId), error => error.code === 'operation_capacity');
    assert.equal(readOwnerRecord(ctx, second.operationId), null);
    persistOwnerRecord(ctx, closed(first), 1, first.sessionId);
    persistOwnerRecord(ctx, second, null, first.sessionId);
    assert.equal(readCurrentOwnerRecord(ctx).operationId, second.operationId);
});
test('independent owner contexts do not collide and retained terminal history stays bounded', () => {
    const a = context(), b = context();
    const first = operationRecord(), other = operationRecord({ sessionId: 'other-session' });
    persistOwnerRecord(a, first, null, first.sessionId); persistOwnerRecord(b, other, null, other.sessionId);
    invalid(() => persistOwnerRecord(a, other, null, first.sessionId));
    persistOwnerRecord(a, closed(first), 1, first.sessionId);
    for (let i = 0; i < MAX_RETAINED_OPERATIONS + 2; i++) {
        const current = operationRecord({ toolCallId: `call-${i}` }); persistOwnerRecord(a, current, null, current.sessionId); persistOwnerRecord(a, closed(current), 1, current.sessionId);
    }
    assert.equal(a.values.size, MAX_RETAINED_OPERATIONS + 1);
    assert.equal(readOwnerRecord(a, first.operationId), null);
    assert.equal(readCurrentOwnerRecord(b).operationId, other.operationId);
});
test('recorded outcomes are immutable and terminal records cannot reopen', () => {
    const ctx = context(), first = operationRecord(); persistOwnerRecord(ctx, first, null, first.sessionId);
    const content = 'Authorization cancelled.';
    const result = { ...first, revision: 2, phase: 'outcome-recorded', authorizationEnd: 'cancelled', outcome: { resultType: 'failure', content, digest: createHash('sha256').update(content).digest('hex') } };
    persistOwnerRecord(ctx, result, 1, first.sessionId);
    invalid(() => persistOwnerRecord(ctx, { ...first, revision: 3 }, 2, first.sessionId));
    const terminal = { ...result, revision: 3, phase: 'closed', closedBy: 'stopped' };
    persistOwnerRecord(ctx, terminal, 2, first.sessionId);
    invalid(() => persistOwnerRecord(ctx, { ...terminal, revision: 4, phase: 'delivering' }, 3, first.sessionId));
    invalid(() => encodeOwnerRecord({ ...result, outcome: { ...result.outcome, content: 'https://auth.test/URL_SECRET' } }));
});
test('corrupt or incomplete private indexes fail closed', () => {
    const ctx = context(), first = operationRecord(); persistOwnerRecord(ctx, first, null, first.sessionId);
    ctx.clearValue(ownerRecordKey(first.operationId)); invalid(() => readCurrentOwnerRecord(ctx));
    invalid(() => persistOwnerRecord(ctx, first, null, first.sessionId));
});

test('a delivered state requires evidence matching the original tool call and exact outcome digest', () => {
    const content = 'Operation failed.';
    const record = operationRecord({ revision: 3, phase: 'delivered', outcome: { resultType: 'failure', content, digest: createHash('sha256').update(content).digest('hex') } });
    invalid(() => encodeOwnerRecord(record));
    const evidence = { toolCallId: record.toolCallId, resultDigest: record.outcome.digest, eventId: 'durable-runtime-event' };
    assert.equal(decodeOwnerRecord(encodeOwnerRecord({ ...record, deliveryEvidence: evidence })).phase, 'delivered');
    for (const patch of [{ toolCallId: 'other' }, { resultDigest: 'd'.repeat(64) }]) invalid(() => encodeOwnerRecord({ ...record, deliveryEvidence: { ...evidence, ...patch } }));
});

test('opaque framework and owner identifiers preserve valid Unicode and spaces without allowing URL or format-control material', () => {
    const record = operationRecord({ sessionId: 'owned session-α', owner: { provider: 'test', subject: 'person-β' } });
    assert.equal(decodeOwnerRecord(encodeOwnerRecord(record)).sessionId, record.sessionId);
    invalid(() => encodeOwnerRecord(operationRecord({ sessionId: 'https://auth.test/secret' })));
    invalid(() => encodeOwnerRecord(operationRecord({ sdkRequestId: 'spoof\u202e' })));
    invalid(() => encodeOwnerRecord(operationRecord({ requirements: [{ elicitationId: 'a', hostname: '127.1', consent: false, navigated: false, completed: false }] })));
});

test('Stop after dispatch cannot free protected-operation capacity until the external outcome is known', () => {
    const ctx = context(), first = operationRecord(); persistOwnerRecord(ctx, first, null, first.sessionId);
    const ready = { ...first, revision: 2, requirements: first.requirements.map(item => ({ ...item, consent: true, navigated: true, completed: true })) };
    persistOwnerRecord(ctx, ready, 1, first.sessionId);
    const dispatching = { ...ready, revision: 3, phase: 'dispatching', dispatchStartedAtMs: 1100 };
    persistOwnerRecord(ctx, dispatching, 2, first.sessionId);
    const stopped = { ...dispatching, revision: 4, phase: 'closed', closedBy: 'stopped' };
    persistOwnerRecord(ctx, stopped, 3, first.sessionId);
    const next = operationRecord({ toolCallId: 'next-call' });
    assert.throws(() => persistOwnerRecord(ctx, next, null, first.sessionId), error => error.code === 'operation_capacity');
    const content = 'effect_done';
    persistOwnerRecord(ctx, { ...stopped, revision: 5, effectResolution: 'completed', outcome: { resultType: 'success', content, digest: createHash('sha256').update(content).digest('hex') } }, 4, first.sessionId);
    persistOwnerRecord(ctx, next, null, first.sessionId);
    assert.equal(readOwnerRecord(ctx, first.operationId).outcome.content, content);
    assert.equal(readCurrentOwnerRecord(ctx).operationId, next.operationId);
});

test('owner storage rejects case-insensitive authorization markers and same-generation reopening', () => {
    const first = operationRecord(), ctx = context(); persistOwnerRecord(ctx, first, null, first.sessionId);
    const admitted = { ...first, revision: 2, phase: 'dispatching', dispatchStartedAtMs: 2000, requirements: first.requirements.map(item => ({ ...item, consent: true, navigated: true, completed: true })) };
    persistOwnerRecord(ctx, admitted, 1, first.sessionId);
    invalid(() => persistOwnerRecord(ctx, { ...admitted, revision: 3, phase: 'open', effectResolution: 'not_applied' }, 2, first.sessionId));
    for (const content of ['Bearer abc123', 'HTTPS://x.test/?t=1', 'Authorization: x']) invalid(() => encodeOwnerRecord({ ...admitted, phase: 'outcome-recorded', effectResolution: 'completed', outcome: { resultType: 'success', content, digest: createHash('sha256').update(content).digest('hex') } }));
});
