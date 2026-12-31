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

import { useHappyThreadView } from './HappyThreadView'
import { useHappyThreadEffects } from './HappyThreadEffects'
export * from './HappyThreadHelpers'
import { AUTO_SCROLL_RESUME_THRESHOLD_PX, COVERAGE_FAILURE_RETRY_DELAY_MS, ConversationOutlinePanel, INITIAL_SCROLL_SETTLE_DELAYS_MS, INITIAL_SCROLL_SETTLE_MS, MANUAL_SCROLL_EPSILON_PX, MAX_COVERAGE_LOAD_RETRIES, MAX_SEARCH_TARGET_CONTEXT_RETRIES, MAX_SEARCH_TARGET_QUERY_RETRIES, MAX_SEARCH_TARGET_RENDER_RETRIES, MessageLoadFailure, MessageSkeleton, NewMessagesIndicator, PENDING_REQUEST_TARGET_CLEANUP_MS, PENDING_REQUEST_TARGET_HIGHLIGHT_CLASS, POINTER_CANCEL_INTENT_WINDOW_MS, SCROLL_INPUT_RECENCY_MS, SEARCH_TARGET_HIGHLIGHT_CLASS, SEARCH_TARGET_MATCH_ATTRIBUTE, SEARCH_TARGET_QUERY_RETRY_DELAY_MS, SEARCH_TARGET_SCROLL_CLEANUP_MS, SEARCH_TARGET_SCROLL_DELAYS_MS, ScrollToBottomButton, THREAD_MESSAGE_COMPONENTS, ThreadMessagesById, UPWARD_SCROLL_KEYS, WHEEL_GESTURE_GAP_MS, WHEEL_SKELETON_CONTINUATION_GAP_MS, WINDOW_CHURN_MS, anchorMessageIdFromAnchor, cancelResidualScrollMomentum, capturePrependFirstCardMetrics, captureScrollAnchor, createSearchMatchMarker, findNearestMessageElement, getHistoryCoverageRetryDelay, getPullToLoadState, getScrollIntent, getScrollToBottomButtonVisibility, hasUserScrollPriority, isNestedScrollEvent, locateOutlineTargetMessage, prefersReducedMotion, prependMissingUserSnapshot, removeSearchMatchMarker, restoreScrollAnchor, scrollSearchTargetIntoView, shouldCancelInitialScrollSettling, shouldLoadOlderForViewport, shouldRenderScrollToBottomButton, shouldShowScrollToBottomButton, threadIdMatchesSourceMessage } from './HappyThreadHelpers'
import type { HistoryLoadSource, HistoryLoaderState, PendingScrollRestore, PullToLoadState, ScrollAnchor, ScrollIntent, SearchTargetPhase, ShareTurnSnapshot, ShareTurnState, ThreadRenderWindowHandle, UserScrollPriority } from './HappyThreadHelpers'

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
    openSessionFile?: (path: string, mode: 'diff' | 'file') => void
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
    /** A live finger/mouse/wheel gesture outranks every automatic tail placement. */
    const userScrollPriorityRef = useRef<UserScrollPriority>({ pointerActive: false, touchActive: false, until: 0 })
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
            if (isNestedScrollEvent(event)) {
                noteScrollInput()
                if (UPWARD_SCROLL_KEYS.has(event.key)) {
                    userScrollPriorityRef.current.until = Math.max(userScrollPriorityRef.current.until, Date.now() + 600)
                }
                return
            }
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
            userScrollPriorityRef.current.until = Math.max(userScrollPriorityRef.current.until, Date.now() + 1_000)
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
            // A gesture that starts on the loading skeleton is not yet a
            // deliberate scroll of the conversation; the initial landing keeps
            // its priority over it.
            userScrollPriorityRef.current.pointerActive = !pointerBeganOnSkeleton
        }

        const handlePointerDown = (event: PointerEvent) => {
            if (isNestedScrollEvent(event)) {
                if (event.button === 0) userScrollPriorityRef.current.pointerActive = true
                noteScrollInput()
                return
            }
            if (event.button !== 0) {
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
            if (isNestedScrollEvent(event)) {
                if (event.button === 0) userScrollPriorityRef.current.pointerActive = true
                noteScrollInput()
                return
            }
            if (event.button === 0 && isInsideViewport(event.clientX, event.clientY)) {
                cancelSearchRecentering()
                armPointerIntent()
            }
        }

        const handleWindowMouseDown = (event: MouseEvent) => {
            if (isNestedScrollEvent(event)) {
                if (event.button === 0) userScrollPriorityRef.current.pointerActive = true
                noteScrollInput()
                return
            }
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
            userScrollPriorityRef.current.pointerActive = false
        }

        const handlePointerCancel = (event: PointerEvent) => {
            userScrollPriorityRef.current.pointerActive = false
            if (isNestedScrollEvent(event)) return
            const hadActivePointer = pointerResumeActive
            pointerResumeActive = false
            if (hadActivePointer && (event.pointerType === 'touch' || event.pointerType === 'pen')) {
                // Native panning cancels the pointer before some mobile browsers
                // dispatch the resulting scroll event. Retain that explicit input
                // briefly so initial bottom-settling cannot reclaim the viewport.
                pointerResumeUntil = Date.now() + POINTER_CANCEL_INTENT_WINDOW_MS
                if (!pointerBeganOnSkeleton) {
                    userScrollPriorityRef.current.until = Math.max(userScrollPriorityRef.current.until, pointerResumeUntil)
                }
                return
            }
            pointerResumeUntil = 0
            pointerResumeLatched = false
            pointerBeganOnSkeleton = false
        }

        const handleWheel = (event: WheelEvent) => {
            const now = Date.now()
            const beganOnSkeleton = gestureAimedAtSkeleton()
            if (isNestedScrollEvent(event)) {
                if (event.deltaY < 0 && !beganOnSkeleton && viewport.scrollHeight > viewport.clientHeight + 1) {
                    userScrollPriorityRef.current.until = Math.max(userScrollPriorityRef.current.until, now + WHEEL_GESTURE_GAP_MS)
                }
                noteScrollInput()
                return
            }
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
            // Even when the reader scrolled away from the threshold, remember the
            // gesture for a short while so the next scroll event sees input.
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
            // A wheel on a conversation that cannot scroll has nowhere to go;
            // keep the priority window for scrollable threads only so a short
            // exhausted thread still follows the tail when streaming grows it.
            if (event.deltaY < 0 && viewport.scrollHeight > viewport.clientHeight + 1) {
                userScrollPriorityRef.current.until = Math.max(userScrollPriorityRef.current.until, now + WHEEL_GESTURE_GAP_MS)
            }
            if (!needsViewportCoverageRef.current({ includePreloadMargin: true }) || wheelLatched) {
                return
            }
            wheelLatched = true
            wheelGestureLatchRef.current = { latched: true, until: wheelIntentUntil }
            void requestOlderRef.current('user')
        }

        const handleTouchStart = (event: TouchEvent) => {
            if (!gestureAimedAtSkeleton()) {
                userScrollPriorityRef.current.touchActive = true
            }
            if (isNestedScrollEvent(event)) {
                noteScrollInput()
                return
            }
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
            if (isNestedScrollEvent(event)) {
                noteScrollInput()
                return
            }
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
            userScrollPriorityRef.current.touchActive = false
            userScrollPriorityRef.current.until = Math.max(userScrollPriorityRef.current.until, Date.now() + 200)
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
            userScrollPriorityRef.current.touchActive = false
            userScrollPriorityRef.current.until = Math.max(userScrollPriorityRef.current.until, Date.now() + 200)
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
            userScrollPriorityRef.current.pointerActive = false
            userScrollPriorityRef.current.touchActive = false
            userScrollPriorityRef.current.until = 0
            if (parkTimer !== null) {
                window.clearTimeout(parkTimer)
                parkTimer = null
            }
            delete viewport.dataset.berryGestureParked
            syncGestureParkRef.current = () => {}
        }
    }, []) // Stable: no dependencies, reads from refs

    return useHappyThreadEffects({
        activeSearchTargetId, adoptReadingAnchorRef, appliedHistoryVersion, appliedMessagesVersion,
        arrivalsPlayed, atBottomRef, autoScrollEnabledRef, canBypassInitialSettlingForUncoveredTail,
        checkVisibleReceipt, clearCoverageCheckTimer, clearFailureRetryTimer,
        clearInitialScrollTimers, clearSearchTargetMarker, clearSearchTargetRetryTimer,
        clearSearchTargetScrollTimers, contentRef, coverageCheckTimerRef, dismissSearchTarget,
        failureRetryTimerRef, forceScrollTokenRef, forwardRequestStateRef, getGeneratedMediaBlob,
        handleThreadWindowShift, hasBlockingScrollRestore, hasMoreMessagesRef, hasMoreNewerRef,
        hasSearchTarget, historyLoaderRef, initialScrollDeadlineRef, initialScrollSessionRef,
        initialScrollTimersRef, inputTranslation, isAwaitingInitialTailCommit,
        isInitialScrollSettling, isLoadingMoreRef, isLocatingSearchTarget,
        isReadyForAutomaticCoverage, isSyncingTailRef, lastCoverageAppliedScrollTopRef,
        lastScrollTopRef, messageListRef, navigateSearchMatch, needsViewportCoverageRef,
        onLoadMoreRef, onViewModeChangeRef, pageLatencyEmaRef, pendingForwardAnchorRef,
        pendingLoadPromiseRef, pendingLoadResolveRef, pendingRequestTargetCleanupTimerRef,
        pendingScrollRef, preserveSearchTargetScrollOnReleaseRef, props, pullToLoadState,
        pullToLoadStateRef, readingAnchorTrackerRef, releaseSearchTargetHistoryLock,
        requestForwardPageRef, requestOlderRef, scheduleSearchTargetRetry,
        scheduleSearchTargetScroll, scrollInputAtRef, searchMatchCurrentLabel,
        searchMatchTotalLabel, searchMatches, searchTargetContextRetryCountRef,
        searchTargetHistoryLockRef, searchTargetJumpRef, searchTargetQueryRetryCountRef,
        searchTargetRenderRetryCountRef, searchTargetRetryVersion,
        searchTargetScrollCleanupTimerRef, searchTargetValidatedRequestKeyRef,
        setIsLocatingSearchTarget, setPullToLoadState, setSearchTargetRetryVersion, setShareTurn,
        setShowScrollToBottom, settlePendingLoad, shareMetadataItems, shareTitle, shareTurn,
        shareTurnIdRef, shortWindowAutoBudgetRef, showScrollToBottom, showSessionSummaryInChat,
        startHistoryLoadAttemptRef, statusPillTop, syncGestureParkRef, t, tailPinnedAtRef,
        tailScrollInProgressRef, tailWindowRef, targetSearchQuery, terminalToolDisplayMode,
        threadRenderWindowRef, topSentinelRef, updateScrollbarGutter, userCancelledInitialTailRef,
        velocityTrackerRef, viewportRef, userScrollPriorityRef, wheelGestureLatchRef
    })
})
