// A real MCP transport with one read-only mock tool. There is no custom status API.
import { createServer } from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema, McpError, UrlElicitationRequiredError } from '@modelcontextprotocol/sdk/types.js';

export async function startMockMcp({ failureAtCall, elicitationUrl, reportText = 'Report ready.' } = {}) {
    let authorized = false;
    let calls = 0;
    const connections = new Set();
    const http = createServer(async (req, res) => {
        const server = new Server({ name: 'mock-report-server', version: '1' }, { capabilities: { tools: {} } });
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        connections.add(transport);
        server.setRequestHandler(ListToolsRequestSchema, async () => ({
            tools: [{ name: 'read_report', inputSchema: { type: 'object', properties: {} } }],
        }));
        server.setRequestHandler(CallToolRequestSchema, async () => {
            calls++;
            if (calls === failureAtCall) throw new McpError(-32603, 'MOCK_ERROR_ONLY https://auth.example.test/private');
            if (!authorized) throw new UrlElicitationRequiredError([{
                mode: 'url', elicitationId: 'mock-external-step',
                url: elicitationUrl ?? 'https://auth.example.test/start?token=MOCK_URL_ONLY',
                message: 'Complete the external step, then request Retry.',
            }]);
            return { content: [{ type: 'text', text: reportText }] };
        });
        res.on('close', () => { connections.delete(transport); void transport.close(); void server.close(); });
        try { await server.connect(transport); await transport.handleRequest(req, res); }
        catch { if (!res.headersSent) res.writeHead(500); res.end(); }
    });
    await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
    return {
        url: `http://127.0.0.1:${http.address().port}/mcp`,
        // Test-only external-site simulation. The orchestration never calls this method.
        completeExternalStep() { authorized = true; },
        calls() { return calls; },
        async close() {
            await Promise.allSettled([...connections].map(transport => transport.close()));
            http.closeAllConnections();
            await new Promise(resolve => http.close(resolve));
        },
    };
}
