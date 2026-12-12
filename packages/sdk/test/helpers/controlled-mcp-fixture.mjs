import { fork } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ControlledMcpClient } from '../../dist/url-elicitation/adapter.js';
export async function startControlledFixture(database) {
    const child = fork(fileURLToPath(new URL('./controlled-mcp-server.mjs', import.meta.url)), [database], { execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const ready = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('fixture_start_timeout')); }, 5000);
        child.once('message', message => { clearTimeout(timer); resolve(message.ready); });
        child.once('error', () => { clearTimeout(timer); reject(new Error('fixture_start_failure')); });
        child.once('exit', () => { clearTimeout(timer); reject(new Error('fixture_early_exit')); });
    });
    const clients = new Set();
    const transportFactory = (url, headers, fetch) => { const target = new URL(`http://127.0.0.1:${ready}/mcp`); target.search = url.search; return new StreamableHTTPClientTransport(target, { fetch, requestInit: { headers } }); };
    const createClient = () => { const instance = new ControlledMcpClient({ serverKey: 'fixture', endpoint: 'https://fixture.example.test/mcp', headers: { Authorization: 'Bearer fixture-only' }, tools: ['protected_write'] }, transportFactory); clients.add(instance); return instance; };
    const client = createClient();
    child.once('exit', () => { for (const instance of clients) void instance.close(); });
    let sequence = 0;
    return { client, createClient, child, transportFactory, transportUrl: `http://127.0.0.1:${ready}/mcp`, command(command, value) {
        const id = ++sequence;
        return new Promise((resolve, reject) => {
            const listener = message => { if (message.id === id) { clearTimeout(timer); child.off('message', listener); resolve(message); } };
            const timer = setTimeout(() => { child.off('message', listener); reject(new Error('fixture_command_timeout')); }, 3000);
            child.on('message', listener); child.send({ command, value, id });
        });
    }, async close() {
        await Promise.all([...clients].map(instance => instance.close()));
        if (child.exitCode === null && child.signalCode === null) { const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited; }
    } };
}
