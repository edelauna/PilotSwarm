import { createHash } from 'node:crypto';
import { readFile, readdir, rename, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { ContainerClient } from '@azure/storage-blob';
import type { CopilotClient, CopilotSession } from '@github/copilot-sdk';
import { isUnresolved, type UrlOperationRecord } from './owner-record.js';
import { SessionBlobStore } from '../blob-store.js';
import { ControlledToolDeclarations } from './declarations.js';
import { operationIdForInvocation } from './operation-contract.js';
import { MAX_AUTHORIZATION_TTL_MS } from './secrets.js';

const fileName = (operationId: string): string => `.ps-url-pending-${operationId}.json`;
const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)).digest('hex');
const hex = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const id = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,512}$/.test(value);
export class PendingCheckpointError extends Error {
    constructor(readonly code: 'invalid_checkpoint' | 'unsafe_context' | 'checkpoint_unavailable' | 'checkpoint_closed') {
        super(code); this.name = 'PendingCheckpointError';
    }
}
/** Public correlation only. Original arguments and all connection/key material stay out of this sidecar. */
export interface PendingCallBinding {
    sessionId: string; turnKey: string; requestId: string; toolCallId: string; sdkName: string; operationId: string;
    argumentsDigest: string; configurationDigest: string; serverIdentityDigest: string;
    startedAt: number; deadline: number; epoch: number;
}
interface CheckpointFile { version: 1; phase: 'pending' | 'closed'; binding: PendingCallBinding; declarations: string; }
export interface PendingCheckpointPublication {
    readonly binding: PendingCallBinding; readonly version: number; readonly contentHash: string; readonly turnKey: string;
}
function checked(input: unknown): CheckpointFile {
    try {
        const row = input as CheckpointFile, b = row.binding;
        if (!row || Object.keys(row).sort().join() !== 'binding,declarations,phase,version' || row.version !== 1 || !['pending', 'closed'].includes(row.phase) ||
            !b || Object.keys(b).sort().join() !== 'argumentsDigest,configurationDigest,deadline,epoch,operationId,requestId,sdkName,serverIdentityDigest,sessionId,startedAt,toolCallId,turnKey' ||
            ![b.sessionId, b.turnKey, b.requestId, b.toolCallId, b.sdkName, b.operationId].every(id) ||
            ![b.argumentsDigest, b.configurationDigest, b.serverIdentityDigest].every(hex) ||
            !Number.isSafeInteger(b.epoch) || b.epoch < 0 || !Number.isSafeInteger(b.startedAt) || !Number.isSafeInteger(b.deadline) ||
            b.startedAt < 0 || b.deadline <= b.startedAt || b.deadline - b.startedAt > MAX_AUTHORIZATION_TTL_MS ||
            b.operationId !== operationIdForInvocation(b.sessionId, b.turnKey, b.toolCallId) || typeof row.declarations !== 'string') throw new Error();
        const declarations = ControlledToolDeclarations.restore(row.declarations);
        if (!declarations.binding(b.sdkName)) throw new Error();
        if (Buffer.byteLength(JSON.stringify(row)) > 300 * 1024) throw new Error();
        return structuredClone(row);
    } catch { throw new PendingCheckpointError('invalid_checkpoint'); }
}
export interface PendingSliceContext { inFlightToolCallIds: readonly string[]; pendingActions: number; queuedActions: number; }
const commitKey = (row: CheckpointFile): string => `url-${digest(row)}`;
/** New V7 seam only. Every method requires the durable owner's exclusive cross-process hold.
 * Check that owner BEFORE SDK resume: a closed owner must resume with continuePendingWork:false,
 * then finish close() and publish the post-Stop snapshot before releasing its hold. Sidecar phase is
 * correlation metadata, never permission to dispatch or evidence that a live pending call exists.
 * This does not select an activity or change the deployed manager/generator.
 */
