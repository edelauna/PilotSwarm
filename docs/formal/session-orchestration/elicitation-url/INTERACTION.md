# Human-in-the-loop interaction: integration map and walkthrough

This document maps the URL-elicitation contract onto the real
user-interaction surfaces of PilotSwarm, and ships an isolated local
component that makes the contract interactive. The contract is
unchanged: [`spike::url-elicitation`](spike/urlElicitationOrchestration.ts)
1.0.0 stays frozen, its event contract is reused as-is, and no
production file is wired. Evidence classes follow
[`SPECIFICATION.md`](SPECIFICATION.md): confirmed (read in installed
artifacts), absent (no public API carries it), probed (run live), or a
recorded failure.

## Integration map, source to sink (verified lines)

The only user surface today is the portal
([`packages/app/ui/core`](../../../../packages/app/ui/core)), served by
[`packages/app/web`](../../../../packages/app/web). The existing
question path is an `ask_user` path. It is the pattern to reuse, not
the consent behavior: an answer must never become a prompt for this
contract.

| Step | Surface | Evidence | Class; reuse or new |
|---|---|---|---|
| 1. Tool asks; SDK emits the question event | The `ask_user` handler emits `session.input_required_started` through `opts.onEvent`; the schema sits at 2724 and the handler emit at 2728 | [`managed-session.ts:2728`](../../../../packages/sdk/src/managed-session.ts:2728) | Confirmed. Copy the emit shape for a `url_elicitation_required` event |
| 2. Orchestration projects status and parks | `case "input_required"` writes the response and publishes `input_required` | [`turn.ts:1557`](../../../../packages/sdk/src/orchestration_1_0_85/turn.ts:1557), republished at [`queue.ts:989`](../../../../packages/sdk/src/orchestration/queue.ts:989) | Confirmed. Reuse publish-plus-park; the spike exposes `setCustomStatus` |
| 3. Event transport to clients | The immediate-flush set carries `session.input_required_started`; persisted events carry it onward | [`session-proxy.ts:124`](../../../../packages/sdk/src/session-proxy.ts:124), persisted handling at [`session-proxy.ts:5002`](../../../../packages/sdk/src/session-proxy.ts:5002) | Confirmed. Add the new event type to the flush set |
| 4. Client UI renders and subscribes | Controller lists the event, shows a pending question, keeps a direct answer path | [`controller.js:576`](../../../../packages/app/ui/core/src/controller.js:576), render at [`controller.js:8393`](../../../../packages/app/ui/core/src/controller.js:8393) | Confirmed. Reuse the subscription and pending-card pattern; the card shows server, destination, deadline, status |
| 5. User act crosses the API boundary | `sendAnswer` wraps the management client, which checks the session is live and enqueues durably | [`node-sdk-transport.js:1651`](../../../../packages/app/host/src/node-sdk-transport.js:1651), [`management-client.ts:5480`](../../../../packages/sdk/src/management-client.ts:5480), API wrapper [`web-management-client.ts:330`](../../../../packages/sdk/src/web/web-management-client.ts:330), op registry [`generated-op-methods.ts:161`](../../../../packages/sdk/src/web/generated-op-methods.ts:161) | Confirmed. Reuse the admission checks (`_assertOrchestrationLive`, workflow guard) and durable enqueue. New: a typed consent and cancel verb, never answer-as-prompt |
| 6. What must not carry consent | An answer converts into a new prompt; a transport-loss retry replays the turn | [`queue.ts:1521`](../../../../packages/sdk/src/orchestration/queue.ts:1521) `processAnswer`, dispatched at [`queue.ts:1798`](../../../../packages/sdk/src/orchestration/queue.ts:1798); the transport-loss retry code is [`session-lifecycle.ts:463`](../../../../packages/sdk/src/session-lifecycle.ts:463); the typed internal-message enqueue for contrast is [`session-messages.ts:138`](../../../../packages/sdk/src/session-messages.ts:138) | Recorded failure path. Do not repurpose; `ask_user` completion stays OAuth-free |
| 7. Durable state owner | Versioned session orchestrations own the record | [`orchestration-registry.ts:16`](../../../../packages/sdk/src/orchestration-registry.ts:16), latest 1.0.86 | Confirmed. A new version after 1.0.86 owns the elicitation record; 1.0.82-1.0.86 stay frozen |
| 8. Resume path stays clean | `_resumeCopilotSession` must stay elicitation-free | [`session-manager.ts:2152`](../../../../packages/sdk/src/session-manager.ts:2152) | Confirmed. Keep unwired |

Two confirmed-absent facts bound the direct route and appear again in
the go/no-go: `ElicitationResult` (`types.d.ts` 956-964) offers no
keep-open action, and the handler answer is a one-shot pending-request
answer (`session.js` 1814-1840, installed artifacts). Probe 4 found no
recovery API after restart, and probe 3 recorded that no SDK event
carried the completion notification. Probe 7 recorded the CLI retrying
the tool once about 2 ms after accept, without waiting.

