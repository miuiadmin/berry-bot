import { isAcpIndeterminateError, isAcpNotDispatchedError } from '@/agent/backends/acp/AcpStdioTransport';
import type { CollectedQueueBatch, MessageQueue2 } from '@/utils/MessageQueue2';

/**
 * One send of one batch of prompts to an agent, and what became of it.
 *
 * The rule every remote launcher follows, written once:
 *
 * 1. the prompt is written down (`DispatchJournal`) before any byte goes out, and a prompt that cannot be written down
 *    does not go out;
 * 2. the prompt counts as taken — the batch is committed, the hub's "consumed" goes out — when the agent shows it has
 *    the prompt, and not before: not when it left the queue, not when the pipe took the request;
 * 3. a send that did not end in the agent having the prompt is one of three things, and each has one answer
 *    (`PromptSendOutcome`, settled by `PromptSendSettler`).
 *
 * Before this each launcher chose its own moment for 2 — at dequeue (the prompt was "consumed" before it was built),
 * before the send, at the write to stdin — and most had no answer at all for 3 beyond a line in the log.
 */

/**
 * What a `session/prompt` that threw means for the prompt, read off what the agent showed of it and the transport's
 * own markers:
 *
 * - `taken` — the agent has the prompt: it showed it working on it, or it answered for the turn. The turn may still have
 *   ended badly; that is the agent's answer to a prompt it had, and the launcher reports it as a failed turn.
 * - `not-sent` — nothing reached the agent: stopped on the way, the record that has to be written first could not be,
 *   or the transport was already closed when the request was made. Nothing to account for; the prompt is given back.
 * - `unknown` — the request was written toward the agent and the line failed before any sign of the prompt. It may have
 *   read it. Never sent again on a guess: the hub is told, and the agent's own record decides
 *   (`deliveryEvidence.ts`).
 * - `failed` — the agent answered the request with an error and showed no sign of the prompt. It had the request, so
 *   the prompt is accounted for like a taken one, and the error is reported.
 */
export type PromptSendOutcome = 'taken' | 'not-sent' | 'unknown' | 'failed';

/** What the journal is to hold for the prompt — the launcher's own form of it (see `ApiSessionClient.notePromptWritten`). */
export type PromptDeliveryRecord = {
    text?: string;
    nativeId?: string;
    asSent?: readonly string[];
    mayRewrite?: boolean;
};

type ApiSessionClientLike = {
    notePromptWritten(localIds: readonly string[], text?: string, nativeId?: string, asSent?: readonly string[], mayRewrite?: boolean): boolean;
    notePromptHeld(localIds: readonly string[]): void;
    emitSteerIndeterminate(localIds: string[]): void;
};

export type PromptDeliveryDeps = {
    readonly client: Pick<ApiSessionClientLike, 'notePromptWritten' | 'notePromptHeld' | 'emitSteerIndeterminate'>;
    readonly queue: Pick<MessageQueue2<unknown>, 'isClosed' | 'commitBatch' | 'markBatchDispatched' | 'finishBatchDispatch' | 'releaseBatch' | 'unshiftBatch' | 'settleBatchIndeterminate'>;
    readonly batch: Pick<CollectedQueueBatch<unknown>, 'items' | 'mode' | 'isolate'>;
    readonly record?: PromptDeliveryRecord;
    /** For `timing.onStall`: the agent has sent nothing for this long while the prompt is unanswered (`PromptSendSettler.noteStalled`); `last` when it is the last time this silence is spoken of. */
    readonly onStall?: (silentMs: number, last?: boolean) => void;
};

/** Where a prompt that never reached the agent is given back to. */
export type PromptHandBack = 'queue' | 'hub';

const localIdsOf = (batch: Pick<CollectedQueueBatch<unknown>, 'items'>): string[] =>
    batch.items.flatMap((item) => (item.localId ? [item.localId] : []));

export class PromptDelivery {
    readonly localIds: string[];
    /** The journal record could not be made, so `shouldSend` said no. */
    recordFailed = false;
    private written = false;
    private sent = false;
    private taken = false;
    private settled = false;
    private handed: PromptHandBack | null = null;

    constructor(private readonly deps: PromptDeliveryDeps) {
        this.localIds = localIdsOf(deps.batch);
    }

