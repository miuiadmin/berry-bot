import { logger } from '@/ui/logger';
import { PiRpcTimeoutError, sendPiRpcAndWait } from './loop';
import type { PiConversationHistory } from './conversationHistory';
import type { PiSession } from './session';
import type { PiTransport } from './piTransport';
import type { PiPreparedPrompt } from './promptQueue';

export type PiPreparedSteer = PiPreparedPrompt & {
    /** Active Pi generation observed when this message arrived at Berry Bot. */
    targetStreamingGeneration: number | null;
};

type ActiveSteer = {
    entry: PiPreparedSteer;
    cancelled: boolean;
    nativeSent: boolean;
};

/** The session client as far as this dispatcher is concerned: a stand-in for one (in a test of something next to this) may lack the two methods. */
type SteerClient = Partial<Pick<PiSession['client'], 'notePromptWritten' | 'notePromptHeld'>>;

/** What `clear_queue` answers on pi 1.8.0: the texts it dropped, by queue. An older Pi that has no such command answers an error instead. */
const clearedTexts = (answer: unknown, queue: 'steering' | 'followUp'): string[] => {
    const list = answer && typeof answer === 'object' ? (answer as Record<string, unknown>)[queue] : undefined;
    return Array.isArray(list) ? list.filter((item): item is string => typeof item === 'string') : [];
};

/** What a `steer` was answered: `queued` (pi 1.8.0) or `handled`, when an extension took the input itself. */
const dispositionOf = (answer: unknown): string | undefined => {
    const value = answer && typeof answer === 'object' ? (answer as Record<string, unknown>).disposition : undefined;
    return typeof value === 'string' ? value : undefined;
};

/**
 * Serializes explicit native Pi steers by their RPC responses. Pi lifecycle
 * events intentionally do not affect this dispatcher: a steer can be accepted
 * while the main prompt continues streaming, and Pi's steeringMode is only a
 * native policy, not a Berry Bot ordering signal.
 *
 * A steer Pi answered `queued` is not taken yet. Measured on pi 1.8.0 (2026-12-24): it then sits in Pi's memory until
 * the next turn boundary, where Pi writes it into the session as a user message and asks the model with it. Until
 * Berry Bot sees that message the steer is "awaiting delivery" here: the hub is not told it was taken, and it counts as
 * held when the hub asks. If the turn stops first — an abort is the one way that happens; an error makes Pi retry or go
 * on, and a steer queued then is carried along — nothing runs it until some later prompt starts a turn, and a process
 * that ends first loses it. So when Pi settles, `takeBack` asks Pi for what it still holds (`clear_queue` names it) and
 * returns that to the ordinary queue.
 *
 * Until 2026-12-24 the hub was told "taken" at the `queued` answer, and a steer queued when the turn was stopped showed
 * as delivered and never ran: a message sent with no reply.
 */
export class PiSteerDispatcher {
    private readonly entries: PiPreparedSteer[] = [];
    private active: ActiveSteer | null = null;
    /** Sent and answered `queued`: in Pi's memory, not yet written into its session (`noteUserMessage`). Oldest first. */
    private readonly awaitingDelivery: PiPreparedSteer[] = [];
    /**
     * User messages Pi wrote while a steer waited here that matched none of them: an extension of the user's rewrote one
     * on its way in, or Pi's own code sent one. Read by `takeBack` as "it was delivered under another text".
     */
    private unmatchedUserMessages = 0;
    private stopped = false;

    constructor(private readonly options: {
        session: PiSession;
        transport: PiTransport;
        conversationHistory: PiConversationHistory;
        enqueuePrompt: (prompt: PiPreparedPrompt) => void;
        onIndeterminateTimeout: (error: PiRpcTimeoutError) => void;
        /** Re-attempt normal prompt pumping after local steer work drains. */
        onPendingStateChange?: () => void;
    }) {}

    /** A prompt must wait while any earlier steer can still fall back ahead of it. */
    get hasPending(): boolean {
        // A locally cancelled active entry cannot reach Pi or fall back, so it
        // must release the normal prompt pump even if it is still awaiting the
        // runtime lock merely to finish its own cancellation path.
        return !this.stopped && ((this.active !== null && !this.active.cancelled) || this.entries.length > 0);
    }

    /** Steers Pi holds in memory that it has not written into its session yet. */
    get awaiting(): readonly PiPreparedSteer[] {
        return this.awaitingDelivery;
    }

    /** The localIds of every steer this process holds: still local, being sent, or in Pi's memory awaiting delivery. */
    heldLocalIds(): string[] {
        const all: Array<{ localId?: string }> = [...this.entries, ...(this.active && !this.active.cancelled ? [this.active.entry] : []), ...this.awaitingDelivery];
        return all.flatMap((entry) => entry.localId ? [entry.localId] : []);
    }

    enqueue(entry: PiPreparedSteer): void {
        if (this.stopped) return;
        this.entries.push(entry);
        this.pump();
        this.options.onPendingStateChange?.();
    }

