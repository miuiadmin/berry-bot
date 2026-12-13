import { useCallback, useEffect, useLayoutEffect, useMemo, useSyncExternalStore } from 'react'
import type { DecryptedMessage } from '@/types/api'
import { getMessageWindowState, subscribeMessageWindow } from '@/lib/message-window-store'
import { EMPTY_STATE } from '@/hooks/queries/useMessages'
import { useScheduledReleaseTick } from '@/hooks/useScheduledReleaseTick'
import { getAbortedSendsVersion, subscribeAbortedSends } from '@/lib/abortedSends'
import {
    forgetSettledWaiting,
    isParkedScheduled,
    isWaitingForAgent,
    placeWaitingMessages,
    sortQueuedMessages,
    waitingRowKey,
    type WaitingPlacement,
} from '@/lib/pending-messages'
import { judgeParked, markParkedDue, parkedDueAt, useParked } from '@/lib/parked-messages'
import { useStreamsTrusted } from '@/lib/streamLive'
import { useOptionalQueuedMessageActions } from '@/components/AssistantChat/queuedMessageActions'

type RowSelector = (messages: readonly DecryptedMessage[], now: number, sessionId: string) => DecryptedMessage[]

/** Every message the agent has not taken yet, in the order it takes them. */
const selectWaiting: RowSelector = (messages, now, sessionId) => {
    return sortQueuedMessages(messages.filter((row) => isWaitingForAgent(row, now, sessionId)), sessionId)
}

/** The messages scheduled for a time still ahead, soonest first: what the pending panel holds. */
const selectParked: RowSelector = (messages, now, sessionId) => {
    return sortQueuedMessages(messages.filter((row) => isParkedScheduled(row, now, sessionId)), sessionId)
}

type WindowRows = {
    messages: readonly DecryptedMessage[]
    /** The moment scheduled rows are judged against. */
    now: number
}

/**
 * The session's message window: a new value whenever a row may move between the thread, the pending
 * panel and nowhere — the window changed, a send was cancelled in flight, or a scheduled row fell due.
 */
function useWindowRows(sessionId: string): WindowRows {
    const state = useSyncExternalStore(
        useCallback((listener) => subscribeMessageWindow(sessionId, listener), [sessionId]),
        useCallback(() => getMessageWindowState(sessionId), [sessionId]),
        () => EMPTY_STATE
    )
    const abortedSendsVersion = useSyncExternalStore(subscribeAbortedSends, getAbortedSendsVersion, getAbortedSendsVersion)
    // One clock for the session, read by the thread and the panel alike (see useScheduledReleaseTick).
    const now = useScheduledReleaseTick(sessionId, state.messages)
    return useMemo(() => ({ messages: state.messages, now }), [state, abortedSendsVersion, now])
}

/** The messages scheduled for a time still ahead: not sent yet, so only in the pending panel. */
export function useParkedScheduled(sessionId: string): DecryptedMessage[] {
    const window = useWindowRows(sessionId)
    return useMemo(() => selectParked(window.messages, window.now, sessionId), [window, sessionId])
}

/**
 * Where the messages waiting for the agent are drawn (the rule is `placeWaitingMessages`): at most
 * one in the thread, the rest in the pending panel. While the agent is working the thread has
 * none, unless a message it already showed is still waiting.
 *
 * The thread and the panel each read this for themselves; which rows the thread has shown is
 * remembered per session, so the two never disagree about a row.
 *
 * The same rows are judged here for which of them are parked (`lib/parked-messages`): read again
 * when that changes, so a row never says it is on its way while it is parked, or the reverse.
 */
export function useWaitingPlacement(sessionId: string, agentBusy: boolean): WaitingPlacement {
    const window = useWindowRows(sessionId)
    // Read for its change: it makes this component read the rows and their actions again, and
    // has the next row whose wait is up looked for.
    const parked = useParked(sessionId)
    // Whether the agent's being free is worth judging by. It is the hub's word as of now while a stream of
    // the page is up; while none is and the session is online it is a word from before, and the REST tail
    // sync still brings rows without the events that say what became of them — an agent shown answering a
    // row the page had just called "stopped, not sent" (so the row's Send could have sent it twice).
    // A session that is offline needs no stream to know its agent is not taking anything, and a stop the
    // hub answered for is its own word.
    const offline = useOptionalQueuedMessageActions()?.sessionOffline === true
    const streamsTrusted = useStreamsTrusted()
    const judgeTheAgent = agentBusy || offline || parked.stopped || streamsTrusted
    const { placement, waiting } = useMemo(() => {
        const waiting = selectWaiting(window.messages, window.now, sessionId)
        const placement = placeWaitingMessages(waiting, agentBusy, sessionId)
        const waitingKeys = new Set(waiting.map(waitingRowKey))
        forgetSettledWaiting(sessionId, (key) => {
            if (waitingKeys.has(key)) return false
            // Only a row the window still holds, and no longer as a waiting one, is settled for
            // good; one it does not hold at all may be back next tick (a refused cancel puts it back).
            const row = window.messages.find((message) => waitingRowKey(message) === key)
            return row !== undefined && !isWaitingForAgent(row, window.now, sessionId)
        })
        return { placement, waiting }
    }, [window, agentBusy, sessionId])
    // After the rows are placed, since judging them tells whoever reads them. Not while the agent's being
    // free is not the hub's word as of now: what was parked stays as it was, and nothing new is.
    useLayoutEffect(() => {
        if (judgeTheAgent) judgeParked(sessionId, waiting, agentBusy)
    }, [sessionId, waiting, agentBusy, judgeTheAgent])
    // A row seen waiting with the agent free is parked once its time is up.
    useEffect(() => {
        if (!judgeTheAgent) return
        const dueAt = parkedDueAt(sessionId)
        if (dueAt === null) return
        const timer = setTimeout(() => markParkedDue(sessionId), Math.max(0, dueAt - Date.now()))
        return () => clearTimeout(timer)
    }, [sessionId, waiting, agentBusy, parked, judgeTheAgent])
    return placement
}
