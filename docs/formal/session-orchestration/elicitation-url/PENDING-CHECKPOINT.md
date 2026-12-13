# Portable pending-call checkpoints

**Paused draft, 2026-12-13. Not ready to merge.** The 67-test feature selector
passes, but the final adversarial review identified a sidecar retirement blocker:
a later blob commit makes an older closed sidecar impossible to retire. The
acknowledgement-marker correction has not been implemented or tested. See
[the pause handoff](PAUSE-HANDOFF.md) and [the final review](CHECKPOINT-REVIEW.md).
The retention/lifetime statement below is the intended contract, not an achieved
guarantee of this draft.

The new `PendingCallCheckpoint` component is an unreachable V7 prerequisite
(#59). It does not change the deployed manager, proxy, activity selection or
orchestration. #24 still owns actual slice suspension and ordinary watchdog
cleanup; #32 owns atomic integration and every manager resume path.

## Ownership and publication

Every call requires the durable session owner's exclusive cross-process hold.
The instance queue prevents local publish/Stop races; it cannot replace that
owner fence. The caller supplies a fresh view of in-flight calls and queued
terminal actions. Both sides of publication check that view, the SDK pending
request list and its native task list. This first release requires one root
call, no native tasks and no queued terminal actions. An expired deadline cannot
produce an admission receipt, even if expiry occurs during blob upload.

The sidecar stores original session/committed-turn/operation/tool-call/request
identities, argument/configuration/server-identity HMACs, the original absolute
deadline and the pinned public declaration manifest. It stores no arguments,
connection endpoint, authorization URL or key material. The sidecar and CLI
journal travel together through the existing SessionBlobStore archive. The
original bindings must publish before even the first no-effect prepare. Recovery
adopts them rather than recomputing them under a rotated key or configuration.
The owner record remains the sole operation and UI state authority.

`client.rpc.sessions.save({sessionId})` flushes pending CLI events before the
archive is created. An unacknowledged commit returns no admission receipt.
Retries use the same full-row hash as the CAS turn key; an altered binding or
manifest cannot borrow another checkpoint's acknowledgement. Stop can adopt
only the exact pending publication at the expected next version after a lost
acknowledgement. Unrelated advances still conflict. Pending and closed commits
have different keys.

## Stop, including a crash during closure

Stop closes the durable owner first. Its synchronous instance fence also prevents
an in-flight publication from returning an admission receipt. The owner stays
closed if any later step fails. Abort and event persistence run even when a local
sidecar is corrupt; a corrupt sidecar does not produce a successful checkpoint
receipt. No result is submitted after Stop.

Before resuming any restored SDK session, read the current owner under its hold.
For an already closed owner, use `continuePendingWork: false`, then finish Stop
before allowing another model turn. Do not infer permission to resume from a
pending sidecar. Restore only the latest chain for the owner's current epoch;
never fall back to the original pending bookmark. Apply returned resume options
after ordinary resume configuration so they cannot be accidentally overridden.

On SDK 1.0.34 / CLI 1.0.112, tests show that interruption from a false resume
becomes durable after a non-ephemeral `session.log` append. The Stop component
uses the fixed informational timeline message `URL operation stopped.`, then
flushes with `sessions.save` and publishes its closed checkpoint. This is a
public logging API, not a user prompt, tool result or fabricated journal event.
The dependency on its observed persistence behavior is explicit: this entire
cold-restore gate must pass on every SDK or CLI bump.

Two insufficient approaches were rejected by live tests:

- Hot blob archive without an explicit event flush loses the pending call.
- False resume followed only by abort/save suppresses the call in memory, but a
  later true resume can recover the old request from disk. Abort retries did not
  clear a cold-restored request while no foreground turn was running.

A Stop receipt therefore requires the complete log/flush/closed-blob sequence.
An owner that is closed without that receipt needs closure recovery. A model
wake or result delivery cannot stand in for that recovery. Tests deliberately
resume the final checkpoint with pending work enabled, so disabling resume
cannot conceal an incomplete Stop snapshot.

Retire sidecars only with the authoritative terminal owner and no SDK pending
work. Closed sidecars additionally require proof that their exact closed
checkpoint was published. Closed operations with an unresolved effect retain
their bindings. The 16-sidecar bound limits retention, not lifetime calls; the
integration must invoke retirement after acknowledged terminal checkpoints.

## Verification boundary

The suite uses the pinned real SDK/CLI, the Azure Blob SDK and the concrete
SessionBlobStore against an owned Azurite 3.38.0 emulator. Each cold restore uses
a new CLI home with no global SDK state copied. No real model, Azure account or
protected CI secrets are needed. The feature workflow installs that pinned
public emulator and stops only its owned process.

This proves checkpoint behavior, not actual ManagedSession suspension, deployed
V7 routing, cloud availability or the complete authorization flow. Those remain
in the consuming tickets. GitHub's [session persistence documentation](https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/session-persistence)
describes the general resume/storage contract; the pinned SDK's public types and
the adversarial cold-restore tests establish the narrower behavior used here.
