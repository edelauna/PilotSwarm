# URL elicitation implementation: pause handoff

Paused at the user's request on 2026-12-13. The implementation goal is paused,
not complete. No further feature implementation is authorized by this handoff.

The work is in **edelauna/PilotSwarm**. No upstream PRs or stacks were opened,
no PRs were merged, and no production deployment or feature activation occurred.
All review destinations are branches in the fork. Upstream push is disabled in
the implementation checkout.

## Current outcome

The specification, issue breakdown, adversarial design review and a substantial
set of tested prerequisites are preserved as incremental PRs. The feature is
**not usable end to end yet**. Most implementation PRs add components outside
the deployed orchestration graph; production wiring is deliberately deferred
to the versioned integration ticket. A green component stack does not establish
production readiness.

Twenty PRs existed before this pause, and all their reported GitHub checks were
green when inspected. The unfinished checkpoint work is being preserved as an
additional **draft** successor to PR #58, including this handoff. It has an
unresolved final Claude review finding and must not be treated as approved.

## What happened since kickoff

1. Preserved the specification and feasibility probes in fork PR #15. The
   original ended-tool-call approach returned CONSENT_REQUIRED without waking
   the model. The supported replacement uses a pending declaration-only SDK
   tool and delivers a durable result through the original request ID. Restart
   recovery was probed rather than assumed.
2. Invoked Claude CLI `/mcp__search__parallel_code_review` for the requested
   adversarial plan and fork-CI review. Five reviewers, a skeptic validator and
   a completeness critic exposed gaps in owner scheduling, watchdogs, transport,
   grants, deduplication, authorization and delivery. Design responses converged
   before implementation; the historical findings and resolution are in
   [ADVERSARIAL-REVIEW.md](ADVERSARIAL-REVIEW.md) and
   [IMPLEMENTATION-DECISIONS.md](IMPLEMENTATION-DECISIONS.md).
