import { CONTROLLED_CORRELATION_META, CONTROLLED_METHODS, EphemeralControlledResult, EphemeralUrlRequired, type ControlledInvocation, type CommittedDispatch, type ControlledReply } from './operation-contract.js';
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ElicitRequestSchema, McpError, type Tool } from '@modelcontextprotocol/sdk/types.js';

export const URL_ELICITATION_PROTOCOL = '2025-11-25';
export const CONTROLLED_SERVER_CAPABILITY = 'io.pilotswarm/url-elicitation';
export const CONTROLLED_SERVER_CONTRACT = Object.freeze({
    version: 1, noEffectPrepare: true, authenticatedStatus: true,
    operationScopedDedup: true, resultReplay: true, challengeReplay: true, generationFencing: true, generationResolution: true,
});
export interface ControlledServerConfig {
    serverKey: string;
    endpoint: string;
    headers?: Readonly<Record<string, string>>;
    tools: readonly string[];
    timeoutMs?: number;
}
export class ControlledServerError extends Error {
    constructor(readonly code: 'configuration' | 'connection' | 'protocol' | 'capability' | 'discovery' | 'closed' | 'request' | 'admission' | 'busy') {
        super(`Controlled MCP server refused: ${code}`);
        this.name = 'ControlledServerError';
    }
}
/** Process-local injection only; never serialize a transport or its credentials. */
export type ControlledTransportFactory = (endpoint: URL, headers: Record<string, string>, fetch: typeof globalThis.fetch) => StreamableHTTPClientTransport;
export interface ControlledDeclarationSnapshot {
    readonly serverKey: string;
    readonly protocol: typeof URL_ELICITATION_PROTOCOL;
    readonly schemaHash: string;
    readonly tools: readonly Tool[];
}
const MAX_TOOLS = 64;
export function controlledToolSnapshotHash(tools: readonly Tool[]): string { return createHash('sha256').update(canonical(tools)).digest('hex'); }
/** Bound bytes before JSON/SSE parsing, including chunked and compressed responses. */
function fetchWithBudget(budgetMs: () => number): typeof globalThis.fetch {
return async (input, init) => {
    const signals = [AbortSignal.timeout(init?.method === 'GET' ? 60_000 : budgetMs())];
    if (init?.signal) signals.push(init.signal);
    else if (input instanceof Request) signals.push(input.signal);
    const response = await globalThis.fetch(input, { ...init, signal: AbortSignal.any(signals) });
    if (!response.body) return response;
    let bytes = 0;
    const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
            bytes += chunk.byteLength;
            if (bytes > MAX_SCHEMA_BYTES) throw new Error('MCP response exceeds limit');
            controller.enqueue(chunk);
        },
    }));
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
};
}
export const boundedMcpFetch = fetchWithBudget(() => 10_000);
function canonical(value: unknown): string {
    return JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
        ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
}
const MAX_SCHEMA_BYTES = 256 * 1024;

/** Single-use connection, inert until explicitly constructed by the opt-in integration. Protected dispatch requires a committed owner admission. */
export class ControlledMcpClient {
    private readonly client: Client;
    private readonly transport: StreamableHTTPClientTransport;
    private readonly config: ControlledServerConfig;
    private requestBudgetMs = 10_000;
    private requesting = false;
    private connected = false;
    private closed = false;
    private discovering?: Promise<ControlledDeclarationSnapshot>;
    private snapshot?: ControlledDeclarationSnapshot;

