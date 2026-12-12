# Adversarial implementation review

2026-12-12. Requested by the user through Claude CLI
`/mcp__search__parallel_code_review`. Reviewed spec snapshot
`988f56fab27fa499615842152a5a958e9bcfc032` against baseline
`03c00d0d3175857afd5893ffc895bffaac5d4a19`. Five independent reviewers,
a skeptic validator and a completeness critic ran read-only. The initial
verdict below is historical; proposed resolutions are undergoing re-review.
No claim of production implementation or end-to-end proof is made here.
Reviewer terminology for the retired terminal client is normalized to
"supported client" to comply with repository documentation policy.

# Code Review Summary

**Target:** `IMPLEMENTATION-PLAN.md` (U01–U13), reviewed against the packet and `main` at 03c00d0d3.
**Reviewers run:** correctness-contract, state-mutation-safety, security-privacy, test-quality, scope-and-structure, then a skeptic validator and a completeness critic.
**Verdict: REQUEST_CHANGES. The plan cannot proceed as written. Blockers 1–9 are unresolved.**

All reviews were read-only. No rate limit was hit. I did not write the `.git` review cache, because you asked me not to change the checkout.

The skeptic validator confirmed 24 findings, marked 4 partial and left 5 unverified. It rejected none. The completeness critic then checked several of the unverified items against the code. I label each item PROVEN (code read) or QUESTION. Paths are under `packages/sdk/src/` unless noted.

## Blocking

**1. Deadlock: the owner cannot run while a turn waits on a pending tool.** PROVEN
- `orchestration/turn.ts:572,619` runs the turn as `yield turnTask`, with no race against a queue or timer.
- A pending SDK tool call keeps `runTurn` open. The same orchestration then cannot read consent, navigation or cancel events. It cannot run the deadline timer or call `handlePendingToolCall`.
- Plan U05–U07 never say where the owner lives. The spike used a separate `"ue-events"` queue. The probe was a Node supervisor, not `runTurn`.
- Existing tools avoid this by ending the turn (`managed-session.ts:648`).
- **Fix:** state the owner topology in U05. Use a separate owner orchestration, or end the turn and resume later.
- **Test:** a real `runTurn` parked on the tool, a consent message enqueued, then delivery succeeds.

**2. Turn guards kill a turn blocked on the tool.** PROVEN
- There is a 20-minute wall-clock cap (`managed-session.ts:795`). The inactivity watchdog (~4969–5060) re-arms only for live background shells.
- A pending external tool emits no events, so the turn fails with `TURN_INACTIVITY_ERROR_MARKER`. The probe's "kill runtime and wait" scenario would be a turn failure in production.
- **Fix:** make the watchdog and cap aware of pending external requests. Test with a fake clock past 5 minutes and past the cap.

**3. A turn retry creates a second operation.** PROVEN for the retry path, QUESTION for operation identity
- `processPrompt` retries up to `MAX_RETRIES=3` (`state.ts:580`). The re-run model calls the tool again.
- U03 and U05 tie identity to "call identity" with no deterministic derivation. The first operation is orphaned but its gate can still pass. The second applies the effect again.
- **Fix:** derive the operation ID from owner-held state, such as turn key plus tool-call ordinal. Do not use the runtime request ID.
- **Test:** turn failure after persist, then a retry that re-calls the tool.

**4. There is no MCP client in production.** PROVEN
- `@modelcontextprotocol/sdk` is imported only by `packages/app/mcp` and tests.
- The Copilot runtime owns MCP execution (`session-manager.ts:3846,4029`). The plan's "adapter boundary near SDK activity registration" has no existing seam.
- **Fix:** add a prep ticket for a disabled MCP client activity. Cut U03 down to the dedup contract and U04 to URL-required plus status.

**5. No ticket owns the handler-less tool declaration.** PROVEN
- Naming, reserved names (`assertUniqueRuntimeTools`, `session-manager.ts:140`), allowlists, permission wrappers (~3934–4039) and sub-agent scope belong to no ticket.
- `continuePendingWork`, `listPendingRequests` and `handlePendingToolCall` have zero production callers. The resume sites at ~4180–4219 and ~4600 do not pass `continuePendingWork`.
- U07 is untestable before U13, and the plan does not say so.
- **Fix:** U07 owns declaration, naming and permissions behind a test-only opt-in. U13 owns only production enablement. List every resume call site.

