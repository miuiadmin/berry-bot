import { afterEach, describe, expect, it, vi } from 'vitest';
import { AcpSdkBackend } from './AcpSdkBackend';
import { TURN_STALL_CHECK_MS, TURN_STALL_FIRST_NOTICE_MS, TURN_STALL_MAX_NOTICES, TURN_STALL_REPEAT_MS, TurnStallWatch } from './turnStall';

vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

describe('TurnStallWatch', () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it('is silent until the first notice is due, then speaks again every repeat, each time with the silence so far', () => {
        vi.useFakeTimers();
        const said: number[] = [];
        const watch = new TurnStallWatch((silentMs) => said.push(silentMs), { firstNoticeMs: 3_000, repeatMs: 5_000, checkMs: 1_000 });
        watch.start();
        vi.advanceTimersByTime(2_999);
        expect(said).toEqual([]);
        vi.advanceTimersByTime(1_000);
        expect(said).toEqual([3_000]);
        vi.advanceTimersByTime(3_000);
        expect(said).toEqual([3_000]);
        vi.advanceTimersByTime(1_001);
        expect(said).toEqual([3_000, 8_000]);
        vi.advanceTimersByTime(5_000);
        expect(said).toEqual([3_000, 8_000, 13_000]);
    });

    it('counts from the last thing the agent sent, and stops when told to', () => {
        vi.useFakeTimers();
        const said: number[] = [];
        const watch = new TurnStallWatch((silentMs) => said.push(silentMs), { firstNoticeMs: 3_000, repeatMs: 5_000, checkMs: 1_000 });
        watch.start();
        vi.advanceTimersByTime(2_500);
        watch.activity();
        // Five seconds since the request, two and a half since the agent last said something: not due yet.
        vi.advanceTimersByTime(2_500);
        expect(said).toEqual([]);
        vi.advanceTimersByTime(1_000);
        expect(said).toEqual([3_500]);
        watch.stop();
        vi.advanceTimersByTime(60_000);
        expect(said).toEqual([3_500]);
    });

    it('keeps the turn going when a notice cannot be shown, and says nothing before it is started', () => {
        vi.useFakeTimers();
        const said = vi.fn(() => { throw new Error('socket closed'); });
        const watch = new TurnStallWatch(said, { firstNoticeMs: 1_000, repeatMs: 1_000, checkMs: 500 });
        // Not started: the agent's words are remembered, nothing is measured.
        watch.activity();
        vi.advanceTimersByTime(60_000);
        expect(said).not.toHaveBeenCalled();
        watch.start();
        vi.advanceTimersByTime(1_000);
        expect(said).toHaveBeenCalledTimes(1);
        // One that could not be shown does not end the watch: the next is still on its way.
        vi.advanceTimersByTime(1_000);
        expect(said).toHaveBeenCalledTimes(2);
    });

    it('speaks of a turn\'s silences six times at most, the sixth saying it is the last; after the first, a new silence is a repeat\'s worth', () => {
        vi.useFakeTimers();
        const said: Array<[number, boolean]> = [];
        const watch = new TurnStallWatch((silentMs, last) => { said.push([silentMs, last]); }, { firstNoticeMs: 3_000, repeatMs: 1_000, checkMs: 250 });
        watch.start();
        vi.advanceTimersByTime(2_750);
        expect(said).toHaveLength(0);
        vi.advanceTimersByTime(500);
        expect(said).toHaveLength(1);
        // The agent speaks: the silence that follows is counted from there — and is worth a repeat, not a first.
        watch.activity();
        vi.advanceTimersByTime(750);
        expect(said).toHaveLength(1);
        vi.advanceTimersByTime(500);
        expect(said).toHaveLength(2);
        // Then quiet for the rest of the turn: a turn left open for hours must not fill the chat with the same line.
        for (let second = 0; second < 30; second += 1) vi.advanceTimersByTime(1_000);
        expect(said).toHaveLength(TURN_STALL_MAX_NOTICES);
        expect(said.map(([, last]) => last)).toEqual([false, false, false, false, false, true]);
        watch.activity();
        vi.advanceTimersByTime(5_000);
        expect(said).toHaveLength(TURN_STALL_MAX_NOTICES);
        watch.stop();
    });

    it('spaces the notices minutes apart: three first, then every five, measured four times a minute', () => {
        expect(TURN_STALL_FIRST_NOTICE_MS).toBe(3 * 60_000);
        expect(TURN_STALL_REPEAT_MS).toBe(5 * 60_000);
        expect(TURN_STALL_CHECK_MS).toBe(15_000);
    });
    it('holds while the agent waits on the person, and counts the silence again from the release', () => {
        vi.useFakeTimers();
        const said: number[] = [];
        const watch = new TurnStallWatch((silentMs) => said.push(silentMs), { firstNoticeMs: 1_000, repeatMs: 1_000, checkMs: 250 });
        watch.start();
        vi.advanceTimersByTime(500);
        const release = watch.hold();
        // Somebody reading a question card for minutes is not the agent gone quiet.
        vi.advanceTimersByTime(60_000);
        expect(said).toEqual([]);
        release();
        release(); // idempotent
        vi.advanceTimersByTime(100);
        expect(said).toEqual([]);
        vi.advanceTimersByTime(1_200);
        expect(said).toEqual([1_000]);
        watch.stop();
    });

    it('keeps the hold until the last of nested waits is released', () => {
        vi.useFakeTimers();
        const said: number[] = [];
        const watch = new TurnStallWatch((silentMs) => said.push(silentMs), { firstNoticeMs: 1_000, repeatMs: 1_000, checkMs: 250 });
        watch.start();
        const first = watch.hold();
        const second = watch.hold();
        vi.advanceTimersByTime(10_000);
        expect(said).toEqual([]);
        first();
        vi.advanceTimersByTime(10_000);
        expect(said).toEqual([]);
        second();
        vi.advanceTimersByTime(1_250);
        expect(said).toHaveLength(1);
        watch.stop();
    });

    it('holds a watch that has not started yet without throwing or speaking on release', () => {
        vi.useFakeTimers();
        const said = vi.fn();
        const watch = new TurnStallWatch(said, { firstNoticeMs: 1_000, repeatMs: 1_000, checkMs: 250 });
        const release = watch.hold();
        vi.advanceTimersByTime(10_000);
        release();
        vi.advanceTimersByTime(10_000);
        expect(said).not.toHaveBeenCalled();
    });

});

