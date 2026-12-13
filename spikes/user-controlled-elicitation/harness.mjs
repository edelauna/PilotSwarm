// Local test driver. Workers own Runtimes; a separate client process owns SQLite handles.
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { startMockMcp } from './mock-mcp.mjs';
import { NAME, VERSION, ANSWERS } from './orchestration.mjs';
export const value = raw => typeof raw === 'string' ? JSON.parse(raw) : raw;

export async function createHarness() {
    const directory = await mkdtemp(join(tmpdir(), 'simple-elicitation-'));
    const database = `sqlite:${join(directory, 'session.db')}`;
    const mcp = await startMockMcp();
    const children = new Set();
    const activities = [];
    async function startProcess(script, onMessage) {
        const child = fork(fileURLToPath(new URL(script, import.meta.url)), [database], {
            execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
        });
        children.add(child);
        child.on('message', onMessage);
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('child_start_timeout')); }, 10_000);
            child.once('error', error => { clearTimeout(timer); reject(error); });
            child.once('exit', () => { clearTimeout(timer); reject(new Error('child_exited_before_ready')); });
            child.on('message', message => { if (message.ready) { clearTimeout(timer); resolve(); } });
        });
        return child;
    }

    const requests = new Map();
    const clientProcess = await startProcess('./client.mjs', message => {
        const request = requests.get(message.id);
        if (!request) return;
        requests.delete(message.id);
        if (message.error) request.reject(new Error(message.error));
        else request.resolve(message.result);
    });
    clientProcess.once('exit', () => {
        for (const request of requests.values()) request.reject(new Error('client_process_exited'));
        requests.clear();
    });
    let sequence = 0;
    // Keep the driver API identical to the public Duroxide Client methods used by the tests.
    const client = Object.fromEntries([
        'startOrchestration', 'startOrchestrationVersioned', 'getStatus', 'enqueueEvent',
        'waitForOrchestration', 'getKvAllValues', 'listExecutions', 'readExecutionHistory',
    ].map(method => [method, (...args) => new Promise((resolve, reject) => {
        const id = ++sequence;
        requests.set(id, { resolve, reject });
        clientProcess.send({ id, method, args });
    })]));

    return {
        client, mcp, activities,
        async startWorker() {
            return startProcess('./worker.mjs', message => {
                if (message.activity) activities.push({ pid: message.pid, ...message });
            });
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
            // All SQLite handles belonged to exited children, so Windows can now remove the database.
            await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        },
    };
}
