// Local test driver. Only the child worker owns a Runtime; this process owns the client and mock server.
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { startMockMcp } from './mock-mcp.mjs';
import { NAME, VERSION, ANSWERS } from './orchestration.mjs';
const { Client, SqliteProvider } = createRequire(import.meta.url)('duroxide');
export const value = raw => typeof raw === 'string' ? JSON.parse(raw) : raw;

export async function createHarness() {
    const directory = await mkdtemp(join(tmpdir(), 'simple-elicitation-'));
    const database = `sqlite:${join(directory, 'session.db')}`;
    const provider = await SqliteProvider.open(database);
    const client = new Client(provider);
    const mcp = await startMockMcp();
    const children = new Set();
    const activities = [];
    return {
        client, mcp, activities,
        async startWorker() {
            const child = fork(fileURLToPath(new URL('./worker.mjs', import.meta.url)), [database], {
                execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
            });
            children.add(child);
            child.on('message', message => { if (message.activity) activities.push({ pid: child.pid, ...message }); });
            await new Promise((resolve, reject) => {
                const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('worker_start_timeout')); }, 10_000);
                child.once('error', error => { clearTimeout(timer); reject(error); });
                child.once('exit', () => { clearTimeout(timer); reject(new Error('worker_exited_before_ready')); });
                child.on('message', message => { if (message.ready) { clearTimeout(timer); resolve(); } });
            });
            return child;
        },
        async killWorker(child) {
            if (child.exitCode !== null || child.signalCode !== null) return;
            const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited;
        },
        async startSession(id, timeoutMs = 10_000) {
            await client.startOrchestrationVersioned(id, NAME, { serverUrl: mcp.url, timeoutMs }, VERSION);
            return this.waiting(id);
        },
        async waiting(id) {
            const end = Date.now() + 10_000;
            while (Date.now() < end) {
                const status = await client.getStatus(id);
                const projection = status.customStatus ? JSON.parse(status.customStatus) : null;
                if (projection?.phase === 'waiting') return projection;
                if (status.status === 'Failed') throw new Error('orchestration_failed_before_wait');
                await delay(25);
            }
            throw new Error('waiting_state_timeout');
        },
        async answer(id, action, interactionId = id) {
            await client.enqueueEvent(id, ANSWERS, JSON.stringify({ interactionId, action }));
        },
        async result(id) {
            const status = await client.waitForOrchestration(id, 15_000);
            if (status.status !== 'Completed') throw new Error(`unexpected_terminal_status:${status.status}`);
            return value(status.output);
        },
        async close() {
            for (const child of children) await this.killWorker(child);
            await mcp.close();
            // Native SQLite providers have no public close method. Child exit releases worker handles.
            await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        },
    };
}
