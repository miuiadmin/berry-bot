import { useSelectedSessionSeen } from '@/hooks/useSelectedSessionSeen'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ThreadPrimitive, unstable_useThreadMessageIds, useAuiState } from '@assistant-ui/react'
import type { ComponentProps } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import type { HappyRuntimeExtras } from '@/lib/assistant-runtime'
import type { Session, SessionContentMatch, SessionMetadataSummary } from '@/types/api'
import type { ConversationOutlineItem } from '@/chat/outline'
import {
    findConversationMessageAnchor,
    findConversationMessageTextRange,
    getConversationMessageAnchorId
} from '@/chat/outline'
import { formatMessageTimestampTitle, formatOutlineTimestamp } from '@/chat/presentation'
import {
    HappyChatProvider,
    type OlderHistoryLoadResult
} from '@/components/AssistantChat/context'
import { HappyAssistantMessage } from '@/components/AssistantChat/messages/AssistantMessage'
import { HappyUserMessage } from '@/components/AssistantChat/messages/UserMessage'
import { HappySystemMessage } from '@/components/AssistantChat/messages/SystemMessage'
import { FloatingStatusPill } from '@/components/FloatingStatusPill'
import { NoticeCard } from '@/components/NoticeCard'
import { AlertTriangleIcon } from '@/components/ToolCard/icons'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/Spinner'
import { getToolCardDisplayPresentation, useToolCardDisplayMode } from '@/hooks/useToolCardDisplayMode'
import { useTranslation } from '@/lib/use-translation'
import { highlightCodeBlocksNow } from '@/lib/shiki'
import { CloseIcon } from '@/components/icons'
import { ShareTurnDialog } from '@/components/AssistantChat/ShareTurnDialog'
import { getSessionModelLabel } from '@/lib/sessionModelLabel'
import { getSessionTitle } from '@/lib/sessionTitle'
import { isFastServiceTier } from '@/components/AssistantChat/codexFastMode'
import type { MessageWindowLoadStatus, OlderLoadOutcome, PageLoadError } from '@/lib/message-window-store'
import { useSessionHeaderMetadata } from '@/hooks/useSessionHeaderMetadata'
import { useMachines } from '@/hooks/queries/useMachines'
import { useMachineLabels } from '@/hooks/useMachineLabels'
import { resolveSessionHeaderMachineLabel } from '@/components/SessionHeader'
import { getSessionProjectLabel, getSessionProjectPath } from '@/lib/sessionProjectLabel'
import { formatRelativeTime } from '@/lib/relativeTime'
import { formatSessionHeaderTimestamp } from '@/lib/sessionHeaderTimestamp'
import { getShareTurnReasoningLabel, selectShareTurnMetadata } from '@/lib/shareTurnMetadata'
import { useTransientScrollbar } from '@/hooks/useTransientScrollbar'
import { queryKeys } from '@/lib/query-keys'
import {
    DEFAULT_PAGE_LATENCY_MS,
    FORWARD_PAGE_RETRY_INTERVAL_MS,
    HISTORY_PRELOAD_MARGIN_PX,
    MAX_PRELOAD_MARGIN_PX,
    MIN_COVERAGE_PROGRESS_PX,
    READING_ANCHOR_COMPENSATE_MIN_PX,
    READING_ANCHOR_MOVE_MAX_VIEWPORTS,
    ReadingAnchorTracker,
    ShortWindowAutoPageBudget,
    UpwardVelocityTracker,
    forwardPageRequestAllowed,
    nextLatencyEma,
    predictivePreloadMarginPx,
    readingAnchorShiftPx,
    resolveScrollAnchorTarget,
    scrollTopAtDistanceFromTail
} from './timelineScrollModel'
import { useSessionInputTranslation } from '@/hooks/useSessionInputTranslation'
import { useMinuteTick } from '@/hooks/useMinuteTick'
import { matchesSearchQuery } from '@berry/protocol'
import { playUserBubbleEntrance } from '@/lib/userBubbleEntrance'
import { PendingUserMessages } from '@/components/AssistantChat/PendingUserMessages'
import {
    THREAD_SIDE_PANEL_CLASS,
    THREAD_SIDE_PANEL_HEADER_CLASS,
    ThreadSidePanelCloseButton,
    ThreadSidePanelEdge,
    ThreadSidePanelScrim,
} from '@/components/AssistantChat/ThreadSidePanel'
import { deadlinePassed } from '@berry/protocol/wait'
import { useRenderTiming } from '@/hooks/useRenderTiming'


export const SEARCH_TARGET_SCROLL_CLEANUP_MS = 1_600
export const PENDING_REQUEST_TARGET_CLEANUP_MS = 1_800

export type ScrollAnchor = {
    id: string
    topOffset: number
}

export type PrependAnchorMetrics = {
    bottomOffset: number
    height: number
}

export type PendingScrollRestore = {
    runId: number
    anchor: ScrollAnchor | null
    prependFirstCardMetrics: PrependAnchorMetrics | null
    scrollTop: number
    scrollHeight: number
    targetHistoryVersion: number | null
    preserveTail: boolean
}

export type HistoryLoadSource = 'coverage' | 'user' | 'consumer'
export type PullToLoadState = 'idle' | 'pulling' | 'ready'

export type HistoryLoaderState = {
    runId: number
    phase: 'idle' | 'loading' | 'backoff' | 'awaiting-render'
    source: HistoryLoadSource | null
    failureCount: number
    autoPaused: boolean
}

export type SearchTargetPhase = 'idle' | 'loading' | 'waiting-runtime' | 'waiting-render' | 'complete' | 'failed'

