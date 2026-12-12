import { describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CopilotClient } from '@github/copilot-sdk';
import { ControlledToolDeclarations } from '../../src/url-elicitation/declarations.ts';
import { startControlledFixture } from '../helpers/controlled-mcp-fixture.mjs';
import { startScriptedModel } from '../helpers/scripted-model.mjs';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(read) {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) { const value = await read(); if (value) return value; await sleep(50); }
    throw new Error('sdk_declaration_observation_timeout');
}
async function harness(deny = false) {
    const root = await mkdtemp(join(tmpdir(), 'url-sdk-declarations-'));
    const fixture = await startControlledFixture(join(root, 'server.sqlite'));
    const snapshot = await fixture.client.discover(); await fixture.client.close();
    const declarations = ControlledToolDeclarations.create([{ serverName: 'original-mcp', source: { id: 'base:original-mcp', revision: 'base-r1' }, snapshot }]);
    const sdkName = declarations.tools()[0].name;
    const model = await startScriptedModel({ respond: (body, position) => position.step === 0 ? {
        tools: [{ name: body.tools.find(tool => tool.function?.name?.endsWith(sdkName)).function.name, args: { value: 'fixture' } }],
    } : { content: 'PERMISSION_DENIED' } });
    const observed = [];
    const base = request => {
        observed.push(request);
        if (request.kind !== 'mcp' || request.serverName !== 'original-mcp' || request.toolName !== 'protected_write') return { kind: 'reject', feedback: 'Unrecognized original permission.' };
        return deny ? { kind: 'reject', feedback: 'Original MCP policy denied.' } : { kind: 'approve-for-session', approval: { kind: 'mcp', serverName: request.serverName, toolName: request.toolName } };
    };
    const config = set => ({ model: 'fixture-model', provider: { type: 'openai', baseUrl: model.baseUrl, apiKey: 'synthetic', wireApi: 'completions' },
        availableTools: [sdkName], tools: set.tools(), onPermissionRequest: set.permissionHandler(base, binding => binding.serverName === 'original-mcp' && binding.toolName === 'protected_write' && binding.source.id === 'base:original-mcp' && binding.source.revision === 'base-r1') });
    const h = { root, fixture, declarations, sdkName, model, observed, config, client: null };
    h.newClient = () => new CopilotClient({ baseDirectory: join(root, 'copilot'), workingDirectory: root, logLevel: 'error' });
    h.close = async () => { try { await h.client?.stop(); } finally { await fixture.close(); await model.close(); await rm(root, { recursive: true, force: true }); } };
    return h;
}
describe('handlerless controlled declarations with the pinned real SDK/CLI', () => {
    it('creates a genuine pending external request after original MCP permission, with no direct server effect or model continuation', async () => {
        const h = await harness();
        try {
            h.client = h.newClient();
            const session = await h.client.createSession(h.config(h.declarations));
            const external = []; session.on(event => { if (event.type === 'external_tool.requested') external.push(event); });
            await session.send({ prompt: 'URL_DECLARATION Call the protected tool once.' });
            const pending = await until(async () => (await session.rpc.tools.listPendingRequests()).items[0]);
            expect(pending.toolName).toBe(h.sdkName); expect(pending.requestId).toBeTruthy(); expect(pending.toolCallId).toBeTruthy();
            expect(external).toHaveLength(1); expect(h.observed.some(request => request.kind === 'mcp' && request.serverName === 'original-mcp')).toBe(true);
            expect(h.observed.find(request => request.kind === 'mcp').args).toEqual({ value: 'fixture' });
            await sleep(200);
            expect(h.model.sessionRequests()).toHaveLength(1);
            expect((await h.fixture.command('inspect')).effects).toBe(0);
            expect((await h.fixture.command('inspect')).calls).toEqual([]);
            await session.abort();
        } finally { await h.close(); }
    }, 45_000);
    it('original MCP denial prevents external-call admission instead of being approved as an ordinary custom tool', async () => {
        const h = await harness(true);
        try {
            h.client = h.newClient();
            const session = await h.client.createSession(h.config(h.declarations));
            let external = 0, idle = false;
            session.on(event => { if (event.type === 'external_tool.requested') external++; if (event.type === 'session.idle') idle = true; });
            await session.send({ prompt: 'URL_DECLARATION_DENIED Call the protected tool once.' });
            await until(() => h.observed.some(request => request.kind === 'mcp'));
            await until(() => idle);
            expect((await session.rpc.tools.listPendingRequests()).items).toEqual([]); expect(external).toBe(0);
            expect((await h.fixture.command('inspect')).effects).toBe(0);
        } finally { await h.close(); }
    }, 45_000);
    it('restores pinned handlerless declarations on SDK resume without a new prompt or logical call', async () => {
        const h = await harness();
        try {
            h.client = h.newClient();
            let session = await h.client.createSession(h.config(h.declarations));
            await session.send({ prompt: 'URL_DECLARATION_RESUME Call the protected tool once.' });
            const original = await until(async () => (await session.rpc.tools.listPendingRequests()).items[0]);
            const sessionId = session.sessionId, manifest = h.declarations.encode();
            await h.client.stop(); h.client = h.newClient();
            const restored = ControlledToolDeclarations.restore(manifest);
            session = await h.client.resumeSession(sessionId, { ...h.config(restored), continuePendingWork: true });
            const pending = await until(async () => (await session.rpc.tools.listPendingRequests()).items[0]);
            expect(pending.requestId).toBe(original.requestId); expect(pending.toolCallId).toBe(original.toolCallId); expect(pending.toolName).toBe(h.sdkName);
            expect(h.model.sessionRequests()).toHaveLength(1);
            expect((await h.fixture.command('inspect')).effects).toBe(0);
            await session.abort();
        } finally { await h.close(); }
    }, 45_000);
    it('does not remember an MCP session approval for later controlled SDK calls', async () => {
        const h = await harness();
        try {
            h.model.setResponder((body, position) => position.step < 2 ? { tools: [{ name: body.tools.find(tool => tool.function?.name?.endsWith(h.sdkName)).function.name, args: { value: 'fixture' } }] } : { content: 'DONE' });
            h.client = h.newClient();
            const session = await h.client.createSession(h.config(h.declarations));
            await session.send({ prompt: 'URL_DECLARATION_ONCE Call the protected tool twice for this permission test.' });
            const first = await until(async () => (await session.rpc.tools.listPendingRequests()).items[0]);
            expect((await session.rpc.tools.handlePendingToolCall({ requestId: first.requestId, result: 'First fixture result.' })).success).toBe(true);
            const second = await until(async () => (await session.rpc.tools.listPendingRequests()).items.find(item => item.requestId !== first.requestId));
            expect(second.toolCallId).not.toBe(first.toolCallId);
            expect(h.observed.filter(request => request.kind === 'mcp')).toHaveLength(2);
            expect((await h.fixture.command('inspect')).effects).toBe(0);
            await session.abort();
        } finally { await h.close(); }
    }, 45_000);

});