    /**
     * For `shouldSend` — the last gate before the bytes go out. Writes the journal record; `false` when it could not be
     * made, and then the prompt must not go out: a send nothing was written down about is a send no later process can
     * account for.
     *
     * With the record made, the batch is marked dispatched: from here until it settles, a cancel or a verification of
     * one of its prompts is answered "in flight", never "not here".
     *
     * An arrow field, as are `noteSent` and `noteTaken`: these are handed to the backend as `shouldSend` and
     * `timing`, which calls them unbound.
     */
    shouldSend = (): boolean => {
        const record = this.deps.record;
        if (!this.deps.client.notePromptWritten(this.localIds, record?.text, record?.nativeId, record?.asSent, record?.mayRewrite)) {
            this.recordFailed = true;
            return false;
        }
        this.written = true;
        this.deps.queue.markBatchDispatched(this.deps.batch);
        return true;
    };

    /** For `timing.onSent`: the agent's stdin took the request. */
    noteSent = (): void => {
        this.sent = true;
    };

    /** What `AcpSdkBackend.prompt` takes for this send: `shouldSend` and `timing`. */
    get promptOptions(): { shouldSend: () => boolean; timing: { onSent: () => void; onTaken: () => void; onStall?: (silentMs: number, last?: boolean) => void } } {
        const onStall = this.deps.onStall;
        return {
            shouldSend: this.shouldSend,
            timing: { onSent: this.noteSent, onTaken: this.noteTaken, ...(onStall ? { onStall } : {}) }
        };
    }

    /**
     * For `timing.onTaken`, and for a `prompt()` that resolved (a test double may never call the hook): the agent has
     * the prompt. The first time, the batch is committed — which is where the hub's "consumed" goes out.
     */
    noteTaken = (): boolean => {
        if (this.taken) return false;
        this.taken = true;
        this.settled = true;
        this.deps.queue.commitBatch(this.deps.batch);
        return true;
    };

    get isSent(): boolean {
        return this.sent;
    }

    get isTaken(): boolean {
        return this.taken;
    }

    /** The batch has left the launcher's hands: committed, given back, or held. */
    get isSettled(): boolean {
        return this.settled;
    }

    /** Whether a prompt given back can wait in the launcher's own queue — false once that queue is closed. */
    get waitsInQueue(): boolean {
        return !this.deps.queue.isClosed();
    }

    /** What a rejected `prompt()` means (`PromptSendOutcome`). */
    outcomeOf(error: unknown): PromptSendOutcome {
        if (this.taken) return 'taken';
        if (isAcpNotDispatchedError(error)) return 'not-sent';
        if (isAcpIndeterminateError(error)) return 'unknown';
        // Past a write, an error the transport does not call its own is the agent's answer to the request.
        if (this.sent) return 'failed';
        // Between the record and the write's own signal. The request may be on its way and the failure be in the
        // launcher's own bookkeeping (`onSent`): nothing here proves the agent never read it.
        if (this.written) return 'unknown';
        return 'not-sent';
    }

    /**
     * `not-sent`: what was written down as "about to go out" is no longer so (`DispatchJournal.received` — a process
     * that starts after a crash then runs the prompt, rather than looking for it in the agent's record), and the batch
     * is given back.
     *
     * - `'queue'`: back at the head of the launcher's own queue, its prompts' ids intact, to be sent again by the
     *   launcher when it is ready — unless the queue has been closed under it, which cannot take anything back, and
     *   then as `'hub'`;
     * - `'hub'`: let go of, so the hub — which still holds the rows as waiting — hands them over again.
     */
    handBack(to: PromptHandBack): void {
        if (this.settled) return;
        this.settled = true;
        if (this.written) this.deps.client.notePromptHeld(this.localIds);
        this.deps.queue.finishBatchDispatch(this.deps.batch, false);
        if (to === 'queue' && !this.deps.queue.isClosed()) {
            this.handed = 'queue';
            this.deps.queue.unshiftBatch(this.deps.batch);
        } else {
            this.handed = 'hub';
            this.deps.queue.releaseBatch(this.deps.batch);
        }
    }

    /** Where a prompt given back went (`handBack`), for a launcher that keeps its own account of the batch; `null` until then. */
    get givenBackTo(): PromptHandBack | null {
        return this.handed;
    }

    /**
     * The prompt is to be sent again on a fresh agent, by a new `PromptDelivery`: what was written down as "about to
     * go out" is no longer so (`DispatchJournal.received`), and the dispatch fence is lifted for the new send. The
     * batch stays in flight — it is still this launcher's, and a verification of one of its prompts is answered "held".
     */
    noteRetrying(): void {
        if (this.written) this.deps.client.notePromptHeld(this.localIds);
        this.deps.queue.finishBatchDispatch(this.deps.batch, false);
    }

