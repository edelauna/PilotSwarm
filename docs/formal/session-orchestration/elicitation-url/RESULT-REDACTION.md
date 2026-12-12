# Results after authorization URL expiry

A generic protected tool needs its original result or receipt, subject to the safe result contract. Returning fixed text for every completion would lose that data. URLs still expire at the original deadline. This design retains only keyed, one-way secret fingerprints afterward, allowing a known completed effect to return safe text or a fixed result-withheld message.

## Private bounded manifest

Keep one internal CMS manifest per session, operation and server, independent of generation. Its one key ID is fixed at creation. A separate HKDF redaction purpose binds each HMAC to the session, operation, server and marker bytes. Marker sets form an append-only union: retry, reauthorization and credential rotation cannot narrow them. No recoverable URL, credential, argument, raw result or fingerprint manifest enters orchestration history, public status or model context.

Extract full original/canonical URLs; raw and decoded path segments, fragments and fragment/query values; and original/current credential header values including bearer tokens. Public elicitation IDs are not secret markers. Exact operation-ID and generation correlation parameters may be excluded only when their key and value match the trusted public contract. No other short value is silently skipped. Append markers from every received challenge, including dispatch-time challenges that are otherwise discarded. Validate all URL hosts before accepting challenge material.

Before every controlled prepare/status/dispatch/resolve request, durably append current credential markers and load the manifest. Database errors send nothing and remain retryable. A missing original key permanently sets `withhold_all` before allowing further requests; so does bounded-extraction overflow. Once that flag is durable, recovery can continue without rebuilding unavailable markers. Missing is distinct from an empty manifest: even zero markers require a row, and recovery of an expected missing manifest must persist `withhold_all`, never initialize an empty replacement.

Bound the entire operation to 128 markers, 32 distinct marker byte lengths and 128 KiB of extraction input, across all generations and credential changes. Overflow permanently withholds result text. Result input is at most 4,096 UTF-8 bytes. Match exact byte substrings, including short secrets, yielding during the HMAC window loop to bound event-loop occupancy. This protects exact reflection; it does not claim protection against arbitrary transformations or split secrets.

Short route words can collide with ordinary output. For example, `effect_done` contains the path segment `one`; a challenge path `/one` therefore withholds that result. The first release accepts this conservative behavior instead of adding a public-path exception configuration. Tests must show both this collision and a safe receipt without a marker match.

## Lifecycle and durability

Persist URL markers before publishing any owner record/action. Use the existing per-operation advisory-lock domain for append/cleanup serialization. A manifest's terminal tombstone is separate from the URL closure row: Stop may close URLs while an effect remains unknown, and recovery must still append credentials and sanitize its late result. Erase fingerprints only after the owner has persisted its known outcome. Missing fingerprints afterward cause withholding, never exposure.

Session hard delete erases fingerprints and retains a closed row for each affected session/operation/server. Do not fence a session ID permanently: system sessions can restart with the same ID. Initial manifest creation requires a live session row under the same lock. A late activity cannot reopen a closed operation's row. Administrative loss or purge of a manifest never turns missing into empty. Key inventory must let operators identify retained roots still required by unresolved manifests.

The first owner-recorded normalized content remains immutable. A second completed resolution with different filtered text retains the first content; a completed/not-applied contradiction still fails. Filtering must never change confirmed completion into an uncertain effect or claim no effect.

## Implementation and review

Use additive CMS migration 0107; leave 0106 unchanged. Keep new helpers outside the deployed orchestration graph until U13. Split crypto/filter implementation and PostgreSQL lifecycle integration into self-contained slices with their own verification. U07/U13 must supply the mandatory filter to prepare/status/dispatch/resolve, schedule recovery and cleanup, and prove post-expiry restart behavior. These are requirements, not completed integration claims.

Claude's direct design review reached **PROCEED** after correcting path/fragment extraction, cross-generation bounds, credential rotation, immutable delivery content and deletion rules. Tests must include short-token substrings, path collisions, safe receipts, asynchronous yield/CPU bounds, missing/rotated keys, overflow, manifest union races, post-expiry recovery, session hard delete and no-secret scans.

## Crypto slice evidence

U05a3 keeps raw URL components only in private ephemeral fields while fingerprinting; canonical encrypted URL storage and expiry are unchanged. It captures literal-plus and form decoding separately, raw query/fragment bytes before URL normalization, trimmed authorization values with arbitrary HTTP schemes, and quoted cookie values. A marker longer than the maximum result cannot match and is omitted; total extraction overflow still withholds everything. A private identity digest prevents a manifest supplied for another session, operation or server from becoming permissive.

Claude's concrete review initially reproduced three extraction gaps; their regression cases and fixes were reviewed again. The final verdict was **PROCEED**, with no remaining U05a3 blocker. The focused crypto/keyring/URL-policy run passed 16 assertions. The full affected suite and staged privacy check are recorded in the PR. CMS persistence and mandatory normalizer integration remain U05a4; these helpers alone do not claim post-expiry production recovery.

## CMS slice evidence

U05a4 adds migration 0107 and the internal `urlResultRedactions` store. Appends lock the live session row before the operation lock, atomically union bounded markers, retain the original key ID, and distinguish missing recovery evidence from a valid empty initial row. Closed rows and absent/deleted sessions give a permanent conflict; transient storage errors remain retryable. Hard or soft session deletion erases markers under the same lock order and leaves operation tombstones, permitting a new operation when a system session restarts under the same session ID. URL closure remains independent while an effect is unknown.

The storage API also lists roots still needed by non-withheld unresolved manifests. `closeAfterOutcome` is an internal caller contract: invoke it only after persisting the known sanitized owner outcome. New helpers remain outside deployed generators. U05a5 owns the mandatory normalizer/filter wrapper, including reloading the latest manifest after the server reply; U13 owns production recovery and lifecycle callers.

Validation: SDK build and lint, ten new real PostgreSQL storage cases, eight encrypted-store regressions, and the exact feature selector (41 tests in six files, 89.85 seconds) passed. A fresh child process proved filtering after ciphertext expiry without extending URL access. Tests cover concurrent unions, credential/key rotation, missing evidence, overflow, deletion/restart, closed-write races, strict SQL fields and bounded blocked writes with no later application. Claude's followup verdict was **PROCEED** after the small overflow/type/error-mapping fixes; it reviewed statically and did not run the suite.