export class PendingCallCheckpoint {
    readonly #path: string;
    #closed = false;
    #tail: Promise<unknown> = Promise.resolve();
    private exclusive<T>(work: () => Promise<T>): Promise<T> {
        const result = this.#tail.then(work); this.#tail = result.catch(() => {}); return result;
    }
    readonly #directory: string;
    readonly store: SessionBlobStore;
    constructor(containerClient: ContainerClient, sessionStateDir: string, readonly session: CopilotSession, readonly client: CopilotClient, readonly operationId: string) {
        if (!containerClient || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(session.sessionId) || !hex(operationId)) throw new PendingCheckpointError('checkpoint_unavailable');
        this.store = new SessionBlobStore({ containerClient, containerName: containerClient.containerName, sessionStateDir });
        this.#directory = join(sessionStateDir, session.sessionId);
        this.#path = join(this.#directory, fileName(operationId));
    }
    async read(): Promise<CheckpointFile | null> {
        try {
            const raw = await readFile(this.#path);
            if (raw.byteLength > 300 * 1024) throw new PendingCheckpointError('invalid_checkpoint');
            const row = checked(JSON.parse(raw.toString('utf8')));
            if (row.binding.sessionId !== this.session.sessionId || row.binding.operationId !== this.operationId) throw new PendingCheckpointError('invalid_checkpoint');
            return row;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
            throw new PendingCheckpointError('invalid_checkpoint');
        }
    }
    private async write(row: CheckpointFile): Promise<void> {
        const tmp = `${this.#path}.${process.pid}.tmp`;
        await writeFile(tmp, JSON.stringify(row), { mode: 0o600 }); await rename(tmp, this.#path);
    }
    /** Caller supplies its locked owner view; RPCs additionally reject restored background/subagent work. */
    private async solePending(binding: PendingCallBinding, context: PendingSliceContext): Promise<void> {
        if (context.pendingActions !== 0 || context.queuedActions !== 0 || context.inFlightToolCallIds.length !== 1 || context.inFlightToolCallIds[0] !== binding.toolCallId)
            throw new PendingCheckpointError('unsafe_context');
        const [pending, tasks] = await Promise.all([this.session.rpc.tools.listPendingRequests(), this.session.rpc.tasks.list()]);
        if (tasks.tasks.length !== 0 || pending.items.length !== 1 || pending.items[0].agentId !== undefined ||
            pending.items[0].requestId !== binding.requestId || pending.items[0].toolCallId !== binding.toolCallId || pending.items[0].toolName !== binding.sdkName)
            throw new PendingCheckpointError('unsafe_context');
    }
    async publish(binding: PendingCallBinding, declarations: ControlledToolDeclarations, baseVersion: number,
        context: () => PendingSliceContext, clock: () => number = Date.now): Promise<PendingCheckpointPublication> {
        return this.exclusive(async () => {
            if (this.#closed) throw new PendingCheckpointError('checkpoint_closed');
            const row = checked({ version: 1, phase: 'pending', binding, declarations: declarations.encode() });
            const now = clock();
            if (!Number.isSafeInteger(now) || binding.operationId !== this.operationId || binding.sessionId !== this.session.sessionId || now < binding.startedAt || now >= binding.deadline) throw new PendingCheckpointError('invalid_checkpoint');
            const existing = await this.read();
            if (existing?.phase === 'closed') throw new PendingCheckpointError('checkpoint_closed');
            if (existing && digest(existing) !== digest(row)) throw new PendingCheckpointError('invalid_checkpoint');
            await this.solePending(binding, context());
            if (!existing) {
                if ((await readdir(this.#directory)).filter(name => /^\.ps-url-pending-[a-f0-9]{64}\.json$/.test(name)).length >= 16) throw new PendingCheckpointError('checkpoint_unavailable');
                await this.write(row);
            }
            await this.client.rpc.sessions.save({ sessionId: this.session.sessionId });
            const saved = await this.store.commitSnapshot(binding.sessionId, { baseVersion, turnKey: commitKey(row) }, binding.epoch);
            await this.solePending(binding, context());
            if (this.#closed) throw new PendingCheckpointError('checkpoint_closed');
            const acknowledgedAt = clock();
            if (!Number.isSafeInteger(acknowledgedAt) || acknowledgedAt < binding.startedAt || acknowledgedAt >= binding.deadline) throw new PendingCheckpointError('invalid_checkpoint');
            // No ready receipt escapes a failed/ambiguous acknowledgement. Retry uses the original turn/operation key.
            return Object.freeze({ binding: Object.freeze(structuredClone(binding)), version: saved.version, contentHash: saved.contentHash, turnKey: commitKey(row) });
        });
    }
    /** Hydrate only the latest epoch chain, never an earlier pending bookmark after Stop. Call before SDK resume. */
    static async restore(containerClient: ContainerClient, sessionStateDir: string, sessionId: string, operationId: string, epoch: number, ownerClosed: boolean): Promise<{ version: number; contentHash: string; checkpoint: CheckpointFile; resume: { continuePendingWork: boolean } }> {
        if (typeof ownerClosed !== 'boolean' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(sessionId) || !hex(operationId) || !Number.isSafeInteger(epoch) || epoch < 0) throw new PendingCheckpointError('invalid_checkpoint');
        const store = new SessionBlobStore({ containerClient, containerName: containerClient.containerName, sessionStateDir });
        const restored = await store.hydrateSnapshot(sessionId, epoch);
        try {
            const raw = await readFile(join(sessionStateDir, sessionId, fileName(operationId)));
            if (raw.byteLength > 300 * 1024 || !hex(restored.contentHash)) throw new Error();
            const checkpoint = checked(JSON.parse(raw.toString('utf8')));
            if (checkpoint.binding.sessionId !== sessionId || checkpoint.binding.operationId !== operationId || checkpoint.binding.epoch !== epoch) throw new Error();
            return { version: restored.version, contentHash: restored.contentHash, checkpoint, resume: { continuePendingWork: !ownerClosed && checkpoint.phase === 'pending' } };
        } catch { throw new PendingCheckpointError('invalid_checkpoint'); }
    }
    /** Owner closure must commit first; failure leaves the owner closed and this method safely retryable. */
    async close(baseVersion: number, closeOwner: () => Promise<void>): Promise<PendingCheckpointPublication> {
        this.#closed = true;
        await closeOwner();
        return this.exclusive(async () => {
            // Even a missing/corrupt local checkpoint must not prevent Stop of the authoritative owner and runtime.
            await this.session.abort();
            if ((await this.session.rpc.tools.listPendingRequests()).items.length !== 0) throw new PendingCheckpointError('unsafe_context');
            // A false resume interrupts restored work in memory. On the pinned CLI, tests show it becomes durable
            // on the next durable append; this supported timeline log is not a prompt or a tool result.
            await this.session.log('URL operation stopped.', { level: 'info', ephemeral: false });
            await this.client.rpc.sessions.save({ sessionId: this.session.sessionId });
            const row = await this.read(); if (!row) throw new PendingCheckpointError('invalid_checkpoint');
            const pendingKey = commitKey({ ...row, phase: 'pending' });
            const head = await this.store.probeSnapshot(row.binding.sessionId, row.binding.epoch);
            // Adopt ONLY this operation's exact pending publication lost to acknowledgement; foreign advances still conflict.
            row.phase = 'closed';
            const closedKey = commitKey(row);
            const closeBase = head.exists && head.turnKey === closedKey && [baseVersion + 1, baseVersion + 2].includes(head.version) ? head.version - 1
                : head.exists && head.version === baseVersion + 1 && head.turnKey === pendingKey ? head.version : baseVersion;
            await this.write(row);
            const saved = await this.store.commitSnapshot(row.binding.sessionId, { baseVersion: closeBase, turnKey: commitKey(row) }, row.binding.epoch);
            return Object.freeze({ binding: Object.freeze(row.binding), version: saved.version, contentHash: saved.contentHash, turnKey: commitKey(row) });
        });
    }
    /** Prune only after the sole durable owner proves delivery or closure with no unresolved effect. */
    async retire(readOwner: () => Promise<UrlOperationRecord>): Promise<void> {
        return this.exclusive(async () => {
            const owner = await readOwner();
            if (owner.sessionId !== this.session.sessionId || owner.operationId !== this.operationId ||
                isUnresolved(owner))
                throw new PendingCheckpointError('unsafe_context');
            if ((await this.session.rpc.tools.listPendingRequests()).items.length !== 0) throw new PendingCheckpointError('unsafe_context');
            if (owner.phase === 'closed') {
                const row = await this.read();
                if (!row || row.phase !== 'closed') throw new PendingCheckpointError('unsafe_context');
                const head = await this.store.probeSnapshot(owner.sessionId, row.binding.epoch);
                if (!head.exists || head.turnKey !== commitKey(row)) throw new PendingCheckpointError('unsafe_context');
            }
            this.#closed = true; await rm(this.#path, { force: true });
        });
    }
}
