import { fork } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { createTestEnv } from '../helpers/local-env.js';
import { operationRecord } from '../helpers/url-operation-record.mjs';
import { encodeOwnerRecord, decodeOwnerRecord, ownerRecordKey } from '../../src/url-elicitation/owner-record.ts';
const { PostgresProvider, Client } = createRequire(import.meta.url)('duroxide');

describe('durable URL owner records in PostgreSQL', () => {
    it('replays a persist-before-expose boundary after an actual worker process kill and preserves record identity/deadline through continue-as-new', async () => {
        const env = createTestEnv('url_owner_record');
        const provider = await PostgresProvider.connectWithSchema(env.store, env.duroxideSchema);
        const client = new Client(provider), published = [];
        const original = operationRecord();
        async function worker() {
            const child = fork(fileURLToPath(new URL('../helpers/url-owner-worker.mjs', import.meta.url)), [env.duroxideSchema], {
                execArgv: [], env: { ...process.env, PS_TEST_DATABASE_URL: env.store }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
            });
            child.on('message', message => { if (message.published) published.push(message.published); });
            await new Promise((resolve, reject) => {
                const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('owner_fixture_start_timeout')); }, 10_000);
                child.once('error', () => { clearTimeout(timer); reject(new Error('owner_fixture_start_failure')); });
                child.once('exit', () => { clearTimeout(timer); reject(new Error('owner_fixture_early_exit')); });
                child.on('message', message => { if (message.ready) { clearTimeout(timer); resolve(); } });
            });
            return child;
        }
        async function kill(child) {
            if (child.exitCode !== null || child.signalCode !== null) return;
            const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited;
        }
        let child = await worker();
        try {
            await client.startOrchestration('url-owner', 'test-url-owner', { initial: encodeOwnerRecord(original) });
            await client.waitForValue('url-owner', 'test-persisted', 10_000);
            expect(published).toEqual([]);
            await kill(child); child = await worker();
            const persisted = decodeOwnerRecord(await client.getValue('url-owner', ownerRecordKey(original.operationId)));
            expect(persisted).toEqual(original);
            await client.raiseEvent('url-owner', 'carry', {});
            await client.waitForValue('url-owner', 'test-carried', 10_000);
            expect(published).toEqual([]);
            await client.raiseEvent('url-owner', 'publish', {});
            const result = await client.waitForOrchestration('url-owner', 15_000);
            expect(result.status).toBe('Completed');
            expect(published).toEqual([{ operationId: original.operationId, deadlineMs: original.deadlineMs }]);
            expect(JSON.stringify(await client.getKvAllValues('url-owner'))).not.toMatch(/https:|ciphertext|keyId/);
        } finally { await kill(child); await env.cleanup(); }
    }, 45_000);
});