export type ShareTurnState = {
    id: number
    snapshots: ShareTurnSnapshot[]
    sourceContentWidth: number | null
} | null

export type ShareTurnSnapshot = {
    html: string
    text: string
    role?: 'user' | 'assistant'
}

export function isNestedScrollEvent(event: Event): boolean {
    const target = event.target
    const element = typeof Element !== 'undefined' && target instanceof Element
        ? target
        : typeof Node !== 'undefined' && target instanceof Node
            ? target.parentElement
            : null
    return element?.closest('[data-berry-nested-scroll="true"]') != null
}

export function findNearestMessageElement(content: HTMLElement, clientY?: number): HTMLElement | null {
    const messages = Array.from(content.querySelectorAll('.happy-thread-messages > [id]'))
        .filter((element): element is HTMLElement => element instanceof HTMLElement)
    if (messages.length === 0) return null
    if (typeof clientY !== 'number' || !Number.isFinite(clientY)) {
        return messages[messages.length - 1] ?? null
    }

    let best: HTMLElement | null = null
    let bestDistance = Number.POSITIVE_INFINITY
    for (const message of messages) {
        const rect = message.getBoundingClientRect()
        const distance = clientY < rect.top
            ? rect.top - clientY
            : clientY > rect.bottom
                ? clientY - rect.bottom
                : 0
        if (distance < bestDistance) {
            best = message
            bestDistance = distance
        }
    }
    return best
}

export function prependMissingUserSnapshot(
    snapshots: ShareTurnSnapshot[],
    fallbackSnapshot?: ShareTurnSnapshot
): ShareTurnSnapshot[] {
    const hasUser = snapshots.some((snapshot) =>
        snapshot.role === 'user' || snapshot.html.includes('data-berry-message-role="user"')
    )
    if (hasUser || fallbackSnapshot?.role !== 'user' || fallbackSnapshot.text.trim().length === 0) {
        return snapshots
    }
    return [fallbackSnapshot, ...snapshots]
}

export const MESSAGE_ANCHOR_SELECTOR = '.happy-thread-messages > [id]'

export function prefersReducedMotion(): boolean {
    try {
        return typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    } catch {
        return false
    }
}
export const SEARCH_TARGET_HIGHLIGHT_CLASS = 'berry-message-search-target'
export const PENDING_REQUEST_TARGET_HIGHLIGHT_CLASS = 'berry-message-pending-target'
export const SEARCH_TARGET_MATCH_ATTRIBUTE = 'data-berry-source-search-match'
export const SEARCH_TARGET_QUERY_RETRY_DELAY_MS = 75
export const MAX_SEARCH_TARGET_QUERY_RETRIES = 80
export const MAX_SEARCH_TARGET_CONTEXT_RETRIES = 3
export const MAX_SEARCH_TARGET_RENDER_RETRIES = 120
export const SEARCH_TARGET_SCROLL_DELAYS_MS = [
    0, 16, 50, 120, 250, 500, 900, 1400, 2200, 3500, 5000, 7000,
    10_000, 15_000, 22_000, 30_000, 45_000
] as const
// Resume tail-following only once the user has actually reached the bottom.
// A wider proximity threshold makes a downward-reading user enter tail mode
// early; the next content/layout update then snaps the viewport to the end.
export const AUTO_SCROLL_RESUME_THRESHOLD_PX = 1
export const MANUAL_SCROLL_EPSILON_PX = 1
export const INITIAL_SCROLL_SETTLE_MS = 1800
export const INITIAL_SCROLL_SETTLE_DELAYS_MS = [0, 16, 50, 120, 250, 500, 900, 1400, 1800] as const
// HISTORY_PRELOAD_MARGIN_PX and the predictive-scroll budgets live in
// ./timelineScrollModel (imported above): one source for the model and its
// tests.
// Bounded backoff for the same logical history load. A failed page leaves the
// viewport geometry unchanged, so no new scroll/resize signal is guaranteed.
export const COVERAGE_FAILURE_RETRY_DELAY_MS = 1000
export const MAX_COVERAGE_LOAD_RETRIES = 3
// Show feedback early, but require a deliberate pull before release loads.
export const TOP_PULL_FEEDBACK_PX = 16
export const TOP_PULL_TRIGGER_PX = 64
// Silence between wheel events that marks the end of one upward gesture.
// Trackpads emit a burst per swipe; one signal is enough to restart a paused
// run after its bounded retry budget is exhausted.
export const WHEEL_GESTURE_GAP_MS = 250
// A swipe that began on the loading skeleton counts as one gesture across a
// longer silence: the first render of the rows can stall the main thread past
// the ordinary gesture gap, splitting a single trackpad swipe in two.
export const WHEEL_SKELETON_CONTINUATION_GAP_MS = 600
export const POINTER_CANCEL_INTENT_WINDOW_MS = 750
// How long after the reader's last scroll input a fling of theirs can still be
// running: a released finger keeps the viewport moving for about this long.
export const SCROLL_INPUT_RECENCY_MS = 2000
// A viewport that leaves the tail with no scroll input at all, this close to a
// new window being applied, moved because its content did. It follows the tail
// again rather than staying parked on the rows that change brought in.
export const WINDOW_CHURN_MS = 1500
export const UPWARD_SCROLL_KEYS = new Set(['ArrowUp', 'PageUp', 'Home'])

export function getPullToLoadState(distancePx: number): PullToLoadState {
    if (distancePx >= TOP_PULL_TRIGGER_PX) {
        return 'ready'
    }
    if (distancePx >= TOP_PULL_FEEDBACK_PX) {
        return 'pulling'
    }
    return 'idle'
}

