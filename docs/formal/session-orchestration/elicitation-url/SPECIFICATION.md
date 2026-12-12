# URL-mode MCP elicitation: specification and evidence record

This appendix holds the full design contract, the TLA+ model record, the
probe record and the spike record. [`README.md`](README.md) is the entry
point and keeps only status, reading order, reproduction and limits. The
detail below moved here unchanged on 2026-12-12, with three kinds of
edit: repository source links repaired to resolve from this folder,
stale claims reconciled where noted, and nothing else reworded.

## Status

| Item | Value |
|---|---|
| Decision recorded | URL mode for the MCP server's expired downstream OAuth; the URL-required error path first, with an explicit safe-retry contract; open-request recovery is outside the spike |
| Code the model is bound to | PilotSwarm `c07703564` (clean tree; no elicitation wiring exists: `grep -rn "onElicitationRequest\|ElicitationContext\|elicitation" packages/sdk/src` is empty) |
| Sources (oracles) | `@github/copilot-sdk` 1.0.34 (`onElicitationRequest`, `ElicitationContext`, `ide.elicitation_complete`); `@modelcontextprotocol/sdk` 1.29.0 (`UrlElicitationRequiredError`, code `-32042`); MCP protocol baseline candidate 2025-11-25 |
| Integration review | 2026-12-10: installed SDK dist, generated RPC and event types, and the CLI install read, then seven live probes against a local mock MCP server with an account-backed CLI session. The CLI is a native binary (`node_modules/@github/copilot-linux-x64`), not readable source. Verdicts live in Integration decisions and blockers. The probe scripts live in [`probes-2026-12-10/`](probes-2026-12-10/) |
| Route verdict | Direct Copilot route: no-go for the full restart-safe contract, forced by probes 3, 4 and 7. Controlled MCP adapter route: proposed, supported by probes 5 and 6 |
| TLC | `tla2tools.jar` v1.7.4 (TLC 2.19, sha256 `936a262`...), Java Temurin 21.0.12, 2 workers |
| Run | batch ue2, 2026-12-10 02:38 UTC: 17 of 17 cases as expected (3 PASS, 13 expected safety violations, 1 witness); largest case 4,381 distinct states |
| Spike | 2026-12-12: the isolated Duroxide adapter spike passed all five scenarios; see Durable adapter spike |

## Scope

1. The boundary the `-32042` answer creates: the original request has ended.
2. The safe-retry contract: a dispatch happens only after the durable record
   shows every required elicitation with accepted consent, a recorded
   navigation and a genuine settled completion.
3. Settlement fencing: this server, this generation, while the record is
   open and before the deadline; duplicates and late arrivals are inert.
4. Consent as a local act: persisted before navigation; never a completion;
   no wire answer to the ended request. An early genuine completion may be
   recorded, but it cannot replace consent.
5. Crash and restart: the worker parks; worker acts stop while parked; the
   durable record, its deadline and its settlement history survive by an
   assumed atomic-persistence contract; expiry fires with or without a
   worker.
6. Terminality scope: `timedOut` and `cancelled` end the local generation.
   The model claims nothing about the external OAuth transaction.
7. Server-backed idempotency: one external mutation per logical operation
   across retries, generations and crashes.
8. Deadline policy: a completion settles an open record only strictly
   before the deadline; at or after it, expiry wins. Consent and navigation
   act on an open record before the deadline, or on a settled record until
   the dispatch.

## Non-goals

1. Open-request recovery, resumption and status-check protocols; the SDK
   keep-open handler action (see Integration decisions and blockers).
2. Real OAuth flows, tokens, redirects, browser handling, URL fetches.
3. Consent UI design and any production elicitation implementation.
4. The client-to-MCP expired-authorization path: MCP 2025-11-25 handles it
   with HTTP 401 on the transport, a separate mechanism from URL mode.
5. Multiplicity beyond the all-settled gate: two required elicitations in
   the model show the gate; a general protocol for many elicitations is
   later work.
6. Orchestration changes and dependency upgrades. Reconciled
   2026-12-12: the implementation proposal now exists as
   [`TECH-BRIEF.md`](TECH-BRIEF.md); it stays a proposal and no
   orchestration changed.

## Expected findings

Written before the runs, per the guide. Each sentence names a failure the
spike must prevent.

1. F1 The worker dispatches the operation again before every required
   elicitation of the generation has settled.
2. F2 The model or worker treats user consent, or any UI act, as the
   elicitation's completion.
3. F3 A completion naming another server, or a stale generation, settles
   the record.
4. F4 A late genuine completion, or a duplicate, changes a terminal record.
5. F5 A restart recomputes the deadline, so the operation gets a fresh
   clock.
6. F6 Actionable UI appears before the record is persisted.
7. F7 A second external mutation happens without a server idempotency key:
   a crash between the effect and the recorded result leads to a second
   dispatch, and the operation mutates twice.
8. F8 The worker records a claim that the external grant completed, stopped
   or was revoked when only its local generation timed out or was cancelled.
9. F9 Navigation starts before durable consent exists.
10. F10 The contract fails across a worker death: a restart resets the
     deadline or drops the settlements the record once carried.
11. F11 A completion arriving at or after the deadline settles the open
     record and beats expiry.
12. F12 The worker dispatches though a required URL lacks accepted consent
     or a recorded navigation.
13. F13 The URL opens after the generation ended: after cancel or expiry,
     or on an open record past the deadline.