**6. The "cross-owner admission checks" do not exist as authorization.** PROVEN
- `session-messages.ts` (`userOwnerKey`, `crossOwnerContext`) only frames prompt text. `management-client.ts` `sendAnswer` and `cancelPendingMessage` run no identity check.
- Real authorization is the `access` class in `sdk/api/src/protocol.js` (`sendAnswer` is `session:write`, `cancelSession` is `session:manage`), enforced by `app/web/runtime.js` `_authorizeCall`. The local node-sdk transport has none.
- `AUTHZ_ENFORCE_OWNERSHIP` defaults to false, so a default deployment only logs `would_deny` (`authz.js:44`, `runtime.js:~376`).
- **Fix:**
  - Give the new ops `session:manage`.
  - Hard-enforce them, as `session:share` already does at `runtime.js:~165–176`.
  - Compare the actor to the operation's recorded principal in the management method.
- **Test:** a non-owner gets 403 with enforcement off. A forged `sender` is rejected.

**7. "Protected storage" has no seam.** PROVEN by reviewers, not independently checked by the validator
- Duroxide history, `setCustomStatus`, activity IO and CMS are plain Postgres. A URL that passes through any of them leaks.
- **Fix:** choose before filing U05.
  - Keep the URL in adapter memory only and re-fetch it by a fresh `-32042` call.
  - Or add an encrypted table with a deployment-supplied key.
  - Or fail closed when neither is configured.
- **Test:** grep history, CMS and logs for the URL path and query. Expect zero hits.

**8. CI claim "full CI must qualify the actual head SHA" is false for stacked PRs.** PROVEN
- `.github/scripts/pr-test-target.mjs` requires `pr.base.ref === 'main'`. Only the bottom PR can be tested by `pr_number`.
- `/test all` needs `vars.PROVIDER_TEST_RUNNER`, which is unset in a fork.
- Stacked PRs do get `pr-checks.yml` and `deploy-scripts-tests.yml`, which run on any base.
- **Fix:** drop the sentence. Name a local gate per ticket: disposable Docker Postgres plus the vitest command, recording SHA and command. Optionally dispatch `providers=baseline` on a retargeted bottom PR.

**9. The version-bump policy makes the linear stack unworkable.** PROVEN
- The 1.0.86 bump changed 45 files and added about 11k lines. Each bump needs a per-version freeze test and an entry in `RETAINED_OLDER_VERSIONS`. Many tests hard-code `"1.0.86"`.
- U05, U06 and possibly U07, U08 and U10 would each bump, and every rebase would conflict.
- "Byte-for-byte" is also inaccurate. Freeze tests allow version and proxy-contract literal substitutions.
- **Fix:** do one bump. Freeze 1.0.86 into the next version without moving the latest pointer. U05–U07 edit the unreleased version. U13 flips the pointer.
- QUESTION: does the repo allow editing an unreleased version in place?

## High

**10. Delivery has no state machine.** PROVEN
- `handlePendingToolCall` returns only `{success:boolean}`. A duplicate, an aborted request and an unknown request all give `success:false` and drop out of `listPendingRequests`. The probe has no aborted case.
- The "accepted, ack lost" window is open (`PENDING-TOOL-PROBE.md:62-63`).
- **Fix:** define `outcome-recorded → delivering(attempt) → delivered | lost`. Count `success:false` plus a matching tool-result in runtime history as delivered. Add crash tests before the call, after the call, and after the state write.

**11. Session stop, cancel and delete are not mapped to open operations.** PROVEN
- `copilotSession.abort()` (`managed-session.ts:2221,5457,5468,5642`) cancels the pending request. The record stays open, and a later consent can still dispatch.
- **Fix:** close each open operation with a terminal result before the abort, on every session terminal path.

**12. Continue-as-new and old versions drop the new data.** PROVEN
- `buildContinueInput` (`lifecycle.ts:581`) is a whitelist, so a new record or deadline that is not added is lost. `carryIntakeState` is the precedent.
- Older versions skip unknown envelope kinds (`queue.ts:1352,1513`), so a typed command sent to an old session is consumed and lost. A continue-as-new moves the instance to the latest version.
- **Fix:** U08 admission reads `orchestrationVersion` (`management-client.ts:1566–1581`) and fails closed before enqueue.
- **Test:** admit, continue-as-new, then dequeue.

