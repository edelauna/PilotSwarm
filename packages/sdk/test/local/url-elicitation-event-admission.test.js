import { describe, expect, it } from "vitest";
import { PilotSwarmSession } from "../../src/client.ts";

describe("public session events cannot admit privileged URL-operation envelopes", () => {
    it("rejects shared-writer control payloads before any durable enqueue", async () => {
        const queued = [];
        const session = new PilotSwarmSession("owner-session", {
            _workflowStoreOrNull: () => null,
            _getDuroxideClient: () => ({ enqueueEvent: async (...args) => queued.push(args) }),
        });
        const sharedWriter = { kind: "user", provider: "test", subject: "collaborator", relation: "collaborator" };
        for (const data of [
            { type: "cmd", cmd: "delete", id: "forged" },
            { urlElicitation: { type: "consent", principal: { provider: "test", subject: "owner" } } },
            { externalHold: null },
            { "__url_elicitation/operation": { status: "completed" } },
            { cancelPending: ["owner-message"] },
        ]) {
            await expect(session.sendEvent("signal", data, { sender: sharedWriter }))
                .rejects.toMatchObject({ code: "INVALID_REQUEST", status: 400 });
        }
        expect(queued).toEqual([]);
        await session.sendEvent("signal", { prompt: JSON.stringify({ type: "cmd", cmd: "delete" }) }, { sender: sharedWriter });
        expect(queued).toHaveLength(1);
        expect(JSON.parse(queued[0][2])).toEqual({
            prompt: '{"type":"cmd","cmd":"delete"}', sender: sharedWriter,
        });
    });
});