14. F14 A parked worker keeps acting, or a restart drops settlements while
     the deadline reads unchanged.

## Failures and invariants

| Failure | Invariant in [`UrlElicitation.tla`](UrlElicitation.tla) | Sabotage case |
|---|---|---|
| F1 | `Inv_NoRetryBeforeAllSettled` | `fault.ue-retry-any`, `fault.ue-retry-timedout` |
| F2 | `Inv_SettleGenuine` | `fault.ue-consent-settles` |
| F3 | `Inv_SettleGenuine` | `fault.ue-wrong-server` |
| F4 | guards: `Settle` fires only while `Open` and before the deadline; duplicates are inert | covered by `ue.hold-2x2` interleaving |
| F5 | `Inv_DeadlineOnce` | `fault.ue-deadline-reset` |
| F6 | `Inv_PersistBeforeExpose` | `fault.ue-expose-late` |
| F7 | `Inv_EffectOnce` | `fault.ue-no-dedup` |
| F8 | `Inv_ClaimsBoundToLocal` | `fault.ue-external-claim` |
| F9 | `Inv_NavigateAfterConsent` | guards checked by every hold case; reachability by `wit.ue-navigate` |
| F10 | `Inv_DeadlineOnce` and `Inv_SettleSurvivesRestart`, under the assumed atomic-persistence contract | `fault.ue-deadline-reset`, `fault.ue-restart-loss`; the parked window is exercised by `ue.hold-crash` |
| F11 | `Inv_ExpiryWinsTies` | `fault.ue-settle-at-deadline` |
| F12 | `Inv_NoRetryBeforeAllSettled` | `fault.ue-retry-no-consent` |
| F13 | `Inv_NavFenced` | `fault.ue-nav-after-close` |
| F14 | `Inv_ParkedFenced`, `Inv_SettleSurvivesRestart` | `fault.ue-worker-crashed`, `fault.ue-restart-loss` |

The witness case `wit.ue-navigate` violates `Inv_NeverNavigated` on purpose:
it shows the consent path is reachable, so the consent and navigation
guards are not vacuous.

## Source and sink bindings

Bound to `c07703564` and the installed SDK versions. Function and event
names, not line numbers, carry the binding; the line references below were
read at the bound versions for the record.

Sources, existing:

| Source | Shape at the bound versions |
|---|---|
| `@github/copilot-sdk` `onElicitationRequest` | `types.d.ts` 2754: optional `ElicitationHandler` on session options |
| `ElicitationContext` | `types.d.ts` 991-1004: `sessionId`, `message`, `requestedSchema?`, `mode?` (`"form"` or `"url"`), `elicitationSource?`, `url?` |
| Handler dispatch | `session.js` 1814-1840: the handler's result becomes the elicitation action; a thrown handler error maps to cancel |
| Handler context construction | `session.js` 1132-1146: the handler gets `sessionId`, `message`, `requestedSchema`, `mode`, `elicitationSource`, `url`. The event's `requestId` and `toolCallId` stay outside the handler context |
| `elicitation.requested` data | `generated/session-events.d.ts` 13777-13810: `requestId`, `elicitationSource`, `elicitationSourceDisplayName`, `toolCallId`, `mode`, `url`; the event is `ephemeral: true` (13756). The docs name `elicitationSource` as the identity and put the display name in a separate trusted-catalog field (13779-13785). The live probe event also carried an `elicitationId` field that no SDK type declares and no SDK code reads. Treat it as runtime pass-through (probe 2) |
| `elicitation.completed` data | `generated/session-events.d.ts` 13870-13885: `requestId`, `action`, `content`; `ephemeral: true` (13849). A live subscriber joins requested to completed by `requestId` |
| `ide.elicitation_complete` | `generated/session-events.d.ts` 2037-2081: `IdeElicitationCompleteData` carries only `elicitationId`; the event is `ephemeral: true`, not persisted, and no SDK code consumes it |
| `ui.handlePendingElicitation` | `generated/rpc.d.ts` 38633-38643 and 38768-38770: the answer carries `accepted`, false when unknown, expired, or already resolved by another client. This fences the live UI answer, not the durable record |
| Pending recovery | `generated/rpc.d.ts` 26049-26087: `listPendingRequests` covers external tool calls only. Pending permissions reconstruct from event history (26089). No API lists pending elicitations or replays their completions |
| `@modelcontextprotocol/sdk` `UrlElicitationRequiredError` | `dist/esm/types.d.ts` 7937; code `-32042` at 265 and `spec.types.d.ts` 171. URL elicitations carry per-item `elicitationId` and `url` (~5325-5334). `notifications/elicitation/complete` carries only `elicitationId` (5340-5377, `spec.types.d.ts` 2290-2298) and is optional |

Sinks and constraints in PilotSwarm, existing:

| Place | Constraint the model must respect |
|---|---|
| [`packages/sdk/src/session-manager.ts`](../../../../packages/sdk/src/session-manager.ts) | `_resumeCopilotSession` (2152) wraps resume and forwards `mcpServers` (2152, 483-636); no `onElicitationRequest` is wired anywhere |
| [`packages/sdk/src/managed-session.ts`](../../../../packages/sdk/src/managed-session.ts) | a user input there (2728) is an acknowledgment, not a completion |
| [`packages/sdk/src/orchestration/queue.ts`](../../../../packages/sdk/src/orchestration/queue.ts) | an answer becomes a new prompt (`processAnswer`, 1521); the durable wait timer race (962) shows ephemeral timers cannot carry this contract |
| [`packages/sdk/src/session-lifecycle.ts`](../../../../packages/sdk/src/session-lifecycle.ts) | a runtime-loss replay (463) can repeat uncommitted work, which is why the mutation needs a server idempotency key |

