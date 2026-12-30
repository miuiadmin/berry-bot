import { isLiveLifecycleState } from '@berry/protocol/sessionLifecycle'
import { Suspense, createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import * as Popover from '@radix-ui/react-popover'
import { lazyWithRetry } from '@/lib/lazyWithRetry'
import { SessionListScrollAnchor } from './SessionListScrollAnchor'
import type { SessionContentSearchResponse, SessionSummary } from '@/types/api'
import type { ApiClient } from '@/api/client'
import {
    buildSessionSearchScoreIndex,
    compareSessionsBySearchRelevance,
    rankSessionGroupsBySearchRelevance,
    sessionMatchesQuery,
    sortSessionsBySearchRelevance,
} from '@/lib/sessionListSearch'
import { useLongPress } from '@/hooks/useLongPress'
import { useLowRateAnimation } from '@/hooks/useLowRateAnimation'
import { usePlatform } from '@/hooks/usePlatform'
import { isSessionReopening, sessionArchiveMutationKey, sessionArchiveMutationScope, sessionPinMutationKey, sessionReopenMutationScope, usePendingSessionIds, useSessionActions } from '@/hooks/mutations/useSessionActions'
import { useIsMutating, useQueryClient } from '@tanstack/react-query'
import { showPendingArchives } from '@/lib/sessionArchiveLook'
import { SessionActionMenu } from '@/components/SessionActionMenu'
import { GroupActionMenu } from '@/components/GroupActionMenu'
import {
    applyGroupDisplayNames,
    getGroupCustomName,
    isGroupPinned,
    loadGroupSettings,
    saveGroupSettings,
    sortPinnedGroupsFirst,
    type GroupSettings
} from '@/lib/groupSettings'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { ProjectGroupRow } from '@/components/ProjectGroupRow'
import { ArchiveIcon, CheckIcon, CopyIcon, InfoIcon, LoaderIcon, MarkAllReadIcon, PinOffIcon } from '@/components/icons'
import { FloatingStatusPill } from '@/components/FloatingStatusPill'
import { useFue } from '@/lib/use-fue'
import { FueCallout, FueDot } from '@/components/Fue'
import { safeCopyToClipboard } from '@/lib/clipboard'
import { useHubClock } from '@/lib/app-context'
import { sessionJobState } from '@/lib/attachedJob'
import { cn } from '@/lib/utils'
import { useTranslation } from '@/lib/use-translation'
import { DEFAULT_SESSION_PREVIEW_LIMIT, useSessionPreviewLimit } from '@/hooks/useSessionPreviewLimit'
import { useSessionListStatusMode } from '@/hooks/useSessionListStatusMode'
import { useSessionRestart } from '@/hooks/useSessionRestart'
import { RestartSessionDialog } from '@/components/RestartSessionDialog'
import { DEFAULT_SESSION_LIST_VIEW, useSessionListView, type SessionListView } from '@/hooks/useSessionListView'
import { SessionListViewMenu } from '@/components/SessionListViewMenu'
import { useKeepUnreadSessionsVisible } from '@/hooks/useKeepUnreadSessionsVisible'
import {
    usePinInProgressSessions,
    type PinInProgressMode
} from '@/hooks/usePinInProgressSessions'
import {
    hasAgentForegroundWork,
    hasRunningAttachedJob,
    hasInProgressJobSession,
    hasUnarchivedJob,
} from '@/lib/sessionInProgress'
import {
    compareDescWithKeyTiebreak,
    compareSessionsByOrderKeyDesc
} from '@berry/protocol'
import { createSessionComparator, getSessionSortKey, sortSessionsForList } from '@/lib/sessionListOrder'
import { isPinnedInProgressSession as isPinnedInProgressSessionShared } from '@/lib/sessionInProgress'
import { getWasmSemantics, parseSessionIds, rowsFromIds, sessionListRowJson, sessionRowsJson } from '@/lib/semantics'
import { classifySessionAttention, sessionIsUnread } from '@/lib/sessionAttention'
import {
    getSessionLastSeenAt,
    getSessionLastSeenSnapshot,
    getSessionManualUnreadAt,
    getUnreadSessionCount,
    markAllSessionsSeen,
    useSessionLastSeenVersion
} from '@/lib/sessionLastSeen'
import { useSessionRowTooltipIds } from '@/components/HoverTooltip'
import { resolveCursorReopenGate } from '@/lib/sessionResume'
import { getSessionTitle, hasSessionTitleSignal } from '@/lib/sessionTitle'
import { getWorktreeSessionLabel } from '@/lib/sessionWorktreeLabel'
import { getSessionProjectLabel, getSessionProjectPath } from '@/lib/sessionProjectLabel'
import { retargetSharePendingTransfer } from '@/lib/sharePendingState'
import type { Machine } from '@/types/api'
import { getMachinePlatform, presentMachineHealth } from '@/lib/machineHealth'
import { MachineFilterBar, MachineSummaryRow } from '@/components/MachineFilterBar'
import { BotsSection } from '@/components/Bots/BotsSection'
import { BotIcon } from '@/components/Bots/BotIcon'
import { useBotHomeChatGuard, useBots } from '@/hooks/queries/useBots'
import { useSessionListMachineFilter } from '@/hooks/useSessionListMachineFilter'
import { useForkFlow } from '@/hooks/useForkFlow'
import { useTransientScrollbar } from '@/hooks/useTransientScrollbar'
import { useCursorChatStoreStatus } from '@/hooks/queries/useCursorChatStoreStatus'
import { useFeatures, type FeaturesResponse } from '@/hooks/queries/useFeatures'
import { useMinuteTick } from '@/hooks/useMinuteTick'
import { SessionRowSummary } from '@/components/SessionRowSummary'
import {
    DEFAULT_PR_CHIP_DISPLAY,
    getPrimaryGithubPrRef,
    resolveGithubPrChipDisplay
} from '@/lib/protocolLite'
import { formatGithubPrChipDetailParts, SessionPrChip } from '@/components/SessionPrChip'
import { useScratchlistSessionIds } from '@/hooks/queries/useScratchlistSessionIds'
import { useRenderTiming } from '@/hooks/useRenderTiming'
import { CalendarIcon, formatDateValue, parseLocalDate } from '@/components/SessionDateFilter'
import { Spinner } from '@/components/Spinner'
import { useAddToast } from '@/lib/toast-context'
import {

    shedToolbarSlots,
    toolbarActionBudget,
    TOOLBAR_GAP_PX,
    TOOLBAR_ICON_PX,
    TOOLBAR_MORE_PX,
    type ToolbarShedSlot
} from '@/components/sessionToolbarShed'
import { ChevronIcon, CopyPathButton, CreateBotDialog, PinnedSectionIcon, PlusIcon, RenameGroupDialog, SessionListHeaderOverflow, SessionPreviewArrowIcon, SessionsEmptyState, expandSelectedSessionCollapseOverrides, getPreviousSessionVisibleCount, getVisibleSessionPreview, measureSearchChrome, shouldShowPinnedDivider } from './SessionListHelpers'
import type { SessionGroup } from './SessionListHelpers'
import { CollapsiblePanel, PullRefreshIcon, QuickUnpinFocusContext, SessionItem, SessionListSearch, SidebarDeleteDialog, getPullRefreshIndicatorRotation, getPullToRefreshState } from './SessionListItems'
import type { PullToRefreshState } from './SessionListItems'

export function useSessionListRender(ctx: any) {
    const {
        api, renderHeader, selectedSessionId, titleSuggestionAvailable, actionOnlyGroups, actionsObserverRef, activeMachineFilter, allGroups, allSessions,
        autoExpandedSelectedSessionKeyRef, botsSupported, collapseOverrides, contentSearchActive,
        contentSearchError, contentSearchHasIncompleteResults, contentSearchLoading,
        contentSearchReady, contentSearchResponse, contentSearchTruncatedBySessionId,
        contentSnippetBySessionId, contentTargetMessageIdBySessionId, createBotOpen, customEnd,
        customStart, deleteTarget, ephemeralFilter, features, filterCollapseOverrides,
        getGroupVisibleCount, getNewSessionInGroup, getVisibleGroupSessions, globalPinnedSessions,
        groupMenu, groupOverrides, groups, headerActionsRef, headerRowRef, headerRowWidth,
        isFiltering, isGroupCollapsed, isScratchlistStatusLoading, isSectionCollapsed,
        lastOpenedHighlightId, lastSeenVersion, listView, machineFilter, machineFilterItems,
        machineFilteredSessions, markAllReadOpen, normalizedQuery, openGroupMenu, prNowMs,
        prevHasQueryRef, prevSearchExpandedRef, previewIsUnread, previousSelection,
        projectSessionsByKey, props, quickUnpinFocusRef, readableSessions,
        refetchScratchlistSessionIds, renameGroup, renameGroupTarget, renderActionOnlyGroupHeader,
        renderGroupMenuButton, renderNewSessionInGroupButton, renderPinnedSection,
        reopeningSessionIds, resolveMachineLabel, runningSessionTotal, runningSessions, savedFolds,
        savedSectionFolds, scratchlistStatusError, searchChromeDirtyRef, searchChromePx,
        searchChromeTick, searchElementSizesRef, searchExpanded, searchMatchMode, searchMaxPx,
        searchMode, searchMutationObserverRef, searchQuery, sectionOverrides, sessionActivityDates,
        sessionPreviewLimit, sessionVisibleCounts, setCollapseOverrides, setCreateBotOpen,
        setCustomEnd, setCustomStart, setDeleteTarget, setFilterCollapseOverrides, setGroupMenu,
        setHeaderActionsNode, setListView, setMachineFilter, setMarkAllReadOpen,
        setRenameGroupTarget, setSearchChromePx, setSearchExpanded, setSearchMatchMode,
        setSearchMaxPx, setSearchMode, setSearchNode, setSearchQuery, setSectionCollapsed,
        setSessionVisibleCounts, setShowActiveOnly, setShowScratchlistOnly, setShowWorkingOnly,
        setToolbarChrome, setToolbarSlotWidths, showActiveOnly, showDetailedStatus,
        showFewerSessions, showMachineFilterBar, showMoreSessions, showScratchlistOnly,
        showWorkingOnly, singleMachineItem, stoppedTimeShown, syncSearchChromeObservers, t,
        toggleGroup, toggleGroupPinned, toolbarChrome, toolbarMeasureRef, toolbarRowBoxPx,
        toolbarSlotWidths, unreadSessionCount
    } = ctx

    const renderGroupSessionItem = (s: SessionSummary) => (
        <SessionItem
            onRequestDelete={setDeleteTarget}
            session={s}
            onSelect={props.onSelect}
            showPath={false}
            api={api}
            features={features}
            prNowMs={prNowMs}
            titleSuggestionAvailable={titleSuggestionAvailable}
            selected={s.id === selectedSessionId}
            lastOpened={s.id === lastOpenedHighlightId}
            showDetailedStatus={showDetailedStatus}
            contentSnippet={contentSnippetBySessionId.get(s.id)}
            contentSearchTruncated={contentSearchTruncatedBySessionId.has(s.id)}
            targetMessageId={contentTargetMessageIdBySessionId.get(s.id)}
            targetMessageQuery={contentSearchActive ? normalizedQuery : undefined}
            lastSeenVersion={lastSeenVersion}
            showStoppedTime={stoppedTimeShown}
            restoring={reopeningSessionIds.has(s.id)}
        />
    )

    const renderDirectoryGroup = (group: SessionGroup) => {
        const isCollapsed = isGroupCollapsed(group)
        const visibleGroupSessions = getVisibleGroupSessions(group)
        const hiddenSessionCount = group.sessions.length - visibleGroupSessions.length
        const currentLimit = Math.min(
            getGroupVisibleCount(group),
            group.sessions.length
        )
        const previousLimit = getPreviousSessionVisibleCount(currentLimit, sessionPreviewLimit)
        const previousGroupSessions = getVisibleSessionPreview(group.sessions, {
            selectedSessionId,
            limit: previousLimit,
            isUnread: previewIsUnread
        })
        const collapseCount = visibleGroupSessions.length - previousGroupSessions.length
        const canShowFewerSessions = previousLimit < currentLimit && collapseCount > 0
        const expandCount = Math.min(sessionPreviewLimit, hiddenSessionCount)
        // With multiple machines in the unfiltered view, disambiguate
        // same-named directories by suffixing the machine label.
        const groupTitle = showMachineFilterBar && activeMachineFilter === null
            ? `${group.displayName} · ${resolveMachineLabel(group.machineId)}`
            : group.displayName
        return (
            <div key={group.key} data-session-scroll-anchor>
                <ProjectGroupRow
                    className="group/project sticky top-0 z-10 flex items-center gap-2 bg-[var(--app-bg)] py-1.5 pl-2 pr-2 text-left rounded-lg transition-colors hover:bg-[var(--app-secondary-bg)] cursor-pointer min-w-0 w-full select-none"
                    directory={group.directory}
                    displayName={groupTitle}
                    sessions={projectSessionsByKey.get(group.key) ?? group.sessions}
                    api={api}
                    onClick={() => toggleGroup(group.key, isCollapsed)}
                    expanded={!isCollapsed}
                    onNewSession={getNewSessionInGroup(group)}
                    onLongPress={(point) => {
                        if (group.directory === 'Other') return
                        openGroupMenu(group, point, 'start')
                    }}
                >
                    <ChevronIcon className="h-3.5 w-3.5 text-[var(--app-hint)] shrink-0" collapsed={isCollapsed} />
                    <span className="font-medium text-sm truncate flex-1">
                        {groupTitle}
                    </span>
                    {renderGroupMenuButton(group)}
                    <CopyPathButton path={group.directory} className="opacity-0 group-hover/project:opacity-100 transition-opacity duration-150" />
                    {renderNewSessionInGroupButton(group)}
                    <span className="text-[11px] tabular-nums text-[var(--app-hint)] shrink-0">
                        ({group.sessions.length})
                    </span>
                </ProjectGroupRow>

                {/* Sessions. Spacing lives inside the panels so folded rows take no room. */}
                <div className="flex flex-col ml-3 pl-1" data-open={!isCollapsed || undefined}>
                    <CollapsiblePanel open={!isCollapsed}>
                        <div className="h-1" />
                    </CollapsiblePanel>
                    {visibleGroupSessions.map((s: any, index: any) => (
                        <CollapsiblePanel key={s.id} open={!isCollapsed}>
                            {shouldShowPinnedDivider(visibleGroupSessions, index) ? (
                                <CollapsiblePanel open={!isCollapsed}>
                                    <div
                                        data-testid="session-pin-divider"
                                        className="ml-2.5 mr-2 mb-1.5 mt-1 border-t border-[var(--app-border)]"
                                        aria-hidden="true"
                                    />
                                </CollapsiblePanel>
                            ) : null}
                            <div className="pb-0.5">
                                {renderGroupSessionItem(s)}
                            </div>
                        </CollapsiblePanel>
                    ))}
                    {group.sessions.length > sessionPreviewLimit && (hiddenSessionCount > 0 || canShowFewerSessions) ? (
                        <CollapsiblePanel open={!isCollapsed}>
                            <div className="ml-2.5 mr-2 mt-1 mb-1.5 flex gap-1.5">
                                {canShowFewerSessions ? (
                                    <button
                                        type="button"
                                        onClick={() => showFewerSessions(group)}
                                        className="flex min-w-0 flex-1 items-center justify-center gap-1 rounded-md border border-dashed border-[var(--app-border)] px-2 py-1 text-center text-xs text-[var(--app-hint)] transition-colors hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]"
                                    >
                                        <SessionPreviewArrowIcon direction="up" className="h-3 w-3 shrink-0" />
                                        {t('sessions.group.collapse', { n: collapseCount })}
                                    </button>
                                ) : null}
                                {hiddenSessionCount > 0 ? (
                                    <button
                                        type="button"
                                        onClick={() => showMoreSessions(group)}
                                        className="flex min-w-0 flex-1 items-center justify-center gap-1 rounded-md border border-dashed border-[var(--app-border)] px-2 py-1 text-center text-xs text-[var(--app-hint)] transition-colors hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]"
                                    >
                                        <SessionPreviewArrowIcon direction="down" className="h-3 w-3 shrink-0" />
                                        {t('sessions.group.expand', { n: expandCount })}
                                    </button>
                                ) : null}
                            </div>
                        </CollapsiblePanel>
                    ) : null}
                    <CollapsiblePanel open={!isCollapsed}>
                        <div className="h-0.5" />
                    </CollapsiblePanel>
                </div>
            </div>
        )
    }

    // Auto-expand group containing the selected session only when
    // the selected-session/group pair changes. Without this guard, every live
    // session-list refresh (for example tool-call updates from a running selected
    // session) reopens a path the user just collapsed.
    useEffect(() => {
        if (!selectedSessionId) {
            autoExpandedSelectedSessionKeyRef.current = null
            previousSelection.current = selectedSessionId
            return
        }

        // Pinned "in progress" sessions are not rendered inside directory
        // groups, so only auto-expand when the selected session actually lives
        // in a visible group. Using `allGroups` here would expand the group
        // below whenever a running session is opened.
        const group = groups.find((g: any) =>
            g.sessions.some((s: any) => s.id === selectedSessionId)
        )
        if (!group) {
            // Selecting a row in a floating bucket is real navigation now,
            // not a second navigation when the job expires and the row moves.
            if (machineFilteredSessions.some((s: any) => s.id === selectedSessionId)) previousSelection.current = selectedSessionId
            if (!isFiltering) autoExpandedSelectedSessionKeyRef.current = null
            return
        }

        const autoExpandKey = `${selectedSessionId}::${group.key}`
        if (autoExpandedSelectedSessionKeyRef.current === autoExpandKey) return
        autoExpandedSelectedSessionKeyRef.current = autoExpandKey

        const movedWithoutNavigation = previousSelection.current === selectedSessionId
        previousSelection.current = selectedSessionId
        if (movedWithoutNavigation && (groupOverrides.get(group.key) === true || (!ephemeralFilter && savedFolds.has(group.key)))) return
        const setOverrides = ephemeralFilter ? setFilterCollapseOverrides : setCollapseOverrides
        setOverrides((prev: any) => expandSelectedSessionCollapseOverrides(prev, group))
    }, [selectedSessionId, groups, machineFilteredSessions, isFiltering, ephemeralFilter, savedFolds, groupOverrides])

    // Keep a keyboard-unpinned row reachable when it moves into a collapsed or
    // truncated destination section, or fall back to a visible row if removed.
    useLayoutEffect(() => {
        const target = quickUnpinFocusRef.current
        if (!target) return

        const activeEl = document.activeElement
        const activeRowId = activeEl instanceof Element
            ? activeEl.closest('[data-session-row-id]')?.getAttribute('data-session-row-id')
            : null
        if (activeEl && activeEl !== document.body && activeRowId !== target.sessionId) {
            quickUnpinFocusRef.current = null
            return
        }

        if (globalPinnedSessions.some((session: any) => session.id === target.sessionId)) {
            if (!target.pending) quickUnpinFocusRef.current = null
            return
        }

        const inRunning = [...runningSessions.jobs, ...runningSessions.working, ...runningSessions.pending]
            .some((session) => session.id === target.sessionId)
        if (inRunning) {
            if (isSectionCollapsed('running')) {
                setSectionCollapsed('running', false, false)
                return
            }
            if (!target.pending) quickUnpinFocusRef.current = null
            return
        }

        const targetGroup = groups.find((group: any) =>
            group.sessions.some((session: any) => session.id === target.sessionId)
        )
        if (targetGroup) {
            const collapsed = isGroupCollapsed(targetGroup)
            let expanding = false
            if (collapsed) {
                expanding = true
                const setOverrides = ephemeralFilter ? setFilterCollapseOverrides : setCollapseOverrides
                setOverrides((prev: any) => expandSelectedSessionCollapseOverrides(prev, targetGroup))
            }

            const targetIndex = targetGroup.sessions.findIndex((session: any) => session.id === target.sessionId)
            if (targetIndex >= 0 && !getVisibleGroupSessions(targetGroup).some((session: any) => session.id === target.sessionId)) {
                expanding = true
                let neededLimit = targetIndex + 1
                for (let i = targetIndex + 1; i < targetGroup.sessions.length; i += 1) {
                    const s = targetGroup.sessions[i]!
                    if (s.id === selectedSessionId || (s.active && s.pendingRequestsCount > 0) || previewIsUnread?.(s)) {
                        neededLimit += 1
                    }
                }
                setSessionVisibleCounts((prev: any) => {
                    if (neededLimit <= (prev.get(targetGroup.key) ?? sessionPreviewLimit)) return prev
                    const next = new Map(prev)
                    next.set(targetGroup.key, Math.min(neededLimit, targetGroup.sessions.length))
                    return next
                })
            }
            if (!expanding && !target.pending) {
                quickUnpinFocusRef.current = null
            }
            return
        }

        if (!activeEl || activeEl === document.body) {
            const container = scrollContainerRef.current
            const findVisible = (selector: string) =>
                Array.from(container?.querySelectorAll<HTMLElement>(selector) ?? [])
                    .find((el) => !el.closest('.collapsible-panel:not([data-open])'))
            const fallback = findVisible('button[data-session-scroll-anchor]')
                ?? findVisible('[role="button"], button')
            fallback?.focus({ preventScroll: true })
        }
        quickUnpinFocusRef.current = null
    }, [
        globalPinnedSessions, runningSessions, groups, savedSectionFolds, sectionOverrides,
        collapseOverrides, filterCollapseOverrides, sessionVisibleCounts,
        isFiltering, ephemeralFilter, selectedSessionId, sessionPreviewLimit, previewIsUnread,
    ])

    // Clean up stale collapse overrides
    useEffect(() => {
        setCollapseOverrides((prev: any) => {
            if (prev.size === 0) return prev
            const next = new Map<string, any>(prev)
            const knownKeys = new Set<string>()
            for (const g of allGroups) {
                knownKeys.add(g.key)
                knownKeys.add(`sessions::${g.key}`)
            }
            let changed = false
            for (const key of next.keys()) {
                if (!knownKeys.has(key)) {
                    next.delete(key)
                    changed = true
                }
            }
            return changed ? next : prev
        })
    }, [allGroups])

    // Clean up reveal caps for groups that no longer exist.
    useEffect(() => {
        setSessionVisibleCounts((prev: any) => {
            if (prev.size === 0) return prev
            const knownKeys = new Set(allGroups.map((g: any) => g.key))
            const next = new Map(prev)
            let changed = false
            for (const key of next.keys()) {
                if (!knownKeys.has(key)) {
                    next.delete(key)
                    changed = true
                }
            }
            return changed ? next : prev
        })
    }, [allGroups])

    // The search control unmounts when the list empties; reset the expansion so
    // it cannot suppress header actions (or re-expand on its own when sessions
    // return) while no search control is rendered.
    const showSearch = props.sessions.length > 0
    useEffect(() => {
        if (!showSearch) setSearchExpanded(false)
    }, [showSearch])

    const showHeaderRow = showSearch || renderHeader || Boolean(props.headerActions) || Boolean(props.toolbarExtras?.length)
    const sessionListRef = useRef<HTMLDivElement>(null)

    useEffect(() => () => {
        actionsObserverRef.current?.disconnect()
        searchMutationObserverRef.current?.disconnect()
    }, [])

    // Research prototype C (perf/exp-render-firstframe): the measurement below
    // reads offsetWidth / clientWidth / getComputedStyle, i.e. it forces a
    // synchronous style + layout of the whole document. This effect used to run
    // after every render of this list, and the list re-renders on every route
    // change — so opening a session paid a forced layout of the freshly
    // mounted thread from here, before the thread's own effects. Re-measure
    // only when an input of the measurement can have changed:
    //   - the search chrome (expand state, query, a size change reported by
    //     the ResizeObserver / MutationObserver through `searchChromeTick`,
    //     or the search control appearing);
    //   - the set of toolbar slots (ids and their declared widths);
    //   - the row width (published by the row observer).
    // Without a ResizeObserver (jsdom) nothing else re-arms it, so it keeps
    // measuring on every render there.
    const toolbarMeasureHasQuery = searchQuery.length > 0
    const toolbarSlotKey = [
        renderHeader ? 'new' : '',
        ...(props.toolbarExtras ?? []).map((extra: any) => `${extra.id}:${extra.keep}:${extra.widthPx ?? ''}`),
        props.headerActions ? 'header-actions' : '',
        unreadSessionCount > 0 ? 'mark-all' : '',
    ].join('|')
    const toolbarMeasureDeps = typeof ResizeObserver === 'undefined'
        ? undefined
        : [searchChromeTick, searchExpanded, toolbarMeasureHasQuery, showSearch, toolbarSlotKey, toolbarRowBoxPx]
    useLayoutEffect(() => {
        const hasQuery = searchQuery.length > 0
        if (prevSearchExpandedRef.current !== searchExpanded || prevHasQueryRef.current !== hasQuery) {
            prevSearchExpandedRef.current = searchExpanded
            prevHasQueryRef.current = hasQuery
            searchChromeDirtyRef.current = true
            const searchNode = (headerRowRef.current as HTMLElement | null)?.querySelector<HTMLElement>('[data-testid="session-list-search"]') ?? null
            syncSearchChromeObservers(searchNode)
        }
        const search = (headerRowRef.current as HTMLElement | null)?.querySelector<HTMLElement>('[data-testid="session-list-search"]')
        if (searchChromeDirtyRef.current || typeof ResizeObserver === 'undefined') {
            searchChromeDirtyRef.current = false
            const hasRO = typeof ResizeObserver !== 'undefined'
            const nextChrome = search && search.dataset.expanded !== 'true'
                ? measureSearchChrome(search, hasRO ? (el, width) => {
                    searchElementSizesRef.current.set(el, { width, height: 0 })
                } : undefined)
                : 0
            if (hasRO && search && search.dataset.expanded !== 'true') {
                const searchWidth = search.offsetWidth || search.clientWidth || (Number.parseFloat(search.style.minWidth) || nextChrome)
                searchElementSizesRef.current.set(search, { width: searchWidth, height: 0 })
            }
            setSearchChromePx((previous: any) => previous === nextChrome ? previous : nextChrome)
        }
        const root = toolbarMeasureRef.current as HTMLElement | null
        if (!root) return
        const next: Record<string, number> = {}
        for (const node of (root as HTMLElement).querySelectorAll<HTMLElement>('[data-measure-id]')) {
            const id = node.dataset.measureId
            if (!id || id === '__more') continue
            const width = node.offsetWidth
            if (width > 0) next[id] = width
        }
        setToolbarSlotWidths((previous: any) => {
            const previousKeys = Object.keys(previous)
            const nextKeys = Object.keys(next)
            if (previousKeys.length === nextKeys.length && nextKeys.every((key) => previous[key] === next[key])) {
                return previous
            }
            return next
        })
        const moreNode = (root as HTMLElement).querySelector<HTMLElement>('[data-measure-id="__more"]')
        const parsedGap = Number.parseFloat(getComputedStyle(root).columnGap)
        const morePx = moreNode && moreNode.offsetWidth > 0 ? moreNode.offsetWidth : TOOLBAR_MORE_PX
        const gapPx = Number.isFinite(parsedGap) && parsedGap > 0 ? parsedGap : TOOLBAR_GAP_PX
        setToolbarChrome((previous: any) => (
            previous.morePx === morePx && previous.gapPx === gapPx
                ? previous
                : { morePx, gapPx }
        ))
        // Reserve padding + gap + More so search cannot eat the trailing controls (#2040).
        const row = headerRowRef.current
        const rowBox = row && row.clientWidth > 0 ? row.clientWidth : toolbarRowBoxPx
        const rowStyle = row ? getComputedStyle(row) : null
        const rowPad = rowStyle
            ? (Number.parseFloat(rowStyle.paddingLeft) || 0) + (Number.parseFloat(rowStyle.paddingRight) || 0)
            : 0
        const trailing = gapPx
            + morePx
        const nextSearchMax = rowBox > 0 ? Math.max(0, rowBox - rowPad - trailing) : 0
        setSearchMaxPx((previous: any) => previous === nextSearchMax ? previous : nextSearchMax)
    }, toolbarMeasureDeps)

    // Pull-to-refresh on the scrollable list. Touch-only gesture mirroring the
    // pull-to-load-older pattern in HappyThread; desktop has no overscroll
    // bounce to make a wheel pull feel right, so it stays on live updates.
    const scrollContainerRef = useRef<HTMLDivElement>(null)
    useTransientScrollbar(scrollContainerRef, 'left')
    const [pullState, setPullState] = useState<PullToRefreshState>('idle')
    const pullStateRef = useRef<PullToRefreshState>('idle')
    const [isRefreshing, setIsRefreshing] = useState(false)
    const isRefreshingRef = useRef(false)
    const onRefreshRef = useRef(props.onRefresh)
    const scratchlistFilterEnabledRef = useRef(showScratchlistOnly)
    const refetchScratchlistSessionIdsRef = useRef(refetchScratchlistSessionIds)
    useEffect(() => {
        onRefreshRef.current = props.onRefresh
        scratchlistFilterEnabledRef.current = showScratchlistOnly
        refetchScratchlistSessionIdsRef.current = refetchScratchlistSessionIds
    }, [props.onRefresh, refetchScratchlistSessionIds, showScratchlistOnly])

    useEffect(() => {
        const container = scrollContainerRef.current
        if (!container) return

        let pullStartY: number | null = null

        const updatePullState = (state: PullToRefreshState) => {
            if (pullStateRef.current === state) {
                return
            }
            pullStateRef.current = state
            setPullState(state)
        }

        const triggerRefresh = () => {
            if (isRefreshingRef.current) {
                return
            }
            isRefreshingRef.current = true
            setIsRefreshing(true)
            const refreshes = [Promise.resolve(onRefreshRef.current())]
            if (scratchlistFilterEnabledRef.current) {
                refreshes.push(refetchScratchlistSessionIdsRef.current())
            }
            void Promise.all(refreshes).finally(() => {
                isRefreshingRef.current = false
                setIsRefreshing(false)
            })
        }

        const handleTouchStart = (event: TouchEvent) => {
            updatePullState('idle')
            pullStartY = container.scrollTop <= 0 && !isRefreshingRef.current
                ? event.touches[0]?.clientY ?? null
                : null
        }

        const handleTouchMove = (event: TouchEvent) => {
            if (pullStartY === null) {
                return
            }
            if (container.scrollTop > 0) {
                pullStartY = null
                updatePullState('idle')
                return
            }
            const currentY = event.touches[0]?.clientY
            if (currentY !== undefined) {
                updatePullState(getPullToRefreshState(currentY - pullStartY))
            }
        }

        const handleTouchEnd = () => {
            const shouldRefresh = pullStartY !== null
                && pullStateRef.current === 'ready'
                && container.scrollTop <= 0
            pullStartY = null
            updatePullState('idle')
            if (shouldRefresh) {
                triggerRefresh()
            }
        }

        const handleTouchCancel = () => {
            pullStartY = null
            updatePullState('idle')
        }

        container.addEventListener('touchstart', handleTouchStart, { passive: true })
        container.addEventListener('touchmove', handleTouchMove, { passive: true })
        container.addEventListener('touchend', handleTouchEnd, { passive: true })
        container.addEventListener('touchcancel', handleTouchCancel, { passive: true })
        return () => {
            container.removeEventListener('touchstart', handleTouchStart)
            container.removeEventListener('touchmove', handleTouchMove)
            container.removeEventListener('touchend', handleTouchEnd)
            container.removeEventListener('touchcancel', handleTouchCancel)
        }
    }, [])

    return (
        <div ref={sessionListRef} className="flex min-h-0 w-full flex-1 flex-col">
            {deleteTarget && <SidebarDeleteDialog key={deleteTarget.id} target={deleteTarget} sessions={props.sessions} api={api} onClose={() => setDeleteTarget(null)} />}
            <div className="session-list-scrollbar-offset mx-auto w-full max-w-content shrink-0">
            {showHeaderRow ? (
                // One toolbar row always. Never flex-wrap: wrapping burned a whole
                // line on Quest when the icon slab did not fit beside search
                // (tiann/hapi#2039). Secondary chrome sheds via container query
                // instead of taking a second row.
                <div
                    ref={headerRowRef}
                    data-testid="session-list-header-row"
                    className="@container flex min-w-0 w-full flex-nowrap items-center gap-1 px-2 py-1"
                >
                    {showSearch ? (
                        <SessionListSearch
                            searchRef={setSearchNode}
                            value={searchQuery}
                            onChange={setSearchQuery}
                            expanded={searchExpanded}
                            onExpandedChange={setSearchExpanded}
                            customStart={customStart}
                            customEnd={customEnd}
                            sessionActivityDates={sessionActivityDates}
                            onDateRangeChange={(start, end) => {
                                setCustomStart(start)
                                setCustomEnd(end)
                            }}
                            showDateFilter={false}
                            searchMode={searchMode}
                            onSearchModeChange={setSearchMode}
                            searchMatchMode={searchMatchMode}
                            onSearchMatchModeChange={setSearchMatchMode}
                            chromeMinPx={searchQuery.length > 0 ? searchChromePx : 0}
                            maxWidthPx={searchQuery.length > 0 ? searchMaxPx : 0}
                        />
                    ) : null}
                    {!(showSearch && searchExpanded) ? (
                        <div
                            ref={setHeaderActionsNode}
                            data-testid="session-list-header-actions"
                            // flex-1 min-w-0: the box is the row's leftover after search
                            // chrome, not the width of whatever icons are already
                            // showing. shrink-0 made that leftover follow the
                            // cluster and search overlapped (#2040).
                            className="relative flex min-w-0 flex-1 flex-nowrap items-center gap-1"
                        >
                            {(() => {
                                // Shed one control at a time, highest keep first.
                                // Do not ml-auto a lone ⋯ across empty space, and do
                                // not fold the whole row at a single width gate (#2039).
                                // Prefer the flex allocation. It tracks the row, not the
                                // icons already on it. If they all fit, More is empty.
                                const allocated = headerActionsRef.current?.clientWidth ?? 0
                                const gutter = allocated > 0
                                    ? allocated
                                    : headerRowWidth > 0
                                        ? headerRowWidth
                                        : 0
                                const budget = gutter > 0
                                    ? gutter
                                    : toolbarActionBudget(0, searchQuery.length > 0)
                                const slotWidth = (id: string, fallback: number) => {
                                    const measured = toolbarSlotWidths[id] ?? 0
                                    return measured > 0 ? measured : fallback
                                }
                                const definedSlots: Array<ToolbarShedSlot & { node: ReactNode }> = []
                                definedSlots.push({
                                    id: 'view',
                                    keep: 5,
                                    widthPx: slotWidth('view', TOOLBAR_ICON_PX),
                                    node: (
                                        <SessionListViewMenu
                                            view={listView}
                                            onChange={setListView}
                                            onReset={() => {
                                                setListView(DEFAULT_SESSION_LIST_VIEW)
                                                setShowScratchlistOnly(false)
                                                setShowActiveOnly(false)
                                                setShowWorkingOnly(false)
                                                setCustomStart('')
                                                setCustomEnd('')
                                                setMachineFilter(null)
                                            }}
                                            scratchlistOnly={showScratchlistOnly}
                                            onScratchlistChange={setShowScratchlistOnly}
                                            activeOnly={showActiveOnly}
                                            onActiveChange={setShowActiveOnly}
                                            workingOnly={showWorkingOnly}
                                            onWorkingChange={setShowWorkingOnly}
                                            customStart={customStart}
                                            customEnd={customEnd}
                                            sessionActivityDates={sessionActivityDates}
                                            onDateRangeChange={(start: any, end: any) => {
                                                setCustomStart(start)
                                                setCustomEnd(end)
                                            }}
                                            datePickerCenterRef={sessionListRef}
                                            machines={showMachineFilterBar ? machineFilterItems : undefined}
                                            machineFilter={activeMachineFilter}
                                            onMachineChange={setMachineFilter}
                                            totalCount={allSessions.length}
                                        />
                                    )
                                })

                                if (renderHeader) {
                                    definedSlots.push({
                                        id: 'new',
                                        keep: 4,
                                        widthPx: slotWidth('new', TOOLBAR_ICON_PX),
                                        node: (
                                            <button
                                                type="button"
                                                onClick={props.onNewSession}
                                                className="session-list-new-button flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[var(--app-link)] transition-colors"
                                                title={t('sessions.new')}
                                            >
                                                <PlusIcon className="h-5 w-5" />
                                            </button>
                                        )
                                    })
                                }
                                // New bot: the sibling of New, and rarer, so it moves into More first.
                                if (renderHeader && botsSupported) {
                                    definedSlots.push({
                                        id: 'bots',
                                        keep: 4.5,
                                        widthPx: slotWidth('bots', TOOLBAR_ICON_PX),
                                        node: (
                                            <button
                                                type="button"
                                                onClick={() => { setCreateBotOpen(true) }}
                                                className="session-list-new-button flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[var(--app-link)] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]"
                                                title={t('bots.new')}
                                                aria-label={t('bots.new')}
                                                data-testid="session-list-new-bot-button"
                                            >
                                                <BotIcon className="h-5 w-5" />
                                            </button>
                                        )
                                    })
                                }
                                for (const extra of props.toolbarExtras ?? []) {
                                    definedSlots.push({
                                        id: extra.id,
                                        keep: extra.keep,
                                        widthPx: slotWidth(extra.id, extra.widthPx ?? TOOLBAR_ICON_PX),
                                        node: extra.node
                                    })
                                }
                                if (props.headerActions) {
                                    definedSlots.push({
                                        id: 'header-actions',
                                        keep: 6,
                                        widthPx: slotWidth('header-actions', TOOLBAR_ICON_PX),
                                        node: props.headerActions
                                    })
                                }
                                // Conditional, so it goes last: appearing or clearing
                                // it never shifts the controls before it.
                                if (unreadSessionCount > 0) {
                                    definedSlots.push({
                                        id: 'mark-all',
                                        keep: 7,
                                        widthPx: slotWidth('mark-all', TOOLBAR_ICON_PX),
                                        node: (
                                            <button
                                                type="button"
                                                onClick={() => setMarkAllReadOpen(true)}
                                                title={t('sessions.markAllRead.button', { count: unreadSessionCount })}
                                                aria-label={t('sessions.markAllRead.button', { count: unreadSessionCount })}
                                                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[var(--app-hint)] transition-colors hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]"
                                            >
                                                <MarkAllReadIcon className="h-5 w-5" />
                                            </button>
                                        )
                                    })
                                }
                                const { visibleIds, overflowIds } = shedToolbarSlots(definedSlots, budget, {
                                    morePx: toolbarChrome.morePx,
                                    gapPx: toolbarChrome.gapPx
                                })
                                const byId = new Map(definedSlots.map((slot) => [slot.id, slot]))
                                const visible = visibleIds.map((id: any) => byId.get(id)).filter((slot: any) => slot != null)
                                const overflow = overflowIds.map((id: any) => byId.get(id)).filter((slot: any) => slot != null)
                                return (
                                    <>
                                        <div
                                            ref={toolbarMeasureRef}
                                            aria-hidden
                                            inert
                                            className="pointer-events-none absolute left-0 top-0 -z-10 flex h-0 w-max gap-1 overflow-hidden opacity-0"
                                        >
                                            {definedSlots.map((slot) => (
                                                <span key={slot.id} data-measure-id={slot.id} className="inline-flex shrink-0">
                                                    {slot.node}
                                                </span>
                                            ))}
                                            <span data-measure-id="__more" className="inline-flex h-9 w-9 shrink-0" />
                                        </div>
                                        {visible.map((slot: any) => (
                                            <span key={slot.id} data-testid={`session-toolbar-slot-${slot.id}`} className="contents">
                                                {slot.node}
                                            </span>
                                        ))}
                                        {overflow.length > 0 ? (
                                            <SessionListHeaderOverflow>
                                                {overflow.map((slot: any) => (
                                                    <span key={slot.id} data-testid={`session-toolbar-slot-${slot.id}`} className="contents">
                                                        {slot.node}
                                                    </span>
                                                ))}
                                            </SessionListHeaderOverflow>
                                        ) : null}
                                    </>
                                )
                            })()}
                        </div>
                    ) : null}
                </div>
            ) : null}

            {showMachineFilterBar ? (
                <MachineFilterBar
                    machines={machineFilterItems}
                    totalCount={allSessions.length}
                    value={activeMachineFilter}
                    onChange={setMachineFilter}
                />
            ) : singleMachineItem ? (
                <MachineSummaryRow machine={singleMachineItem} />
            ) : null}
            </div>

            <div className="relative flex min-h-0 flex-1 flex-col">
            {isRefreshing || pullState !== 'idle' || props.isLoading ? (
                <FloatingStatusPill
                    icon={isRefreshing || props.isLoading
                        ? <Spinner size="sm" label={null} className="text-current" />
                        : <PullRefreshIcon rotation={getPullRefreshIndicatorRotation(pullState)} />}
                    >
                    {isRefreshing
                        ? t('sessions.refresh.refreshing')
                        : props.isLoading
                            ? t('misc.loading')
                            : pullState === 'ready'
                                ? t('sessions.refresh.release')
                                : t('sessions.refresh.pull')}
                </FloatingStatusPill>
            ) : null}
            <div ref={scrollContainerRef} className="app-scroll-y session-list-scrollbar-left scrollbar-auto-hide min-h-0 flex-1">
            {botsSupported && createBotOpen ? (
                <Suspense fallback={null}>
                    <CreateBotDialog
                        isOpen={true}
                        onClose={() => { setCreateBotOpen(false) }}
                        api={api}
                        onCreated={(bot) => {
                            setCreateBotOpen(false)
                            if (bot.homeChatSessionId) props.onSelect(bot.homeChatSessionId)
                        }}
                    />
                </Suspense>
            ) : null}
            <QuickUnpinFocusContext.Provider value={quickUnpinFocusRef}>
            <SessionListScrollAnchor sessions={props.sessions} className="mx-auto flex w-full max-w-content flex-col gap-1 pl-1.5 pr-2 pb-2">
                {/* The bots' home chats are ordinary rows below; this is the grouped shortcut to them, styled like every other section. */}
                {isFiltering || contentSearchActive || activeMachineFilter !== null ? null : (
                    <BotsSection
                        api={api}
                        onSelect={props.onSelect}
                        selectedSessionId={selectedSessionId}
                        collapsed={isSectionCollapsed('bots')}
                        onToggleCollapsed={() => setSectionCollapsed('bots', !isSectionCollapsed('bots'), true)}
                        compactRows={listView.compactRows}
                    />
                )}
                {props.sessions.length === 0 && !props.isLoading ? (
                    <SessionsEmptyState
                        onNewSession={props.onNewSession}
                        onBrowse={props.onBrowse}
                    />
                ) : null}

                {props.sessions.length > 0 && isScratchlistStatusLoading && showScratchlistOnly ? (
                    <div role="status" className="px-4 py-8 text-center text-sm text-[var(--app-hint)]">
                        {t('sessions.filter.loading')}
                    </div>
                ) : null}

                {props.sessions.length > 0 && scratchlistStatusError && showScratchlistOnly ? (
                    <div role="alert" className="flex flex-col items-center gap-2 px-4 py-8 text-center text-sm text-[var(--app-hint)]">
                        {t('sessions.filter.error')}
                        <button
                            type="button"
                            onClick={() => { void refetchScratchlistSessionIds() }}
                            className="rounded-md px-2 py-1 text-[var(--app-link)] hover:bg-[var(--app-subtle-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]"
                        >
                            {t('sessions.filter.retry')}
                        </button>
                    </div>
                ) : null}

                {props.sessions.length > 0 && contentSearchLoading ? (
                    <div className="px-4 py-8 text-center text-sm text-[var(--app-hint)]">
                        {t('sessions.search.content.loading')}
                    </div>
                ) : null}

                {props.sessions.length > 0 && contentSearchError ? (
                    <div className="px-4 py-8 text-center text-sm text-[var(--app-hint)]">
                        {t('sessions.search.content.error')}
                    </div>
                ) : null}

                {props.sessions.length > 0 && contentSearchHasIncompleteResults ? (
                    <div
                        role="status"
                        aria-live="polite"
                        className="mx-2 my-1 flex items-start gap-1.5 rounded-md border border-[var(--app-border)] bg-[var(--app-subtle-bg)] px-2.5 py-2 text-xs text-[var(--app-hint)]"
                    >
                        <InfoIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>
                            {contentSearchResponse?.results.length
                                ? t('sessions.search.content.incomplete')
                                : t('sessions.search.content.noResultsIncomplete')}
                        </span>
                    </div>
                ) : null}

                {props.sessions.length > 0 && !contentSearchLoading && !contentSearchError && !contentSearchHasIncompleteResults && !isScratchlistStatusLoading && !scratchlistStatusError && (isFiltering || activeMachineFilter !== null || listView.status !== 'all' || listView.unreadOnly) && groups.length === 0 && runningSessionTotal === 0 && globalPinnedSessions.length === 0 ? (
                    <div className="px-4 py-8 text-center text-sm text-[var(--app-hint)]">
                        {contentSearchActive
                            ? contentSearchReady
                                ? contentSearchResponse?.hasPotentiallyIncompleteResults
                                    ? t('sessions.search.content.noResultsIncomplete')
                                    : t('sessions.search.content.noResults')
                                : t('sessions.search.content.minQuery')
                            : t('sessions.search.noResults')}
                    </div>
                ) : null}

                {globalPinnedSessions.length > 0 ? (
                    <div key="pinned-section">
                        <div
                            className="group/pinned flex min-w-0 w-full select-none cursor-pointer items-center gap-2 rounded-lg py-1.5 pl-2 pr-2 transition-colors hover:bg-[var(--app-secondary-bg)]"
                            role="button"
                            tabIndex={0}
                            aria-expanded={!isSectionCollapsed('pinned')}
                            onClick={() => setSectionCollapsed('pinned', !isSectionCollapsed('pinned'), true)}
                            onKeyDown={(event) => {
                                if (event.key === 'Enter' || event.key === ' ') {
                                    event.preventDefault()
                                    setSectionCollapsed('pinned', !isSectionCollapsed('pinned'), true)
                                }
                            }}
                            title={t('sessions.pinnedSection')}
                        >
                            <ChevronIcon className="h-3.5 w-3.5 text-[var(--app-hint)] shrink-0" collapsed={isSectionCollapsed('pinned')} />
                            <span className="inline-flex min-w-0 items-center gap-1">
                                <span className="min-w-0 truncate text-sm font-medium">
                                    {t('sessions.pinnedSection')}
                                </span>
                                <PinnedSectionIcon className="h-3.5 w-3.5 shrink-0 -translate-y-px text-[var(--app-hint)]" />
                            </span>
                            <span className="min-w-0 flex-1" aria-hidden="true" />
                            <span className="shrink-0 text-[11px] tabular-nums text-[var(--app-hint)]">
                                ({globalPinnedSessions.length})
                            </span>
                        </div>
                        <CollapsiblePanel open={!isSectionCollapsed('pinned')}>
                                <div className="flex flex-col gap-0.5 ml-3 pl-1 py-1">
                                    {globalPinnedSessions.map((s: any) => (
                                        <SessionItem
                                            onRequestDelete={setDeleteTarget}
                                            key={s.id}
                                            session={s}
                                            onSelect={props.onSelect}
                                            showPath={false}
                                            api={api}
                                            features={features}
                                            prNowMs={prNowMs}
                                            titleSuggestionAvailable={titleSuggestionAvailable}
                                            selected={s.id === selectedSessionId}
                                            lastOpened={s.id === lastOpenedHighlightId}
                                            showDetailedStatus={showDetailedStatus}
                                            inRunningSection
                                            projectLabel={getSessionProjectLabel(getSessionProjectPath(s.metadata) ?? 'Other')}
                                            machineLabel={showMachineFilterBar && activeMachineFilter === null
                                                ? resolveMachineLabel(s.metadata?.machineId ?? null)
                                                : undefined}
                                            contentSnippet={contentSnippetBySessionId.get(s.id)}
                                            contentSearchTruncated={contentSearchTruncatedBySessionId.has(s.id)}
                                            targetMessageId={contentTargetMessageIdBySessionId.get(s.id)}
                                            targetMessageQuery={contentSearchActive ? normalizedQuery : undefined}
                                            lastSeenVersion={lastSeenVersion}
                                            showStoppedTime={stoppedTimeShown}
                                            restoring={reopeningSessionIds.has(s.id)}
                                        />
                                    ))}
                                </div>
                        </CollapsiblePanel>
                    </div>
                ) : null}

                {renderPinnedSection({
                    sectionKey: 'running-section',
                    titleKey: 'sessions.runningSection',
                    collapsed: isSectionCollapsed('running'),
                    onToggle: () => setSectionCollapsed('running', !isSectionCollapsed('running'), true),
                    pulse: true,
                    count: runningSessionTotal,
                    bucketKeys: ['jobs', 'working', 'pending'],
                })}
                {groups.map(renderDirectoryGroup)}
                {actionOnlyGroups.map(renderActionOnlyGroupHeader)}
            </SessionListScrollAnchor>
            </QuickUnpinFocusContext.Provider>
            </div>
            </div>
            <ConfirmDialog
                isOpen={markAllReadOpen}
                onClose={() => setMarkAllReadOpen(false)}
                title={t('sessions.markAllRead.title')}
                description={t('sessions.markAllRead.description', { count: unreadSessionCount })}
                confirmLabel={t('sessions.markAllRead.confirm')}
                confirmingLabel={t('sessions.markAllRead.confirming')}
                onConfirm={async () => {
                    markAllSessionsSeen(readableSessions)
                }}
                isPending={false}
                centerTitle
                destructive
            />
            {renameGroupTarget !== null ? (
                <Suspense fallback={null}>
                    <RenameGroupDialog
                        isOpen={true}
                        onClose={() => setRenameGroupTarget(null)}
                        currentName={renameGroupTarget.displayName}
                        directory={renameGroupTarget.directory}
                        onRename={(name) => {
                            renameGroup(renameGroupTarget.key, name)
                        }}
                    />
                </Suspense>
            ) : null}
            <GroupActionMenu
                isOpen={groupMenu !== null}
                onClose={() => setGroupMenu(null)}
                directory={groupMenu?.directory ?? ''}
                pinned={groupMenu?.pinned ?? false}
                anchorPoint={groupMenu?.point ?? { x: 0, y: 0 }}
                align={groupMenu?.align}
                onTogglePin={() => {
                    if (groupMenu) {
                        toggleGroupPinned(groupMenu.key)
                    }
                    setGroupMenu(null)
                }}
                onRename={() => {
                    const target = groupMenu
                    setGroupMenu(null)
                    if (target) {
                        setRenameGroupTarget({
                            key: target.key,
                            directory: target.directory,
                            displayName: target.displayName
                        })
                    }
                }}
            />
        </div>
    )
}
