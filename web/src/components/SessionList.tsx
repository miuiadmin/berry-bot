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
import { useSessionListRender } from './SessionListView'
export * from './SessionListHelpers'
export * from './SessionListItems'
import { ChevronIcon, CopyPathButton, CreateBotDialog, GroupMoreIcon, LowRatePulseDot, MIN_CONTENT_SEARCH_QUERY_LENGTH, PinnedSectionIcon, PlusIcon, RUNNING_BUCKETS, RenameGroupDialog, SessionListHeaderOverflow, SessionPreviewArrowIcon, SessionsEmptyState, UNKNOWN_MACHINE_ID, bucketRunningSessions, expandSelectedSessionCollapseOverrides, filterActiveSessionsOnly, filterScratchlistSessionsOnly, filterSessionsForListStatus, filterUnreadSessionsOnly, filterWorkingSessionsOnly, getNextSessionVisibleCount, getPreviousSessionVisibleCount, getSessionTimeRange, getVisibleSessionPreview, groupByMachine, groupSessionsByDirectory, measureSearchChrome, normalizeSearch, prepareSidebarSessions, readClosedProjects, sessionMatchesSearchMode, sessionMatchesTimeRange, shouldShowPinnedDivider, shouldShowSessionInSidebar, writeClosedProjects } from './SessionListHelpers'
import type { RunningBucketKey, SessionGroup, SessionListSectionKey, SessionSearchMode, SessionToolbarExtra, SettlingSessions } from './SessionListHelpers'
import { CollapsiblePanel, PullRefreshIcon, QuickUnpinFocusContext, SessionItem, SessionListSearch, SidebarDeleteDialog, getPullRefreshIndicatorRotation, getPullToRefreshState } from './SessionListItems'
import type { PullToRefreshState, QuickUnpinFocusTarget } from './SessionListItems'