describe('AcpSdkBackend stall notices', () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    function backendWithUnansweredPrompt() {
        const backend = new AcpSdkBackend({ command: 'fake-acp', flavor: 'dsh', silentWatchdogMs: 0, toolCallLifetimeStore: null });
        let answer!: (value: unknown) => void;
        (backend as unknown as { transport: unknown }).transport = {
            isAlive: () => true,
            probeLiveness: async () => ({ alive: true }),
            close: async () => true,
            sendNotification: vi.fn(),
            sendRequestWithDispatch: () => ({
                dispatched: Promise.resolve(),
                completed: new Promise((resolve) => { answer = resolve; })
            })
        };
        const say = (update: Record<string, unknown>) =>
            (backend as unknown as { handleNotification: (method: string, params: unknown) => void })
                .handleNotification('session/update', { sessionId: 'sess-1', update });
        return { backend, answer: () => answer({ stopReason: 'end_turn' }), say };
    }

    /** Starts a prompt that is never answered, and lets it get as far as the request being on its way. */
    async function sentPrompt(): Promise<{ backend: AcpSdkBackend; onStall: ReturnType<typeof vi.fn>; sentAt: number; answer: () => void; say: (update: Record<string, unknown>) => void; run: Promise<boolean> }> {
        const { backend, answer, say } = backendWithUnansweredPrompt();
        const onStall = vi.fn();
        let sentAt = 0;
        const run = backend.prompt('sess-1', [{ type: 'text', text: 'work' }], () => {}, {
            timing: { onSent: () => { sentAt = Date.now(); }, onStall }
        });
        // The pre-send drain (at most 1.2 s), then the request goes out: the silence is counted from there.
        await vi.advanceTimersByTimeAsync(2_000);
        expect(sentAt).toBeGreaterThan(0);
        return { backend, onStall, sentAt, answer, say, run };
    }

    /** Advances the clock to `ms` after the request was sent. */
    async function advanceTo(sentAt: number, ms: number): Promise<void> {
        const left = sentAt + ms - Date.now();
        if (left > 0) await vi.advanceTimersByTimeAsync(left);
    }

    /** Answers the prompt and lets the turn's own drain run out. */
    async function finish(run: Promise<boolean>, answer: () => void): Promise<void> {
        answer();
        const settled = run.then(() => true, () => false);
        for (let i = 0; i < 20; i += 1) await vi.advanceTimersByTimeAsync(5_000);
        await expect(settled).resolves.toBe(true);
    }

    it('says, three minutes in and then every five, while the agent answers nothing and sends nothing', async () => {
        vi.useFakeTimers();
        const { onStall, sentAt, answer, run } = await sentPrompt();

        await advanceTo(sentAt, TURN_STALL_FIRST_NOTICE_MS - TURN_STALL_CHECK_MS - 1);
        expect(onStall).not.toHaveBeenCalled();
        await advanceTo(sentAt, TURN_STALL_FIRST_NOTICE_MS + TURN_STALL_CHECK_MS);
        expect(onStall).toHaveBeenCalledTimes(1);
        expect(onStall.mock.calls[0]![0]).toBeGreaterThanOrEqual(TURN_STALL_FIRST_NOTICE_MS);

        await advanceTo(sentAt, TURN_STALL_FIRST_NOTICE_MS + TURN_STALL_REPEAT_MS - TURN_STALL_CHECK_MS - 1);
        expect(onStall).toHaveBeenCalledTimes(1);
        await advanceTo(sentAt, TURN_STALL_FIRST_NOTICE_MS + TURN_STALL_REPEAT_MS + TURN_STALL_CHECK_MS);
        expect(onStall).toHaveBeenCalledTimes(2);
        expect(onStall.mock.calls[1]![0]).toBeGreaterThanOrEqual(TURN_STALL_FIRST_NOTICE_MS + TURN_STALL_REPEAT_MS);

        // Answered: the turn ends on its own, and nothing more is said of it.
        await finish(run, answer);
        const saidByTheEnd = onStall.mock.calls.length;
        await vi.advanceTimersByTimeAsync(3 * TURN_STALL_REPEAT_MS);
        expect(onStall).toHaveBeenCalledTimes(saidByTheEnd);
    });

    it('counts from whatever the agent sent last, whatever kind of update it is', async () => {
        vi.useFakeTimers();
        const { onStall, sentAt, answer, say, run } = await sentPrompt();

        // Two minutes of work shown, then nothing: the notice is two minutes later than it would have been.
        await advanceTo(sentAt, 2 * 60_000);
        say({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '' } });
        await advanceTo(sentAt, 4 * 60_000 + TURN_STALL_CHECK_MS);
        expect(onStall).not.toHaveBeenCalled();
        await advanceTo(sentAt, 5 * 60_000 + TURN_STALL_CHECK_MS);
        expect(onStall).toHaveBeenCalledTimes(1);
        // Four minutes since the request, three since the agent's last word.
        expect(onStall.mock.calls[0]![0]).toBeLessThan(4 * 60_000);

        // The agent speaks again — bookkeeping is as good as speech: the next silence is counted from there.
        say({ sessionUpdate: 'usage_update' });
        await advanceTo(sentAt, 5 * 60_000 + TURN_STALL_REPEAT_MS);
        expect(onStall).toHaveBeenCalledTimes(1);

        await finish(run, answer);
    });

    it('stays quiet while the agent waits on the person, and counts the silence again from the release', async () => {
        vi.useFakeTimers();
        const { backend, onStall, sentAt, answer, run } = await sentPrompt();

        await advanceTo(sentAt, 2 * 60_000);
        const release = backend.beginUserWait();
        // The person takes ten minutes to answer a question card: no stall notice while the wait is held.
        await advanceTo(sentAt, 10 * 60_000);
        expect(onStall).not.toHaveBeenCalled();

        release();
        await advanceTo(sentAt, 10 * 60_000 + TURN_STALL_FIRST_NOTICE_MS - TURN_STALL_CHECK_MS - 1);
        expect(onStall).not.toHaveBeenCalled();
        await advanceTo(sentAt, 10 * 60_000 + TURN_STALL_FIRST_NOTICE_MS + TURN_STALL_CHECK_MS);
        expect(onStall).toHaveBeenCalledTimes(1);

        await finish(run, answer);
    });

    it('says nothing for a prompt that is not sent', async () => {
        vi.useFakeTimers();
        const { backend } = backendWithUnansweredPrompt();
        const onStall = vi.fn();
        const run = backend.prompt('sess-1', [{ type: 'text', text: 'work' }], () => {}, { shouldSend: () => false, timing: { onStall } });
        await vi.advanceTimersByTimeAsync(2_000);
        await expect(run).resolves.toBe(false);
        await vi.advanceTimersByTimeAsync(3 * TURN_STALL_FIRST_NOTICE_MS);
        expect(onStall).not.toHaveBeenCalled();
    });
});