3. Established executable child issues and native dependencies under the
   [fork overview, #1](https://github.com/edelauna/PilotSwarm/issues/1). Tickets
   keep context, developer notes and their own verification together. Concrete
   safety seams required additional bounded slices; the original U01–U13 labels
   are workstreams, not a claim of thirteen completed one-point changes.
4. Isolated spike process cleanup and walkthrough fixes in their own review
   lane. These are not ancestors of the production-component tip.
5. Implemented controlled MCP transport, discovery and capability qualification;
   operation identity, server-side deduplication and generation fencing;
   normalization and strict browser host policy; encrypted URL storage and
   durable owner records; and typed consent/deadline/dispatch gate components.
6. Added durable result filtering after review exposed secret-reflection and
   credential-rotation risks. Filtering survives URL expiry and worker/server
   restart, and transport identity remains fenced during recovery.
7. Added handlerless SDK declaration and permission helpers. They pin the
   original configuration source/revision, preserve original MCP policy and
   normalize compatible approvals to one-shot decisions. Actual manager wrapper
   and resume integration remains unfinished.
8. Probed portable pending-call checkpoints through the real blob archive path.
   This found persistence behavior that the earlier same-home restart probes
   could not establish. The checkpoint implementation and its remaining blocker
   are described below. Claude authentication was renewed during the work;
   later reviews continued through the CLI. The work was not stopped on a
   claimed model rate limit.

## Review stack

Each row is an incremental fork PR against its stated parent. Review lower
parents first. These branches have not been squashed, rebased onto main or
merged as part of the pause.

| PR | Scope | Parent PR | Pause status |
| --- | --- | --- | --- |
| [#15](https://github.com/edelauna/PilotSwarm/pull/15) | docs: preserve URL elicitation specification and feasibility probes | fork main | Draft; checks green |
| [#16](https://github.com/edelauna/PilotSwarm/pull/16) | docs: adopt the adversarially reviewed implementation contract | #15 | Draft; checks green |
| [#34](https://github.com/edelauna/PilotSwarm/pull/34) | sdk: block forged session controls at the public event boundary | #16 | Draft; checks green |
| [#35](https://github.com/edelauna/PilotSwarm/pull/35) | test: isolate spike runs and share tracked-child cleanup | #16 | Draft; checks green |
| [#36](https://github.com/edelauna/PilotSwarm/pull/36) | U02: show initial walkthrough actions and verify terminal states | #35 | Open; checks green |
| [#37](https://github.com/edelauna/PilotSwarm/pull/37) | U03a: pin controlled MCP discovery and run secret-free fork CI | #34 | Open; checks green |
| [#38](https://github.com/edelauna/PilotSwarm/pull/38) | U03b: fence controlled operations and prove durable effect deduplication | #37 | Open; checks green |
| [#39](https://github.com/edelauna/PilotSwarm/pull/39) | U04: normalize authorization facts and contain ephemeral secrets | #38 | Open; checks green |
| [#40](https://github.com/edelauna/PilotSwarm/pull/40) | U11a: validate exact authorization hosts before secret storage | #39 | Open; checks green |
| [#43](https://github.com/edelauna/PilotSwarm/pull/43) | U05a1: encrypt authorization URLs and bind canonical arguments | #40 | Open; checks green |
| [#44](https://github.com/edelauna/PilotSwarm/pull/44) | U05a2: persist encrypted URL challenges with cleanup fencing | #43 | Open; checks green |
| [#45](https://github.com/edelauna/PilotSwarm/pull/45) | U05b: persist immutable URL operation records across worker recovery | #44 | Open; checks green |
| [#46](https://github.com/edelauna/PilotSwarm/pull/46) | U06a: fence typed consent and independent completion facts | #45 | Open; checks green |
| [#48](https://github.com/edelauna/PilotSwarm/pull/48) | U03c: preserve challenges and fence stale authorization generations | #46 | Open; checks green |
| [#50](https://github.com/edelauna/PilotSwarm/pull/50) | Resolve uncertain controlled dispatch with an atomic generation fence | #48 | Open; checks green |
| [#51](https://github.com/edelauna/PilotSwarm/pull/51) | Hold URL operations behind a durable authorization and dispatch gate | #50 | Open; checks green |
| [#54](https://github.com/edelauna/PilotSwarm/pull/54) | Filter completed results with bounded private secret fingerprints | #51 | Open; checks green |
| [#56](https://github.com/edelauna/PilotSwarm/pull/56) | Persist private result fingerprints through expiry and session deletion | #54 | Open; checks green |
| [#57](https://github.com/edelauna/PilotSwarm/pull/57) | Require durable filtering and transport identity at the controlled boundary | #56 | Open; checks green |
| [#58](https://github.com/edelauna/PilotSwarm/pull/58) | Pin handlerless SDK declarations to original MCP source grants | #57 | Open; checks green |

| [#60](https://github.com/edelauna/PilotSwarm/pull/60) | U07b1 portable pending checkpoints plus this handoff | #58 | Draft; final review requests changes |

The two lanes are:

- Component lane: #15 → #16 → #34 → #37 → #38 → #39 → #40 → #43 → #44 → #45 → #46 → #48 → #50 → #51 → #54 → #56 → #57 → #58 → #60 (draft).
- Spike lane: #16 → #35 → #36.

The component tip does not include #35/#36. A future combined verification must
account for both lanes. GitHub bases already express these dependencies; no
special stack CLI feature is required. After a parent merges in the fork, rebase
and retarget its successor explicitly in that fork. Upstream contribution still
requires a separate decision.

## What the components cover

| Area | Implemented and tested scope | Remaining integration |
| --- | --- | --- |
| U01/U02 | Tracked child cleanup, shared startup/readiness and walkthrough behavior | Combine spike lane when appropriate |
| U03 | Pinned MCP client, controlled contract, actual persistent effect/result deduplication, sticky challenges and atomic generation resolution | Intended server deployment and activity wiring |
| U04 | Typed normalization, ephemeral secret boundaries, mandatory filtered results | Wire through the production owner and SDK bridge |
| U05 | Keyring, encrypted CMS URL storage, immutable owner records, durable private result fingerprints | Preparing/publication ordering and production lifecycle cleanup |
| U06 | Typed consent/navigation/completion facts, absolute deadlines, durable gate/FIFO and lifecycle handling in test owners | Main versioned owner hold across every dispatch path |
| U07a | Pinned handlerless declarations, namespace/source identity and original MCP policy helpers | All manager wrappers and resume sites |
| U07b1 | Draft portable blob checkpoint component and real cold-recovery tests | Resolve the retirement blocker before approval |
| U08a | Generic public-event forgery protection | U08b hard owner-only consent HTTP admission |
| U11a | Strict initial authorization URL/hostname policy | Consent-bound POST navigation/retrieval |

U07b actual ManagedSession/activity suspension and watchdog cleanup, U07c delivery
reconciliation, U08b owner-only admission, U09 command transports, U10 status
projection, U11b navigation, U12 portal UI, and U13 production integration/operator
enablement remain unfinished. See the child issues under #1 for exact ownership.
No current helper PR establishes those missing features.

## The checkpoint findings and exact stopping point

Current draft: `elicitation/u07b-pending-checkpoints`, based on PR #58 at
`9b5078de5`. The draft owns [issue #59](https://github.com/edelauna/PilotSwarm/issues/59),
a child of U07 and a prerequisite of #24/#32.

The real pinned SDK/CLI tests established:

- Copying a session directory after shutdown preserves the pending request,
  but a hot blob archive without explicit event flushing can lose it.
- Public `client.rpc.sessions.save({sessionId})` before the archive preserves
  the original pending request across a completely fresh CLI home.
- Original result submission wakes the correct calling turn without a synthetic
  prompt, turn replay or second logical operation.
- Stop closes the owner before SDK abort. Cold Stop recovery uses
  `continuePendingWork:false`; abort/save alone is insufficient to persist
  that interruption.
- On SDK 1.0.34 / CLI 1.0.112, a public non-ephemeral informational `session.log`
  append followed by save makes the interruption durable. The final post-Stop
  blob was deliberately resumed with pending work enabled and did not resurrect
  the original request or wake the model.
- Failed log/save calls return no successful closure receipt. Fresh-home recovery
  completes closure. A later real user turn can create call B; cold recovery
  restores only B, its result completes, and captured provider messages have
  matching tool-call/result pairs, including the stopped call A.

This persistence behavior is an observed pinned-version contract, not a general
SDK guarantee. Repeat the complete cold-recovery gate on every SDK/CLI bump.
No SDK journal records were fabricated or manually edited to achieve it.

**Unresolved final review blocker:** `retire()` currently requires the blob head
to equal the exact closed checkpoint key. A later ordinary snapshot changes
that key. An older closed sidecar then cannot retire, even after its unknown
effect resolves; sixteen such retained sidecars can prevent future publication.
All current tests pass because they do not yet cover that delayed-retirement
sequence. See [CHECKPOINT-REVIEW.md](CHECKPOINT-REVIEW.md) for Claude's verdict.

The proposed correction is to retain an acknowledged closure receipt/marker
across later snapshots, recover that acknowledgement safely after worker loss,
and allow retirement after the effect is known. Add a test for close → unresolved
retirement refusal → later snapshot → resolution → successful retirement; also
prove failed closure publication cannot permit retirement. Retrying an already
acknowledged close must not abort a later legitimate turn. **This correction was
not applied or tested before the user requested the pause.** Do not blindly run
an unverified local patch script instead of reviewing this design and its crash
windows.

Claude's last verdict is **REQUEST CHANGES**, conditional PROCEED after that
fix and its tests. The checkpoint draft is not review-converged or merge-ready.
The supported Stop route itself passed; the remaining blocker is retention and
acknowledgement lifecycle. [PENDING-CHECKPOINT.md](PENDING-CHECKPOINT.md) describes
the current component and its limits.

## Verification at pause

The current implementation snapshot, before the unimplemented acknowledgement
correction, passed:

- Exact URL feature Vitest selector: **67 tests in 9 files**, 125.09 seconds.
  This includes disposable PostgreSQL/native durable-runtime tests and real
  scripted SDK/CLI tests; **11 checkpoint cases** use SessionBlobStore with an
  owned Azurite emulator.
- Affected URL/event-admission unit selector: **110 passed**.
- SDK build and TypeScript lint.
- Indexed repository privacy check: **3425 files, zero findings** before adding
  the pause handoff and copied review. Packaging checks are recorded in the
  draft PR.
- Every reported GitHub check on the existing twenty PRs was green when the
  stack was inspected for this handoff. The new draft's CI is a separate result
  and must be inspected on its own commit.

Fork CI runs normal repository checks plus a secret-free controlled-MCP job:
Node 26.13.1, disposable PostgreSQL, public fixture model catalog, a scripted
model endpoint and the real CLI. The checkpoint draft adds pinned public
Azurite 3.38.0. The scripted endpoint uses no paid/real-model credentials.
Protected/cloud Tests and HorizonDB coverage were **not run or claimed**. No
`/test all` command or production secrets were used to turn fork CI green.
The final production authorization/browser flow has not been tested because it
has not yet been integrated.

## Preserved constraints for resumption

- Work exclusively in the fork; never open upstream PRs or auto-merge anything.
- Keep MCP pinned to **2025-11-25**. SDK/CLI bumps need explicit compatibility
  and cold-recovery verification, not silent protocol-semantic changes.
- Keep the feature off until explicit deployment/session/server eligibility and
  new-version capability checks are wired. Hard owner-only consent authorization
  cannot depend on the ownership dark-launch flag.
- Preserve separate consent, navigation intent and authenticated completion;
  fixed absolute deadlines; original owner/server/configuration/argument fences;
  and server-backed operation-scoped idempotency.
- No answer-as-prompt retry, synthetic prompt, whole-turn replay, second logical
  operation or fabricated completion proof. Unknown effect and unknown delivery
  remain distinct from a confirmed refusal or known failure.
- Retain identity/configuration/argument roots while any operation is unresolved;
  redaction-key inventory alone is not permission to prune roots. Complete
  process-private secret/env isolation when wiring the CLI.
- Freeze the deployed orchestration version before the atomic U13 integration;
  do not edit old generator histories. U13a is explicitly larger than one point.

## Suggested restart order

1. Read this handoff, issue #59, the final checkpoint review and the exact draft
   diff. Finish the acknowledgement/retirement correction, test its crash windows,
   rerun the feature selector, and converge with Claude before marking it ready.
2. Complete #24: real ManagedSession/proxy V7 suspension, preserve handler absence,
   end only the worker slice, clear ordinary watchdogs and publish before effects.
3. Complete #25: original-request delivery, immutable completion evidence,
   duplicate/closed-session rules and recovery after lost acknowledgement.
4. Finish owner-only admission, command/status transport, navigation and portal
   slices with their own tests. Keep component tests distinct from integrated
   production evidence.
5. Perform atomic versioned U13 integration, opt-in configuration and secret
   isolation, then run the complete feature flow and both review lanes before
   asking for review/enablement.

## Local workspace and durable records

Implementation checkout: `/tmp/pilotswarm-elicitation`. The user's original
`/home/dev/src/PilotSwarm` checkout retains its pre-existing modified/untracked
specification files; they were not overwritten. Another disposable verification
checkout exists at `/tmp/pilotswarm-u03d-verify`.

The fork PRs, this handoff, the specification packet, implementation decisions,
linked issue graph and copied final review are the durable resume record. Local
`/tmp/elicitation-*` logs are additional diagnostics and may disappear. Recreate
disposable PostgreSQL/Azurite services before future integration runs; do not rely
on them remaining alive while paused. No Claude or test process needs to remain
running. Nothing is scheduled to continue implementation automatically.