Boundaries to keep distinct: the API client
([`web-management-client.ts`](../../../../packages/sdk/src/web/web-management-client.ts))
speaks HTTP to the host; the host transport
([`node-sdk-transport.js`](../../../../packages/app/host/src/node-sdk-transport.js))
and SDK event batching
([`session-proxy.ts`](../../../../packages/sdk/src/session-proxy.ts))
are the HTTP/WS route; the durable owner is the Duroxide runtime store
behind the orchestration registry. Both interactive components touch
only the durable owner and its queue, which is why human input there
exercises the real contract.

## The walkthrough component

No z-pilot, no model call and no agent participate in a walkthrough
run. The stack is real: Duroxide 0.2.4 SQLite, the real MCP SDK 1.29.0
server and adapter on loopback HTTP. The one simulated piece is the
downstream OAuth grant, done by the existing
`test_complete_authorization` tool on the controlled server.

Files: [`spike/walkthrough.mjs`](spike/walkthrough.mjs) (reusable
noninteractive core `SpikeHumanLoop` plus the terminal menu) and
[`spike/test-walkthrough.mjs`](spike/test-walkthrough.mjs) (scripted
smoke). Both drive the frozen orchestration through the real controlled
adapter ([`spike/adapter.mjs`](spike/adapter.mjs)) and server
([`spike/server.mjs`](spike/server.mjs)). No UI mock, no disconnected
state object.

Menu actions and the contract each one drives:

| Action | Durable act | Expected projection |
|---|---|---|
| `a` accept | `consent` event on the `ue-events` durable queue | consents and simulated navigation appear; still waiting |
| `m` mock authorization | `test_complete_authorization` over MCP; the server-side grant only | settled appears after the trusted status re-read; effect dispatches once |
| `d` decline / `x` cancel | `cancel` event; ends the local generation only | cancelled, zero effects, empty claims |
| `k` kill worker | SIGKILL of the tracked child pid only | deadline and record survive in SQLite |
| `w` restart worker | new worker on the same store | recovery through queued messages and the status re-read |
| `s` status | reads the durable projection and server state | authoritative only; no optimistic success |

Safety rules: no browser is opened and no navigation is performed.
Consent is one explicit action. Mock authorization is a second,
separate explicit action. The printed destination is the server's own
URL for the operation (a reserved example domain by default); opening
it manually is optional and holds no real grant. A browser return
alone is not a trusted completion in production. The auth token is
generated in memory per run and passed only to the spawned local
processes; it is never printed or written. The driver kills only the
children it spawned, never by process name.

## The live session spike (user-run)

[`spike/live-spike.mjs`](spike/live-spike.mjs) reuses the same
`SpikeHumanLoop` core behind an HTTP MCP wrapper that a real z-pilot
session calls as a tool; [`spike/run-live.sh`](spike/run-live.sh) runs
it under the alias settings. The wrapper owns the MCP client, so the
CLI sees no elicitation, as in probe 6. The last run log is
[`spike/results/live-spike.log`](spike/results/live-spike.log).

Recorded outcomes from that run, 2026-12-12:

| Scenario | Input | Outcome |
|---|---|---|
| Normal path | `a`, `m` | one tool call answered CONSENT_REQUIRED; operation completed; effects 1 |
| Worker kill | `a`, SIGKILL, restart, `m` | a new worker finished the operation; effects 1 |
| Decline | `d` | cancelled, 0 effects; the model reported nothing ran |
| Timeout | `a` after the deadline | timedOut, 0 effects; the model reported the failure |
| No nudge | `a`, `m`, no message | operation completed; the model made no further call |

## Recorded gaps from the live run, with proposed resolutions

- L1, the main gap: the model does not wake on its own. After the
  tool call ends with CONSENT_REQUIRED, nothing resumes the turn when
  consent finishes; the spike's nudge is a user-style prompt, which
  the design forbids. Proposed resolution: a typed wake-up message
  kind bound to the waiting orchestration; after settlement the
  session re-issues the original tool call or returns the outcome as
  a tool result, plus a user-visible retry control in the portal.
  This interface does not exist today and is production work.
- L2: the final status projection stays `phase: "waiting"` after
  success in 1.0.0; the runtime status says Completed. A reader must
  use the runtime status (the walkthrough terminal detection does,
  [`spike/walkthrough.mjs`](spike/walkthrough.mjs)), or the next
  orchestration version must write a final closed phase on every
  terminal path. The frozen 1.0.0 stays untouched.
- L3, positive: the model called the tool once per turn, stopped on
  CONSENT_REQUIRED and never invented a result. One small model, one
  short task.
- L4, expected: the CLI saw no elicitation on the wrapper route.

## Proposed typed envelopes (production obligation, not yet implemented)

Command family, delivered as durable queue events on the
`sendAnswer`/`sendInternalSessionMessage` pattern, never through
`processAnswer`:

```json
{"type":"urlElicitationConsent","operationId":"op-1","elicitationId":"el-op-1","gen":3}
{"type":"urlElicitationCancel","operationId":"op-1","gen":3,"reason":"user-decline|user-dismiss|user-cancel"}
{"type":"urlElicitationWake","operationId":"op-1","gen":3}
```

