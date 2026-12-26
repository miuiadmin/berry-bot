import { logger } from '@/ui/logger';

/**
 * How long a turn that is still open may hear nothing from the agent before that is said — then how often it is said
 * again while the silence goes on.
 *
 * An open turn is not a sign of life. On 2026-12-24 a DSH session spent hours in a turn whose tool call never came
 * back: the prompt had been taken, the process was answering heartbeats every 20 seconds, the hub had no error to
 * show — and the person looking at a spinning stop button could not tell a slow model from a dead connection.
 * Everything the system knew said "nothing is wrong"; what it did not say was that nothing was happening either.
 *
 * This watch covers a turn that stays open. It does not cover the other way a session looks broken — a turn that ends
 * after thinking or a tool call with no text reply at all, which the hub speaks to when it sees the turn end.
 *
 * Three minutes, because that is past any ordinary step and short of the time after which a person starts sending the
 * message again; every five after that, which is often enough to show the count is still running and rare enough not
 * to be a wall.
 */
export const TURN_STALL_FIRST_NOTICE_MS = 3 * 60_000;
export const TURN_STALL_REPEAT_MS = 5 * 60_000;
/** How often the silence is measured. */
export const TURN_STALL_CHECK_MS = 15_000;
/**
 * How many times the silences of one turn are spoken of: the first after `TURN_STALL_FIRST_NOTICE_MS`, then one every
 * `TURN_STALL_REPEAT_MS`, and then the watch is quiet for the rest of the turn. A turn left open for hours on a tool
 * call must not fill the chat with the same line; the last notice says that it is the last.
 */
export const TURN_STALL_MAX_NOTICES = 6;

export type TurnStallWatchOptions = {
    firstNoticeMs?: number;
    repeatMs?: number;
    checkMs?: number;
    maxNotices?: number;
    now?: () => number;
};

/**
 * Says how long a turn has gone without a word from the agent, while the turn is still open. It decides nothing: a
 * long silence may be a model still at work on a large context or a tool that runs for minutes, and it is not for this
 * watch to cut a turn short. It only makes the silence visible, in the words of the agent's own name.
 */
export class TurnStallWatch {
    private lastActivityAt = 0;
    private nextNoticeMs = 0;
    private said = 0;
    private holds = 0;
    private timer: ReturnType<typeof setInterval> | undefined;
    private readonly now: () => number;

    constructor(
        /** Receives how long the agent has been silent, in ms, and whether this is the last time it is said. */
        private readonly say: (silentMs: number, last: boolean) => void,
        private readonly opts: TurnStallWatchOptions = {}
    ) {
        this.now = opts.now ?? Date.now;
    }

    /** The agent said something. An arrow field: the backend keeps it and calls it unbound. */
    readonly activity = (): void => {
        this.lastActivityAt = this.now();
        // The silence is counted from here again. Once one notice has been said in this turn, the next silence is
        // worth a repeat, not a first: three minutes is news at the start of a turn, not after it has gone quiet before.
        if (this.said > 0) this.nextNoticeMs = this.opts.repeatMs ?? TURN_STALL_REPEAT_MS;
    };

    /**
     * The agent is waiting on the person — a question card, a permission decision: silence while somebody reads is
     * not the agent stuck. Pauses the notices until the returned release is called (idempotent; nested holds count),
     * and resumes the silence count from the moment it is released. An arrow field so any holder can keep it unbound.
     */
    readonly hold = (): (() => void) => {
        this.holds += 1;
        this.activity();
        let released = false;
        return () => {
            if (released) return;
            released = true;
            this.holds = Math.max(0, this.holds - 1);
            if (this.holds === 0) this.activity();
        };
    };

    /** The request is on its way to the agent: the silence is counted from here. */
    start(): void {
        this.lastActivityAt = this.now();
        this.nextNoticeMs = this.opts.firstNoticeMs ?? TURN_STALL_FIRST_NOTICE_MS;
        this.said = 0;
        this.stop();
        this.timer = setInterval(() => this.check(), this.opts.checkMs ?? TURN_STALL_CHECK_MS);
        this.timer.unref?.();
    }

    /** The turn is over, or the request settled: nothing more is said. */
    stop(): void {
        clearInterval(this.timer);
        this.timer = undefined;
    }

    private check(): void {
        if (this.holds > 0) return;
        const silentMs = this.now() - this.lastActivityAt;
        if (silentMs < this.nextNoticeMs) return;
        const max = this.opts.maxNotices ?? TURN_STALL_MAX_NOTICES;
        if (this.said >= max) return;
        this.said += 1;
        this.nextNoticeMs += this.opts.repeatMs ?? TURN_STALL_REPEAT_MS;
        try {
            this.say(silentMs, this.said >= max);
        } catch (error) {
            // A notice that could not be shown must not take the turn down with it.
            logger.debug('[ACP] stall notice failed:', error instanceof Error ? error.message : String(error));
        }
    }
}
