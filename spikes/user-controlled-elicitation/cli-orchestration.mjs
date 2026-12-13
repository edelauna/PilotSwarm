// Separate experiment: preserve the existing direct-MCP orchestration and its histories.
export const NAME = 'spike::cli-owned-elicitation';
export const VERSION = '1.0.0';
export const ANSWERS = 'user-answers';

export function* cliOwnedElicitation_1_0_0(ctx, input) {
    const attempt = yield ctx.scheduleActivityTyped('spike-cli-request', input);
    if (attempt.kind !== 'waiting') return attempt;
    const startedAt = yield ctx.utcNow();
    const interaction = {
        id: ctx.instanceId, sessionId: attempt.sessionId,
        hostname: attempt.hostname, deadline: startedAt + input.timeoutMs,
    };
    ctx.setValue('interaction', JSON.stringify(interaction));
    ctx.setCustomStatus(JSON.stringify({ phase: 'waiting', ...interaction }));
    while (true) {
        const now = yield ctx.utcNow();
        if (now >= interaction.deadline) break;
        const event = yield ctx.race(ctx.dequeueEvent(ANSWERS), ctx.scheduleTimer(interaction.deadline - now));
        const receivedAt = yield ctx.utcNow();
        if (receivedAt >= interaction.deadline || event.index === 1) break;
        let answer;
        try { answer = JSON.parse(event.value); } catch { continue; }
        if (answer?.interactionId !== interaction.id) continue;
        if (answer.action === 'cancel') {
            ctx.setCustomStatus(JSON.stringify({ phase: 'cancelled', ...interaction }));
            return { status: 'cancelled', ...interaction };
        }
        if (answer.action !== 'retry') continue;
        ctx.setCustomStatus(JSON.stringify({ phase: 'resuming', ...interaction }));
        const resumed = yield ctx.scheduleActivityTyped('spike-cli-resume', { ...input, sessionId: interaction.sessionId });
        ctx.setCustomStatus(JSON.stringify({ phase: resumed.kind, ...interaction }));
        return { status: resumed.kind, ...interaction, result: resumed.text ?? null };
    }
    ctx.setCustomStatus(JSON.stringify({ phase: 'timed-out', ...interaction }));
    return { status: 'timed-out', ...interaction };
}