export type ScrollIntent = {
    distanceFromBottom: number
    isNearBottom: boolean
    isScrollingUp: boolean
    isScrollingDown: boolean
}

export type LocateOutlineTargetOptions = {
    targetMessageId: string
    findTarget: (anchorId: string) => HTMLElement | null
    hasMoreMessages: () => boolean
    loadOlderPreservingScroll: () => Promise<boolean>
}

export function getScrollIntent(params: {
    scrollTop: number
    scrollHeight: number
    clientHeight: number
    previousScrollTop: number
    thresholdPx?: number
}): ScrollIntent {
    const thresholdPx = params.thresholdPx ?? AUTO_SCROLL_RESUME_THRESHOLD_PX
    const distanceFromBottom = params.scrollHeight - params.scrollTop - params.clientHeight
    return {
        distanceFromBottom,
        isNearBottom: distanceFromBottom <= thresholdPx,
        isScrollingUp: params.scrollTop < params.previousScrollTop - MANUAL_SCROLL_EPSILON_PX,
        isScrollingDown: params.scrollTop > params.previousScrollTop + MANUAL_SCROLL_EPSILON_PX
    }
}

export function shouldShowScrollToBottomButton(intent: ScrollIntent): boolean {
    return !intent.isNearBottom
}

export function getScrollToBottomButtonVisibility(
    _wasVisible: boolean,
    intent: ScrollIntent
): boolean {
    return shouldShowScrollToBottomButton(intent)
}

export function shouldRenderScrollToBottomButton(
    isVisible: boolean,
    unseenCount: number
): boolean {
    return isVisible && unseenCount === 0
}

export function shouldCancelInitialScrollSettling(
    intent: ScrollIntent,
    hasExplicitUpwardIntent: boolean
): boolean {
    return hasExplicitUpwardIntent
        && intent.isScrollingUp
        && intent.distanceFromBottom > MANUAL_SCROLL_EPSILON_PX
}

/**
 * Recover the raw message id behind a scroll anchor so the store can protect
 * that row from trimming.
 *
 * Parsing the rendered DOM id is not enough: a streamed Pi assistant card
 * carries its *stream* id there, while the store matches canonical
 * `message.id` / `localId`. Prefer the source metadata the renderer already
 * emits, and fall back to the id only for kinds that embed a raw id.
 */
export function anchorMessageIdFromAnchor(anchor: ScrollAnchor | null): string | null {
    if (!anchor) return null

    const element = document.getElementById(anchor.id)
    if (element) {
        const own = element
            .closest('[data-berry-source-message-id]')
            ?.getAttribute('data-berry-source-message-id')
        if (own) return own

        for (const attribute of ['data-berry-source-part-message-ids', 'data-berry-source-message-ids']) {
            const ids = element.closest(`[${attribute}]`)?.getAttribute(attribute)
            const first = ids?.split(/\s+/).filter(Boolean)[0]
            if (first) return first
        }
    }

    const withoutPrefix = anchor.id.replace(/^berry-message-/, '')
    const parts = withoutPrefix.split(':')
    return parts.length > 1 ? parts[1]! : null
}

export function captureScrollAnchor(viewport: HTMLElement): ScrollAnchor | null {
    const viewportRect = viewport.getBoundingClientRect()
    const messages = Array.from(viewport.querySelectorAll<HTMLElement>(MESSAGE_ANCHOR_SELECTOR))
    for (const message of messages) {
        const rect = message.getBoundingClientRect()
        if (rect.bottom > viewportRect.top && rect.top < viewportRect.bottom) {
            return {
                id: message.id,
                topOffset: rect.top - viewportRect.top
            }
        }
    }
    return null
}

export function capturePrependFirstCardMetrics(
    viewport: HTMLElement,
    anchor: ScrollAnchor | null
): PrependAnchorMetrics | null {
    const firstMessage = viewport.querySelector<HTMLElement>(MESSAGE_ANCHOR_SELECTOR)
    if (!anchor || !firstMessage || firstMessage.id !== anchor.id) {
        return null
    }
    const viewportRect = viewport.getBoundingClientRect()
    const rect = firstMessage.getBoundingClientRect()
    return {
        bottomOffset: rect.bottom - viewportRect.top,
        height: rect.height
    }
}

export function restoreScrollAnchor(viewport: HTMLElement, anchor: ScrollAnchor): boolean {
    // Resolution falls back to the row carrying the anchor's source message
    // id: a page that merges tool rows into one group rewrites the row id,
    // and the merged card keeps the ids of every row it absorbed.
    const target = resolveScrollAnchorTarget(viewport, anchor)
    if (!target) {
        return false
    }
    const viewportRect = viewport.getBoundingClientRect()
    const targetRect = target.getBoundingClientRect()
    viewport.scrollTop += targetRect.top - viewportRect.top - anchor.topOffset
    return true
}

/**
 * A user's own scroll gesture outranks every automatic placement of the
 * viewport. While a finger/mouse button is down, or just after a wheel/key
 * gesture, content growth must neither re-pin the tail nor freeze the
 * scroller to kill momentum.
 */
export type UserScrollPriority = {
    pointerActive: boolean
    touchActive: boolean
    until: number
}

export function hasUserScrollPriority(priority: UserScrollPriority | null | undefined, now = Date.now()): boolean {
    return Boolean(priority && (priority.pointerActive || priority.touchActive || priority.until > now))
}

/**
 * End an in-flight fling after programmatic scroll compensation. Native
 * momentum keeps its velocity across a programmatic scrollTop change, so a
 * fast upward fling that triggered an older-page load would carry straight
 * through the freshly prepended content once the anchor restore re-pins the
 * viewport ("jumps to a distant top"). Toggling the scroll container to
 * non-scrollable for one frame terminates the gesture; the viewport's
 * scrollbars are auto-hidden, so the toggle is not visible.
 */
