# URL elicitation: published implementation work

All issues and pull requests belong to `edelauna/PilotSwarm`.

[Overview and stacking plan](https://github.com/edelauna/PilotSwarm/issues/1).

## Workstreams

- https://github.com/edelauna/PilotSwarm/issues/2 — [U01] Share spike process lifecycle and track owned children
- https://github.com/edelauna/PilotSwarm/issues/3 — [U02] Make terminal walkthrough actions and outcomes accurate
- https://github.com/edelauna/PilotSwarm/issues/4 — [U03] Add operation-scoped deduplication to the controlled adapter
- https://github.com/edelauna/PilotSwarm/issues/5 — [U04] Normalize URL-required responses and trusted status reads
- https://github.com/edelauna/PilotSwarm/issues/6 — [U05] Persist URL-operation records before publishing consent state
- https://github.com/edelauna/PilotSwarm/issues/7 — [U06] Enforce the durable consent, settlement and retry gate
- https://github.com/edelauna/PilotSwarm/issues/8 — [U07] Deliver the durable outcome to the original calling turn
- https://github.com/edelauna/PilotSwarm/issues/9 — [U08] Admit typed consent, navigation and cancellation commands
- https://github.com/edelauna/PilotSwarm/issues/10 — [U09] Expose URL-operation commands across supported transports
- https://github.com/edelauna/PilotSwarm/issues/11 — [U10] Project durable URL-operation status through session events
- https://github.com/edelauna/PilotSwarm/issues/12 — [U11] Authorize and validate consent-bound browser navigation
- https://github.com/edelauna/PilotSwarm/issues/13 — [U12] Render and operate the portal URL-consent card
- https://github.com/edelauna/PilotSwarm/issues/14 — [U13] Enable the completed route for explicitly configured servers

## Executable slices after adversarial review

- https://github.com/edelauna/PilotSwarm/issues/17 — [U03a] Add the pinned controlled-MCP client and portable fork test job
- https://github.com/edelauna/PilotSwarm/issues/18 — [U03b] Enforce no-effect preparation and server-backed operation idempotency
- https://github.com/edelauna/PilotSwarm/issues/19 — [U05a] Store authorization challenges with deployment-key encryption
- https://github.com/edelauna/PilotSwarm/issues/20 — [U05b] Persist immutable pending-operation identity and bounded admission
- https://github.com/edelauna/PilotSwarm/issues/21 — [U06a] Reduce fenced consent, navigation and cancellation envelopes
- https://github.com/edelauna/PilotSwarm/issues/22 — [U06b] Implement the absolute-deadline gate and dispatch boundary
- https://github.com/edelauna/PilotSwarm/issues/23 — [U07a] Declare controlled tools without handlers and preserve grants
- https://github.com/edelauna/PilotSwarm/issues/24 — [U07b] Checkpoint a suspended external call without ending the SDK request
- https://github.com/edelauna/PilotSwarm/issues/25 — [U07c] Resume pending results and reconcile delivery across lifecycle changes
- https://github.com/edelauna/PilotSwarm/issues/26 — [U08a] Reject internal control-envelope forgery through generic session events
- https://github.com/edelauna/PilotSwarm/issues/27 — [U08b] Admit owner-only authorization commands with hard enforcement
- https://github.com/edelauna/PilotSwarm/issues/28 — [U11a] Validate authorization destinations against exact server host policy
- https://github.com/edelauna/PilotSwarm/issues/29 — [U11b] Retrieve protected URLs and record explicit navigation intent
- https://github.com/edelauna/PilotSwarm/issues/30 — [U12a] Render a durable-state authorization card across reconnect
- https://github.com/edelauna/PilotSwarm/issues/31 — [U12b] Wire explicit approval, navigation and cancellation controls
- https://github.com/edelauna/PilotSwarm/issues/32 — [U13a] Integrate the versioned external hold and V7 continuation path
- https://github.com/edelauna/PilotSwarm/issues/33 — [U13b] Expose explicit server opt-in and finish fork rollout guidance

The accepted contract and full adversarial agreement are on the stacked
`elicitation/implementation-review` branch. Original U01, U02, U04, U09 and
U10 remain executable tickets; the other original issues group these smaller
behavior-and-test slices. U13a is an explicit larger atomic integration exception.
No automatic merges or upstream contribution are part of this work.