Sinks proposed by this spec, not implemented: an elicitation handler that
persists the record; the expose step; the settlement validator; the retry
gate that reads only the durable record.

## Correlation gaps

1. The handler context (`types.d.ts` 991-1004) carries no elicitation id
   and no server identity beyond the `elicitationSource` string. Confirmed
   at `session.js` 1132-1146: the dispatch drops the event's `requestId`
   and `toolCallId` before the handler runs, so a handler cannot correlate
   its own answer.
2. A live join exists at the event level: `elicitation.requested` and
   `elicitation.completed` share `requestId` (`generated/session-events.d.ts`
   13799-13801, 13882-13884), and a subscriber can also read the server
   name. Both events are `ephemeral: true` (13756, 13849), so the join
   dies with the process. Only a persisted record carries the contract
   across restarts. Probe 2 saw no `toolCallId` in its run. Probe 4
   killed the host mid-elicitation: `resumeSession` replayed neither the
   handler nor any elicitation event, and every listing API came back
   empty.
3. The raw MCP `notifications/elicitation/complete` carries an
   `elicitationId` that matches the URL elicitations of the `-32042`
   answer (`@modelcontextprotocol/sdk` `dist/esm/types.d.ts` 5340-5377).
   Probe 3 sent it live and no SDK event carried any value from it: the
   CLI drops the raw completion notification. Probe 2 confirmed the other
   half: the CLI converts `-32042` into `elicitation.requested` with
   `mode: "url"`, the URL, `requestId`, and an `elicitationId` field that
   no SDK type declares and no SDK code reads.
4. No restart recovery path for pending elicitations: `listPendingRequests`
   recovers external tool calls (`generated/rpc.d.ts` 26049-26087) and
   pending permissions reconstruct from event history, but no API lists
   pending elicitations or replays their completions. The session status
   kind `"elicitation"` (`generated/rpc.d.ts` 326-329) names the wait
   without an id. The durable record must close this gap.
5. A generic elicitation completed receipt, a session completion receipt,
   or an assistant completion is not downstream OAuth completion. Only a
   validated completion, or an explicit trusted status check, settles.
6. The model keeps `Required` (elicitation ids), `Servers` (identities)
   and the generation apart for exactly this reason.

## Integration decisions and blockers

Evidence classes: confirmed (read in installed artifacts), absent (no
public API carries it), probed (run live on 2026-12-10 against a local
mock server and an account-backed CLI session), or a recorded failure. A
recorded failure is a probe that did not pass. Probe environment:
`@github/copilot-sdk` 1.0.34, CLI 1.0.112, `@modelcontextprotocol/sdk`
1.29.0, model `glm-5.3-flash` through a bring-your-own-model provider.
Each probe ran once. The probe scripts live in
[`probes-2026-12-10/`](probes-2026-12-10/). Their original /tmp location
is ephemeral.

Spec drift: the target revision stays MCP 2025-11-25. The 2026-07-28
revision removes `notifications/elicitation/complete` and the
`elicitationId` field. The client then learns the outcome by retrying the
original request, and a server that needs correlation puts its own id in
`requestState`. Nothing confirms that `-32042` is retired. The adapter
route leans on 2025-11-25 semantics and must re-verify them on any spec
bump.

The keep-open handler action is out of scope. The user chose the
ended-request path, and `ElicitationResult` (`types.d.ts` 956-964)
offers no keep-open action.

| # | Unknown | Decision | Evidence | Blocker |
|---|---|---|---|---|
| 1 | Handler keep-open action | Out of scope by user decision | Confirmed absent: the handler answer is a one-shot pending-request answer (`session.js` 1814-1840). Probe 7 adds a practical twist: the CLI retries the tool once right after the handler returns accept, so the direct route would need a keep-open handler it cannot have | None. The ended-request contract does not need it |
| 2 | Completion delivery and correlation id | Fence on the durable record. Do not rely on an SDK event for completion | Probed fail (probe 3): the server sent `notifications/elicitation/complete` and no SDK event carried it. `elicitation.completed` fires only when the handler answers, with `requestId` and `action` | The direct route cannot see the notification. Only the adapter route can |
| 3 | Stable `elicitationSource` identity | Trust `elicitationSource` as the identity. PilotSwarm fences against the server key in its own MCP config | Probed pass (probe 1): the config key reached `elicitationSource` in the handler context and in `elicitation.requested`. The runtime docs separate a trusted-catalog display name (`generated/session-events.d.ts` 13779-13785) | None for the tested case. Retest if the config source changes |
| 4 | Durable record location | A new typed record family owned by the session orchestration. Ephemeral CLI events are never the source of truth | Confirmed (`ephemeral: true` types) and probed (probe 4): a hard kill left no trace of the elicitation, and no recovery API returned anything | None for the design. Implementation is later work |
| 5 | Retry re-entry without a new prompt | No production hook exists. A dedicated typed elicitation command path is required | Recorded failure path: an answer becomes a new prompt ([`packages/sdk/src/orchestration/queue.ts`](../../../../packages/sdk/src/orchestration/queue.ts), `processAnswer` 1521), and a transport-loss retry replays the whole turn ([`packages/sdk/src/session-lifecycle.ts`](../../../../packages/sdk/src/session-lifecycle.ts), 463). Probe 7 shows the CLI's own retry is one immediate re-call that the host cannot fence | A spike adapter must prove the typed command path. Never inject a prompt |

