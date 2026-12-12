import test from "node:test";
import assert from "node:assert/strict";
import { PilotSwarmSession } from "../../dist/client.js";
import { PilotSwarmManagementClient } from "../../dist/management-client.js";

function fixture() {
    const enqueued = [];
    const session = new PilotSwarmSession("owner", {
        _workflowStoreOrNull: () => null,
        _getDuroxideClient: () => ({ enqueueEvent: async (...args) => enqueued.push(args) }),
    });
    return { session, enqueued };
}

for (const field of ["type", "cmd", "cancelPending", "workflowIntake", "urlElicitation", "externalHold", "urlOperation", "__url_elicitation/op"]) {
    test(`public events cannot forge ${field}, including through serialization`, async () => {
        const { session, enqueued } = fixture();
        for (const value of [
            { [field]: "delete" },
            { [field]: undefined, toJSON: () => ({ prompt: "innocent" }) },
            { toJSON: () => ({ [field]: "forged" }) },
        ]) {
            await assert.rejects(session.sendEvent("event", value), { code: "INVALID_REQUEST", status: 400 });
        }
        assert.deepEqual(enqueued, []);
    });
}

test("owner-record event names are reserved and nested user text is never promoted to a command", async () => {
    const { session, enqueued } = fixture();
    await assert.rejects(session.sendEvent("__url_elicitation/op", { prompt: "forged" }), { code: "INVALID_REQUEST" });
    await session.sendEvent("ordinary", { prompt: '{"type":"cmd","cmd":"delete"}', detail: { type: "cmd", urlElicitation: {} } });
    assert.equal(enqueued.length, 1);
    assert.equal(JSON.parse(enqueued[0][2]).prompt, '{"type":"cmd","cmd":"delete"}');
    assert.equal(JSON.parse(enqueued[0][2]).type, undefined);
});

test("events serialize a mutable caller object exactly once", async () => {
    const { session, enqueued } = fixture();
    let count = 0;
    await session.sendEvent("ordinary", { toJSON: () => ++count === 1 ? { ready: true } : { type: "cmd" } });
    assert.equal(count, 1);
    assert.equal(enqueued[0][2], '{"ready":true}');
});

test("privileged command construction does not spread a forged discriminator or toJSON", async () => {
    const enqueued = [];
    const mgmt = Object.create(PilotSwarmManagementClient.prototype);
    Object.assign(mgmt, {
        _ensureStarted() {},
        async _assertOrchestrationLive() {},
        _duroxideClient: { enqueueEvent: async (...args) => enqueued.push(args) },
    });
    await mgmt.sendCommand("owner", { cmd: "cancel", id: "legitimate", type: "urlElicitation", toJSON: () => ({ type: "urlElicitation" }) });
    assert.deepEqual(JSON.parse(enqueued[0][2]), { type: "cmd", cmd: "cancel", id: "legitimate" });
});
