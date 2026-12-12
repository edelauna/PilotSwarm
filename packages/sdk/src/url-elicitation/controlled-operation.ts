import { ControlledMcpClient, ControlledServerError, type ControlledServerConfig, type ControlledTransportFactory } from './adapter.js';
import { type ControlledInvocation, type CommittedDispatch } from './operation-contract.js';
import { normalizeControlledReply, type NormalizedControlledReply } from './normalization.js';
import { ResultRedactionStore } from './redaction-store.js';
import { extractConnectionRedactionMaterial, extractRedactionMaterial, type RedactionBinding } from './result-redaction.js';
import { UrlElicitationKeyring } from './secrets.js';
import { AuthorizationUrlPolicy } from './url-policy.js';
function privateServerIdentity(server: ControlledServerConfig): Record<string, unknown> {
    return { transportIdentity: { serverKey: server.serverKey, endpoint: server.endpoint } };
}
/** Pin the non-header transport configuration without retaining its private endpoint in owner state. */
export function controlledServerIdentityDigest(keys: UrlElicitationKeyring, invocation: Pick<ControlledInvocation, 'operationId' | 'serverKey' | 'tool'>, server: ControlledServerConfig): string {
    return keys.configurationDigest(invocation, privateServerIdentity(server));
}
export interface ControlledOperationAccess {
    binding: RedactionBinding;
    invocation: ControlledInvocation;
    requiredIds: readonly string[];
    serverIdentityDigest: string;
    keys: UrlElicitationKeyring;
    redactions: ResultRedactionStore;
    urlPolicy: AuthorizationUrlPolicy;
    /** Read one process-private snapshot, shared by credential fingerprinting and the actual transport. */
    currentServer(): ControlledServerConfig;
    transportFactory?: ControlledTransportFactory;
}
/** Unreachable from deployed owners until U13. Contains arguments/configuration only in process-private fields. */
export class FilteredControlledOperation {
    readonly #access: ControlledOperationAccess;
    constructor(access: ControlledOperationAccess) {
        const binding = structuredClone(access.binding), invocation = structuredClone(access.invocation), requiredIds = [...access.requiredIds];
        if (binding.operationId !== invocation.operationId || binding.serverKey !== invocation.serverKey || access.urlPolicy.serverKey !== binding.serverKey) throw new Error('controlled_operation_identity');
        this.#access = { ...access, binding, invocation, requiredIds }; Object.freeze(this);
    }
    prepare(initial = false): Promise<NormalizedControlledReply> { return this.request('prepare', undefined, initial); }
    status(): Promise<NormalizedControlledReply> { return this.request('status'); }
    dispatch(admission: CommittedDispatch): Promise<NormalizedControlledReply> { return this.request('dispatch', admission); }
    resolve(): Promise<NormalizedControlledReply> { return this.request('resolve'); }
    private async request(method: 'prepare' | 'status' | 'dispatch' | 'resolve', admission?: CommittedDispatch, initial = false): Promise<NormalizedControlledReply> {
        const access = this.#access, server = structuredClone(access.currentServer());
        if (server.serverKey !== access.binding.serverKey || !server.tools.includes(access.invocation.tool)) throw new Error('controlled_operation_identity');
        if (method === 'dispatch' && !access.keys.matchesConfiguration(access.invocation.configurationDigest,
            { operationId: access.invocation.operationId, serverKey: access.invocation.serverKey, tool: access.invocation.tool }, { ...server })) throw new ControlledServerError('admission');
        if (!access.keys.matchesConfiguration(access.serverIdentityDigest, { operationId: access.invocation.operationId, serverKey: access.invocation.serverKey, tool: access.invocation.tool }, privateServerIdentity(server))) throw new ControlledServerError('admission');
        const credentials = extractConnectionRedactionMaterial(server.endpoint, server.headers ?? {});
        // A DB error or permanent closed-row conflict sends no discovery or operation request.
        await access.redactions.append(access.binding, credentials, access.keys, initial);
        const client = new ControlledMcpClient(server, access.transportFactory);
        try {
            const raw = method === 'prepare' ? await client.prepare(access.invocation) : method === 'status' ? await client.authorizationStatus(access.invocation) :
                method === 'resolve' ? await client.resolveGeneration(access.invocation) : await client.dispatch(access.invocation, admission!);
            if (raw.kind === 'url_required') {
                // First normalize structurally with a current filter; challenge parsing never releases a result string.
                const structuralFilter = await access.redactions.loadFilter(access.binding, access.keys);
                const challenge = await normalizeControlledReply(method, raw, access.invocation, access.requiredIds, structuralFilter);
                if (challenge.kind !== 'challenge') throw new Error('controlled_operation_challenge');
                await challenge.challenge.encryptWith(async urls => {
                    const validated = urls.map(item => access.urlPolicy.validate(item.url));
                    await access.redactions.append(access.binding, extractRedactionMaterial(validated, {}, access.invocation), access.keys);
                });
                if (method === 'status' || method === 'resolve') throw new ControlledServerError('request');
                return challenge;
            }
            // Never reuse the pre-send filter: another request may have appended credentials during this I/O.
            const latest = await access.redactions.loadFilter(access.binding, access.keys);
            return await normalizeControlledReply(method, raw, access.invocation, access.requiredIds, latest);
        } finally { await client.close(); }
    }
    toJSON(): never { throw new Error('controlled_operation_not_serializable'); }
}
