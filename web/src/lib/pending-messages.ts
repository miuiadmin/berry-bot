import type { DecryptedMessage } from '@/types/api'
import { isQueuedForInvocation } from '@/lib/messages'
import { isSendAborted } from '@/lib/abortedSends'
import { failedSends, sendOrderRank, type SendLine } from '@/lib/sendOutbox'

/**
 * Orders queued messages so the list reads top-down as a single timeline:
 *   1. Immediate-queued messages first, in the order the agent will take them.
 *   2. Scheduled messages after, ordered by their fire time (soonest first).
 *
 * Without this the list follows insertion order, which mixes immediate and
 * scheduled rows arbitrarily and makes the "what fires next" question
 * harder to answer at a glance.
 *
 * Given the session, the messages still on this device are ordered as this device
 * will post them (see `compareTurnOrder`).
 */
export function sortQueuedMessages(msgs: DecryptedMessage[], sessionId?: string): DecryptedMessage[] {
    const line = sessionId === undefined ? undefined : { rank: sendOrderRank(sessionId), failed: failedSends(sessionId) }
    return [...msgs].sort((a, b) => {
        const aSched = a.scheduledAt != null
        const bSched = b.scheduledAt != null
        if (aSched !== bSched) return aSched ? 1 : -1
        // Both scheduledAt values are non-null here (aSched && bSched is true above).
        if (aSched && bSched) return a.scheduledAt! - b.scheduledAt!
        return compareTurnOrder(a, b, line)
    })
}

/** A message the hub has answered but not yet echoed: ahead of every send of this device still on its way, whenever it was typed. */
const ANSWERED = -1
/** A send that failed and has not been said again since: behind everything, which is where it will be posted from. */
// 排序名次，不是截止时刻：比任何真实名次都靠后。
const NOT_ON_ITS_WAY = Number.MAX_SAFE_INTEGER // pitfalls-exempt: sort rank, never compared against a clock

/** Where a message still without a sequence number stands in the line this device posts from; smaller is earlier. */
function placeInLine(localId: string | null | undefined, line: SendLine | undefined): number {
    // Asked without the session, nothing knows of the line: one place for all, and creation time decides.
    if (!line) return 0
    if (!localId || line.failed.has(localId)) return NOT_ON_ITS_WAY
    return line.rank.get(localId) ?? ANSWERED
}

/**
 * The order the agent takes waiting messages in: the order they reached the hub.
 *
 * A row the hub has carries the sequence number it was given there. One still on this device has
 * none, and comes after them whatever the clocks say: it was typed behind the others. By creation
 * time alone a later one would jump the queue: the first message's request can still be on its
 * way when the second is typed, and the hub stamps the first with the later time.
 *
 * Among the ones still here the order is the line this device posts them in, read from the outbox
 * (`sendOrderRank`, `failedSends`), not creation time:
 *
 *  - answered by the hub, echo not yet landed (no entry): first, by creation time among themselves.
 *    The hub took them before anything still waiting here, and their sequence numbers are a moment away.
 *  - on their way, queued on this device or in flight (an entry): by their place in the outbox.
 *  - failed and not said again since (a retry about to be dispatched): last. A failed message retried
 *    goes out again behind what was typed since, and keeps the time it was first sent at.
 *
 * Rows of none of these kinds, as in a test, fall back to creation time.
 */
function compareTurnOrder(
    a: DecryptedMessage,
    b: DecryptedMessage,
    line?: SendLine,
): number {
    const aSeq = a.seq ?? null
    const bSeq = b.seq ?? null
    if (aSeq !== null && bSeq !== null) return aSeq !== bSeq ? aSeq - bSeq : (a.createdAt ?? 0) - (b.createdAt ?? 0)
    if (aSeq !== bSeq) return aSeq === null ? 1 : -1
    const place = placeInLine(a.localId, line) - placeInLine(b.localId, line)
    if (place !== 0) return place
    return (a.createdAt ?? 0) - (b.createdAt ?? 0)
}

/**
 * A queued row whose time has not come yet: it has not been sent.
 */
export function isScheduledForLater(msg: DecryptedMessage, now: number): boolean {
    return isQueuedForInvocation(msg) && msg.scheduledAt != null && msg.scheduledAt > now
}

/**
 * A queued row the pending panel holds on to: due at a time still ahead, not
 * dismissed, and not a send the user cancelled while it was in flight.
 */
export function isParkedScheduled(msg: DecryptedMessage, now: number, sessionId: string): boolean {
    return isScheduledForLater(msg, now) && !msg.queueDismissed && !isSendAborted(sessionId, msg.localId)
}

/**
 * A queued row that is waiting for the agent: sent now or at a time that has passed, not
 * dismissed, and not a send the user cancelled while it was in flight. Where such a row is drawn
 * is `placeWaitingMessages`' to say: the thread for the one on its way while the agent is free,
 * the pending panel for the rest.
 */
