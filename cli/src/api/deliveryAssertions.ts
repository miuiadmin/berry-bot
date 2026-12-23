import { waitBlocks, waitFor, type Wait } from '@berry/protocol/wait'

/** What the hub said about a request concerning prompt rows: it did it, it refused it, or it never answered. */
export type DeliveryAssertionOutcome = 'confirmed' | 'denied' | 'unknown'

/**
 * What this process asks the hub to record about a prompt row.
 *
 * - `queued`: "make the row deliverable again" — this process took it for dispatch and is not going to run it.
 * - `indeterminate`: "the outcome of this row is unknown here" — the prompt may have reached the agent.
 */
export type DeliveryAssertionKind = 'queued' | 'indeterminate'

export type DeliveryAssertionEntry = {
    localId: string
    kind: DeliveryAssertionKind
    /** How many times this assertion has been put on the wire. */
    sends: number
    /** Asks in a row the hub has not answered; picks the backoff. */
    unanswered: number
    /** Blocks the next heartbeat flush until this backoff has passed; `null` when nothing is owed. */
    wait: Wait | null
}

export type DeliveryAssertionOutboxOptions = {
    /** After the hub fails to answer a `queued` assertion, how long to wait before asking again; the last one repeats. */
    retryDelaysMs?: readonly number[]
    /** The most times one assertion is put on the wire. Past it the entry is dropped and reported, never kept for ever. */
    maxSends?: number
    /** An entry dropped because the hub never answered it. */
    onExhausted?: (entry: DeliveryAssertionEntry) => void
}

const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [5_000, 15_000, 60_000]
const DEFAULT_MAX_SENDS = 8
const WAIT_SOURCE = 'cli:delivery-assertion'

/**
 * Delivery assertions this process still owes the hub.
 *
 * A process changes what it holds of a prompt — it drops a batch un-ACKed, or keeps one as "outcome unknown" — and
 * the hub has to hear of it, or its ledger and this process disagree for as long as both live. Saying it once into a
 * socket is not enough: on 2026-12-22 the line dropped between a reservation and its settlement, the assertion left
 * with a socket that was already dead, and the two ends then waited on each other for three hours — the hub replaying
 * a row the process would not take, the process waiting for a retry the hub had no reason to send.
 *
 * So an assertion is kept until the hub answers it. A `queued` assertion is asked again with a bounded backoff while
 * the hub does not answer, and at once on every reconnect. An `indeterminate` assertion goes out once, and again on
 * each reconnect for as long as the process still holds the row as unknown: it has no answer to wait for (the hub
 * does not acknowledge the event), so it is repeated only where a repeat is provably idempotent.
 *
 * The outbox owns no timer and no socket. It answers "what is owed now?", and the client asks at the points where the
 * line is known to be up: on connect, and on each heartbeat.
 */
export class DeliveryAssertionOutbox {
    private readonly entries = new Map<string, DeliveryAssertionEntry>()
    private readonly retryDelaysMs: readonly number[]
    private readonly maxSends: number
    private readonly onExhausted?: (entry: DeliveryAssertionEntry) => void

    constructor(options: DeliveryAssertionOutboxOptions = {}) {
        this.retryDelaysMs = options.retryDelaysMs && options.retryDelaysMs.length > 0
            ? options.retryDelaysMs
            : DEFAULT_RETRY_DELAYS_MS
        this.maxSends = options.maxSends ?? DEFAULT_MAX_SENDS
        this.onExhausted = options.onExhausted
    }

    /** Owes an assertion about this row. */
    add(localIds: readonly string[], kind: DeliveryAssertionKind, now: number): void {
        for (const localId of localIds) {
            if (!localId) continue
            const existing = this.entries.get(localId)
            if (existing && existing.kind === kind) continue
            this.entries.set(localId, { localId, kind, sends: 0, unanswered: 0, wait: null })
        }
    }

    /** The hub or this process settled the row: nothing left to say. */
    remove(localIds: readonly string[]): void {
        for (const localId of localIds) this.entries.delete(localId)
    }

    has(localId: string): boolean {
        return this.entries.has(localId)
    }

    get size(): number {
        return this.entries.size
    }

    /**
     * What goes on the wire now.
     *
     * `reconnect` is the first flush of a new connection: every `queued` assertion is owed again at once whatever its
     * backoff said — the backoff was about a hub that did not answer, and this connection has not been asked — and each
     * `indeterminate` assertion is repeated, provided `stillUnknown` says the process still holds the row that way. One
     * it no longer holds that way is dropped here: a retry, a cancel or a late ACK settled it, and repeating it could
     * undo that.
     */
    takeDue(
        now: number,
        reconnect: boolean,
        stillUnknown: (localId: string) => boolean
    ): DeliveryAssertionEntry[] {
        const due: DeliveryAssertionEntry[] = []
        for (const [localId, entry] of this.entries) {
            if (entry.sends >= this.maxSends) {
                this.entries.delete(localId)
                this.onExhausted?.(entry)
                continue
            }
            if (entry.kind === 'queued') {
                if (reconnect || !waitBlocks(entry.wait, now)) due.push(entry)
                continue
            }
            if (entry.sends === 0 || (reconnect && stillUnknown(localId))) {
                due.push(entry)
            } else if (reconnect) {
                this.entries.delete(localId)
            }
        }
        return due
    }

    noteSent(localIds: readonly string[]): void {
        for (const localId of localIds) {
            const entry = this.entries.get(localId)
            if (entry) entry.sends += 1
        }
    }

    /**
     * The hub's answer to a `queued` assertion. Doing it or refusing it both end the matter — a refusal is the hub's
     * own word about its row. No answer is a backoff, and the last unanswered attempt gives the entry up: the hub's
     * own clock settles a row its process stopped asking about.
     */
    noteOutcome(localIds: readonly string[], outcome: DeliveryAssertionOutcome, now: number): void {
        for (const localId of localIds) {
            const entry = this.entries.get(localId)
            if (!entry) continue
            if (outcome !== 'unknown') {
                this.entries.delete(localId)
                continue
            }
            if (entry.sends >= this.maxSends) {
                this.entries.delete(localId)
                this.onExhausted?.(entry)
                continue
            }
            // The first unanswered ask waits the first delay, not the second: it is the count of asks nobody answered
            // that says how patient to be, not how many went out in all.
            entry.unanswered += 1
            const delay = this.retryDelaysMs[Math.min(entry.unanswered - 1, this.retryDelaysMs.length - 1)]
            entry.wait = waitFor(WAIT_SOURCE, delay, now, 'retry')
        }
    }
}