### Go/no-go

1. Direct Copilot route: no-go for the full restart-safe contract at the
   installed versions. Four probed facts force it: the completion
   notification is invisible to the SDK (probe 3), no API recovers a
   pending elicitation after a restart (probe 4), the handler context
   carries no correlation id, and the CLI retries once right after accept
   without waiting for completion (probe 7). Probe 7 is the keep-open
   need this spec keeps out of scope, and a restart also loses the open
   handler. A newer SDK is unlikely to fix this: the 2026-07-28 spec
   revision removes the completion notification entirely.
2. Controlled MCP adapter route: proposed, not existing. A PilotSwarm-owned
   MCP server wraps the target tool and holds its own MCP client
   connection. That client receives `UrlElicitationRequiredError` with
   per-elicitation ids and `notifications/elicitation/complete`
   (`@modelcontextprotocol/sdk` `dist/esm/types.d.ts` 7937, 5340-5377), so
   identity, record and delivery stay under PilotSwarm control with no CLI
   dependence. Probes 5 and 6 support the route. It still depends on
   2025-11-25 semantics.

### Record ownership and retry re-entry design (proposed)

1. Source of truth: a versioned session orchestration owns one elicitation
   record per logical operation. Fields: operation id, server identity,
   required elicitations with their ids, consent, navigation, settlements,
   deadline, status. Orchestration code is immutable once deployed, so the
   change needs a new orchestration version: freeze the current version,
   add the new one, and register it in the registry
   ([`packages/sdk/src/orchestration-registry.ts`](../../../../packages/sdk/src/orchestration-registry.ts)).
   Existing instances replay their old version untouched.
2. Writes: consent, navigation and settlement go through typed activities,
   so replay re-reads them from history. One activity settles a record.
   The validator checks server identity and generation inside that
   activity. Continue-as-new is unnecessary for a bounded record.
3. Deadline: a durable timer scheduled at record creation. The in-loop
   timer races a queued message
   ([`packages/sdk/src/orchestration/queue.ts`](../../../../packages/sdk/src/orchestration/queue.ts), 962),
   so it cannot carry the deadline. The wake handler reads the record and
   the persisted deadline and never recomputes the clock.
4. Re-entry: a new typed queue message kind bound to the waiting
   orchestration, not an `ask_user` answer
   ([`packages/sdk/src/managed-session.ts`](../../../../packages/sdk/src/managed-session.ts), 2728).
   The retry gate in the orchestration reads the record and dispatches.
   This interface does not exist today. The spike builds it behind an
   adapter and must not present it as a production hook.
5. Settlement fallback: a lost completion notification needs an explicit
   trusted status query. The candidate server contract is an
   idempotency-keyed re-read tool call on the MCP server that reports
   request state without mutation. Without such a contract, expiry plus a
   fresh user prompt is the only safe recovery, and that is a new
   generation, not a retry.

### Probe record, 2026-12-10

Each probe ran once against the mock server in
[`probes-2026-12-10/`](probes-2026-12-10/).

| Probe | Result | Detail |
|---|---|---|
| 1 Identity | Pass | `elicitationSource` equals the PilotSwarm config key in the handler context and in `elicitation.requested` |
| 2 Error surface | Pass | The SDK received `elicitation.requested` with `mode: "url"`, the URL, `requestId`, and an undeclared `elicitationId`. No `toolCallId` in this run |
| 3 Completion delivery | Fail | No SDK event carried a value from the MCP completion notification |
| 4 Restart recovery | Pass, no recovery API | After a hard kill, `resumeSession` replayed neither the handler nor an elicitation event. `getEvents`, pending tool, pending permission and queue listings returned nothing about the elicitation. `ui.handlePendingElicitation` with the old `requestId` returned not accepted. The session log kept one `tool.execution_start` with no completion |
| 5 Adapter delivery, offline | Pass | A direct MCP client received `-32042` and the completion notification with matching ids |
| 6 Wrapper tool result | Pass, smoke test | A wrapper MCP server held its own MCP client and recorded `-32042` plus the completion notification. The CLI saw no elicitation. The wrapper returned a plain text result. The model reported it, called once and did not loop. After a user message, the model retried and got the real result |
| 7 Retry timing | Finding | The CLI retries the tool call once, right after the handler returns accept. It does not wait for the completion notification. If auth is not ready, the retry returns `-32042` again, the tool call fails, and the error reaches the model. No loop, no second prompt |

### Limits of the adapter evidence

1. Probe 6 used a small model and one short task. A longer task may make
   the model retry too early, give up, or invent a result. Test on the
   production model before relying on the route.
2. The probe wrapper kept its record in memory. A restart loses it. The
   durable record of the design is still needed.
3. Probe 6 used a user message to trigger the retry. The design uses a
   typed queue message. The spike does not test that yet.
4. The MCP spec says the server MAY send the completion notification. A
   server that sends none leaves three options: a user confirmation, a
   timed retry, or a status tool.

Reconciled 2026-12-12: limit 3 is now partly closed. The spike drives
consent, completion and cancel over the typed durable queue
(`dequeueEvent` on `ue-events`), not over a user message. The production
typed command path still does not exist.

### Open items

1. Read the multi-round-trip retry page in the 2026-07-28 spec revision
   and decide whether the adapter should target `requestState` later.
