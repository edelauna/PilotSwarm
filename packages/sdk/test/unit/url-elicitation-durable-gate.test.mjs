import assert from 'node:assert/strict';
import { test } from 'node:test';
import { operationRecord } from '../helpers/url-operation-record.mjs';
import { checkLiveDispatch, admitDispatch } from '../../dist/url-elicitation/durable-gate.js';
import { bindingFor, closeAuthorizationForLifecycle } from '../../dist/url-elicitation/reducer.js';
import { recordDispatchOutcome, reopenAfterConfirmedRefusal } from '../../dist/url-elicitation/dispatch-outcome.js';
import { isUnresolved } from '../../dist/url-elicitation/owner-record.js';
import { UrlElicitationKeyring } from '../../dist/url-elicitation/secrets.js';
const keys = new UrlElicitationKeyring('fixture', { fixture: Buffer.alloc(32, 11).toString('base64') });
const args = { private: 'PRIVATE_ARG_CANARY' }, configuration = { endpoint: 'https://server.example.test/mcp', headers: { Authorization: 'Bearer PRIVATE_HEADER_CANARY' } };
function ready() {
    const first = operationRecord(), binding = { operationId: first.operationId, serverKey: first.serverKey, tool: first.tool };
    return { ...first, revision: 5, argumentsDigest: keys.argumentsDigest(binding, args), configurationDigest: keys.configurationDigest(binding, configuration),
        requirements: first.requirements.map(item => ({ ...item, consent: true, navigated: true, completed: true })) };
}
const live = record => ({ arguments: args, configuration, declarationHash: record.declarationHash, grantsAllowed: true, owner: record.owner,
    pending: { sdkSessionId: record.sdkSessionId, sdkRequestId: record.sdkRequestId, toolCallId: record.toolCallId, tool: record.tool, publishedCheckpoint: true } });
