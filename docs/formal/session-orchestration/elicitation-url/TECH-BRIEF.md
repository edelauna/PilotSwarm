# Implement URL-mode MCP elicitation with a controlled adapter

**Status: proposed.** No production code exists. The contract runs only
in the isolated adapter spike, `spike::url-elicitation` 1.0.0, which
passed five scenarios on 2026-12-12 on real Duroxide 0.2.4 SQLite and a
real MCP SDK 1.29.0 server
([`spike/results/evidence.json`](spike/results/evidence.json)). The
interactivity is validated locally by a terminal walkthrough component
(scripted smoke pass, H1-H4) and by a user-run live session spike; see
[`INTERACTION.md`](INTERACTION.md). Production code references below
are targets, not existing behavior.

## Problem and scope

- An MCP server with an expired downstream OAuth grant answers the
  URL-required error `-32042`, which ends the original call before any
  effect. The worker must then persist a record, get consent, open the
  URL, wait for a trusted completion, and only then retry the same
  logical operation.
- PilotSwarm at `c07703564` has no elicitation code. Two current paths
  are unsafe here: an answer becomes a new prompt
  ([`processAnswer`](../../../../packages/sdk/src/orchestration/queue.ts),
  queue.ts line 1521), and a transport-loss replay repeats uncommitted
  work
  ([`session-lifecycle.ts`](../../../../packages/sdk/src/session-lifecycle.ts),
  line 463).
- In scope: the ended-request retry contract for URL mode. Out of
  scope: open-request recovery, real OAuth, consent card styling, and
  OAuth to the MCP server itself.

## Decision and alternatives

- Decision: a PilotSwarm-owned MCP adapter server owns the downstream
  tool call. A versioned session orchestration owns the durable record.
  The adapter receives `-32042` and `notifications/elicitation/complete`
  through its own MCP client, so identity, record and delivery stay
  under PilotSwarm control.
- Rejected alternative: the direct callback route
  (`onElicitationRequest`) at SDK 1.0.34, CLI 1.0.112 and MCP SDK
  1.29.0. Live tests against the installed SDK and CLI showed three
  facts: the completion notification never reached any SDK event, no
  API recovered a pending elicitation after a host restart, and the
  CLI retried once right after accept.
- Do not resurrect the callback route for this contract. No whole-turn
  replay. No retry as a new user prompt.
- Open protocol item, kept open: the MCP 2026-07-28 revision removes
  the completion notification and adds `requestState`. This design
  depends on 2025-11-25 semantics.

## Sequence and ownership

1. The orchestration schedules the adapter call.
2. The adapter answers `url_required` with server key, elicitation id
   and URL, before any effect.
3. The orchestration persists the record, then exposes it read-only.
4. The user approves in the portal. The portal sends a typed consent
   command.
5. A genuine completion, or a trusted status re-read, settles the
   record.
6. The retry gate dispatches the effect with a server-backed
   idempotency key.

Ownership: the orchestration owns the record, deadline and gate. The
adapter owns the MCP client and downstream credentials. The portal
reads the status projection and sends consent, nothing else.

## User interaction

Full map, envelopes, UI states, and the manual checklist live in
[`INTERACTION.md`](INTERACTION.md). Summary:

- The portal reuse points are verified: the question event emit
  ([`managed-session.ts:2728`](../../../../packages/sdk/src/managed-session.ts:2728)),
  the pending-question render
  ([`controller.js:8393`](../../../../packages/app/ui/core/src/controller.js:8393)),
  and the durable enqueue with admission checks behind `sendAnswer`
  ([`management-client.ts:5480`](../../../../packages/sdk/src/management-client.ts:5480)).
- After persist, the portal shows a consent card fed by the read-only
  status projection: server name, URL destination, deadline.
- Approve and decline send typed consent and cancel commands,
  delivered as durable queue events. They never become prompts:
  `processAnswer` stays out of this contract.
- Completion is a server-side fact, fenced on server identity and
  generation. A browser return alone is never trusted.
- Recorded gaps from the live spike: L1, the typed wake-up (a settled
  record does not resume the calling turn; a nudge is a prompt and is
  forbidden), and L2, the final projection stays `waiting` after
  success in 1.0.0, so readers use the runtime status until the next
  version writes a closed phase.

## Durable wait and deadlines

- The wait races one durable queue dequeue against one durable timer.
  Duroxide 0.2.4 races exactly two tasks. Queue messages persist
  across parks and restarts, so consent, completion and cancel are not
  lost between turns.