export function cancelResidualScrollMomentum(viewport: HTMLElement): void {
    if (viewport.dataset.berryMomentumKill === '1') return
    viewport.dataset.berryMomentumKill = '1'
    const previous = viewport.style.overflow
    viewport.style.overflow = 'hidden'
    requestAnimationFrame(() => {
        viewport.style.overflow = previous
        delete viewport.dataset.berryMomentumKill
    })
}

export function hasAppliedHistoryVersion(
    pendingHistoryVersion: number,
    appliedHistoryVersion: number
): boolean {
    return appliedHistoryVersion > pendingHistoryVersion
}

export async function locateOutlineTargetMessage(options: LocateOutlineTargetOptions): Promise<HTMLElement | null> {
    const anchorId = getConversationMessageAnchorId(options.targetMessageId)
    let target = options.findTarget(anchorId)
    while (!target && options.hasMoreMessages()) {
        const loaded = await options.loadOlderPreservingScroll()
        if (!loaded) {
            break
        }
        target = options.findTarget(anchorId)
    }
    return target
}

export function createSearchMatchMarkerElement(sourceMessageId: string | null): HTMLElement {
    const marker = document.createElement('mark')
    marker.className = SEARCH_TARGET_HIGHLIGHT_CLASS
    marker.setAttribute(SEARCH_TARGET_MATCH_ATTRIBUTE, 'true')
    if (sourceMessageId) {
        marker.setAttribute('data-berry-source-message-id', sourceMessageId)
    }
    return marker
}

export function getSearchMatchTextSegments(range: Range): Array<{ node: Text; start: number; end: number }> {
    const segments: Array<{ node: Text; start: number; end: number }> = []
    const root = range.commonAncestorContainer.nodeType === Node.TEXT_NODE
        ? range.commonAncestorContainer.parentNode
        : range.commonAncestorContainer
    if (!root) return segments

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    let current: Node | null
    while ((current = walker.nextNode())) {
        const node = current as Text
        if (!range.intersectsNode(node)) continue
        const start = node === range.startContainer ? range.startOffset : 0
        const end = node === range.endContainer ? range.endOffset : node.data.length
        if (end > start) segments.push({ node, start, end })
    }
    return segments
}

export function createSearchMatchMarker(range: Range, sourceMessageId: string | null): HTMLElement | null {
    const marker = createSearchMatchMarkerElement(sourceMessageId)

    try {
        range.surroundContents(marker)
        return marker
    } catch {
        // Markdown can split one logical match across several text nodes,
        // such as `KV <strong>Cache</strong>`. Wrapping the entire range then
        // throws because it would partially contain the strong element. Wrap
        // each intersecting text segment instead so the matched text remains
        // visibly highlighted without disturbing the markdown structure.
        const markers: HTMLElement[] = []
        for (const segment of getSearchMatchTextSegments(range)) {
            const segmentMarker = createSearchMatchMarkerElement(sourceMessageId)
            const segmentRange = document.createRange()
            segmentRange.setStart(segment.node, segment.start)
            segmentRange.setEnd(segment.node, segment.end)
            try {
                segmentRange.surroundContents(segmentMarker)
                markers.push(segmentMarker)
            } catch {
                // Continue with other text nodes; a class-only card fallback
                // below still keeps the target visibly identifiable.
            }
        }
        if (markers.length > 0) return markers[0]!

        const fallback = range.commonAncestorContainer instanceof HTMLElement
            ? range.commonAncestorContainer
            : range.commonAncestorContainer.parentElement
        fallback?.classList.add(SEARCH_TARGET_HIGHLIGHT_CLASS)
        return fallback
    }
}

export function findScrollableAncestor(element: HTMLElement): HTMLElement | null {
    let current = element.parentElement
    while (current) {
        const overflowY = window.getComputedStyle(current).overflowY
        if (
            current.scrollHeight > current.clientHeight + 1
            && (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay')
        ) {
            return current
        }
        current = current.parentElement
    }
    return null
}

export function scrollSearchTargetIntoView(target: HTMLElement, preferredViewport?: HTMLElement | null): void {
    const viewport = preferredViewport ?? findScrollableAncestor(target)
    if (!viewport) {
        target.scrollIntoView({ block: 'center', behavior: 'smooth' })
        return
    }

    const targetRect = target.getBoundingClientRect()
    const viewportRect = viewport.getBoundingClientRect()
    const targetCenter = (targetRect.top + targetRect.bottom) / 2
    const viewportCenter = (viewportRect.top + viewportRect.bottom) / 2
    const maxScrollTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight)
    const nextScrollTop = Math.min(
        maxScrollTop,
        Math.max(0, viewport.scrollTop + targetCenter - viewportCenter)
    )
    viewport.scrollTo({ top: nextScrollTop, behavior: 'smooth' })
}

export function removeSearchMatchMarker(marker: HTMLElement, target: HTMLElement): void {
    if (marker === target) {
        marker.classList.remove(SEARCH_TARGET_HIGHLIGHT_CLASS)
        return
    }

    const parent = marker.parentNode
    if (!parent) return
    while (marker.firstChild) {
        parent.insertBefore(marker.firstChild, marker)
    }
    marker.remove()
    parent.normalize()
}