test('fresh exact live grants/configuration/keyed arguments/declaration/invocation admit one dispatch decision', () => {
    const record = ready(), proof = checkLiveDispatch(record, live(record), keys, 2000);
    const admitted = admitDispatch(record, proof, 2000);
    assert.equal(admitted.phase, 'dispatching'); assert.equal(admitted.dispatchStartedAtMs, 2000);
    assert.equal(admitted.revision, record.revision + 1);
    assert.doesNotMatch(JSON.stringify(proof), /PRIVATE_ARG_CANARY|PRIVATE_HEADER_CANARY|https:/);
});
test('changed live grants, headers, arguments, schema, owner and exact pending invocation fail before dispatch', () => {
    const record = ready();
    for (const patch of [{ grantsAllowed: false }, { configuration: { ...configuration, headers: { Authorization: 'changed' } } }, { arguments: { private: 'changed' } }, { declarationHash: 'f'.repeat(64) }, { owner: { provider: 'test', subject: 'other' } }, { pending: null }]) {
        const outcome = admitDispatch(record, checkLiveDispatch(record, { ...live(record), ...patch }, keys, 2000), 2000);
        assert.equal(outcome.phase, 'outcome-recorded'); assert.equal(outcome.dispatchStartedAtMs, undefined);
        assert.equal(outcome.outcome.resultType, 'failure');
    }
});
test('an expired gate wins ties and a cached or future check cannot admit after a replay delay', () => {
    const record = ready(), proof = checkLiveDispatch(record, live(record), keys, 2000);
    assert.equal(admitDispatch(record, proof, record.deadlineMs).authorizationEnd, 'timed_out');
    assert.equal(admitDispatch(record, proof, 8000), record);
    assert.equal(admitDispatch(record, { ...proof, checkedAtMs: 10_001 }, 8000), record);
    const missingNavigation = { ...record, requirements: record.requirements.map(item => ({ ...item, navigated: false })) };
    assert.equal(admitDispatch(missingNavigation, proof, 2000).phase, 'open');
});
test('ambiguous dispatch persists unknown instead of manufacturing a failure or freeing protected capacity', () => {
    const record = ready(), admitted = admitDispatch(record, checkLiveDispatch(record, live(record), keys, 2000), 2000);
    const unknown = recordDispatchOutcome(admitted, { ...bindingFor(admitted), kind: 'unknown' });
    assert.equal(unknown.phase, 'effect_unknown'); assert.equal(unknown.outcome, undefined); assert.equal(isUnresolved(unknown), true);
    const closed = closeAuthorizationForLifecycle(unknown, 'stopped').record;
    assert.equal(closed.phase, 'closed'); assert.equal(isUnresolved(closed), true);
    const known = recordDispatchOutcome(closed, { ...bindingFor(closed), kind: 'completed', content: 'effect_done' });
    assert.equal(known.phase, 'closed'); assert.equal(known.outcome.content, 'effect_done'); assert.equal(isUnresolved(known), false);
    assert.equal(recordDispatchOutcome(known, { ...bindingFor(known), kind: 'completed', content: 'different filtered text' }), known);
    assert.throws(() => recordDispatchOutcome(known, { ...bindingFor(known), kind: 'not_applied', content: 'Operation not executed.' }), /conflicting_dispatch_outcome/);
});
test('late outcomes for another generation are inert and confirmed no-effect refusal produces a bounded failure', () => {
    const record = ready(), admitted = admitDispatch(record, checkLiveDispatch(record, live(record), keys, 2000), 2000);
    assert.equal(recordDispatchOutcome(admitted, { ...bindingFor(admitted), generation: 2, kind: 'completed', content: 'wrong' }), admitted);
    const refused = recordDispatchOutcome(admitted, { ...bindingFor(admitted), kind: 'not_applied', content: 'Operation not executed.' });
    assert.equal(refused.effectResolution, 'not_applied'); assert.equal(refused.outcome.resultType, 'failure');
    assert.equal(refused.phase, 'outcome-recorded');
});
test('private configuration HMAC remains verifiable through key rotation and never exposes credential hashes without a key', () => {
    const record = ready();
    const rotated = new UrlElicitationKeyring('new', { fixture: Buffer.alloc(32, 11).toString('base64'), new: Buffer.alloc(32, 12).toString('base64') });
    assert.equal(rotated.matchesConfiguration(record.configurationDigest, { operationId: record.operationId, serverKey: record.serverKey, tool: record.tool }, configuration), true);
    assert.equal(checkLiveDispatch(record, live(record), rotated, 2000).configurationMatches, true);
});

test('definitive correlated refusal resets every fact for a successor generation without extending the deadline or changing operation', () => {
    const record = ready(), admitted = admitDispatch(record, checkLiveDispatch(record, live(record), keys, 2000), 2000);
    const next = reopenAfterConfirmedRefusal(admitted, bindingFor(admitted), [{ elicitationId: 'new-auth', hostname: 'auth.example.test' }], 2100);
    assert.equal(next.phase, 'open'); assert.equal(next.generation, admitted.generation + 1);
    assert.equal(next.operationId, admitted.operationId); assert.equal(next.deadlineMs, admitted.deadlineMs);
    assert.equal(next.effectResolution, 'not_applied'); assert.equal(next.dispatchStartedAtMs, admitted.dispatchStartedAtMs);
    assert.deepEqual(next.requirements[0], { elicitationId: 'new-auth', hostname: 'auth.example.test', consent: false, navigated: false, completed: false });
    assert.equal(reopenAfterConfirmedRefusal(admitted, bindingFor(admitted), next.requirements, admitted.deadlineMs), admitted);
    const unknown = recordDispatchOutcome(admitted, { ...bindingFor(admitted), kind: 'unknown' });
    assert.equal(reopenAfterConfirmedRefusal(unknown, bindingFor(unknown), next.requirements, 2100), unknown);
});

test('configuration hashing omits unset optional properties while exact argument hashing stays strict', () => {
    const record = ready(), binding = { operationId: record.operationId, serverKey: record.serverKey, tool: record.tool };
    assert.equal(keys.configurationDigest(binding, { ...configuration, optional: undefined }), record.configurationDigest);
    assert.throws(() => keys.argumentsDigest(binding, { optional: undefined }));
});
