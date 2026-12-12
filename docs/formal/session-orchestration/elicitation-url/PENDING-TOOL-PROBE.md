# Pending external tool continuation: decision probe

2026-12-12: **five scenarios passed** against installed Copilot SDK 1.0.34 /
bundled CLI 1.0.112, Node 26.13.1, and the existing Duroxide 0.2.4 SQLite /
controlled MCP spike. No production wiring changed. Sanitized machine-readable
evidence: [pending-tool-probe.json](spike/results/pending-tool-probe.json).

## Decision

Proceed with declaration-only SDK external tools as the agent-facing bridge
to the controlled MCP adapter. The SDK call stays pending; the downstream
`-32042` request still ends before effects. Consent and authorization run under
the existing durable owner. Deliver the final outcome with
`session.rpc.tools.handlePendingToolCall`, not a new user prompt.

This closes G1's interface-feasibility question for the tested root-agent path.
It does not complete production integration or guarantee every crash boundary.
The original direct-elicitation no-go verdict remains unchanged.

The mechanism is consistent with the SDK maintainer's explanation in
[issue 517](https://github.com/github/copilot-sdk/issues/517) and its
[ManualToolResume sample](https://github.com/github/copilot-sdk/blob/main/dotnet/samples/ManualToolResume.cs).
Both API presence and live execution were checked locally; the verdict does not
depend only on current documentation matching the installed SDK.

## Probe and results

[`spike/probe-pending-tool.mjs`](spike/probe-pending-tool.mjs) registers a tool
declaration with no handler and discovers its request through
`session.rpc.tools.listPendingRequests()`. It starts the unchanged
`SpikeHumanLoop` and frozen orchestration, supplies mock human acts, and only
after durable completion submits an outcome and unpredictable receipt. The
model must repeat the receipt and finish its original task. No follow-up prompt
is sent. Bridge IDs are written to a scratch file and reread during recovery.

| Scenario | Observed |
|---|---|
| Normal | completed; one effect; result-driven agent continuation |
| Kill runtime and worker while waiting | queued consent plus mock completion survived worker absence; same pending request/tool-call IDs recovered with `continuePendingWork: true`; agent continued; one effect; original deadline retained |
| Decline | cancelled; zero effects; agent received terminal result |
| Deadline | timedOut; zero effects; agent received terminal result |
| Kill runtime after effect, before result submission | same request recovered; persisted bridge/outcome files readable; result accepted; agent continued; effect count remained one |

All five rejected a second submission for the completed request with
`success: false`. No extra external tool request or follow-up user message
was observed; restart cases observed zero new user messages after resume.
Every scenario retained its original durable deadline. Both runtime kills used
SIGKILL on the specific owned child, not a name-based process scan.

## Implementation implications

- Persist the session/request/tool-call IDs with the durable operation before
  dispatching it. Reconcile pending calls with existing records after restart;
  do not create another logical operation merely because a request is rediscovered.
- Resume with `continuePendingWork: true` and declaration-only tools. Enumerate
  pending requests; restored events need not be re-emitted. Do not register an
  abandoned automatic handler that causes the runtime to interrupt the call.
- Persist the operation result before submitting it. Pending-request inspection
  and duplicate refusal are useful recovery signals, not an atomic transaction
  between the runtime transcript and the Duroxide store.
- U07 should implement this bridge and delivery reconciliation. U05 must include
  its correlation metadata. The portal remains a reader/typed-command sender;
  it does not supply model prompts or claim authorization completion.
- The agent-facing surface changes from the live spike's MCP wrapper to an SDK
  external tool. Production tool discovery, naming, permissions and routing need
  explicit adaptation. This does not prove arbitrary CLI-owned MCP calls can
  be resumed using the external-tool API.

## Limits and remaining production tests

The supervising Node probe remained alive; the actual Copilot runtime process
and (in the waiting case) Duroxide worker were killed. Full host/container restart,
discovery after loss of in-memory correlation, and recovery from shared production
storage remain implementation tests. The after-effect case writes and rereads
the outcome file for verification but submits the equivalent in-memory payload.

Not tested: crash after runtime acceptance but before delivery acknowledgement;
closed/deleted sessions; expired sub-agents; session compaction; concurrent
operations; long authorization waits; real OAuth/browser navigation; server
restart; changed protocol revisions. The probe uses one short model task per
scenario. Duplicate refusal was checked after completion with a one-second
observation window. Existing spike evidence covers the separate effect-before-
activity-commit crash window; this probe does not repeat that injection.

## Reproduction

From the repo, `bash docs/formal/session-orchestration/elicitation-url/spike/run-pending-probe.sh`.
The runner follows the existing live-spike `z-pilot` provider setup in `~/.alias`
and selects Node 26.13.1. It requires local listening sockets and configured model
access. `PROBE_OUTPUT` selects a fresh evidence directory; default
`/tmp/ue-pending-tool-probe`. `PROBE_SCENARIO=after-effect-restart` selects one
case. The archived evidence combines the initial four-case run and the separate
after-effect run. No historical spike evidence was overwritten.

Mock authorization is automatic in this test, not an authorization UX. Scratch
SQLite stores and worker logs may contain spike credentials under the inherited
spike design; only the sanitized summary is archived. Tokens, destination URLs
and model/provider response bodies are excluded from that summary.
