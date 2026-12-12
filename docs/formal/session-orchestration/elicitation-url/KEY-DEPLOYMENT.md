# Private URL key deployment

The worker and portal must receive the same process-private key ring through deployment secret injection. `PILOTSWARM_URL_ELICITATION_KEYS` contains an object with `activeKeyId` and `keys` (key IDs mapped to canonical base64 encodings of 32 random bytes). At most eight keys are accepted. Do not put it in session configuration, activity inputs, orchestration history, model context, logs, repository files or public owner records. The key-ring object refuses serialization and exposes no key bytes.

Loading is explicit; importing the module or creating a catalog does not read keys or enable URL elicitation. Missing or malformed configuration fails with a fixed code. Production enablement remains a later opt-in integration step, requiring authenticated ownership; a no-auth portal cannot enable the feature.

AES-256-GCM uses a fresh 96-bit random nonce for each encryption. Authenticated data binds session ID, stable operation ID, server key, generation, elicitation ID and the original absolute expiry. The expiry cannot be extended on retry; equality with the deadline is expired. The maximum initial authorization lifetime is twenty minutes, with the final owner integration also enforcing a shorter-than-eviction interval.

A distinct HKDF purpose derives the HMAC key for canonical argument digests. Digests bind the operation, server, tool and exact canonical JSON arguments. They neither expose plaintext arguments nor reuse the AES key. Dispatch must recompute and verify the admitted digest, not trust a caller-supplied digest string.

For rotation, add the new key to every worker and portal while retaining old keys, then switch `activeKeyId`. New encryption/digests use the active key; old ciphertext and admitted argument digests remain verifiable through retained keys. Remove an old key only after every operation that depends on it has finished or been reconciled, including operations whose authorization rows have already expired. Removing it early fails closed. Secret-table key IDs and ciphertext stay internal; the durable owner record contains neither.

## Durable storage and cleanup

CMS migration 0106 adds a ciphertext table, a public-safe required-ID manifest, and short-lived terminal closure records. These tables are internal catalog storage, with no generic transport route. Every URL passes the per-server policy before encryption. All required URLs persist before the activity receives only their IDs and canonical hostnames. The manifest and URL binding are write-once, including recovery after a crash before owner publication; retry cannot shrink the required set, replace a URL or extend its expiry.

Terminal cleanup and persistence serialize under the same operation lock. Cleanup deletes ciphertext and the manifest, then its closure record prevents a late worker from reinserting either. Repeating cleanup is idempotent. Closure expiry is bounded to twenty minutes; the original URL deadline still prevents late reuse after it expires. Reads refuse expired rows and bounded sweeps remove expired ciphertext, manifests and closures independently of session retention. The final integration must schedule those sweeps and invoke terminal cleanup; defining the store does not schedule maintenance on its own.

Catalog queries bound pool acquisition and server/client query time. A timed-out write loses its connection, rolling back abandoned work instead of applying it later. An acknowledgement lost after commit is safe to retry against the same write-once binding. Storage failures contain fixed codes, never URL-bearing SQL parameters or raw driver errors. The store and key ring refuse serialization.

## In-flight identity roots

Do not prune a configured root while any URL operation remains unresolved, including a closed operation with an unknown effect. Argument, configuration and endpoint-identity HMACs can still require that root even when a result-redaction manifest has been erased or permanently withheld. The redaction key inventory covers marker verification only; it is not a complete root-pruning signal. Missing identity roots block recovery requests until restored, rather than sending original arguments to an unverifiable endpoint.