**13. Wake and envelope ownership contradict each other.** PROVEN from the plan text
- U08 says wake comes from U07, but U07 lands before U08 and depends only on U06. U05 must store SDK request IDs that exist only after U07's routing.
- U06 publishes closed phases while U10 is the sole projection writer.
- **Fix:** U06 owns the envelope schema, the wake envelope and the owner reducer. U05 defines the correlation schema and tests with a fake source. U06 writes only the terminal record. U10 owns all publication.

**14. Consenting principal and server trust are undefined.** PROVEN for collaborators, QUESTION for admins and child sessions
- `session:write` reaches `shared_write` collaborators (`session-authz.js:~129`). Recommend: owner or recorded principal only, and no admin consent. Children surface to the root owner or are refused.
- The `authorization_status` completion fact comes from the same server that wants the effect. State that trust boundary, take the server key from adapter configuration, and key records by (server key, elicitationId).
- Consent shows no arguments, so U10's "no arguments" lets a prompt-injected model choose them. Bind consent to a canonical hash of server, tool and arguments. Recompute it at dispatch.
- These C4–C6 items are design arguments the validator did not verify.

**15. U11 needs a host-policy seam that does not exist.** PROVEN
- Reuse `agent-package-import-policy.ts` (`normalizeHost`, `isBlockedAddress`, `isSuspiciousHostLiteral`, `checkImportUrl`), with a per-server allowlist that fails closed.
- Also needed:
  - https only
  - punycode display
  - redirect residual risk stated
  - `no-store`
  - POST-body delivery
  - untrusted server `message` rendered as plain text
  - audit via `_recordAudit`
  - command rate limits (`reserveSessionMessageRate` precedent)

**16. MCP conformance gaps (installed SDK 1.29.0).** PROVEN
- The client accepts five protocol revisions (`types.js:4`). A 2025-06-18 server connects but has no URL mode. "Reject unsupported revision" must check the transport's negotiated version, which is exposed only on `StreamableHTTPClientTransport.protocolVersion`. `Client` has no getter, and stdio has none.
- The client must declare `elicitation: {url: {}}` and answer or decline `elicitation/create` (`client/index.js:167–206,421`). The plan is silent on both.
- The schema accepts any URL scheme (`z.string().url()`), so U11 is the only scheme gate.

**17. The test and CI plan has fixable gaps.**
- No credentials needed for the "live" scenario:
  - `test/helpers/scripted-model.mjs` and `scripted-workers.js` run the real Copilot CLI against a local OpenAI-style endpoint, with `tool_calls` support.
  - Use them as the U07 and U13 gate. QUESTION: does the CLI start in BYOK mode without login?
  - `vitest.live.config.js` includes only `test/live/**`.
- Missing harness pieces:
  - A durable dedup MCP fixture. The spike server's map is in memory, so "server restart" would lose it.
  - Fault points for persist, expose, effect and deliver. `faultPoint` and `kill-harness.js` exist.
  - The spike probe runners hardcode `/home/dev/.nvm/...` and `~/.alias`, so the saved evidence is not reproducible elsewhere.
  - `processAnswer` is module-private. Use the scripted-model request capture as the "no prompt" oracle.
- Fork Tests workflow: it needs an `azure-deploy` environment, `CI_TEST_ENV_JSON` with a Copilot token, and `MODEL_PROVIDERS_JSON`. The `test/local` suites and Playwright run in no workflow, so they are local gates.

**18. Sizing: re-split before filing.** PROVEN
- The scope reviewer's table puts U03, U05, U06, U07, U12 and U13 at L–XL.
- Proposed cuts:
  - a prep PR that freezes the version
  - an MCP client scaffold
  - U03 into dedup contract only
  - U06 into envelope plus gate
  - U07 into turn pause, declaration, and delivery
  - U12 into read-only card plus actions
  - U13 into routing, rollout, and docs
  - separate prep tickets for storage and host policy
- That gives roughly 20 tickets.
- PUBLISHED-ISSUES shows issues #2–#14 already filed one point each, so the plan's "re-split before filing" step is stale.

**19. Lifecycle coverage is incomplete.**
- Rows with a terminal effect: consent, navigation, cancel, timeout, dispatch failure.
- Missing rows:
  - wake and delivery, including `success:false` on first submit
  - session close
  - continue-as-new during delivery
  - capacity rejection (what the model sees)
  - U13 disablement and drain
  - worker shutdown
  - child sessions
  - record eviction against a late command
  - decline versus cancel as distinct commands
  - multi-operation deadline ordering
