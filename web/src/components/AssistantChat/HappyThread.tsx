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

const SEARCH_TARGET_SCROLL_CLEANUP_MS = 1_600
const PENDING_REQUEST_TARGET_CLEANUP_MS = 1_800

type ScrollAnchor = {
    id: string
    topOffset: number
}

type PrependAnchorMetrics = {
    bottomOffset: number
    height: number
}

type PendingScrollRestore = {
    runId: number
    anchor: ScrollAnchor | null
    prependFirstCardMetrics: PrependAnchorMetrics | null
    scrollTop: number
    scrollHeight: number
    targetHistoryVersion: number | null
    preserveTail: boolean
}

type HistoryLoadSource = 'coverage' | 'user' | 'consumer'
type PullToLoadState = 'idle' | 'pulling' | 'ready'

type HistoryLoaderState = {
    runId: number
    phase: 'idle' | 'loading' | 'backoff' | 'awaiting-render'
    source: HistoryLoadSource | null
    failureCount: number
    autoPaused: boolean
}

type SearchTargetPhase = 'idle' | 'loading' | 'waiting-runtime' | 'waiting-render' | 'complete' | 'failed'

type ShareTurnState = {
    id: number
    snapshots: ShareTurnSnapshot[]
    sourceContentWidth: number | null
} | null

