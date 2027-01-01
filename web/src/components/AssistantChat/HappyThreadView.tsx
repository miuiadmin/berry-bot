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
import { InfoIcon } from '@/components/icons'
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

import { ConversationOutlinePanel, MessageLoadFailure, MessageSkeleton, NewMessagesIndicator, SCROLL_INPUT_RECENCY_MS, ScrollToBottomButton, THREAD_MESSAGE_COMPONENTS, ThreadMessagesById, cancelResidualScrollMomentum, captureScrollAnchor, findNearestMessageElement, hasUserScrollPriority, prefersReducedMotion, prependMissingUserSnapshot, restoreScrollAnchor, shouldRenderScrollToBottomButton } from './HappyThreadHelpers'
import type { ScrollAnchor, ShareTurnSnapshot } from './HappyThreadHelpers'

export function useHappyThreadView(ctx: any) {
    const {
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
        threadRenderWindowRef, topSentinelRef, updateScrollbarGutter, userScrollPriorityRef, viewportRef
    } = ctx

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
            // A live gesture owns the scroll position: never arithmetic-shift
            // the viewport under the reader's finger or wheel.
            if (hasUserScrollPriority(userScrollPriorityRef?.current)) return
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
                if (
                    !hasUserScrollPriority(userScrollPriorityRef?.current)
                    && tailScrollInProgressRef.current
                    && !handlers.hasBlockingScrollRestore()
                ) {
                    handlers.scrollToBottomSmooth()
                } else if (
                    !hasUserScrollPriority(userScrollPriorityRef?.current)
                    && autoScrollEnabledRef.current
                    && atBottomRef.current
                    && !searchTargetHistoryLockRef.current
                    && !handlers.hasBlockingScrollRestore()
                ) {
                    // Passive growth follow: never cancels native momentum.
                    handlers.scrollToBottomInstant({ cancelMomentum: false })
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
        // A live finger/wheel gesture outranks a late window placement too.
        if (hasUserScrollPriority(userScrollPriorityRef?.current)) return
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
                scrollToBottomInstant({ cancelMomentum: false })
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
            scrollToBottomInstant({ cancelMomentum: false })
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
            scrollToBottomInstant({ cancelMomentum: false })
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
        const content = contentRef.current as HTMLElement | null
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
            // Only the hub's actual turn start: never fabricate one from the
            // last user message (that is queue wait, not work time).
            activeTurnStartedAt: props.session.activeTurnStartedAt ?? null,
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
            openSessionFile: props.openSessionFile,
            hasMoreMessages: props.hasMoreMessages,
            isSyncingTail: props.isSyncingTail,
            isLoadingMoreMessages: props.isLoadingMoreMessages,
            onNestedScrollFollowChange: handleNestedScrollFollowChange,
            loadOlderMessagesPreservingScroll: loadOlderFromConsumer
        }}>
            <ThreadPrimitive.Root className="relative flex min-h-0 min-w-0 w-full max-w-full flex-1 flex-col overflow-x-clip">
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
                        className="app-scroll-y chat-scroll-y berry-hide-scrollbar min-h-0 min-w-0 w-full max-w-full flex-1 overflow-x-hidden focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--app-link)]"
                        tabIndex={0}
                    >
                        <div ref={contentRef} className="chat-scroll-content mx-auto w-full max-w-content min-w-0 p-3" style={{ paddingBottom: 'calc(var(--berry-composer-inset, 0px) + 0.75rem)' }}>
                            <div ref={topSentinelRef} className="h-px w-full" aria-hidden="true" />
                            {!props.hasMoreMessages && !showSkeleton && !loadFailed
                                && typeof props.session.prunedBeforeSeq === 'number'
                                && props.session.prunedBeforeSeq > 0
                                && props.rawMessagesCount > 0 ? (
                                    <NoticeCard
                                        inline
                                        className="mb-3"
                                        testId="history-pruned-notice"
                                        tone="info"
                                        icon={<InfoIcon className="h-4 w-4" />}
                                        title={t('chat.historyPrunedNotice', { seq: props.session.prunedBeforeSeq })}
                                    />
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
                                        <NoticeCard
                                            inline
                                            className="mb-3"
                                            testId="messages-warning"
                                            tone="warning"
                                            icon={<AlertTriangleIcon className="h-4 w-4" />}
                                            title={props.messagesWarning}
                                        />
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
}