- U06's "one durable timer" is wrong for several operations with different deadlines.

## Medium and Low

- **Sub-agents.** `listPendingRequests` includes sub-agent calls (`rpc.d.ts:26043–26071`). U07 must filter by stored request and tool-call ID, and fail closed or test child sessions.
- **Compaction.** Compaction with a pending request is untested. Add a case or declare it unsupported and block it in U13.
- **Model gap.** `UrlElicitation.tla` has no `runTurn`, pending call, delivery, wake, turn retry, session close, second operation or continue-as-new. It supports U03–U06 only, not U07.
- **U01.** It removes a `pkill` sweep that exists to catch orphans from a crashed earlier run (`test-spike.mjs:72–78`). Add a per-run queue namespace or an orphan check. Local Node is v22, below the engine range. Add a sentinel whose command line matches the old pkill pattern. U01 and U02 are spike-only and run in no CI.
- **Stack bases.** U08 is based on U07 though it depends only on U06. U02 is stacked on U01 though the text says conditional. Consider a second lane from U06 for U08–U10.
- **Stale line references.**
  - `queue.ts#L885` is the owned-retry sweep. The parked races are at 873, 964, 1005 and 1378.
  - `queue.ts#L90` is timer constants. Coalescing is at ~L295.
  - `session-proxy.ts#L148` is the batcher options. `flush()` is at ~L297.
  - `controller.js#L8508` is an event handler, not card rendering.
  - `CONTRIBUTING.md#L22` is off by one.
- **Stale doc.** `working-on-pilotswarm.md:86` still describes `orchestration_<version>.ts`. The freeze procedure also needs the `sourceOrchestrationVersion` stamp (`client.ts:1141`).
- **Fork-only guard.** `gh repo set-default` is currently `edelauna/PilotSwarm`, but `upstream` has no push guard.
  - Run `git remote set-url --push upstream DISABLED`.
  - Hardcode `--repo edelauna/PilotSwarm` in the plan.
  - Add a preflight that checks `gh repo set-default --view`.
- **Packet checksums.** `check-packet.sh` passes: 17 cases, `SHA256SUMS` OK. `SHA256SUMS` pins the uncommitted `README.md`, and no sums file covers the plan, the probe or the spike. The `SHA256SUMS-ue2` README mismatch is as the plan says.

## What holds up

- The probe's claims are consistent with the installed SDK types (`continuePendingWork` at 3196, `listPendingRequests` at 46581, `handlePendingToolCall` at 46587). Its limits section is honest.
- The plan's own SDK, version and package line references check out apart from those listed above.
- The gate logic is clean: a deadline persisted once, expiry wins ties, and a fresh clock read after the status query.
- MCP error code `-32042`, the `elicitationId` fields and the 2025-11-25 constant match the installed SDK. The deferred completion notification is consistent.
- There is no backend fetch of the destination, and consent stays separate from completion.
- Every probe claim is feasibility evidence only, which matches your rule.

## Disagreements with the plan

- It calls the live scenario's evidence gate "model access needed". The scripted model removes that dependency.
- It says U12's browser scenario can show completion without a nudge. Playwright runs only as a stubbed protocol replay, so the U07 and U13 full-stack tests must prove no nudge.
- It treats U03's result retrieval as closing delivery risk. It protects the effect only, not delivery.

## Audit trail

- **Surfaces tagged:** docs-config-only, lifecycle-control, state, auth, api, new-runtime-paths (all planned).
- **Reviewers skipped:** the other 10, because there is no code diff and no trigger.
- **Silent surfaces resolved by the critic:** sub-agents, compaction, parallel tool calls, MCP conformance, gh targeting, U01/U02 placement.
- **Lifecycle contract trace:** incomplete. **Implementation correspondence:** not applicable. **Recovery evidence:** GAP, because no production code exists yet.
- **Skeptic rejections:** none. Five items were left unverified by the validator, and the critic verified most of them.
- **Prior-run cross-reference:** no prior cache. Everything is new.

## Next step

Blockers 1, 3, 4, 5, 7 and 9 are design decisions that change the ticket cut. I suggest you answer those six first, in a single response. I can then check the remaining items against your resolutions. Plan mode was active for this session, so I made no changes outside read-only inspection. I can re-run the affected reviewers after you resolve the blockers.


