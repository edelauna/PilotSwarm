import { operationIdForInvocation } from '../../dist/url-elicitation/operation-contract.js';
export function operationRecord(patch = {}) {
    const record = {
        version: 1, revision: 1, sessionId: 'owner-session', serverKey: 'fixture', tool: 'protected_write', owner: { provider: 'test', subject: 'owner' }, generation: 1,
        argumentsDigest: 'a'.repeat(64), configurationDigest: 'b'.repeat(64), serverIdentityDigest: 'd'.repeat(64), declarationHash: 'c'.repeat(64), turnKey: 'committed-turn', sdkSessionId: 'sdk-session', sdkRequestId: 'sdk-request', toolCallId: 'tool-call',
        checkpoint: { version: 1, epoch: 1, blobKey: 'owner-session/epochs/1/manifest.json', published: true },
        createdAtMs: 1000, deadlineMs: 601000, phase: 'open', authorizationRequired: true,
        requirements: ['a', 'b'].map(elicitationId => ({ elicitationId, hostname: 'auth.example.test', consent: false, navigated: false, completed: false })),
        ...patch,
    };
    return { ...record, operationId: patch.operationId ?? operationIdForInvocation(record.sessionId, record.turnKey, record.toolCallId) };
}
