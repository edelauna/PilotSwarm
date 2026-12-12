// URL-mode elicitation spike orchestration, isolated from production registries.
// Version 1.0.0. Owns the durable wait: typed events and activities, a durable
// timer, and a retry gate that reads only the orchestration history (the durable
// record). No worker-local promise or callback participates in recovery.
// Not integrated into the live Copilot session loop; this is the spike contract.

export const URL_ELICITATION_ORCHESTRATION_NAME = "spike::url-elicitation";
export const URL_ELICITATION_ORCHESTRATION_VERSION = "1.0.0";

interface SpikeTask {
  [key: string]: unknown;
}

export interface SpikeOrchestrationContext {
  scheduleActivityTyped(name: string, input: unknown): SpikeTask;
  scheduleTimer(delayMs: number): SpikeTask;
  waitForEvent(name: string): SpikeTask;
  dequeueEvent(queueName: string): SpikeTask;
  race(...tasks: SpikeTask[]): SpikeTask;
  utcNow(): SpikeTask;
  setCustomStatus(status: string): void;
}

export interface UrlElicitationInput {
  serverUrl: string;
  serverKey: string;
  operationId: string;
  gen: number;
  timeoutMs: number;
  pollMs: number;
  authToken: string;
}

interface ElicitationRecord {
  status: "open" | "cancelled" | "timedOut";
  deadline: number;
  required: string[];
  consents: Record<string, number>;
  navigated: Record<string, number>;
  settled: Record<string, number>;
  rejected: Array<Record<string, unknown>>;
}

// duroxide-node yields parsed JSON for typed activities; waitEvent payloads are strings.
function parseEvent(value: unknown): Record<string, unknown> {
  if (typeof value === "string") return JSON.parse(value) as Record<string, unknown>;
  if (value && typeof value === "object") return value as Record<string, unknown>;
  return {};
}