    /**
     * `unknown`: the prompts are kept as indeterminate — out of the queue, run again by no one — and the hub is told,
     * so it asks rather than assumes (`verify-delivery`; the agent's own record answers where one can be read).
     *
     * Until the hub has heard it, it still holds the rows as waiting and may replay one. That replay meets the client's
     * duplicate filter (nothing was reported as dropped) and this queue's answer of `unknown`, and is refused with the
     * outcome said again (`ApiSessionClient.handleIncomingMessage`) — never taken as the delivery. A person's explicit
     * retry is another matter: `guardPromptIds` lets it through.
     */
    markIndeterminate(): void {
        if (this.settled) return;
        this.settled = true;
        if (this.localIds.length === 0) return;
        this.deps.queue.settleBatchIndeterminate(this.deps.batch);
        this.deps.client.emitSteerIndeterminate(this.localIds);
    }
}

/**
 * Wire the two answers a launcher that reports an `unknown` send (`PromptDelivery.markIndeterminate`) owes the client:
 * a person's explicit retry of such a prompt releases the queue's guard on its id, and an id still in use is never
 * reused by accident (`MessageQueue2.canReuseLocalId`). A launcher whose steers hold ids of their own passes what
 * releases those (`alsoRelease`, as `releaseIndeterminateReservation` for one).
 */
export function guardPromptIds(
    session: { onRetryQueuedMessage(callback: (localId: string) => boolean | Promise<boolean>): void; onBeforeReuseLocalId(callback: (localId: string) => boolean | Promise<boolean>): void },
    queue: Pick<MessageQueue2<unknown>, 'releaseIndeterminateBatchLocalId' | 'canReuseLocalId'>,
    alsoRelease?: (localId: string) => boolean,
): void {
    session.onRetryQueuedMessage((localId) => (alsoRelease?.(localId) ?? false) || queue.releaseIndeterminateBatchLocalId(localId));
    session.onBeforeReuseLocalId((localId) => queue.canReuseLocalId(localId));
}

/**
 * What a launcher does with a send that did not end in the agent having the prompt. One per launcher.
 *
 * - `'turn-failed'` — the agent had the request (`taken` or `failed`): the batch is committed, and the launcher reports
 *   the error as the turn's own, exactly as it reports a turn that broke off half way;
 * - `'given-back'` — nothing reached the agent (`not-sent`): the batch is back in the launcher's queue (to the hub when
 *   the launcher is exiting or its queue is closed), to be sent again after a wait (`promptRetryDelayMs`); the launcher
 *   goes on to its next batch, and says nothing about a failed turn, because no turn began;
 * - `'held'` — the outcome is `unknown`: the batch is kept as indeterminate and the hub is told;
 * - `'again'` (`settleRejectedAfterRespawn` only) — nothing reached the agent and a fresh one is up: the batch is still
 *   the launcher's to send, at once, by a new `PromptDelivery` for it.
 *
 * A launcher that is exiting passes no `signal`: it gets no respawn, no wait, and a `not-sent` prompt is given back to
 * the hub.
 *
 * The wait before a prompt goes again is held inside these calls, cut short by `signal`, unless the call says
 * `{ wait: false }` — for a launcher that holds something for the turn which a wait must not keep held (OpenCode's
 * runtime fence, DSH's reservation). Such a launcher calls `awaitRetry` where a wait is harmless.
 *
 * What is said is said once a minute per kind (`PROMPT_NOTICE_INTERVAL_MS`): a dead agent or a full disk is cleared by a
 * person, who does not need telling six times a minute.
 */
export type PromptSendSettlement = 'turn-failed' | 'given-back' | 'held';

/** How long one kind of notice stays said. */
export const PROMPT_NOTICE_INTERVAL_MS = 60_000;

/**
 * How long to wait after a prompt that never reached the agent before it is sent again: a second, doubling to a
 * minute. Without it a dead agent is asked again as fast as the launcher loops.
 */
export function promptRetryDelayMs(attempt: number): number {
    return Math.min(60_000, 1_000 * 2 ** Math.min(Math.max(attempt - 1, 0), 6));
}

/** That wait, ended early by an abort — never a retry that begins on a signal already aborted. */
export function waitBeforePromptRetry(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
        if (signal?.aborted) {
            resolve();
            return;
        }
        const done = () => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', done);
            resolve();
        };
        const timer = setTimeout(done, ms);
        signal?.addEventListener('abort', done, { once: true });
    });
}