2. Test the production model on a multi-step task with the wrapper.
3. Cover OAuth to the MCP server itself. The SDK has separate handlers
   (`McpOauthHandlePendingRequest`,
   `McpHeadersHandlePendingHeadersRefreshRequest`). They are untested and
   outside this note.
4. Rerun probes 1 to 3 and 7 if the pinned CLI version changes.
5. Confirm the undeclared `elicitationId` field in the live event against
   a CLI update. Today it is runtime pass-through with no SDK type and no
   reader.

## Trust boundaries

1. The MCP server owns the downstream credentials and the OAuth state
   binding. The worker never sees tokens or codes.
2. A completion notification crosses a trust boundary: the validator checks
   server identity and generation before it settles anything.
3. Authorization URLs are sensitive: the UI may show the destination, the
   user consents before navigation, and no backend process fetches the URL.
4. No tokens, codes or full authorization URLs belong in agent messages,
   logs or snapshots.
5. The model abstracts identity and policy checks; it does not prove real
   URL validation, host policy or transport security. Those obligations
   stay with the implementation.

## Identity and generation separation

The contract keeps these apart, and the model binds each to its own
dimension: the logical operation id (one per model run), the retry
generation (`gen` in `Kinds`; a stale `gen = 0` is rejected), the ended
request id (folded into the generation), the URL elicitation ids
(`Required`), and the server identity (`Servers` versus the issuing
`Server`). Session, tenant and user bindings are outside the model; the
record schema must carry them. A local operation id alone gives no
exactly-once effect: `fault.ue-no-dedup` shows a crash between the effect
and the recorded result leading to a second dispatch and a second mutation
without the server-backed key.

## The model

| Variable | Dimension |
|---|---|
| `store` | the durable record: tag, status (`open`, `settled`, `timedOut`, `cancelled`), consents, settled, seen, navigated, settledAt, deadline |
| `requestSeen` | volatile note that `-32042` arrived |
| `uiShown` | actionable UI exposed |
| `inFlight` | a retry dispatch in flight (volatile) |
| `resulted` | volatile: a dispatch returned; a re-dispatch needs a crash first |
| `fxDone` | volatile: the current dispatch already applied its effect |
| `crashed` | the worker is parked, between `Crash` and `Restart` |
| `navBad` | probe: navigations outside the fence; empty in a correct run |
| `fx` | external mutations applied for the operation |
| `claims` | worker claims; only `retryReady` is local |
| `deadline0` | observer: the first persisted deadline |
| `settled0` | shadow: settlements ever durably recorded |
| `clk` | 0 to `ClockMax` |

The completion oracle picks any `[eli, srv, gen]`; `Genuine` demands this
server and generation 1. The user oracle grants consent or cancels. `Crash`
and `Restart` are always enabled; a completion or an expiry can land while
the worker is parked.

The deadline policy is explicit. A completion settles an open record only
strictly before the deadline; at or after the deadline, expiry wins the
open record, and `Inv_ExpiryWinsTies` reads the settlement time from the
record. Consent and navigation act on an open record before the deadline,
or on a settled record until the dispatch. A timed-out or cancelled
generation accepts neither.

While parked, the worker persists nothing, exposes nothing, records no
consent, navigation or cancel, and dispatches nothing; `Inv_ParkedFenced`
holds the line. `Crash` releases the in-flight dispatch, so no separate
release action exists. `Persist` assumes the store applies each write
atomically: the record, its deadline and its settlement history survive by
that contract. The `settled0` shadow checks the model's use of the
contract, not a storage engine.

The retry gate reads the durable record alone: every required elicitation
needs accepted consent, a recorded navigation and a genuine settled
completion. An early genuine completion is recorded, but it cannot replace
consent. Each dispatch carries one effect opportunity, and a returned
result ends the operation's dispatches; a re-dispatch needs a crash first.

Bounds: one logical operation, up to two required elicitations, two
servers, `ClockMax` 3 or 4, `Timeout` 2, at most two mutations, and
dispatches bounded to one plus crash-interrupted replays.

## Cases

[`cases.tsv`](cases.tsv) and [`cases.json`](cases.json) hold the 17 cases;
`tlc_cases.py` generates the settings files.

| Case | Expected | Shows |
|---|---|---|
| `ue.hold-1` | PASS | one elicitation, one server: all invariants under full interleaving |
| `ue.hold-2x2` | PASS | the consent, navigation and all-settled gate and the identity fence with two of each |
| `ue.hold-crash` | PASS | a wider clock with park and restart anywhere |
| `fault.ue-consent-settles` | `Inv_SettleGenuine` fails | consent is not completion |
| `fault.ue-wrong-server` | `Inv_SettleGenuine` fails | the identity and generation fence matters |
| `fault.ue-settle-at-deadline` | `Inv_ExpiryWinsTies` fails | expiry wins the tie at the deadline |
| `fault.ue-retry-any` | `Inv_NoRetryBeforeAllSettled` fails | no dispatch after any one of many |
| `fault.ue-retry-no-consent` | `Inv_NoRetryBeforeAllSettled` fails | an early completion cannot bypass the consent and navigation gate |
| `fault.ue-retry-timedout` | `Inv_NoRetryBeforeAllSettled` fails | expiry is terminal; no silent retry |
| `fault.ue-deadline-reset` | `Inv_DeadlineOnce` fails | restart must not reset the clock |
| `fault.ue-restart-loss` | `Inv_SettleSurvivesRestart` fails | a restart must not drop settlements |
| `fault.ue-worker-crashed` | `Inv_ParkedFenced` fails | a parked worker dispatches nothing |
| `fault.ue-no-dedup` | `Inv_EffectOnce` fails | the idempotency key is part of the contract |
| `fault.ue-expose-late` | `Inv_PersistBeforeExpose` fails | persist before UI |
| `fault.ue-external-claim` | `Inv_ClaimsBoundToLocal` fails | no claim about the external grant |
| `fault.ue-nav-after-close` | `Inv_NavFenced` fails | no navigation after the generation closed |
| `wit.ue-navigate` | `Inv_NeverNavigated` fails | the consent path is reachable |