export function shouldLoadOlderForViewport(params: {
    scrollHeight: number
    clientHeight: number
    viewportTop: number
    sentinelTop: number
    sentinelBottom: number
    preloadMarginPx?: number
}): boolean {
    const preloadMarginPx = params.preloadMarginPx ?? HISTORY_PRELOAD_MARGIN_PX
    if (params.scrollHeight <= params.clientHeight + 1) {
        return true
    }
    return params.sentinelBottom >= params.viewportTop - preloadMarginPx
        && params.sentinelTop <= params.viewportTop + preloadMarginPx
}

export function getHistoryCoverageRetryDelay(deadline: number, now: number): number {
    return Math.max(0, deadline - now) + 16
}

export const SCROLL_TO_BOTTOM_BUTTON_CLASS = 'absolute bottom-0 right-2 z-10 h-6 w-6 rounded-full border-[var(--app-border)] bg-[var(--app-secondary-bg)] px-0 text-[var(--app-fg)] hover:bg-[var(--app-bg)]'

export function ScrollToBottomButton(props: { onClick: () => void; count?: number }) {
    const { t } = useTranslation()
    const hasCount = typeof props.count === 'number'
    const label = hasCount
        ? `${t('misc.newMessage', { n: props.count! })} — ${t('misc.scrollToBottom')}`
        : t('misc.scrollToBottom')
    const buttonClass = hasCount
        ? 'absolute bottom-0 right-2 z-10 h-6 w-6 rounded-full border-[var(--app-button)] bg-[var(--app-button)] px-0 text-[var(--app-button-text)] hover:opacity-90'
        : SCROLL_TO_BOTTOM_BUTTON_CLASS

    return (
        <Button
            variant="outline"
            type="button"
            onClick={props.onClick}
            aria-label={label}
            title={label}
            className={buttonClass}
        >
            {hasCount ? (
                <span className="translate-y-px text-[10px] font-semibold leading-none tabular-nums" aria-hidden="true">
                    {props.count! > 99 ? '99+' : props.count}
                </span>
            ) : (
                <svg
                    className="h-4 w-4 translate-y-px"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                >
                    <path d="m6 9 6 6 6-6" />
                </svg>
            )}
        </Button>
    )
}

export function NewMessagesIndicator(props: { count: number; onClick: () => void }) {
    if (props.count === 0) {
        return null
    }
    return <ScrollToBottomButton count={props.count} onClick={props.onClick} />
}

export function MessageSkeleton() {
    const { t } = useTranslation()
    const rows = [
        { align: 'end', width: 'w-2/3', height: 'h-10' },
        { align: 'start', width: 'w-3/4', height: 'h-12' },
        { align: 'end', width: 'w-1/2', height: 'h-9' },
        { align: 'start', width: 'w-5/6', height: 'h-14' }
    ]

    return (
        <div role="status" aria-live="polite">
            <span className="sr-only">{t('misc.loadingMessages')}</span>
            <div className="space-y-3 animate-pulse">
                {rows.map((row, index) => (
                    <div key={`skeleton-${index}`} className={row.align === 'end' ? 'flex justify-end' : 'flex justify-start'}>
                        <div className={`${row.height} ${row.width} rounded-xl bg-[var(--app-subtle-bg)]`} />
                    </div>
                ))}
            </div>
        </div>
    )
}

/**
 * The window's messages could not be loaded and there is no row to show: not
 * an empty conversation, which is what the empty thread used to look like,
 * with a line of the error's own words at the top of the list. The words are
 * the app's; the error itself stays in the window's `warning` for the
 * developer readouts and the telemetry.
 */
export function MessageLoadFailure(props: { retrying: boolean; onRetry?: () => void }) {
    const { t } = useTranslation()
    return (
        <div className="px-4 py-12">
            <NoticeCard
                inline
                testId="messages-load-failed"
                role="alert"
                tone="warning"
                icon={<AlertTriangleIcon className="h-4 w-4" />}
                title={t('message.loadFailed')}
            >
                <div>{t('message.loadFailedHint')}</div>
                {props.onRetry ? (
                    <button
                        type="button"
                        onClick={props.onRetry}
                        disabled={props.retrying}
                        className="mt-2 inline-flex h-7 items-center rounded-md border border-[var(--app-border)] bg-[var(--app-bg)] px-3 text-ui-sm text-[var(--app-fg)] transition-colors hover:bg-[var(--app-subtle-bg)] disabled:cursor-default disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-focus-ring)]"
                    >
                        {props.retrying ? t('message.retrying') : t('button.retry')}
                    </button>
                ) : null}
            </NoticeCard>
        </div>
    )
}

export const THREAD_MESSAGE_COMPONENTS = {
    UserMessage: HappyUserMessage,
    AssistantMessage: HappyAssistantMessage,
    SystemMessage: HappySystemMessage
} as const

export type ThreadMessageComponents = ComponentProps<typeof ThreadPrimitive.Unstable_MessageById>['components']

/**
 * The thread's loaded window can hold up to 800 rows (the reader's history
 * window); rendering every row in one commit is a main-thread long task on a
 * phone (measured: p95 1.5 s on a session page). The thread mounts only a
 * bounded tail window and grows it upward as the reader approaches the top;
 * the rows themselves stay in the store and the assistant-ui runtime, so the
 * data layer is untouched. Rows below are appended/streamed into the tail as
 * usual.
 */
export const THREAD_RENDER_WINDOW_ROWS = 4
export const THREAD_RENDER_WINDOW_STEP = 4
export const THREAD_RENDER_PRELOAD_PX = 300
export const THREAD_RENDER_REVEAL_LEAD = 8
export const THREAD_RENDER_EXPAND_GAP_MS = 60

