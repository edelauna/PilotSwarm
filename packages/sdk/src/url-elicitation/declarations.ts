import { CONTROLLED_METHODS } from './operation-contract.js';
import { createHash } from 'node:crypto';
import type { Tool, PermissionHandler, PermissionRequest, PermissionRequestResult, AttributedPermissionResult } from '@github/copilot-sdk';
import { controlledToolSnapshotHash, URL_ELICITATION_PROTOCOL, type ControlledDeclarationSnapshot } from './adapter.js';
import { COPILOT_NATIVE_TOOL_NAMES } from '../reserved-tool-names.js';

export const CONTROLLED_TOOL_METADATA = 'io.pilotswarm/url-elicitation';
const MAX_MANIFEST_BYTES = 256 * 1024, MAX_DECLARATIONS = 256;
export interface ControlledDeclarationSource { id: string; revision: string; }
interface Entry {
    source: ControlledDeclarationSource;
    sdkName: string; serverKey: string; serverName: string; toolName: string; schemaHash: string;
    readOnly: boolean; title: string; definition: Tool; wireHash: string;
}
export type ControlledToolBinding = Readonly<Omit<Entry, 'definition'>>;
export class ControlledDeclarationError extends Error {
    constructor(readonly code: 'invalid_declaration' | 'collision' | 'changed_declaration') { super(`Controlled tool refused: ${code}`); }
}
const label = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= 256 && Buffer.from(value).toString('utf8') === value && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]|\p{Cf}|:\/\//u.test(value);
const token = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(value);
const hash = (value: unknown): string => createHash('sha256').update(JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)).digest('hex');
/** Stable aliases do not depend on schema changes or connection credentials. */
export function controlledToolSdkName(serverKey: string, toolName: string): string {
    if (!token(serverKey) || !token(toolName)) throw new ControlledDeclarationError('invalid_declaration');
    return `url_${serverKey.replace(/[^A-Za-z0-9_]/g, '_').slice(0, 16)}_${toolName.replace(/[^A-Za-z0-9_]/g, '_').slice(0, 24)}_${hash([serverKey, toolName]).slice(0, 12)}`;
}
function sameKeys(value: unknown, keys: string[]): boolean {
    return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join(',') === [...keys].sort().join(',');
}
function once(result: PermissionRequestResult | AttributedPermissionResult, binding: ControlledToolBinding): PermissionRequestResult | AttributedPermissionResult {
    const convert = (decision: PermissionRequestResult): PermissionRequestResult => {
        if (decision.kind === 'approve-once') return decision;
        if (decision.kind === 'approved') return { kind: 'approve-once' };
        if (decision.kind === 'approve-for-session' && decision.domain !== undefined) return { kind: 'reject', feedback: 'The policy approval does not cover this MCP tool.' };
        if (['approve-for-session', 'approve-for-location', 'approved-for-session', 'approved-for-location'].includes(decision.kind)) {
            const approval = (decision as { approval?: { kind: string; serverName?: string; toolName?: string | null } }).approval;
            if ((decision.kind === 'approve-for-session' && approval === undefined) || (approval?.kind === 'mcp' && approval.serverName === binding.serverName &&
                (approval.toolName === null || approval.toolName === binding.toolName))) return { kind: 'approve-once' };
            return { kind: 'reject', feedback: 'The policy approval does not cover this MCP tool.' };
        }
        // These are URL-only and filesystem-only decisions in the pinned SDK, not approvals for an MCP request.
        if (decision.kind === 'approve-permanently' || decision.kind === 'approve-read-only-for-session') return { kind: 'reject', feedback: 'The policy approval does not cover this MCP tool.' };
        return decision;
    };
    return result.kind === 'attributed' ? { ...result, result: convert(result.result) } : convert(result);
}
/** Pins public declaration data only. Credentials, endpoints and handlers are never part of this manifest. */
export class ControlledToolDeclarations {
    readonly #entries: ReadonlyMap<string, Entry>;
    private constructor(entries: Entry[], reservedNames: readonly string[]) {
        try {
            if (!Array.isArray(entries) || entries.length > MAX_DECLARATIONS || Buffer.byteLength(JSON.stringify({ version: 1, entries })) > MAX_MANIFEST_BYTES) throw new Error();
            const reserved = new Set<string>([...COPILOT_NATIVE_TOOL_NAMES, ...reservedNames]), bound = new Set<string>(), originalNames = new Set<string>();
            const serverContexts = new Map<string, string>();
            const map = new Map<string, Entry>();
            for (const input of entries) {
                if (!sameKeys(input, ['source', 'sdkName', 'serverKey', 'serverName', 'toolName', 'schemaHash', 'readOnly', 'title', 'definition', 'wireHash']) ||
                    !sameKeys(input.source, ['id', 'revision']) || !label(input.source.id) || !label(input.source.revision) || !token(input.serverKey) || !label(input.serverName) || !token(input.toolName) || (Object.values(CONTROLLED_METHODS) as readonly string[]).includes(input.toolName) || input.sdkName !== controlledToolSdkName(input.serverKey, input.toolName) ||
                    !/^[a-f0-9]{64}$/.test(input.schemaHash) || typeof input.readOnly !== 'boolean' || typeof input.title !== 'string') throw new Error();
                const definition = input.definition;
                if (!sameKeys(definition, ['name', 'title', 'description', 'parameters', 'defer', 'metadata']) || definition.name !== input.sdkName || definition.defer !== 'never' ||
                    definition.title !== input.title || typeof definition.description !== 'string' || !definition.parameters || typeof definition.parameters !== 'object' || Array.isArray(definition.parameters) ||
                    !sameKeys(definition.metadata, [CONTROLLED_TOOL_METADATA]) ||
                    hash(definition.metadata?.[CONTROLLED_TOOL_METADATA]) !== hash({ version: 1, serverKey: input.serverKey, serverName: input.serverName, source: input.source, toolName: input.toolName, schemaHash: input.schemaHash, readOnly: input.readOnly, hasHandler: false }) || hash(definition) !== input.wireHash) throw new Error();
                const serverContext = hash([input.serverName, input.source, input.schemaHash]);
                if (serverContexts.has(input.serverKey) && serverContexts.get(input.serverKey) !== serverContext) throw new ControlledDeclarationError('collision');
                serverContexts.set(input.serverKey, serverContext);
                const originalName = JSON.stringify([input.serverName, input.toolName]);
                if (originalNames.has(originalName)) throw new ControlledDeclarationError('collision');
                originalNames.add(originalName);
                if (reserved.has(input.sdkName) || map.has(input.sdkName) || bound.has(`${input.serverKey}:${input.toolName}`)) throw new ControlledDeclarationError('collision');
                bound.add(`${input.serverKey}:${input.toolName}`); map.set(input.sdkName, structuredClone(input));
            }
            this.#entries = map; Object.freeze(this);
        } catch (error) {
            if (error instanceof ControlledDeclarationError) throw error;
            throw new ControlledDeclarationError('invalid_declaration');
        }
    }
    static create(servers: readonly { serverName: string; source: ControlledDeclarationSource; snapshot: ControlledDeclarationSnapshot }[], reservedNames: readonly string[] = []): ControlledToolDeclarations {
        try {
            if (!Array.isArray(servers) || servers.length > 32) throw new ControlledDeclarationError('invalid_declaration');
            const entries: Entry[] = [], serverKeys = new Set<string>();
            for (const { serverName, source, snapshot } of servers) {
                if (serverKeys.has(snapshot.serverKey)) throw new ControlledDeclarationError('collision');
                serverKeys.add(snapshot.serverKey);
                if (!sameKeys(source, ['id', 'revision']) || !label(source.id) || !label(source.revision) || !label(serverName) || !token(snapshot.serverKey) || snapshot.protocol !== URL_ELICITATION_PROTOCOL ||
                    snapshot.tools.length > 64 || controlledToolSnapshotHash(snapshot.tools) !== snapshot.schemaHash) throw new ControlledDeclarationError('invalid_declaration');
                for (const tool of snapshot.tools) {
                    const sdkName = controlledToolSdkName(snapshot.serverKey, tool.name);
                    const definition: Tool = { name: sdkName, title: tool.title ?? tool.name, description: tool.description ?? '', parameters: structuredClone(tool.inputSchema), defer: 'never',
                        metadata: { [CONTROLLED_TOOL_METADATA]: { version: 1, serverKey: snapshot.serverKey, serverName, source: structuredClone(source), toolName: tool.name, schemaHash: snapshot.schemaHash, readOnly: tool.annotations?.readOnlyHint === true, hasHandler: false } } };
                    entries.push({ sdkName, serverKey: snapshot.serverKey, serverName, source: structuredClone(source), toolName: tool.name, schemaHash: snapshot.schemaHash,
                        readOnly: tool.annotations?.readOnlyHint === true, title: tool.title ?? tool.name, definition, wireHash: hash(definition) });
                    if (entries.length > MAX_DECLARATIONS) throw new ControlledDeclarationError('invalid_declaration');
                }
            }
            return new ControlledToolDeclarations(entries, reservedNames);
        } catch (error) { if (error instanceof ControlledDeclarationError) throw error; throw new ControlledDeclarationError('invalid_declaration'); }
    }
    static restore(encoded: string, reservedNames: readonly string[] = []): ControlledToolDeclarations {
        try {
            if (typeof encoded !== 'string' || Buffer.byteLength(encoded) > MAX_MANIFEST_BYTES) throw new Error();
            const manifest = JSON.parse(encoded);
            if (!sameKeys(manifest, ['version', 'entries']) || manifest.version !== 1) throw new Error();
            return new ControlledToolDeclarations(manifest.entries, reservedNames);
        } catch (error) { if (error instanceof ControlledDeclarationError) throw error; throw new ControlledDeclarationError('invalid_declaration'); }
    }
    encode(): string { return JSON.stringify({ version: 1, entries: [...this.#entries.values()] }); }
    tools(): Tool[] { return [...this.#entries.values()].map(entry => structuredClone(entry.definition)); }
    binding(sdkName: string): ControlledToolBinding | null {
        const entry = this.#entries.get(sdkName); if (!entry) return null;
        const { definition: _definition, ...binding } = entry;
        const copy = structuredClone(binding); Object.freeze(copy.source); return Object.freeze(copy);
    }
    assertSnapshot(snapshot: ControlledDeclarationSnapshot): void {
        if (snapshot.protocol !== URL_ELICITATION_PROTOCOL || ![...this.#entries.values()].some(entry => entry.serverKey === snapshot.serverKey) || controlledToolSnapshotHash(snapshot.tools) !== snapshot.schemaHash || [...this.#entries.values()].some(entry => entry.serverKey === snapshot.serverKey && entry.schemaHash !== snapshot.schemaHash)) throw new ControlledDeclarationError('changed_declaration');
    }
    /** Every composition layer calls this before adding handlers. A forged same-name definition fails closed. */
    preserveHandlerAbsence(tool: Tool, wrap: (tool: Tool) => Tool): Tool {
        const entry = this.#entries.get(tool.name);
        if (!entry) return wrap(tool);
        if (!sameKeys(tool, Object.keys(entry.definition)) || Object.hasOwn(tool, 'handler') || tool.handler !== undefined || ![Object.prototype, null].includes(Object.getPrototypeOf(tool)) || hash(tool) !== entry.wireHash) throw new ControlledDeclarationError('changed_declaration');
        return structuredClone(entry.definition);
    }
    /** Keep legacy handler identity unchanged when the feature is disabled. */
    // allowed must re-run original source visibility/revision, owner/agent grants and MCP filters using this pinned identity.
    permissionHandler(base: PermissionHandler, allowed: (binding: ControlledToolBinding) => boolean | Promise<boolean>, enabled = true): PermissionHandler {
        if (!enabled) return base;
        return async (request, invocation) => {
            if (request.kind !== 'custom-tool') return base(request, invocation);
            const binding = this.binding(request.toolName);
            if (!binding) return base(request, invocation);
            try {
                if (!await allowed(binding)) return { kind: 'reject', feedback: 'The original MCP grant is unavailable.' };
                const mapped: PermissionRequest & { canOfferSessionApproval: false } = { kind: 'mcp', serverName: binding.serverName, toolName: binding.toolName,
                    toolTitle: binding.title, readOnly: binding.readOnly, canOfferSessionApproval: false,
                    ...(request.args === undefined ? {} : { args: structuredClone(request.args) }),
                    ...(request.toolCallId === undefined ? {} : { toolCallId: request.toolCallId }),
                    ...(request.managedApprovalRequired === undefined ? {} : { managedApprovalRequired: request.managedApprovalRequired }),
                };
                const result = await base(mapped, invocation);
                if (!await allowed(binding)) return { kind: 'reject', feedback: 'The original MCP grant changed.' };
                return once(result, binding);
            } catch { return { kind: 'reject', feedback: 'Controlled tool permission unavailable.' }; }
        };
    }
}