---

## Convergence after two response rounds

The initial request-changes verdict above was followed by concrete resolutions,
four affected reviewers and a skeptic recheck, then a final source check.
The final no-effect challenge correction is accepted in
[IMPLEMENTATION-DECISIONS.md](IMPLEMENTATION-DECISIONS.md).

# Round-2 convergence verdict on your 14 resolutions

**Verdict: CONVERGED. Implementation can proceed on the recorded contract.** One contradiction (R1) blocks the U03b/U04 contract only. Five further conditions (R2–R6) go into the tickets. This accepts the design and its required tests as a contract, not as proven behavior. Nothing was run or edited.

This round I checked the source only for the claims that were new. I did not re-run the four reviewers. The rest of my answer relies on findings the earlier reviewers made and the validator confirmed.

## What I accept as written

- **1, 3, 4, 8, 9, 10, 12, 13, 14** are consistent with the validated findings. They need no changes.
  - **1.** U13a atomicity is covered by R3 below.
  - **8.** The MCP checks match what the reviewers read in SDK 1.29.0.
  - **9.** This closes the forged-envelope hole.
  - **10.** The shared key ring, CMS table, write-before-expose order and AAD are coherent.
  - **13.** The clean-home smoke test is a good sign that the scripted-model path works without credentials. It is not a clean-VM result, and you say so.
- **2** is consistent. `runTurnV6` and `runTurnEpochV6` exist (`activity-routing.ts:133-134`), so V7 is the next name in the same scheme. It needs R5.
- **5 and 7** are accepted with R6.
- **6** is a correct challenge to my suggestion. Resuming the model to report a Stop failure could let it run more tools after the user asked it to stop. I withdraw that suggestion. R2 lists what must still be proven.
- **11** is the safer choice for the recovery path. R1 shows it does not close the whole window.

## Remaining contradictions

**R1. Blocker for U03b and U04 only. Resolution 11 does not close the first-call window.**
- You forbid blindly re-issuing the mutating call to recover a lost challenge. The same re-issue happens if the activity that made the first `tools/call` is re-delivered after a crash. The crash falls between the downstream `-32042` response and the encrypted write. A retry would then run the call again.
- If the grant became valid in between, the effect lands before the local gate. The operation key prevents a second effect but not an early first one.
- I did not read Duroxide's redelivery semantics this round. This assumes activities are at-least-once, as the earlier retry and crash-window findings did.
- **Minimal correction:** the controlled-server contract gets a no-effect challenge request that the server enforces. The adapter uses it to obtain the challenge first. It dispatches with a separate call only after the local gate.
  - This goes in the same custom contract as the status read, so the capability check rejects servers without it.
  - It supersedes your read-only recovery interface instead of adding a second one.
  - It keeps `-32042` as the standard way a server asks for authorization.
- **Test:** the grant is valid before the first call, the worker is killed after the response and before the write, and effects stay at zero until the gate passes.
- **Alternative:** document the pre-gate window as a residual risk. That weakens the "zero effects before the gate" contract, so I do not recommend it.

**R2. Resolution 6's Stop mechanism is documented but unproven.**
- `session.abort()` is documented only as aborting "the currently processing message" (`session.d.ts:326-334`).
- A resume without `continuePendingWork` "treats pending work as interrupted" (`types.d.ts:3179-3183`). Neither the docs nor the probe say whether the model then continues.
- Pick one mechanism and require three checks, using the scripted-model request capture:
  - After Stop, `listPendingRequests` is empty.
  - No further model request is sent.
  - A post-Stop snapshot commit leaves no pending work, so a later `continuePendingWork` resume cannot resurrect it.
- This goes into the U07 tests. It is not a design change.

**R3. U13a is atomic and large.**
- Freezing 1.0.86 and bumping cannot be split from integration without a duplicate key or a fake unchanged active version, which resolution 1 forbids.
- Keep it one PR with a mechanical freeze commit first, so review can follow the commits. Say plainly that it is not one point.
- The `externalHold` gate (resolution 4) lands in it.

**R4. Order the grant recheck before the dispatching transition.**
- In resolutions 5 and 7, the grant and config recheck must run in the same decision as `open -> dispatching`. If it fails, close with a refusal before dispatch starts.
- A recheck after the transition would turn a refusal into a mid-flight failure.

