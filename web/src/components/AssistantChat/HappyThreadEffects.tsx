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
import { AUTO_SCROLL_RESUME_THRESHOLD_PX, COVERAGE_FAILURE_RETRY_DELAY_MS, INITIAL_SCROLL_SETTLE_DELAYS_MS, INITIAL_SCROLL_SETTLE_MS, MAX_COVERAGE_LOAD_RETRIES, MAX_SEARCH_TARGET_CONTEXT_RETRIES, MAX_SEARCH_TARGET_QUERY_RETRIES, MAX_SEARCH_TARGET_RENDER_RETRIES, PENDING_REQUEST_TARGET_CLEANUP_MS, PENDING_REQUEST_TARGET_HIGHLIGHT_CLASS, SCROLL_INPUT_RECENCY_MS, SEARCH_TARGET_HIGHLIGHT_CLASS, SEARCH_TARGET_QUERY_RETRY_DELAY_MS, anchorMessageIdFromAnchor, cancelResidualScrollMomentum, capturePrependFirstCardMetrics, captureScrollAnchor, createSearchMatchMarker, getHistoryCoverageRetryDelay, hasUserScrollPriority, locateOutlineTargetMessage, scrollSearchTargetIntoView, shouldLoadOlderForViewport, threadIdMatchesSourceMessage } from './HappyThreadHelpers'
import type { HistoryLoadSource, HistoryLoaderState } from './HappyThreadHelpers'

export function useHappyThreadEffects(ctx: any) {
    const {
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
    } = ctx

    const scrollToBottomInstant = useCallback((options?: { cancelMomentum?: boolean }) => {
        if (searchTargetHistoryLockRef.current) return
        // A finger, mouse button or wheel gesture owns the viewport. Content
        // that streams in under it must not yank the tail or freeze the
        // scroller for a frame; after the gesture ends, the next growth can
        // pin the tail again if the reader is still at the bottom.
        if (hasUserScrollPriority(userScrollPriorityRef?.current)) return
        const viewport = viewportRef.current
        setShowScrollToBottom(false)
        if (viewport) {
            viewport.scrollTo({ top: viewport.scrollHeight, behavior: 'instant' })
            lastScrollTopRef.current = viewport.scrollTop
            tailPinnedAtRef.current = Date.now()
            // Only an explicit relocation (the first landing / jump) ends
            // recent residual momentum. Passive tail-follow during streaming
            // must leave the reader's native scroll untouched.
            if (
                options?.cancelMomentum === true
                && Date.now() - scrollInputAtRef.current < SCROLL_INPUT_RECENCY_MS
                && !hasUserScrollPriority(userScrollPriorityRef?.current)
            ) {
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
        scrollToBottomInstant({ cancelMomentum: true })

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
            scrollToBottomInstant({ cancelMomentum: false })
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
        void props.onLoadMessageContext(targetMessageId).then((loaded: any) => {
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
            setSearchTargetRetryVersion((version: any) => version + 1)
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
                outcome = await onLoadMoreRef.current((historyVersion: any) => {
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

    return useHappyThreadView({
        activeSearchTargetId, adoptReadingAnchorRef, appliedHistoryVersion, appliedMessagesVersion,
        arrivalsPlayed, atBottomRef, autoScrollEnabledRef, canBypassInitialSettlingForUncoveredTail,
        clearFailureRetryTimer, contentRef, dismissSearchTarget, getGeneratedMediaBlob,
        handleNestedScrollFollowChange, handleOutlineSelect, handleThreadWindowShift,
        hasBlockingScrollRestore, hasMoreNewerRef, hasSearchTarget, historyLoaderRef,
        inputTranslation, isInitialScrollSettling, isLocatingSearchTarget,
        isReadyForAutomaticCoverage, lastCoverageAppliedScrollTopRef, lastScrollTopRef,
        loadOlderFromConsumer, messageListRef, navigateSearchMatch, needsViewportCoverage,
        pendingForwardAnchorRef, pendingScrollRef, props, pullToLoadState, readingAnchorTrackerRef,
        renewCoverageDemand, requestForwardPageRef, requestOlderRef, scheduleCoverageAfterSettling,
        scrollInputAtRef, scrollToBottom, scrollToBottomInstant, scrollToBottomSmooth,
        searchMatchCurrentLabel, searchMatchTotalLabel, searchMatches, searchTargetHistoryLockRef,
        setShareTurn, settlePendingLoad, shareMetadataItems, shareTitle, shareTurn, shareTurnIdRef,
        showScrollToBottom, showSessionSummaryInChat, statusPillTop, t, tailPinnedAtRef,
        tailScrollInProgressRef, tailWindowRef, targetSearchQuery, terminalToolDisplayMode,
        threadRenderWindowRef, topSentinelRef, updateScrollbarGutter, viewportRef
    })
}
