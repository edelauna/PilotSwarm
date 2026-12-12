# Controlled server contract, version 1

This is a custom server capability contract carried over MCP **2025-11-25**, not a standard MCP authorization-status API. SDK and app pin MCP SDK **1.29.0**. Unsupported servers are rejected before discovery or effects. The reference SQLite server is a disposable test fixture; it does not qualify any deployed server.

The server advertises `experimental["io.pilotswarm/url-elicitation"]` with `version:1`, `noEffectPrepare:true`, `authenticatedStatus:true`, `operationScopedDedup:true` and `resultReplay:true`, `challengeReplay:true` and `generationFencing:true`. Authentication uses trusted configured transport headers, never model arguments. Tool discovery produces a bounded per-session declaration snapshot; downstream methods are not model-selected routes.

The adapter sends `pilotswarm_prepare`, `pilotswarm_authorization_status`, `pilotswarm_dispatch` and `pilotswarm_resolve_generation`. Each request carries `operationId`, `serverKey`, `generation`, `tool`, `argumentsDigest`, `configurationDigest`, `arguments` and `idempotencyKey`. The last field always equals `operationId`. The operation ID hashes the session, committed turn key and original tool-call ID; generations, worker retries and external request IDs never create a new logical operation. The server binds that key immutably to server/tool/digests/canonical arguments and rejects conflicting reuse.

Prepare and status never apply the protected effect, including when an authorization grant is already valid or becomes valid during recovery. Prepare returns `ready` or a known `completed` result; status returns `pending`, `authorized` or `completed`. Successful replies carry the exact request's `serverKey`, `operationId` and `generation`. Dispatch returns `completed`, or a URL-required error if authorization was revoked. An unknown state or mismatched identity fails closed.

URL-required errors use MCP `-32042`, with one or two distinct URL elicitation parameter objects in `data.elicitations`. Each item includes `mode:"url"`, a bounded plain message, `elicitationId`, `url`, and:

```json
{
  "_meta": {
    "io.pilotswarm/url-operation": {
      "serverKey": "configured-server-key",
      "operationId": "the-stable-operation-id",
      "generation": 1
    }
  }
}
```

MCP URL parameters permit namespaced metadata. Pinned SDK 1.29.0 reconstructs `UrlElicitationRequiredError` from the elicitation array and **discards other top-level error data**. Every item's metadata must match before the adapter reconstructs local correlation. Missing metadata, malformed errors or any mismatched item fail closed. The challenge remains ephemeral until validated and encrypted; raw errors and URLs must never become activity outputs or model results.

Only the durable owner admits `open -> dispatching`, after fresh grant/configuration and keyed argument checks. The dispatch activity must re-read that durable record, compare the pinned declaration hash, and construct its internal admission; no public request or activity-input admission is trusted. Dispatch requires matching server, operation, generation, tool and digests. A plain `dispatching` object is a correlation fence, not an authentication mechanism.

The server atomically commits the effect and its replayable result under the operation key. Retries across process crashes or later generations return that result and never repeat the effect. This guarantee is server-backed; adapter memory cannot provide it. A transport failure after dispatch is ambiguous and requires reconciliation under the same key. The client never automatically retries any controlled call. Local concurrent-call refusal is `busy`, distinct from ambiguous `request` failure.

Discovery/prepare/status use at most ten seconds per request; dispatch uses sixty seconds. Response streams are bounded before parsing at 256 KiB, with controlled result text further limited to 16 KiB. GET streams have a separate sixty-second budget. Every connection is short-lived per activity and explicitly terminated. Dead or failed connections are single-use; recovery creates a fresh client with the same operation key. Final gate expiry always uses a fresh owner clock after status; transport budgets never extend the authorization deadline.

## Normalization boundary