## How to run

Run [`check-packet.sh`](check-packet.sh), then the runner:

```bash
cd docs/formal/session-orchestration/elicitation-url
TLA_TOOLS=<dir with tla2tools.jar v1.7.4> ./run-tlc.sh <out-dir>
```

The settings files generate from `cases.json` and `tlc-templates.json` and
are not committed. Read `<out>/executions.tsv` and each case's `tlc.log`.

## Run record

Batch ue2, 2026-12-10 02:38 UTC, bound to `c07703564`, TLC 2.19
(`tla2tools.jar` v1.7.4, sha256 `936a262`...), Java Temurin 21.0.12, 2
workers, `-Xmx2g`, the per-case limit at its default 300 s. Batch ue2
supersedes ue1: ue1 checked the packet before the six review corrections.
Commands, as executed then:

```bash
cd docs/formal/session-orchestration/elicitation-url
sha256sum README.md UrlElicitation.tla cases.tsv cases.json \
  tlc-templates.json run-tlc.sh check-packet.sh > SHA256SUMS
TLA_TOOLS=/home/dev/.claude/scratchpad/tla ./run-tlc.sh results-ue2
```

The runner verified `SHA256SUMS`, generated the settings files and ran
SANY on the module (exit 0).
17 of 17 cases matched their expectations: 3 PASS, 13 expected safety
violations, 1 witness violation. 0 PARTIAL, 0 VOID. The batch took about
15 s; no case neared the limit.

Manifest note, 2026-12-12: the manifest the ue2 run verified is preserved
verbatim as [`SHA256SUMS-ue2`](SHA256SUMS-ue2); its first line pins the
627-line README this appendix replaced. The current
[`SHA256SUMS`](SHA256SUMS) covers the relocated packet inputs (this
specification instead of the long README). The model, cases, templates and
runner files are byte-identical between the two manifests, so the ue2
verdicts stay bound to the files on disk.

| Case | Verdict | Target invariant | Distinct states | Depth |
|---|---|---|---|---|
| `ue.hold-1` | PASS, all 12 invariants | held | 1,141 | 18 |
| `ue.hold-2x2` | PASS, all 12 invariants | held | 4,381 | 21 |
| `ue.hold-crash` | PASS, all 12 invariants | held | 1,780 | 19 |
| `fault.ue-consent-settles` | violated as expected | `Inv_SettleGenuine` | 38 | - |
| `fault.ue-wrong-server` | violated as expected | `Inv_SettleGenuine` | 17 | - |
| `fault.ue-settle-at-deadline` | violated as expected | `Inv_ExpiryWinsTies` | 111 | - |
| `fault.ue-retry-any` | violated as expected | `Inv_NoRetryBeforeAllSettled` | 40 | - |
| `fault.ue-retry-no-consent` | violated as expected | `Inv_NoRetryBeforeAllSettled` | 118 | - |
| `fault.ue-retry-timedout` | violated as expected | `Inv_NoRetryBeforeAllSettled` | 195 | - |
| `fault.ue-deadline-reset` | violated as expected | `Inv_DeadlineOnce` | 126 | - |
| `fault.ue-restart-loss` | violated as expected | `Inv_SettleSurvivesRestart` | 98 | - |
| `fault.ue-worker-crashed` | violated as expected | `Inv_ParkedFenced` | 335 | - |
| `fault.ue-no-dedup` | violated as expected | `Inv_EffectOnce` | 848 | - |
| `fault.ue-expose-late` | violated as expected | `Inv_PersistBeforeExpose` | 12 | - |
| `fault.ue-external-claim` | violated as expected | `Inv_ClaimsBoundToLocal` | 98 | - |
| `fault.ue-nav-after-close` | violated as expected | `Inv_NavFenced` | 133 | - |
| `wit.ue-navigate` | violated as expected | `Inv_NeverNavigated` | 66 | - |

The hold runs found no new failure: in this model the contract holds as
specified, and the run is a null result for the design, not for any code.

Spot checks of the counterexamples confirm each sabotage shows its own
failure and nothing else. `fault.ue-settle-at-deadline` ticks to the
deadline and then `Settle` fires with the fence dropped: the record leaves
`Open` at `clk = deadline`, so `Expire` can no longer act.
`fault.ue-retry-no-consent` settles both required elicitations genuinely,
then dispatches with `consents` and `navigated` empty.
`fault.ue-restart-loss` settles, crashes and restarts: the record loses
`settled` while the deadline reads unchanged, and the `settled0` shadow
shows the gap. `fault.ue-worker-crashed` walks consent, navigation and
settlement, parks the worker, then dispatches: `crashed` and `inFlight`
hold together. `fault.ue-no-dedup` dispatches, applies one effect (`fx` 0
to 1), crashes before the result returns, restarts and dispatches again:
the second dispatch applies the second effect (`fx` 1 to 2). The old
one-dispatch-two-effects trace is gone, because `ApplyEffect` fires at
most once per dispatch. `fault.ue-nav-after-close` consents, cancels, then
opens the URL: the probe `navBad` fills, and `Inv_NavFenced` fails.

