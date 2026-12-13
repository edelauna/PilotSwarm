// A new, isolated orchestration. No production registry or older spike is changed.
export const NAME = 'spike::user-controlled-elicitation';
export const VERSION = '1.0.0';
export const ANSWERS = 'user-answers';

export function* userControlledElicitation_1_0_0(ctx, input) {
    const request = yield ctx.scheduleActivityTyped('spike-request-tool', { serverUrl: input.serverUrl });
    if (request.kind === 'result') return { status: 'completed', result: request.text };
    if (request.kind === 'error') {
        ctx.setCustomStatus(JSON.stringify({ phase: 'error', code: request.code }));
        return { status: 'error', code: request.code };
    }

    // utcNow is a durable operation. Replay returns the original time.
    const startedAt = yield ctx.utcNow();
    const deadline = startedAt + input.timeoutMs;
    const interaction = { id: ctx.instanceId, hostname: request.hostname, deadline };
    ctx.setValue('interaction', JSON.stringify(interaction));
    ctx.setCustomStatus(JSON.stringify({ phase: 'waiting', ...interaction }));

    while (true) {
        const now = yield ctx.utcNow();
        if (now >= deadline) break;

        // These are durable tasks, not a Promise that occupies an activity worker.
        const winner = yield ctx.race(
            ctx.dequeueEvent(ANSWERS),
            ctx.scheduleTimer(deadline - now),
        );
        const receivedAt = yield ctx.utcNow();
        if (receivedAt >= deadline || winner.index === 1) break;

        let answer;
        try { answer = JSON.parse(winner.value); }
        catch { continue; }
        if (!answer || typeof answer !== 'object') continue;
        if (answer.interactionId !== interaction.id) continue;
        if (answer.action === 'cancel') {
            ctx.setCustomStatus(JSON.stringify({ phase: 'cancelled', ...interaction }));
            return { status: 'cancelled', deadline };
        }
        if (answer.action !== 'retry') continue;

        // The answer permits a retry. It does not assert that authorization succeeded.
        ctx.setCustomStatus(JSON.stringify({ phase: 'resuming', ...interaction }));
        const resumed = yield ctx.scheduleActivityTyped('spike-resume-tool', {
            serverUrl: input.serverUrl, answer: answer.action,
        });
        if (resumed.kind === 'error') {
            ctx.setCustomStatus(JSON.stringify({ phase: 'error', ...interaction, code: resumed.code }));
            return { status: 'error', answer: answer.action, deadline, code: resumed.code };
        }
        const status = resumed.kind === 'result' ? 'answered' : 'still-needs-user';
        ctx.setCustomStatus(JSON.stringify({ phase: status, ...interaction }));
        return { status, answer: answer.action, deadline, result: resumed.text ?? null };
    }

    ctx.setCustomStatus(JSON.stringify({ phase: 'timed-out', ...interaction }));
    return { status: 'timed-out', deadline };
}
