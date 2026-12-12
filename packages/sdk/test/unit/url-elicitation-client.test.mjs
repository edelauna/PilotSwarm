import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ListToolsRequestSchema, ElicitResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { ControlledMcpClient, CONTROLLED_SERVER_CAPABILITY, CONTROLLED_SERVER_CONTRACT } from '../../dist/url-elicitation/adapter.js';

async function fixture(options = {}) {
    let lists = 0;
    const methods = [];
    let declined;
    const capability = { ...CONTROLLED_SERVER_CONTRACT };
    if (options.omitCapability) delete capability[options.omitCapability];
    const server = new Server({ name: 'controlled-fixture', version: '1' }, { capabilities: {
        tools: {}, experimental: options.unsupported ? {} : { [CONTROLLED_SERVER_CAPABILITY]: capability },
    } });
    if (options.protocol) {
        const initialize = server._oninitialize.bind(server);
        server._oninitialize = async request => ({ ...await initialize(request), protocolVersion: options.protocol });
    }
    server.setRequestHandler(ListToolsRequestSchema, async () => {
        assert.deepEqual(server.getClientCapabilities().elicitation, { url: {} });
        lists++;
        if (options.form) {
            try { declined = await server.request({ method: 'elicitation/create', params: { mode: 'form', message: 'fixture', requestedSchema: { type: 'object', properties: {} } } }, ElicitResultSchema); }
            catch { declined = { rejected: true }; }
        }
        if (options.elicit) declined = await server.request({ method: 'elicitation/create', params: {
            mode: 'url', message: 'fixture', elicitationId: 'fixture', url: 'https://example.test/authorize?secret=DO_NOT_LOG',
        } }, ElicitResultSchema);
        return { tools: options.tools ?? [{ name: 'protected_write', inputSchema: { type: 'object' } }], ...(options.cursor ? { nextCursor: 'more' } : {}) };
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
    await server.connect(transport);
    const http = createServer(async (request, response) => {
        let body;
        if (request.method === 'POST') {
            const chunks = [];
            for await (const chunk of request) chunks.push(chunk);
            body = JSON.parse(Buffer.concat(chunks).toString());
            methods.push(body.method);
        }
        if (options.httpError) { response.writeHead(options.httpError); response.end('SECRET_RESPONSE'); return; }
        transport.handleRequest(request, response, body).catch(() => { if (!response.headersSent) response.writeHead(500); response.end(); });
    });
    await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
    const address = `http://127.0.0.1:${http.address().port}/mcp`;
    const client = new ControlledMcpClient({ serverKey: 'fixture', endpoint: 'https://example.test/mcp', tools: ['protected_write'], headers: { Authorization: 'SECRET_HEADER' } },
        (_endpoint, headers, fetch) => new StreamableHTTPClientTransport(new URL(address), { fetch, requestInit: { headers } }));
    return { client, methods, lists: () => lists, declined: () => declined, async close() {
        await client.close(); await server.close(); http.closeAllConnections(); await new Promise(resolve => http.close(resolve));
    } };
}

test('real MCP negotiation pins declarations, advertises URL capability, and declines unsolicited elicitation', async () => {
    const f = await fixture({ elicit: true });
    try {
        const first = await f.client.discover();
        assert.equal(first.protocol, '2025-11-25');
        assert.equal(first.schemaHash.length, 64);
        assert.deepEqual(f.declined(), { action: 'decline' });
        first.tools[0].name = 'tampered';
        assert.equal((await f.client.discover()).tools[0].name, 'protected_write');
        assert.equal(f.lists(), 1);
    } finally { await f.close(); }
});
for (const [name, options, code] of [
    ['older protocol', { protocol: '2025-06-18' }, 'protocol'],
    ['missing controlled capability', { unsupported: true }, 'capability'],
    ['unbounded pagination', { cursor: true }, 'discovery'],
]) test(`refuses ${name} without effect calls`, async () => {
    const f = await fixture(options);
    try { await assert.rejects(f.client.discover(), error => error.code === code && !error.message.includes('example.test')); }
    finally { await f.close(); }
    if (code !== 'discovery') assert.equal(f.lists(), 0);
});
test('rejects insecure configuration before opening transport', () => {
    let opened = false;
    assert.throws(() => new ControlledMcpClient({ serverKey: 'x', endpoint: 'http://example.test', tools: ['write'] }, () => { opened = true; }), /configuration/);
    assert.equal(opened, false);
});

test('concurrent discovery shares negotiation and close is terminal', async () => {
    const f = await fixture();
    try {
        const [a, b] = await Promise.all([f.client.discover(), f.client.discover()]);
        assert.deepEqual(a, b);
        assert.deepEqual(f.methods, ['initialize', 'notifications/initialized', 'tools/list']);
        assert.ok(!JSON.stringify(a).includes('SECRET_HEADER'));
        await f.client.close();
        await assert.rejects(f.client.discover(), error => error.code === 'closed');
    } finally { await f.close(); }
});
for (const httpError of [401, 500]) test(`HTTP ${httpError} is bounded and cannot retry a closed transport`, async () => {
    const f = await fixture({ httpError });
    try {
        await assert.rejects(f.client.discover(), error => error.code === 'connection' && !JSON.stringify(error).includes('SECRET'));
        await assert.rejects(f.client.discover(), error => error.code === 'closed');
    } finally { await f.close(); }
});
test('bounds response bytes before parsing oversized discovery', async () => {
    const f = await fixture({ tools: [{ name: 'protected_write', description: 'x'.repeat(300_000), inputSchema: { type: 'object' } }] });
    try { await assert.rejects(f.client.discover(), error => error.code === 'discovery'); }
    finally { await f.close(); }
});
test('canonical schema hash ignores server object key order and ignores non-selected tools', async () => {
    const a = await fixture({ tools: [{ name: 'protected_write', inputSchema: { type: 'object', properties: {} } }, { name: 'unselected', inputSchema: { type: 'object' } }] });
    const b = await fixture({ tools: [{ inputSchema: { properties: {}, type: 'object' }, name: 'protected_write' }] });
    try {
        const x = await a.client.discover(), y = await b.client.discover();
        assert.equal(x.schemaHash, y.schemaHash);
        assert.equal(x.tools.length, 1);
    } finally { await a.close(); await b.close(); }
});
test('missing configured tool fails closed', async () => {
    const f = await fixture({ tools: [] });
    try { await assert.rejects(f.client.discover(), error => error.code === 'discovery'); }
    finally { await f.close(); }
});

test('unadvertised form elicitation cannot obtain acceptance', async () => {
    const f = await fixture({ form: true });
    try { await f.client.discover(); assert.ok(f.declined().rejected || f.declined().action === 'decline'); }
    finally { await f.close(); }
});

for (const name of ['challengeReplay', 'generationFencing', 'generationResolution']) test(`rejects a server without ${name} before discovery`, async () => {
    const f = await fixture({ omitCapability: name });
    try { await assert.rejects(f.client.discover(), error => error.code === 'capability'); assert.equal(f.lists(), 0); }
    finally { await f.close(); }
});

test('internal prepare/status/dispatch methods cannot be selected as agent-facing declarations', () => {
    for (const name of ['pilotswarm_prepare', 'pilotswarm_authorization_status', 'pilotswarm_dispatch']) {
        assert.throws(() => new ControlledMcpClient({ serverKey: 'fixture', endpoint: 'https://example.test/mcp', tools: [name] }), error => error.code === 'configuration');
    }
});
