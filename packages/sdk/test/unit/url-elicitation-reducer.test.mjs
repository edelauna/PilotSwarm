import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { operationRecord } from '../helpers/url-operation-record.mjs';
import { bindingFor, authorizationRevision, parseUrlOperationCommand, reduceUrlOperationCommand, applyAuthenticatedCompletion, expireAuthorization, isAuthorizationGateReady, closeAuthorizationForLifecycle } from '../../dist/url-elicitation/reducer.js';
const command = (record, patch = {}) => ({ type: 'url-elicitation', id: 'command-id', actor: { ...record.owner }, ...bindingFor(record), action: 'consent', elicitationId: 'a', decision: 'approve', ...patch });
const navigate = (record, id) => { const { decision, ...value } = command(record, { action: 'navigate', elicitationId: id }); return value; };
const cancel = record => { const { decision, elicitationId, ...value } = command(record, { action: 'cancel' }); return value; };
const complete = (record, ids, now = 2000) => applyAuthenticatedCompletion(record, { ...bindingFor(record), completedIds: ids }, now);

test('only exact typed consent/navigation/cancel envelopes are accepted, never answers, prompts or browser completion', () => {
    const record = operationRecord();
    assert.ok(parseUrlOperationCommand(command(record)));
    assert.ok(parseUrlOperationCommand(navigate(record, 'a')));
    assert.ok(parseUrlOperationCommand(cancel(record)));
    for (const input of ['yes', JSON.stringify(command(record)), { prompt: 'yes' }, { answer: 'yes' }, { ...command(record), action: 'completion' }, { ...command(record), action: 'wake' }, { ...command(record), sender: record.owner }, { ...command(record), url: 'https://auth.test/secret' }, { ...command(record), actor: { ...record.owner, isAdmin: true } }, { ...command(record), decision: 'remember' }, { ...command(record), toJSON: () => command(record) }]) {
        assert.equal(parseUrlOperationCommand(input), null);
        const result = reduceUrlOperationCommand(record, input, 2000);
        assert.equal(result.changed, false); assert.equal(result.record, record); assert.equal(result.reason, 'invalid_command');
    }
});
test('owner, operation, server, generation, authorization revision, argument digest and URL IDs are fenced', () => {
    const record = operationRecord();
    for (const patch of [{ actor: { provider: 'test', subject: 'shared-writer' } }, { operationId: 'd'.repeat(64) }, { serverKey: 'other' }, { generation: 2 }, { authorizationRevision: 'e'.repeat(64) }, { argumentsDigest: 'f'.repeat(64) }, { elicitationId: 'other' }]) {
        const result = reduceUrlOperationCommand(record, command(record, patch), 2000);
        assert.equal(result.changed, false); assert.equal(result.record, record);
    }
    assert.equal(complete(record, ['other']).changed, false);
    assert.equal(complete(record, ['a', 'a']).changed, false);
    assert.equal(applyAuthenticatedCompletion(record, { ...bindingFor(record), serverKey: 'other', completedIds: ['a'] }, 2000).changed, false);
});
test('completion before consent changes no user decision and one URL cannot settle a two-URL flow', () => {
    let record = operationRecord();
    record = complete(record, ['a', 'b']).record;
    assert.equal(isAuthorizationGateReady(record), false);
    assert.equal(record.requirements.every(item => !item.consent && !item.navigated && item.completed), true);
    assert.equal(reduceUrlOperationCommand(record, navigate(record, 'a'), 2000).reason, 'not_consented');
    record = reduceUrlOperationCommand(record, command(record), 2000).record;
    record = reduceUrlOperationCommand(record, navigate(record, 'a'), 2000).record;
    assert.equal(isAuthorizationGateReady(record), false);
    record = reduceUrlOperationCommand(record, command(record, { elicitationId: 'b' }), 2000).record;
    assert.equal(isAuthorizationGateReady(record), false);
    record = reduceUrlOperationCommand(record, navigate(record, 'b'), 2000).record;
    assert.equal(isAuthorizationGateReady(record), true);
});
test('the stable authorization revision survives unrelated status facts and duplicate commands are inert', () => {
    const first = operationRecord(), originalCommand = command(first);
    let record = complete(first, ['b']).record;
    assert.notEqual(record.revision, first.revision);
    assert.equal(authorizationRevision(record), authorizationRevision(first));
    record = reduceUrlOperationCommand(record, originalCommand, 2000).record;
    assert.equal(record.requirements[0].consent, true);
    const duplicate = reduceUrlOperationCommand(record, originalCommand, 2000);
    assert.equal(duplicate.changed, false); assert.equal(duplicate.reason, 'duplicate');
    assert.equal(complete(record, ['b']).changed, false);
});
test('decline and cancellation record one fixed outcome; late completions and repeat commands cannot reopen it', () => {
    for (const value of [command(operationRecord(), { decision: 'decline' }), cancel(operationRecord())]) {
        const result = reduceUrlOperationCommand(operationRecord(), value, 2000);
        assert.equal(result.record.phase, 'outcome-recorded');
        assert.equal(result.record.outcome.resultType, 'failure');
        assert.equal(result.record.dispatchStartedAtMs, undefined);
        assert.equal(reduceUrlOperationCommand(result.record, value, 2001).changed, false);
        assert.equal(complete(result.record, ['a', 'b'], 2001).changed, false);
        assert.doesNotMatch(JSON.stringify(result.record), /https:|URL_SECRET|prompt|answer/);
    }
});
test('absolute expiry wins ties against consent, navigation and authenticated completion without extending deadline', () => {
    const first = operationRecord();
    for (const result of [reduceUrlOperationCommand(first, command(first), first.deadlineMs), complete(first, ['a', 'b'], first.deadlineMs), expireAuthorization(first, first.deadlineMs + 1)]) {
        assert.equal(result.record.authorizationEnd, 'timed_out'); assert.equal(result.record.deadlineMs, first.deadlineMs);
        assert.equal(isAuthorizationGateReady(result.record), false); assert.equal(result.record.dispatchStartedAtMs, undefined);
    }
    const consented = reduceUrlOperationCommand(first, command(first), 2000).record;
    assert.equal(reduceUrlOperationCommand(consented, navigate(consented, 'a'), first.deadlineMs).record.authorizationEnd, 'timed_out');
    assert.equal(reduceUrlOperationCommand(first, command(first), first.createdAtMs - 1).reason, 'stale');
});
test('Stop closes delivery without generating a model result, while already delivered historical records stay delivered', () => {
    const record = operationRecord();
    const stopped = closeAuthorizationForLifecycle(record, 'stopped');
    assert.equal(stopped.record.phase, 'closed'); assert.equal(stopped.record.outcome, undefined);
    assert.equal(closeAuthorizationForLifecycle(stopped.record, 'stopped').changed, false);
    assert.equal(complete(stopped.record, ['a', 'b']).changed, false);
    assert.equal(reduceUrlOperationCommand(stopped.record, command(record), 2000).changed, false);
    const content = 'Authorization cancelled.', digest = createHash('sha256').update(content).digest('hex');
    const delivered = operationRecord({ phase: 'delivered', outcome: { resultType: 'failure', content, digest }, deliveryEvidence: { toolCallId: record.toolCallId, resultDigest: digest, eventId: 'runtime-event' } });
    assert.equal(closeAuthorizationForLifecycle(delivered, 'stopped').changed, false);
});
test('no required-set loss can turn the gate into a vacuous authorization', () => {
    const record = operationRecord();
    assert.equal(isAuthorizationGateReady({ ...record, requirements: [] }), false);
    assert.equal(isAuthorizationGateReady({ ...record, requirements: [record.requirements[0], record.requirements[0]] }), false);
    assert.equal(isAuthorizationGateReady({ ...record, authorizationRequired: false, requirements: [] }), true);
});
