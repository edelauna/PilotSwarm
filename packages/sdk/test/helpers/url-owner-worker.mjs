import { createRequire } from 'node:module';
import { persistOwnerRecord, readCurrentOwnerRecord, encodeOwnerRecord, decodeOwnerRecord } from '../../dist/url-elicitation/owner-record.js';
const { PostgresProvider, Runtime } = createRequire(import.meta.url)('duroxide');
const provider = await PostgresProvider.connectWithSchema(process.env.PS_TEST_DATABASE_URL, process.argv[2]);
const runtime = new Runtime(provider, { dispatcherPollIntervalMs: 10, logLevel: 'error', workerNodeId: `url-owner-${process.pid}`, orchestratorLockTimeoutMs: 1000, workerLockTimeoutMs: 1000 });
runtime.registerOrchestration('test-url-owner', function* (ctx, input) {
    if (!input.carried) {
        const record = decodeOwnerRecord(input.initial);
        persistOwnerRecord(ctx, record, null, record.sessionId);
        ctx.setValue('test-persisted', 'yes');
        yield ctx.waitForEvent('carry');
        return yield ctx.continueAsNew({ carried: encodeOwnerRecord(readCurrentOwnerRecord(ctx)) });
    }
    const carried = decodeOwnerRecord(input.carried), current = readCurrentOwnerRecord(ctx);
    if (!current || encodeOwnerRecord(current) !== encodeOwnerRecord(carried)) throw new Error('owner_record_lost_on_carry');
    ctx.setValue('test-carried', 'yes');
    yield ctx.waitForEvent('publish');
    yield ctx.scheduleActivity('publish-safe-record', { operationId: current.operationId, deadlineMs: current.deadlineMs });
    return encodeOwnerRecord(current);
});
runtime.registerActivity('publish-safe-record', async (_ctx, input) => { process.send({ published: input }); return { ok: true }; });
process.on('message', () => {});
await runtime.start();
process.send({ ready: true });
