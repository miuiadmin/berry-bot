import { useCallback, useEffect, useId, useRef, useSyncExternalStore, type KeyboardEvent } from 'react'
import type { ApiClient } from '@/api/client'
import { useParkedScheduled, useWaitingPlacement } from '@/hooks/useQueuedMessages'
import { useSessionTasks } from '@/hooks/queries/useSessionTasks'
import { useMinuteTick } from '@/hooks/useMinuteTick'
import { formatPendingTabTime, summarizePendingPanel } from '@/lib/pendingPanel'
import { formatFutureRelativeTime, formatScheduledFireLabel } from '@/lib/scheduledTime'
import { isQueuedOperationPending, subscribeQueuedOperation } from '@/lib/queued-edit-recovery'
import { useTranslation } from '@/lib/use-translation'
import { useOptionalQueuedMessageActions } from '@/components/AssistantChat/queuedMessageActions'
import { ClockIcon } from '@/components/AssistantChat/queuedRowParts'
import { PendingSection } from '@/components/AssistantChat/PendingSection'
import { ScheduledSendRow } from '@/components/AssistantChat/ScheduledSendRow'
import { WaitingRow } from '@/components/AssistantChat/WaitingRow'
import { SessionTaskList } from '@/components/AssistantChat/SessionTaskList'
import {
    THREAD_SIDE_PANEL_HEADER_CLASS,
    THREAD_SIDE_PANEL_WITH_SCRIM_STRIP_CLASS,
    ThreadSidePanelCloseButton,
    ThreadSidePanelEdge,
    ThreadSidePanelScrim,
    isThreadSidePanelScrim,
} from '@/components/AssistantChat/ThreadSidePanel'

/**
 * On the thread's right edge, halfway down, over whatever is drawn there: as small as it can be read,
 * since it covers that much of the conversation for as long as there is something to show.
 */
const TAB_CLASS = 'absolute right-0 top-1/2 z-20 flex -translate-y-1/2 flex-col items-center gap-0.5 rounded-l-xl border border-r-0 border-[var(--app-border)] bg-[var(--app-bg)]/90 px-1 py-1.5 text-[var(--app-fg)] shadow-sm backdrop-blur hover:bg-[var(--app-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--app-link)]'

/**
 * What is still ahead of the conversation, in one place behind a tab on the thread's right edge:
 * the messages sent while the agent was working, which wait for their turn; the messages scheduled
 * for a time still ahead; and the session's tasks. None of it takes room from the conversation,
 * which was the point: the two bars that used to sit above the composer left 135 px of thread on a
 * phone with one task, one queued message and one scheduled send.
 *
 * The tab says how many things wait there and when the next one goes out by itself, and carries a
 * mark when a task is held up. It is not drawn while there is nothing to show. A press opens the
 * panel over the thread (see ThreadSidePanel), with the same ✎ and ✕ on a waiting or a scheduled
 * message as the thread's bubble has, and the same actions on a task as the bar had. On a phone the
 * panel stops short of the left edge, so that there is a strip of scrim to press to close it.
 *
 * The panel closes on its scrim, its ✕, Escape, when the last row is gone, and when the focus
 * leaves it (the user went back to the composer) — and not while the hub is still being asked
 * about a row of it (see `operationOut`). It starts closed every time a session is opened.
 */
