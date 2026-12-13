# Checkpoint adversarial review at pause

2026-12-13 handoff. Claude CLI final review of the draft checkpoint slice.
This verdict is unresolved; tests passing does not supersede it.

**REQUEST CHANGES: one blocker, in `retire()`.** The Stop route, the failure recovery and the second-call sequence are good. The log shows 11 of 11 passed.

**Blocker: a closed sidecar can become impossible to retire**

`retire()` accepts a closed operation only while the blob head has the exact closed key. Each later commit changes that key, so `retire()` then fails permanently. I found this by reading the code, not by a test.

This occurs in two usual cases:
- **Unresolved effect:** You Stop after dispatch, so `retire()` correctly refuses. The user continues, and ordinary turns commit. The effect resolves later, but `retire()` now fails on the head key.
- **Worker loss:** The worker stops after the `close()` receipt and before `retire()`. If another turn commits first, the sidecar stays.

`publish()` counts every sidecar against the limit of 16. Thus after 16 such cases, the session cannot publish a controlled call again. This also contradicts the statement in the document about lifetime calls. My earlier "only after that receipt" advice led to this check.

**Smallest fix**
1. Add a third phase, for example `acknowledged`.
2. In `close()`, write it locally only after `commitSnapshot` succeeds. Keep the committed key based on `closed`.
3. In `retire()`, accept `acknowledged`, or `closed` with the exact head key.
4. Make sure that `publish()` rejects `acknowledged`. `restore()` already returns `false` for it.

The next commit carries the marker to the blob. If the worker stops before that commit, the head still has the closed key, so the current check works.

**Required test**
1. Run `close()` for an operation with an unresolved effect.
2. Make sure that `retire()` refuses.
3. Commit a later snapshot.
4. Resolve the effect, then make sure that `retire()` succeeds.
5. Keep a check that a failed `close()` commit does not permit retirement.

**Your correction is right.** Expiry, cancel and decline deliver a typed failure through the original pending request. Only Stop, delete and session close use `close()` without a model wake. My handoff line was wrong.

**After the fix:** if this test and the full selector pass, PROCEED with the fork-only PR, base 58. I do not need another design review. The claim stays limited to the new module, with no `ManagedSession` or proxy activation.

I changed nothing and ran no tests. I did not check your build, lint, unit or privacy results.