export function SessionList(props: {
    sessions: SessionSummary[]
    onSelect: (sessionId: string, targetMessageId?: string, targetMessageQuery?: string, pendingRequestId?: string) => void
    onNewSession: () => void
    onNewSessionInDirectory?: (args: { machineId: string | null; directory: string }) => void
    onBrowse?: () => void
    onRefresh: () => Promise<unknown> | void
    isLoading: boolean
    renderHeader?: boolean
    /** @deprecated Prefer `toolbarExtras` so each control has its own keep rank. */
    headerActions?: React.ReactNode
    toolbarExtras?: SessionToolbarExtra[]
    api: ApiClient | null
    titleSuggestionAvailable?: boolean
    machineLabelsById?: Record<string, string>
    machinesById?: Record<string, Machine>
    selectedSessionId?: string | null
    /** The session last opened from the list; when none is open its row keeps the pressed highlight. */
    lastOpenedSessionId?: string | null
}) {
    const { t } = useTranslation()
    const { haptic } = usePlatform()
    const {
        renderHeader = true,
        api,
        titleSuggestionAvailable = false,
        selectedSessionId,
        lastOpenedSessionId,
        machineLabelsById = {},
        machinesById = {},
        onNewSessionInDirectory
    } = props
    const [deleteTarget, setDeleteTarget] = useState<SessionSummary | null>(null)
    const { features } = useFeatures(api)
    const githubPrAwarenessEnabled = Boolean(features?.githubPrAwareness.enabled)
    const hasJobs = useMemo(() => props.sessions.some(hasRunningAttachedJob), [props.sessions])
    const listClockTick = useMinuteTick(githubPrAwarenessEnabled || hasJobs)
    // Stable between minute ticks so memoized SessionItem rows do not
    // remount on unrelated SSE updates when awareness is off (or mid-minute).
    const prNowMs = useMemo(
        () => (githubPrAwarenessEnabled ? Date.now() : 0),
        [listClockTick, githubPrAwarenessEnabled]
    )
    const { sessionPreviewLimit } = useSessionPreviewLimit()
    const { sessionListStatusMode } = useSessionListStatusMode()
    const { view: listView, setView: setListView } = useSessionListView()
    const listComparator = useMemo(() => createSessionComparator(listView), [listView])
    // With no session open (back on the list) the row last opened keeps its
    // highlight; while one is open the open row's own selected mark stands.
    const lastOpenedHighlightId = selectedSessionId ? null : (lastOpenedSessionId ?? null)
    const lastSeenVersion = useSessionLastSeenVersion()
    useRenderTiming('session_list_render', props.sessions, () => ({
        rows: props.sessions.length,
    }))

    // Date, scratchlist, active, and working are transient; unread uses the
    // upstream view store. showActiveOnly is deliberately independent of
    // the saved Show choice (listView.status) so it can be used for a
    // temporary scan (#2002).
    const [showScratchlistOnly, setShowScratchlistOnly] = useState(false)
    const [showActiveOnly, setShowActiveOnly] = useState(false)
    const [showWorkingOnly, setShowWorkingOnly] = useState(false)
    const {
        sessionIds: scratchlistSessionIds,
        isLoading: isScratchlistStatusLoading,
        error: scratchlistStatusError,
        refetch: refetchScratchlistSessionIds
    } = useScratchlistSessionIds(api, showScratchlistOnly)
    const isSessionUnread = useCallback(
        (session: SessionSummary) => sessionIsUnread(session, {
            lastSeenAt: getSessionLastSeenAt(session.id),
            manualUnreadAt: getSessionManualUnreadAt(session.id, session.readState)
        }),
        [lastSeenVersion] // eslint-disable-line react-hooks/exhaustive-deps
    )
    const { keepUnreadSessionsVisible } = useKeepUnreadSessionsVisible()
    // Unread rows may bypass the preview cap, never their parent folder.
    const previewIsUnread = keepUnreadSessionsVisible ? isSessionUnread : undefined
    const { pinInProgressMode } = usePinInProgressSessions()
    // List sort/filter lives in SessionListView (#2263); jobs mode is #1404.
    const effectivePinInProgressMode: PinInProgressMode = pinInProgressMode
    const { machineFilter, setMachineFilter } = useSessionListMachineFilter()
    const showDetailedStatus = sessionListStatusMode === 'detailed'
    const [searchQuery, setSearchQuery] = useState('')
    const [searchMode, setSearchMode] = useState<'metadata' | 'content'>('metadata')
    const [searchMatchMode, setSearchMatchMode] = useState<SessionSearchMode>('default')
    const [contentSearchResponse, setContentSearchResponse] = useState<SessionContentSearchResponse | null>(null)
    const [contentSearchLoading, setContentSearchLoading] = useState(false)
    const [contentSearchError, setContentSearchError] = useState(false)
    const [searchExpanded, setSearchExpanded] = useState(false)
    const [customStart, setCustomStart] = useState('')
    const [customEnd, setCustomEnd] = useState('')
    const [markAllReadOpen, setMarkAllReadOpen] = useState(false)
    // The way to make a bot is the robot icon in the toolbar, not a row in
    // the list. The dialog lives here, not in `BotsSection`: that block
    // steps aside while the owner filters or searches.
    const [createBotOpen, setCreateBotOpen] = useState(false)
    const botsList = useBots(api)
    // Once the hub has answered the list, which also says it has bot routes
    // at all. Not before: the icon must not flash in on a hub without them.
    const botsSupported = api != null && !botsList.isLoading && !botsList.unsupported && botsList.error == null
    const quickUnpinFocusRef = useRef<QuickUnpinFocusTarget | null>(null)
    // Actions-box width is the real icon budget (#2039). Measuring the full
    // row and subtracting a guessed search reserve left empty space after More.
    const headerRowRef = useRef<HTMLDivElement>(null)
    const headerActionsRef = useRef<HTMLDivElement>(null)
    const toolbarMeasureRef = useRef<HTMLDivElement>(null)
    const actionsObserverRef = useRef<ResizeObserver | null>(null)
    const [headerRowWidth, setHeaderRowWidth] = useState(0)
    const [toolbarSlotWidths, setToolbarSlotWidths] = useState<Record<string, number>>({})
    const [toolbarChrome, setToolbarChrome] = useState({ morePx: TOOLBAR_MORE_PX, gapPx: TOOLBAR_GAP_PX })
    const [searchChromePx, setSearchChromePx] = useState(0)
    const [searchMaxPx, setSearchMaxPx] = useState(0)
    // jsdom reports clientWidth 0; the row observer publishes the stubbed width.
    const [toolbarRowBoxPx, setToolbarRowBoxPx] = useState(0)

    const searchChromeDirtyRef = useRef(true)
    const prevSearchExpandedRef = useRef(searchExpanded)
    const prevHasQueryRef = useRef(searchQuery.length > 0)
    const [searchChromeTick, bumpSearchChromeTick] = useState(0)
    const searchNodeRef = useRef<HTMLElement | null>(null)
    const searchMutationObserverRef = useRef<MutationObserver | null>(null)
    const observedChromePartsRef = useRef<Set<HTMLElement>>(new Set())
    const searchElementSizesRef = useRef<WeakMap<Element, { width: number; height: number }>>(new WeakMap())

    const syncSearchChromeObservers = useCallback((search: HTMLElement | null) => {
        if (typeof ResizeObserver === 'undefined') {
            searchMutationObserverRef.current?.disconnect()
            searchMutationObserverRef.current = null
            return
        }
        const ro = actionsObserverRef.current
        const prevSearch = searchNodeRef.current
        if (prevSearch && prevSearch !== search) {
            if (ro) {
                ro.unobserve(prevSearch)
                for (const el of observedChromePartsRef.current) ro.unobserve(el)
            }
            observedChromePartsRef.current.clear()
            searchMutationObserverRef.current?.disconnect()
            searchMutationObserverRef.current = null
        }
        searchNodeRef.current = search
        if (!search) {
            return
        }
        if (ro) {
            ro.observe(search)
            const currentParts = new Set(search.querySelectorAll<HTMLElement>('[data-toolbar-chrome]'))
            for (const el of observedChromePartsRef.current) {
                if (!currentParts.has(el)) {
                    ro.unobserve(el)
                    observedChromePartsRef.current.delete(el)
                }
            }
            for (const el of currentParts) {
                if (!observedChromePartsRef.current.has(el)) {
                    ro.observe(el)
                    observedChromePartsRef.current.add(el)
                }
            }
        }
        if (typeof MutationObserver !== 'undefined' && !searchMutationObserverRef.current) {
            const mo = new MutationObserver(() => {
                if (search.dataset.expanded === 'true') {
                    return
                }
                const currentParts = new Set(search.querySelectorAll<HTMLElement>('[data-toolbar-chrome]'))
                const partsChanged = currentParts.size !== observedChromePartsRef.current.size
                    || [...currentParts].some((el) => !observedChromePartsRef.current.has(el))
                if (!partsChanged) return
                syncSearchChromeObservers(search)
                searchChromeDirtyRef.current = true
                bumpSearchChromeTick((v) => v + 1)
            })
            mo.observe(search, { childList: true, subtree: true })
            searchMutationObserverRef.current = mo
        }
    }, [])

    const setSearchNode = useCallback((node: HTMLDivElement | null) => {
        syncSearchChromeObservers(node)
        searchChromeDirtyRef.current = true
    }, [syncSearchChromeObservers])

    // Search expand unmounts the actions box. A callback ref re-observes the
    // new node when search collapses; an effect keyed only on showHeaderRow does not.
    const setHeaderActionsNode = useCallback((node: HTMLDivElement | null) => {
        headerActionsRef.current = node
        actionsObserverRef.current?.disconnect()
        actionsObserverRef.current = null
        observedChromePartsRef.current.clear()
        // Search expand unmounts this node — keep the last positive width so
        // we do not fall back to a permissive unmeasured budget mid-cycle.
        if (!node || typeof ResizeObserver === 'undefined') return
        const publishActions = (reported = 0) => {
            // flex-1 allocation, not the icon cluster's intrinsic width and not
            // the previous expanded-search layout (#2040).
            const allocated = node.clientWidth
            const width = allocated > 0 ? allocated : reported
            if (width > 0) setHeaderRowWidth(width)
        }
        const ro = new ResizeObserver((entries) => {
            let actionsWidth = 0
            let sawActions = false
            let sawSearch = false
            for (const entry of entries) {
                const target = entry.target
                const reported = entry.contentRect.width ?? 0
                const client = target instanceof HTMLElement ? target.clientWidth : 0
                const width = client > 0 ? client : reported
                if (target === headerRowRef.current && target !== node && width > 0) {
                    setToolbarRowBoxPx((previous) => previous === width ? previous : width)
                }
                if (target === node) {
                    sawActions = true
                    actionsWidth = width
                }
                if (target instanceof HTMLElement && (target.dataset.testid === 'session-list-search' || target.hasAttribute('data-toolbar-chrome'))) {
                    const isExpanded = target.dataset.expanded === 'true'
                        || target.closest('[data-testid="session-list-search"]')?.getAttribute('data-expanded') === 'true'
                    if (isExpanded) continue
                    const prev = searchElementSizesRef.current.get(target)
                    const reportedW = entry.contentRect.width ?? 0
                    const targetW = target.offsetWidth || target.clientWidth || (Number.parseFloat(target.style.minWidth) || reportedW)
                    if (!prev || Math.abs(prev.width - targetW) >= 0.5) {
                        sawSearch = true
                        searchElementSizesRef.current.set(target, { width: targetW, height: 0 })
                    }
                }
            }
            if (sawActions) publishActions(actionsWidth)
            if (sawSearch) {
                searchChromeDirtyRef.current = true
                bumpSearchChromeTick((v) => v + 1)
            }
        })
        ro.observe(node)
        const row = headerRowRef.current
        if (row && row !== node) ro.observe(row)
        actionsObserverRef.current = ro
        const search = searchNodeRef.current ?? headerRowRef.current?.querySelector<HTMLElement>('[data-testid="session-list-search"]') ?? null
        syncSearchChromeObservers(search)
        publishActions(node.clientWidth || node.getBoundingClientRect().width)
    }, [syncSearchChromeObservers])
    const normalizedQuery = normalizeSearch(searchQuery)
    const timeRange = getSessionTimeRange(customStart, customEnd)
    const isSearchFiltering = normalizedQuery.length > 0 || timeRange !== null
    const ephemeralFilter = isSearchFiltering || showScratchlistOnly || showActiveOnly || showWorkingOnly
    const isFiltering = ephemeralFilter || listView.unreadOnly

    const contentSearchActive = searchMode === 'content' && normalizedQuery.length > 0
    const contentSearchReady = contentSearchActive
        && Array.from(normalizedQuery).length >= MIN_CONTENT_SEARCH_QUERY_LENGTH
    const contentSearchHasIncompleteResults = contentSearchActive
        && contentSearchReady
        && !contentSearchLoading
        && !contentSearchError
        && contentSearchResponse?.hasPotentiallyIncompleteResults === true

    const resolveMachineLabel = (machineId: string | null): string => {
        if (machineId && machineLabelsById[machineId]) {
            return machineLabelsById[machineId]
        }
        if (machineId) {
            return machineId.slice(0, 8)
        }
        return t('machine.unknown')
    }

    // Archiving is shown at once: a row whose archive request is still being
    // confirmed gets the archived look here, before sorting and filtering, so
    // it sinks to the archived rows and leaves the Active lens immediately.
    // Derived from the mutation cache on every render rather than written into
    // the cache: keep-alive patches and list refetches keep reporting the
    // session active until the hub confirms, and they must not undo the look.
    const archivingSessionIds = usePendingSessionIds(sessionArchiveMutationScope)
    // A reopen in flight greys nothing but spins the row: read once here and
    // handed to the rows, so a reopen started from anywhere (menu, toast,
    // conversation view, a send to an inactive session) shows on its row.
    const reopeningSessionIds = usePendingSessionIds(sessionReopenMutationScope)
    // While the hub answers, those rows keep their place in the order as well.
    const settling = useMemo<SettlingSessions>(
        () => ({ archiving: archivingSessionIds, reopening: reopeningSessionIds }),
        [archivingSessionIds, reopeningSessionIds]
    )
    const listedSessions = useMemo(
        () => showPendingArchives(props.sessions, archivingSessionIds),
        [props.sessions, archivingSessionIds]
    )
    const sidebarSessions = useMemo(
        () => prepareSidebarSessions(listedSessions, selectedSessionId),
        [listedSessions, selectedSessionId]
    )
    const readableSessions = useMemo(
        () => listedSessions.filter(session => shouldShowSessionInSidebar(session, selectedSessionId)),
        [listedSessions, selectedSessionId]
    )
    // Keep status filtering separate from the unread lens. Machine choices are
    // derived from this set, so selecting a machine with no unread matches must
    // stay an empty intersection instead of falling back to another machine.
    const allSessions = useMemo(
        () => filterSessionsForListStatus(sidebarSessions, listView.status, selectedSessionId),
        [sidebarSessions, selectedSessionId, listView.status]
    )
    const unreadSessionCount = useMemo(
        () => getUnreadSessionCount(readableSessions),
        [lastSeenVersion, readableSessions]
    )
    const sessionActivityDates = useMemo(
        () => new Set(allSessions.map(session => formatDateValue(new Date(session.updatedAt)))),
        [allSessions]
    )
    const hasTextQuery = normalizedQuery.length > 0 && !contentSearchActive
    const timeScopedSessions = useMemo(
        () => timeRange === null
            ? allSessions
            : allSessions.filter(session => sessionMatchesTimeRange(session, timeRange, selectedSessionId)),
        [allSessions, selectedSessionId, timeRange?.start, timeRange?.end] // eslint-disable-line react-hooks/exhaustive-deps
    )
    const searchScoreIndex = useMemo(
        () => searchMatchMode === 'default' && hasTextQuery
            ? buildSessionSearchScoreIndex(timeScopedSessions, normalizedQuery, resolveMachineLabel)
            : null,
        [hasTextQuery, searchMatchMode, timeScopedSessions, normalizedQuery, machineLabelsById] // eslint-disable-line react-hooks/exhaustive-deps
    )
    const visibleSessions = useMemo(
        () => {
            if (contentSearchActive) {
                const results = contentSearchResponse?.results.map((result) => result.session) ?? []
                const prepared = prepareSidebarSessions(results, selectedSessionId)
                const byStatus = filterSessionsForListStatus(prepared, listView.status, selectedSessionId)
                const unreadFiltered = listView.unreadOnly
                    ? filterUnreadSessionsOnly(byStatus, isSessionUnread, selectedSessionId)
                    : byStatus
                return unreadFiltered.filter(session => sessionMatchesTimeRange(session, timeRange, selectedSessionId))
            }
            if (!isFiltering) return allSessions
            const matched = searchMatchMode === 'exclude'
                ? timeScopedSessions.filter(session => sessionMatchesSearchMode(
                    session,
                    normalizedQuery,
                    resolveMachineLabel(session.metadata?.machineId ?? null),
                    'exclude'
                ))
                : searchScoreIndex
                    ? timeScopedSessions.filter(session => searchScoreIndex.matchedIds.has(session.id))
                    : timeScopedSessions.filter(session => sessionMatchesQuery(
                        session,
                        normalizedQuery,
                        resolveMachineLabel(session.metadata?.machineId ?? null)
                    ))
            if (hasTextQuery && searchScoreIndex) {
                return sortSessionsBySearchRelevance(matched, searchScoreIndex)
            }
            return matched
        },
        [allSessions, contentSearchActive, contentSearchResponse, hasTextQuery, isFiltering, normalizedQuery, searchMatchMode, searchScoreIndex, selectedSessionId, listView.status, listView.unreadOnly, isSessionUnread, machineLabelsById, timeScopedSessions, timeRange?.start, timeRange?.end] // eslint-disable-line react-hooks/exhaustive-deps
    )
    const contentSnippetBySessionId = useMemo(() => {
        const snippets = new Map<string, string>()
        for (const result of contentSearchResponse?.results ?? []) {
            snippets.set(result.session.id, result.match.snippet)
        }
        return snippets
    }, [contentSearchResponse])
    const contentTargetMessageIdBySessionId = useMemo(() => {
        const messageIds = new Map<string, string>()
        for (const result of contentSearchResponse?.results ?? []) {
            messageIds.set(result.session.id, result.match.messageId)
        }
        return messageIds
    }, [contentSearchResponse])
    const contentSearchTruncatedBySessionId = useMemo(() => {
        const truncated = new Set<string>()
        for (const result of contentSearchResponse?.results ?? []) {
            if (result.match.truncated) truncated.add(result.session.id)
        }
        return truncated
    }, [contentSearchResponse])
    const allGroups = useMemo(
        // The machine filter bar orders by the same view the list shows, so a
        // fixed list order has a fixed machine order too.
        () => groupSessionsByDirectory(allSessions, listView, settling),
        [allSessions, listView, settling]
    )
    const machineFilters = useMemo(
        () => groupByMachine(allGroups, resolveMachineLabel),
        [allGroups, machineLabelsById] // eslint-disable-line react-hooks/exhaustive-deps
    )
    const machineFilterItems = useMemo(
        () => machineFilters.map((mg) => {
            const machine = mg.machineId ? machinesById[mg.machineId] : undefined
            return {
                id: mg.machineId ?? UNKNOWN_MACHINE_ID,
                label: mg.label,
                sessionCount: mg.totalSessions,
                healthPresentation: presentMachineHealth(
                    machine?.health,
                    getMachinePlatform(machine)
                )
            }
        }),
        [machineFilters, machinesById]
    )
    const showMachineFilterBar = machineFilters.length >= 2
    // With a single machine there is nothing to filter, but health and the
    // session count still belong in the sidebar: render a compact summary
    // row instead of the filter bar. The row is derived from session groups,
    // but those disappear when the sole machine has no visible sessions
    // (fresh install, or "active only" filtering); fall back to the machines
    // list so its health stays visible (#1259).
    const soleRegisteredMachine = machineFilters.length === 0 && Object.keys(machinesById).length === 1
        ? Object.values(machinesById)[0]
        : null
    const singleMachineItem = machineFilters.length === 1
        ? machineFilterItems[0]
        : soleRegisteredMachine
            ? {
                id: soleRegisteredMachine.id,
                label: resolveMachineLabel(soleRegisteredMachine.id),
                sessionCount: 0,
                healthPresentation: presentMachineHealth(
                    soleRegisteredMachine.health,
                    getMachinePlatform(soleRegisteredMachine)
                )
            }
            : null
    // A persisted filter whose machine no longer has sessions falls back to
    // "All"; with at most one machine the bar is hidden and never filters.
    const activeMachineFilter = showMachineFilterBar && machineFilter !== null
        && machineFilters.some(mg => (mg.machineId ?? UNKNOWN_MACHINE_ID) === machineFilter)
        ? machineFilter
        : null

    const contentSearchCandidateSessions = useMemo(() => {
        let filtered = allSessions.filter(session => sessionMatchesTimeRange(session, timeRange, selectedSessionId))
        if (listView.unreadOnly) {
            filtered = filterUnreadSessionsOnly(
                filtered,
                isSessionUnread,
                selectedSessionId
            )
        }
        if (showActiveOnly) {
            filtered = filterActiveSessionsOnly(filtered, selectedSessionId)
        }
        if (showWorkingOnly) {
            filtered = filterWorkingSessionsOnly(filtered, selectedSessionId)
        }
        if (showScratchlistOnly) {
            if (isScratchlistStatusLoading || scratchlistStatusError) return []
            filtered = filterScratchlistSessionsOnly(filtered, selectedSessionId, scratchlistSessionIds)
        }
        return activeMachineFilter === null
            ? filtered
            : filtered.filter(session =>
                (session.metadata?.machineId ?? UNKNOWN_MACHINE_ID) === activeMachineFilter
            )
    }, [
        allSessions,
        activeMachineFilter,
        isScratchlistStatusLoading,
        lastSeenVersion,
        scratchlistSessionIds,
        scratchlistStatusError,
        selectedSessionId,
        showScratchlistOnly,
        showActiveOnly,
        showWorkingOnly,
        listView.unreadOnly,
        timeRange?.start,
        timeRange?.end
    ])

    const contentSearchSessionIds = useMemo(
        () => contentSearchCandidateSessions.map(session => session.id),
        [contentSearchCandidateSessions]
    )

    useEffect(() => {
        if (!contentSearchReady || !api) {
            setContentSearchResponse(null)
            setContentSearchLoading(false)
            setContentSearchError(false)
            return
        }

        // Do not leave the previous query's targets clickable while the new
        // request is waiting for its debounce window.
        setContentSearchResponse(null)
        setContentSearchError(false)
        if (contentSearchSessionIds.length === 0) {
            setContentSearchResponse({ results: [], hasPotentiallyIncompleteResults: false })
            setContentSearchLoading(false)
            return
        }

        const controller = new AbortController()
        setContentSearchLoading(true)
        const timer = window.setTimeout(() => {
            const limit = Math.min(100, Math.max(50, contentSearchSessionIds.length))
            void api.searchSessionContent(
                normalizedQuery,
                limit,
                controller.signal,
                contentSearchSessionIds
            )
                .then((response) => {
                    if (controller.signal.aborted) return
                    setContentSearchResponse(response)
                })
                .catch(() => {
                    if (controller.signal.aborted) return
                    setContentSearchResponse({ results: [], hasPotentiallyIncompleteResults: false })
                    setContentSearchError(true)
                })
                .finally(() => {
                    if (!controller.signal.aborted) setContentSearchLoading(false)
                })
        }, 180)

        return () => {
            window.clearTimeout(timer)
            controller.abort()
        }
    }, [api, contentSearchReady, contentSearchSessionIds, normalizedQuery])


    // Apply the session lens after search/time and before machine scope — so
    // machineFilters (from allSessions) stay stable. Filtering into allSessions
    // would drop machines with zero matching sessions and clear a persisted
    // machine selection.
    const sessionFilteredSessions = useMemo(() => {
        let filtered = listView.unreadOnly
            ? filterUnreadSessionsOnly(visibleSessions, isSessionUnread, selectedSessionId)
            : visibleSessions
        // Active and Working are AND-composed with the other lenses (#2002).
        // These temporary filters leave the saved Show choice intact.
        if (showActiveOnly) {
            filtered = filterActiveSessionsOnly(filtered, selectedSessionId)
        }
        if (showWorkingOnly) {
            filtered = filterWorkingSessionsOnly(filtered, selectedSessionId)
        }
        if (showScratchlistOnly) {
            if (isScratchlistStatusLoading || scratchlistStatusError) {
                return []
            }
            filtered = filterScratchlistSessionsOnly(
                filtered,
                selectedSessionId,
                scratchlistSessionIds
            )
        }
        return filtered
    }, [
        isScratchlistStatusLoading,
        lastSeenVersion,
        scratchlistSessionIds,
        scratchlistStatusError,
        selectedSessionId,
        showScratchlistOnly,
        showActiveOnly,
        showWorkingOnly,
        listView.unreadOnly,
        visibleSessions
    ])
    const machineFilteredSessions = useMemo(
        () => activeMachineFilter === null
            ? sessionFilteredSessions
            : sessionFilteredSessions.filter(session =>
                (session.metadata?.machineId ?? UNKNOWN_MACHINE_ID) === activeMachineFilter
            ),
        [sessionFilteredSessions, activeMachineFilter]

    )
    // Per-browser group display preferences (pin to top / custom name),
    // keyed by group key like collapse state. See lib/groupSettings.
    const [groupSettings, setGroupSettings] = useState<GroupSettings>(() => loadGroupSettings())
    const [renameGroupTarget, setRenameGroupTarget] = useState<{
        key: string
        directory: string
        displayName: string
    } | null>(null)
    useEffect(() => {
        saveGroupSettings(groupSettings)
    }, [groupSettings])
    const toggleGroupPinned = (key: string) => {
        setGroupSettings(prev => {
            const nextEntry: GroupSettings[string] = { ...prev[key] }
            if (nextEntry.pinned === true) {
                delete nextEntry.pinned
            } else {
                nextEntry.pinned = true
            }
            const next = { ...prev }
            if (nextEntry.pinned === undefined && nextEntry.name === undefined) {
                delete next[key]
            } else {
                next[key] = nextEntry
            }
            return next
        })
    }
    const renameGroup = (key: string, name: string | null) => {
        setGroupSettings(prev => {
            const entry = prev[key] ?? {}
            const nextEntry: GroupSettings[string] = { ...entry }
            if (name === null) {
                delete nextEntry.name
            } else {
                nextEntry.name = name
            }
            const next = { ...prev }
            if (nextEntry.pinned === undefined && nextEntry.name === undefined) {
                delete next[key]
            } else {
                next[key] = nextEntry
            }
            return next
        })
    }
    // The group action menu (pin / rename / copy path) opens from the header's
    // "more" button or from a long-press / right-click on the header itself,
    // mirroring the session row's action menu.
    const [groupMenu, setGroupMenu] = useState<{
        key: string
        directory: string
        displayName: string
        pinned: boolean
        point: { x: number; y: number }
        align: 'center' | 'start'
    } | null>(null)
    const openGroupMenu = (
        group: SessionGroup,
        point: { x: number; y: number },
        align: 'center' | 'start'
    ) => {
        setGroupMenu({
            key: group.key,
            directory: group.directory,
            displayName: group.displayName,
            pinned: isGroupPinned(groupSettings, group.key),
            point,
            align
        })
    }
    const globalPinnedSessions = useMemo(() => {
        const pinned = machineFilteredSessions.filter((session) => Boolean(session.globalPinned))
        if (searchScoreIndex && hasTextQuery) {
            return sortSessionsBySearchRelevance(pinned, searchScoreIndex)
        }
        return sortSessionsForList(pinned, listView)
    }, [machineFilteredSessions, searchScoreIndex, hasTextQuery, listView])
    const runningSessions = useMemo(() => {
        const byRelevanceOrRecent = (a: SessionSummary, b: SessionSummary) => {
            if (searchScoreIndex && hasTextQuery) {
                return compareSessionsBySearchRelevance(a, b, searchScoreIndex)
            }
            return listComparator(a, b)
        }
        return bucketRunningSessions(machineFilteredSessions, effectivePinInProgressMode, byRelevanceOrRecent, api?.hubClock?.now())
    }, [api, listClockTick, machineFilteredSessions, effectivePinInProgressMode, searchScoreIndex, hasTextQuery, listComparator])
    // Stopped rows show their stop time only where the list orders them by it:
    // Active first, and no text query (which orders rows by relevance or, for
    // project rows in either search mode, by the legacy comparator).
    const stoppedTimeShown = listView.activeFirst && !hasTextQuery
    const runningSessionTotal = runningSessions.jobs.length
        + runningSessions.working.length
        + runningSessions.pending.length
    const groups = useMemo(
        () => {
            const inProgressIds = new Set(Object.values(runningSessions).flat().map(session => session.id))
            const grouped = applyGroupDisplayNames(groupSessionsByDirectory(
                machineFilteredSessions.filter((session) => !session.globalPinned && !inProgressIds.has(session.id)),
                // Search keeps its own contract: relevance first, then the stable
                // last-message order for ties, whatever the list view says.
                hasTextQuery ? undefined : listView,
                settling
            ), groupSettings)
            if (searchScoreIndex && hasTextQuery) {
                return rankSessionGroupsBySearchRelevance(grouped, searchScoreIndex)
            }
            return sortPinnedGroupsFirst(grouped, groupSettings)
        },
        [runningSessions, machineFilteredSessions, searchScoreIndex, hasTextQuery, listView, groupSettings, settling]
    )
    // Directory groups whose rows all floated to the pinned sections still
    // render an action-only header so copy-path / new-session-in-directory
    // stay available (no rows to group, but the project itself is live).

    // Based on the same machineFilteredSessions set as `groups` so the machine
    // filter stays consistent.

    const allDirectoryGroups = useMemo(
        () => sortPinnedGroupsFirst(applyGroupDisplayNames(groupSessionsByDirectory(
            machineFilteredSessions.filter((session) => !session.globalPinned),
            listView,
            settling
        ), groupSettings), groupSettings),
        [machineFilteredSessions, listView, groupSettings, settling]
    )
    // Unfiltered project membership for group-wide actions (archive all). A
    // session whose archive is still being confirmed already reads as archived
    // here, so "Archive all" does not ask for it a second time.
    const projectSessionsByKey = useMemo(
        () => new Map(groupSessionsByDirectory(listedSessions, undefined, settling).map((group) => [group.key, group.sessions])),
        [listedSessions, settling]
    )
    const actionOnlyGroups = useMemo(() => {
        if (effectivePinInProgressMode === 'off') {
            return []
        }
        const visibleKeys = new Set(groups.map((group) => group.key))
        return allDirectoryGroups.filter((group) => !visibleKeys.has(group.key))
    }, [groups, allDirectoryGroups, effectivePinInProgressMode])
    // Save explicit folds only, never temporary search expansion or inferred liveness.
    const identity = api?.getReadStateScope?.()
    const foldKey = identity ? `berry.closed-projects.v1:${identity}` : null
    const [foldRevision, setFoldRevision] = useState(0)
    const savedFolds = useMemo(() => readClosedProjects(foldKey), [foldKey, foldRevision])
    const [collapseOverrides, setCollapseOverrides] = useState<Map<string, boolean>>(
        () => new Map()
    )
    const [filterCollapseOverrides, setFilterCollapseOverrides] = useState<Map<string, boolean>>(
        () => new Map()
    )
    // The sections fold like the groups do, and for the same reason: a refresh must not unfold what was folded.
    const sectionsKey = identity ? `berry.closed-sections.v1:${identity}` : null
    const [sectionFoldRevision, setSectionFoldRevision] = useState(0)
    const savedSectionFolds = useMemo(() => readClosedProjects(sectionsKey), [sectionsKey, sectionFoldRevision])
    // A section opened on the way to a row (the click that reveals a running session) is not an opinion to keep.
    const [sectionOverrides, setSectionOverrides] = useState<Map<string, boolean>>(
        () => new Map()
    )
    const isSectionCollapsed = (key: SessionListSectionKey): boolean => {
        if (isFiltering) return false
        return sectionOverrides.get(key) ?? savedSectionFolds.has(key)
    }
    const setSectionCollapsed = (key: SessionListSectionKey, collapsed: boolean, remember: boolean) => {
        // While filtering, every section is held open: a click there is not an opinion about the folded state, and must
        // not overwrite the one that shows again once the search is cleared.
        if (remember && isFiltering) return
        if (remember && sectionsKey) {
            const closed = readClosedProjects(sectionsKey)
            if (collapsed) closed.add(key)
            else closed.delete(key)
            writeClosedProjects(sectionsKey, closed)
            setSectionFoldRevision(n => n + 1)
        }
        setSectionOverrides(prev => {
            const next = new Map(prev)
            next.set(key, collapsed)
            return next
        })
    }
    const autoExpandedSelectedSessionKeyRef = useRef<string | null>(null)
    const previousSelection = useRef(selectedSessionId)
    const groupOverrides = ephemeralFilter ? filterCollapseOverrides : collapseOverrides
    const isGroupCollapsed = (group: SessionGroup): boolean => {
        const override = groupOverrides.get(group.key)
        if (override !== undefined) return override
        // Keep matching groups open by default while filtering. Explicit
        // header clicks use a temporary override for the active filter.
        if (ephemeralFilter) return false
        if (savedFolds.has(group.key)) return true
        // Archived-only would otherwise collapse every group (none has an
        // active session), hiding exactly what was asked for.
        if (listView.status === 'archived') return false
        // Unread-only would otherwise fold unread rows into quiet collapsed groups.
        if (listView.unreadOnly) return false
        const hasSelectedSession = selectedSessionId
            ? group.sessions.some(session => session.id === selectedSessionId)
            : false
        // A row the hub is still answering about stays in sight. From the click on an
        // archive, and for a reopen started anywhere (the row's menu, a toast, the
        // conversation view), the row's group is open: the row is seen turning grey, or
        // spinning, instead of the group folding under the click or hiding the spinner.
        if (group.sessions.some(session => archivingSessionIds.has(session.id) || reopeningSessionIds.has(session.id))) return false
        return !group.hasActiveSession && !group.hasPinnedSession && !hasSelectedSession
    }

    const toggleGroup = (groupKey: string, isCollapsed: boolean) => {
        if (foldKey && !ephemeralFilter) {
            const closed = readClosedProjects(foldKey)
            if (isCollapsed) closed.delete(groupKey)
            else closed.add(groupKey)
            try {
                localStorage.setItem(foldKey, JSON.stringify([...closed]))
                setFoldRevision(n => n + 1)
            } catch { /* in-memory override still works */ }
        }
        const setOverrides = ephemeralFilter ? setFilterCollapseOverrides : setCollapseOverrides
        setOverrides(prev => {
            const next = new Map(prev)
            next.set(groupKey, !isCollapsed)
            return next
        })
    }

    useEffect(() => {
        if (ephemeralFilter) return
        setFilterCollapseOverrides(prev => prev.size === 0 ? prev : new Map())
    }, [ephemeralFilter])

    // Per-group reveal cap for paginated session previews. Absent = the configured
    // preview limit; expand/collapse controls move the cap by one preview-sized batch.
    const [sessionVisibleCounts, setSessionVisibleCounts] = useState<Map<string, number>>(
        () => new Map()
    )

    const getGroupVisibleCount = (group: SessionGroup): number => {
        return sessionVisibleCounts.get(group.key) ?? sessionPreviewLimit
    }

    const showMoreSessions = (group: SessionGroup) => {
        setSessionVisibleCounts(prev => {
            const next = new Map(prev)
            const currentLimit = Math.min(
                prev.get(group.key) ?? sessionPreviewLimit,
                group.sessions.length
            )
            const currentVisibleCount = getVisibleSessionPreview(group.sessions, {
                selectedSessionId,
                limit: currentLimit,
                isUnread: previewIsUnread
            }).length
            next.set(group.key, getNextSessionVisibleCount(
                Math.max(currentLimit, currentVisibleCount),
                sessionPreviewLimit,
                group.sessions.length
            ))
            return next
        })
    }

    const showFewerSessions = (group: SessionGroup) => {
        setSessionVisibleCounts(prev => {
            const next = new Map(prev)
            const current = Math.min(
                prev.get(group.key) ?? sessionPreviewLimit,
                group.sessions.length
            )
            const previous = getPreviousSessionVisibleCount(current, sessionPreviewLimit)
            if (previous <= sessionPreviewLimit) {
                next.delete(group.key)
            } else {
                next.set(group.key, previous)
            }
            return next
        })
    }

    const getVisibleGroupSessions = (group: SessionGroup): SessionSummary[] => {
        return getVisibleSessionPreview(
            group.sessions,
            {
                selectedSessionId,
                limit: getGroupVisibleCount(group),
                isUnread: previewIsUnread
            }
        )
    }

    const renderPinnedSection = ({
        sectionKey,
        titleKey,
        collapsed,
        onToggle,
        pulse,
        count,
        bucketKeys,
    }: {
        sectionKey: string
        titleKey: string
        collapsed: boolean
        onToggle: () => void
        pulse: boolean
        count: number
        bucketKeys: RunningBucketKey[]
    }) => {
        if (count === 0) {
            return null
        }
        return (
            <div key={sectionKey}>
                <div
                    className="group/running flex min-w-0 w-full select-none cursor-pointer items-center gap-2 rounded-lg py-1.5 pl-2 pr-2 transition-colors hover:bg-[var(--app-secondary-bg)]"
                    role="button"
                    tabIndex={0}
                    aria-expanded={!collapsed || isFiltering}
                    onClick={onToggle}
                    onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault()
                            onToggle()
                        }
                    }}
                    title={t(titleKey)}
                >
                    <ChevronIcon className="h-3.5 w-3.5 text-[var(--app-hint)] shrink-0" collapsed={collapsed && !isFiltering} />
                    <span className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                        <LowRatePulseDot
                            pulse={pulse}
                            className="h-1.5 w-1.5 rounded-full bg-[var(--app-badge-success-text)]"
                        />
                    </span>
                    <span className="min-w-0 flex-1 truncate text-sm font-medium">
                        {t(titleKey)}
                    </span>
                    <span className="shrink-0 text-[11px] tabular-nums text-[var(--app-hint)]">
                        ({count})
                    </span>
                </div>
                <CollapsiblePanel open={!collapsed || isFiltering}>
                    <div className="flex flex-col gap-0.5 ml-3 pl-1 py-1">
                        {bucketKeys.map((bucketKey) => {
                            const bucket = RUNNING_BUCKETS.find((b) => b.key === bucketKey)
                            const sessions = runningSessions[bucketKey]
                            if (!bucket || sessions.length === 0) {
                                return null
                            }
                            return (
                                <div key={bucketKey}>
                                    <div className={`flex items-center gap-1 px-1 pt-1 pb-0.5 text-[11px] font-medium ${bucket.colorClass}`}>
                                        <LowRatePulseDot
                                            pulse={bucket.pulse}
                                            className="h-1.5 w-1.5 shrink-0 rounded-full bg-current"
                                        />
                                        {t(bucket.labelKey)} ({sessions.length})
                                    </div>
                                    {sessions.map((s) => (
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
                            )
                        })}
                    </div>
                </CollapsiblePanel>
            </div>
        )
    }

    const renderGroupMenuButton = (group: SessionGroup) => {
        if (group.directory === 'Other') return null
        return (
            <button
                type="button"
                data-testid="group-menu-button"
                aria-haspopup="menu"
                onClick={(event) => {
                    event.stopPropagation()
                    const rect = event.currentTarget.getBoundingClientRect()
                    openGroupMenu(group, { x: rect.left + rect.width / 2, y: rect.bottom }, 'center')
                }}
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[var(--app-hint)] opacity-70 transition-colors hover:bg-[var(--app-secondary-bg)] hover:text-[var(--app-link)] hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]"
                title={t('sessions.group.more')}
                aria-label={t('sessions.group.more')}
            >
                <GroupMoreIcon className="h-3.5 w-3.5" />
            </button>
        )
    }

    const getNewSessionInGroup = (group: SessionGroup) => (
        onNewSessionInDirectory && group.directory !== 'Other'
            ? () => onNewSessionInDirectory({ machineId: group.machineId, directory: group.directory })
            : undefined
    )

    const renderNewSessionInGroupButton = (group: SessionGroup) => {
        const onNew = getNewSessionInGroup(group)
        return onNew ? (
            <button
                type="button"
                onClick={(event) => {
                    event.stopPropagation()
                    onNew()
                }}
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[var(--app-hint)] opacity-70 transition-colors hover:bg-[var(--app-secondary-bg)] hover:text-[var(--app-link)] hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]"
                title={t('sessions.group.new')}
                aria-label={t('sessions.group.new')}
            >
                <PlusIcon className="h-3.5 w-3.5" />
            </button>
        ) : null
    }

    const renderActionOnlyGroupHeader = (group: SessionGroup) => {
        // With multiple machines in the unfiltered view, disambiguate
        // same-named directories by suffixing the machine label.
        const groupTitle = showMachineFilterBar && activeMachineFilter === null
            ? `${group.displayName} · ${resolveMachineLabel(group.machineId)}`
            : group.displayName
        return (
            <div key={group.key} data-session-scroll-anchor>
                <ProjectGroupRow
                    className="group/project sticky top-0 z-10 flex items-center gap-2 bg-[var(--app-bg)] py-1.5 pl-2 pr-2 text-left rounded-lg transition-colors hover:bg-[var(--app-secondary-bg)] min-w-0 w-full select-none"
                    directory={group.directory}
                    displayName={groupTitle}
                    sessions={projectSessionsByKey.get(group.key) ?? group.sessions}
                    api={api}
                    onNewSession={getNewSessionInGroup(group)}
                    onLongPress={(point) => {
                        if (group.directory === 'Other') return
                        openGroupMenu(group, point, 'start')
                    }}
                >
                    <span className="font-medium text-sm truncate flex-1">
                        {groupTitle}
                    </span>
                    {renderGroupMenuButton(group)}
                    <CopyPathButton path={group.directory} className="opacity-0 group-hover/project:opacity-100 transition-opacity duration-150" />
                    {renderNewSessionInGroupButton(group)}
                </ProjectGroupRow>
            </div>
        )
    }

    return useSessionListRender({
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
    })
}