Bounds and limits:

1. One logical operation; the model does not cover two concurrent
   operations or a second generation that retries after expiry.
2. Two required elicitations and two servers; a larger multiplicity or a
   real identity space is unchecked.
3. `ClockMax` 4, `Timeout` 2: timing proportions are not calibrated to any
   real deadline. A settled record whose URLs were never opened cannot
   complete its gate; the model lets it sit, and re-elicitation is out of
   scope.
4. The completion oracle is a bounded set of `[eli, srv, gen]` triples; a
   real notification carries more fields and can be replayed by an
   attacker, which the model does not draw. A completion landing while the
   worker is parked assumes the delivery buffer holds it; losing it is
   open-request recovery, which is out of scope.
5. The store is assumed to apply each write atomically. The shadow
   invariants check the model's use of that contract; they are not
   evidence about any storage engine.
6. The model checks the proposed contract only. It proves nothing about
   production code, because no elicitation code exists at the bound
   commit.

Model-to-implementation gaps, recorded for the spike:

1. No worker-side path persists an elicitation record yet; `store` has no
   counterpart in [`packages/sdk/src`](../../../../packages/sdk/src).
2. The keep-open handler question is out of scope for the ended-request
   contract; Integration decisions and blockers records it as such. This
   spec makes no claim that the callback SDK proves structured error or
   completion propagation; correlation gaps 3 and 4 cover the unverified
   parts.
3. The direct completion path is dead, not merely unproven: probe 3
   showed no SDK event carries the MCP completion notification. Only the
   adapter's own MCP client sees it (probe 5).
4. The durable deadline has no store schema; the orchestration store's
   durable wait timer is the nearest existing contract and it races
   ([`packages/sdk/src/orchestration/queue.ts`](../../../../packages/sdk/src/orchestration/queue.ts), 962).
5. The retry gate has no caller: today an answer becomes a new prompt
   ([`packages/sdk/src/orchestration/queue.ts`](../../../../packages/sdk/src/orchestration/queue.ts), `processAnswer` 1521),
   which is exactly the unsafe path `Inv_NoRetryBeforeAllSettled` forbids.

## Durable adapter spike, 2026-12-12 (executed)

The bounded spike lives in [`spike/`](spike/). It runs the proposed
orchestration contract from "Record ownership and retry re-entry design"
against real Duroxide 0.2.4 persistence (its SQLite provider) and the real
MCP SDK 1.29.0 over streamable HTTP. No production file changed; the spike
registers one isolated orchestration,
`spike::url-elicitation` version 1.0.0, on its own runtime
([`spike/urlElicitationOrchestration.ts`](spike/urlElicitationOrchestration.ts)).

Files: the controlled downstream server
([`spike/server.mjs`](spike/server.mjs), one required URL per operation,
`-32042` before any effect, server-backed idempotency keys, authenticated
status re-read, `test_*` tools as the mock OAuth/user acts), the adapter
client ([`spike/adapter.mjs`](spike/adapter.mjs)), the versioned
orchestration, the worker child process
([`spike/worker.mjs`](spike/worker.mjs)), and the test harness
([`spike/test-spike.mjs`](spike/test-spike.mjs)). Run
`node test-spike.mjs` in `spike/` with Node 26 (type stripping runs the
`.ts` orchestration directly). Sanitized evidence lands in
[`spike/results/evidence.json`](spike/results/evidence.json) and per-worker
logs under [`spike/results/workers/`](spike/results/workers/). The
interaction layer adds [`spike/walkthrough.mjs`](spike/walkthrough.mjs)
(the reusable human-loop core and terminal menu),
[`spike/test-walkthrough.mjs`](spike/test-walkthrough.mjs), the
user-run live session wrapper
([`spike/live-spike.mjs`](spike/live-spike.mjs) with
[`spike/run-live.sh`](spike/run-live.sh)), and the separate evidence
files [`spike/results/interaction-smoke.json`](spike/results/interaction-smoke.json)
and [`spike/results/live-spike.log`](spike/results/live-spike.log).

Result, 2026-12-12: all five scenarios pass in about 41 s.

| Scenario | Contract point shown | Evidence |
|---|---|---|
| A restart | SIGKILL of worker 1 (pid recorded) while the record sat open; consent queued and mock authorization completed while no worker ran; worker 2 (new pid) on the same SQLite store recovered through the status re-read and dispatched | output `completed`; `out.deadline === deadline0` across the restart (no clock reset); exactly one external effect; dispatch of a queued consent message survived the restart |
| B expiry | consent but no completion | `timedOut`, zero effects, `claims: {}` — no claim about the external grant |
| B2 consent gate | completion recorded but no consent | `timedOut`, `settled` length 1, `consents` empty, zero effects — a genuine completion cannot replace consent |
| C identity and generation fence | wrong-server and stale-generation completions, then cancel | `cancelled`, both completions in `rejected` (length 2), `settled` empty, zero effects |
| D idempotency replay | crash injection: SIGKILL inside the effect activity after the server applied the mutation and before the activity result committed; worker 2 replayed the dispatch against the same key | server effect count 1 across both workers; replayed result `duplicate: true`; the crash window exists and the server-backed key fences it |

