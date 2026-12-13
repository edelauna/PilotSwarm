# User-controlled elicitation: durable-wait spike

- This spike tests a wait after an MCP tool returns `-32042`.
- That tool call has ended. Duroxide stores a separate wait for Retry, Cancel, or timeout.
- This is not a production PilotSwarm/Copilot integration or a live callback recovery implementation.

## Run

- Install the repository dependencies from the root with `npm ci`.
- Use Node `^24.22.1 || >=26.12.1`, matching the repository engines range.

```bash
node --test spikes/user-controlled-elicitation/spike.test.mjs
```

- The normal SDK unit jobs run the same tests through their small test entry point.
- CI results are available on [PR #61](https://github.com/edelauna/PilotSwarm/pull/61/checks).

## Read the files

- `orchestration.mjs`: call the tool, save the interaction and deadline, then race the answer queue against the timer.
- `worker.mjs`: register the orchestration and short MCP activities. No activity waits for user input.
- `mock-mcp.mjs`: provide a read-only tool that requires a simulated external step.
- `harness.mjs`: start and stop owned processes, send answers, and check for fixture URL/error leaks.
- `client.mjs`: keep SQLite client handles in a child process so cleanup also works on Windows.
- `spike.test.mjs`: exercise the flow and worker restart through public Duroxide APIs.

## Evidence

- A waiting session releases both runtime slots. Another session can run.
- A queued answer survives a worker SIGKILL and resumes on a replacement worker against the same SQLite file.
- A restart preserves the deadline and does not repeat the first completed activity.
- Cancel and timeout make no second MCP call. A late answer after offline expiry cannot bypass timeout.
- Invalid and duplicate answers cannot create another continuation.
- MCP/URL failures produce bounded error results and a terminal error status.
- Every scenario checks observed status, history, KV values, stderr, and owned database files for known fixture markers.

## Boundaries

- The mock server and queue client remain alive during the worker outage.
- The mock external authorization and the user's Retry instruction are separate actions.
- The tool uses empty arguments. The mock returns one URL; the activity validates its hostname and discards the URL.
- Retry before mock authorization returns `still-needs-user`. The spike then ends; it does not create another UI card.
- Only crashes during a committed wait are tested. Uncommitted activities can run again after a crash.
- No production UI, owner/actor authentication, revision checks, consent audit, or live `elicitation/create` handling is implemented.
- Queue access is privileged test access. It does not establish a public authorization boundary.
- Each test uses an owned temporary SQLite directory. Cleanup waits for all owned child processes to exit before deleting it.