export const PROMPT_NOT_RECORDED_NOTICE = 'The message could not be written down before sending (is the disk full or read-only?), so it was not sent. It stays queued and is sent as soon as that can be written.';
export const promptNotSentNotice = (agent: string, reason: string): string =>
    `${agent} could not be reached, so the message was not sent. It stays queued and is sent again automatically. (${reason})`;
export const promptOutcomeUnknownNotice = (agent: string): string =>
    `The connection to ${agent} failed before it showed whether it received the message, so the message is not being sent again on a guess. `
    + 'Whether it arrived is being verified; it is sent again only if it is found never to have arrived.';
/**
 * Said while the turn is still open and the agent has sent nothing for a while. What is known, in the order a person
 * needs it: how long, that the turn has not ended, what it can be, and what to do if it is not any of those.
 */
export const turnStalledNotice = (agent: string, silentMs: number, last = false): string => {
    const minutes = Math.max(1, Math.round(silentMs / 60_000));
    return `${agent} has sent nothing for ${minutes} minute${minutes === 1 ? '' : 's'} and the turn is still open. `
        + 'It may be waiting on the model or running a long tool call. '
        + 'If this goes on for far longer than usual, stop the turn and send the message again.'
        + (last ? ` This is the last time it is said until ${agent} sends something; the turn stays open until it is stopped.` : '');
};

// One silence is spoken of six times at most, here and on the hub (`TURN_STALL_MAX_NOTICES`, `hub/src/sync/turnNotices.ts`):
// a turn left open for hours must not fill the chat with the same line.

/** What may be said of a prompt, for the once-a-minute pacing: how a send ended, that its record could not be made, or that the turn went quiet. */
export type PromptNoticeKind = PromptSendOutcome | 'not-recorded' | 'stalled';

/** `{ wait: false }`: the caller holds something for the turn that the wait must not keep held, and calls `awaitRetry` itself. */
export type PromptSettleOptions = { wait?: boolean };

export class PromptSendSettler {
    private attempts = 0;
    private retryDelayMs = 0;
    private readonly saidAt = new Map<PromptNoticeKind, number>();
    /** The prompts whose send went again at once on a fresh agent and has not reported since. */
    private readonly awaitingRetry = new Set<string>();

    constructor(
        private readonly opts: {
            /** The agent's name as a person knows it, for the notices. */
            agent: string;
            /** Show a line to the user (a session event and a status line, by the launcher's own means). */
            say: (message: string) => void;
            now?: () => number;
            /** The wait before a prompt goes again; a launcher with its own wait (one its tests double) passes it. */
            wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
        },
    ) {}

    /**
     * For `timing.onStall` / `PromptDelivery` `onStall`: the turn is open and the agent has sent nothing for `silentMs`.
     * Paced like every other notice — the backend already spaces them minutes apart, the pacing only guards against two
     * prompts of one launcher speaking at once.
     */
    readonly onStall = (silentMs: number, last = false): void => {
        this.sayOnce('stalled', turnStalledNotice(this.opts.agent, silentMs, last));
    };

    /** A prompt reached the agent: the next failure of any kind is news again, and the next retry starts from a second. */
    noteDelivered(): void {
        this.attempts = 0;
        this.retryDelayMs = 0;
        this.saidAt.clear();
        this.awaitingRetry.clear();
    }

    /**
     * The wait owed for the last prompt given back, if any — for a launcher that settled with `{ wait: false }`.
     * Called where a wait is harmless; cut short by `signal`.
     */
    async awaitRetry(signal?: AbortSignal): Promise<void> {
        const ms = this.retryDelayMs;
        this.retryDelayMs = 0;
        if (ms > 0) await (this.opts.wait ?? waitBeforePromptRetry)(ms, signal);
    }

    /**
     * A launcher that settles a send its own way (DSH has the hub's reservation to undo first) says its notice
     * here, paced like the others.
     */
    say(kind: PromptNoticeKind, message: string): void {
        this.sayOnce(kind, message);
    }