export function* urlElicitation_1_0_0_orchestration(
  ctx: SpikeOrchestrationContext,
  input: UrlElicitationInput,
): Generator<SpikeTask, unknown, unknown> {
  const startedAtMs = (yield ctx.utcNow()) as number;
  const deadline = startedAtMs + input.timeoutMs;
  const record: ElicitationRecord = {
    status: "open",
    deadline,
    required: [],
    consents: {},
    navigated: {},
    settled: {},
    rejected: [],
  };

  const expose = () => {
    ctx.setCustomStatus(JSON.stringify({
      phase: record.status === "open" ? "waiting" : "closed",
      v: URL_ELICITATION_ORCHESTRATION_VERSION,
      operationId: input.operationId,
      gen: input.gen,
      deadline: record.deadline,
      required: record.required,
      consents: Object.keys(record.consents),
      navigated: Object.keys(record.navigated),
      settled: Object.keys(record.settled),
      rejected: record.rejected.length,
    }));
  };

  // First dispatch. The controlled server answers the structured URL-required
  // error before any effect, and the original call ends.
  const dispatch = (yield ctx.scheduleActivityTyped("ue_mcp_call", {
    serverUrl: input.serverUrl,
    operationId: input.operationId,
    gen: input.gen,
  })) as { kind: string; serverKey?: string; elicitation?: { elicitationId: string; url: string } | null };
  if (dispatch.kind === "url_required") {
    if (dispatch.serverKey !== input.serverKey) {
      throw new Error(`[v1.0.0] identity fence: dispatch answered for server ${dispatch.serverKey}, expected ${input.serverKey}`);
    }
    if (!dispatch.elicitation) throw new Error("[v1.0.0] url_required without elicitation");
    record.required = [dispatch.elicitation.elicitationId];
  } else if (dispatch.kind !== "ok") {
    throw new Error(`[v1.0.0] unexpected dispatch kind ${dispatch.kind}`);
  }

  const settled = () => record.required.every((id) => record.consents[id] && record.navigated[id] && record.settled[id]);

  // One typed external-event channel raced against the durable timer. duroxide
  // 0.2.4 select supports exactly two tasks.
  const applyEvent = (type: string, e: Record<string, unknown>, at: number): void => {
    if (type === "consent") {
      // Consent. A local act; never a completion. Navigation follows consent and
      // is fenced the same way (the spike performs no real browser open).
      if (record.status !== "open" || at >= record.deadline) return;
      if (e.gen !== input.gen || !record.required.includes(String(e.elicitationId))) {
        pushRejected(record, "consent-fence", e);
        return;
      }
      const id = String(e.elicitationId);
      if (!record.consents[id]) record.consents[id] = at;
      if (!record.navigated[id]) record.navigated[id] = at;
    } else if (type === "completion") {
      // Completion. Genuine only for this server and this generation, strictly
      // before the deadline; duplicates and late arrivals are inert.
      if (record.status !== "open" || at >= record.deadline) {
        pushRejected(record, "late-or-closed", e);
        return;
      }
      if (e.serverKey !== input.serverKey || e.gen !== input.gen || !record.required.includes(String(e.elicitationId))) {
        pushRejected(record, "not-genuine", e);
        return;
      }
      const id = String(e.elicitationId);
      if (!record.settled[id]) record.settled[id] = at;
    } else if (type === "cancel") {
      // Cancel ends the local generation only. It claims nothing about the
      // external OAuth transaction.
      record.status = "cancelled";
    }
  };

  // The wait exits on settlement, cancel or expiry. Settlement breaks at once:
  // the retry gate fires strictly before the deadline, never after it.
  while (record.status === "open" && !settled()) {
    let clockNow = (yield ctx.utcNow()) as number;
    expose();
    if (clockNow >= record.deadline) {
      record.status = "timedOut";
      break;
    }
    const remaining = record.deadline - clockNow;
    // Durable mailbox queue, not a volatile event wait: consent, completion and
    // cancel messages persist until dequeued, so none is lost while the
    // orchestration is between turns, parked, or across a worker restart.
    const winner = (yield ctx.race(
      ctx.dequeueEvent("ue-events"),
      ctx.scheduleTimer(Math.min(remaining, input.pollMs)),
    )) as { index: number; value: unknown };
    clockNow = (yield ctx.utcNow()) as number;
    if (winner.index === 0) {
      const e = parseEvent(winner.value);
      applyEvent(String(e.type ?? ""), e, clockNow);
    } else if (clockNow < record.deadline) {
      // Timer wake strictly before the deadline: the trusted status re-read
      // settles a completion whose notification was lost, without mutation.
      // The settlement fences on a fresh clock read after the query, so a
      // query that straddles the deadline cannot settle past it.
      const st = (yield ctx.scheduleActivityTyped("ue_query_status", {
        serverUrl: input.serverUrl,
        operationId: input.operationId,
        gen: input.gen,
        authToken: input.authToken,
      })) as { kind: string; authorized?: boolean; serverKey?: string; gen?: number };
      const settledAt = (yield ctx.utcNow()) as number;
      if (st.kind === "status" && st.authorized && settledAt < record.deadline) {
        applyEvent("completion", {
          serverKey: st.serverKey,
          gen: st.gen,
          elicitationId: record.required[0],
          via: "status-query",
        }, settledAt);
      }
    }
    if (record.status === "open" && settled()) break;
  }
  expose();

  if (record.status !== "open" || !settled()) {
    // Terminal by expiry or cancel: end the local generation, dispatch nothing,
    // claim nothing about the external grant.
    return {
      status: record.status,
      operationId: input.operationId,
      gen: input.gen,
      deadline: record.deadline,
      required: record.required,
      consents: Object.keys(record.consents),
      navigated: Object.keys(record.navigated),
      settled: Object.keys(record.settled),
      rejected: record.rejected,
      effectApplied: false,
      claims: {},
    };
  }

  // Retry gate passed: accepted consent, recorded navigation and a genuine
  // settled completion for every required elicitation. One dispatch carries one
  // effect opportunity, fenced by the server-backed idempotency key.
  const effect = (yield ctx.scheduleActivityTyped("ue_apply_effect", {
    serverUrl: input.serverUrl,
    operationId: input.operationId,
    idempotencyKey: `ue:${input.operationId}:g${input.gen}`,
    gen: input.gen,
    authToken: input.authToken,
  })) as { kind: string; duplicate?: boolean; effectCount?: number };
  if (effect.kind !== "applied") {
    throw new Error(`[v1.0.0] effect dispatch lost authorization after the gate: ${effect.kind}`);
  }
  return {
    status: "completed",
    operationId: input.operationId,
    gen: input.gen,
    deadline: record.deadline,
    required: record.required,
    consents: Object.keys(record.consents),
    navigated: Object.keys(record.navigated),
    settled: Object.keys(record.settled),
    rejected: record.rejected,
    effectApplied: true,
    duplicate: effect.duplicate ?? false,
    effectCount: effect.effectCount ?? null,
    claims: {},
  };
}

function pushRejected(record: ElicitationRecord, reason: string, event: Record<string, unknown>): void {
  if (record.rejected.length < 10) {
    record.rejected.push({ reason, serverKey: event.serverKey ?? null, gen: event.gen ?? null, elicitationId: event.elicitationId ?? null });
  }
}

export function registerSpikeOrchestration(runtime: {
  registerOrchestrationVersioned(name: string, version: string, fn: unknown): void;
}): void {
  runtime.registerOrchestrationVersioned(
    URL_ELICITATION_ORCHESTRATION_NAME,
    URL_ELICITATION_ORCHESTRATION_VERSION,
    urlElicitation_1_0_0_orchestration,
  );
}