The crash window is real and reported, not hidden: a worker death between
the server mutation and the durable activity result re-runs the dispatch,
and only the server key makes it one effect. Without the key this is
`fault.ue-no-dedup`.

Findings recorded while building it:

1. `ctx.race()` in duroxide-node 0.2.4 takes exactly two tasks; the wait
   loop races one typed queue dequeue against the durable timer.
2. Consent, completion and cancel travel over one durable queue
   (`dequeueEvent`), not `waitForEvent`: an event raised while no waiter is
   armed is not retained, while queue messages persist across turns,
   parks and restarts.
3. The wait loop must exit on settlement, not only at the deadline; an
   earlier draft kept polling and dispatched only after expiry, which is
   the `fault.ue-retry-timedout` shape. The live execution history
   (`readExecutionHistory`) caught it.
4. An idle registered worker takes any pending activity dispatch from the
   store, so scenario A's leftover worker would have taken scenario D's
   effect and masked the crash. The harness now reaps every worker it
   spawns.
5. A bounded review pass (z-pilot = the Copilot CLI, model
   `glm-5.3-flash`, reviewer role, one file in scope, no file access
   beyond it) flagged the status re-read settling on a pre-query clock.
   Fixed: the settlement fences on a fresh clock read after the query
   (`utcNow()` re-read at
   [`spike/urlElicitationOrchestration.ts`](spike/urlElicitationOrchestration.ts), the `settledAt < record.deadline` check).
   Its other two findings are model-conformant: cancel after the deadline
   is terminal either way, and a first dispatch that needs no URL has an
   empty `Required` set, so the gate is vacuously satisfied.

Remaining gap, unchanged and still open: none of this is wired into the
live Copilot session loop. There is no production elicitation handler, no
session-orchestration record family, no typed queue re-entry message, and
no Copilot-side integration; the direct route stays no-go per the probe
record. The spike also runs the adapter's MCP client per activity call
over HTTP and holds no long-lived connection, so the completion
notification path (probe 5) is not exercised here; recovery uses the
trusted status re-read, which is the chosen contract.

The human interaction layer has its own record:
[`INTERACTION.md`](INTERACTION.md) carries the verified production
integration map, the proposed typed command envelopes, the terminal
walkthrough checklist with its expected and observed columns, the
scripted smoke evidence, and the findings from the user-run live
session spike, including the typed wake-up gap (L1) and the final
status projection gap (L2).

## Spike acceptance criteria

Status reconciled 2026-12-12. The list below is the original acceptance
criteria for later production work; the bracketed notes record what the
2026-12-12 spike already demonstrated, nothing more.

1. A handler persists the record before any UI, and the expose step reads
   the durable record only. [The spike's `setCustomStatus` expose reads
   the in-orchestration record; no production handler exists.]
2. The retry gate reads the durable record only, and fires once every
   required elicitation carries accepted consent, a recorded navigation
   and a validated completion. [Demonstrated by the spike's gate.]
3. A restart restores the record with its deadline and settlement history
   unchanged. [Demonstrated by spike scenario A on real SQLite.]
4. Expiry and cancel end the generation; nothing records a claim about
   the external grant. [Demonstrated by spike scenarios B, B2 and C.]
5. A replayed counterexample against the implementation, once it exists,
   shows the same ordering fault the model showed, or the gap is recorded.
   [Open; no implementation exists.]
6. The correlation gaps above are resolved or explicitly fenced.
   [Open for production; the spike fences on the durable record.]
7. The adapter spike replaces the probe's user-message retry with the
   typed queue message and re-plays the model's ordering checks against
   it. [Half met: the spike drives all consent, completion and cancel
   traffic over the typed durable queue. The TLC ordering replay against
   the implementation is still open.]

## Setup and evidence note

The tree was clean at `c07703564`. Node v26.13.1 through nvm and npm
11.20.0 ran `npm ci` (501 packages, exit 0), the SDK workspace build, and
real-file imports of PilotSwarm, `@github/copilot-sdk` 1.0.34,
`@modelcontextprotocol/sdk` 1.29.0 and `duroxide` 0.2.4. npm reported 39
audit findings, 2 critical, and gated the install scripts of esbuild,
koffi and protobufjs; nothing was remediated here. The TLC jar lives
outside the repo at `/home/dev/.claude/scratchpad/tla/tla2tools.jar` and
matches the pinned v1.7.4 sha256. The 2026-12-10 integration probes ran
against a local mock server; their scripts are copied into
[`probes-2026-12-10/`](probes-2026-12-10/). No production code changed.
The spike implementation took about 35 minutes by its author's own
account; no full active-work total was recorded, and no process or review
transcript is archived here beyond the labeled findings above.


## Accepted production integration boundary, 2026-12-12

[IMPLEMENTATION-DECISIONS.md](IMPLEMENTATION-DECISIONS.md) records the contract
converged through adversarial review. Production requires a server-enforced
no-effect challenge/prepare request before a separate locally gated idempotent
dispatch. This closes the early-first-effect window on activity redelivery;
ordinary mutation retries cannot safely substitute for challenge preparation.

The historical TLA model abstracts the authorization gate only. It does not
model worker activity suspension, SDK result delivery, dispatch-start
linearization, session Stop, or production continue-as-new. The implementation
tickets own those explicit tests; the bounded model is not proof of them.
The frozen spike and historical run bindings remain unchanged.
