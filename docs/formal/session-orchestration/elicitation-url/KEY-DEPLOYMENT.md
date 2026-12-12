# Private URL key deployment

The worker and portal must receive the same process-private key ring through deployment secret injection. `PILOTSWARM_URL_ELICITATION_KEYS` contains an object with `activeKeyId` and `keys` (key IDs mapped to canonical base64 encodings of 32 random bytes). At most eight keys are accepted. Do not put it in session configuration, activity inputs, orchestration history, model context, logs, repository files or public owner records. The key-ring object refuses serialization and exposes no key bytes.

Loading is explicit; importing the module or creating a catalog does not read keys or enable URL elicitation. Missing or malformed configuration fails with a fixed code. Production enablement remains a later opt-in integration step, requiring authenticated ownership; a no-auth portal cannot enable the feature.

AES-256-GCM uses a fresh 96-bit random nonce for each encryption. Authenticated data binds session ID, stable operation ID, server key, generation, elicitation ID and the original absolute expiry. The expiry cannot be extended on retry; equality with the deadline is expired. The maximum initial authorization lifetime is twenty minutes, with the final owner integration also enforcing a shorter-than-eviction interval.

A distinct HKDF purpose derives the HMAC key for canonical argument digests. Digests bind the operation, server, tool and exact canonical JSON arguments. They neither expose plaintext arguments nor reuse the AES key. Dispatch must recompute and verify the admitted digest, not trust a caller-supplied digest string.

For rotation, add the new key to every worker and portal while retaining old keys, then switch `activeKeyId`. New encryption/digests use the active key; old ciphertext and admitted argument digests remain verifiable through retained keys. Remove an old key only after every operation that depends on it has finished or been reconciled, including operations whose authorization rows have already expired. Removing it early fails closed. Secret-table key IDs and ciphertext stay internal; the durable owner record contains neither.