Projection event for the consent card, on the
`session.input_required_started` pattern:

```json
{"eventType":"session.url_elicitation_started","data":{"serverName":"...","destinationUrl":"...","deadline":"ISO-8601","operationId":"op-1","gen":3}}
```

Identity and permissions: the portal sends commands for a session it
owns; admission reuses `_assertOrchestrationLive` plus the ownership
checks the `sendAnswer` boundary already performs
([`management-client.ts:5480`](../../../../packages/sdk/src/management-client.ts:5480)).
Identity fences on the server key, as probe 1 confirmed for
`elicitationSource`; the completion fence stays server-side: server
identity, generation and deadline
([`urlElicitationOrchestration.ts:115`](spike/urlElicitationOrchestration.ts:115)).

UI states: `waiting` (card shown, nothing consented), `consented`
(still waiting; no effect), `settled` (completion accepted), terminal
`completed` (one effect) or `cancelled`/`timedOut` (zero effects,
empty claims). Rejected arrivals surface as a count with reasons,
never as silent drops. Read the runtime status for terminal state
until a version writes the closed phase (L2).

Offline, reconnect and restart: commands are durable queue messages,
so a closed portal loses nothing; a fresh client reconnects by reading
the same projection; a killed worker is recovered by a new worker on
the same store, which the `k`/`w` actions and the live worker-kill
run demonstrate.

## Manual checklist (terminal walkthrough; the user runs this)

Run from [`spike/`](spike/):

```bash
node walkthrough.mjs                    # default 20 s deadline
node walkthrough.mjs --timeout-ms=8000  # short deadline for the expiry case
```

| # | Scenario | Expected | Observed |
|---|---|---|---|
| 1 | `s` right after start | destination, deadline, phase waiting, zero effects, nothing consented or navigated | not run by user |
| 2 | `a` only | consent recorded; stays waiting; effects stay 0; no silent completion | not run by user |
| 3 | `a` then `m` (separate actions) | settled appears; terminal completed; `effectApplied=true`; server effects 1 | not run by user |
| 4 | `k` after `a`, then `m`, then `w` | same deadline as before the kill; completes once; effects 1 | not run by user |
| 5 | `d` (or `x`) any time | cancelled; effects 0; claims `{}`; later actions change nothing | not run by user |
| 6 | short deadline, `a`, wait | timedOut; effects 0; late actions inert | not run by user |
| 7 | repeat `a` or `m` after terminal | reported closed; no new effect | not run by user |

## Automated evidence

Scripted smoke ([`spike/test-walkthrough.mjs`](spike/test-walkthrough.mjs)),
2026-12-12: H1 accept-plus-restart completes with exactly one effect
and the deadline retained; H2 decline cancels with zero effects; H3
deadline expires with fenced arrivals recorded; H4 cancel beats a
completion that lands after it. Pass in 8.0 s; sanitized evidence in
[`spike/results/interaction-smoke.json`](spike/results/interaction-smoke.json),
worker logs in [`spike/results/walkthrough/`](spike/results/walkthrough/).
A scripted CLI check (`stdin: a, m, s, q`) showed the same states on
screen. The original five-scenario evidence stays separate in
[`spike/results/evidence.json`](spike/results/evidence.json); the
regression rerun of [`spike/test-spike.mjs`](spike/test-spike.mjs) on
2026-12-12 passed the same five scenarios in 40.7 s.

## Limits and recorded notes

1. The user ran the live session spike; the terminal walkthrough
   checklist above is still not run by the user, and the observed
   column stays untouched until then.
2. Decline maps onto the spike's single `cancel` close act. A distinct
   decline verdict is a production obligation for the command family,
   not a change to the frozen contract.
3. The spike records the navigation act together with consent
   ([`urlElicitationOrchestration.ts:112`](spike/urlElicitationOrchestration.ts:112)).
   Production must separate user consent from the actual
   user-initiated navigation; the walkthrough enforces this separation
   by having no navigation at all.
4. Settlement always goes through the trusted authenticated status
   re-read; the completion notification path stays unexercised on this
   route. `elicitationId` appeared in live probe events but the read
   type lines did not show it; treat the field as version-sensitive.
5. The wake-up gap (L1) is open and is the missing production piece on
   this route. No hidden synthetic prompt is acceptable.
6. Not tested: a long multi-step task on the production model; a
   worker kill during the model's turn; a real browser, real OAuth
   server and the portal; whether other tool-result wording makes the
   model retry during the wait; OAuth to the MCP server itself
   (separate SDK handlers, untested); reruns on CLI 1.0.124.
7. MCP 2026-07-28 removes the completion notification and
   `elicitationId`; the retry of the original call becomes the
   completion signal. Nothing confirms `-32042` is retired. The route
   depends on 2025-11-25 semantics; the multi-round-trip retry page is
   not yet read, and the `requestState` decision stays open.
8. The one-time token is visible in the local children's process
   arguments on this machine. Acceptable for a local spike; a real
   deployment must pass credentials out of band.