    /** `prompt()` threw. Settles the batch; says what the outcome calls for. */
    async settleRejected(
        delivery: PromptDelivery,
        error: unknown,
        signal?: AbortSignal,
        options: PromptSettleOptions = {},
    ): Promise<PromptSendSettlement> {
        const outcome = delivery.outcomeOf(error);
        const reason = error instanceof Error ? error.message : String(error);
        if (outcome === 'taken' || outcome === 'failed') {
            delivery.noteTaken();
            return 'turn-failed';
        }
        if (outcome === 'unknown') {
            delivery.markIndeterminate();
            this.sayOnce('unknown', promptOutcomeUnknownNotice(this.opts.agent));
            return 'held';
        }
        const notice = delivery.recordFailed ? PROMPT_NOT_RECORDED_NOTICE
            : reason ? promptNotSentNotice(this.opts.agent, reason) : undefined;
        return this.finish(this.giveBack(delivery, notice, signal), signal, options);
    }

    /**
     * A prompt that was not sent — `prompt()` resolved `false` because `shouldSend` said no, or the launcher stopped
     * before the send (agy could not be started, its settings could not be applied). `notice` is what is said of it,
     * once a minute like every other such notice; the not-recorded notice stands in when the record was what failed.
     */
    async settleNotSent(delivery: PromptDelivery, signal?: AbortSignal, options: PromptSettleOptions = {}, notice?: string): Promise<PromptSendSettlement> {
        return this.finish(this.giveBack(delivery, delivery.recordFailed ? PROMPT_NOT_RECORDED_NOTICE : notice, signal), signal, options);
    }

    /**
     * `settleRejected`, for a launcher that brings its agent back up itself when its transport is gone (`respawn`; it
     * answers whether there is a fresh agent to send to). Such a send is `not-sent` or `unknown`, and on that backend
     * every later one would end the same way — so the agent is replaced whatever became of this prompt.
     *
     * What became of it is still decided by what the agent showed of it, never by the retry that used to follow a
     * respawn: a prompt the old agent may have read is held and reported (`'held'`), it is not sent twice. One it
     * provably never read goes again on the fresh agent — `'again'`: the launcher sends the same batch once more, with a
     * new `PromptDelivery` for that send.
     *
     * Not twice in a row. An agent that died at the very next prompt after being brought up is not brought up again
     * for that failure: the prompt waits like any other (`'given-back'`), and the attempt after the wait brings the
     * agent up itself. Without this an agent that dies at every prompt would be respawned as fast as it can fail.
     *
     * No respawn while the launcher is exiting (no `signal`): the prompt is given back to the hub for whoever comes next.
     */
    async settleRejectedAfterRespawn(
        delivery: PromptDelivery,
        error: unknown,
        context: { respawn: () => Promise<boolean>; signal?: AbortSignal } & PromptSettleOptions,
    ): Promise<PromptSendSettlement | 'again'> {
        const { respawn, signal, ...options } = context;
        if (options.wait === undefined) options.wait = true;
        const outcome = delivery.outcomeOf(error);
        if (outcome === 'taken' || outcome === 'failed') return this.settleRejected(delivery, error, signal, options);
        const key = delivery.localIds.join('\n') || 'no-local-id';
        // The agent was brought up for this very prompt, and it died again at once: not a second one for this failure.
        const justRespawned = this.awaitingRetry.delete(key);
        const fresh = signal === undefined || justRespawned ? false : await respawn();
        if (outcome === 'not-sent' && fresh) {
            this.awaitingRetry.add(key);
            delivery.noteRetrying();
            return 'again';
        }
        return this.settleRejected(delivery, error, signal, options);
    }

    private giveBack(delivery: PromptDelivery, notice: string | undefined, signal: AbortSignal | undefined): PromptSendSettlement {
        // This launcher sends it again only when it is staying and its queue can hold it; otherwise the hub does.
        const againHere = signal !== undefined && delivery.waitsInQueue;
        delivery.handBack(againHere ? 'queue' : 'hub');
        if (againHere) {
            // Said only where this launcher is the one to send it again: a launcher that is exiting has no one to tell.
            if (notice !== undefined) this.sayOnce(delivery.recordFailed ? 'not-recorded' : 'not-sent', notice);
            this.attempts += 1;
            this.retryDelayMs = promptRetryDelayMs(this.attempts);
        }
        return 'given-back';
    }

    private async finish(settlement: PromptSendSettlement, signal: AbortSignal | undefined, options: PromptSettleOptions): Promise<PromptSendSettlement> {
        if (options.wait !== false) await this.awaitRetry(signal);
        return settlement;
    }

    private sayOnce(kind: PromptNoticeKind, message: string): void {
        const now = (this.opts.now ?? Date.now)();
        const last = this.saidAt.get(kind);
        if (last !== undefined && now - last < PROMPT_NOTICE_INTERVAL_MS) return;
        this.saidAt.set(kind, now);
        this.opts.say(message);
    }
}