export function PendingPanelHost(props: {
    api: ApiClient | null
    sessionId: string
    /** The agent is working: a message sent now waits in the panel, not in the thread. */
    agentBusy: boolean
    /** The panel is open. The session keeps this: opening it closes the conversation outline, and the other way round. */
    open: boolean
    onOpenChange: (open: boolean) => void
}) {
    const { t, locale } = useTranslation()
    // The waiting message in the thread is not this panel's; the others are.
    const { inPanel: waiting } = useWaitingPlacement(props.sessionId, props.agentBusy)
    const scheduled = useParkedScheduled(props.sessionId)
    const { tasks, error, unsupported, refetch } = useSessionTasks(props.api, props.sessionId)
    const queuedActions = useOptionalQueuedMessageActions()
    // A hub without the task routes answers 404, which is no failure: there the panel is the scheduled sends' alone.
    const tasksFailed = error !== null && !unsupported
    // The tab says when the next one goes out. That is read against the clock, so it is read again every minute.
    useMinuteTick(scheduled.length + tasks.length > 0 || tasksFailed)
    const summary = summarizePendingPanel(scheduled, waiting, tasks, tasksFailed, Date.now())

    const baseId = useId()
    const waitingHeadingId = `${baseId}-waiting`
    const scheduledHeadingId = `${baseId}-scheduled`
    const tasksHeadingId = `${baseId}-tasks`
    const panelRef = useRef<HTMLElement>(null)
    const tabRef = useRef<HTMLButtonElement>(null)
    // Set when the panel is closed from inside it or from its scrim, so that the focus goes back to the tab.
    const returnFocus = useRef(false)

    const close = useCallback(() => {
        returnFocus.current = true
        props.onOpenChange(false)
    }, [props.onOpenChange])

    /**
     * A cancel, an edit or a "send now" asked of the hub for one of these rows is still out. While one
     * is, nothing is closed: the row is gone from the window for the moment (useCancelQueuedMessage
     * removes it before asking), and a hub that could not cancel it puts it back with its answer — into
     * a panel that would otherwise have closed on being empty.
     */
    const operationOut = useSyncExternalStore(
        useCallback((listener) => subscribeQueuedOperation(props.sessionId, listener), [props.sessionId]),
        useCallback(() => isQueuedOperationPending(props.sessionId), [props.sessionId]),
        () => false,
    )

    // Nothing left to show: the panel goes with it.
    useEffect(() => {
        if (props.open && !summary.visible && !operationOut) props.onOpenChange(false)
    }, [props.open, summary.visible, operationOut, props.onOpenChange])

    // Open, the panel takes the focus itself. That does two things: the composer lets go of it (on a
    // phone the keyboard goes with it), and Escape reaches the panel after a click, which does not
    // always land the focus on what was clicked. Only as it opens: from then on the focus is the
    // user's to move, inside the panel.
    useEffect(() => {
        if (!props.open) return
        panelRef.current?.focus({ preventScroll: true })
    }, [props.open])

    // The focus leaving the panel closes it: the user went back to the composer. The scrim is not
    // a leaving: a press on it lands the focus there first, and the press itself closes the panel —
    // with the focus going back to the tab, which this way would not.
    useEffect(() => {
        if (!props.open) return
        const panel = panelRef.current
        const onFocusIn = (event: FocusEvent) => {
            if (isThreadSidePanelScrim(event.target)) return
            if (event.target instanceof Node && panel && !panel.contains(event.target)) props.onOpenChange(false)
        }
        document.addEventListener('focusin', onFocusIn)
        return () => document.removeEventListener('focusin', onFocusIn)
    }, [props.open, props.onOpenChange])

    // Closed from within, the focus goes back to where it came from: the tab, if there is still one.
    useEffect(() => {
        if (props.open || !returnFocus.current) return
        returnFocus.current = false
        tabRef.current?.focus({ preventScroll: true })
    }, [props.open])

    const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
        // Not the Escape that dismisses an IME's candidate list: typing a prompt in Chinese or Japanese needs it.
        if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return
        event.preventDefault()
        close()
    }

    if (props.open) {
        if (!summary.visible) return null
        const next = summary.nextAt === null ? null : formatScheduledFireLabel(summary.nextAt, t)
        return (
            <>
                <ThreadSidePanelScrim closeLabel={t('pendingPanel.close')} onClose={close} />
                <aside
                    ref={panelRef}
                    id={baseId}
                    role="dialog"
                    aria-label={t('pendingPanel.title')}
                    tabIndex={-1}
                    onKeyDown={onKeyDown}
                    data-testid="pending-panel"
                    className={`${THREAD_SIDE_PANEL_WITH_SCRIM_STRIP_CLASS} outline-none`}
                >
                    <ThreadSidePanelEdge />
                    <div className={THREAD_SIDE_PANEL_HEADER_CLASS}>
                        <div className="flex items-center gap-2">
                            <ClockIcon className="h-4 w-4 shrink-0 text-[var(--app-hint)]" />
                            <div className="min-w-0 flex-1">
                                <div className="text-sm font-medium text-[var(--app-fg)]">{t('pendingPanel.title')}</div>
                                {next ? (
                                    <div className="truncate text-xs text-[var(--app-hint)]">{t('pendingPanel.next', { when: next })}</div>
                                ) : null}
                            </div>
                            <ThreadSidePanelCloseButton closeLabel={t('pendingPanel.close')} onClose={close} />
                        </div>
                    </div>
                    <div className="app-scroll-y min-h-0 flex-1 p-3">
                        <div className="flex flex-col gap-4">
                            {waiting.length > 0 ? (
                                <PendingSection id={waitingHeadingId} icon={<ClockIcon />} title={t('pendingPanel.waiting')} count={waiting.length}>
                                    <ul className="flex flex-col gap-1.5" aria-labelledby={waitingHeadingId}>
                                        {waiting.map((msg, index) => (
                                            <WaitingRow key={msg.localId ?? msg.id} msg={msg} position={index + 1} actions={queuedActions?.row(msg)} />
                                        ))}
                                    </ul>
                                </PendingSection>
                            ) : null}
                            {scheduled.length > 0 ? (
                                <PendingSection id={scheduledHeadingId} icon={<ClockIcon />} title={t('pendingPanel.scheduled')} count={scheduled.length}>
                                    <ul className="flex flex-col gap-1.5" aria-labelledby={scheduledHeadingId}>
                                        {scheduled.map((msg) => (
                                            <ScheduledSendRow key={msg.localId ?? msg.id} msg={msg} actions={queuedActions?.row(msg)} />
                                        ))}
                                    </ul>
                                </PendingSection>
                            ) : null}
                            <SessionTaskList
                                api={props.api}
                                sessionId={props.sessionId}
                                headingId={tasksHeadingId}
                                tasks={tasks}
                                error={error}
                                unsupported={unsupported}
                                refetch={refetch}
                            />
                        </div>
                    </div>
                </aside>
            </>
        )
    }

    if (!summary.visible) return null
    const tabTime = summary.nextAt === null ? null : formatPendingTabTime(summary.nextAt, Date.now(), locale)
    const when = summary.nextAt === null ? '' : formatFutureRelativeTime(summary.nextAt, t) ?? ''
    let label = when
        ? t('pendingPanel.tabLabelNext', { count: summary.count, when })
        : t('pendingPanel.tabLabel', { count: summary.count })
    if (summary.needsAttention) label = `${label}. ${t('pendingPanel.attention')}`
    return (
        <button
            ref={tabRef}
            type="button"
            data-testid="pending-panel-tab"
            className={TAB_CLASS}
            aria-label={label}
            title={label}
            aria-haspopup="dialog"
            onClick={() => props.onOpenChange(true)}
        >
            <ClockIcon className="h-4 w-4" />
            <span className="text-xs font-semibold leading-none tabular-nums">{summary.count}</span>
            {tabTime ? <span className="text-[10px] leading-none text-[var(--app-hint)] tabular-nums">{tabTime}</span> : null}
            {/* The same amber mark the session list gives a turn that failed. */}
            {summary.needsAttention ? (
                <span className="absolute right-1 top-1 h-2 w-2 rounded-full bg-amber-500" aria-hidden="true" />
            ) : null}
        </button>
    )
}