/** Whether a runtime thread-message id (`kind:blockId`) carries a source message id. */
export function threadIdMatchesSourceMessage(threadMessageId: string, sourceMessageId: string): boolean {
    if (!threadMessageId || !sourceMessageId) return false
    return threadMessageId === sourceMessageId
        || threadMessageId.endsWith(`:${sourceMessageId}`)
        || threadMessageId.includes(`:${sourceMessageId}:`)
}

/** First row index a fresh thread mounts: the tail window, or 0 for a short thread. */
export function initialThreadRenderStart(total: number, windowRows: number = THREAD_RENDER_WINDOW_ROWS): number {
    return Math.max(0, total - Math.max(1, windowRows))
}

/**
 * Whether the guard above the mounted rows is close enough to the viewport to
 * take another step upward. The guard sits at the top of the content, so while
 * the reader is deep in the loaded window its rect top is far ABOVE the
 * viewport (negative offset) and it must not trigger; it comes into reach as
 * the reader scrolls up and its top approaches the viewport from above.
 */
export function threadWindowGuardInReach(
    guardTop: number,
    viewportTop: number,
    preloadPx: number = THREAD_RENDER_PRELOAD_PX,
): boolean {
    return guardTop >= viewportTop - preloadPx
}

export type ThreadRenderWindowHandle = {
    /** True while rows above the mounted window remain in the loaded messages. */
    isPartial(): boolean
    /** Mount one more step above the window (false when everything is mounted). */
    expandEarlier(rows?: number): boolean
    /** Mount every loaded row (explicit jumps / outline lookups). */
    expandAll(): boolean
    /** Mount the window that contains one exact thread-message id. */
    revealMessage(threadMessageId: string): boolean
    /** Mount the window that contains the first row matching a predicate. */
    revealMatching(predicate: (threadMessageId: string) => boolean): boolean
    /** Diagnostics: total thread messages after assistant-ui joining and current window start. */
    stats?: () => { total: number; start: number }
}

export type PendingWindowPrepend = { viewport: HTMLElement; scrollTop: number; scrollHeight: number }

// Not memoized on purpose (measured, prototype A): a thread re-render still walks
// this id list, but each ThreadPrimitive.Unstable_MessageById is memoized by
// assistant-ui and the rows bail out on the stable chat context. Wrapping the
// walk in memo() moved ~30ms of accounting from this component to "the rest of
// the commit" without shortening any commit, and it breaks the search-target
// tests, which drive a stubbed Unstable_MessageById through the parent's re-render.
/**
 * Render messages by stable id instead of their current array index.
 *
 * Rewind can replace a non-empty transcript with an empty one in a single
 * external-runtime update. Index-based providers may then ask assistant-ui
 * for message 0 while its lookup table is already empty. Stable id providers
 * unmount removed rows without consulting a stale index.
 */
