// Disposable controlled-server reference fixture. Not a production server or in-memory dedup proof.
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ListToolsRequestSchema, CallToolRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js';
import { CONTROLLED_SERVER_CAPABILITY, CONTROLLED_SERVER_CONTRACT } from '../../dist/url-elicitation/adapter.js';
import { CONTROLLED_CORRELATION_META, CONTROLLED_METHODS } from '../../dist/url-elicitation/operation-contract.js';

const db = new DatabaseSync(process.argv[2]);
db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
CREATE TABLE IF NOT EXISTS operations (id TEXT PRIMARY KEY, binding TEXT NOT NULL, result TEXT);
CREATE TABLE IF NOT EXISTS facts (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
INSERT OR IGNORE INTO facts VALUES ('effects',0),('grant',0);`);
const sessions = new Map();
const calls = [];
let crashAfterEffect = false;
let crashBeforeCommit = false;
let replyMode;
const httpMethods = [];
function canonical(value) { return JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item); }
function fact(key) { return db.prepare('SELECT value FROM facts WHERE key=?').get(key).value; }
function reply(a, extra) { return { serverKey: a.serverKey, operationId: a.operationId, generation: a.generation, ...extra }; }
function perform(name, a) {
    calls.push(name);
    const binding = canonical([a.serverKey, a.tool, a.argumentsDigest, a.configurationDigest, a.arguments]);
    const existing = db.prepare('SELECT binding,result FROM operations WHERE id=?').get(a.operationId);
    if (a.idempotencyKey !== a.operationId || (existing && existing.binding !== binding)) throw new McpError(-32602, 'binding_conflict');
    db.prepare('INSERT OR IGNORE INTO operations (id,binding) VALUES (?,?)').run(a.operationId, binding);
    if (db.prepare('SELECT binding FROM operations WHERE id=?').get(a.operationId).binding !== binding) throw new McpError(-32602, 'binding_conflict');
    if (name === CONTROLLED_METHODS.prepare || name === CONTROLLED_METHODS.status) {
        // No path in either method writes effects, even when already authorized.
        if (existing?.result) return reply(a, { state: 'completed', result: JSON.parse(existing.result) });
        if (name === CONTROLLED_METHODS.status) return reply(a, { state: fact('grant') ? 'authorized' : 'pending', completed: fact('grant') ? ['auth-1', 'auth-2'] : [] });
        if (!fact('grant')) throw new McpError(-32042, 'authorization_required', reply(a, { elicitations: [
            { mode: 'url', message: 'Authorize protected write', _meta: { [CONTROLLED_CORRELATION_META]: reply(a, {}) }, elicitationId: 'auth-1', url: 'https://auth.example.test/one?secret=URL_SECRET' },
            { mode: 'url', message: 'Authorize protected write', _meta: { [CONTROLLED_CORRELATION_META]: reply(a, {}) }, elicitationId: 'auth-2', url: 'https://auth.example.test/two?secret=URL_SECRET' },
        ] }));
        return reply(a, { state: 'ready' });
    }
    if (name !== CONTROLLED_METHODS.dispatch) throw new McpError(-32601, 'unsupported');
    if (existing?.result) return reply(a, { state: 'completed', result: JSON.parse(existing.result) });
    if (!fact('grant')) throw new McpError(-32042, 'authorization_required', reply(a, { elicitations: [
        { mode: 'url', message: 'Authorize protected write', _meta: { [CONTROLLED_CORRELATION_META]: reply(a, {}) }, elicitationId: 'auth-1', url: 'https://auth.example.test/one?secret=URL_SECRET' },
        { mode: 'url', message: 'Authorize protected write', _meta: { [CONTROLLED_CORRELATION_META]: reply(a, {}) }, elicitationId: 'auth-2', url: 'https://auth.example.test/two?secret=URL_SECRET' },
    ] }));
    db.exec('BEGIN IMMEDIATE');
    try {
        // Re-read under the same write transaction as the effect: racing requests cannot duplicate it.
        const current = db.prepare('SELECT result FROM operations WHERE id=?').get(a.operationId);
        if (!current.result) {
            db.prepare("UPDATE facts SET value=value+1 WHERE key='effects'").run();
            db.prepare('UPDATE operations SET result=? WHERE id=?').run(JSON.stringify({ text: 'effect_done' }), a.operationId);
        }
        if (crashBeforeCommit) process.exit(92);
        db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    if (crashAfterEffect) process.exit(91);
    return reply(a, { state: 'completed', result: { text: 'effect_done' } });
}
const http = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer fixture-only') { res.writeHead(401); res.end(); return; }
    let body;
    if (req.method === 'POST') {
        const chunks = []; for await (const chunk of req) chunks.push(chunk);
        body = JSON.parse(Buffer.concat(chunks).toString());
        httpMethods.push(body.method);
    }
    let transport = sessions.get(req.headers['mcp-session-id']);
    if (!transport && body?.method === 'initialize') {
        const server = new Server({ name: 'durable-controlled-fixture', version: '1' }, { capabilities: {
            tools: {}, experimental: { [CONTROLLED_SERVER_CAPABILITY]: CONTROLLED_SERVER_CONTRACT },
        } });
        server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [
            { name: 'protected_write', inputSchema: { type: 'object' } },
        ] }));
        server.setRequestHandler(CallToolRequestSchema, async request => {
            let value;
            try { value = perform(request.params.name, request.params.arguments); }
            catch (error) {
                if (error instanceof McpError && error.code === -32042) {
                    if (replyMode === 'wrongChallenge') error.data.elicitations[0]._meta[CONTROLLED_CORRELATION_META].serverKey = 'other';
                    if (replyMode === 'missingCorrelation') delete error.data.elicitations[0]._meta;
                    if (replyMode === 'malformedChallenge') delete error.data.elicitations;
                }
                throw error;
            }
            if (replyMode === 'wrongServer') value.serverKey = 'other';
            if (replyMode === 'wrongOperation') value.operationId = 'other';
            if (replyMode === 'staleGeneration') value.generation--;
            if (replyMode === 'unknownState') value.state = 'invented';
            if (replyMode === 'oversize') value.padding = 'x'.repeat(17_000);
            const content = [{ type: 'text', text: replyMode === 'invalidJson' ? 'not-json SECRET_BODY' : JSON.stringify(value) }];
            if (replyMode === 'multiContent') content.push({ type: 'text', text: 'SECRET_BODY' });
            return { content };
        });
        transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID(), onsessioninitialized: id => sessions.set(id, transport) });
        await server.connect(transport);
    }
    if (!transport) { res.writeHead(404); res.end(); return; }
    try { await transport.handleRequest(req, res, body); } catch { if (!res.headersSent) res.writeHead(500); res.end(); }
});
http.listen(0, '127.0.0.1', () => process.send({ ready: http.address().port }));
process.on('message', message => {
    if (message.command === 'grant') db.prepare("UPDATE facts SET value=? WHERE key='grant'").run(message.value ? 1 : 0);
    if (message.command === 'crashAfterEffect') crashAfterEffect = true;
    if (message.command === 'crashBeforeCommit') crashBeforeCommit = true;
    if (message.command === 'replyMode') replyMode = message.value;
    process.send({ id: message.id, effects: fact('effects'), calls: [...calls], httpMethods: [...httpMethods] });
});
