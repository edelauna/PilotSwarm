# URL-mode MCP elicitation: the safe-retry boundary

An MCP server whose downstream OAuth grant expired answers the
URL-required error (`-32042`). The error ends the original call before
any effect. This packet records the design contract for the safe retry:
persist before expose, consent before navigation, settlement fenced by
server and generation, a deadline that survives restart, and one
external mutation per logical operation. The contract is a design model
and an isolated spike. No elicitation code exists in production.

## Status

| Item | Value |
|---|---|
| Decision | URL mode with an explicit safe-retry contract; the controlled MCP adapter route; the direct Copilot callback route is no-go at the tested versions; open-request recovery stays out of scope |
| Binding | PilotSwarm `c07703564`; oracles `@github/copilot-sdk` 1.0.34, `@modelcontextprotocol/sdk` 1.29.0, MCP baseline 2025-11-25 |
| TLC run | batch ue2, 2026-12-10: 17 of 17 cases as expected (3 PASS, 13 expected safety violations, 1 witness); largest case 4,381 distinct states |
| Spike | 2026-12-12: five scenarios pass in about 41 s on real Duroxide 0.2.4 SQLite, including a SIGKILL worker restart and a crash-replay; see [`spike/results/evidence.json`](spike/results/evidence.json) |
| Human interaction | 2026-12-12: a terminal walkthrough component and a user-run live session spike validate the interactivity; scripted smoke H1-H4 pass in 8 s. See [`INTERACTION.md`](INTERACTION.md) and [`spike/results/interaction-smoke.json`](spike/results/interaction-smoke.json) |
| Implementation | none. [`TECH-BRIEF.md`](TECH-BRIEF.md) is the implementation proposal; every production reference in it is a target |

## Reading order

1. [`TECH-BRIEF.md`](TECH-BRIEF.md). The proposed implementation:
   decision, alternatives, sequence, user interaction, durable wait,
   failure handling, URL security, limits, next steps.
2. [`SPECIFICATION.md`](SPECIFICATION.md). The full record: scope,
   failures and invariants, source and sink bindings, integration
   decisions, the probe record, the run record, the spike record, and
   the acceptance criteria with reconciliation notes.
3. [`INTERACTION.md`](INTERACTION.md). The human interaction layer:
   the verified integration map, typed command envelopes, the terminal
   walkthrough, and the live session spike findings.
4. [`UrlElicitation.tla`](UrlElicitation.tla). The model that carries
   the contract. Read the `Invariant` definitions with the failure
   table in the specification.
5. Evidence: [`results-ue2/executions.tsv`](results-ue2/executions.tsv),
   [`spike/results/evidence.json`](spike/results/evidence.json),
   [`spike/results/interaction-smoke.json`](spike/results/interaction-smoke.json),
   and the [`probes-2026-12-10/`](probes-2026-12-10/) test scripts.

## Reproduce the TLC check

Requirements: Java 17 or 21, `python3`, `sha256sum`, and
`tla2tools.jar` v1.7.4 (TLC 2.19) in a folder named by `TLA_TOOLS`.

```bash
cd docs/formal/session-orchestration/elicitation-url
./check-packet.sh
TLA_TOOLS=<dir with tla2tools.jar> ./run-tlc.sh <out-dir>
```

The settings files generate from [`cases.json`](cases.json) and
[`tlc-templates.json`](tlc-templates.json) and are not committed. Read
`<out>/executions.tsv` and each case's `tlc.log`. Batch ue2 took about
15 s. A pass is a bounded check, not a proof.

## Reproduce the spike

Requirements: Node 26 or later (type stripping runs the `.ts`
orchestration), the repository workspace install (`npm ci`), which
provides `duroxide` 0.2.4 and `@modelcontextprotocol/sdk` 1.29.0.

```bash
cd docs/formal/session-orchestration/elicitation-url/spike
node test-spike.mjs        # five-scenario regression, about 41 s
node test-walkthrough.mjs  # interaction smoke, about 8 s
node walkthrough.mjs       # interactive terminal walkthrough (human input)
```

The spike registers `spike::url-elicitation` 1.0.0 on its own runtime
([`spike/urlElicitationOrchestration.ts`](spike/urlElicitationOrchestration.ts))
and touches no production file. New regression and interaction-smoke runs use
fresh per-run SQLite stores and evidence directories, printed on completion.
Set `SPIKE_RESULTS_DIR` to select an explicit output directory. Tracked
[`spike/results/evidence.json`](spike/results/evidence.json), worker logs and
[`spike/results/interaction-smoke.json`](spike/results/interaction-smoke.json)
remain historical evidence and are not overwritten by normal reruns.
The user-run live session spike writes to
[`spike/results/live-spike.log`](spike/results/live-spike.log). The
manual walkthrough runs in your terminal; its checklist with expected
results is in [`INTERACTION.md`](INTERACTION.md).

## Manifest

[`SHA256SUMS`](SHA256SUMS) pins the current packet inputs: this entry,
the specification, the model, the case tables, the templates and the
runner scripts. [`SHA256SUMS-ue2`](SHA256SUMS-ue2) preserves verbatim
the manifest that batch ue2 verified on 2026-12-10, when the packet
README was the single 627-line document this entry and the specification
now split. The model, case, template and script hashes are identical in
both manifests.

## Limits

1. No production integration exists: no elicitation handler, no record
   family, no typed consent command, no portal consent card, no status
   projection.
2. The direct route stays no-go at the tested versions (SDK 1.0.34, CLI
   1.0.112, MCP SDK 1.29.0). The verdict is bound to those versions.
3. The spike covers one URL, mock OAuth, simulated navigation, and
   recovery through the trusted status re-read. It does not exercise
   the completion notification path, a server restart, real URL
   security, or a worker absent past the deadline.
4. The spike idempotency key includes the generation
   (`ue:<operationId>:g<gen>`), so it fences within one generation
   only. Cross-generation deduplication is an obligation, not a tested
   property.
5. TLC bounds: one operation, two elicitations, two servers, a small
   clock. Storage atomicity and server dedup are assumed contracts.
6. The reviewer finding on the stale clock came from a z-pilot report
   (model glm-5.3-flash). No raw review transcript is archived, and the
   fix was verified only by the passing spike run.
7. The MCP 2026-07-28 revision removes the completion notification and
   adds `requestState`. Nothing here resolves that item; the adapter
   route depends on 2025-11-25 semantics.
8. The typed wake-up is open (finding L1 in
   [`INTERACTION.md`](INTERACTION.md)): a settled record does not
   resume the calling turn on its own, and no production hook exists.
   The live spike's nudge was a prompt, which the design forbids.