export function ThreadMessagesById({
    components,
    anchorMessageIds,
    historyVersion = 0,
    onWindowShift,
    handleRef,
}: {
    components: ThreadMessageComponents
    /** Search/pending target ids whose rows must be mounted whenever they are loaded. */
    anchorMessageIds?: ReadonlyArray<string | null | undefined>
    /**
     * The thread's history generation (incremented when an older page is
     * loaded). A prepend with an unchanged generation is the initial tail
     * sync filling the loaded window behind the preview — it must not widen
     * the mounted window to hundreds of rows — while a generation bump is the
     * reader's history load and keeps every mounted row plus the new page.
     */
    historyVersion?: number
    /** The window's local prepend restored scrollTop; re-adopt the reading anchor. */
    onWindowShift?: () => void
    handleRef?: { current: ThreadRenderWindowHandle | null }
}) {
    const messageIds = unstable_useThreadMessageIds()
    const total = messageIds.length
    const [windowStart, setWindowStart] = useState<{ id: string | null; index: number }>({ id: null, index: 0 })
    const stateRef = useRef({ start: 0, total: 0, ids: messageIds as readonly string[] })
    const prevStateRef = useRef<{ first: string | null; count: number; start: number; historyVersion: number }>({
        first: null,
        count: 0,
        start: 0,
        historyVersion: 0,
    })
    const topGuardRef = useRef<HTMLDivElement | null>(null)
    const pendingPrependRef = useRef<PendingWindowPrepend | null>(null)
    const lastAutoExpandAtRef = useRef(0)
    const expandRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

    let resolvedStart: number
    if (total === 0) {
        resolvedStart = 0
    } else if (windowStart.id !== null) {
        const found = messageIds.indexOf(windowStart.id)
        resolvedStart = found >= 0
            ? found
            : Math.min(Math.max(0, windowStart.index), Math.max(0, total - THREAD_RENDER_WINDOW_ROWS))
    } else {
        resolvedStart = initialThreadRenderStart(total)
    }

    // An older page the reader asked for prepended while everything loaded was
    // mounted: keep every row — the new older page too — instead of sliding the
    // window over the reader's place. The initial tail sync's reconcile also
    // adds rows above the first preview page, but it does not bump
    // `historyVersion`: that is the tail filling in behind the preview and
    // keeps the bounded tail window (widening there mounted all 700–800 rows
    // on open — the exact long task this window exists to remove, 2026-12-29).
    if (total > 0) {
        const previous = prevStateRef.current
        const previousFirstIndex = previous.first !== null ? messageIds.indexOf(previous.first) : -1
        const prepended = previous.count > 0 && previousFirstIndex > 0
        const readerHistoryLoad = previous.historyVersion !== historyVersion
        if (prepended && readerHistoryLoad && previous.start === 0 && resolvedStart > 0) {
            resolvedStart = 0
            setWindowStart({ id: messageIds[0] ?? null, index: 0 })
        }
    }

    // A target row (a search hit, the current match, a pending request) sits
    // above the tail window: derive the wider start during render so the row is
    // mounted in the commit that needs it, then persist it so clearing the
    // target does not unmount rows under the reader.
    let start = resolvedStart
    if (anchorMessageIds && total > 0) {
        let neededStart: number | null = null
        for (const raw of anchorMessageIds) {
            const id = raw?.trim()
            if (!id) continue
            const index = messageIds.findIndex((threadId) =>
                threadId === id || threadIdMatchesSourceMessage(threadId, id))
            if (index < 0 || index >= resolvedStart) continue
            const needed = Math.max(0, index - THREAD_RENDER_REVEAL_LEAD)
            if (neededStart === null || needed < neededStart) neededStart = needed
        }
        if (neededStart !== null) {
            start = neededStart
            if (!pendingPrependRef.current) {
                const viewport = topGuardRef.current?.closest<HTMLElement>('[data-berry-thread-viewport]')
                if (viewport) {
                    pendingPrependRef.current = {
                        viewport,
                        scrollTop: viewport.scrollTop,
                        scrollHeight: viewport.scrollHeight,
                    }
                }
            }
            setWindowStart({ id: messageIds[neededStart] ?? null, index: neededStart })
        }
    }

    stateRef.current.start = start
    stateRef.current.total = total
    stateRef.current.ids = messageIds

    useEffect(() => {
        const first = messageIds[0] ?? null
        const previous = prevStateRef.current
        const idsChanged = previous.first !== first || previous.count !== total
        prevStateRef.current = {
            first,
            count: total,
            start,
            // Only advance the history generation together with the ids: a
            // parent passing the new generation one render before the runtime
            // delivers the page must not consume the "reader history load"
            // signal before the rows it describes are here.
            historyVersion: idsChanged ? historyVersion : previous.historyVersion,
        }
    })

    const expandTo = useCallback((nextStartValue: number): boolean => {
        const state = stateRef.current
        if (nextStartValue >= state.start || state.total === 0) return false
        const next = Math.max(0, Math.min(nextStartValue, state.total))
        if (next >= state.start) return false
        const viewport = topGuardRef.current?.closest<HTMLElement>('[data-berry-thread-viewport]')
        if (viewport && !pendingPrependRef.current) {
            pendingPrependRef.current = {
                viewport,
                scrollTop: viewport.scrollTop,
                scrollHeight: viewport.scrollHeight,
            }
        }
        // Optimistic so repeated scroll events before the next commit expand once.
        state.start = next
        setWindowStart({ id: state.ids[next] ?? null, index: next })
        return true
    }, [])

    const handle = useMemo<ThreadRenderWindowHandle>(() => ({
        isPartial: () => stateRef.current.start > 0,
        expandEarlier: (rows = THREAD_RENDER_WINDOW_STEP) =>
            expandTo(stateRef.current.start - Math.max(1, rows)),
        expandAll: () => expandTo(0),
        revealMessage: (threadMessageId) => {
            const index = stateRef.current.ids.indexOf(threadMessageId)
            return index >= 0
                ? expandTo(Math.max(0, index - THREAD_RENDER_REVEAL_LEAD))
                : false
        },
        revealMatching: (predicate) => {
            const index = stateRef.current.ids.findIndex(predicate)
            return index >= 0
                ? expandTo(Math.max(0, index - THREAD_RENDER_REVEAL_LEAD))
                : false
        },
        stats: () => ({ total: stateRef.current.total, start: stateRef.current.start }),
    }), [expandTo])

    useEffect(() => {
        if (!handleRef) return
        handleRef.current = handle
        return () => {
            if (handleRef.current === handle) handleRef.current = null
        }
    }, [handleRef, handle])

    // A local prepend shifts every mounted row down by the new rows' height.
    // Browser scroll anchoring is disabled on message rows, so restore the
    // reader's place before paint.
    useLayoutEffect(() => {
        const pending = pendingPrependRef.current
        if (!pending) return
        pendingPrependRef.current = null
        if (!pending.viewport.isConnected) return
        const delta = pending.viewport.scrollHeight - pending.scrollHeight
        if (delta !== 0) {
            pending.viewport.scrollTop = pending.scrollTop + delta
        }
        onWindowShift?.()
    }, [start, onWindowShift])

    const partial = start > 0
    useEffect(() => {
        if (!partial) return
        const guard = topGuardRef.current
        const viewport = guard?.closest<HTMLElement>('[data-berry-thread-viewport]')
        if (!guard || !viewport || viewport.clientHeight <= 0) return

        const clearRetryTimer = () => {
            if (expandRetryTimerRef.current !== null) {
                clearTimeout(expandRetryTimerRef.current)
                expandRetryTimerRef.current = null
            }
        }
        const maybeExpand = () => {
            if (stateRef.current.start <= 0) return
            const viewportRect = viewport.getBoundingClientRect()
            const guardRect = guard.getBoundingClientRect()
            if (!threadWindowGuardInReach(guardRect.top, viewportRect.top)) return
            const now = Date.now()
            const elapsed = now - lastAutoExpandAtRef.current
            if (elapsed < THREAD_RENDER_EXPAND_GAP_MS) {
                expandRetryTimerRef.current = setTimeout(
                    maybeExpand,
                    THREAD_RENDER_EXPAND_GAP_MS - elapsed + 1,
                )
                return
            }
            if (expandTo(stateRef.current.start - THREAD_RENDER_WINDOW_STEP)) {
                lastAutoExpandAtRef.current = now
            }
        }
        const onViewportSized = () => maybeExpand()
        viewport.addEventListener('scroll', onViewportSized, { passive: true })
        window.addEventListener('resize', onViewportSized, { passive: true })
        maybeExpand()
        return () => {
            viewport.removeEventListener('scroll', onViewportSized)
            window.removeEventListener('resize', onViewportSized)
            clearRetryTimer()
        }
    }, [partial, start, expandTo])

    return (
        <>
            {partial ? (
                <div
                    ref={topGuardRef}
                    data-thread-render-guard="true"
                    className="h-px w-full"
                    aria-hidden="true"
                />
            ) : null}
            {messageIds.slice(start).map((messageId) => (
                <ThreadPrimitive.Unstable_MessageById
                    key={messageId}
                    messageId={messageId}
                    components={components}
                />
            ))}
        </>
    )
}