    constructor(config: ControlledServerConfig, factory?: ControlledTransportFactory) {
        let endpoint: URL;
        try { endpoint = new URL(config.endpoint); } catch { throw new ControlledServerError('configuration'); }
        if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.hash ||
            !/^[A-Za-z0-9_.-]{1,128}$/.test(config.serverKey) ||
            !config.tools.length || config.tools.length > MAX_TOOLS ||
            config.tools.some(name => !/^[A-Za-z0-9_.-]{1,128}$/.test(name) || (Object.values(CONTROLLED_METHODS) as readonly string[]).includes(name)) ||
            new Set(config.tools).size !== config.tools.length ||
            (config.timeoutMs !== undefined && (!Number.isInteger(config.timeoutMs) || config.timeoutMs < 1 || config.timeoutMs > 10_000))) {
            throw new ControlledServerError('configuration');
        }
        this.config = { ...config, tools: [...config.tools], headers: { ...config.headers } };
        this.client = new Client({ name: 'pilotswarm-controlled', version: '1' }, { capabilities: { elicitation: { url: {} } } });
        // The server must report consent requirements through the no-effect prepare contract.
        // An unsolicited elicitation request never opens navigation or dispatches work.
        this.client.setRequestHandler(ElicitRequestSchema, async () => ({ action: 'decline' as const }));
        const fetch = fetchWithBudget(() => this.requestBudgetMs);
        this.transport = factory ? factory(endpoint, { ...config.headers }, fetch) : new StreamableHTTPClientTransport(endpoint, {
            fetch,
            requestInit: { headers: { ...config.headers }, redirect: 'error' },
            reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
        });
    }

    async discover(): Promise<ControlledDeclarationSnapshot> {
        if (this.closed) throw new ControlledServerError('closed');
        if (this.snapshot) return structuredClone(this.snapshot);
        // A rejected discovery closes this single-use instance; its promise is never retried.
        this.discovering ??= this.discoverOnce();
        return structuredClone(await this.discovering);
    }

    private async discoverOnce(): Promise<ControlledDeclarationSnapshot> {
        try {
            if (!this.connected) {
                await this.client.connect(this.transport, { timeout: this.config.timeoutMs ?? 10_000 });
                if (this.transport.protocolVersion !== URL_ELICITATION_PROTOCOL) throw new ControlledServerError('protocol');
                const advertised = this.client.getServerCapabilities()?.experimental?.[CONTROLLED_SERVER_CAPABILITY];
                if (!advertised || Object.entries(CONTROLLED_SERVER_CONTRACT).some(([key, value]) =>
                    (advertised as Record<string, unknown>)[key] !== value)) throw new ControlledServerError('capability');
                this.connected = true;
            }
            const result = await this.client.listTools({}, { timeout: this.config.timeoutMs ?? 10_000 });
            if (result.nextCursor || result.tools.length > MAX_TOOLS || Buffer.byteLength(JSON.stringify(result)) > MAX_SCHEMA_BYTES) {
                throw new ControlledServerError('discovery');
            }
            const names = new Set(result.tools.map(tool => tool.name));
            if (names.size !== result.tools.length || this.config.tools.some(name => !names.has(name))) throw new ControlledServerError('discovery');
            const tools = this.config.tools.map(name => result.tools.find(tool => tool.name === name)!);
            const schemaHash = controlledToolSnapshotHash(tools);
            this.snapshot = { serverKey: this.config.serverKey, protocol: URL_ELICITATION_PROTOCOL, schemaHash, tools: structuredClone(tools) };
            return structuredClone(this.snapshot);
        } catch (error) {
            const wasConnected = this.connected;
            await this.close();
            if (error instanceof ControlledServerError) throw error;
            throw new ControlledServerError(wasConnected ? 'discovery' : 'connection');
        }
    }

    /** Every invocation starts with the server-enforced no-effect method, even with a valid grant. */
    async prepare(input: ControlledInvocation): Promise<ControlledReply> {
        return this.controlledRequest('prepare', input);
    }

    async authorizationStatus(input: ControlledInvocation): Promise<ControlledReply> {
        return this.controlledRequest('status', input);
    }

    /** Fences this generation without a protected effect; returns known applied or definitively not applied. */
    async resolveGeneration(input: ControlledInvocation): Promise<ControlledReply> {
        return this.controlledRequest('resolve', input);
    }

    async dispatch(input: ControlledInvocation, admission: CommittedDispatch): Promise<ControlledReply> {
        return this.controlledRequest('dispatch', input, admission);
    }

    private async controlledRequest(method: keyof typeof CONTROLLED_METHODS, input: ControlledInvocation, admission?: CommittedDispatch): Promise<ControlledReply> {
        if (this.closed) throw new ControlledServerError('closed');
        if (this.requesting) throw new ControlledServerError('busy');
        let invocation: ControlledInvocation;
        try {
            invocation = JSON.parse(JSON.stringify(input));
            if (invocation.serverKey !== this.config.serverKey || !this.config.tools.includes(invocation.tool) ||
                !Number.isSafeInteger(invocation.generation) || invocation.generation < 1 ||
                ![invocation.operationId, invocation.argumentsDigest, invocation.configurationDigest].every(value => /^[a-f0-9]{64}$/.test(value)) ||
                !invocation.arguments || Array.isArray(invocation.arguments) || typeof invocation.arguments !== 'object' ||
                Buffer.byteLength(JSON.stringify(invocation)) > 64 * 1024) throw new Error();
        } catch { throw new ControlledServerError('configuration'); }
        if (method === 'dispatch' && (!admission || admission.phase !== 'dispatching' ||
            (['operationId', 'serverKey', 'generation', 'tool', 'argumentsDigest', 'configurationDigest'] as const)
                .some(key => admission[key] !== invocation[key]))) throw new ControlledServerError('admission');
        this.requesting = true;
        try {
            await this.discover();
            this.requestBudgetMs = method === 'dispatch' ? 60_000 : this.config.timeoutMs ?? 10_000;
            const result = await this.client.callTool({ name: CONTROLLED_METHODS[method], arguments: {
                ...invocation, idempotencyKey: invocation.operationId,
            } }, undefined, { timeout: this.requestBudgetMs });
            if (result.isError || !Array.isArray(result.content) || result.content.length !== 1 || result.content[0].type !== 'text' ||
                typeof result.content[0].text !== 'string' || Buffer.byteLength(result.content[0].text) > 16 * 1024) {
                throw new ControlledServerError('request');
            }
            const value = JSON.parse(result.content[0].text);
            this.assertReplyIdentity(value, invocation);
            const states = method === 'prepare' ? ['ready', 'completed'] : method === 'status' ? ['pending', 'authorized', 'completed'] : method === 'resolve' ? ['completed', 'not_applied'] : ['completed'];
            if (typeof value.state !== 'string' || !states.includes(value.state)) throw new ControlledServerError('request');
            return new EphemeralControlledResult(value);
        } catch (error) {
            if (error instanceof McpError && error.code === -32042) {
                // SDK 1.29.0 keeps elicitation items but discards other top-level -32042 data.
                // MCP URL params support namespaced _meta; fence every item before reconstructing context.
                try {
                    const items = (error.data as { elicitations?: unknown } | undefined)?.elicitations;
                    if (!Array.isArray(items) || items.length < 1 || items.length > 2) throw new Error();
                    for (const item of items) this.assertReplyIdentity(item?._meta?.[CONTROLLED_CORRELATION_META], invocation);
                    return new EphemeralUrlRequired({
                        serverKey: invocation.serverKey, operationId: invocation.operationId,
                        generation: invocation.generation, elicitations: items,
                    });
                } catch { await this.close(); throw new ControlledServerError('request'); }
            }
            await this.close();
            if (error instanceof ControlledServerError) throw error;
            // Ambiguous dispatch failures are reconciled by the owner under this same key, never retried here.
            throw new ControlledServerError('request');
        } finally {
            this.requestBudgetMs = 10_000;
            this.requesting = false;
        }
    }

    private assertReplyIdentity(value: unknown, invocation: ControlledInvocation): asserts value is Record<string, unknown> {
        if (!value || typeof value !== 'object' || Array.isArray(value) ||
            (['operationId', 'serverKey', 'generation'] as const).some(key => (value as Record<string, unknown>)[key] !== invocation[key])) {
            throw new ControlledServerError('request');
        }
    }

    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        this.connected = false;
        this.snapshot = undefined;
        try { if (this.transport.sessionId) await this.transport.terminateSession(); } catch { /* Best effort, no raw errors. */ }
        try { await this.client.close(); } catch { /* Never expose transport errors or credentials. */ }
    }
}
