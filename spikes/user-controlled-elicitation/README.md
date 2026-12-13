# Spike: a user-controlled durable elicitation wait

- This spike tests the durable part of the proposed user-controlled design.
- It uses real Duroxide 0.2.4, SQLite, and the MCP SDK from the repository lockfile.
- The MCP server is a local mock. The CLI extension uses a local scripted model with the real Copilot CLI. No paid API, provider credentials, browser, or UI is required.
- No production code, deployed orchestration, or earlier spike is changed.

## Run

- Install the repository dependencies with `npm ci`.
- Run from the repository root with Node `^24.22.1 || >=26.12.1`, matching the repository engines range:

```bash
node --test spikes/user-controlled-elicitation/spike.test.mjs
```

- Normal SDK unit-test jobs also discover the small test entry point:

```bash
node --test packages/sdk/test/unit/user-controlled-elicitation-spike.test.mjs
```

## CLI-owned MCP extension

- Run this separate integration test from the repository root:

```bash
node --test spikes/user-controlled-elicitation/cli-spike.test.mjs
```

- This test uses the lockfile's Copilot SDK 1.0.34 and bundled CLI 1.0.112. It reuses `packages/sdk/test/helpers/scripted-model.mjs`.
- It is opt-in. The existing SDK unit-test entry point continues to run only the smaller direct-MCP tests.
- `cli-worker.mjs` supplies `mcpServers` to Copilot. It registers no external tool and creates no direct MCP client.
- `cli-orchestration.mjs` registers a separate orchestration, `spike::cli-owned-elicitation` version `1.0.0`. The earlier orchestration stays unchanged.
- `cli-spike.test.mjs` drives five cases: Retry, worker restart, Retry before authorization, Cancel, and offline timeout.

### CLI sequence under test

- The scripted model tells the real CLI to call the MCP tool. The mock server returns `-32042`.
- The CLI presents URL elicitation through `onElicitationRequest`. The test supplies mock user consent by returning accept.
- Accept causes one immediate CLI retry. The external step is not complete, so that retry also returns `-32042` and the turn ends.
- The worker saves the CLI session and stops its CLI runtime before returning safe metadata to Duroxide.
- Duroxide commits the wait and fixed deadline. Another session uses the same worker while this session waits.
- The restart test kills the parked worker with SIGKILL and queues Retry twice while no worker runs.
- A replacement worker reads the durable session ID and resumes that same saved CLI session with `continuePendingWork: false`.
- Only the explicit Retry submits a new user instruction. The CLI calls the MCP tool and returns its unpredictable report receipt.
- Assertions check the same session ID, a different worker PID, the original deadline, one resume activity, and three total MCP calls.
- Cancel and offline timeout add no user turn and make no further MCP calls.
- Retry before authorization remains `still-needs-user`. It is not treated as successful authorization.
- Privacy checks cover Duroxide status/history/KV/database, captured stderr, model requests, and CLI files for the mock private URL marker.

### What this proves and what it does not