export function isWaitingForAgent(msg: DecryptedMessage, now: number, sessionId: string): boolean {
    return isQueuedForInvocation(msg)
        && !isScheduledForLater(msg, now)
        && !msg.queueDismissed
        && !isSendAborted(sessionId, msg.localId)
}

/** The earliest moment a queued row of this list is due, or null when none is still ahead. */
export function nextScheduledRelease(messages: readonly DecryptedMessage[], now: number): number | null {
    let next: number | null = null
    for (const message of messages) {
        if (message.scheduledAt == null || !isQueuedForInvocation(message)) continue
        if (message.scheduledAt > now && (next === null || message.scheduledAt < next)) next = message.scheduledAt
    }
    return next
}

export function waitingRowKey(row: DecryptedMessage): string {
    return row.localId ?? row.id
}

/**
 * Per session, the waiting rows that have been drawn in the thread and are not known to be settled,
 * oldest first.
 */
const risen = new Map<string, Set<string>>()

/** A row is taken or fails within moments; this only keeps the set from growing for ever. */
const RISEN_KEEP = 32

/** Whether this waiting row has already been drawn in the thread of its session. */
function hasRisen(sessionId: string, key: string): boolean {
    return risen.get(sessionId)?.has(key) ?? false
}

/** Notes that this row is drawn in the thread of its session, so it stays there while it waits. */
function rememberRisen(sessionId: string, key: string): void {
    const keys = risen.get(sessionId) ?? new Set<string>()
    keys.delete(key)
    keys.add(key)
    for (const oldest of keys) {
        if (keys.size <= RISEN_KEEP) break
        keys.delete(oldest)
    }
    risen.set(sessionId, keys)
}

/** Per session, the key of the row the thread shows now, for as long as that row waits. */
const occupants = new Map<string, string>()

/**
 * A row is settled for good — taken, or failed — is not waiting any more, so it is forgotten: as
 * one that was shown, and as the one shown.
 */
export function forgetSettledWaiting(sessionId: string, isSettled: (key: string) => boolean): void {
    const keys = risen.get(sessionId)
    if (keys) {
        for (const key of keys) {
            if (isSettled(key)) keys.delete(key)
        }
        if (keys.size === 0) risen.delete(sessionId)
    }
    const shown = occupants.get(sessionId)
    if (shown !== undefined && !keys?.has(shown)) occupants.delete(sessionId)
}

/** Back to nothing drawn anywhere: what a test starts from, between its cases. */
export function resetWaitingPlacement(): void {
    risen.clear()
    occupants.clear()
}

export type WaitingPlacement = {
    /** The message in the thread, after the thread's own messages; null while the agent is working, unless a message it already showed is still waiting. */
    inThread: DecryptedMessage | null
    /** What waits in the pending panel. */
    inPanel: DecryptedMessage[]
}

/**
 * Where the messages waiting for the agent are drawn.
 *
 * The thread shows a sent message at once only when the agent is free to take it: that is what
 * makes it the last thing said, on its way into the agent's next answer. While the agent is
 * working, a message sent now is not going anywhere until the turn ends, so it is not drawn in the
 * thread — a long one standing there covers the answer being written. It waits in the pending
 * panel with the others, and rises into the thread if the agent turns free before taking it.
 *
 * There is never more than one in the thread: the first in line while the agent is free. A message
 * already there stays until the agent takes it, whatever the agent does in the meantime. It went up
 * when the agent was free, and the hub reports a session as thinking from the moment a prompt is
 * queued on it (`markMessageQueued`, a grace that lasts until the CLI has taken the prompt), so
 * without this every message would drop out of the thread the instant its request reached the hub.
 *
 * Each session remembers the rows it has drawn (a row is forgotten once the window holds it and no
 * longer as a waiting one), so the thread and the panel, which read the same list separately,
 * always agree on where a row is: a row that was shown and still waits claims the thread's place
 * again, wherever it sorts. The memory lives in the page only — after a reload nothing is
 * remembered, and a row still waiting while the agent works is the panel's.
 */
export function placeWaitingMessages(
    waiting: readonly DecryptedMessage[],
    agentBusy: boolean,
    sessionId: string,
): WaitingPlacement {
    // The row shown, if it still waits: once it does not, its time in the thread is over.
    const shownKey = occupants.get(sessionId)
    let shown = shownKey === undefined ? undefined : waiting.find((row) => waitingRowKey(row) === shownKey)
    if (shownKey !== undefined && !shown) occupants.delete(sessionId)
    if (!shown) {
        // The place is free: a row shown before claims it, the first in order if there are several;
        // otherwise the first waiting message, and only while the agent can take it.
        shown = waiting.find((row) => hasRisen(sessionId, waitingRowKey(row)))
            ?? (agentBusy ? undefined : waiting[0])
        if (!shown) return { inThread: null, inPanel: [...waiting] }
    }
    occupants.set(sessionId, waitingRowKey(shown))
    rememberRisen(sessionId, waitingRowKey(shown))
    return { inThread: shown, inPanel: waiting.filter((row) => row !== shown) }
}