type ShareTurnSnapshot = {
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

function findNearestMessageElement(content: HTMLElement, clientY?: number): HTMLElement | null {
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

const MESSAGE_ANCHOR_SELECTOR = '.happy-thread-messages > [id]'

function prefersReducedMotion(): boolean {
    try {
        return typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    } catch {
        return false
    }
}
const SEARCH_TARGET_HIGHLIGHT_CLASS = 'berry-message-search-target'
const PENDING_REQUEST_TARGET_HIGHLIGHT_CLASS = 'berry-message-pending-target'
const SEARCH_TARGET_MATCH_ATTRIBUTE = 'data-berry-source-search-match'
const SEARCH_TARGET_QUERY_RETRY_DELAY_MS = 75
const MAX_SEARCH_TARGET_QUERY_RETRIES = 80
const MAX_SEARCH_TARGET_CONTEXT_RETRIES = 3
const MAX_SEARCH_TARGET_RENDER_RETRIES = 120
const SEARCH_TARGET_SCROLL_DELAYS_MS = [
    0, 16, 50, 120, 250, 500, 900, 1400, 2200, 3500, 5000, 7000,
    10_000, 15_000, 22_000, 30_000, 45_000
] as const
// Resume tail-following only once the user has actually reached the bottom.
// A wider proximity threshold makes a downward-reading user enter tail mode
// early; the next content/layout update then snaps the viewport to the end.
const AUTO_SCROLL_RESUME_THRESHOLD_PX = 1
const MANUAL_SCROLL_EPSILON_PX = 1
const INITIAL_SCROLL_SETTLE_MS = 1800
const INITIAL_SCROLL_SETTLE_DELAYS_MS = [0, 16, 50, 120, 250, 500, 900, 1400, 1800] as const
// HISTORY_PRELOAD_MARGIN_PX and the predictive-scroll budgets live in
// ./timelineScrollModel (imported above): one source for the model and its
// tests.
// Bounded backoff for the same logical history load. A failed page leaves the
// viewport geometry unchanged, so no new scroll/resize signal is guaranteed.
const COVERAGE_FAILURE_RETRY_DELAY_MS = 1000
const MAX_COVERAGE_LOAD_RETRIES = 3
// Show feedback early, but require a deliberate pull before release loads.
const TOP_PULL_FEEDBACK_PX = 16
const TOP_PULL_TRIGGER_PX = 64
// Silence between wheel events that marks the end of one upward gesture.
// Trackpads emit a burst per swipe; one signal is enough to restart a paused
// run after its bounded retry budget is exhausted.
const WHEEL_GESTURE_GAP_MS = 250
// A swipe that began on the loading skeleton counts as one gesture across a
// longer silence: the first render of the rows can stall the main thread past
// the ordinary gesture gap, splitting a single trackpad swipe in two.
const WHEEL_SKELETON_CONTINUATION_GAP_MS = 600
const POINTER_CANCEL_INTENT_WINDOW_MS = 750
// How long after the reader's last scroll input a fling of theirs can still be
// running: a released finger keeps the viewport moving for about this long.
const SCROLL_INPUT_RECENCY_MS = 2000
// A viewport that leaves the tail with no scroll input at all, this close to a
// new window being applied, moved because its content did. It follows the tail
// again rather than staying parked on the rows that change brought in.
const WINDOW_CHURN_MS = 1500
const UPWARD_SCROLL_KEYS = new Set(['ArrowUp', 'PageUp', 'Home'])

export function getPullToLoadState(distancePx: number): PullToLoadState {
    if (distancePx >= TOP_PULL_TRIGGER_PX) {
        return 'ready'
    }
    if (distancePx >= TOP_PULL_FEEDBACK_PX) {
        return 'pulling'
    }
    return 'idle'
}

type ScrollIntent = {
    distanceFromBottom: number
    isNearBottom: boolean
    isScrollingUp: boolean
    isScrollingDown: boolean
}

type LocateOutlineTargetOptions = {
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

function capturePrependFirstCardMetrics(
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

function createSearchMatchMarkerElement(sourceMessageId: string | null): HTMLElement {
    const marker = document.createElement('mark')
    marker.className = SEARCH_TARGET_HIGHLIGHT_CLASS
    marker.setAttribute(SEARCH_TARGET_MATCH_ATTRIBUTE, 'true')
    if (sourceMessageId) {
        marker.setAttribute('data-berry-source-message-id', sourceMessageId)
    }
    return marker
}

function getSearchMatchTextSegments(range: Range): Array<{ node: Text; start: number; end: number }> {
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

function createSearchMatchMarker(range: Range, sourceMessageId: string | null): HTMLElement | null {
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

function findScrollableAncestor(element: HTMLElement): HTMLElement | null {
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

function scrollSearchTargetIntoView(target: HTMLElement, preferredViewport?: HTMLElement | null): void {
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

function removeSearchMatchMarker(marker: HTMLElement, target: HTMLElement): void {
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

const SCROLL_TO_BOTTOM_BUTTON_CLASS = 'absolute bottom-0 right-2 z-10 h-6 w-6 rounded-full border-[var(--app-border)] bg-[var(--app-secondary-bg)] px-0 text-[var(--app-fg)] hover:bg-[var(--app-bg)]'

function ScrollToBottomButton(props: { onClick: () => void; count?: number }) {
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

function NewMessagesIndicator(props: { count: number; onClick: () => void }) {
    if (props.count === 0) {
        return null
    }
    return <ScrollToBottomButton count={props.count} onClick={props.onClick} />
}

function MessageSkeleton() {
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
function MessageLoadFailure(props: { retrying: boolean; onRetry?: () => void }) {
    const { t } = useTranslation()
    return (
        <div
            data-testid="messages-load-failed"
            role="alert"
            className="flex flex-col items-center justify-center gap-3 px-4 py-16 text-center"
        >
            <div className="text-sm font-medium text-[var(--app-fg)]">{t('message.loadFailed')}</div>
            <div className="max-w-md text-xs text-[var(--app-hint)]">{t('message.loadFailedHint')}</div>
            {props.onRetry ? (
                <button
                    type="button"
                    onClick={props.onRetry}
                    disabled={props.retrying}
                    className="rounded-md bg-[var(--app-button)] px-3 py-1.5 text-sm text-[var(--app-button-text)] disabled:cursor-default disabled:opacity-60"
                >
                    {props.retrying ? t('message.retrying') : t('button.retry')}
                </button>
            ) : null}
        </div>
    )
}

const THREAD_MESSAGE_COMPONENTS = {
    UserMessage: HappyUserMessage,
    AssistantMessage: HappyAssistantMessage,
    SystemMessage: HappySystemMessage
} as const

type ThreadMessageComponents = ComponentProps<typeof ThreadPrimitive.Unstable_MessageById>['components']

/**
 * The thread's loaded window can hold up to 800 rows (the reader's history
 * window); rendering every row in one commit is a main-thread long task on a
 * phone (measured: p95 1.5 s on a session page). The thread mounts only a
 * bounded tail window and grows it upward as the reader approaches the top;
 * the rows themselves stay in the store and the assistant-ui runtime, so the
 * data layer is untouched. Rows below are appended/streamed into the tail as
 * usual.
 */
export const THREAD_RENDER_WINDOW_ROWS = 6
export const THREAD_RENDER_WINDOW_STEP = 12
export const THREAD_RENDER_PRELOAD_PX = 300
const THREAD_RENDER_REVEAL_LEAD = 8
const THREAD_RENDER_EXPAND_GAP_MS = 60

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

type PendingWindowPrepend = { viewport: HTMLElement; scrollTop: number; scrollHeight: number }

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
export const HappyThread = memo(function HappyThread(props: {
    api: ApiClient
    session: Session
    serviceTier?: string | null
    sessionId: string
    metadata: SessionMetadataSummary | null
    disabled: boolean
    allowInactiveFork?: boolean
    /** Live-derived DSH historical fork view (see HappyChatStableValue). */
    dshHistoricalFork?: boolean
    onRefresh: () => void
    onContinuePlan?: () => void
    onRetryMessage?: (localId: string) => void
    historyActionPending?: boolean
    onBranchConversation?: (messageLocalId?: string, messageId?: string) => void
    onForkConversation?: (messageLocalId?: string) => Promise<void>
    onRewindConversation?: (messageLocalId: string) => Promise<void>
    isLatestCompletedBoundary?: (messageId: string) => boolean
    assistantForkPoints?: ReadonlyMap<string, string>
    onViewModeChange: (mode: 'tail' | 'history') => void
    onJumpToTail?: () => void
    readThroughRevision?: number
    isSyncingTail: boolean
    /** The hub is resuming this session (a Reopen, or a send to a stopped one): the thread says so in its status pill. */
    restoring?: boolean
    /** Cached re-entry: rendering the persisted window while the authoritative latest-page fetch is in flight. */
    isCatchingUpFromCache?: boolean
    /**
     * Cached re-entry of a hydrated tail window (viewMode 'tail', no
     * requiresLatestReset): the rendered rows are the best available tail and
     * the initial bottom scroll must not wait for the authoritative fetch.
     */
    cachedTailFirstFrame?: boolean
    messagesWarning: string | null
    /** Structured failure from older/newer/context paging for localized retry affordance. */
    pageLoadError?: PageLoadError | null
    /**
     * What the load of the messages looks like to the reader (see
     * `getMessageWindowLoadStatus`): which of a conversation still loading,
     * one that failed to load, and one that is empty is on screen. Without
     * it the first page is awaited whenever the tail sync is running and
     * nothing is drawn.
     */
    loadStatus?: MessageWindowLoadStatus
    /** Load the messages again (the Retry of a load that failed). */
    onRetryLoad?: () => void
    hasMoreMessages: boolean
    /** A context window still has messages between it and the session head. */
    hasMoreNewerMessages?: boolean
    isLoadingMoreMessages: boolean
    onLoadMore: (
        onBeforeApply?: (historyVersion: number) => boolean,
        options?: { resolvePreserveMessageId?: () => string | null }
    ) => Promise<OlderLoadOutcome>
    /** Walk a context window one page forward; resolves true once caught up. */
    onLoadNewer?: (resolvePreserveMessageId?: () => string | null) => Promise<boolean>
    onCancelLoadMore: () => void
    unseenCount: number
    rawMessagesCount: number
    normalizedMessagesCount: number
    messagesVersion: number
    historyVersion: number
    forceScrollToken: number
    outlineOpen: boolean
    outlineItems: readonly ConversationOutlineItem[]
    onOutlineOpenChange: (open: boolean) => void
    onOutlineItemClick?: (item: ConversationOutlineItem) => void
    initialTargetMessageId?: string
    initialTargetMessageQuery?: string
    targetHighlightKind?: 'search' | 'pending-request'
    searchRequestId?: number
    onLoadMessageContext?: (messageId: string) => Promise<boolean>
    onInitialTargetConsumed?: () => void
    onSearchTargetDismissed?: () => void
}) {
    const { t, locale } = useTranslation()
    useRenderTiming(
        'thread_render',
        `${props.sessionId}\u0000${props.messagesVersion}\u0000${props.historyVersion}\u0000${props.rawMessagesCount}`,
        () => ({
            rows: props.rawMessagesCount,
            blocks: props.normalizedMessagesCount,
            live: props.session.thinking,
            mounted: typeof document !== 'undefined'
                ? document.querySelectorAll('.happy-thread-messages > [id]').length
                : undefined,
            threadIds: threadRenderWindowRef.current?.stats?.().total,
            windowStart: threadRenderWindowRef.current?.stats?.().start,
            nodes: typeof document !== 'undefined'
                ? document.querySelectorAll('.happy-thread-messages *').length
                : undefined,
        }),
    )
    const { preferences: headerMetadata } = useSessionHeaderMetadata()
    const { machines } = useMachines(props.api, true)
    const machineLabelsById = useMachineLabels(machines)
    const [shareTurn, setShareTurn] = useState<ShareTurnState>(null)
    const shareDialogOpen = shareTurn !== null
    const getGeneratedMediaBlob = useCallback(
        (imageId: string) => props.api.getGeneratedImageBlob(props.sessionId, imageId),
        [props.api, props.sessionId]
    )
    const shareTitle = shareTurn ? getSessionTitle(props.session) : ''
    const shareRelativeTimeTick = useMinuteTick(headerMetadata.lastActive && shareDialogOpen)
    const shareMetadataItems = useMemo(() => {
        const agentFlavor = props.session.metadata?.flavor ?? null
        const agentLabel = agentFlavor?.trim() || null
        const machineLabel = resolveSessionHeaderMachineLabel(props.session, machineLabelsById)
        const projectPath = getSessionProjectPath(props.session.metadata)
        const projectLabel = projectPath ? getSessionProjectLabel(projectPath) : null
        const modelLabel = getSessionModelLabel(props.session)
        const reasoningLabel = getShareTurnReasoningLabel(
            agentFlavor,
            props.session.modelReasoningEffort,
            props.session.effort,
            headerMetadata.showLabels
        )
        const lastActiveAt = props.session.activeAt || props.session.updatedAt || props.session.createdAt
        const lastActiveLabel = lastActiveAt > 0 ? formatRelativeTime(lastActiveAt, t) : null
        const createdAtLabel = formatSessionHeaderTimestamp(props.session.createdAt, locale)
        const updatedAtLabel = formatSessionHeaderTimestamp(props.session.updatedAt, locale)
        const worktreeBranch = props.session.metadata?.worktree?.branch?.trim() || null
        const showFastBadge = agentFlavor === 'codex'
            && isFastServiceTier(props.serviceTier ?? props.session.serviceTier)

        return selectShareTurnMetadata(headerMetadata, {
            agent: agentLabel ? { text: agentLabel, flavor: agentFlavor } : undefined,
            project: projectLabel ? {
                text: `${headerMetadata.showLabels ? `${t('session.item.project')}: ` : ''}${projectLabel}`,
            } : undefined,
            machine: machineLabel ? {
                text: `${headerMetadata.showLabels ? `${t('session.item.machine')}: ` : ''}${machineLabel}`,
            } : undefined,
            lastActive: lastActiveLabel ? { text: lastActiveLabel } : undefined,
            model: modelLabel ? {
                text: `${headerMetadata.showLabels ? `${t(modelLabel.key)}: ` : ''}${modelLabel.value}`,
            } : undefined,
            reasoning: reasoningLabel ? { text: reasoningLabel } : undefined,
            fastMode: showFastBadge ? { text: 'fast' } : undefined,
            createdAt: createdAtLabel ? {
                text: `${headerMetadata.showLabels ? `${t('session.header.createdAt')}: ` : ''}${createdAtLabel}`,
            } : undefined,
            updatedAt: updatedAtLabel ? {
                text: `${headerMetadata.showLabels ? `${t('session.header.updatedAt')}: ` : ''}${updatedAtLabel}`,
            } : undefined,
            worktree: worktreeBranch ? {
                text: `${headerMetadata.showLabels ? `${t('session.item.worktree')}: ` : ''}${worktreeBranch}`,
            } : undefined,
        })
    }, [headerMetadata, locale, machineLabelsById, props.serviceTier, props.session, shareDialogOpen, shareRelativeTimeTick, t])
    const { toolCardDisplayMode } = useToolCardDisplayMode()
    const { terminalToolDisplayMode } = getToolCardDisplayPresentation(toolCardDisplayMode)
    const hubSettingsQuery = useQuery({
        queryKey: queryKeys.hubSettings,
        queryFn: async ({ signal }) => props.api.getHubSettings({ signal }),
        enabled: Boolean(props.api),
        staleTime: 30_000,
        refetchInterval: 30_000,
        retry: false,
    })
    const showSessionSummaryInChat = hubSettingsQuery.data?.sessionSummaryInChat === true
    const inputTranslation = useSessionInputTranslation(props.api, props.session)
    const targetSearchQuery = props.initialTargetMessageQuery?.trim() ?? ''
    const initialSearchTargetId = props.initialTargetMessageId?.trim() ?? ''
    const hasSearchTarget = Boolean(initialSearchTargetId && targetSearchQuery)
    // The status pill sits below the search bar while one is open.
    const statusPillTop = hasSearchTarget ? 'top-12' : 'top-3'
    const [activeSearchMatchId, setActiveSearchMatchId] = useState<string | null>(null)
    const activeSearchMatchRequestIdRef = useRef<number | undefined>(undefined)
    const sessionContentMatchesQuery = useQuery({
        queryKey: queryKeys.sessionContentSearch(props.sessionId, targetSearchQuery),
        queryFn: ({ signal }) => props.api.searchSessionContentMatches(
            props.sessionId,
            targetSearchQuery,
            500,
            signal
        ),
        enabled: hasSearchTarget,
        staleTime: 30_000,
        retry: false
    })
    const searchMatches: SessionContentMatch[] = sessionContentMatchesQuery.data?.matches ?? []
    const activeSearchTargetId = activeSearchMatchRequestIdRef.current === props.searchRequestId
        ? activeSearchMatchId ?? initialSearchTargetId
        : initialSearchTargetId
    const activeSearchMatchIndex = searchMatches.findIndex((match) => match.messageId === activeSearchTargetId)
    const searchMatchTotal = sessionContentMatchesQuery.data?.total ?? searchMatches.length
    const searchMatchTotalLabel = sessionContentMatchesQuery.isLoading
        ? '…'
        : searchMatchTotal > searchMatches.length
            ? `${searchMatches.length}+`
            : String(searchMatchTotal)
    const searchMatchCurrentLabel = activeSearchMatchIndex >= 0
        ? String(activeSearchMatchIndex + 1)
        : sessionContentMatchesQuery.isLoading
            ? '…'
            : '—'
    const runtimeExtras = useAuiState((s) => s.thread.extras) as HappyRuntimeExtras | undefined
    const appliedMessagesVersion = runtimeExtras?.messagesVersion ?? props.messagesVersion
    const appliedHistoryVersion = runtimeExtras?.historyVersion ?? props.historyVersion
    const viewportRef = useRef<HTMLDivElement | null>(null)
    useTransientScrollbar(viewportRef, 'right')
    const contentRef = useRef<HTMLDivElement | null>(null)
    const messageListRef = useRef<HTMLDivElement | null>(null)
    /** Rows whose arrival was already played, so it plays once. */
    const arrivalsPlayed = useRef(new WeakSet<HTMLElement>())
    /** The same list element, under the name the read-receipt hook takes it by. */
    const messagesRef = messageListRef
    const [pullToLoadState, setPullToLoadState] = useState<PullToLoadState>('idle')
    const [searchTargetRetryVersion, setSearchTargetRetryVersion] = useState(0)
    const [isLocatingSearchTarget, setIsLocatingSearchTarget] = useState(false)
    const [showScrollToBottom, setShowScrollToBottom] = useState(false)
    const pullToLoadStateRef = useRef<PullToLoadState>('idle')
    const shareTurnIdRef = useRef(0)
    const topSentinelRef = useRef<HTMLDivElement | null>(null)
    const pendingScrollRef = useRef<PendingScrollRestore | null>(null)
    const isLoadingMoreRef = useRef(props.isLoadingMoreMessages)
    const hasMoreMessagesRef = useRef(props.hasMoreMessages)
    const isSyncingTailRef = useRef(props.isSyncingTail)
    const onLoadMoreRef = useRef(props.onLoadMore)
    const onCancelLoadMoreRef = useRef(props.onCancelLoadMore)
    const pendingLoadPromiseRef = useRef<Promise<OlderHistoryLoadResult> | null>(null)
    const pendingLoadResolveRef = useRef<((value: OlderHistoryLoadResult) => void) | null>(null)
    const coverageCheckTimerRef = useRef<number | null>(null)
    const failureRetryTimerRef = useRef<number | null>(null)
    const tailScrollInProgressRef = useRef(false)
    const historyLoaderRef = useRef<HistoryLoaderState>({
        runId: 0,
        phase: 'idle',
        source: null,
        failureCount: 0,
        autoPaused: false
    })
    /**
     * Reading-position models (V3 Web M3, see ./timelineScrollModel). The
     * tracker holds the row the reader is looking at so async height changes
     * above it can be compensated; the velocity tracker and latency EMA size
     * the predictive preload margin; the budget bounds automatic fills of a
     * window shorter than the viewport.
     */
    const readingAnchorTrackerRef = useRef<ReadingAnchorTracker | null>(null)
    if (readingAnchorTrackerRef.current === null) {
        readingAnchorTrackerRef.current = new ReadingAnchorTracker()
    }
    const velocityTrackerRef = useRef<UpwardVelocityTracker | null>(null)
    if (velocityTrackerRef.current === null) {
        velocityTrackerRef.current = new UpwardVelocityTracker()
    }
    const shortWindowAutoBudgetRef = useRef<ShortWindowAutoPageBudget | null>(null)
    if (shortWindowAutoBudgetRef.current === null) {
        shortWindowAutoBudgetRef.current = new ShortWindowAutoPageBudget()
    }
    const pageLatencyEmaRef = useRef(DEFAULT_PAGE_LATENCY_MS)
    /** scrollTop right after the last applied older page: renewed automatic demand must show real upward progress past it. */
    const lastCoverageAppliedScrollTopRef = useRef(0)
    /** The active wheel gesture's latch, mirrored out of the scroll effect (see `renewCoverageDemand`). */
    const wheelGestureLatchRef = useRef<{ latched: boolean; until: number }>({ latched: false, until: 0 })
    /** Forward-page demand bookkeeping: `at` + the history version the request was made under. */
    const forwardRequestStateRef = useRef<{ at: number; historyVersion: number | null }>({ at: 0, historyVersion: null })

    const updateScrollbarGutter = useCallback(() => {
        const viewport = viewportRef.current
        if (!viewport) return
        const supportsStableBothEdges = typeof CSS !== 'undefined'
            && typeof CSS.supports === 'function'
            && CSS.supports('scrollbar-gutter: stable both-edges')
        const gutter = supportsStableBothEdges
            ? Math.max(0, (viewport.offsetWidth - viewport.clientWidth) / 2)
            : 0
        // Research prototype C (perf/exp-render-firstframe): index.css reads this
        // variable with a `0px` fallback, so an absent property and `0px` are the
        // same value — and on mobile (overlay scrollbars) the gutter is always 0.
        // Writing the inline custom property anyway invalidated the style of
        // every row under the viewport, so the next layout read in this same
        // commit (the session-reset effect below) forced a second full layout of
        // the thread (~360ms of a 60k-row mount). Only write when the value changes.
        const next = gutter > 0 ? `${gutter}px` : ''
        if (viewport.style.getPropertyValue('--chat-scroll-gutter-inline') === next) return
        if (next) {
            viewport.style.setProperty('--chat-scroll-gutter-inline', next)
        } else {
            viewport.style.removeProperty('--chat-scroll-gutter-inline')
        }
    }, [])

    useLayoutEffect(() => {
        updateScrollbarGutter()
    }, [updateScrollbarGutter])
    const requestOlderRef = useRef<(source: HistoryLoadSource) => Promise<OlderHistoryLoadResult>>(
        () => Promise.resolve('transient-stop')
    )
    const startHistoryLoadAttemptRef = useRef<(runId: number) => void>(() => {})
    const needsViewportCoverageRef = useRef<(options?: { includePreloadMargin?: boolean }) => boolean>(() => false)
    /** Re-evaluates the gesture park; assigned by the scroll-tracking effect. */
    const syncGestureParkRef = useRef<() => void>(() => {})
    /**
     * Records where the viewport is as the reader's own place (the row in view and the scrollTop) for the
     * reading anchor keeper; assigned by the resize-tracking effect. The thread calls it after it places the
     * viewport itself — a page restore, a kept place — so that the keeper does not read its doing as drift.
     */
    const adoptReadingAnchorRef = useRef<() => void>(() => {})
    const threadRenderWindowRef = useRef<ThreadRenderWindowHandle | null>(null)
    const handleThreadWindowShift = useCallback(() => {
        adoptReadingAnchorRef.current()
    }, [])
    const checkVisibleReceipt = useSelectedSessionSeen(props.sessionId,
        !props.isSyncingTail && !props.messagesWarning ? props.readThroughRevision : undefined,
        viewportRef, messagesRef)
    const atBottomRef = useRef(true)
    const onViewModeChangeRef = useRef(props.onViewModeChange)
    const forceScrollTokenRef = useRef(props.forceScrollToken)
    const lastScrollTopRef = useRef(0)
    /** When the reader last gave scroll input in this viewport (wheel, finger, pointer, scroll key); 0 before any. */
    const scrollInputAtRef = useRef(0)
    /** When the thread last put the viewport at the tail itself, or applied a new window. */
    const tailPinnedAtRef = useRef(0)
    /**
     * The last window this thread put at the tail, and when. A reader who scrolls away from it before the
     * next window lands is kept the same distance from that window's tail (`keepTheReaderPlace`).
     */
    const tailWindowRef = useRef<{ appliedAt: number; maxScrollTop: number } | null>(null)
    const sessionIdRef = useRef(props.sessionId)
    const userCancelledInitialTailRef = useRef(false)
    const initialTargetMessageIdRef = useRef(Boolean(props.initialTargetMessageId?.trim()))
    initialTargetMessageIdRef.current = Boolean(props.initialTargetMessageId?.trim())
    const rawMessagesCountRef = useRef(props.rawMessagesCount)
    rawMessagesCountRef.current = props.rawMessagesCount
    const messagesVersionRef = useRef(props.messagesVersion)
    messagesVersionRef.current = props.messagesVersion
    const appliedMessagesVersionRef = useRef(appliedMessagesVersion)
    appliedMessagesVersionRef.current = appliedMessagesVersion
    const initialScrollSessionRef = useRef<string | null>(null)
    const initialScrollDeadlineRef = useRef(0)
    const initialScrollTimersRef = useRef<number[]>([])
    const searchTargetJumpRef = useRef<{
        messageId: string
        messageQuery?: string
        requestId?: number
        phase: SearchTargetPhase
    } | null>(null)
    // Keep automatic initial/tail reconciliation from reclaiming the viewport
    // after a historical search result has been applied. The lock is released
    // by an explicit jump to the latest messages or by a new session/target.
    const searchTargetHistoryLockRef = useRef(false)
    const hasMoreNewerRef = useRef(props.hasMoreNewerMessages === true)
    const historyVersionRef = useRef(props.historyVersion)
    useLayoutEffect(() => {
        historyVersionRef.current = props.historyVersion
    }, [props.historyVersion])
    // A forward page can trim 200 rows off the old end of the window. Message
    // CSS disables browser scroll anchoring, so without restoring an anchor
    // the unchanged scrollTop lands ~200 messages later.
    const pendingForwardAnchorRef = useRef<ScrollAnchor | null>(null)
    const requestForwardPageRef = useRef<() => void>(() => {})
    const onLoadNewerRef = useRef(props.onLoadNewer)
    const loadingNewerRef = useRef(false)
    const searchTargetInputKeyRef = useRef<string | null>(null)
    const searchTargetValidatedRequestKeyRef = useRef<string | null>(null)
    const searchTargetRetryTimerRef = useRef<number | null>(null)
    const searchTargetQueryRetryCountRef = useRef(0)
    const searchTargetContextRetryCountRef = useRef(0)
    const searchTargetRenderRetryCountRef = useRef(0)
    const searchTargetScrollTimersRef = useRef<number[]>([])
    const searchTargetScrollCleanupTimerRef = useRef<number | null>(null)
    const preserveSearchTargetScrollOnReleaseRef = useRef(false)
    const pendingRequestTargetCleanupTimerRef = useRef<number | null>(null)

    // Smart scroll state: enabled only while the user is intentionally at the bottom.
    const autoScrollEnabledRef = useRef(true)
    useLayoutEffect(() => {
        if (!props.initialTargetMessageId) return
        // A target jump owns the viewport immediately. A passive effect is too
        // late: ResizeObserver can fire after the smooth scroll starts and pin
        // the viewport back to the tail before the target effect disables it.
        searchTargetHistoryLockRef.current = true
        autoScrollEnabledRef.current = false
        atBottomRef.current = false
        tailScrollInProgressRef.current = false
    }, [props.initialTargetMessageId, props.searchRequestId, props.targetHighlightKind])
    useEffect(() => {
        onViewModeChangeRef.current = props.onViewModeChange
    }, [props.onViewModeChange])
    useEffect(() => () => {
        if (pendingRequestTargetCleanupTimerRef.current !== null) {
            window.clearTimeout(pendingRequestTargetCleanupTimerRef.current)
        }
    }, [])
    useEffect(() => {
        hasMoreMessagesRef.current = props.hasMoreMessages
    }, [props.hasMoreMessages])
    useLayoutEffect(() => {
        isSyncingTailRef.current = props.isSyncingTail
    }, [props.isSyncingTail])
    useLayoutEffect(() => {
        isLoadingMoreRef.current = props.isLoadingMoreMessages
    }, [props.isLoadingMoreMessages])

    useEffect(() => {
        hasMoreNewerRef.current = props.hasMoreNewerMessages === true
    }, [props.hasMoreNewerMessages])

    useEffect(() => {
        onLoadNewerRef.current = props.onLoadNewer
    }, [props.onLoadNewer])

    useEffect(() => {
        requestForwardPageRef.current = () => {
            if (!hasMoreNewerRef.current || loadingNewerRef.current) return
            // Demand de-duplication: a request that produced no applied page
            // (same history version) is retried at most once per interval, so
            // a synchronous local fill keeps advancing page by page while a
            // failing fill cannot spin the request loop.
            const now = Date.now()
            if (
                !forwardPageRequestAllowed(
                    {
                        loading: false,
                        lastRequestedAt: forwardRequestStateRef.current.at,
                        lastRequestedHistoryVersion: forwardRequestStateRef.current.historyVersion
                    },
                    now,
                    historyVersionRef.current,
                    { retryIntervalMs: FORWARD_PAGE_RETRY_INTERVAL_MS }
                )
            ) {
                return
            }
            forwardRequestStateRef.current = { at: now, historyVersion: historyVersionRef.current }
            const load = onLoadNewerRef.current
            if (!load) return
            loadingNewerRef.current = true
            const viewport = viewportRef.current
            pendingForwardAnchorRef.current = viewport ? captureScrollAnchor(viewport) : null
            // Resolved when the page is applied, so a reader who scrolled
            // during the request keeps the row they are on rather than the
            // one they started from.
            void load(() => anchorMessageIdFromAnchor(pendingForwardAnchorRef.current))
                .finally(() => { loadingNewerRef.current = false })
        }
    }, [])

    // A coalesced context (streamed cards, collapsed tool groups) can render
    // shorter than the viewport. Then scrollTop never moves, no scroll event
    // fires, and the reader is stranded with no way to ask for the next page.
    //
    // Keyed on the *applied* runtime version as well: replacing an overflowing
    // window with a short context would otherwise measure the previous DOM,
    // return, and never run again because nothing else changes. A resize
    // observer covers late layout shifts for the same reason.
    useEffect(() => {
        if (props.hasMoreNewerMessages !== true) return
        const viewport = viewportRef.current
        if (!viewport) return

        // Resize-triggered forward coverage is handled by the unified rAF
        // ResizeObserver below; this effect covers version/window swaps.
        const frame = requestAnimationFrame(() => {
            if (!hasMoreNewerRef.current) return
            if (viewport.scrollHeight - viewport.clientHeight > 2) return
            requestForwardPageRef.current()
        })

        return () => {
            cancelAnimationFrame(frame)
        }
    }, [
        props.hasMoreNewerMessages,
        props.historyVersion,
        props.messagesVersion,
        appliedHistoryVersion
    ])
    useEffect(() => {
        onLoadMoreRef.current = props.onLoadMore
    }, [props.onLoadMore])
    useEffect(() => {
        onCancelLoadMoreRef.current = props.onCancelLoadMore
    }, [props.onCancelLoadMore])

    useLayoutEffect(() => {
        sessionIdRef.current = props.sessionId
    }, [props.sessionId])

    useLayoutEffect(() => {
        const inputKey = hasSearchTarget
            ? `${props.sessionId}\u0000${initialSearchTargetId}\u0000${targetSearchQuery}\u0000${props.searchRequestId ?? 0}`
            : null
        if (searchTargetInputKeyRef.current === inputKey) return
        searchTargetInputKeyRef.current = inputKey
        activeSearchMatchRequestIdRef.current = props.searchRequestId
        setActiveSearchMatchId(initialSearchTargetId || null)
    }, [hasSearchTarget, initialSearchTargetId, props.searchRequestId, props.sessionId, targetSearchQuery])

    const navigateSearchMatch = useCallback((direction: -1 | 1) => {
        if (searchMatches.length === 0) return
        const currentIndex = activeSearchMatchIndex >= 0 ? activeSearchMatchIndex : 0
        const nextIndex = (currentIndex + direction + searchMatches.length) % searchMatches.length
        const nextMatch = searchMatches[nextIndex]
        if (nextMatch) {
            activeSearchMatchRequestIdRef.current = props.searchRequestId
            // A single result still represents a useful navigation action:
            // clicking either arrow should re-center the current match after
            // the user has scrolled away. Reset the completed jump so the
            // normal locating path runs again even though the message id is
            // unchanged.
            if (searchMatches.length === 1 && nextMatch.messageId === activeSearchTargetId) {
                searchTargetJumpRef.current = null
                setSearchTargetRetryVersion((version) => version + 1)
            }
            setActiveSearchMatchId(nextMatch.messageId)
        }
    }, [activeSearchMatchIndex, activeSearchTargetId, props.searchRequestId, searchMatches])

    const isInitialScrollSettling = useCallback(() => {
        return initialScrollSessionRef.current === sessionIdRef.current && !deadlinePassed(initialScrollDeadlineRef.current, Date.now())
    }, [])

    const hasBlockingScrollRestore = useCallback((): boolean => {
        const pending = pendingScrollRef.current
        if (!pending) {
            return false
        }
        return !pending.preserveTail || historyLoaderRef.current.phase === 'awaiting-render'
    }, [])

    const isAwaitingInitialTailCommit = useCallback((): boolean => {
        return initialScrollSessionRef.current !== sessionIdRef.current
            && !userCancelledInitialTailRef.current
            && !searchTargetHistoryLockRef.current
            && !initialTargetMessageIdRef.current
    }, [])

    const canBypassInitialSettlingForUncoveredTail = useCallback((): boolean => {
        const viewport = viewportRef.current
        if (!viewport || viewport.clientHeight <= 0) {
            return false
        }
        return !isSyncingTailRef.current
            && rawMessagesCountRef.current > 0
            && appliedMessagesVersionRef.current === messagesVersionRef.current
            && initialScrollSessionRef.current === sessionIdRef.current
            && autoScrollEnabledRef.current
            && atBottomRef.current
            && !searchTargetHistoryLockRef.current
            && viewport.scrollHeight <= viewport.clientHeight + 1
    }, [])

    const isReadyForAutomaticCoverage = useCallback((): boolean => {
        return !isSyncingTailRef.current
            && !isLoadingMoreRef.current
            && appliedMessagesVersionRef.current === messagesVersionRef.current
            && !(rawMessagesCountRef.current > 0 && isAwaitingInitialTailCommit())
    }, [isAwaitingInitialTailCommit])

    const clearInitialScrollTimers = useCallback(() => {
        for (const timer of initialScrollTimersRef.current) {
            window.clearTimeout(timer)
        }
        initialScrollTimersRef.current = []
    }, [])
    const clearSearchTargetScrollTimers = useCallback(() => {
        for (const timer of searchTargetScrollTimersRef.current) {
            window.clearTimeout(timer)
        }
        searchTargetScrollTimersRef.current = []
    }, [])
    const clearSearchTargetRetryTimer = useCallback(() => {
        if (searchTargetRetryTimerRef.current === null) return
        window.clearTimeout(searchTargetRetryTimerRef.current)
        searchTargetRetryTimerRef.current = null
    }, [])
    const scheduleSearchTargetRetry = useCallback((delay: number) => {
        if (searchTargetRetryTimerRef.current !== null) return
        searchTargetRetryTimerRef.current = window.setTimeout(() => {
            searchTargetRetryTimerRef.current = null
            setSearchTargetRetryVersion((version) => version + 1)
        }, delay)
    }, [])
    const clearSearchTargetMarker = useCallback(() => {
        const markers = Array.from(document.querySelectorAll<HTMLElement>(
            `[${SEARCH_TARGET_MATCH_ATTRIBUTE}="true"]`
        ))
        for (const marker of markers) {
            const parent = marker.parentElement
            if (parent) {
                removeSearchMatchMarker(marker, parent)
            }
        }
        // A message without a text-range match uses a class-only card
        // highlight. It has no marker attribute, so clean it up separately.
        for (const fallback of Array.from(document.querySelectorAll<HTMLElement>(
            `.${SEARCH_TARGET_HIGHLIGHT_CLASS}`
        ))) {
            fallback.classList.remove(SEARCH_TARGET_HIGHLIGHT_CLASS)
        }
    }, [])
    const releaseSearchTargetHistoryLock = useCallback((options?: { preserveScrollTimers?: boolean }) => {
        clearSearchTargetRetryTimer()
        clearSearchTargetMarker()
        if (options?.preserveScrollTimers) {
            // Native smooth scrolling is cancelled when loading the target context
            // reflows the virtual message window. Keep both the viewport lock and
            // correction schedule briefly so late layout cannot reclaim the viewport.
            searchTargetHistoryLockRef.current = true
            if (searchTargetScrollCleanupTimerRef.current !== null) return
            searchTargetScrollCleanupTimerRef.current = window.setTimeout(() => {
                searchTargetHistoryLockRef.current = false
                clearSearchTargetScrollTimers()
                searchTargetScrollCleanupTimerRef.current = null
            },SEARCH_TARGET_SCROLL_CLEANUP_MS)
            return
        }
        searchTargetHistoryLockRef.current = false
        if (searchTargetScrollCleanupTimerRef.current !== null) {
            window.clearTimeout(searchTargetScrollCleanupTimerRef.current)
            searchTargetScrollCleanupTimerRef.current = null
        }
        clearSearchTargetScrollTimers()
    }, [clearSearchTargetMarker, clearSearchTargetRetryTimer, clearSearchTargetScrollTimers])
    const dismissSearchTarget = useCallback(() => {
        releaseSearchTargetHistoryLock()
        setActiveSearchMatchId(null)
        setIsLocatingSearchTarget(false)
        props.onSearchTargetDismissed?.()
    }, [props.onSearchTargetDismissed, releaseSearchTargetHistoryLock])
    const scheduleSearchTargetScroll = useCallback((
        targetMessageId: string,
        query: string | undefined,
        fallbackTarget: HTMLElement
    ) => {
        clearSearchTargetScrollTimers()
        searchTargetScrollTimersRef.current = SEARCH_TARGET_SCROLL_DELAYS_MS.map((delay) => window.setTimeout(() => {
            const targetAnchor = findConversationMessageAnchor(targetMessageId, query) ?? fallbackTarget
            let target = targetAnchor
            if (query) {
                const existingMarker = document.querySelector<HTMLElement>(
                    `[${SEARCH_TARGET_MATCH_ATTRIBUTE}="true"]`
                )
                const markerBelongsToTarget = existingMarker
                    && targetAnchor.contains(existingMarker)
                if (markerBelongsToTarget) {
                    target = existingMarker
                } else {
                    const range = findConversationMessageTextRange(targetAnchor, query)
                    if (range) {
                        target = createSearchMatchMarker(
                            range,
                            targetMessageId
                        ) ?? targetAnchor
                    }
                }
            }
            if (target.isConnected) {
                scrollSearchTargetIntoView(target, viewportRef.current)
            }
        }, delay))
    }, [clearSearchTargetScrollTimers])

    const clearCoverageCheckTimer = useCallback(() => {
        if (coverageCheckTimerRef.current !== null) {
            window.clearTimeout(coverageCheckTimerRef.current)
            coverageCheckTimerRef.current = null
        }
    }, [])

    const clearFailureRetryTimer = useCallback(() => {
        if (failureRetryTimerRef.current !== null) {
            window.clearTimeout(failureRetryTimerRef.current)
            failureRetryTimerRef.current = null
        }
    }, [])

    const settlePendingLoad = useCallback((result: OlderHistoryLoadResult) => {
        const resolve = pendingLoadResolveRef.current
        pendingLoadResolveRef.current = null
        pendingLoadPromiseRef.current = null
        resolve?.(result)
    }, [])

    const cancelActiveHistoryLoad = useCallback(() => {
        const state = historyLoaderRef.current
        // `awaiting-render` is pre-armed by onBeforeApply and published with an
        // immediate store notification, so browser input cannot observe the
        // old DOM after trimming. Only network/backoff work is cancellable.
        if (
            state.source === 'consumer'
            || (state.phase !== 'loading' && state.phase !== 'backoff')
        ) {
            return
        }
        onCancelLoadMoreRef.current()
        isLoadingMoreRef.current = false
        pendingScrollRef.current = null
        clearCoverageCheckTimer()
        clearFailureRetryTimer()
        historyLoaderRef.current = {
            ...state,
            runId: state.runId + 1,
            phase: 'idle',
            source: null,
            failureCount: 0,
            autoPaused: true
        }
        settlePendingLoad('transient-stop')
    }, [clearCoverageCheckTimer, clearFailureRetryTimer, settlePendingLoad])

    // Track scroll position to toggle autoScroll (stable listener using refs)
    useEffect(() => {
        const viewport = viewportRef.current
        if (!viewport) return

        lastScrollTopRef.current = viewport.scrollTop

        const setAutoScrollMode = (enabled: boolean) => {
            if (autoScrollEnabledRef.current === enabled) {
                return
            }
            autoScrollEnabledRef.current = enabled
        }

        const setAtBottomMode = (atBottom: boolean) => {
            if (atBottom === atBottomRef.current) {
                return
            }
            if (atBottom && (searchTargetHistoryLockRef.current || hasMoreNewerRef.current)) {
                // The loaded window stops short of the conversation's head:
                // a search context, or ordinary history whose window trimmed
                // rows off its newest end (hasMoreNewer). This bottom is the
                // end of the rows on hand, not the end of the conversation —
                // entering tail mode would replace the window and jump the
                // reader back. Stay out of tail (no autoScroll, no atBottom)
                // and pull the next page forward instead, until the real head.
                atBottomRef.current = false
                requestForwardPageRef.current()
                return
            }
            atBottomRef.current = atBottom
            onViewModeChangeRef.current(atBottom ? 'tail' : 'history')
        }

        // Every scroll input the reader can give this viewport is remembered by
        // time only: a later scroll position is the reader's doing when one of
        // these happened a moment ago, and the content's when none did.
        const noteScrollInput = () => {
            scrollInputAtRef.current = Date.now()
        }

        let pointerResumeActive = false
        let pointerResumeUntil = 0
        let pointerResumeLatched = false
        let keyboardResumeActive = false
        let lastWheelAt = 0
        let wheelIntentUntil = 0
        let wheelLatched = false
        // A gesture that begins while the loading skeleton is the only content
        // was aimed at the skeleton, not at the conversation. The browser keeps
        // the wheel ticks / touch pan latched to the not-yet-scrollable viewport
        // and feeds them to it the moment the rows land, so the tail of such a
        // gesture arrives right after the initial bottom scroll. It must not
        // read as "leave the tail": while it is still running the viewport is
        // parked out of the scroll chain (index.css), and the initial settle
        // below re-pins whatever movement still gets through instead of
        // cancelling. Only a gesture that begins after the first rows are shown
        // is explicit upward intent.
        let wheelBeganOnSkeleton = false
        let pointerBeganOnSkeleton = false
        let touchBeganOnSkeleton = false
        let skeletonWheelUntil = 0
        // `null` = 手指还按在骨架上（没有结束时刻）；数字 = 这个窗口到什么时候。
        let skeletonTouchUntil: number | null = 0
        let parkTimer: number | null = null
        const gestureAimedAtSkeleton = (): boolean =>
            rawMessagesCountRef.current === 0
            && initialScrollSessionRef.current !== sessionIdRef.current
            && !searchTargetHistoryLockRef.current
            && !initialTargetMessageIdRef.current

        const syncGesturePark = () => {
            if (parkTimer !== null) {
                window.clearTimeout(parkTimer)
                parkTimer = null
            }
            const now = Date.now()
            // `until = null` 表示「手指还按着，没有结束时刻」；有数字时才是这一停到什么时候。
            let until: number | null = skeletonTouchUntil === null
                ? null
                : Math.max(skeletonWheelUntil, skeletonTouchUntil)
            // A parked gesture never outlives the initial settle window. Once
            // that is over, whatever the user does is deliberate.
            if (
                initialScrollSessionRef.current === sessionIdRef.current
                && (until === null || initialScrollDeadlineRef.current < until)
            ) {
                until = initialScrollDeadlineRef.current
            }
            if (until !== null && until <= now) {
                delete viewport.dataset.berryGestureParked
                return
            }
            viewport.dataset.berryGestureParked = '1'
            if (until === null) {
                // A finger that is still down: the touch end (or the commit,
                // which caps the park) re-evaluates.
                return
            }
            parkTimer = window.setTimeout(() => {
                parkTimer = null
                syncGesturePark()
            }, until - now)
        }
        syncGestureParkRef.current = syncGesturePark

        const cancelSearchRecentering = () => {
            for (const timer of searchTargetScrollTimersRef.current) {
                window.clearTimeout(timer)
            }
            searchTargetScrollTimersRef.current = []
        }

        const hasExplicitUpwardIntent = (intent: ScrollIntent): boolean => {
            const now = Date.now()
            const pointerIntent = (pointerResumeActive || !deadlinePassed(pointerResumeUntil, now)) && !pointerBeganOnSkeleton
            const wheelIntent = !deadlinePassed(wheelIntentUntil, now) && !wheelBeganOnSkeleton
            return intent.isScrollingUp && (pointerIntent || keyboardResumeActive || wheelIntent)
        }

        const consumeExplicitUpwardIntent = (intent: ScrollIntent): boolean => {
            if (!hasExplicitUpwardIntent(intent)) {
                return false
            }
            if ((pointerResumeActive || !deadlinePassed(pointerResumeUntil, Date.now())) && !pointerResumeLatched) {
                pointerResumeLatched = true
                return true
            }
            if (keyboardResumeActive) {
                keyboardResumeActive = false
                return true
            }
            if (!deadlinePassed(wheelIntentUntil, Date.now()) && !wheelLatched) {
                wheelLatched = true
                wheelGestureLatchRef.current = { latched: true, until: wheelIntentUntil }
                return true
            }
            return false
        }

        const handleScroll = () => {
            if (viewport.scrollTop > lastScrollTopRef.current) {
                keyboardResumeActive = false
            }
            // Velocity sample for the predictive preload margin: dense, cheap
            // (no layout read), and only upward motion counts downstream.
            velocityTrackerRef.current?.push(viewport.scrollTop, Date.now())
            const intent = getScrollIntent({
                scrollTop: viewport.scrollTop,
                scrollHeight: viewport.scrollHeight,
                clientHeight: viewport.clientHeight,
                previousScrollTop: lastScrollTopRef.current
            })
            lastScrollTopRef.current = viewport.scrollTop

            // A slow older-page request must not restore the position from
            // when it started after the user has already scrolled elsewhere.
            // Keep the pending baseline aligned with the latest visible row;
            // the eventual prepend will preserve that row instead.
            const pending = pendingScrollRef.current
            if (pending && historyLoaderRef.current.runId === pending.runId) {
                const anchor = captureScrollAnchor(viewport)
                pending.anchor = anchor
                pending.prependFirstCardMetrics = capturePrependFirstCardMetrics(viewport, anchor)
                pending.scrollTop = viewport.scrollTop
                pending.scrollHeight = viewport.scrollHeight
            }

            // Same hazard for a pending forward page: restoring the anchor
            // captured when the request started would drag the user back to
            // where they were before they scrolled away.
            if (pendingForwardAnchorRef.current) {
                pendingForwardAnchorRef.current = captureScrollAnchor(viewport)
            }

            const needsCoverage = needsViewportCoverageRef.current()
            if (!needsCoverage) {
                // Older pages retain the oldest side of the bounded window.
                // Once the user reverses toward newer history, applying this
                // request could evict their new anchor. Invalidate it instead;
                // a later fresh approach can request the page again.
                cancelActiveHistoryLoad()
            }
            // Keep the keyboard/pointer intent armed while the user moves
            // through ordinary history. Consume it only when the viewport
            // actually reaches the preload area.
            const hadExplicitUpwardIntent = hasExplicitUpwardIntent(intent)
            const explicitUpwardIntent = needsCoverage && consumeExplicitUpwardIntent(intent)

            if (isInitialScrollSettling() || isAwaitingInitialTailCommit()) {
                if (shouldCancelInitialScrollSettling(intent, hadExplicitUpwardIntent)) {
                    userCancelledInitialTailRef.current = true
                    if (pending && historyLoaderRef.current.runId === pending.runId) {
                        pending.preserveTail = false
                    }
                    setShowScrollToBottom(shouldShowScrollToBottomButton(intent))
                    initialScrollDeadlineRef.current = 0
                    clearInitialScrollTimers()
                    setAutoScrollMode(false)
                    setAtBottomMode(false)
                    if (explicitUpwardIntent) {
                        void requestOlderRef.current('user')
                    }
                } else {
                    setShowScrollToBottom(false)
                    if (
                        autoScrollEnabledRef.current
                        && !searchTargetHistoryLockRef.current
                        && !hasBlockingScrollRestore()
                        && !intent.isNearBottom
                    ) {
                        viewport.scrollTo({ top: viewport.scrollHeight, behavior: 'instant' })
                        lastScrollTopRef.current = viewport.scrollTop
                    }
                }
                return
            }

            // No wheel, finger, pointer or scroll key brought the viewport here,
            // and the thread itself sat it at the tail a moment ago: the content
            // moved under the reader (a browser that re-seats a scroller as rows
            // mount above the tail) — it is not the reader leaving the tail.
            // Follow the tail again instead of parking the chat on older rows.
            if (
                intent.isScrollingUp
                && intent.distanceFromBottom > MANUAL_SCROLL_EPSILON_PX
                && autoScrollEnabledRef.current
                && atBottomRef.current
                && !searchTargetHistoryLockRef.current
                && !tailScrollInProgressRef.current
                && !pendingScrollRef.current
                && !hasBlockingScrollRestore()
                && Date.now() - scrollInputAtRef.current > SCROLL_INPUT_RECENCY_MS
                && Date.now() - tailPinnedAtRef.current < WINDOW_CHURN_MS
            ) {
                viewport.scrollTo({ top: viewport.scrollHeight, behavior: 'instant' })
                lastScrollTopRef.current = viewport.scrollTop
                return
            }

            // Scroll position is the source of truth. The loader controller
            // decides whether this demand may start a request; programmatic
            // scroll events cannot bypass backoff or a paused coverage run.
            if (needsCoverage) {
                // A search jump owns the viewport while its historical window
                // is being displayed. Keep automatic resize/scroll events from
                // changing that window, but preserve an explicit user gesture.
                if (explicitUpwardIntent || !searchTargetHistoryLockRef.current) {
                    void requestOlderRef.current(explicitUpwardIntent ? 'user' : 'coverage')
                }
            }

            // Content growth and viewport resizes (mobile keyboard) move the
            // tail without any user gesture. While tail-follow is active, treat
            // a non-upward scroll as layout churn and re-pin to the newest
            // message instead of silently dropping out of tail mode.
            if (
                autoScrollEnabledRef.current
                && !searchTargetHistoryLockRef.current
                && !intent.isScrollingUp
                && !tailScrollInProgressRef.current
                && !hasBlockingScrollRestore()
            ) {
                setShowScrollToBottom(false)
                setAutoScrollMode(true)
                setAtBottomMode(true)
                if (!intent.isNearBottom) {
                    viewport.scrollTo({ top: viewport.scrollHeight, behavior: 'instant' })
                    lastScrollTopRef.current = viewport.scrollTop
                }
                return
            }

            if (intent.isScrollingUp && intent.distanceFromBottom > MANUAL_SCROLL_EPSILON_PX) {
                if (pending && historyLoaderRef.current.runId === pending.runId) {
                    pending.preserveTail = false
                }
                tailScrollInProgressRef.current = false
                setShowScrollToBottom(shouldShowScrollToBottomButton(intent))
                setAutoScrollMode(false)
                setAtBottomMode(false)
                return
            }

            if (intent.isNearBottom) {
                tailScrollInProgressRef.current = false
                setShowScrollToBottom(false)
                setAutoScrollMode(true)
                setAtBottomMode(true)
                return
            }

            // An explicit jump-to-tail uses native smooth scrolling. Its
            // intermediate scroll events are still far from the bottom and
            // must not be mistaken for ordinary history browsing. Keep tail
            // mode armed until the animation arrives or the user reverses it.
            if (tailScrollInProgressRef.current) {
                setShowScrollToBottom(false)
                return
            }

            setShowScrollToBottom((wasVisible) => getScrollToBottomButtonVisibility(wasVisible, intent))
            setAutoScrollMode(false)
            setAtBottomMode(false)
        }

        // Gesture fallback: at scrollTop=0 no further scroll events fire. Give
        // touch users progressive feedback, then load only when they release
        // after crossing the threshold.
        let pullStartY: number | null = null

        const updatePullToLoadState = (state: PullToLoadState) => {
            if (pullToLoadStateRef.current === state) {
                return
            }
            pullToLoadStateRef.current = state
            setPullToLoadState(state)
        }

        const handleKeyDown = (event: KeyboardEvent) => {
            if (isNestedScrollEvent(event)) return
            if (!UPWARD_SCROLL_KEYS.has(event.key)) {
                keyboardResumeActive = false
            }
            const target = event.target
            if (
                event.defaultPrevented
                || event.repeat
                || event.altKey
                || event.ctrlKey
                || event.metaKey
                || !UPWARD_SCROLL_KEYS.has(event.key)
                || target instanceof HTMLInputElement
                || target instanceof HTMLTextAreaElement
                || (target instanceof HTMLElement && target.isContentEditable)
            ) {
                return
            }
            cancelSearchRecentering()
            // Native keyboard scrolling can outlive a fixed intent timeout.
            // Keep this gesture armed until consumed, completed, or cancelled.
            keyboardResumeActive = true
            noteScrollInput()
            if (needsViewportCoverageRef.current({ includePreloadMargin: true })) {
                keyboardResumeActive = false
                void requestOlderRef.current('user')
            }
        }

        const armPointerIntent = () => {
            noteScrollInput()
            keyboardResumeActive = false
            pointerResumeActive = true
            pointerResumeUntil = 0
            pointerResumeLatched = false
            pointerBeganOnSkeleton = gestureAimedAtSkeleton()
        }

        const handlePointerDown = (event: PointerEvent) => {
            if (isNestedScrollEvent(event) || event.button !== 0) {
                return
            }
            cancelSearchRecentering()
            armPointerIntent()
        }

        const isInsideViewport = (clientX: number, clientY: number) => {
            const rect = viewport.getBoundingClientRect()
            return clientX >= rect.left
                && clientX <= rect.right
                && clientY >= rect.top
                && clientY <= rect.bottom
        }

        // Native scrollbar interaction may bypass the viewport's own event
        // listeners. Capture pointer and mouse input at the window boundary,
        // then scope it back to the chat viewport by coordinates.
        const handleWindowPointerDown = (event: PointerEvent) => {
            if (isNestedScrollEvent(event)) return
            if (event.button === 0 && isInsideViewport(event.clientX, event.clientY)) {
                cancelSearchRecentering()
                armPointerIntent()
            }
        }

        const handleWindowMouseDown = (event: MouseEvent) => {
            if (isNestedScrollEvent(event)) return
            if (event.button === 0 && isInsideViewport(event.clientX, event.clientY)) {
                cancelSearchRecentering()
                armPointerIntent()
            }
        }

        const clearPointerIntent = () => {
            pointerResumeActive = false
            pointerResumeUntil = 0
            pointerResumeLatched = false
            pointerBeganOnSkeleton = false
        }

        const handlePointerCancel = (event: PointerEvent) => {
            if (isNestedScrollEvent(event)) return
            const hadActivePointer = pointerResumeActive
            pointerResumeActive = false
            if (hadActivePointer && (event.pointerType === 'touch' || event.pointerType === 'pen')) {
                // Native panning cancels the pointer before some mobile browsers
                // dispatch the resulting scroll event. Retain that explicit input
                // briefly so initial bottom-settling cannot reclaim the viewport.
                pointerResumeUntil = Date.now() + POINTER_CANCEL_INTENT_WINDOW_MS
                return
            }
            pointerResumeUntil = 0
            pointerResumeLatched = false
            pointerBeganOnSkeleton = false
        }

        const handleWheel = (event: WheelEvent) => {
            if (isNestedScrollEvent(event)) return
            cancelSearchRecentering()
            noteScrollInput()
            keyboardResumeActive = false
            if (event.deltaY >= 0) {
                wheelIntentUntil = 0
                wheelBeganOnSkeleton = false
                skeletonWheelUntil = 0
                wheelGestureLatchRef.current = { latched: false, until: 0 }
                syncGesturePark()
                return
            }
            // One trigger per gesture: a trackpad swipe is a burst of wheel
            // events. Remember the gesture before the following scroll event
            // so an approach from outside the preload area is also classified
            // as explicit user intent.
            const now = Date.now()
            if (now - lastWheelAt > WHEEL_GESTURE_GAP_MS) {
                wheelLatched = false
                // Where this gesture began decides whether it is intent at all.
                // A swipe that started on the skeleton stays one gesture until
                // the longer continuation gap says it is over.
                if (gestureAimedAtSkeleton()) {
                    wheelBeganOnSkeleton = true
                } else if (
                    !wheelBeganOnSkeleton
                    || now - lastWheelAt > WHEEL_SKELETON_CONTINUATION_GAP_MS
                ) {
                    wheelBeganOnSkeleton = false
                }
            }
            lastWheelAt = now
            wheelIntentUntil = now + WHEEL_GESTURE_GAP_MS
            wheelGestureLatchRef.current = { latched: wheelLatched && !wheelBeganOnSkeleton, until: wheelIntentUntil }
            if (wheelBeganOnSkeleton) {
                skeletonWheelUntil = now + WHEEL_SKELETON_CONTINUATION_GAP_MS
                syncGesturePark()
                // Not a request for older rows either: it was never aimed at
                // the conversation.
                return
            }
            if (!needsViewportCoverageRef.current({ includePreloadMargin: true }) || wheelLatched) {
                return
            }
            wheelLatched = true
            wheelGestureLatchRef.current = { latched: true, until: wheelIntentUntil }
            void requestOlderRef.current('user')
        }

        const handleTouchStart = (event: TouchEvent) => {
            if (isNestedScrollEvent(event)) return
            cancelSearchRecentering()
            noteScrollInput()
            keyboardResumeActive = false
            updatePullToLoadState('idle')
            // A finger that comes down on the skeleton owns the pan until it
            // lifts, wherever the rows land in between.
            touchBeganOnSkeleton = gestureAimedAtSkeleton()
            if (touchBeganOnSkeleton) {
                skeletonTouchUntil = null
                syncGesturePark()
            }
            pullStartY = (
                viewport.scrollTop <= 0
                && hasMoreMessagesRef.current
                && !isSyncingTailRef.current
                && !isLoadingMoreRef.current
                && !pendingLoadPromiseRef.current
            )
                ? event.touches[0]?.clientY ?? null
                : null
        }

        const handleTouchMove = (event: TouchEvent) => {
            if (isNestedScrollEvent(event)) return
            if (pullStartY === null) {
                return
            }
            if (viewport.scrollTop > 0) {
                pullStartY = null
                updatePullToLoadState('idle')
                return
            }
            const currentY = event.touches[0]?.clientY
            if (currentY !== undefined) {
                updatePullToLoadState(getPullToLoadState(currentY - pullStartY))
            }
        }

        const endSkeletonTouch = () => {
            if (!touchBeganOnSkeleton) {
                return
            }
            touchBeganOnSkeleton = false
            // The fling a released finger leaves behind belongs to the same
            // gesture; keep it out for the usual pointer-cancel window.
            skeletonTouchUntil = Date.now() + POINTER_CANCEL_INTENT_WINDOW_MS
            syncGesturePark()
        }

        const handleTouchEnd = (event: TouchEvent) => {
            if (isNestedScrollEvent(event)) return
            const shouldLoad = pullStartY !== null
                && pullToLoadStateRef.current === 'ready'
                && viewport.scrollTop <= 0
            pullStartY = null
            updatePullToLoadState('idle')
            endSkeletonTouch()
            if (shouldLoad) {
                void requestOlderRef.current('user')
            }
        }

        const handleTouchCancel = (event: TouchEvent) => {
            if (isNestedScrollEvent(event)) return
            pullStartY = null
            updatePullToLoadState('idle')
            endSkeletonTouch()
        }

        const clearKeyboardIntent = () => {
            keyboardResumeActive = false
        }
        const handleScrollEnd = (event: Event) => {
            if (event.target !== viewport) return
            // Recheck the final geometry before retiring unconsumed demand.
            if (keyboardResumeActive && needsViewportCoverageRef.current({ includePreloadMargin: true })) {
                void requestOlderRef.current('user')
            }
            clearKeyboardIntent()
        }

        viewport.addEventListener('scroll', handleScroll, { passive: true })
        viewport.addEventListener('scrollend', handleScrollEnd)
        viewport.addEventListener('focusout', clearKeyboardIntent)
        viewport.addEventListener('keydown', handleKeyDown)
        viewport.addEventListener('pointerdown', handlePointerDown, { passive: true })
        viewport.addEventListener('wheel', handleWheel, { passive: true })
        viewport.addEventListener('touchstart', handleTouchStart, { passive: true })
        viewport.addEventListener('touchmove', handleTouchMove, { passive: true })
        viewport.addEventListener('touchend', handleTouchEnd, { passive: true })
        viewport.addEventListener('touchcancel', handleTouchCancel, { passive: true })
        window.addEventListener('pointerdown', handleWindowPointerDown, { capture: true, passive: true })
        window.addEventListener('mousedown', handleWindowMouseDown, { capture: true, passive: true })
        window.addEventListener('pointerup', clearPointerIntent, { passive: true })
        window.addEventListener('mouseup', clearPointerIntent, { passive: true })
        window.addEventListener('pointercancel', handlePointerCancel, { passive: true })
        window.addEventListener('blur', clearPointerIntent)
        window.addEventListener('blur', clearKeyboardIntent)
        return () => {
            viewport.removeEventListener('scroll', handleScroll)
            viewport.removeEventListener('scrollend', handleScrollEnd)
            viewport.removeEventListener('focusout', clearKeyboardIntent)
            viewport.removeEventListener('keydown', handleKeyDown)
            viewport.removeEventListener('pointerdown', handlePointerDown)
            viewport.removeEventListener('wheel', handleWheel)
            viewport.removeEventListener('touchstart', handleTouchStart)
            viewport.removeEventListener('touchmove', handleTouchMove)
            viewport.removeEventListener('touchend', handleTouchEnd)
            viewport.removeEventListener('touchcancel', handleTouchCancel)
            window.removeEventListener('pointerdown', handleWindowPointerDown, true)
            window.removeEventListener('mousedown', handleWindowMouseDown, true)
            window.removeEventListener('pointerup', clearPointerIntent)
            window.removeEventListener('mouseup', clearPointerIntent)
            window.removeEventListener('pointercancel', handlePointerCancel)
            window.removeEventListener('blur', clearPointerIntent)
            window.removeEventListener('blur', clearKeyboardIntent)
            if (parkTimer !== null) {
                window.clearTimeout(parkTimer)
                parkTimer = null
            }
            delete viewport.dataset.berryGestureParked
            syncGestureParkRef.current = () => {}
        }
    }, []) // Stable: no dependencies, reads from refs

    const scrollToBottomInstant = useCallback(() => {
        if (searchTargetHistoryLockRef.current) return
        const viewport = viewportRef.current
        setShowScrollToBottom(false)
        if (viewport) {
            viewport.scrollTo({ top: viewport.scrollHeight, behavior: 'instant' })
            lastScrollTopRef.current = viewport.scrollTop
            tailPinnedAtRef.current = Date.now()
            // A programmatic relocation ends the gesture that caused it: the
            // native fling momentum otherwise keeps scrolling from the NEW
            // position (cached re-entry swap -> jump to bottom -> residual
            // upward fling carries the viewport deep into history, the same
            // failure the older-page kill covers). There is no gesture to end
            // when the reader gave no scroll input lately, and taking the
            // viewport out of the scroll chain for a frame only to put it back
            // costs a relayout each time: opening a long chat follows the tail
            // a dozen times in a row, and each of those frames is a chance for
            // the browser to seat the viewport at the top of the history —
            // the chat flashing between old and new rows.
            if (Date.now() - scrollInputAtRef.current < SCROLL_INPUT_RECENCY_MS) {
                cancelResidualScrollMomentum(viewport)
            }
            checkVisibleReceipt()
        }
    }, [checkVisibleReceipt])

    const scrollToBottomSmooth = useCallback(() => {
        const viewport = viewportRef.current
        const content = contentRef.current
        if (!viewport) {
            return
        }
        if (content && typeof content.scrollIntoView === 'function') {
            content.scrollIntoView({ block: 'end', behavior: 'smooth' })
        } else {
            viewport.scrollTo({ top: viewport.scrollHeight, behavior: 'smooth' })
        }
    }, [])

    const handleNestedScrollFollowChange = useCallback((followLatest: boolean) => {
        if (!followLatest) {
            clearInitialScrollTimers()
        }
        autoScrollEnabledRef.current = followLatest && atBottomRef.current
    }, [clearInitialScrollTimers])

    // Scroll to bottom handler for the indicator button
    const scrollToBottom = useCallback(() => {
        userCancelledInitialTailRef.current = false
        if (activeSearchTargetId) {
            dismissSearchTarget()
        } else {
            releaseSearchTargetHistoryLock()
        }
        const viewport = viewportRef.current
        setShowScrollToBottom(false)
        if (viewport) {
            tailScrollInProgressRef.current = true
            // Match outline navigation's native smooth-scroll path. Keep
            // instant tail-following disabled until the smooth animation
            // reaches the bottom, otherwise a resize/state update can snap
            // the viewport there before the animation is visible.
            autoScrollEnabledRef.current = false
            scrollToBottomSmooth()
            lastScrollTopRef.current = viewport.scrollTop
        }
        autoScrollEnabledRef.current = true
        atBottomRef.current = true
        if (props.onJumpToTail) {
            // A historical search window can look like it is already at the
            // bottom after a clamped/programmatic scroll. Always use the
            // explicit tail transition so the bounded window is reconciled
            // with the server's latest messages before the next turn renders.
            props.onJumpToTail()
        } else {
            onViewModeChangeRef.current('tail')
        }
    }, [activeSearchTargetId, dismissSearchTarget, props.onJumpToTail, releaseSearchTargetHistoryLock, scrollToBottomSmooth])

    // Reset state when session changes
    useLayoutEffect(() => {
        const hasInitialSearchTarget = Boolean(props.initialTargetMessageId?.trim())
        userCancelledInitialTailRef.current = false
        searchTargetHistoryLockRef.current = false
        setShowScrollToBottom(false)
        autoScrollEnabledRef.current = true
        tailScrollInProgressRef.current = false
        tailWindowRef.current = null
        lastScrollTopRef.current = viewportRef.current?.scrollTop ?? 0
        atBottomRef.current = true
        if (hasInitialSearchTarget) {
            autoScrollEnabledRef.current = false
            atBottomRef.current = false
        } else {
            onViewModeChangeRef.current('tail')
        }
        forceScrollTokenRef.current = props.forceScrollToken
        pendingScrollRef.current = null
        pullToLoadStateRef.current = 'idle'
        setPullToLoadState('idle')
        historyLoaderRef.current = {
            runId: historyLoaderRef.current.runId + 1,
            phase: 'idle',
            source: null,
            failureCount: 0,
            autoPaused: false
        }
        // Reading-position models start clean per session: the previous
        // session's anchor, velocity, latency estimate, fill budget and
        // forward-demand bookkeeping describe a window that is gone.
        readingAnchorTrackerRef.current?.reset()
        velocityTrackerRef.current?.reset()
        shortWindowAutoBudgetRef.current?.reset()
        pageLatencyEmaRef.current = DEFAULT_PAGE_LATENCY_MS
        lastCoverageAppliedScrollTopRef.current = 0
        forwardRequestStateRef.current = { at: 0, historyVersion: null }
        initialScrollSessionRef.current = null
        initialScrollDeadlineRef.current = 0
        clearInitialScrollTimers()
        clearSearchTargetMarker()
        clearSearchTargetScrollTimers()
        clearCoverageCheckTimer()
        clearFailureRetryTimer()
        clearSearchTargetRetryTimer()
        searchTargetValidatedRequestKeyRef.current = null
        searchTargetQueryRetryCountRef.current = 0
        searchTargetContextRetryCountRef.current = 0
        searchTargetRenderRetryCountRef.current = 0
        settlePendingLoad('transient-stop')
    }, [
        props.sessionId,
        clearInitialScrollTimers,
        clearSearchTargetMarker,
        clearSearchTargetRetryTimer,
        clearSearchTargetScrollTimers,
        clearCoverageCheckTimer,
        clearFailureRetryTimer,
        settlePendingLoad
    ])

    useLayoutEffect(() => {
        // Cached re-entry fast path: a hydrated tail window (usable cursor
        // kept; not a retained history window — those carry
        // requiresLatestReset and keep the settle-first gate) already renders
        // the best available tail rows. Land the initial bottom scroll on the
        // first frame instead of waiting for the authoritative latest-page
        // fetch to settle (a 350-450ms network leg), which painted the top of
        // the window first and then jumped to the bottom. Search-target opens
        // and history/cold windows keep the original gate below.
        const cachedTailReady = props.cachedTailFirstFrame === true
        if (
            props.initialTargetMessageId?.trim()
            || searchTargetHistoryLockRef.current
            || initialScrollSessionRef.current === props.sessionId
            || (props.isSyncingTail && !cachedTailReady)
            || props.rawMessagesCount === 0
            || appliedMessagesVersion !== props.messagesVersion
            || hasBlockingScrollRestore()
        ) {
            return
        }

        initialScrollSessionRef.current = props.sessionId
        if (userCancelledInitialTailRef.current) {
            initialScrollDeadlineRef.current = 0
            clearInitialScrollTimers()
            return
        }
        autoScrollEnabledRef.current = true
        atBottomRef.current = true
        onViewModeChangeRef.current('tail')
        scrollToBottomInstant()

        initialScrollDeadlineRef.current = Date.now() + INITIAL_SCROLL_SETTLE_MS
        clearInitialScrollTimers()
        initialScrollTimersRef.current = INITIAL_SCROLL_SETTLE_DELAYS_MS.map((delay) => window.setTimeout(() => {
            if (
                initialScrollSessionRef.current !== props.sessionId
                || !autoScrollEnabledRef.current
                || searchTargetHistoryLockRef.current
                || hasBlockingScrollRestore()
            ) {
                return
            }
            scrollToBottomInstant()
        }, delay))
        // The first rows just landed. A gesture that began on the skeleton and
        // is still running must not dump its remainder on them.
        syncGestureParkRef.current()
    }, [
        props.sessionId,
        props.initialTargetMessageId,
        props.isSyncingTail,
        props.cachedTailFirstFrame,
        props.rawMessagesCount,
        props.messagesVersion,
        appliedMessagesVersion,
        scrollToBottomInstant,
        clearInitialScrollTimers,
        hasBlockingScrollRestore
    ])

    useLayoutEffect(() => {
        const targetMessageId = activeSearchTargetId
        if (!targetMessageId) {
            const preserveScrollTimers = preserveSearchTargetScrollOnReleaseRef.current
                || searchTargetScrollCleanupTimerRef.current !== null
            preserveSearchTargetScrollOnReleaseRef.current = false
            releaseSearchTargetHistoryLock({ preserveScrollTimers })
            setIsLocatingSearchTarget(false)
            // The route target is cleared after a successful jump. Reset the
            // per-target phase so selecting the same search result later can
            // start a fresh jump instead of being stuck at `complete`.
            if (searchTargetJumpRef.current !== null) {
                searchTargetJumpRef.current = null
                searchTargetValidatedRequestKeyRef.current = null
                clearSearchTargetRetryTimer()
                searchTargetQueryRetryCountRef.current = 0
                searchTargetContextRetryCountRef.current = 0
                searchTargetRenderRetryCountRef.current = 0
            }
            return
        }
        const searchRequestKey = `${props.sessionId}\u0000${props.searchRequestId ?? 0}\u0000${targetSearchQuery}`
        searchTargetHistoryLockRef.current = true
        autoScrollEnabledRef.current = false
        atBottomRef.current = false
        const previous = searchTargetJumpRef.current
        if (
            previous
            && previous.messageId === targetMessageId
            && previous.messageQuery === targetSearchQuery
            && previous.requestId === props.searchRequestId
            && previous.phase === 'complete'
        ) {
            setIsLocatingSearchTarget(false)
            return
        }
        if (
            previous
            && previous.messageId === targetMessageId
            && previous.messageQuery === targetSearchQuery
            && previous.requestId === props.searchRequestId
            && previous.phase === 'failed'
        ) {
            searchTargetHistoryLockRef.current = false
            setIsLocatingSearchTarget(false)
            return
        }
        if (
            props.isSyncingTail
            || props.isLoadingMoreMessages
            || (!targetMessageId && props.rawMessagesCount === 0)
        ) {
            setIsLocatingSearchTarget(true)
            return
        }

        if (
            !previous
            || previous.messageId !== targetMessageId
            || previous.messageQuery !== targetSearchQuery
            || previous.requestId !== props.searchRequestId
        ) {
            clearSearchTargetRetryTimer()
            clearSearchTargetMarker()
            clearSearchTargetScrollTimers()
            preserveSearchTargetScrollOnReleaseRef.current = false
            searchTargetQueryRetryCountRef.current = 0
            searchTargetContextRetryCountRef.current = 0
            searchTargetRenderRetryCountRef.current = 0
            searchTargetJumpRef.current = {
                messageId: targetMessageId,
                messageQuery: targetSearchQuery,
                requestId: props.searchRequestId,
                phase: 'idle'
            }
        }
        const jump = searchTargetJumpRef.current
        if (!jump) {
            setIsLocatingSearchTarget(false)
            return
        }
        if (jump.phase === 'complete' || jump.phase === 'failed') {
            setIsLocatingSearchTarget(false)
            return
        }
        setIsLocatingSearchTarget(true)
        if (jump.phase === 'loading') {
            return
        }

        // assistant-ui can still have the previous window's DOM mounted for
        // one or more renders after the message store publishes a new window.
        // Do not anchor a search target against that stale DOM: a tail
        // reconciliation can otherwise clear the route target before the
        // historical context is rendered, making the jump appear to work and
        // then snap back to the latest messages.
        if (
            appliedMessagesVersion !== props.messagesVersion
            || appliedHistoryVersion !== props.historyVersion
        ) {
            if (searchTargetRenderRetryCountRef.current >= MAX_SEARCH_TARGET_RENDER_RETRIES) {
                jump.phase = 'failed'
                dismissSearchTarget()
                return
            }
            if (jump.phase !== 'waiting-render') {
                jump.phase = 'waiting-runtime'
            }
            searchTargetRenderRetryCountRef.current += 1
            scheduleSearchTargetRetry(SEARCH_TARGET_QUERY_RETRY_DELAY_MS)
            return
        }

        // Even when a cached window already renders the target row, refresh
        // bounded server context once per search request so offline appends or
        // rewinds update epoch, snapshot head, and forward pagination cursors.
        const hasValidatedServerContext = !props.onLoadMessageContext
            || searchTargetValidatedRequestKeyRef.current === searchRequestKey
        // Pending requests can be synthesized from live agent state without a
        // stored transcript row. SessionChat has already validated that request,
        // so a rendered anchor is authoritative; only missing anchors need the
        // bounded server-context load for unloaded history.
        const canUseRenderedTarget = hasValidatedServerContext
            || props.targetHighlightKind === 'pending-request'
        const target = canUseRenderedTarget
            ? findConversationMessageAnchor(targetMessageId, targetSearchQuery)
            : null
        if (target instanceof HTMLElement) {
            const targetRange = targetSearchQuery
                ? findConversationMessageTextRange(target, targetSearchQuery)
                : null
            if (
                targetSearchQuery
                && !targetRange
                && searchTargetQueryRetryCountRef.current < MAX_SEARCH_TARGET_QUERY_RETRIES
            ) {
                searchTargetQueryRetryCountRef.current += 1
                scheduleSearchTargetRetry(SEARCH_TARGET_QUERY_RETRY_DELAY_MS)
                return
            }

            clearSearchTargetRetryTimer()
            jump.phase = 'complete'
            setIsLocatingSearchTarget(false)
            searchTargetHistoryLockRef.current = true
            clearInitialScrollTimers()
            autoScrollEnabledRef.current = false
            atBottomRef.current = false
            onViewModeChangeRef.current('history')
            const matchMarker = targetRange
                ? createSearchMatchMarker(
                    targetRange,
                    targetMessageId
                )
                : null
            if (target instanceof HTMLElement && props.targetHighlightKind === 'pending-request') {
                let collapsed = target.closest<HTMLDetailsElement>('details')
                while (collapsed) {
                    collapsed.open = true
                    collapsed = collapsed.parentElement?.closest<HTMLDetailsElement>('details') ?? null
                }
            }
            scrollSearchTargetIntoView(matchMarker ?? target, viewportRef.current)
            scheduleSearchTargetScroll(targetMessageId, targetSearchQuery, target)
            if (!matchMarker) {
                if (props.targetHighlightKind === 'pending-request') {
                    for (const previous of Array.from(document.querySelectorAll<HTMLElement>(
                        `.${PENDING_REQUEST_TARGET_HIGHLIGHT_CLASS}`
                    ))) {
                        previous.classList.remove(PENDING_REQUEST_TARGET_HIGHLIGHT_CLASS)
                    }
                    void target.offsetWidth
                    target.classList.add(PENDING_REQUEST_TARGET_HIGHLIGHT_CLASS)
                    if (pendingRequestTargetCleanupTimerRef.current !== null) {
                        window.clearTimeout(pendingRequestTargetCleanupTimerRef.current)
                    }
                    pendingRequestTargetCleanupTimerRef.current = window.setTimeout(() => {
                        target.classList.remove(PENDING_REQUEST_TARGET_HIGHLIGHT_CLASS)
                        pendingRequestTargetCleanupTimerRef.current = null
                    },PENDING_REQUEST_TARGET_CLEANUP_MS)
                } else {
                    target.classList.add(SEARCH_TARGET_HIGHLIGHT_CLASS)
                }
            }
            preserveSearchTargetScrollOnReleaseRef.current = props.targetHighlightKind === 'pending-request'
            props.onInitialTargetConsumed?.()
            return
        }

        // The context response is committed to the message window before
        // assistant-ui has necessarily rendered its message components. Keep
        // the target alive and wait for a later runtime/version or DOM retry;
        // do not issue a second context request during this hand-off window.
        if (jump.phase === 'waiting-render') {
            if (searchTargetRenderRetryCountRef.current >= MAX_SEARCH_TARGET_RENDER_RETRIES) {
                jump.phase = 'failed'
                dismissSearchTarget()
                return
            }
            searchTargetRenderRetryCountRef.current += 1
            scheduleSearchTargetRetry(SEARCH_TARGET_QUERY_RETRY_DELAY_MS)
            return
        }

        if (!props.onLoadMessageContext) {
            jump.phase = 'failed'
            dismissSearchTarget()
            return
        }

        jump.phase = 'loading'
        setIsLocatingSearchTarget(true)
        const searchRequestId = props.searchRequestId
        void props.onLoadMessageContext(targetMessageId).then((loaded) => {
            const current = searchTargetJumpRef.current
            if (!current || current.messageId !== targetMessageId || current.requestId !== searchRequestId) return
            if (!loaded) {
                // A false result can be a transient busy/invalidated window.
                // Retry a few times while preserving the route target instead
                // of silently consuming it and leaving the user at the tail.
                if (searchTargetContextRetryCountRef.current < MAX_SEARCH_TARGET_CONTEXT_RETRIES) {
                    searchTargetContextRetryCountRef.current += 1
                    current.phase = 'idle'
                    scheduleSearchTargetRetry(SEARCH_TARGET_QUERY_RETRY_DELAY_MS)
                } else {
                    current.phase = 'failed'
                    dismissSearchTarget()
                }
                return
            }
            searchTargetValidatedRequestKeyRef.current = searchRequestKey
            current.phase = 'waiting-render'
            searchTargetRenderRetryCountRef.current = 0
            setSearchTargetRetryVersion((version) => version + 1)
        }).catch(() => {
            const current = searchTargetJumpRef.current
            if (!current || current.messageId !== targetMessageId || current.requestId !== searchRequestId) return
            if (searchTargetContextRetryCountRef.current < MAX_SEARCH_TARGET_CONTEXT_RETRIES) {
                searchTargetContextRetryCountRef.current += 1
                current.phase = 'idle'
                scheduleSearchTargetRetry(SEARCH_TARGET_QUERY_RETRY_DELAY_MS)
            } else {
                current.phase = 'failed'
                dismissSearchTarget()
            }
        })
    }, [
        activeSearchTargetId,
        clearInitialScrollTimers,
        clearSearchTargetMarker,
        clearSearchTargetRetryTimer,
        clearSearchTargetScrollTimers,
        dismissSearchTarget,
        releaseSearchTargetHistoryLock,
        scheduleSearchTargetRetry,
        scheduleSearchTargetScroll,
        appliedHistoryVersion,
        appliedMessagesVersion,
        props.historyVersion,
        props.isLoadingMoreMessages,
        props.isSyncingTail,
        props.messagesVersion,
        props.onInitialTargetConsumed,
        props.onLoadMessageContext,
        props.rawMessagesCount,
        props.searchRequestId,
        searchTargetRetryVersion,
        targetSearchQuery
    ])

    useEffect(() => {
        return () => {
            historyLoaderRef.current.runId += 1
            clearInitialScrollTimers()
            clearSearchTargetMarker()
            clearSearchTargetScrollTimers()
            clearCoverageCheckTimer()
            clearFailureRetryTimer()
            clearSearchTargetRetryTimer()
            settlePendingLoad('transient-stop')
        }
    }, [
        clearInitialScrollTimers,
        clearSearchTargetMarker,
        clearSearchTargetRetryTimer,
        clearSearchTargetScrollTimers,
        clearCoverageCheckTimer,
        clearFailureRetryTimer,
        settlePendingLoad
    ])

    useEffect(() => {
        if (forceScrollTokenRef.current === props.forceScrollToken) {
            return
        }
        forceScrollTokenRef.current = props.forceScrollToken
        scrollToBottom()
    }, [props.forceScrollToken, scrollToBottom])

    const needsViewportCoverage = useCallback((options?: { includePreloadMargin?: boolean }): boolean => {
        // Mounted rows are the tail of a larger loaded window: older rows are
        // local, not a hub page.
        if (threadRenderWindowRef.current?.isPartial()) return false
        const viewport = viewportRef.current
        const sentinel = topSentinelRef.current
        if (!viewport || !sentinel || viewport.clientHeight <= 0) {
            return false
        }
        const isPinnedAtTail = autoScrollEnabledRef.current
            && atBottomRef.current
            && !searchTargetHistoryLockRef.current
            && viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= AUTO_SCROLL_RESUME_THRESHOLD_PX
        const includePreloadMargin = options?.includePreloadMargin ?? !isPinnedAtTail
        if (!includePreloadMargin) {
            return viewport.scrollHeight <= viewport.clientHeight + 1
        }
        const viewportRect = viewport.getBoundingClientRect()
        const sentinelRect = sentinel.getBoundingClientRect()
        // Predictive margin: while the reader is moving up fast, request the
        // next older page as far ahead as they will travel during one measured
        // page latency, instead of the fixed 200px base margin.
        const preloadMarginPx = predictivePreloadMarginPx({
            velocityPxPerMs: velocityTrackerRef.current?.upwardVelocityPxPerMs(Date.now()) ?? 0,
            pageLatencyMs: pageLatencyEmaRef.current,
            baseMarginPx: HISTORY_PRELOAD_MARGIN_PX,
            maxMarginPx: MAX_PRELOAD_MARGIN_PX
        })
        return shouldLoadOlderForViewport({
            scrollHeight: viewport.scrollHeight,
            clientHeight: viewport.clientHeight,
            viewportTop: viewportRect.top,
            sentinelTop: sentinelRect.top,
            sentinelBottom: sentinelRect.bottom,
            preloadMarginPx
        })
    }, [])
    needsViewportCoverageRef.current = needsViewportCoverage

    /**
     * Whether an auto-paused coverage run may continue: a bounded short-window
     * fill budget, or genuine upward progress past the last applied page.
     */
    const renewCoverageDemand = useCallback((): boolean => {
        const viewport = viewportRef.current
        if (!viewport) return false
        // One older page per wheel gesture. A swipe's own ticks stay latched to
        // the page it asked for; while they are still arriving, the automatic
        // path must not ask for another. A fling's momentum keeps producing
        // them, so chaining here carried the reader through page after page of
        // freshly prepended history — the "it flew me to long ago" top.
        const gesture = wheelGestureLatchRef.current
        if (gesture.latched && gesture.until > Date.now()) {
            return false
        }
        const budget = shortWindowAutoBudgetRef.current
        const isShortWindow = viewport.scrollHeight <= viewport.clientHeight + 1
        if (budget?.canAutoLoad(isShortWindow)) {
            budget.consume()
            return true
        }
        return viewport.scrollTop < lastCoverageAppliedScrollTopRef.current - MIN_COVERAGE_PROGRESS_PX
    }, [])

    const scheduleCoverageAfterSettling = useCallback(() => {
        clearCoverageCheckTimer()
        if (historyLoaderRef.current.autoPaused) {
            return
        }
        const delay = getHistoryCoverageRetryDelay(initialScrollDeadlineRef.current, Date.now())
        coverageCheckTimerRef.current = window.setTimeout(() => {
            coverageCheckTimerRef.current = null
            if (
                !searchTargetHistoryLockRef.current
                && isReadyForAutomaticCoverage()
                && needsViewportCoverage()
            ) {
                void requestOlderRef.current('coverage')
            }
        }, delay)
    }, [clearCoverageCheckTimer, isReadyForAutomaticCoverage, needsViewportCoverage])

    const startHistoryLoadAttempt = useCallback((runId: number): void => {
        const state = historyLoaderRef.current
        if (state.runId !== runId || !pendingLoadPromiseRef.current) {
            return
        }
        const finishStoppedAttempt = (
            current: HistoryLoaderState,
            result: Exclude<OlderHistoryLoadResult, 'loaded'>,
            autoPaused = current.autoPaused
        ) => {
            clearFailureRetryTimer()
            pendingScrollRef.current = null
            historyLoaderRef.current = {
                ...current,
                phase: 'idle',
                source: null,
                failureCount: 0,
                autoPaused
            }
            settlePendingLoad(result)
            if (
                result === 'transient-stop'
                && !isSyncingTailRef.current
                && !isLoadingMoreRef.current
            ) {
                scheduleCoverageAfterSettling()
            }
        }

        if (state.source === 'coverage' && !isReadyForAutomaticCoverage()) {
            finishStoppedAttempt(state, 'transient-stop')
            return
        }
        const includePreloadMargin = state.source === 'user' ? true : undefined
        if (state.source !== 'consumer' && !needsViewportCoverage({ includePreloadMargin })) {
            finishStoppedAttempt(state, 'transient-stop')
            return
        }
        if (isSyncingTailRef.current || isLoadingMoreRef.current) {
            finishStoppedAttempt(state, 'transient-stop')
            return
        }
        if (!hasMoreMessagesRef.current) {
            finishStoppedAttempt(state, 'terminal-stop', true)
            return
        }

        const viewport = viewportRef.current
        if (!viewport) {
            finishStoppedAttempt(state, 'transient-stop')
            return
        }

        clearFailureRetryTimer()
        const distanceFromBottom = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight
        const preserveTail = state.source === 'coverage'
            && autoScrollEnabledRef.current
            && atBottomRef.current
            && !searchTargetHistoryLockRef.current
            && distanceFromBottom <= AUTO_SCROLL_RESUME_THRESHOLD_PX
        const anchor = captureScrollAnchor(viewport)
        pendingScrollRef.current = {
            runId,
            anchor,
            prependFirstCardMetrics: capturePrependFirstCardMetrics(viewport, anchor),
            scrollTop: viewport.scrollTop,
            scrollHeight: viewport.scrollHeight,
            targetHistoryVersion: null,
            preserveTail
        }
        if (!preserveTail) {
            autoScrollEnabledRef.current = false
        }
        historyLoaderRef.current = { ...state, phase: 'loading' }

        const attemptStartedAt = Date.now()
        void (async () => {
            let outcome: OlderLoadOutcome
            try {
                outcome = await onLoadMoreRef.current((historyVersion) => {
                    const current = historyLoaderRef.current
                    const pending = pendingScrollRef.current
                    if (
                        current.runId !== runId
                        || !pendingLoadPromiseRef.current
                        || !pending
                        || pending.runId !== runId
                    ) {
                        return false
                    }
                    if (
                        current.source !== 'consumer'
                        && !needsViewportCoverage({ includePreloadMargin: current.source === 'user' ? true : undefined })
                    ) {
                        return false
                    }
                    pending.targetHistoryVersion = historyVersion
                    historyLoaderRef.current = { ...current, phase: 'awaiting-render' }
                    return true
                }, {
                    // The window must keep the row the reader is on when the
                    // older page is trimmed to fit: without it the row the
                    // scroll restore names is gone and the viewport falls back
                    // to a height guess that lands in old history.
                    resolvePreserveMessageId: () => anchorMessageIdFromAnchor(pendingScrollRef.current?.anchor ?? null)
                })
            } catch (error) {
                outcome = {
                    kind: 'failed',
                    error: error instanceof Error
                        ? error
                        : new Error('Failed to load older messages')
                }
            }

            const current = historyLoaderRef.current
            if (current.runId !== runId || !pendingLoadPromiseRef.current) {
                return
            }

            if (outcome.kind === 'applied') {
                // Feed the measured request→apply latency into the predictive
                // preload margin's latency estimate.
                pageLatencyEmaRef.current = nextLatencyEma(pageLatencyEmaRef.current, Date.now() - attemptStartedAt)
                const pending = pendingScrollRef.current
                if (!pending || pending.runId !== runId) {
                    finishStoppedAttempt(current, 'transient-stop')
                    return
                }
                pending.targetHistoryVersion = outcome.historyVersion
                historyLoaderRef.current = { ...current, phase: 'awaiting-render' }
                return
            }

            pendingScrollRef.current = null
            if (outcome.kind === 'failed') {
                const failureCount = current.failureCount + 1
                console.error('Failed to load older messages:', outcome.error)
                if (failureCount <= MAX_COVERAGE_LOAD_RETRIES) {
                    historyLoaderRef.current = {
                        ...current,
                        phase: 'backoff',
                        failureCount
                    }
                    const delay = COVERAGE_FAILURE_RETRY_DELAY_MS * failureCount
                    failureRetryTimerRef.current = window.setTimeout(() => {
                        failureRetryTimerRef.current = null
                        const retryState = historyLoaderRef.current
                        if (retryState.runId !== runId || retryState.phase !== 'backoff') {
                            return
                        }
                        startHistoryLoadAttemptRef.current(runId)
                    }, delay)
                    return
                }
                finishStoppedAttempt(current, 'terminal-stop', true)
                return
            }

            const terminalStop = outcome.reason === 'epoch-reset'
                || outcome.reason === 'exhausted'
                || outcome.reason === 'unavailable'
            finishStoppedAttempt(
                current,
                terminalStop ? 'terminal-stop' : 'transient-stop',
                terminalStop ? true : current.autoPaused
            )
        })()
    }, [
        clearFailureRetryTimer,
        isReadyForAutomaticCoverage,
        needsViewportCoverage,
        scheduleCoverageAfterSettling,
        settlePendingLoad
    ])
    startHistoryLoadAttemptRef.current = startHistoryLoadAttempt

    const requestOlder = useCallback((source: HistoryLoadSource): Promise<OlderHistoryLoadResult> => {
        // The loaded window already holds rows above the mounted tail: show
        // those before asking the hub for another page. The reader's scroll gets
        // the next local rows first, and only a fully mounted window reaches
        // the network.
        const renderWindow = threadRenderWindowRef.current
        if (renderWindow?.isPartial()) {
            renderWindow.expandEarlier()
            return Promise.resolve('transient-stop')
        }
        const viewport = viewportRef.current
        const movedAwayFromBottom = viewport != null
            && viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight > AUTO_SCROLL_RESUME_THRESHOLD_PX
        const disableTailFollowingForUser = () => {
            initialScrollDeadlineRef.current = 0
            clearInitialScrollTimers()
            userCancelledInitialTailRef.current = true
            autoScrollEnabledRef.current = false
            if (pendingScrollRef.current && historyLoaderRef.current.runId === pendingScrollRef.current.runId) {
                pendingScrollRef.current.preserveTail = false
            }
        }

        if (source === 'user' && movedAwayFromBottom) {
            disableTailFollowingForUser()
        }

        if (pendingLoadPromiseRef.current) {
            if (source === 'user') {
                disableTailFollowingForUser()
            }
            return pendingLoadPromiseRef.current
        }

        let state = historyLoaderRef.current
        if (source === 'coverage') {
            if (state.autoPaused) {
                // An applied page consumes automatic demand; a new one needs
                // renewed demand, in one of exactly two forms:
                //  - a window still shorter than the viewport, while the
                //    bounded fill budget lasts (V3: at most two extra pages);
                //  - real upward progress past the last applied page's
                //    position — momentum scrolling produces it, render /
                //    resize / scroll-restoration events do not.
                if (!renewCoverageDemand()) {
                    return Promise.resolve('terminal-stop')
                }
            }
            if (
                !isReadyForAutomaticCoverage()
                || (isInitialScrollSettling() && !canBypassInitialSettlingForUncoveredTail())
                || !needsViewportCoverage()
            ) {
                return Promise.resolve('transient-stop')
            }
        } else {
            if (!hasMoreMessagesRef.current) {
                return Promise.resolve('terminal-stop')
            }
            if (source === 'user' && state.autoPaused) {
                state = { ...state, autoPaused: false }
                historyLoaderRef.current = state
            }
        }

        if (
            state.phase !== 'idle'
            || isSyncingTailRef.current
            || isLoadingMoreRef.current
            || !viewport
        ) {
            return Promise.resolve('transient-stop')
        }
        if (!hasMoreMessagesRef.current) {
            return Promise.resolve('terminal-stop')
        }

        if (source !== 'coverage') {
            // Explicit consumers must not be swallowed by the initial
            // scroll-to-bottom settling window once a load actually starts.
            if (source === 'user') {
                disableTailFollowingForUser()
            } else {
                initialScrollDeadlineRef.current = 0
                clearInitialScrollTimers()
            }
        }

        clearCoverageCheckTimer()
        clearFailureRetryTimer()
        const runId = state.runId + 1
        historyLoaderRef.current = {
            runId,
            phase: 'loading',
            source,
            failureCount: 0,
            autoPaused: source === 'user' ? false : state.autoPaused
        }
        const loadPromise = new Promise<OlderHistoryLoadResult>((resolve) => {
            pendingLoadResolveRef.current = resolve
        })
        pendingLoadPromiseRef.current = loadPromise
        startHistoryLoadAttemptRef.current(runId)
        return loadPromise
    }, [
        clearCoverageCheckTimer,
        clearFailureRetryTimer,
        clearInitialScrollTimers,
        isInitialScrollSettling,
        canBypassInitialSettlingForUncoveredTail,
        isReadyForAutomaticCoverage,
        needsViewportCoverage,
        renewCoverageDemand
    ])
    requestOlderRef.current = requestOlder

    const loadOlderFromConsumer = useCallback((): Promise<OlderHistoryLoadResult> => {
        return requestOlder('consumer')
    }, [requestOlder])

    const loadOlderForOutline = useCallback(async (): Promise<boolean> => {
        return await loadOlderFromConsumer() === 'loaded'
    }, [loadOlderFromConsumer])

    const handleOutlineSelect = useCallback(async (item: ConversationOutlineItem) => {
        const renderWindow = threadRenderWindowRef.current
        let windowChanged = false
        if (renderWindow && !document.getElementById(getConversationMessageAnchorId(item.targetMessageId))) {
            const matches = (threadId: string) =>
                threadId === item.targetMessageId
                || threadIdMatchesSourceMessage(threadId, item.targetMessageId)
            windowChanged = renderWindow.revealMessage(item.targetMessageId)
                || renderWindow.revealMatching(matches)
            if (!windowChanged && renderWindow.isPartial()) {
                windowChanged = renderWindow.expandAll()
            }
        }
        if (windowChanged) {
            await new Promise<void>((resolve) => {
                if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => resolve())
                else setTimeout(resolve, 0)
            })
        }
        const target = await locateOutlineTargetMessage({
            targetMessageId: item.targetMessageId,
            findTarget: (anchorId) => document.getElementById(anchorId),
            hasMoreMessages: () => hasMoreMessagesRef.current,
            loadOlderPreservingScroll: loadOlderForOutline
        })
        if (target) {
            target.scrollIntoView({ block: 'start', behavior: 'smooth' })
            autoScrollEnabledRef.current = false
        }
        props.onOutlineItemClick?.(item)
        props.onOutlineOpenChange(false)
    }, [loadOlderForOutline, props.onOutlineItemClick, props.onOutlineOpenChange])

    useEffect(() => {
        if (searchTargetHistoryLockRef.current) {
            clearCoverageCheckTimer()
            return
        }
        // A window that is no longer short re-arms the bounded automatic fill:
        // a later collapse back to short starts a fresh, bounded episode.
        const budgetViewport = viewportRef.current
        shortWindowAutoBudgetRef.current?.noteWindow(
            budgetViewport !== null
                && budgetViewport.scrollHeight <= budgetViewport.clientHeight + 1
        )
        if (
            !props.hasMoreMessages
            || props.isSyncingTail
            || props.isLoadingMoreMessages
            || appliedMessagesVersion !== props.messagesVersion
            || (props.rawMessagesCount > 0 && isAwaitingInitialTailCommit())
        ) {
            clearCoverageCheckTimer()
            return
        }
        if (!needsViewportCoverage()) {
            return
        }
        if (isInitialScrollSettling() && !canBypassInitialSettlingForUncoveredTail()) {
            scheduleCoverageAfterSettling()
            return
        }
        void requestOlderRef.current('coverage')
    }, [
        props.hasMoreMessages,
        props.isSyncingTail,
        props.isLoadingMoreMessages,
        props.rawMessagesCount,
        props.messagesVersion,
        appliedMessagesVersion,
        isAwaitingInitialTailCommit,
        isInitialScrollSettling,
        canBypassInitialSettlingForUncoveredTail,
        needsViewportCoverage,
        scheduleCoverageAfterSettling,
        clearCoverageCheckTimer
    ])

    const unifiedResizeHandlersRef = useRef({
        updateScrollbarGutter,
        scrollToBottomInstant,
        scrollToBottomSmooth,
        isInitialScrollSettling,
        canBypassInitialSettlingForUncoveredTail,
        hasBlockingScrollRestore,
        isReadyForAutomaticCoverage,
        needsViewportCoverage,
        scheduleCoverageAfterSettling,
    })
    unifiedResizeHandlersRef.current = {
        updateScrollbarGutter,
        scrollToBottomInstant,
        scrollToBottomSmooth,
        isInitialScrollSettling,
        canBypassInitialSettlingForUncoveredTail,
        hasBlockingScrollRestore,
        isReadyForAutomaticCoverage,
        needsViewportCoverage,
        scheduleCoverageAfterSettling,
    }

    useEffect(() => {
        // Unified rAF-batched ResizeObserver covering all viewport & content
        // resize responsibilities (scrollbar gutter, width-reflow reading
        // anchor, tail-follow scroll, older-history coverage, and forward-page
        // coverage) so streaming height growth never fires redundant observers.
        const content = contentRef.current
        const viewport = viewportRef.current
        if (!content || !viewport || typeof ResizeObserver === 'undefined') {
            return
        }

        const followingTail = () => tailScrollInProgressRef.current
            || (autoScrollEnabledRef.current && atBottomRef.current)
        const captureReadingAnchor = (): (ScrollAnchor & { height: number }) | null => {
            if (followingTail()) return null
            const captured = captureScrollAnchor(viewport)
            const element = captured ? document.getElementById(captured.id) : null
            return captured && element ? { ...captured, height: element.getBoundingClientRect().height } : null
        }
        let anchor = captureReadingAnchor()
        let lastWidth = content.getBoundingClientRect().width
        let scrollFrame: number | null = null
        // The thread's own placements (a page restore, a kept place) become the reader's place.
        adoptReadingAnchorRef.current = () => {
            anchor = captureReadingAnchor()
            readingAnchorTrackerRef.current?.record(anchor, viewport.scrollTop)
        }
        const handleScroll = () => {
            if (scrollFrame !== null) return
            scrollFrame = requestAnimationFrame(() => {
                scrollFrame = null
                // Mid-drag, the width may already have changed again: leave the
                // pre-reflow anchor for the observer to restore first.
                if (content.getBoundingClientRect().width !== lastWidth) return
                anchor = captureReadingAnchor()
                // The reading-anchor keeper's baseline moves with the reader:
                // a later async resize above the row is drift, not a scroll.
                readingAnchorTrackerRef.current?.record(anchor, viewport.scrollTop)
            })
        }
        viewport.addEventListener('scroll', handleScroll, { passive: true })

        let resizeFrame: number | null = null
        let viewportDirty = false
        let contentDirty = false

        /**
         * Compensate async height changes (Shiki highlighting, images, math,
         * tool groups unfolding) that land ABOVE the row the reader is on:
         * with browser scroll anchoring disabled on message rows, the growth
         * shifts what the reader is looking at even though they never
         * scrolled. Only compensates when no scroll happened since the
         * record — a reader who moved gets their new position adopted
         * instead (the tracker refuses to fight an active reader).
         */
        const compensateReadingAnchorDrift = () => {
            const tracker = readingAnchorTrackerRef.current
            const anchorId = tracker?.anchorId
            if (!tracker || !anchorId) return
            // The pending older-page restore owns the viewport until it
            // lands; anything it does is not reading drift.
            if (pendingScrollRef.current) return
            if (historyLoaderRef.current.phase === 'awaiting-render') return
            // A smooth jump to the tail is on its way; a search jump owns the viewport.
            if (tailScrollInProgressRef.current || searchTargetHistoryLockRef.current) return
            const target = resolveScrollAnchorTarget(viewport, { id: anchorId })
            if (!target) return
            const viewportRect = viewport.getBoundingClientRect()
            const targetRect = target.getBoundingClientRect()
            const delta = tracker.compensationFor(
                { id: anchorId, topOffset: targetRect.top - viewportRect.top },
                viewport.scrollTop,
                { viewportHeight: viewport.clientHeight }
            )
            if (delta === null) return
            viewport.scrollTop += delta
            lastScrollTopRef.current = viewport.scrollTop
        }

        const flushResize = () => {
            resizeFrame = null
            const handleViewport = viewportDirty
            const handleContent = contentDirty
            viewportDirty = false
            contentDirty = false
            const handlers = unifiedResizeHandlersRef.current

            if (handleViewport) {
                handlers.updateScrollbarGutter()
            }

            if (handleContent) {
                const width = content.getBoundingClientRect().width
                const widthChanged = width !== lastWidth
                lastWidth = width
                // A settled search result keeps its history lock, and its row is
                // the visible anchor, so it stays in view through the reflow too.
                if (widthChanged && anchor && !followingTail() && !handlers.hasBlockingScrollRestore()) {
                    const element = document.getElementById(anchor.id)
                    const height = element?.getBoundingClientRect().height ?? 0
                    const topOffset = anchor.topOffset < 0 && anchor.height > 0 && height > 0
                        ? anchor.topOffset * (height / anchor.height)
                        : anchor.topOffset
                    restoreScrollAnchor(viewport, { id: anchor.id, topOffset })
                }
                if (!widthChanged) {
                    // Height-only content growth: keep the reading row where
                    // the reader left it. (Width reflow was restored above and
                    // already moved scrollTop, so the tracker would — rightly —
                    // decline to double-adjust on those frames.)
                    compensateReadingAnchorDrift()
                }
                anchor = captureReadingAnchor()
                readingAnchorTrackerRef.current?.record(anchor, viewport.scrollTop)

                // Message DOM can grow after messagesVersion commits (assistant-ui
                // updates its external runtime in an effect, then markdown/tool
                // content may resize). Keep a smooth tail jump aligned with the
                // newest content until it reaches the bottom; otherwise the
                // browser's original smooth-scroll target can become stale.
                if (tailScrollInProgressRef.current && !handlers.hasBlockingScrollRestore()) {
                    handlers.scrollToBottomSmooth()
                } else if (
                    autoScrollEnabledRef.current
                    && atBottomRef.current
                    && !searchTargetHistoryLockRef.current
                    && !handlers.hasBlockingScrollRestore()
                ) {
                    handlers.scrollToBottomInstant()
                }
                // Late content growth can leave the viewport near the top without
                // a scroll event. Submit demand through the same controller; an
                // in-flight load, backoff, or paused run remains exclusive.
                if (
                    !searchTargetHistoryLockRef.current
                    && !handlers.hasBlockingScrollRestore()
                    && handlers.isReadyForAutomaticCoverage()
                    && handlers.needsViewportCoverage()
                ) {
                    if (handlers.isInitialScrollSettling() && !handlers.canBypassInitialSettlingForUncoveredTail()) {
                        handlers.scheduleCoverageAfterSettling()
                    } else {
                        void requestOlderRef.current('coverage')
                    }
                }
            }

            if ((handleViewport || handleContent) && hasMoreNewerRef.current) {
                if (viewport.scrollHeight - viewport.clientHeight <= 2) {
                    requestForwardPageRef.current()
                }
            }
        }

        const observer = new ResizeObserver((entries) => {
            if (!entries || entries.length === 0) {
                viewportDirty = true
                contentDirty = true
            } else {
                for (const entry of entries) {
                    if (entry.target === viewport) {
                        viewportDirty = true
                    } else {
                        contentDirty = true
                    }
                }
            }
            if (resizeFrame === null) {
                resizeFrame = requestAnimationFrame(flushResize)
            }
        })
        observer.observe(viewport)
        observer.observe(content)

        return () => {
            observer.disconnect()
            viewport.removeEventListener('scroll', handleScroll)
            if (scrollFrame !== null) cancelAnimationFrame(scrollFrame)
            if (resizeFrame !== null) cancelAnimationFrame(resizeFrame)
            adoptReadingAnchorRef.current = () => {}
        }
    }, [])

    /**
     * A window landed while the reader is not following the tail. Browser scroll anchoring is off for the
     * rows, so nothing else keeps what they are looking at:
     *
     *  - content that appeared above their row, however much, is taken out again while they are scrolling:
     *    a reconcile page prepending older rows, a tool group and a stretch of reasoning that render a
     *    moment after the page they belong to (2026-12-28: a reader whose released finger's fling was still
     *    creeping was carried 637 px off what they were reading — the reading anchor keeper read the
     *    fling as the reader's own move and stood aside);
     *  - a tail that moved away below them is not left at that distance: the open's first page is a short
     *    preview of the tail (a few event cards) and its reconcile puts the real tail thousands of px
     *    lower. A reader who had scrolled up from the preview stayed where the preview's top was — parked
     *    at the top of the loaded history, 6267 px from the newest. They are kept the distance from the
     *    tail they chose.
     *
     * Whatever this does is recorded again as the reader's own place, so the keeper does not add to it.
     */
    const keepTheReaderPlace = useCallback((
        viewport: HTMLElement,
        leftTail: { appliedAt: number; maxScrollTop: number } | null
    ) => {
        // A search jump owns the viewport; a smooth jump to the tail is on its way there.
        if (searchTargetHistoryLockRef.current || tailScrollInProgressRef.current) return
        const settle = () => {
            lastScrollTopRef.current = viewport.scrollTop
            adoptReadingAnchorRef.current()
        }
        const sample = readingAnchorTrackerRef.current?.peek()
        const target = sample ? resolveScrollAnchorTarget(viewport, { id: sample.id }) : null
        if (sample && target) {
            const moved = viewport.scrollTop - sample.scrollTop
            if (Math.abs(moved) > Math.max(1, viewport.clientHeight) * READING_ANCHOR_MOVE_MAX_VIEWPORTS) {
                // More movement than a gesture accounts for since the row was recorded: a scroll the thread
                // itself made. It stands.
                settle()
                return
            }
            const shift = readingAnchorShiftPx(
                sample,
                target.getBoundingClientRect().top - viewport.getBoundingClientRect().top,
                viewport.scrollTop
            )
            if (shift !== 0) {
                if (Date.now() - scrollInputAtRef.current < SCROLL_INPUT_RECENCY_MS) {
                    viewport.scrollTop += shift
                    settle()
                }
                // Otherwise the row's move is the keeper's to judge, on its own frame: its record stands.
                return
            }
        }
        if (leftTail && scrollInputAtRef.current >= leftTail.appliedAt) {
            const fromTail = leftTail.maxScrollTop - viewport.scrollTop
            // Below that tail (a negative distance) the numbers are not the reader's: nothing to keep.
            if (fromTail >= 0) {
                viewport.scrollTop = scrollTopAtDistanceFromTail(
                    viewport.scrollHeight,
                    viewport.clientHeight,
                    fromTail
                )
            }
        }
        settle()
    }, [])

    useLayoutEffect(() => {
        const forwardAnchor = pendingForwardAnchorRef.current
        if (forwardAnchor) {
            const forwardViewport = viewportRef.current
            if (forwardViewport && restoreScrollAnchor(forwardViewport, forwardAnchor)) {
                lastScrollTopRef.current = forwardViewport.scrollTop
            }
            pendingForwardAnchorRef.current = null
            // The thread itself placed the viewport: that is the reader's place now, not drift.
            adoptReadingAnchorRef.current()
        }
    }, [appliedHistoryVersion])

    useLayoutEffect(() => {
        const pending = pendingScrollRef.current
        const viewport = viewportRef.current
        if (!viewport) {
            return
        }
        // A new window is in the DOM: whatever moves the viewport from here,
        // without the reader's input, moves it as the content's doing.
        tailPinnedAtRef.current = Date.now()
        // The tail the reader may have left is the one the last application put them at, this one's until now.
        const leftTail = tailWindowRef.current
        tailWindowRef.current = null
        if (pending) {
            if (
                pending.targetHistoryVersion === null
                || appliedHistoryVersion < pending.targetHistoryVersion
            ) {
                return
            }
            const shouldPreserveTail = pending.preserveTail
                && autoScrollEnabledRef.current
                && atBottomRef.current
                && !searchTargetHistoryLockRef.current
            if (shouldPreserveTail) {
                scrollToBottomInstant()
            } else {
                let restoredByAnchor = false
                if (pending.anchor) {
                    // Prepending older rows can regroup the card the reader
                    // was on (a lone tool call joins a group, or a card id
                    // changes): resolve the row by the source ids it carries
                    // as well as its old id.
                    const target = resolveScrollAnchorTarget(viewport, pending.anchor)
                    if (target && viewport.contains(target)) {
                        const metrics = pending.prependFirstCardMetrics
                        if (metrics && metrics.height > 0) {
                            const viewportRect = viewport.getBoundingClientRect()
                            const targetRect = target.getBoundingClientRect()
                            if (targetRect.height > metrics.height + 1) {
                                // The reading card grew upward: keep its bottom
                                // where the reader's eye was rather than its new
                                // top (which is now old history's first row).
                                viewport.scrollTop += targetRect.bottom - viewportRect.top - metrics.bottomOffset
                                restoredByAnchor = true
                            }
                        }
                        if (!restoredByAnchor) {
                            restoredByAnchor = restoreScrollAnchor(viewport, pending.anchor)
                        }
                    }
                }
                if (!restoredByAnchor) {
                    const delta = viewport.scrollHeight - pending.scrollHeight
                    viewport.scrollTop = pending.scrollTop + delta
                }
            }
            const loaderState = historyLoaderRef.current
            if (loaderState.runId !== pending.runId || loaderState.phase !== 'awaiting-render') {
                pendingScrollRef.current = null
                // The thread placed the viewport for this page: the reader's place now, not drift.
                adoptReadingAnchorRef.current()
                return
            }
            // A fast fling that hit the old edge of the window can still carry
            // native scroll momentum when the older page finally lands. The
            // compensation above re-pins the viewport to the row the user was
            // reading, but the residual momentum keeps scrolling from the NEW
            // position — straight through thousands of freshly prepended
            // pixels and deep into old history ("jumps to a distant top").
            // End the gesture with the page it asked for: user-intent loads
            // kill the remaining momentum; coverage loads (the wheel gesture
            // they belong to is latched — see renewCoverageDemand) keep it.
            if (loaderState.source === 'user') {
                cancelResidualScrollMomentum(viewport)
            }
            // The thread placed the viewport for this page: the reader's place now, not drift.
            adoptReadingAnchorRef.current()
            lastScrollTopRef.current = viewport.scrollTop
            // Renewed automatic demand must show upward progress past this
            // position (see renewCoverageDemand): momentum scrolling does,
            // render/resize/restore events do not.
            lastCoverageAppliedScrollTopRef.current = viewport.scrollTop
            pendingScrollRef.current = null
            clearFailureRetryTimer()
            historyLoaderRef.current = {
                ...loaderState,
                phase: 'idle',
                source: null,
                failureCount: 0,
                // A completed page always consumes automatic demand. The next
                // page requires renewed wheel/touch/keyboard/scrollbar intent;
                // render, resize, and scroll-restoration events cannot chain it.
                autoPaused: true
            }
            settlePendingLoad('loaded')
            return
        }
        const followsTail = !searchTargetHistoryLockRef.current
            && atBottomRef.current
            && autoScrollEnabledRef.current
            && !hasBlockingScrollRestore()
        if (followsTail) {
            scrollToBottomInstant()
            tailWindowRef.current = {
                appliedAt: Date.now(),
                maxScrollTop: viewport.scrollHeight - viewport.clientHeight,
            }
        } else {
            keepTheReaderPlace(viewport, leftTail)
        }
    }, [
        appliedMessagesVersion,
        appliedHistoryVersion,
        scrollToBottomInstant,
        hasBlockingScrollRestore,
        keepTheReaderPlace,
        settlePendingLoad,
        clearFailureRetryTimer
    ])

    // A message the user just sent fades in where its row shows (it is drawn after the thread's
    // messages; see PendingUserMessages). The tail has already followed above, so the row stands in
    // its place and the entrance moves nothing: only the row's opacity runs, and a message being
    // taken swaps the row's footer content in place — no transform or scroll is left mid-motion.
    //
    // It runs with the tail-following above because a waiting row nearly always arrives with a new
    // window, which is what this effect is keyed on; the last row not being a new arrival costs
    // one attribute read. The one other way a waiting row arrives is the agent turning free while
    // a message waits in the pending panel (placeWaitingMessages): that changes no window, so the row
    // itself reports that it was drawn (`pendingRowShown`).
    useLayoutEffect(() => {
        const list = messageListRef.current
        const row = list?.lastElementChild
        if (!list || !(row instanceof HTMLElement)) return
        if (row.dataset.berryLocalSend !== 'true' || arrivalsPlayed.current.has(row)) return
        arrivalsPlayed.current.add(row)
        playUserBubbleEntrance({
            row,
            reduceMotion: prefersReducedMotion(),
        })
    }, [appliedMessagesVersion, props.sessionId])

    /**
     * A waiting row has just been drawn in the thread: the tail follows it and, if it is a new
     * arrival, it fades in. The same as the two effects above do for a new window, run from the row
     * so that it also happens when only the agent's being free has changed.
     */
    const pendingRowShown = useCallback((row: HTMLElement) => {
        const viewport = viewportRef.current
        if (!viewport) return
        // An older page is about to be prepended: the effect above places the viewport for it.
        if (pendingScrollRef.current) return
        if (
            !searchTargetHistoryLockRef.current
            && atBottomRef.current
            && autoScrollEnabledRef.current
            && !hasBlockingScrollRestore()
        ) {
            scrollToBottomInstant()
            tailWindowRef.current = {
                appliedAt: Date.now(),
                maxScrollTop: viewport.scrollHeight - viewport.clientHeight,
            }
        }
        const list = messageListRef.current
        if (!list || row.dataset.berryLocalSend !== 'true' || arrivalsPlayed.current.has(row)) return
        arrivalsPlayed.current.add(row)
        playUserBubbleEntrance({
            row,
            reduceMotion: prefersReducedMotion(),
        })
    }, [scrollToBottomInstant, hasBlockingScrollRestore])

    // The skeleton is the first page's alone: once a page has landed the thread is
    // drawn, an empty conversation included. A load that failed keeps its notice
    // while the next attempt runs, rather than trading it for the skeleton and back.
    const loadStatus = props.loadStatus
        ?? (props.isSyncingTail && props.rawMessagesCount === 0 ? 'loading' : 'ready')
    const showSkeleton = loadStatus === 'loading'
    const loadFailed = loadStatus === 'failed' || loadStatus === 'retrying'
    const handleShareTurn = useCallback((
        messageTarget: HTMLElement | string | null,
        clientY?: number,
        fallbackSnapshot?: ShareTurnSnapshot
    ) => {
        const content = contentRef.current
        if (!content) return
        const messageContainer = content.querySelector<HTMLElement>('.happy-thread-messages')
        const sourceContentWidth = messageContainer?.getBoundingClientRect().width
            ?? content.getBoundingClientRect().width

        let target: HTMLElement | null = typeof messageTarget === 'string'
            ? document.getElementById(messageTarget)
            : messageTarget
        if (!(target instanceof HTMLElement) || !content.contains(target)) {
            target = findNearestMessageElement(content, clientY)
        }
        if (!(target instanceof HTMLElement) || !content.contains(target)) {
            setShareTurn({
                id: ++shareTurnIdRef.current,
                snapshots: fallbackSnapshot ? [fallbackSnapshot] : [],
                sourceContentWidth: sourceContentWidth > 0 ? sourceContentWidth : null,
            })
            return
        }

        let start: Element | null = target
        while (start?.previousElementSibling && start.getAttribute('data-berry-message-role') !== 'user') {
            start = start.previousElementSibling
        }
        if (!start || start.getAttribute('data-berry-message-role') !== 'user') {
            start = target
        }

        // verify-fix (v-render-b): rows of this turn; blocks still plain (visible-only highlighting)
        // are highlighted first, then the same rows are read.
        const turnRows = (from: Element): Element[] => {
            const rows: Element[] = []
            let current: Element | null = from
            while (current instanceof HTMLElement) {
                if (current !== from && current.getAttribute('data-berry-message-role') === 'user') break
                rows.push(current)
                current = current.nextElementSibling
            }
            return rows
        }
        const readSnapshots = (rows: Element[]): ShareTurnSnapshot[] => rows
            .map((row) => ({ role: row.getAttribute('data-berry-message-role'), row }))
            .filter(({ role }) => role === 'user' || role === 'assistant')
            .map(({ row }) => ({
                html: row.outerHTML,
                text: ((row as HTMLElement).innerText || row.textContent || '').trim()
            }))
        // A joined assistant card mounts only its tail parts; a share snapshot
        // of the turn needs the whole response, so expand them before reading.
        for (const row of turnRows(start)) {
            if (row.querySelector('[data-berry-show-earlier-parts]')) {
                row.dispatchEvent(new CustomEvent('berry-expand-all-parts'))
            }
        }
        const plainLeft = (rows: Element[]) => rows.some((row) => [...row.querySelectorAll('pre.shiki')].some((pre) => !pre.querySelector('[style*="--shiki"]')))
        if (plainLeft(turnRows(start))) {
            const startId = start.id
            void highlightCodeBlocksNow(turnRows(start), 2500).then(() => {
                const again = start.isConnected || !startId ? start : document.getElementById(startId)
                if (!again) return
                collectShareTurn(again)
            })
            return
        }
        collectShareTurn(start)
        return

        function collectShareTurn(from: Element): void {
        const snapshots: ShareTurnSnapshot[] = readSnapshots(turnRows(from))

        if (snapshots.length === 0 && target instanceof HTMLElement) {
            snapshots.push({
                html: target.outerHTML,
                text: (target.innerText || target.textContent || '').trim()
            })
        }
        if (snapshots.length === 0 && fallbackSnapshot) {
            snapshots.push(fallbackSnapshot)
        }
        const completeSnapshots = prependMissingUserSnapshot(snapshots, fallbackSnapshot)

        setShareTurn({
            id: ++shareTurnIdRef.current,
            snapshots: completeSnapshots,
            sourceContentWidth: sourceContentWidth > 0 ? sourceContentWidth : null,
        })
        }
        // Reads refs and module helpers only: a stable identity keeps the chat
        // context value (and with it every row) unchanged when `session` is patched.
    }, [])

    const handleRetryPageLoad = useMemo<(() => void) | undefined>(() => {
        const pageError = props.pageLoadError
        if (!pageError) return undefined
        if (pageError.kind === 'older') {
            return () => {
                void loadOlderFromConsumer()
            }
        }
        if (pageError.kind === 'newer') {
            return props.onLoadNewer
                ? () => {
                    void props.onLoadNewer?.()
                }
                : undefined
        }
        if (pageError.targetMessageId && props.onLoadMessageContext) {
            const targetId = pageError.targetMessageId
            return () => {
                void props.onLoadMessageContext?.(targetId)
            }
        }
        return props.onRetryLoad
    }, [loadOlderFromConsumer, props.onLoadMessageContext, props.onLoadNewer, props.onRetryLoad, props.pageLoadError])

    const pageLoadErrorLabel = props.pageLoadError?.kind === 'older'
        ? t('message.loadOlderFailed')
        : props.pageLoadError?.kind === 'newer'
            ? t('message.loadNewerFailed')
            : props.pageLoadError?.kind === 'context'
                ? t('message.loadContextFailed')
                : null

    const showEmptyContextFailure = !showSkeleton
        && !loadFailed
        && props.pageLoadError?.kind === 'context'
        && props.rawMessagesCount === 0

    return (
        <HappyChatProvider value={{
            api: props.api,
            sessionId: props.sessionId,
            metadata: props.metadata,
            terminalToolDisplayMode,
            showSessionSummaryInChat,
            inputTranslationEnabled: inputTranslation.enabled,
            disabled: props.disabled,
            onRefresh: props.onRefresh,
            activeTargetMessageId: activeSearchTargetId ?? props.initialTargetMessageId ?? null,
            codexPlanProposalId: props.session.active && props.session.metadata?.capabilities?.concurrentClients
                ? props.session.agentState?.codexPlanProposalId : null,
            onContinuePlan: props.onContinuePlan,
            onRetryMessage: props.onRetryMessage,
            historyActionPending: props.historyActionPending,
            allowInactiveFork: props.allowInactiveFork,
            dshHistoricalFork: props.dshHistoricalFork === true,
            onBranchConversation: props.onBranchConversation,
            onForkConversation: props.onForkConversation,
            onRewindConversation: props.onRewindConversation,
            isLatestCompletedBoundary: props.isLatestCompletedBoundary,
            assistantForkPoints: props.assistantForkPoints,
            onShareTurn: handleShareTurn,
            hasMoreMessages: props.hasMoreMessages,
            isSyncingTail: props.isSyncingTail,
            isLoadingMoreMessages: props.isLoadingMoreMessages,
            onNestedScrollFollowChange: handleNestedScrollFollowChange,
            loadOlderMessagesPreservingScroll: loadOlderFromConsumer
        }}>
            <ThreadPrimitive.Root className="relative flex min-h-0 min-w-0 w-full max-w-full flex-1 flex-col overflow-x-hidden">
                {hasSearchTarget ? (
                    <div
                        data-testid="search-match-navigation"
                        role="group"
                        aria-label={t('misc.searchMatchNavigation')}
                        className="pointer-events-auto absolute left-3 right-3 top-3 z-20 flex justify-center"
                    >
                        <div className="flex min-w-0 max-w-full items-center gap-1 rounded-full border border-[var(--app-border)] bg-[var(--app-bg)]/95 px-1.5 py-1 text-xs text-[var(--app-fg)] shadow-sm backdrop-blur">
                            <span className="min-w-0 max-w-[10rem] truncate px-1.5 text-[var(--app-hint)]" title={targetSearchQuery}>
                                “{targetSearchQuery}”
                            </span>
                            <span className="shrink-0 tabular-nums text-[var(--app-hint)]">
                                {t('misc.searchMatches', {
                                    current: searchMatchCurrentLabel,
                                    total: searchMatchTotalLabel
                                })}
                            </span>
                            <button
                                type="button"
                                aria-label={t('misc.previousSearchMatch')}
                                disabled={searchMatches.length === 0}
                                onClick={() => navigateSearchMatch(-1)}
                                className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-sm leading-none text-[var(--app-fg)] hover:bg-[var(--app-secondary-bg)] disabled:cursor-default disabled:opacity-35"
                            >
                                <span aria-hidden="true">↑</span>
                            </button>
                            <button
                                type="button"
                                aria-label={t('misc.nextSearchMatch')}
                                disabled={searchMatches.length === 0}
                                onClick={() => navigateSearchMatch(1)}
                                className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-sm leading-none text-[var(--app-fg)] hover:bg-[var(--app-secondary-bg)] disabled:cursor-default disabled:opacity-35"
                            >
                                <span aria-hidden="true">↓</span>
                            </button>
                            <button
                                type="button"
                                aria-label={t('misc.closeSearch')}
                                onClick={dismissSearchTarget}
                                className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[var(--app-hint)] hover:bg-[var(--app-secondary-bg)] hover:text-[var(--app-fg)]"
                            >
                                <CloseIcon className="h-3.5 w-3.5" />
                            </button>
                        </div>
                    </div>
                ) : null}
                {/* One status pill for every "the thread is working on it" state (the app's
                    FloatingStatusPill, the one the session list and the pull-to-load
                    notices use too), so the restoring notice cannot drift apart from
                    them in look or place. Restoring comes first: while the hub resumes
                    the session it is what the user is waiting on. */}
                {props.restoring ? (
                    <FloatingStatusPill testId="session-restoring-banner" top={statusPillTop}>
                        {t('session.restoring')}
                    </FloatingStatusPill>
                ) : loadStatus === 'failed' && props.rawMessagesCount > 0 ? (
                    // Rows are on screen — the cache's, maybe behind — so the failure is not
                    // an empty thread to stand out on its own: it is said over the rows, where
                    // it stays whatever the list is scrolled to, with the way to try again.
                    <FloatingStatusPill
                        testId="messages-load-failed"
                        top={statusPillTop}
                        spinner={false}
                        action={props.onRetryLoad ? { label: t('button.retry'), onClick: props.onRetryLoad } : undefined}
                    >
                        {t('message.loadFailedLatest')}
                    </FloatingStatusPill>
                ) : isLocatingSearchTarget ? (
                    <FloatingStatusPill testId="search-target-status" top={statusPillTop}>
                        {t('misc.locatingMessage')}
                    </FloatingStatusPill>
                ) : props.pageLoadError && pageLoadErrorLabel && !loadFailed && !props.isLoadingMoreMessages && !showEmptyContextFailure ? (
                    <FloatingStatusPill
                        testId="messages-page-load-failed"
                        top={statusPillTop}
                        spinner={false}
                        action={handleRetryPageLoad ? { label: t('button.retry'), onClick: handleRetryPageLoad } : undefined}
                    >
                        {pageLoadErrorLabel}
                    </FloatingStatusPill>
                ) : props.isCatchingUpFromCache && props.rawMessagesCount > 0 ? (
                    <FloatingStatusPill testId="tail-sync-status" top={statusPillTop}>
                        {t('misc.syncingLatest')}
                    </FloatingStatusPill>
                ) : loadStatus === 'reconciling' && props.rawMessagesCount > 0 ? (
                    // The first page is on screen and the rest of the page is being read: rows
                    // that appear from nowhere a second later are not a conversation at rest.
                    <FloatingStatusPill testId="tail-loading-status" top={statusPillTop}>
                        {t('misc.loadingMore')}
                    </FloatingStatusPill>
                ) : !props.isSyncingTail && (
                    props.isLoadingMoreMessages || pullToLoadState !== 'idle'
                ) ? (
                    <FloatingStatusPill spinner={props.isLoadingMoreMessages} top={statusPillTop}>
                        {props.isLoadingMoreMessages
                            ? t('misc.loading')
                            : pullToLoadState === 'ready'
                                ? t('misc.releaseToLoadOlder')
                                : t('misc.pullToLoadOlder')}
                    </FloatingStatusPill>
                ) : null}
                <ThreadPrimitive.Viewport
                    asChild
                    autoScroll={false}
                    scrollToBottomOnInitialize={false}
                    scrollToBottomOnRunStart={false}
                    scrollToBottomOnThreadSwitch={false}
                >
                    <div
                        ref={viewportRef}
                        data-berry-thread-viewport="true"
                        data-berry-awaiting-tail={showSkeleton ? 'true' : undefined}
                        className="app-scroll-y chat-scroll-y scrollbar-auto-hide min-h-0 min-w-0 w-full max-w-full flex-1 overflow-x-hidden focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--app-link)]"
                        tabIndex={0}
                    >
                        <div ref={contentRef} className="chat-scroll-content mx-auto w-full max-w-content min-w-0 p-3">
                            <div ref={topSentinelRef} className="h-px w-full" aria-hidden="true" />
                            {!props.hasMoreMessages && !showSkeleton && !loadFailed
                                && typeof props.session.prunedBeforeSeq === 'number'
                                && props.session.prunedBeforeSeq > 0
                                && props.rawMessagesCount > 0 ? (
                                    <div
                                        data-testid="history-pruned-notice"
                                        className="mb-3 rounded-lg border border-[var(--app-border)] bg-[var(--app-subtle-bg)] px-3 py-1.5 text-center text-xs text-[var(--app-hint)]"
                                    >
                                        {t('chat.historyPrunedNotice', { seq: props.session.prunedBeforeSeq })}
                                    </div>
                                ) : null}
                            {showSkeleton ? (
                                <MessageSkeleton />
                            ) : loadFailed && props.rawMessagesCount === 0 ? (
                                <MessageLoadFailure retrying={loadStatus === 'retrying'} onRetry={props.onRetryLoad} />
                            ) : showEmptyContextFailure ? (
                                <MessageLoadFailure retrying={props.isLoadingMoreMessages} onRetry={handleRetryPageLoad} />
                            ) : (
                                <>
                                    {props.messagesWarning && !loadFailed && !props.pageLoadError ? (
                                        <div className="mb-3 rounded-md bg-amber-500/10 p-2 text-xs">
                                            {props.messagesWarning}
                                        </div>
                                    ) : null}

                                    {import.meta.env.DEV && props.normalizedMessagesCount === 0 && props.rawMessagesCount > 0 ? (
                                        <div className="mb-2 rounded-md bg-amber-500/10 p-2 text-xs">
                                            Message normalization returned 0 items for {props.rawMessagesCount} messages (see `web/src/chat/normalize.ts`).
                                        </div>
                                    ) : null}
                                </>
                            )}
                            <div ref={messageListRef} className="happy-thread-messages flex min-w-0 w-full max-w-full flex-col gap-3">
                                <PendingUserMessages
                                    sessionId={props.sessionId}
                                    agentBusy={props.session.thinking}
                                    liveTail={!props.hasMoreNewerMessages && !props.disabled}
                                    onRowShown={pendingRowShown}
                                >
                                    <ThreadMessagesById
                                        components={THREAD_MESSAGE_COMPONENTS}
                                        anchorMessageIds={[props.initialTargetMessageId, activeSearchTargetId]}
                                        historyVersion={appliedHistoryVersion}
                                        onWindowShift={handleThreadWindowShift}
                                        handleRef={threadRenderWindowRef}
                                    />
                                </PendingUserMessages>
                            </div>
                        </div>
                    </div>
                </ThreadPrimitive.Viewport>
                <NewMessagesIndicator count={props.unseenCount} onClick={scrollToBottom} />
                {shouldRenderScrollToBottomButton(showScrollToBottom, props.unseenCount) ? (
                    <ScrollToBottomButton onClick={scrollToBottom} />
                ) : null}
                {props.outlineOpen ? (
                    <>
                        <ThreadSidePanelScrim
                            closeLabel={t('session.outline.close')}
                            onClose={() => props.onOutlineOpenChange(false)}
                        />
                        <ConversationOutlinePanel
                            items={props.outlineItems}
                            hasMoreMessages={props.hasMoreMessages}
                            isLoadingMoreMessages={props.isLoadingMoreMessages}
                            onLoadMore={() => {
                                void loadOlderFromConsumer()
                            }}
                            onSelect={handleOutlineSelect}
                            onClose={() => props.onOutlineOpenChange(false)}
                        />
                    </>
                ) : null}
                <ShareTurnDialog
                    key={shareTurn?.id ?? 'closed'}
                    isOpen={shareTurn !== null}
                    title={shareTitle}
                    metadataItems={shareMetadataItems}
                    sourceSnapshots={shareTurn?.snapshots ?? []}
                    sourceContentWidth={shareTurn?.sourceContentWidth ?? null}
                    getGeneratedMediaBlob={getGeneratedMediaBlob}
                    onClose={() => setShareTurn(null)}
                />
            </ThreadPrimitive.Root>
        </HappyChatProvider>
    )
})