- The deadline is written once and never recomputed. A completion
  settles only strictly before it. At or after it, expiry wins.
- The status re-read settles on a fresh clock read taken after the
  query, so a query that straddles the deadline cannot settle past it.

## Timeout, cancel, crash and idempotency

- Timeout and cancel end the local generation only. The record claims
  nothing about the external grant.
- A worker crash parks the contract. No persist, no expose, no dispatch
  while parked. On restart, a fresh worker reads the same store, finds
  the unchanged deadline, and recovers through queued messages and the
  status re-read.
- A crash between the server mutation and the committed activity result
  re-runs the dispatch. The server deduplicates on the key. The effect
  count stays one. The replay answers `duplicate: true`.
- The spike key is `ue:<operationId>:g<gen>`. It fences within one
  generation only. The server must accept an operation-scoped key that
  survives a new generation.

## URL security

- The portal may show the URL destination. The user consents before
  navigation. No backend process fetches the URL.
- No tokens, codes or full URLs enter agent messages, logs or
  snapshots. The completion validator fences on server identity and
  generation.
- Real URL validation, host policy and transport security stay
  implementation obligations.

## Evidence and limits

Evidence:

- TLC batch ue2: 17 of 17 cases as expected. 3 PASS, 13 expected
  violations, 1 witness. Largest case 4,381 distinct states.
- Spike: five scenarios in about 41 seconds, including a SIGKILL
  restart and a crash-replay.
- Interaction smoke: H1-H4 pass in 8 seconds
  ([`spike/results/interaction-smoke.json`](spike/results/interaction-smoke.json)).
- Live session spike, user-run: normal path, worker kill, decline and
  timeout as expected; no nudge left the model idle
  ([`spike/results/live-spike.log`](spike/results/live-spike.log)).

Limits:

- No production integration exists. The surface items above are
  proposals.
- One URL, mock OAuth, simulated navigation. No server restart test.
  No real URL security. No notification-path exercise in the spike. No
  worker-absent-past-deadline test.
- Storage atomicity and server dedup are assumed contracts.
- A bounded reviewer pass (z-pilot report, model glm-5.3-flash,
  transcript not independently inspected) led to the fresh-clock fix.

## Next steps

1. Add the owner orchestration as a new version in
   [`DURABLE_SESSION_ORCHESTRATION_REGISTRY`](../../../../packages/sdk/src/orchestration-registry.ts),
   next after 1.0.86. Port the spike contract from
   [`spike/urlElicitationOrchestration.ts`](spike/urlElicitationOrchestration.ts).
2. Add a typed consent and cancel command family at the session
   message boundary, on the
   [`sendInternalSessionMessage`](../../../../packages/sdk/src/session-messages.ts)
   pattern near line 184. Deliver them as durable queue events, never
   through `processAnswer`.
3. Add the portal consent verb next to `transport.sendAnswer` in
   [`controller.js`](../../../../packages/app/ui/core/src/controller.js)
   and render the consent card from the status projection.
4. Design the typed wake-up (L1 in
   [`INTERACTION.md`](INTERACTION.md)): after settlement, re-issue the
   original call or return the outcome as a tool result. No synthetic
   prompt. Add the final closed phase to the new orchestration version
   (L2).
5. Ship the adapter server: `-32042` before any effect, the
   authenticated status re-read tool, and operation-scoped idempotency
   keys. Written server obligations: deterministic status across the
   deadline, inert post-terminal duplicates, authenticated event
   admission, cross-generation deduplication.
6. Keep
   [`_resumeCopilotSession`](../../../../packages/sdk/src/session-manager.ts)
   elicitation-free. Do not wire `onElicitationRequest`.
7. Re-verify MCP 2025-11-25 semantics on any spec bump. Then decide on
   `requestState`.

## Sources

- Public Microsoft guidance:
  [style and voice](https://learn.microsoft.com/en-us/style-guide/top-10-tips-style-voice),
  [architecture decision record](https://learn.microsoft.com/en-us/azure/well-architected/architect-role/architecture-decision-record),
  [retry pattern](https://learn.microsoft.com/en-us/azure/architecture/patterns/retry),
  [reliability testing](https://learn.microsoft.com/en-us/azure/well-architected/reliability/reliability-test).
- Technical evidence: the folder
  [README](README.md),
  [SPECIFICATION.md](SPECIFICATION.md), the
  [spike evidence](spike/results/evidence.json), and the 2026-12-10
  [live integration test scripts](probes-2026-12-10/).