export function ConversationOutlinePanel(props: {
    items: readonly ConversationOutlineItem[]
    hasMoreMessages: boolean
    isLoadingMoreMessages: boolean
    onLoadMore: () => void
    onSelect: (item: ConversationOutlineItem) => void
    onClose: () => void
}) {
    const { t, locale } = useTranslation()
    const [searchQuery, setSearchQuery] = useState('')
    const normalizedSearchQuery = searchQuery.trim()
    const filteredItems = useMemo(() => {
        if (normalizedSearchQuery.length === 0) {
            return props.items
        }
        return props.items.filter((item) => (
            matchesSearchQuery(item.label, normalizedSearchQuery)
        ))
    }, [normalizedSearchQuery, props.items])

    return (
        <aside className={THREAD_SIDE_PANEL_CLASS} aria-label={t('session.outline.title')}>
            <ThreadSidePanelEdge />
            <div className={THREAD_SIDE_PANEL_HEADER_CLASS}>
                <div className="flex items-center gap-2">
                    <div className="relative min-w-0 flex-1">
                        <svg
                            xmlns="http://www.w3.org/2000/svg"
                            width="16"
                            height="16"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--app-hint)]"
                            aria-hidden="true"
                        >
                            <circle cx="11" cy="11" r="8" />
                            <path d="m21 21-4.3-4.3" />
                        </svg>
                        <input
                            type="search"
                            value={searchQuery}
                            onChange={(event) => setSearchQuery(event.target.value)}
                            placeholder={t('session.outline.searchPlaceholder')}
                            aria-label={t('session.outline.searchLabel')}
                            className="h-9 w-full rounded-md border border-[var(--app-border)] bg-[var(--app-bg)] py-2 pl-9 pr-3 text-sm text-[var(--app-fg)] outline-none placeholder:text-[var(--app-hint)] focus:border-[var(--app-link)] focus:ring-1 focus:ring-[var(--app-link)]"
                        />
                    </div>
                    {props.hasMoreMessages ? (
                        <Button
                            variant="outline"
                            onClick={props.onLoadMore}
                            disabled={props.isLoadingMoreMessages}
                            aria-busy={props.isLoadingMoreMessages}
                            aria-label={props.isLoadingMoreMessages ? t('misc.loading') : t('session.outline.loadOlder')}
                            title={props.isLoadingMoreMessages ? t('misc.loading') : t('session.outline.loadOlder')}
                            className="h-9 w-9 shrink-0 px-0"
                        >
                            {props.isLoadingMoreMessages ? (
                                <Spinner size="sm" label={null} className="text-current" />
                            ) : (
                                <span className="text-base leading-none" aria-hidden="true">↑</span>
                            )}
                        </Button>
                    ) : null}
                    <ThreadSidePanelCloseButton closeLabel={t('button.close')} onClose={props.onClose} />
                </div>
                {normalizedSearchQuery.length > 0 ? (
                    <div className="mt-1.5 text-right text-xs text-[var(--app-hint)]" aria-live="polite">
                        {t('session.outline.searchResults', {
                            matched: filteredItems.length,
                            total: props.items.length
                        })}
                    </div>
                ) : null}
            </div>

            <div className="app-scroll-y min-h-0 flex-1 p-2">
                {props.items.length === 0 ? (
                    <div className="px-2 py-8 text-center text-sm text-[var(--app-hint)]">
                        {t('session.outline.empty')}
                    </div>
                ) : filteredItems.length === 0 ? (
                    <div className="px-2 py-8 text-center text-sm text-[var(--app-hint)]">
                        {t('session.outline.noSearchResults')}
                    </div>
                ) : (
                    <div className="space-y-1">
                        {filteredItems.map((item) => {
                            const createdAt = new Date(item.createdAt)
                            return (
                                <button
                                    key={item.id}
                                    type="button"
                                    onClick={() => props.onSelect(item)}
                                    className="group block w-full min-w-0 rounded-md px-2 py-2 text-left transition-colors hover:bg-[var(--app-subtle-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]"
                                >
                                    <span className="flex min-w-0 items-center gap-2 text-[11px] font-medium tabular-nums text-[var(--app-hint)]">
                                        <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--app-button)]" aria-hidden="true" />
                                        <time
                                            dateTime={createdAt.toISOString()}
                                            title={formatMessageTimestampTitle(createdAt)}
                                            className="truncate"
                                        >
                                            {formatOutlineTimestamp(createdAt, locale)}
                                        </time>
                                    </span>
                                    <span className="mt-0.5 line-clamp-2 pl-4 text-sm leading-snug text-[var(--app-fg)]">
                                        {item.label}
                                    </span>
                                </button>
                            )
                        })}
                    </div>
                )}
            </div>
        </aside>
    )
}

// memo: re-renders only when one of its props changes (identity), not on every
// SessionChat render; the sync capsule / scroll state still update through the
// props that carry them.
