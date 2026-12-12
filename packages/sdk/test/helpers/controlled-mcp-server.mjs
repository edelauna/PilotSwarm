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
CREATE TABLE IF NOT EXISTS operations (id TEXT PRIMARY KEY, binding TEXT NOT NULL, result TEXT, generation INTEGER NOT NULL, required INTEGER NOT NULL, refused INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS facts (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
INSERT OR IGNORE INTO facts VALUES ('effects',0),('grant',0);`);
const sessions = new Map();
const calls = [];
let crashAfterEffect = false;
let crashBeforeCommit = false;
let replyMode;
let acceptedCredential = 'Bearer fixture-only';
let resultText = 'effect_done';
let challengeSecret = 'URL_SECRET';
let replyDelayMs = 0;
const httpMethods = [];
function canonical(value) { return JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item); }
function fact(key) { return db.prepare('SELECT value FROM facts WHERE key=?').get(key).value; }
function reply(a, extra) { return { serverKey: a.serverKey, operationId: a.operationId, generation: a.generation, ...extra }; }
function required(a) {
    return new McpError(-32042, 'authorization_required', reply(a, { elicitations: [
        { mode: 'url', message: 'Authorize protected write', _meta: { [CONTROLLED_CORRELATION_META]: reply(a, {}) }, elicitationId: 'auth-1', url: `https://auth.example.test/one?secret=${encodeURIComponent(challengeSecret)}&op=${a.operationId}&gen=${a.generation}` },
        { mode: 'url', message: 'Authorize protected write', _meta: { [CONTROLLED_CORRELATION_META]: reply(a, {}) }, elicitationId: 'auth-2', url: `https://auth.example.test/two?secret=${encodeURIComponent(challengeSecret)}&op=${a.operationId}&gen=${a.generation}` },
    ] }));
}
function perform(name, a) {
    calls.push(name);
    if (!Object.values(CONTROLLED_METHODS).includes(name) || a.tool !== 'protected_write' || a.serverKey !== 'fixture' ||
        !Number.isSafeInteger(a.generation) || a.generation < 1) throw new McpError(-32602, 'unsupported');
    const binding = canonical([a.serverKey, a.tool, a.argumentsDigest, a.configurationDigest, a.arguments]);
    if (a.idempotencyKey !== a.operationId) throw new McpError(-32602, 'binding_conflict');
    if (name === CONTROLLED_METHODS.status) {
        const current = db.prepare('SELECT * FROM operations WHERE id=?').get(a.operationId);
        if (!current) throw new McpError(-32602, 'unknown_operation');
        if (current.binding !== binding) throw new McpError(-32602, 'binding_conflict');
        if (current.result) return reply(a, { state: 'completed', result: JSON.parse(current.result) });
        if (current.generation !== a.generation) throw new McpError(-32602, 'stale_generation');
        return reply(a, { state: fact('grant') ? 'authorized' : 'pending', completed: fact('grant') ? ['auth-1', 'auth-2'] : [] });
    }
    // Control-ledger changes are serialized too; no prepare path applies a protected effect.
    db.exec('BEGIN IMMEDIATE');
    let needsUrl = false;
    try {
        let current = db.prepare('SELECT * FROM operations WHERE id=?').get(a.operationId);
        if (current && current.binding !== binding) throw new McpError(-32602, 'binding_conflict');
        if (current?.result) { db.exec('COMMIT'); return reply(a, { state: 'completed', result: JSON.parse(current.result) }); }
        if (name === CONTROLLED_METHODS.resolve) {
            if (!current || current.generation !== a.generation) throw new McpError(-32602, 'unknown_generation');
            db.prepare('UPDATE operations SET refused=1,required=1 WHERE id=?').run(a.operationId);
            db.exec('COMMIT');
            return reply(a, { state: 'not_applied' });
        }
        if (name === CONTROLLED_METHODS.prepare) {
            if (!current) {
                if (a.generation !== 1) throw new McpError(-32602, 'unknown_generation');
                db.prepare('INSERT INTO operations (id,binding,generation,required) VALUES (?,?,?,?)').run(a.operationId, binding, a.generation, fact('grant') ? 0 : 1);
            } else if (a.generation !== current.generation) {
                if (a.generation !== current.generation + 1 || !current.refused) throw new McpError(-32602, 'stale_generation');
                // A new generation fences all older attempts and retains a fresh local-consent challenge.
                db.prepare('UPDATE operations SET generation=?,required=1,refused=0 WHERE id=?').run(a.generation, a.operationId);
            }
            current = db.prepare('SELECT * FROM operations WHERE id=?').get(a.operationId);
            needsUrl = !!current.required;
            db.exec('COMMIT');
            if (needsUrl) throw required(a);
            return reply(a, { state: 'ready' });
        }
        if (!current) throw new McpError(-32602, 'unknown_operation');
        if (current.generation !== a.generation) throw new McpError(-32602, 'stale_generation');
        if (current.refused || !fact('grant')) {
            db.prepare('UPDATE operations SET required=1,refused=1 WHERE id=?').run(a.operationId);
            db.exec('COMMIT'); needsUrl = true;
        } else {
            db.prepare("UPDATE facts SET value=value+1 WHERE key='effects'").run();
            db.prepare('UPDATE operations SET result=? WHERE id=?').run(JSON.stringify({ text: resultText }), a.operationId);
            if (crashBeforeCommit) process.exit(92);
            db.exec('COMMIT');
        }
    } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
    }
    if (needsUrl) throw required(a);
    if (crashAfterEffect) process.exit(91);
    return reply(a, { state: 'completed', result: { text: resultText } });
}
const http = createServer(async (req, res) => {
    if (req.headers.authorization !== acceptedCredential) { res.writeHead(401); res.end(); return; }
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
            ...Object.values(CONTROLLED_METHODS).map(name => ({ name, description: 'Controlled adapter interface', inputSchema: { type: 'object' }, annotations: { readOnlyHint: name !== CONTROLLED_METHODS.dispatch && name !== CONTROLLED_METHODS.resolve } })),
        ] }));
        server.setRequestHandler(CallToolRequestSchema, async request => {
            if (request.params.name === 'protected_write') throw new McpError(-32602, 'controlled_adapter_required');
            let value;
            if (replyMode === 'unexpectedChallenge' && [CONTROLLED_METHODS.status, CONTROLLED_METHODS.resolve].includes(request.params.name)) throw required(request.params.arguments);
            try { value = perform(request.params.name, request.params.arguments); }
            catch (error) {
                if (error instanceof McpError && error.code === -32042) {
                    if (replyMode === 'wrongChallenge') error.data.elicitations[0]._meta[CONTROLLED_CORRELATION_META].serverKey = 'other';
                    if (replyMode === 'missingCorrelation') delete error.data.elicitations[0]._meta;
                    if (replyMode === 'malformedChallenge') delete error.data.elicitations;
                }
                throw error;
            }
            if (replyMode === 'unsafeResult' && value.state === 'completed') value.result = { text: 'HTTPS://auth.example.test/?secret=URL_SECRET' };
            if (replyMode === 'wrongServer') value.serverKey = 'other';
            if (replyMode === 'wrongOperation') value.operationId = 'other';
            if (replyMode === 'staleGeneration') value.generation--;
            if (replyMode === 'unknownState') value.state = 'invented';
            if (replyMode === 'oversize') value.padding = 'x'.repeat(17_000);
            if (replyDelayMs) await new Promise(resolve => setTimeout(resolve, replyDelayMs));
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
    if (message.command === 'credential') acceptedCredential = message.value;
    if (message.command === 'resultText') resultText = message.value;
    if (message.command === 'challengeSecret') challengeSecret = message.value;
    if (message.command === 'replyDelayMs') replyDelayMs = message.value;
    if (message.command === 'replyMode') replyMode = message.value;
    process.send({ id: message.id, effects: fact('effects'), calls: [...calls], httpMethods: [...httpMethods] });
});
