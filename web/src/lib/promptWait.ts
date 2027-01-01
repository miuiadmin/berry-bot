import type { QueuedPromptWait } from '@berry/protocol'

/**
 * What a prompt waiting in a session's queue is waiting for, as the hub sees it (`shared/src/queuedWait.ts`), in the
 * words a row says under a message.
 *
 * Until 0.2.79 a waiting row guessed from its own age: after sixty seconds every one of them read "the server has the
 * message, the agent has not confirmed receipt — if stuck, restart the session". On 2026-12-25 a scheduled prompt read
 * that for nineteen minutes while the turn it waited for was working the whole time. The hub knew; from 0.2.79 it
 * says, with every list, detail and change, and the row repeats it from the moment the prompt is queued.
 *
 * Nothing is inferred from age here either, with one exception: a prompt being handed to an agent that is there and
 * free is through in a moment, so one that has waited a minute is said to be stuck — the one case the old sentence
 * was right about. A turn at work is left alone for as long as it produces something.
 */

/** A turn may go this long without output — a long tool call, a model thinking — before a prompt behind it says so. */
export const TURN_SILENCE_MS = 3 * 60_000
/** A prompt being handed to an idle agent is through in a moment; this long means it is not going. */
export const DISPATCH_STUCK_MS = 60_000
/** The hub hands a prompt over again at 10 s, 30 s and 120 s; past the third try nothing more happens by itself. */
export const DISPATCH_RETRIES_EXHAUSTED = 3

/** A sentence's key, and the numbers in it. */
export type PromptWaitNotice = { key: string; params?: Record<string, string | number> }

const minutes = (ms: number) => Math.max(1, Math.floor(ms / 60_000))

/** The row's sentence for a wait the hub described. Every reason has its own: one not named here fails to compile. */
export function promptWaitNotice(wait: QueuedPromptWait, now: number): PromptWaitNotice {
    // `since` is 0 only if nothing says when the prompt arrived: then no time has been measured.
    const waited = wait.since > 0 ? now - wait.since : 0
    const stuck = (): PromptWaitNotice => ({ key: 'queuedMessages.waitStuck', params: { minutes: minutes(waited) } })
    switch (wait.reason) {
        case 'agent_turn': {
            const silentMs = wait.lastProgressAt == null ? null : now - wait.lastProgressAt
            if (silentMs !== null && silentMs >= TURN_SILENCE_MS) {
                return { key: 'queuedMessages.waitTurnSilent', params: { minutes: minutes(silentMs) } }
            }
            return { key: 'queuedMessages.waitTurn' }
        }
        case 'awaiting_user':
            return { key: 'queuedMessages.waitUser' }
        case 'agent_starting':
            return { key: 'queuedMessages.waitStarting' }
        case 'agent_offline':
            return { key: 'queuedMessages.waitOffline' }
        // No process is coming back to an archived session: it waits for a person to reopen it (0.2.80).
        case 'session_archived':
            return { key: 'queuedMessages.waitArchived' }
        case 'machine_capacity':
            return { key: 'queuedMessages.waitMachineCapacity' }
        case 'dispatching':
            if (wait.attempts !== undefined && wait.attempts >= DISPATCH_RETRIES_EXHAUSTED) return stuck()
            if (wait.attempts !== undefined && wait.attempts > 0) {
                return { key: 'queuedMessages.waitDispatchRetry', params: { attempts: wait.attempts } }
            }
            return waited < DISPATCH_STUCK_MS ? { key: 'queuedMessages.waitDispatch' } : stuck()
    }
}

const nextMinute = (now: number) => now - (now % 60_000) + 60_000

/**
 * When the sentence for a wait changes with nothing happening: a silence growing past what is borne quietly, a
 * hand-over that has taken too long, a number rolling over to the next minute. Null when it does not.
 */
export function promptWaitNextChangeAt(wait: QueuedPromptWait, now: number): number | null {
    switch (wait.reason) {
        case 'agent_turn': {
            if (wait.lastProgressAt == null) return null
            const silentUntil = wait.lastProgressAt + TURN_SILENCE_MS
            return silentUntil > now ? silentUntil : nextMinute(now)
        }
        case 'awaiting_user':
        case 'agent_starting':
        case 'agent_offline':
        case 'session_archived':
        case 'machine_capacity':
            return null
        case 'dispatching':
            return wait.since + DISPATCH_STUCK_MS > now ? wait.since + DISPATCH_STUCK_MS : nextMinute(now)
    }
}

/** Whether two descriptions of a wait are the same sentence: both connections deliver one change, and it is drawn once. */
export function samePromptWait(a: QueuedPromptWait | null | undefined, b: QueuedPromptWait | null | undefined): boolean {
    if (a === b) return true
    if (!a || !b) return false
    return a.reason === b.reason && a.since === b.since && a.turnStartedAt === b.turnStartedAt
        && a.lastProgressAt === b.lastProgressAt && a.attempts === b.attempts
        && a.machineBusy === b.machineBusy && a.machineCapacity === b.machineCapacity
}

/**
 * What the stream last said of a session's wait, and when. A detail read that was on the wire at that moment carries
 * the answer from before it (`readSessionWithLiveUpdates`), and nothing else would correct it until the next change.
 */
const lastSaid = new Map<string, { wait: QueuedPromptWait | null; at: number }>()

export function notePromptWaitSaid(sessionId: string, wait: QueuedPromptWait | null, at: number = Date.now()): void {
    if (lastSaid.size > 500) lastSaid.clear()
    lastSaid.set(sessionId, { wait, at })
}

/** The wait the stream described for the session since `since`, or undefined if it said nothing in that time. */
export function promptWaitSaidSince(sessionId: string, since: number): QueuedPromptWait | null | undefined {
    const said = lastSaid.get(sessionId)
    return said && said.at >= since ? said.wait : undefined
}
