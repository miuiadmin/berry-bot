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

export type TurnStallWatchOptions = {
    firstNoticeMs?: number;
    repeatMs?: number;
    checkMs?: number;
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
    private timer: ReturnType<typeof setInterval> | undefined;
    private readonly now: () => number;

    constructor(
        /** Receives how long the agent has been silent, in ms. */
        private readonly say: (silentMs: number) => void,
        private readonly opts: TurnStallWatchOptions = {}
    ) {
        this.now = opts.now ?? Date.now;
    }

    /** The agent said something. An arrow field: the backend keeps it and calls it unbound. */
    readonly activity = (): void => {
        this.lastActivityAt = this.now();
    };

    /** The request is on its way to the agent: the silence is counted from here. */
    start(): void {
        this.lastActivityAt = this.now();
        this.nextNoticeMs = this.opts.firstNoticeMs ?? TURN_STALL_FIRST_NOTICE_MS;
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
        const silentMs = this.now() - this.lastActivityAt;
        if (silentMs < this.nextNoticeMs) return;
        this.nextNoticeMs += this.opts.repeatMs ?? TURN_STALL_REPEAT_MS;
        try {
            this.say(silentMs);
        } catch (error) {
            // A notice that could not be shown must not take the turn down with it.
            logger.debug('[ACP] stall notice failed:', error instanceof Error ? error.message : String(error));
        }
    }
}