    /** True only while the entry is still local and has not reached Pi stdin. */
    cancelByLocalId(localId: string): boolean {
        const index = this.entries.findIndex((entry) => entry.localId === localId);
        if (index !== -1) {
            this.entries.splice(index, 1);
            this.options.onPendingStateChange?.();
            return true;
        }
        if (this.active?.entry.localId === localId && !this.active.nativeSent) {
            this.active.cancelled = true;
            this.options.onPendingStateChange?.();
            return true;
        }
        return false;
    }

    /** Stop all local work; never turn a shutdown race into a queued prompt. */
    stop(): void {
        this.stopped = true;
        this.entries.length = 0;
        this.awaitingDelivery.length = 0;
        if (this.active && !this.active.nativeSent) this.active.cancelled = true;
        // Shutdown must never wake the ordinary prompt pump: transport error
        // handlers call stop() before cleanup marks the runner terminal.
    }

    private pump(): void {
        if (this.stopped || this.active || this.entries.length === 0) return;
        const entry = this.entries.shift()!;
        const active: ActiveSteer = { entry, cancelled: false, nativeSent: false };
        this.active = active;
        void this.dispatch(active).finally(() => {
            if (this.active !== active) return;
            this.active = null;
            this.pump();
            this.options.onPendingStateChange?.();
        });
    }

    private async dispatch(active: ActiveSteer): Promise<void> {
        try {
            await this.options.session.runRuntimeMutation(async () => {
                if (this.stopped || active.cancelled) return;

                // A steer held behind config/history work may only reach this
                // point after the original Pi turn ended. At that boundary,
                // preserve normal prompt FIFO semantics instead of issuing an
                // invalid/meaningless native steer.
                const currentGeneration = this.options.session.currentStreamingGeneration;
                if (
                    !this.options.session.isReady
                    || currentGeneration === null
                    || currentGeneration !== active.entry.targetStreamingGeneration
                ) {
                    this.toPromptQueue(active.entry, 'the turn it was meant for is over');
                    return;
                }

                // Pi appends a user entry for both prompt and steer. Record it
                // immediately before sending so native entry arrival remains
                // FIFO-correlated even with identical message text.
                this.options.conversationHistory.registerUserEntry(active.entry.localId);
                // Written down before the fact (`DispatchJournal`), as for every prompt that goes to an agent. A process
                // that starts after a crash then has the answer: the steer is in Pi's own session or — Pi's record whole
                // and without it — never reached the agent; not "may have run", for a person to decide. Without this
                // record a sent steer read as "never left the process", and ran a second time.
                const client = this.options.session.client as SteerClient;
                if (active.entry.localId && typeof client.notePromptWritten === 'function'
                    && !client.notePromptWritten([active.entry.localId], active.entry.message)) {
                    // Nothing could be written down, so nothing goes out: back to the queue, where the ordinary prompt
                    // path writes its own record before it sends.
                    this.options.conversationHistory.rejectPendingEntry(active.entry.localId);
                    this.toPromptQueue(active.entry, 'it could not be written down before sending (is the disk full or read-only?)');
                    return;
                }
                active.nativeSent = true;
                const answer = await sendPiRpcAndWait(this.options.session, this.options.transport, {
                    type: 'steer',
                    message: active.entry.message,
                    ...(active.entry.images.length > 0 ? { images: active.entry.images } : {}),
                });

                if (this.stopped) return;
                if (dispositionOf(answer) === 'handled') {
                    // An extension took the input itself: Pi will not run it, and nothing more will be said about it.
                    if (active.entry.localId) this.options.session.emitMessagesConsumed([active.entry.localId]);
                    return;
                }
                this.awaitingDelivery.push(active.entry);
            }, { poisonOnError: (error) => error instanceof PiRpcTimeoutError });
        } catch (error) {
            // Transport teardown rejects outstanding RPCs. Its cleanup owns the
            // session terminal state, so do not emit an error/consume event or
            // degrade this steer into the prompt queue afterwards.
            if (this.stopped || active.cancelled || !active.nativeSent) return;

            const detail = error instanceof Error ? error.message : String(error);
            this.options.conversationHistory.rejectPendingEntry(active.entry.localId);

            // A deterministic native rejection means Pi never accepted the
            // steer. Preserve the message by degrading it to the ordinary
            // prompt FIFO (it is delivered when the agent settles) instead of
            // consuming the hub row — a promoted queued message must not be
            // lost just because the steer was rejected.
            if (!(error instanceof PiRpcTimeoutError)) {
                this.toPromptQueue(active.entry, detail);
                this.options.session.sendSessionEvent({ type: 'message', message: `Pi steer failed: ${detail}` });
                return;
            }

            // Indeterminate timeout: Pi may or may not have accepted the
            // steer. Keep the fail-closed handling (consume + escalate) rather
            // than risking a duplicate delivery via the prompt FIFO.
            if (active.entry.localId) {
                this.options.session.emitMessagesConsumed(
                    [active.entry.localId],
                    { clearQueuedThinkingGrace: true },
                );
            }
            this.options.session.sendSessionEvent({ type: 'message', message: `Pi steer failed: ${detail}` });
            this.options.onIndeterminateTimeout(error);
        }
    }