- It proves an isolated CLI-owned ended attempt can hand off to a durable wait, survive worker replacement, and continue in the same saved session on explicit Retry.
- It reuses the earlier [retry-timing probe](https://github.com/edelauna/PilotSwarm/blob/elicitation/spec-packet/docs/formal/session-orchestration/elicitation-url/probes-2026-12-10/probe7.mjs)'s finding. The older pending-external-tool probe tested a different execution route and is not used here.
- It does not keep an original live callback open or recover a lost `elicitation/create` request.
- The CLI has already stopped when the restart test kills the worker. The test does not inject a crash during either CLI activity.
- The model is scripted. This proves runtime and protocol mechanics, not how a real model chooses tools or responds to arbitrary user wording.
- CLI session files remain on the same local disk. Host loss, blob restoration, and production `ManagedSession` integration are not tested.
- Mock consent is automatic. The test implements no consent UI, authenticated action endpoint, or unopened-link recovery.

## Read the code in this order

- `orchestration.mjs`: the session calls the tool, records its deadline, and waits for Retry, Cancel, or timeout.
- `worker.mjs`: a child process registers the orchestration and short MCP activities. It has one activity slot and one orchestration slot.
- `mock-mcp.mjs`: a real MCP HTTP transport exposes the read-only `read_report` tool.
- `client.mjs`: an owned child process holds the SQLite client. Process exit releases its native handles.
- `harness.mjs`: the parent owns the mock server and tracks the client and worker processes. It owns no SQLite provider or Runtime.
- `spike.test.mjs`: readable scenarios drive the same orchestration through public Duroxide APIs.

## What happens

- The first tool call returns a standard URL-required error (`-32042`). That downstream call ends.
- The activity returns only the destination hostname. It discards the full URL before returning to Duroxide.
- The orchestration records an interaction and an absolute deadline, then exposes a waiting status.
- `dequeueEvent` races `scheduleTimer`. The generator yields; no activity waits on a human or a worker-local callback.
- A second session can use the same runtime while the first session waits.
- The test driver simulates the external site with `completeExternalStep()` on the mock fixture.
- The user answer is a separate `retry` queue message. It does not change the mock server's authorization state.
- The replacement activity receives that answer and retries the original read-only tool.
- The session returns its answer and tool result, a bounded error code, or a local timeout/cancellation result.

## Tests and evidence

- **Normal answer:** another session runs while the elicitation session waits. Retry then produces the report.
- **Worker restart:** kill the worker with `SIGKILL`, enqueue Retry with no worker running, then start a replacement on the same SQLite file.
- **Replay check:** the replacement runs only the resume activity. The first completed MCP activity is not called again.
- **Duplicate answer:** two queued Retry messages produce only one resumed tool call.
- **Timeout:** no answer produces `timed-out` without another MCP call.
- **Offline expiry:** restart after the original deadline with a late answer. The session times out without extending the deadline.
- **Cancellation:** Cancel ends the local wait without another tool call.
- **Still not ready:** Retry without the simulated external authorization returns `still-needs-user`.
- **Invalid answers:** wrong interaction IDs, unknown actions, malformed JSON, and null payloads are ignored without resuming or extending the deadline.
- **Failures:** initial/resume MCP failures and malformed/rejected URLs produce bounded terminal error results and an error status.
- **Data boundary:** every scenario checks observed waiting/terminal status, history, KV values, captured child stderr, and owned SQLite/WAL files for fixture markers.
- The waiting projection is checked as well as the final status. A later status update cannot hide an earlier observed URL leak.
- These checks detect the fixture markers and URL prefix. They are not a general secret-detection system.

## Validation

- Run the commands above to reproduce the assertions. The normal SDK unit-test jobs include the spike on Linux and Windows.
- The [PR checks](https://github.com/edelauna/PilotSwarm/pull/61/checks) record CI results for each commit.
- Install from the repository root. This repository-only spike uses the lockfile's workspace dependency installation; it is not a published package.

## Limits

- This is a new isolated orchestration, `spike::user-controlled-elicitation` version `1.0.0`.
- Each scenario uses a temporary SQLite file at `<system-temp>/simple-elicitation-<random>/session.db`.
- The harness kills only its own children and waits for their exit before deleting the temporary database. This also releases Windows file locks.
- The driver uses privileged local queue access. Owner/actor authentication, revisions, MCP elicitation-ID binding, and HTTP admission are not implemented here.
- Retry and Cancel are the only answer values. The interaction ID is the orchestration instance ID, and each run accepts only one answer.
- The mock emits one URL and the read-only tool takes empty arguments. Multiple elicitations and preservation of arbitrary tool arguments are not tested.
- The loopback MCP endpoint is an activity input and appears in history. It contains no credentials; the external elicitation URL is discarded.
- A repeated URL-required response ends this small scenario as `still-needs-user`. Creating the next production card is later work.
- The mock tool is read-only. Kills occur after the wait is committed, not during initial/resume activity execution.
- An uncommitted activity can run again after a crash. These tests make no exactly-once claim for external mutations.
- Exact deadline ties, queued prompts, missing-link UI, unauthorized requests, and live callback recovery remain untested.
- No UI, URL registry, host-policy configuration, production session integration, or live `elicitation/create` callback recovery is implemented. The CLI extension tests isolated Copilot continuation on explicit Retry.
- The design note in the PR body describes the proposed feature. This spike proves only the durable wait and resume behavior listed above.