Raw URL-required errors and successful server results are nonserializable adapter holders. Normalize them inside the activity before returning anything. Challenges then use a private-field `SecretChallenge` that refuses JSON serialization and hands URL values only to an explicit encryption callback. Public records receive references and IDs, never these holders. The initial controlled contract limits opaque elicitation IDs to 1–128 ASCII letters, digits, dot, underscore, colon or hyphen; IDs have no interpreted semantics. Status requires the persisted nonempty one- or two-ID set, and only its explicit completion facts count.

A terminal server result must be exactly `{ "text": "bounded plain result" }`, at most 4,096 UTF-8 bytes, with no URL, bearer credential, control/format characters or known secret value. Normalization requires an explicit sensitive-value list, including decrypted authorization URLs, their query token values, elicitation IDs and configured header credentials. Build that list in the trusted activity, never from public input. Unsupported results fail closed. Server challenge messages are discarded rather than reflected into durable or model-facing text. An unavailable status gives only a fixed reason code, never facts or a replacement deadline.

## Authorization destination policy

Each configured server has its own exact ASCII hostname allowlist, without wildcards, URL schemes, credentials or ports in the configuration. Authorization URLs require HTTPS and can carry a valid explicit port; policy compares the hostname. Raw Unicode or percent-encoded authority, credentials, IP/obfuscated-IP literals, trailing dots and ambiguous separators are rejected before use. Punycode hostnames are displayed as canonical ASCII, never converted to a lookalike Unicode label. Compare and display the same parsed hostname.

The validator never fetches the destination or resolves DNS. Its nonserializable validated value must be consumed before encrypted storage, and retrieval must revalidate against the current policy. This protects the initial browser destination only: the allowed server can still redirect the browser elsewhere. No claim of redirect-chain validation is made. Owner authorization and a still-open generation gate are separate navigation prerequisites.


## Challenge replay and generation fencing

Prepare commits the initial required challenge before responding. Once URL authorization is required for an operation/generation, every prepare replay returns that same challenge, including after server restart or when the external grant becomes valid. Readiness cannot silently erase the original local consent/navigation gate. A grant already valid on the first prepare may produce readiness with no required URLs; the SDK permission and durable dispatch admission still apply.

Dispatch refusal is serialized with the operation-scoped effect/result transaction. Once a generation is refused, later calls in that generation remain refused even if the grant changes. Only an explicit prepare for its successor generation may reopen authorization; it atomically fences older attempts, retains the operation key and returns a fresh required challenge. A stale prepare/status/dispatch cannot downgrade or mutate that active generation. A completed operation always replays its one recorded result across generations. Status and unprepared dispatch reject unknown operation IDs rather than manufacturing authorization state.

The adapter requires the explicit challenge-replay and generation-fencing capabilities before discovery. The reference fixture tests a previously failing lost-response/grant-change window, durable refusal, stale requests and one effect across a fresh generation. It is still a disposable reference, not qualification of an intended deployed server. The fixture's transaction guard uses the supported [Node SQLite transaction-state API](https://nodejs.org/download/release/v24.22.1/docs/api/sqlite.html#databaseistransaction).

## Generation resolution

The v1 capability also requires `generationResolution: true` and the internal `pilotswarm_resolve_generation` method. With the original immutable invocation binding, this method atomically serializes with dispatch in the shared operation ledger. A committed operation returns `completed` and its original result; otherwise it persistently refuses the current generation and returns `not_applied`. No protected effect starts. A delayed dispatch to that generation must remain refused, even when its grant becomes valid. Unknown operation/generation or changed binding is an error, never inferred no-effect evidence. This closes recovery after admission when a request may never have left the worker, without trusting a redelivered worker's local send flag. Concurrent resolve/dispatch tests use separate server processes against one SQLite ledger. Unavailable resolution remains explicitly unknown.

A correlated `completed` state remains known completion when result text violates the safe output contract. The model receives a fixed bounded result-withheld message; no unsafe text enters history. This does not convert malformed or mismatched operation identity into completion.