**R5. New status strings reach more than the owner.**
- The waiting-for-authorization status and the `suspended` result need entries in the status map (`session-proxy.ts:~5990-6008`).
- Portal and supported client renderers need entries too, so old clients do not show unknown or idle states. Assign this to U10 and U12.

**R6. Minor items to record.**
- Derive the argument-digest HMAC key from the key ring with a separate derivation. Do not reuse the AES key directly.
- The no-auth provider refusal means a local no-auth portal cannot use this feature. Document it.
- Detect "sole in-flight call" with the existing `probeLiveBackgroundWork` seam and `turnState.pendingActions`. That state is dropped when the slice ends, so read it before the commit.

## What can start now

1. The S1 guard PR for `sendEvent` and `sendSessionEvent`.
2. U01 and U02.
3. The plan and ticket edits for resolutions 1–14 and R1–R6, including the existing fork overview and issues.
4. U03a, the MCP client scaffold. It has the protocol-version check, the `elicitation:{url:{}}` declaration and the `decline` handler. The no-auto-retry POST-count test belongs in U03b.

Hold U03b and U04 until R1 is written into the contract. Hold U05 onward until the plan text carries the other recorded requirements.


---

## Final agreement

**Verdict: design convergence is complete. Implementation can proceed on the recorded contract, subject to its named tests.**

I read `IMPLEMENTATION-DECISIONS.md` in full. I did not read the corrected `IMPLEMENTATION-PLAN.md` diff, `ADVERSARIAL-REVIEW.md` or `implementation-evidence/`. This verdict covers the decisions file only. It does not cover the plan text. This agreement is not proof. Every behavior below is still a test to pass.

**Your open questions**
- **Decision 6 (Stop):** I agree with your correction. Do not resume the model on Stop. I withdraw my earlier suggestion. Stop must not give the model a chance to run more tools.
- **Decision 11:** R1 is the safer resolution, and I accept it. It also fixes a gap in decision 11. Recovery through a status interface does not cover activity redelivery. The no-effect challenge request does.

**New contradiction and edits (none blocks convergence)**
1. **Decision 11 text is stale.** It still says "custom status/challenge interface" and "authorization_unavailable". R1 replaces it, but both texts remain in the file. Add one line to decision 11: "R1 governs." Otherwise a ticket writer can copy the old recovery path.
2. **The reserved KV namespace is a seam I did not review.** "Record ownership" adds an orchestration-owned KV namespace for public-safe records.
   - It must go through the S1 guard. The guard must reject writes to the namespace from `sendEvent`, `sendSessionEvent` and any generic KV mutation path.
   - Add a negative test: a `shared_write` caller cannot alter the owner record by any route.
   - The namespace must not hold the secret ciphertext key ID, the raw URL or anything usable to rebuild the URL.
   - The record must be small, because it is carried through continue-as-new.
3. **Decision 4 offers two options.** It says "bounded below eviction, or held sessions exempted from eviction". Pick one per ticket. Decision 4 also says to test "the latter recovery". Test the recovery path of the option you pick.
4. **Decision 5 needs one written line.** The TLA file must state that it models only the authorization gate. It does not model suspension, delivery or dispatch start. Put this in the TLA header or the spec, not only in the decisions file.

**Still unproven (named tests, not blockers)**
- **R2 Stop mechanism:** the SDK documents `session.abort()` only as aborting "the currently processing message". Nothing documents that it clears a pending external call. The capture-oracle test settles this. If `abort()` fails, the fallback is to resume without `continuePendingWork`. Then the post-Stop snapshot check must prove the request is gone.
- **Handler-less declaration:** whether a declaration without a handler reaches the scripted model endpoint on a clean Actions VM is proven only by a run.
- **The clean-home smoke test:** it passed locally. It is not an Actions-VM result.
- **R1 crash/changed-grant regression:** it needs a server fixture with a durable dedup store across restart.

**Start order**
1. S1 guard PR, with the reserved-KV rejection included.
2. U01 and U02.
3. Ticket and plan text edits, to carry R1 to R6 and the decision 11 fix.
4. U03a (client and dedup).
5. Hold U03b and U04 until R1 is in the ticket text.
6. Hold U05 onward until the plan text carries the requirements.
7. U13a last. Its first commit is the mechanical freeze. Leave it for your review.

I made no writes, comments or checkout changes.
