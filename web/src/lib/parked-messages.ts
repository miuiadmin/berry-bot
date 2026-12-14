import { isSessionTaskMessageLocalId } from '@berry/protocol'
import { useCallback, useSyncExternalStore } from 'react'
import type { DecryptedMessage } from '@/types/api'
import { waitingRowKey } from '@/lib/pending-messages'

/**
 * How long a row may sit in the queue with the agent free before it counts as
 * parked. A turn that ends normally has the agent take the next row at once;
 * one that was stopped leaves it there (see `parked` in QueuedRowActions).
 */
export const PARKED_AFTER_MS = 1_500

const NO_ROWS: readonly DecryptedMessage[] = []

export type ParkedSnapshot = {
    /** The waiting rows that are parked, in the order the agent would take them. */
    rows: readonly DecryptedMessage[]
    /** The session's last stop left it as it is: rows are parked at once, with no wait. */
    stopped: boolean
}

const NO_SNAPSHOT: ParkedSnapshot = { rows: NO_ROWS, stopped: false }

type ParkedState = {
    /** The waiting rows as last judged. */
    waiting: readonly DecryptedMessage[]
    /** For each row that can be parked, when it was first seen with the agent free: a number, later is higher. */
    stamped: Map<string, number>
    /** When that was, by the wall clock: the time its wait is up. */
    stampedAt: Map<string, number>
    stamp: number
    /** Rows stamped this early or earlier are parked. */
    due: number
    stopped: boolean
    snapshot: ParkedSnapshot
    listeners: Set<() => void>
}

const states = new Map<string, ParkedState>()

function stateFor(sessionId: string): ParkedState {
    let state = states.get(sessionId)
    if (!state) {
        state = {
            waiting: NO_ROWS,
            stamped: new Map(),
            stampedAt: new Map(),
            stamp: 0,
            due: 0,
            stopped: false,
            snapshot: NO_SNAPSHOT,
            listeners: new Set()
        }
        states.set(sessionId, state)
    }
    return state
}

/**
 * A row the agent is free to take and has not, which the hub holds: the
 * hub gave it an id of its own. What the status says matters less — a message
 * sent to an agent that was free stays `sending` until it is taken, and a row
 * read from the hub carries no status at all. This device's own copy of a row
 * (its id is still its local id) may be on its way, so it is not parked; one
 * whose delivery could not be made out says that of its own; a prompt a task
 * sent is the task's to send again.
 */
function canBeParked(row: DecryptedMessage): boolean {
    if (row.status === 'failed') return false
    if (row.localId && row.id === row.localId) return false
    return row.deliveryState !== 'indeterminate'
        && row.deliveryPending !== true
        && !isSessionTaskMessageLocalId(row.localId)
}

function isParked(state: ParkedState, row: DecryptedMessage): boolean {
    if (!canBeParked(row)) return false
    if (state.stopped) return true
    return (state.stamped.get(waitingRowKey(row)) ?? Number.POSITIVE_INFINITY) <= state.due
}

/** What is parked after a change, said to whoever reads it if that is not what it was. */
function publish(state: ParkedState): void {
    const rows = state.waiting.filter((row) => isParked(state, row))
    const same = rows.length === state.snapshot.rows.length
        && rows.every((row, index) => row === state.snapshot.rows[index])
    if (same && state.stopped === state.snapshot.stopped) return
    state.snapshot = { rows: same ? state.snapshot.rows : rows, stopped: state.stopped }
    for (const listener of [...state.listeners]) listener()
}

/**
 * Judge the session's waiting rows against the agent as it is now. Called
 * once the rows are placed, never while rendering: it tells its readers.
 *
 * With the agent working nothing is parked: a row waits for the turn, and
 * goes when the turn ends. With the agent free, each row starts its wait the
 * first time it is seen so (`PARKED_AFTER_MS`), unless the session's last
 * stop left it there: that row is not on its way at all.
 */
export function judgeParked(sessionId: string, waiting: readonly DecryptedMessage[], agentBusy: boolean): void {
    const state = stateFor(sessionId)
    if (agentBusy) {
        const hadRows = state.snapshot.rows.length > 0
        state.stamped.clear()
        state.stampedAt.clear()
        state.stamp = 0
        state.due = 0
        state.waiting = NO_ROWS
        if (hadRows) publish(state)
        return
    }
    const waitingKeys = new Set(waiting.map(waitingRowKey))
    for (const key of [...state.stamped.keys()]) {
        if (waitingKeys.has(key)) continue
        state.stamped.delete(key)
        state.stampedAt.delete(key)
    }
    const now = Date.now()
    for (const row of waiting) {
        const key = waitingRowKey(row)
        if (state.stamped.has(key) || !canBeParked(row)) continue
        state.stamped.set(key, ++state.stamp)
        state.stampedAt.set(key, now)
    }
    state.waiting = waiting
    publish(state)
}

/** Say whether the session's last stop left rows waiting: from then on they are parked at once. */
export function noteStopped(sessionId: string, stopped: boolean): void {
    const state = stateFor(sessionId)
    if (state.stopped === stopped) return
    state.stopped = stopped
    publish(state)
}

/** When the oldest row whose wait is not up matures, by the wall clock; null when none is waiting its time. */
export function parkedDueAt(sessionId: string): number | null {
    const state = states.get(sessionId)
    if (!state || state.stopped) return null
    let first: number | null = null
    for (const [key, stamp] of state.stamped) {
        if (stamp <= state.due) continue
        const at = state.stampedAt.get(key)
        if (at === undefined) continue
        const dueAt = at + PARKED_AFTER_MS
        if (first === null || dueAt < first) first = dueAt
    }
    return first
}

/** Take as up every wait whose time has come by the wall clock. */
export function markParkedDue(sessionId: string): void {
    const state = states.get(sessionId)
    if (!state) return
    const now = Date.now()
    let due = state.due
    for (const [key, stamp] of state.stamped) {
        const at = state.stampedAt.get(key)
        if (stamp > due && at !== undefined && at + PARKED_AFTER_MS <= now) due = Math.max(due, stamp)
    }
    if (due === state.due) return
    state.due = due
    publish(state)
}

export function subscribeParked(sessionId: string, listener: () => void): () => void {
    const state = stateFor(sessionId)
    state.listeners.add(listener)
    return () => {
        state.listeners.delete(listener)
    }
}

export function getParkedSnapshot(sessionId: string): ParkedSnapshot {
    return states.get(sessionId)?.snapshot ?? NO_SNAPSHOT
}

/** Whether this waiting row is parked: not on its way until it is sent. Read as a row is drawn. */
export function isRowParked(sessionId: string, row: DecryptedMessage): boolean {
    const state = states.get(sessionId)
    if (!state || state.snapshot.rows.length === 0) return false
    return state.snapshot.rows.some((parked) => waitingRowKey(parked) === waitingRowKey(row))
}

/** What is parked in the session, read by what draws or sends it; a new value when that changes. */
export function useParked(sessionId: string): ParkedSnapshot {
    const subscribe = useCallback((listener: () => void) => subscribeParked(sessionId, listener), [sessionId])
    const getSnapshot = useCallback(() => getParkedSnapshot(sessionId), [sessionId])
    return useSyncExternalStore(subscribe, getSnapshot, () => NO_SNAPSHOT)
}

/** Back to nothing parked anywhere: what a test starts from, between its cases. */
export function resetParkedMessages(): void {
    states.clear()
}
