# URL elicitation: implementation backlog and PR stack

Implementation backlog, 2026-12-12. Target fork: `edelauna/PilotSwarm`.
This plan is grounded against the packet and the working tree at main
`03c00d0d3`; see the baseline section. It is not a fresh protocol
compatibility assessment. Production currently has no elicitation wiring.

## Grounding baseline

Verified on 2026-12-12 at main `03c00d0d3175857afd5893ffc895bffaac5d4a19`.
The packet is published separately from this baseline. The pending-tool probe evidence in
[PENDING-TOOL-PROBE.md](PENDING-TOOL-PROBE.md) stays bound to Copilot SDK
1.0.34, bundled CLI 1.0.112, Node 26.13.1 and Duroxide 0.2.4.

| Pinned fact | Source |
|---|---|
| Durable session latest 1.0.86; compatibility floor 1.0.82 | [`orchestration-version.ts`](../../../../packages/sdk/src/orchestration-version.ts#L16) |
| Registered versions 1.0.82 to 1.0.85 plus latest | [`orchestration-registry.ts`](../../../../packages/sdk/src/orchestration-registry.ts#L20) |
| Spike orchestration frozen at 1.0.0 | [`urlElicitationOrchestration.ts`](spike/urlElicitationOrchestration.ts#L51) |
| Spike idempotency key embeds the generation | [`urlElicitationOrchestration.ts`](spike/urlElicitationOrchestration.ts#L205) |
| MCP SDK declared `^1.28.0`; installed 1.29.0 | [`packages/sdk/package.json`](../../../../packages/sdk/package.json#L97) |
| Copilot SDK 1.0.34 and CLI 1.0.112 pins | [`packages/sdk/package.json`](../../../../packages/sdk/package.json#L95) |
| Supported Node `^24.22.1 \|\| >=26.12.1` | [`package.json`](../../../../package.json#L62) |

Reusable production surfaces (extend these; do not duplicate them):

| Surface | Location |
|---|---|
| Two-task dequeue/timer race | [`queue.ts`](../../../../packages/sdk/src/orchestration/queue.ts#L964) |
| Prompt-producing answer reducer | [`queue.ts`](../../../../packages/sdk/src/orchestration/queue.ts#L1521) |
| Session-message admission and prompt envelope | [`session-messages.ts`](../../../../packages/sdk/src/session-messages.ts#L138) |
| Session resume path | [`session-manager.ts`](../../../../packages/sdk/src/session-manager.ts#L2251) |
| Event batch flush | [`session-proxy.ts`](../../../../packages/sdk/src/session-proxy.ts#L297) |
| Session status read for reconnect | [`session-status.ts`](../../../../packages/sdk/src/session-status.ts#L1) |
| Host transport | [`node-sdk-transport.js`](../../../../packages/app/host/src/node-sdk-transport.js#L1) |
| Web management client | [`web-management-client.ts`](../../../../packages/sdk/src/web/web-management-client.ts#L1) |
| Generated web operations | [`generated-op-methods.ts`](../../../../packages/sdk/src/web/generated-op-methods.ts#L1) |
| API surface contract | [`surface-contract.js`](../../../../packages/sdk/api/src/surface-contract.js#L1) |
| Pending-question card | [`controller.js`](../../../../packages/app/ui/core/src/controller.js#L8508) |

New proposed APIs (U03 to U12) do not exist in production today: the adapter
call/result boundary, the durable URL-operation record and owner version, the
typed consent/navigation/cancel queue route, the external-tool continuation
bridge, and the public projection events.

`processAnswer` and `sendInternalSessionMessage` both end in model prompts,
so neither is a direct semantic reuse path for a typed wake. The production
timer queue rehydrates and coalesces turn timers
([`queue.ts`](../../../../packages/sdk/src/orchestration/queue.ts#L295)); U06
persists its own deadline once and does not reuse that restoration path.

## Recommended next steps

1. Preserve the currently untracked feature packet in a reviewed spec commit.
   Review generated evidence for credentials before staging; do not stage
   unrelated files such as `git-output.txt`. [`check-packet.sh`](check-packet.sh)
   finds [`tlc_cases.py`](../../tlc_cases.py) two folders up, and its
   `SHA256SUMS` check passes at the baseline commit. `SHA256SUMS-ue2` pins the
   earlier ue2 run; its `README.md` entry predates later README edits and no
   longer matches. `IMPLEMENTATION-PLAN.md` is outside both sums files.
2. Do this work in your personal fork, as requested. Keep the source repository
   as `upstream` for reference and your fork as `origin`; record the exact source
   base plus the spec commit. Do not reset this working tree to prepare the fork.
   All implementation issues, branches and PRs stay in the fork. No upstream
   design/tracking issue or contribution is part of this phase.
3. Preserve the packet and continuation-probe evidence in the fork. Use this
   plan to coordinate the implementation tickets; an additional tracking issue
   is optional and, if useful, belongs in the fork. The user's fork-only scope
   takes precedence over CONTRIBUTING.md's upstream design-discussion workflow.
4. File the ticket drafts below with their complete bodies, replacing dependency
   IDs with issue links and pinning source references to the spec commit.
5. Implement one ticket per PR, with its own tests. Refresh implementation
   references in each PR that changes their target; retain historical evidence
   bindings. There is no final documentation-only or validation-only ticket.

## Accepted implementation decisions

[IMPLEMENTATION-DECISIONS.md](IMPLEMENTATION-DECISIONS.md) records the converged
contract after [adversarial review](ADVERSARIAL-REVIEW.md). It supersedes ambiguous
implementation details in the original drafts below. The full no-effect challenge,
activity-suspension, owner-only authorization, secret storage and portable CI
requirements apply to each affected ticket. Evidence remains feasibility evidence;
production tests must establish the new boundaries.

## Ticket sizing and common release policy

Each draft targets one point: one bounded implementation responsibility plus
its verification. These are provisional estimates, not a claim that every
unknown costs the same. Re-split a ticket before implementation if its concrete
change cannot fit the team's normal one-point budget. Dependencies are allowed;
they do not transfer a ticket's verification to another ticket. The scopes below
assign each behavior a primary owner, while consumer tests may repeat boundary
assertions.

Three drafts carry responsibilities that plausibly exceed one bounded change:
U03 (adapter boundary plus a server dedup capability contract), U05 (durable
records plus capacity and replay checks), and U06 (gate, timers, and replay).
Re-split along those seams before filing if the team's budget says so. U12
already states its split rule. U07's live supported-SDK scenario needs
configured model access through the repository live-test setup
([`vitest.live.config.js`](../../../../packages/sdk/vitest.live.config.js));
until it runs, the saved evidence in
[PENDING-TOOL-PROBE.md](PENDING-TOOL-PROBE.md) is the interface proof.

The spike and probe demonstrate feasibility on their tested paths only. The
release requirements below are future work, not already-proved facts. The
crash windows listed in
[PENDING-TOOL-PROBE.md](PENDING-TOOL-PROBE.md#limits-and-remaining-production-tests)
stay open until their tickets close them.

The first release pins MCP 2025-11-25. U04 enforces that revision and rejects
unsupported capabilities before effects. A later protocol upgrade will first
compare changed semantics, extend the adapter compatibility probes, and define
a versioned migration and rollback strategy before changing the pin.

Keep the feature opt-in until all production tickets are merged and tested.
Every PR includes its applicable tests and source-reference updates. SDK changes
run `npm run build --workspace=pilotswarm-sdk` and `npm run lint`; behavior
changes include a test under
[`packages/sdk/test/local/`](../../../../packages/sdk/test/local/) per
[`CONTRIBUTING.md`](../../../../CONTRIBUTING.md#L52). Use a disposable test
database with the repository local-test setup
([`CONTRIBUTING.md`](../../../../CONTRIBUTING.md#L22)). UI tests run
`node --test` in
[`packages/app/ui/core/test/`](../../../../packages/app/ui/core/test/);
browser coverage uses the existing Playwright runner
([`playwright.config.mjs`](../../../../packages/app/web/playwright.config.mjs)).
Every ticket states the additional cases it owns below.

U03–U12 add new modules outside `src/orchestration/`, explicitly new activity
contracts and test-only owner wrappers. They must leave deployed replayed
behavior and legacy activity inputs unchanged. U13a performs the atomic session
integration: freeze 1.0.86 using the repository’s directory/literal/hash-test
procedure, open the next version, register V7 activity names and capability
routing, and integrate `externalHold`, queues and carry state with defaults off.
Update retained-version, latest-version and source-version assertions in that PR.
U13b adds operator configuration, docs and enablement coverage without generator
edits. U13a is explicitly larger than one point; keep its mechanical freeze in
a separate commit for review. If an earlier PR changes replayed behavior, it
requires its own version. Never edit a deployed generator/helper graph in place.

## Ticket drafts

### U01 — Share spike process lifecycle and track owned children

**Context**

The URL-elicitation regression harness and terminal walkthrough independently
start the controlled MCP server and Duroxide workers. Duplicated lifecycle code
can leave a worker alive to consume another scenario's activity.

**Developer notes**

- Extract startup, readiness, tracked-child termination and cleanup into a
  spike-local helper used by [`test-spike.mjs`](spike/test-spike.mjs),
  [`walkthrough.mjs`](spike/walkthrough.mjs), and their wrappers where
  applicable. Preserve separate test assertions.
- [`walkthrough.mjs`](spike/walkthrough.mjs#L111) already tracks child PIDs.
  [`test-spike.mjs`](spike/test-spike.mjs#L78) still sweeps by process name
  with `pkill -9 -f`; replace that sweep with tracked handles. Reap children
  on normal exit, failure and interruption; make cleanup idempotent. Do not
  change orchestration or adapter semantics.
- Verification: run `node test-spike.mjs` and `node test-walkthrough.mjs` from
  `spike/` on Node 26. Exercise startup failure and interrupted cleanup; assert
  owned children exit and an unrelated sentinel process survives. Keep evidence
  separate from historical runs rather than silently overwriting their claims.
- Dependencies: none. Excludes terminal wording (U02).

### U02 — Make terminal walkthrough actions and outcomes accurate

**Context**

The isolated URL-elicitation walkthrough should explain available actions at
startup and accurately distinguish consent, mock authorization and completion.
The frozen spike can leave its projection waiting after runtime completion.

**Developer notes**

- Update [`walkthrough.mjs`](spike/walkthrough.mjs#L352) to show the menu
  before the first read blocks; today the menu prints only after the first
  input line arrives. Keep the existing truthful safety and terminal text;
  consent must not imply authorization or a browser open. Read authoritative
  runtime completion as well as projection; the waiting-projection gap is
  lesson L2 in [INTERACTION.md](INTERACTION.md#L118).
- Extend the scripted terminal/interaction checks in
  [`test-walkthrough.mjs`](spike/test-walkthrough.mjs) to cover startup menu,
  consent-only waiting, success, decline and timeout output. Run
  `node test-walkthrough.mjs` in `spike/`. Preserve the frozen orchestration.
- Dependencies: U01 if touching its extracted lifecycle. Excludes production UI.

### U03 — Add operation-scoped deduplication to the controlled adapter

**Context**

An ended URL-required call must retry the same logical operation. A worker can
crash after an external mutation but before recording the result. The spike's
generation-scoped key does not prevent another generation applying it again.

**Developer notes**

- Introduce the production adapter call/result boundary near SDK activity
  registration, using [`adapter.mjs`](spike/adapter.mjs#L23) as evidence, not
  production storage. The spike key embeds the generation
  ([`urlElicitationOrchestration.ts`](spike/urlElicitationOrchestration.ts#L205)),
  which is the cross-generation gap this ticket removes. Persist operation
  identity and bind immutable server/tool/argument identity. Carry an
  operation-scoped key unchanged across generations and replay.
- Require downstream atomic deduplication plus result retrieval; fail closed
  when unsupported. The spike server's per-operation key map
  ([`server.mjs`](spike/server.mjs#L108)) demonstrates the contract but does
  not promise production storage semantics. Adapter-local caching alone
  cannot guarantee effect-once.
- Tests in SDK local coverage use a controlled durable server fixture: crash
  after mutation before activity commit, retry across generations and server
  restart, return the original result with exactly one effect. Conflicting
  payload reuse and unsupported servers fail before effect. Run SDK checks.
- Dependencies: none. Excludes URL-required interpretation (U04), wait loop (U06).

### U04 — Normalize URL-required responses and trusted status reads

**Context**

The controlled adapter must receive `-32042` itself, before any external effect,
and recover completion using authenticated server status. Direct Copilot
elicitation callbacks are not the selected route.

**Developer notes**

- Extend U03's adapter boundary with typed URL-required and authenticated
  status results: operation ID, stable server key, generation, elicitation IDs,
  required URL set and completion facts. The spike shapes are in
  [`adapter.mjs`](spike/adapter.mjs#L23). Validate malformed/missing
  correlation.
- Pin the supported MCP protocol revision to 2025-11-25. The URL-required
  error and the status read are a controlled-server contract: the spike
  status read is a custom `authorization_status` tool
  ([`adapter.mjs`](spike/adapter.mjs#L48)), not a standard MCP status method.
  Credentials remain in the adapter and pass out of band. The SDK
  `onElicitationRequest` surface exists but stays unwired. An unavailable
  status read settles nothing and never moves the deadline; the spike gate
  already fences fresh clock reads strictly before the persisted deadline
  ([`urlElicitationOrchestration.ts`](spike/urlElicitationOrchestration.ts#L168)).
  First release uses trusted status recovery; notification support is
  deferred explicitly.
- SDK local tests: pre-effect URL-required response; two required URLs;
  authenticated status; wrong server and stale generation; unavailable status
  gives no completion; malformed response and unsupported revision fail closed.
  Assert no credential or full URL appears in adapter logs. Run SDK checks.
- Dependencies: U03. Excludes owner settlement/deadline policy (U06).

### U05 — Persist URL-operation records before publishing consent state

**Context**

The session orchestration needs one durable source of truth for an operation's
consent, navigation, completion and outcome. No production record exists.

**Developer notes**

- Add the owner record schema and persistence helpers outside the deployed
  orchestration tree; use a test-only owner wrapper until U13a integration. Record operation/turn correlation, immutable call identity,
  generation, required elicitation set, initial absolute deadline and terminal
  outcome. Per
  [PENDING-TOOL-PROBE.md](PENDING-TOOL-PROBE.md#implementation-implications),
  also persist the SDK session, request, and tool-call IDs that U07 needs for
  continuation, before dispatching the operation. Retain sensitive URL
  material only in protected storage.
- Persist before exposing any actionable state. Carry records through restart
  and continue-as-new. Bound concurrent pending operations and record retention;
  reject excess admission before creating work. Keep feature disabled by default.
- SDK local tests: crash between persist and expose; restart and continue-as-new
  preserve identity/deadline; independent concurrent operations do not collide;
  disabled mode and ordinary tool calls retain existing behavior; capacity
  rejection creates no orphan. Include old-version replay/serialization checks.
- Dependencies: U04. Excludes queue reducer/timers (U06) and UI (U12).

### U06 — Enforce the durable consent, settlement and retry gate

**Context**

An operation may dispatch only when every required URL has consent, recorded
navigation and genuine completion. A completion alone is insufficient.

**Developer notes**

- In a new, unreachable owner helper and test-only wrapper, consume typed
  durable queue events and race dequeue
  against one durable timer. Reuse the existing two-task race pattern at
  [`queue.ts`](../../../../packages/sdk/src/orchestration/queue.ts#L964) and the
  spike's durable mailbox loop
  ([`urlElicitationOrchestration.ts`](spike/urlElicitationOrchestration.ts#L148)).
  The deadline is persisted once at operation creation and never recomputed.
- Validate operation/server/generation/elicitation identity. Consent and
  navigation are separate facts. A fresh clock after a status read must be
  strictly before deadline to settle; expiry wins ties. Cancel and timeout
  close the local generation, with no claim about the external grant.
- Dispatch U03's exact operation only after the complete gate; terminal and
  duplicate arrivals are inert. Record sanitized rejection reasons. Write
  terminal owner records on every path, including dispatch failure (L2); U10
  alone derives and publishes projections.
- SDK local tests own gate permutations for two URLs, completion-before-consent,
  missing navigation, deadline ties, status queries straddling deadline, cancel
  races, queued events while parked, worker absent past deadline and restart.
  Assert zero effects before gate and one after eligible crash-replay. Relate
  cases to the packet invariants; include version replay checks and SDK checks.
- Dependencies: U05. Excludes management admission (U08), caller delivery (U07).

### U07 — Deliver the durable outcome to the original calling turn

**Context**

The spike finishes an operation but leaves the model idle (L1). Prompt nudges
and whole-turn replay violate the ended-request safe-retry contract.

**Developer notes**

- Implement the declaration-only SDK external-tool bridge demonstrated in
  [PENDING-TOOL-PROBE.md](PENDING-TOOL-PROBE.md), which passed five scenarios.
  The installed Copilot SDK 1.0.34 declares every needed surface:
  `continuePendingWork` (`node_modules/@github/copilot-sdk/dist/types.d.ts`,
  line 3196), `listPendingRequests` and `handlePendingToolCall`
  (`node_modules/@github/copilot-sdk/dist/generated/rpc.d.ts`, lines 46581
  and 46587). Persist the runtime request ID with the durable operation (U05),
  resume with `continuePendingWork: true`, enumerate `listPendingRequests`,
  and deliver the stored terminal outcome through `handlePendingToolCall`.
  Bind delivery to operation, generation and original session/turn/tool
  invocation. Read the durable outcome; never build a prompt from consent or
  re-run unrelated tool calls. Deduplicate delivery durably.
- Respect closed/cancelled sessions and stale generations. Keep
  `_resumeCopilotSession` elicitation-free. Reconcile delivery failures against pending requests and durable runtime
  history, preserving the recorded operation result for recovery. Refusal of a
  duplicate alone must not be interpreted as proof of successful delivery.
- SDK local tests: completion resumes the correct invocation with its result,
  without a user message; crash around delivery; duplicate delivery; stale turn;
  session closed while waiting; failure/cancel/timeout results. A live supported
  SDK test must show a multi-step task continues without a nudge and without
  replaying an earlier effect. Capture sanitized evidence; run SDK/replay checks.
- The live supported-SDK scenario is this ticket's evidence gate: it needs
  configured model access through the repository live-test setup. Until it
  runs, [PENDING-TOOL-PROBE.md](PENDING-TOOL-PROBE.md) is the saved interface
  proof, and its listed crash windows stay open. Duplicate refusal is a
  recovery signal only; it is not proof of exactly-once delivery.
- Dependencies: U06.

### U08 — Admit typed consent, navigation and cancellation commands

**Context**

The current `sendAnswer` path turns an answer into a new prompt. URL-operation
commands require a distinct, authorized durable queue route.

**Developer notes**

- Add management methods and typed queue envelopes near
  [`management-client.ts`](../../../../packages/sdk/src/management-client.ts#L1)
  and [`session-messages.ts`](../../../../packages/sdk/src/session-messages.ts#L138).
  Reuse the target-state and cross-owner admission checks those helpers
  already run. Include operation/generation and elicitation identity where
  relevant. Reject unknown fields and bad reasons.
- Queue consent, navigation and cancellation independently to U06. U07 owns its internal delivery handoff. No public wake or completion command
  is admitted here.
  Both `processAnswer`
  ([`queue.ts`](../../../../packages/sdk/src/orchestration/queue.ts#L1521)) and
  `sendInternalSessionMessage` end in model prompts, so neither is a direct
  reuse path for these typed commands.
- SDK local tests cover authorized admission, wrong owner/session, obsolete
  generation, malformed IDs, duplicate commands and closed sessions. Kill the
  worker during admission and verify accepted messages survive. Assert no
  `processAnswer` or new prompt call. Run SDK checks.
- Dependencies: U06. Excludes HTTP/client plumbing (U09), URL redemption (U11).

### U09 — Expose URL-operation commands across supported transports

**Context**

Portal consent commands must reach U08 through the same host and Web API
boundaries as other session actions, retaining their authorization behavior.

**Developer notes**

- Wire U08 through
  [`node-sdk-transport.js`](../../../../packages/app/host/src/node-sdk-transport.js#L1),
  [`web-management-client.ts`](../../../../packages/sdk/src/web/web-management-client.ts#L1),
  the API operation definitions under
  [`packages/sdk/api/`](../../../../packages/sdk/api/src/surface-contract.js#L1),
  and the generated web operations in
  [`generated-op-methods.ts`](../../../../packages/sdk/src/web/generated-op-methods.ts#L1).
  Regenerate them with `npm run generate:web-ops --workspace=pilotswarm-sdk`
  ([`package.json`](../../../../packages/sdk/package.json#L71)).
- Expose typed consent/navigation/cancel only; completion and internal wake
  remain trusted server actions. Propagate meaningful admission errors.
- Add API and host transport contract tests for local/HTTP parity, correct
  envelope forwarding, invalid payloads, unauthorized sessions and terminal
  conflicts. Run API tests, relevant host tests, SDK build/lint and generator
  consistency checks. No orchestration behavior change belongs in this ticket.
- Dependencies: U08. Excludes status transport (U10), card interaction (U12).

### U10 — Project durable URL-operation status through session events

**Context**

Clients need consent and terminal state after reconnect. An additional UI state
machine would diverge from the durable operation, as the spike's L2 illustrates.

**Developer notes**

- Derive public projections from U06's record; the owner stays the sole
  writer and projections are read-only. Add event/schema and immediate flush
  handling next to the existing event batcher flush
  ([`session-proxy.ts`](../../../../packages/sdk/src/session-proxy.ts#L297))
  and `managed-session.ts`, plus a reconnect read through the existing session
  status plumbing ([`session-status.ts`](../../../../packages/sdk/src/session-status.ts#L1)).
  Include operation, generation, safe server/destination display, deadline,
  phase and sanitized rejection counts. No raw tokens, full authorization
  URLs or arguments.
- SDK local tests: no event before persistence; ordered revisions; terminal
  success/failure/cancel/timeout; reconnect after missed events; two operations;
  redaction in events/logs/snapshots; projections cannot mutate owner state.
  Run SDK checks and relevant event transport tests.
- Dependencies: U06. Excludes card rendering (U12) and URL retrieval (U11).

### U11 — Authorize and validate consent-bound browser navigation

**Context**

Production must separate approval from actual user-initiated navigation without
putting sensitive authorization URLs into session events or agent messages.

**Developer notes**

- Add an owner-authorized navigation action behind U08/U09 that retrieves the
  protected URL only for a matching consented, unexpired, eligible record.
  Apply the explicit deployment host policy and HTTPS policy; reject credentials
  in URLs and executable schemes. Never fetch the destination on the backend.
- Deliver URLs only through an authenticated response to the consenting client,
  with no caching/logging; record navigation through the distinct typed command
  on explicit user activation. A browser return never settles authorization.
  Completion keeps using the U04 status contract, which is a custom
  controlled-server tool, not a standard MCP method. Record the navigation
  intent; browser-launch success is not an observable server guarantee.
- Local/API tests: cross-owner access, stale generation, terminal race, expiry,
  disallowed hosts/schemes, no backend fetch, no sensitive response caching or
  logging, and consent without navigation. Run SDK/API checks.
- Dependencies: U09, U10. Excludes visual controls (U12). Re-split if host-policy
  configuration is not already available; do not invent a permissive default.

### U12 — Render and operate the portal URL-consent card

**Context**

Users need a card showing the server, safe destination and durable deadline,
with explicit approval, navigation and cancellation. Approval is not completion.

**Developer notes**

- Reuse the pending-question card presentation in
  [`controller.js`](../../../../packages/app/ui/core/src/controller.js#L8508),
  subscribing to U10's projection. Drive actions through U09/U11. Show
  waiting/consented/settled/terminal states from server revisions; support
  separate Approve and Open actions. Disable invalid controls and display
  recoverable command errors.
- Reconnect reads the projection. Ignore stale event revisions; support two
  cards without cross-wiring IDs. Preserve keyboard accessibility and mobile
  layout. No optimistic completion or independent authorization state machine.
  Open runs inside the same user-activation gesture as the click, with no
  automatic popup: browsers block programmatic windows without activation, and
  the recorded command carries intent, not browser success. A status-unavailable
  failure leaves the card waiting with the durable deadline unchanged.
- ui-core tests and browser tests own consent-only waiting, explicit navigation,
  no popup before action, completion, decline, timeout, reconnect, duplicate
  clicks, command rejection, two operations and keyboard/mobile interaction.
  Run affected UI/Playwright tests and host checks; include an integrated mock
  server browser scenario demonstrating completion without a prompt nudge.
- Dependencies: U07, U09, U10, U11. If too large for one point, split read-only
  card rendering from action wiring before filing; each retains its own tests.

### U13 — Enable the completed route for explicitly configured servers

**Context**

The safe-retry feature must remain inaccessible until the selected server and
all required runtime/client capabilities satisfy the implemented contract.

**Developer notes**

- Wire opt-in server capability configuration into controlled tool routing.
  Default off; reject incomplete protocol/status/dedup capability configuration
  before invocation. Publish user/developer configuration and recovery guidance
  in this PR, including unsupported direct callbacks, no-auth portals, and local-only cancellation.
- Own the rollout behavior: old-version sessions cannot receive new commands;
  disablement blocks new admissions while existing operations drain safely.
  Do not remove registered versions or silently move pending operations.
- SDK local tests exercise enabled/disabled, incompatible server, old session,
  disablement during pending operation and ordinary tools. Add a supported live
  route scenario for no-nudge continuation and restart, and run the repository
  required PR checks plus disposable PostgreSQL integration suite. Record the
  exact tested SHA and capability versions. These tests accompany the routing
  change; they are not a standalone final validation ticket.
- Dependencies: U03–U12. No real OAuth integration in this release.

## Stack and landing plan

| Stack | PR order and base | Purpose |
|---|---|---|
| Packet | Spec commit → fork `main` | Preserve reviewed contract and evidence |
| Cleanup | U01 → packet; U02 → U01 | Independent spike maintenance |
| Adapter | U03 → packet; U04 → U03 | Capability boundary and safe downstream calls |
| Owner | U05 → U04; U06 → U05; U07 → U06 | Persistence, gate, supported continuation |
| Commands | U08 → U07; U09 → U08 | Authorized durable commands and transport |
| Presentation | U10 → U09; U11 → U10; U12 → U11 | Durable projection, protected navigation, portal |
| Release | U13 → U12 | Opt-in production routing and integrated acceptance |

The table deliberately uses one linear production stack even where logical
dependencies permit parallel work. Small adjacent PR diffs and serialized
orchestration changes are easier to review. Cleanup can land independently.
Open the first two or three ready PRs and extend the stack as predecessors
stabilize. Each base is a landing order, not extra scope: U08 depends
logically on U06 only, and bases on U07's branch because the owner row lands
first.

Manage the stack in the fork with core `gh pr create` flags. No extension is
required: this working tree has gh 2.45.0, no `gh stack` command, and no
extensions installed, while `gh pr create --help` documents `-B/--base`,
`-H/--head`, `-t/--title`, and `-d/--draft`. The checkout now uses `edelauna/PilotSwarm` as `origin` and
`microsoft/PilotSwarm` as `upstream`; `main` tracks `origin/main`, and default
pushes and GitHub CLI operations target the fork.

Proposed branch and PR flow, one branch per ticket in stack order:

1. Create the branch from its stack predecessor, for example
   `git switch -c elicitation/u03-adapter-dedup`, then push it to the fork.
2. Open the PR with `gh pr create --repo edelauna/PilotSwarm --base <predecessor-branch-or-main>
   --head <branch> --title "..." --body "..."`.
3. Rebase the dependent branch when a lower layer changes, then push with `--force-with-lease`.
   Use `gh pr edit --base` to re-point a PR whose predecessor moved.
4. Start the next branch from the updated base after a merge.

Keep all branches and PRs in the fork. Proposed branch names follow
`elicitation/u<NN>-<slug>` in stack order. Any future upstream contribution
is outside this plan.

Each description links its ticket, names the base and dependent PR, explains
behavior, records exact verification and replay compatibility, and states what
keeps the feature disabled. Re-run affected checks after stack updates;
Record the exact head SHA, command and coverage tier. The protected full
Tests workflow is not the fork stack gate. Add a credential-free feature-local
workflow for PostgreSQL/scripted-CLI and browser tests on every PR base; verify
it actually runs in the fork. Do not claim unrun HorizonDB or account-backed
integration coverage. Configure the fork's workflows using
the repository's local tests and CI setup guide; upstream maintainer-triggered
CI is not a dependency of this fork-only implementation.

## Scope deliberately deferred

Real downstream OAuth, OAuth to the MCP server, open-request recovery,
completion notifications, newer `requestState` semantics, and visual redesign
need separate contracts. They do not silently become requirements of these
one-point tickets. The first release still requires actual URL security,
cross-generation deduplication, two-URL gate coverage, typed continuation,
absolute deadlines and identity fences. The spike and probe demonstrate
feasibility for those areas; the release tickets still own the production
proofs.


## Executable slices after adversarial review

Original U01–U13 IDs remain feature workstream references. Larger workstreams
are split below; their parent issues are tracking containers with no additional
story-point estimate. Each executable slice includes its implementation and tests.
U13a is an explicit larger atomic-integration exception. No tests-only tickets
are introduced.

| Slice | Workstream | Responsibility |
|---|---|---|
| U03a | U03 | Add the pinned controlled-MCP client and portable fork test job |
| U03b | U03 | Enforce no-effect preparation and server-backed operation idempotency |
| U05a | U05 | Store authorization challenges with deployment-key encryption |
| U05b | U05 | Persist immutable pending-operation identity and bounded admission |
| U06a | U06 | Reduce fenced consent, navigation and cancellation envelopes |
| U06b | U06 | Implement the absolute-deadline gate and dispatch boundary |
| U07a | U07 | Declare controlled tools without handlers and preserve grants |
| U07b | U07 | Checkpoint a suspended external call without ending the SDK request |
| U07c | U07 | Resume pending results and reconcile delivery across lifecycle changes |
| U08a | U08 | Reject internal control-envelope forgery through generic session events |
| U08b | U08 | Admit owner-only authorization commands with hard enforcement |
| U11a | U11 | Validate authorization destinations against exact server host policy |
| U11b | U11 | Retrieve protected URLs and record explicit navigation intent |
| U12a | U12 | Render a durable-state authorization card across reconnect |
| U12b | U12 | Wire explicit approval, navigation and cancellation controls |
| U13a | U13 | Integrate the versioned external hold and V7 continuation path |
| U13b | U13 | Expose explicit server opt-in and finish fork rollout guidance |

U01, U02, U04, U09 and U10 retain their own executable issues. The generic event
guard U08a can land independently before command admission. The portable feature
workflow ships with U03a and grows with each behavior slice. Implement the
remaining slices in dependency order; keep the original landing order where
independent changes do not require another base.
