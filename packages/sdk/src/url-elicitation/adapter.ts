import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ElicitRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';

export const URL_ELICITATION_PROTOCOL = '2025-11-25';
export const CONTROLLED_SERVER_CAPABILITY = 'io.pilotswarm/url-elicitation';
export const CONTROLLED_SERVER_CONTRACT = Object.freeze({
    version: 1, noEffectPrepare: true, authenticatedStatus: true,
    operationScopedDedup: true, resultReplay: true,
});
export interface ControlledServerConfig {
    serverKey: string;
    endpoint: string;
    headers?: Readonly<Record<string, string>>;
    tools: readonly string[];
    timeoutMs?: number;
}
export class ControlledServerError extends Error {
    constructor(readonly code: 'configuration' | 'connection' | 'protocol' | 'capability' | 'discovery' | 'closed') {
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
/** Bound bytes before JSON/SSE parsing, including chunked and compressed responses. */
export const boundedMcpFetch: typeof globalThis.fetch = async (input, init) => {
    const signals = [AbortSignal.timeout(10_000)];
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
function canonical(value: unknown): string {
    return JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
        ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
}
const MAX_SCHEMA_BYTES = 256 * 1024;

/** Single-use connection, inert until explicitly constructed by the opt-in integration. No protected calls here. */
export class ControlledMcpClient {
    private readonly client: Client;
    private readonly transport: StreamableHTTPClientTransport;
    private readonly config: ControlledServerConfig;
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
            config.tools.some(name => !/^[A-Za-z0-9_.-]{1,128}$/.test(name)) ||
            new Set(config.tools).size !== config.tools.length ||
            (config.timeoutMs !== undefined && (!Number.isInteger(config.timeoutMs) || config.timeoutMs < 1 || config.timeoutMs > 10_000))) {
            throw new ControlledServerError('configuration');
        }
        this.config = { ...config, tools: [...config.tools], headers: { ...config.headers } };
        this.client = new Client({ name: 'pilotswarm-controlled', version: '1' }, { capabilities: { elicitation: { url: {} } } });
        // The server must report consent requirements through the no-effect prepare contract.
        // An unsolicited elicitation request never opens navigation or dispatches work.
        this.client.setRequestHandler(ElicitRequestSchema, async () => ({ action: 'decline' as const }));
        this.transport = factory ? factory(endpoint, { ...config.headers }, boundedMcpFetch) : new StreamableHTTPClientTransport(endpoint, {
            fetch: boundedMcpFetch,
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
            const schemaHash = createHash('sha256').update(canonical(tools)).digest('hex');
            this.snapshot = { serverKey: this.config.serverKey, protocol: URL_ELICITATION_PROTOCOL, schemaHash, tools: structuredClone(tools) };
            return structuredClone(this.snapshot);
        } catch (error) {
            const wasConnected = this.connected;
            await this.close();
            if (error instanceof ControlledServerError) throw error;
            throw new ControlledServerError(wasConnected ? 'discovery' : 'connection');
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