    /** Back to the ordinary queue, in its arrival place: it is sent as a prompt when Pi is next idle. */
    private toPromptQueue(entry: PiPreparedPrompt, why: string): void {
        if (this.stopped) return;
        const client = this.options.session.client as SteerClient;
        // What was written down as "about to go out" is no longer so: the prompt is this process's own again.
        if (entry.localId && typeof client.notePromptHeld === 'function') client.notePromptHeld([entry.localId]);
        logger.debug(`[pi] A steer goes back to the queue: ${why}`);
        this.options.enqueuePrompt({
            message: entry.message,
            images: entry.images,
            outboundSequence: entry.outboundSequence,
            ...(entry.localId ? { localId: entry.localId } : {}),
        });
    }

    /**
     * Pi has written a user message into its session (RPC `message_end`, role `user` — after it the entry is on disk,
     * before it the model is asked with it). The oldest steer sent with exactly this text was taken, and the hub is told
     * so now — not when Pi answered `queued`.
     *
     * Returns the localId of the steer it was, or `null` when it was none: a message the caller already accounted for
     * (the prompt's own), or one from elsewhere.
     */
    noteUserMessage(text: string): string | null {
        const index = this.awaitingDelivery.findIndex((entry) => entry.message === text);
        if (index === -1) {
            if (this.awaitingDelivery.length > 0) this.unmatchedUserMessages += 1;
            return null;
        }
        const [entry] = this.awaitingDelivery.splice(index, 1);
        if (entry.localId) this.options.session.emitMessagesConsumed([entry.localId], { steered: true });
        this.options.onPendingStateChange?.();
        return entry.localId ?? null;
    }

    /**
     * Pi has settled with steers still in its memory (`awaiting`). Each is either in what `clear_queue` hands back — then
     * it is this process's again and goes back to the ordinary queue — or Pi no longer holds it: written into the
     * session under another text (one of `unmatchedUserMessages`), which was a delivery; or dropped, which no path of
     * pi 1.8.0 takes without `clear_queue`, and which is answered the only safe way, by sending it again.
     *
     * Runs under the same runtime lock a steer is sent under, so a steer whose answer is still on its way is either
     * fully sent (and listed here) by then, or reaches Pi after the queue was cleared and finds the turn over.
     *
     * A Pi that cannot answer says nothing: the steers stay listed as awaiting, and a later prompt makes Pi deliver
     * them (`noteUserMessage` still accounts for them). They are not sent again on a guess.
     *
     * `alsoHeld` are the caller's: prompts it sent that Pi answered `queued` (they sit in Pi's follow-up queue). One that
     * `clear_queue` hands back goes back to the caller's queue like a steer; one it does not is left with the caller,
     * which accounts for it when Pi writes it. Returns what went back to the queue.
     */
    async takeBack(alsoHeld: readonly PiPreparedPrompt[] = []): Promise<PiPreparedPrompt[]> {
        if (this.stopped || (this.awaitingDelivery.length === 0 && alsoHeld.length === 0)) return [];
        const takenBack: PiPreparedPrompt[] = [];
        let answer: unknown;
        try {
            answer = await this.options.session.runRuntimeMutation(
                async () => sendPiRpcAndWait(this.options.session, this.options.transport, { type: 'clear_queue' }),
                { poisonOnError: (error) => error instanceof PiRpcTimeoutError },
            );
        } catch (error) {
            if (error instanceof PiRpcTimeoutError) {
                this.options.onIndeterminateTimeout(error);
            } else {
                const detail = error instanceof Error ? error.message : String(error);
                this.options.session.sendSessionEvent({
                    type: 'message',
                    message: `Pi did not say which steers it still holds (${detail}); they are left with Pi and run with the next prompt`,
                });
            }
            return [];
        }
        const held = [...clearedTexts(answer, 'steering'), ...clearedTexts(answer, 'followUp')];
        for (const entry of alsoHeld) {
            const index = held.indexOf(entry.message);
            if (index === -1) continue;
            held.splice(index, 1);
            this.options.conversationHistory.rejectPendingEntry(entry.localId);
            this.toPromptQueue(entry, 'Pi had not run it when the turn stopped');
            takenBack.push(entry);
        }
        const awaiting = this.awaitingDelivery.splice(0, this.awaitingDelivery.length);
        for (const entry of awaiting) {
            const index = held.indexOf(entry.message);
            if (index !== -1) {
                held.splice(index, 1);
                this.options.conversationHistory.rejectPendingEntry(entry.localId);
                this.toPromptQueue(entry, 'the turn stopped before Pi took it');
                takenBack.push(entry);
                continue;
            }
            if (this.unmatchedUserMessages > 0) {
                this.unmatchedUserMessages -= 1;
                if (entry.localId) this.options.session.emitMessagesConsumed([entry.localId], { steered: true });
                continue;
            }
            this.options.conversationHistory.rejectPendingEntry(entry.localId);
            this.toPromptQueue(entry, 'Pi let go of it without running it');
            takenBack.push(entry);
        }
        this.unmatchedUserMessages = 0;
        this.options.onPendingStateChange?.();
        return takenBack;
    }
}
