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
import { ArchiveSessionDialog, ChevronDownIcon, DeleteSessionDialog, ForkPreviewDialog, LinkPrDialog, RenameSessionDialog, ScopeContentIcon, ScopeMetadataIcon, SearchIcon, SessionDateRangePicker, SessionExportDialog, XIcon } from './SessionListHelpers'
import type { SessionSearchMode } from './SessionListHelpers'

export function SessionListSearch(props: {
    searchRef?: (node: HTMLDivElement | null) => void
    value: string
    onChange: (value: string) => void
    customStart?: string
    customEnd?: string
    sessionActivityDates?: ReadonlySet<string>
    onDateRangeChange?: (start: string, end: string) => void
    expanded: boolean
    onExpandedChange: (expanded: boolean) => void
    showDateFilter?: boolean
    searchMode?: 'metadata' | 'content'
    onSearchModeChange?: (mode: 'metadata' | 'content') => void
    searchMatchMode?: SessionSearchMode
    onSearchMatchModeChange?: (mode: SessionSearchMode) => void
    /** Minimum width of icon + clear. Query text may shrink; these may not. */
    chromeMinPx?: number
    /**
     * Caps the collapsed query group so machine menu + More stay in the row.
     * The 9rem chip is a ceiling, not a reservation (#2040).
     */
    maxWidthPx?: number
}) {
    const { t } = useTranslation()

    const [searchMatchModeOpen, setSearchMatchModeOpen] = useState(false)

    const inputRef = useRef<HTMLInputElement>(null)
    const collapsedButtonRef = useRef<HTMLButtonElement>(null)
    const scopeButtonRef = useRef<HTMLButtonElement>(null)
    const scopeFue = useFue('session-list-search-scope')

    const [datePickerOpen, setDatePickerOpen] = useState(false)
    const dateButtonRef = useRef<HTMLButtonElement>(null)
    const hasDateFilter = props.customStart !== undefined
        && props.customEnd !== undefined
        && props.sessionActivityDates !== undefined
        && props.onDateRangeChange !== undefined
    const hasDateRange = hasDateFilter && Boolean(props.customStart && props.customEnd)
    const showDateFilter = props.showDateFilter !== false && hasDateFilter

    useEffect(() => {
        if (props.expanded) {
            inputRef.current?.focus()
        } else {
            setDatePickerOpen(false)
            setSearchMatchModeOpen(false)
        }
    }, [props.expanded])

    const returnDateFocus = () => {
        if (props.expanded) {
            inputRef.current?.focus()
            return
        }
        dateButtonRef.current?.focus()
    }

    const renderDateButton = (variant: 'standalone' | 'embedded') => (
        <div className={cn('shrink-0', variant === 'embedded' && 'flex items-stretch')}>
            <button
                ref={dateButtonRef}
                type="button"
                data-testid={variant === 'embedded'
                    ? 'session-list-search-date-embedded'
                    : 'session-list-search-date-standalone'}
                data-toolbar-chrome=""
                onClick={() => setDatePickerOpen(open => !open)}
                className={cn(
                    'relative flex shrink-0 items-center justify-center transition-colors',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] focus-visible:ring-inset',
                    variant === 'standalone'
                        ? cn(
                            'min-h-[48px] min-w-[48px] rounded-full p-2',
                            'hover:bg-[var(--app-subtle-bg)]',
                            hasDateRange ? 'text-[var(--app-link)]' : 'text-[var(--app-hint)] hover:text-[var(--app-fg)]'
                        )
                        : cn(
                            'session-list-search-date-embedded min-h-[48px] min-w-[48px] border-l border-[var(--app-border)]',
                            'hover:bg-[var(--app-subtle-bg)]',
                            hasDateRange ? 'text-[var(--app-link)]' : 'text-[var(--app-hint)] hover:text-[var(--app-fg)]'
                        )
                )}
                title={hasDateRange
                    ? props.customStart + ' - ' + props.customEnd
                    : t('sessions.timeFilter.label')}
                aria-label={hasDateRange
                    ? t('sessions.timeFilter.label') + ': ' + props.customStart + ' - ' + props.customEnd
                    : t('sessions.timeFilter.label')}
                aria-expanded={datePickerOpen}
            >
                <CalendarIcon className="h-5 w-5 shrink-0" />
                {hasDateRange ? (
                    <span
                        className={cn(
                            'absolute h-1.5 w-1.5 rounded-full bg-[var(--app-link)]',
                            variant === 'standalone' ? 'right-1 top-1' : 'right-1.5 top-1.5'
                        )}
                        aria-hidden="true"
                    />
                ) : null}
            </button>
        </div>
    )

    const datePicker = datePickerOpen ? (
        <>
            <button
                type="button"
                aria-label={t('sessions.timeFilter.close')}
                className="fixed inset-0 z-20 cursor-default"
                onClick={() => {
                    setDatePickerOpen(false)
                    returnDateFocus()
                }}
            />
            <Suspense fallback={null}>
                <SessionDateRangePicker
                    start={props.customStart!}
                    end={props.customEnd!}
                    sessionActivityDates={props.sessionActivityDates!}
                    onChange={props.onDateRangeChange!}
                    onClear={() => {
                        props.onDateRangeChange!('', '')
                        returnDateFocus()
                    }}
                    onClose={() => {
                        setDatePickerOpen(false)
                        returnDateFocus()
                    }}
                    align={props.expanded ? 'right' : 'left'}
                />
            </Suspense>
        </>
    ) : null

    const searchMode = props.searchMode ?? 'metadata'
    const searchMatchMode = props.searchMatchMode ?? 'default'
    const canSearchContent = Boolean(props.onSearchModeChange)
    const canChangeSearchMatchMode = Boolean(props.onSearchMatchModeChange)
    const searchLabel = searchMode === 'content'
        ? t('sessions.search.content.placeholder')
        : t('sessions.search.open')

    // Metadata/content scope is a two-state toggle; include/exclude is an
    // orthogonal metadata-search control and is hidden while searching content.
    const otherSearchMode = searchMode === 'content' ? 'metadata' : 'content'
    const scopeHint = t('sessions.search.scope.' + searchMode + '.description')
        + '. '
        + t('sessions.search.scope.switch', {
            scope: t('sessions.search.scope.' + otherSearchMode + '.name'),
        })
    const ScopeIcon = searchMode === 'content' ? ScopeContentIcon : ScopeMetadataIcon

    const renderSearchScope = () => canSearchContent ? (
        <>
            <button
                ref={scopeButtonRef}
                type="button"
                data-testid="session-list-search-scope"
                data-search-scope={searchMode}
                onClick={() => {
                    scopeFue.engage()
                    props.onSearchModeChange?.(otherSearchMode)
                }}
                // Hit target matches the clear endcap so the scope is as tappable
                // as the action beside it (tiann/hapi#2081).
                className={cn(
                    'session-list-search-scope relative flex min-h-[48px] min-w-[48px] shrink-0 items-center justify-center',
                    'border-r border-[var(--app-border)] transition-colors',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] focus-visible:ring-inset',
                    searchMode === 'content'
                        ? 'bg-[var(--app-subtle-bg)] text-[var(--app-link)] hover:bg-[var(--app-secondary-bg)]'
                        : 'text-[var(--app-hint)] hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]'
                )}
                title={scopeHint}
                aria-label={scopeHint}
            >
                <ScopeIcon className="h-5 w-5 shrink-0" />
                {scopeFue.status !== 'acknowledged' ? (
                    <FueDot
                        pulsing={scopeFue.status === 'unseen'}
                        ariaLabel={t('fue.newFeatureDot')}
                    />
                ) : null}
            </button>
            {scopeFue.status === 'engaging' ? (
                <FueCallout
                    title={t('sessions.search.scope.fueTitle')}
                    body={t('sessions.search.scope.fueBody')}
                    onDismiss={scopeFue.dismiss}
                    dismissLabel={t('fue.gotIt')}
                    closeAriaLabel={t('fue.closeAriaLabel')}
                    anchorRef={scopeButtonRef}
                />
            ) : null}
        </>
    ) : null

    const renderSearchMatchMode = () => canChangeSearchMatchMode && searchMode === 'metadata' ? (
        <div className="relative shrink-0">
            <button
                type="button"
                aria-label={t('sessions.search.scope.toggle')}
                aria-expanded={searchMatchModeOpen}
                onClick={() => setSearchMatchModeOpen(open => !open)}
                className="flex h-full w-auto items-center gap-0.5 border-r border-[var(--app-border)] px-1.5 text-xs leading-none text-[var(--app-hint)] transition-colors hover:text-[var(--app-fg)]"
            >
                <span className="shrink-0 whitespace-nowrap leading-none">
                    {t(`sessions.search.scope.${searchMatchMode}`)}
                </span>
                <ChevronDownIcon className={cn(
                    'h-3.5 w-3.5 shrink-0 transition-transform duration-200',
                    searchMatchModeOpen && 'rotate-180'
                )} />
            </button>
            {searchMatchModeOpen ? (
                <div className="absolute left-0 top-full z-30 mt-1 flex w-max min-w-full flex-col gap-0.5 overflow-hidden rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] p-0.5 shadow-lg">
                    {(['default', 'exclude'] as const).map(mode => (
                        <button
                            key={mode}
                            type="button"
                            aria-pressed={searchMatchMode === mode}
                            onClick={() => {
                                props.onSearchMatchModeChange?.(mode)
                                setSearchMatchModeOpen(false)
                                inputRef.current?.focus()
                            }}
                            className={cn(
                                'flex min-h-8 w-full items-center justify-center whitespace-nowrap rounded-md px-2 py-0.5 text-center text-sm leading-none transition-colors',
                                searchMatchMode === mode
                                    ? 'bg-[var(--app-subtle-bg)] text-[var(--app-fg)]'
                                    : 'text-[var(--app-hint)] hover:text-[var(--app-fg)]'
                            )}
                        >
                            {t(`sessions.search.scope.${mode}`)}
                        </button>
                    ))}
                </div>
            ) : null}
        </div>
    ) : null

    if (!props.expanded) {
        const hasTextQuery = props.value.length > 0
        const collapsedLabel = hasTextQuery ? searchLabel + ': ' + props.value : searchLabel
        // Idle: shrink-0 so the icon does not crush under neighbors (#2039).
        // Active query: maxWidth reserves machine menu + More before the 9rem
        // chip can take ~240px and shove More off a 320px / 130% row (#2040).
        const chromeFloor = hasTextQuery && props.chromeMinPx && props.chromeMinPx > 0
            ? props.chromeMinPx
            : 0
        const reservedCap = hasTextQuery && props.maxWidthPx && props.maxWidthPx > 0
            ? Math.max(props.maxWidthPx, chromeFloor)
            : 0
        return (
            <div
                ref={props.searchRef}
                data-testid="session-list-search"
                data-expanded="false"
                style={chromeFloor > 0 || reservedCap > 0
                    ? {
                        ...(chromeFloor > 0 ? { minWidth: chromeFloor } : {}),
                        ...(reservedCap > 0 ? { maxWidth: reservedCap } : {}),
                    }
                    : undefined}
                className={cn(
                    'relative flex max-w-full flex-nowrap items-center gap-1',
                    // Query text shrinks. minWidth is the icon/clear floor
                    // so a flex-1 actions box cannot crush those hit targets.
                    hasTextQuery ? 'min-w-0 max-w-full shrink' : 'shrink-0'
                )}
            >
                <div className={cn(
                    'relative flex min-w-0 items-center rounded-full transition-colors',
                    hasTextQuery
                        // Keep the query and its clear action inside the same compact chip.
                        // Cap stays modest so [chip][⋯] fits a 320px phone (#2039 Major).
                        ? 'max-w-[9rem] bg-[var(--app-chat-user-chip-bg)] text-[var(--app-chat-user-chip-fg)]'
                        : 'shrink-0'
                )}>
                    <button
                        ref={collapsedButtonRef}
                        type="button"
                        onClick={() => props.onExpandedChange(true)}
                        className={cn(
                            'relative flex min-h-[40px] items-center gap-1 transition-colors',
                            hasTextQuery
                                ? 'min-w-0 flex-1 rounded-l-full bg-[var(--app-chat-user-chip-bg)] px-2 py-1 text-[var(--app-chat-user-chip-fg)] hover:opacity-90'
                                : 'min-w-[40px] shrink-0 rounded-full p-2 text-[var(--app-hint)] hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]'
                        )}
                        title={collapsedLabel}
                        aria-label={collapsedLabel}
                    >
                        <span
                            data-toolbar-chrome=""
                            data-search-scope={hasTextQuery ? searchMode : undefined}
                            className="inline-flex shrink-0"
                        >
                            {/*
                              * The applying chip keeps the scope glyph so a content-scoped
                              * query stays readable once the field collapses. Idle (no
                              * query) stays a magnifier: there is no scope in effect yet,
                              * and this is also the button that opens search.
                              */}
                            {hasTextQuery && searchMode === 'content'
                                ? <ScopeContentIcon className="h-5 w-5 shrink-0" />
                                : <SearchIcon className="h-5 w-5 shrink-0" />}
                        </span>
                        {hasTextQuery ? (
                            <span className="min-w-0 truncate text-xs font-medium">{props.value}</span>
                        ) : null}
                    </button>
                    {hasTextQuery ? (
                        <button
                            type="button"
                            onClick={() => {
                                props.onChange('')
                                collapsedButtonRef.current?.focus()
                            }}
                            data-toolbar-chrome=""
                            className="flex h-10 w-10 min-h-[40px] min-w-[40px] shrink-0 items-center justify-center rounded-r-full bg-[var(--app-chat-user-chip-action-bg)] text-[var(--app-chat-user-chip-action-fg)] transition-colors hover:text-[var(--app-chat-user-chip-action-hover-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] focus-visible:ring-inset"
                            title={t('sessions.search.clear')}
                            aria-label={t('sessions.search.clear')}
                        >
                            <XIcon className="h-4 w-4" />
                        </button>
                    ) : null}
                </div>

                {showDateFilter ? renderDateButton('standalone') : null}
                {showDateFilter ? datePicker : null}

            </div>
        )
    }

    return (
        <div
            ref={props.searchRef}
            data-testid="session-list-search"
            data-expanded="true"
            className="relative min-w-0 flex-1"
            onBlur={(event) => {
                const related = event.relatedTarget as Element | null
                // The scope FueCallout portals to document.body, so it's
                // never a DOM descendant of this container — without this
                // check, focusing its "Got it" button reads as focus leaving
                // and collapses the search bar out from under it.
                if (related?.closest('[data-fue-callout]')) return
                if (!event.currentTarget.contains(related as Node | null)) {
                    props.onExpandedChange(false)
                }
            }}
        >
            <div className="relative flex min-h-12 min-w-0 items-stretch rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] transition-colors focus-within:border-[var(--app-link)]">
                <div className="pointer-events-none flex shrink-0 items-center pl-2 text-[var(--app-hint)]">
                    <SearchIcon className="h-5 w-5" />
                </div>
                {renderSearchScope()}
                {renderSearchMatchMode()}
                <input
                    ref={inputRef}
                    type="search"
                    value={props.value}
                    onChange={(event) => props.onChange(event.target.value)}
                    placeholder={searchMode === 'content'
                        ? t('sessions.search.content.placeholder')
                        : t('sessions.search.placeholder')}
                    aria-label={searchLabel}
                    title={searchLabel}
                    className="min-w-0 flex-1 appearance-none bg-transparent px-2 py-1.5 text-sm text-[var(--app-fg)] outline-none placeholder:text-[var(--app-hint)] [text-overflow:ellipsis] [&::-webkit-search-cancel-button]:hidden [&::-webkit-search-decoration]:hidden"
                />

                {showDateFilter ? renderDateButton('embedded') : null}

                {props.value ? (
                    <button
                        type="button"
                        onClick={() => {
                            props.onChange('')
                            inputRef.current?.focus()
                        }}
                        className="session-list-search-clear-endcap flex min-h-[48px] min-w-[48px] shrink-0 items-center justify-center border-l border-[var(--app-border)] bg-[var(--app-subtle-bg)] text-[var(--app-hint)] transition-colors hover:bg-[var(--app-secondary-bg)] hover:text-[var(--app-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] focus-visible:ring-inset"
                        title={t('sessions.search.clear')}
                        aria-label={t('sessions.search.clear')}
                    >
                        <XIcon className="h-5 w-5" />
                    </button>
                ) : null}
            </div>

            {showDateFilter ? datePicker : null}

        </div>
    )
}

// A row with an open menu or dialog holds its collapsed panel mounted.
export const CollapsiblePanelHoldContext = createContext<((held: boolean) => void) | null>(null)
export const CollapsiblePanelOpenContext = createContext(true)

export type QuickUnpinFocusTarget = { sessionId: string; pending: boolean }
export const QuickUnpinFocusContext = createContext<{ current: QuickUnpinFocusTarget | null } | null>(null)
export const QUICK_ACTION_BUTTON_CLASS_NAME = 'flex h-7 w-7 items-center justify-center rounded-md text-[var(--app-hint)] transition-colors hover:bg-[var(--app-bg)] hover:text-[var(--app-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] disabled:cursor-wait'

// Collapsed rows unmount after the close transition; mounted-but-hidden rows
// would otherwise re-render on every session or machine update.
export function CollapsiblePanel(props: { open: boolean; children: ReactNode }) {
    const [settled, setSettled] = useState(!props.open)
    const [holds, setHolds] = useState(0)
    const hold = useCallback((held: boolean) => setHolds((count) => count + (held ? 1 : -1)), [])
    if (props.open && settled) {
        setSettled(false)
    }
    return (
        <div
            className="collapsible-panel"
            data-open={props.open || undefined}
            onTransitionEnd={(event) => {
                if (!props.open && event.target === event.currentTarget) {
                    setSettled(true)
                }
            }}
        >
            <div className="collapsible-inner">
                <CollapsiblePanelOpenContext.Provider value={props.open}>
                    <CollapsiblePanelHoldContext.Provider value={hold}>
                        {!settled || holds > 0 ? props.children : null}
                    </CollapsiblePanelHoldContext.Provider>
                </CollapsiblePanelOpenContext.Provider>
            </div>
        </div>
    )
}

export type SessionItemProps = {
    onRequestDelete: (session: SessionSummary) => void
    session: SessionSummary
    onSelect: (sessionId: string, targetMessageId?: string, targetMessageQuery?: string, pendingRequestId?: string) => void
    showPath?: boolean
    api: ApiClient | null
    features: FeaturesResponse | null
    prNowMs: number
    titleSuggestionAvailable?: boolean
    selected?: boolean
    showDetailedStatus?: boolean
    inRunningSection?: boolean
    projectLabel?: string
    machineLabel?: string
    contentSnippet?: string
    contentSearchTruncated?: boolean
    targetMessageId?: string
    targetMessageQuery?: string
    lastSeenVersion: number
    /** Stopped rows show the stop time they are ordered by (Active first). */
    showStoppedTime?: boolean
    /** A resume of this session is in flight (from anywhere): the row shows a green spinner and starts no second one. */
    restoring?: boolean
    /** The last session opened from the list, with no session open now: the row keeps the pressed highlight. */
    lastOpened?: boolean
}

export function shallowEqualExcept<T extends object>(previous: T, next: T, ignored: keyof T): boolean {
    if (previous === next) return true
    const keys = Object.keys(previous) as Array<keyof T>
    return keys.length === Object.keys(next).length
        && keys.every(key => Object.hasOwn(next, key)
            && (key === ignored || Object.is(previous[key], next[key])))
}

export const SessionItem = memo(function SessionItem(props: SessionItemProps) {
    const { t } = useTranslation()
    const addToast = useAddToast()
    const {
        session: s,
        onSelect,
        showPath = true,
        api,
        features,
        prNowMs,
        titleSuggestionAvailable = false,
        selected = false,
        showDetailedStatus = false,
        inRunningSection = false,
        projectLabel,
        machineLabel,
        contentSnippet,
        contentSearchTruncated,
        targetMessageId,
        targetMessageQuery,
        lastSeenVersion,
        showStoppedTime = false,
        restoring = false,
        lastOpened = false
    } = props
    const { haptic } = usePlatform()
    const queryClient = useQueryClient()
    const [menuOpen, setMenuOpen] = useState(false)
    const [menuAnchorPoint, setMenuAnchorPoint] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
    const [renameOpen, setRenameOpen] = useState(false)
    const [linkPrOpen, setLinkPrOpen] = useState(false)
    const [exportOpen, setExportOpen] = useState(false)
    const [archiveOpen, setArchiveOpen] = useState(false)
    const githubPrAwarenessEnabled = Boolean(features?.githubPrAwareness.enabled)
    const prChipDisplay = features?.prChipDisplay
    const forkFlow = useForkFlow({
        session: s,
        api: api!,
        onForked: (childSessionId: any) => onSelect(childSessionId)
    })
    const forkFlowOpen = forkFlow.flowOpen
    const pendingRequestPressedRef = useRef(false)
    const rowRef = useRef<HTMLDivElement>(null)
    const rowButtonRef = useRef<HTMLButtonElement>(null)
    // Full-card press highlight while the finger/mouse is down (the Android
    // row's press wash): engages as soon as the pointer lands, clears on
    // release, cancel or when a long press opens its menu.
    const [pressed, setPressed] = useState(false)
    const quickUnpinFocusRef = useContext(QuickUnpinFocusContext)
    const panelOpen = useContext(CollapsiblePanelOpenContext)
    const {
        status: cursorChatStoreStatus,
        isApplicable: cursorChatStoreApplicable,
        error: cursorChatStoreError,
        isLoading: cursorChatStoreLoading,
    } = useCursorChatStoreStatus({
        api,
        session: s,
        enabled: menuOpen
    })
    const cursorReopenGate = resolveCursorReopenGate({
        applicable: cursorChatStoreApplicable,
        onDisk: cursorChatStoreStatus?.onDisk,
        error: cursorChatStoreError,
        isLoading: cursorChatStoreLoading,
    })
    const cursorReopenDisabledReason = cursorReopenGate.disabledReason === 'missing'
        ? t('session.action.reopenCursorMissing')
        : cursorReopenGate.disabledReason === 'checking'
            ? t('session.action.reopenCursorChecking')
            : undefined
    const cursorReopenUnverifiedHint = cursorReopenGate.probeUnverified
        ? t('session.action.reopenCursorUnverified')
        : undefined

    // The same question the session's own page asks, on the row's own menu: restarting one session was reachable only
    // from the detail page, so a list of them had no way to move one onto the new build (2026-12-11 audit, C16).
    const restart = useSessionRestart(api ?? null, s.id)
    const { archiveSession, reopenSession, renameSession, upsertExternalRef, removePrimaryExternalRef, suggestSessionTitle, updateSessionSummary, setPinMode, isPending } = useSessionActions(
        api,
        s.id,
        s.metadata?.flavor ?? null
    )
    // A bot lives in its home chat: archiving that conversation archives the bot too, so it is never the one-click archive and the confirmation names the bot.
    const botHomeChat = useBotHomeChatGuard(api, s.id)
    const holdPanel = useContext(CollapsiblePanelHoldContext)
    const overlayOpen = menuOpen || renameOpen || linkPrOpen || exportOpen || archiveOpen || forkFlowOpen || restart.stage !== 'idle'
    useEffect(() => {
        if (!overlayOpen || !holdPanel) return
        holdPanel(true)
        return () => holdPanel(false)
    }, [overlayOpen, holdPanel])
    useEffect(() => {
        if (overlayOpen) setPressed(false)
    }, [overlayOpen])

    const handleSetPinMode = async (mode: 'none' | 'project' | 'global') => {
        try {
            await setPinMode(mode)
        } catch (error) {
            addToast({
                title: t('session.action.pinFailed'),
                body: error instanceof Error ? error.message : t('dialog.error.default'),
                sessionId: s.id,
                url: `/sessions/${s.id}`
            })
        }
    }

    // A reopen runs keyed in the mutation cache (the spinner reads it), and its
    // failure is reported to the app's failure dialog by the mutation itself,
    // not here: this row need not be mounted when the hub answers.
    const handleReopen = async () => {
        if (restoring || isSessionReopening(queryClient, s.id)) return
        try {
            const result = await reopenSession()
            // resumeSession may merge the row into a freshly-spawned sessionId.
            // Follow it so the operator lands on the live session.
            if (result.sessionId && result.sessionId !== s.id) {
                retargetSharePendingTransfer(s.id, result.sessionId)
                const { transferComposerDraftThenNavigate } = await import('@/lib/composer-draft-transfer')
                await transferComposerDraftThenNavigate(
                    s.id,
                    result.sessionId,
                    () => onSelect(result.sessionId),
                )
            }
        } catch {
            // Reported by the mutation (useSessionActions).
        }
    }

    const quickUnpinPending = useIsMutating({
        mutationKey: sessionPinMutationKey(s.id),
        exact: true,
        predicate: (mutation) => mutation.state.variables === 'none',
    }) > 0
    const isPinned = Boolean(s.pinned || s.globalPinned)
    // The row can lose its pinned flags before the unpin request settles;
    // keep the spinner until it does.
    const showQuickUnpin = quickUnpinPending || (isPinned && !restoring)
    const handleQuickUnpin = async (event: MouseEvent<HTMLButtonElement>) => {
        const hadFocus = rowRef.current?.contains(document.activeElement) ?? false
        if (event.detail === 0 && hadFocus && quickUnpinFocusRef) {
            quickUnpinFocusRef.current = { sessionId: s.id, pending: true }
            // Keep focus on the row button before disabling or removing the
            // unpin button drops focus to document.body.
            rowButtonRef.current?.focus({ preventScroll: true })
        }
        try {
            await setPinMode('none')
        } catch (error) {
            if (quickUnpinFocusRef?.current?.sessionId === s.id) {
                quickUnpinFocusRef.current = null
            }
            addToast({
                title: t('session.action.pinFailed'),
                body: error instanceof Error ? error.message : t('dialog.error.default'),
                sessionId: s.id,
                url: `/sessions/${s.id}`
            })
        } finally {
            if (quickUnpinFocusRef?.current?.sessionId === s.id) {
                quickUnpinFocusRef.current.pending = false
            }
        }
    }

    useLayoutEffect(() => {
        const target = quickUnpinFocusRef?.current
        if (!target || target.sessionId !== s.id) return
        const activeEl = document.activeElement
        const activeRowId = activeEl instanceof Element
            ? activeEl.closest('[data-session-row-id]')?.getAttribute('data-session-row-id')
            : null
        if (activeEl && activeEl !== document.body && activeRowId !== s.id) {
            quickUnpinFocusRef.current = null
            return
        }
        if (!panelOpen || rowRef.current?.closest('.collapsible-panel:not([data-open])')) {
            return
        }
        if (activeEl !== rowButtonRef.current) {
            rowButtonRef.current?.focus({ preventScroll: true })
        }
    }, [s.id, isPinned, quickUnpinPending, quickUnpinFocusRef, panelOpen])

    // Hover archive: an idle session archives in one click with a Reopen toast;
    // one that is replying, waiting on approval or running background work
    // still goes through the confirmation, since archiving stops its agent.
    // Read from the shared mutation cache, not row state: the row remounts when
    // an archived session moves between sections (e.g. out of Active), and the
    // spinner must survive that until the request settles.
    const quickArchivePending = useIsMutating({ mutationKey: sessionArchiveMutationKey(s.id), exact: true }) > 0
    const archiveNeedsConfirmation = s.thinking || s.pendingRequestsCount > 0 || (s.backgroundTaskCount ?? 0) > 0 || botHomeChat.bot !== undefined
    // The row can turn inactive before the archive request settles (the hub
    // still confirms cleanup); keep the spinner until it does.
    const canArchive = s.active || isLiveLifecycleState(s.metadata?.lifecycleState)
    const showQuickArchive = s.active || quickArchivePending
    const quickActionCount = (showQuickUnpin ? 1 : 0) + (showQuickArchive ? 1 : 0)
    const hasQuickAction = quickActionCount > 0
    const handleQuickArchive = async () => {
        if (archiveNeedsConfirmation) {
            setArchiveOpen(true)
            return
        }
        try {
            await archiveSession()
            addToast({
                title: t('session.archived.title'),
                body: getSessionTitle(s),
                sessionId: s.id,
                url: `/sessions/${s.id}`,
                action: {
                    label: t('session.action.reopen'),
                    onClick: () => void handleReopen()
                }
            })
        } catch {
            // The row already looked archived; the mutation reports the failure
            // to the dialog host and refetches the row (useSessionActions).
        }
    }

    const supportsCurrentFork = s.active && s.metadata?.flavor === 'codex'
        && s.metadata?.conversationHistory?.forkCurrent === true
    const supportsArchivedFork = !s.active && s.metadata?.flavor === 'codex'
        && s.metadata?.lifecycleState === 'archived'
        && Boolean(s.metadata.agentSessionId && s.metadata.machineId)
    const supportsCompletedFork = s.metadata?.conversationHistory?.forkLatestCompleted === true
    const forkDisabledReason = supportsCurrentFork && s.thinking && !supportsCompletedFork ? t(s.metadata?.conversationHistory?.forkLatestCompleted === false ? 'session.action.forkNoCompleted' : 'session.action.forkRunning') : undefined

    const longPressHandlers = useLongPress({
        onLongPress: (point) => {
            haptic.impact('medium')
            setMenuAnchorPoint(point)
            setMenuOpen(true)
        },
        onClick: () => {
            setPressed(false)
            if (!menuOpen) {
                const pendingRequestId = pendingRequestPressedRef.current
                    ? s.pendingRequests?.[0]?.id
                    : undefined
                pendingRequestPressedRef.current = false
                if (pendingRequestId) {
                    onSelect(s.id, undefined, undefined, pendingRequestId)
                } else {
                    onSelect(s.id, targetMessageId, targetMessageQuery)
                }
            }
        },
        threshold: 500
    })

    const handleRowKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
        if (event.target !== event.currentTarget || !selected) return
        const pendingRequestId = s.pendingRequests?.[0]?.id
        if (!pendingRequestId || (event.key !== 'Enter' && event.key !== ' ')) return
        event.preventDefault()
        onSelect(s.id, undefined, undefined, pendingRequestId)
    }
    const sessionName = getSessionTitle(s)
    const primaryPrRef = getPrimaryGithubPrRef(s.metadata?.externalRefs)
    const linkedPr = useMemo(() => {
        if (!githubPrAwarenessEnabled || !primaryPrRef) return null
        const profile = prChipDisplay ?? DEFAULT_PR_CHIP_DISPLAY
        const display = resolveGithubPrChipDisplay(primaryPrRef, profile, prNowMs)
        const parts = formatGithubPrChipDetailParts(primaryPrRef, display, t)
        return {
            glyph: parts.glyph,
            detail: parts.detail,
            href: primaryPrRef.url
        }
    }, [githubPrAwarenessEnabled, primaryPrRef, prChipDisplay, prNowMs, t])
    const attention = useMemo(
        () => showDetailedStatus
            ? classifySessionAttention(s, {
                selected,
                lastSeenAt: getSessionLastSeenAt(s.id),
                manualUnreadAt: getSessionManualUnreadAt(s.id, s.readState)
            })
            : null,
        [s, selected, showDetailedStatus, lastSeenVersion]
    )
    const hasScheduleTooltip = showDetailedStatus && s.futureScheduledMessageCount > 0
    const hasTaskTooltip = showDetailedStatus && s.activeTaskCount > 0
    const { attentionId, scheduleId, taskId, describedBy } = useSessionRowTooltipIds(
        Boolean(attention),
        hasScheduleTooltip,
        hasTaskTooltip
    )
    return (
        <>
            <div
                ref={rowRef}
                className="session-list-row relative flex w-full items-start rounded-lg transition-colors"
                data-session-row-id={s.id}
                data-quick-action-count={quickActionCount > 0 ? quickActionCount : undefined}
                data-quick-action-pending={quickArchivePending || quickUnpinPending ? '' : undefined}
                data-archive-pending={quickArchivePending ? '' : undefined}
                data-reopening={restoring ? '' : undefined}
            >
                <button
                    ref={rowButtonRef}
                    type="button"
                    {...longPressHandlers}
                    onKeyDown={handleRowKeyDown}
                    onPointerDownCapture={(event) => {
                        pendingRequestPressedRef.current = event.target instanceof Element
                            && event.target.closest('[data-session-pending-request-id]') !== null
                    }}
                    onPointerDown={(event) => {
                        if (event.pointerType === 'mouse' && event.button !== 0) return
                        setPressed(true)
                    }}
                    onPointerUp={() => setPressed(false)}
                    onPointerCancel={() => setPressed(false)}
                    onPointerLeave={() => setPressed(false)}
                    data-session-scroll-anchor
                    data-pressed={pressed ? 'true' : undefined}
                    data-last-opened={lastOpened && !selected ? 'true' : undefined}
                    className="session-list-item group/session-row flex min-w-0 flex-1 flex-col gap-1 py-2 pl-2.5 pr-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] select-none rounded-lg"
                    style={{ WebkitTouchCallout: 'none' }}
                    aria-current={selected ? 'page' : undefined}
                    aria-describedby={describedBy}
                >
                    <SessionRowSummary
                        session={s}
                        showPath={showPath}
                        showDetailedStatus={showDetailedStatus}
                        selected={selected}
                        nestedTooltips
                        attentionTooltipId={attentionId}
                        lastSeenVersion={lastSeenVersion}
                        scheduleTooltipId={scheduleId}
                        taskTooltipId={taskId}
                        githubPrAwarenessEnabled={githubPrAwarenessEnabled}
                        prChipDisplay={prChipDisplay}
                        prChipInteractive={githubPrAwarenessEnabled && Boolean(primaryPrRef)}
                        prNowMs={prNowMs}
                        inRunningSection={inRunningSection}
                        projectLabel={projectLabel}
                        machineLabel={machineLabel}
                        contentSnippet={contentSnippet}
                        contentSearchTruncated={contentSearchTruncated}
                        trailingClassName={hasQuickAction ? 'session-row-trailing' : undefined}
                        showStoppedTime={showStoppedTime}
                        restoring={restoring}
                    />
                </button>
                {hasQuickAction ? (
                    <div className="session-row-quick-action absolute right-1 top-1.5 items-center gap-0.5">
                        {showQuickUnpin ? (
                            <button
                                type="button"
                                className={QUICK_ACTION_BUTTON_CLASS_NAME}
                                aria-label={t('session.action.unpin')}
                                title={t('session.action.unpin')}
                                disabled={quickUnpinPending}
                                onClick={(event) => void handleQuickUnpin(event)}
                            >
                                {quickUnpinPending
                                    ? <LoaderIcon className="h-4 w-4 animate-spin" />
                                    : <PinOffIcon className="h-4 w-4" />}
                            </button>
                        ) : null}
                        {showQuickArchive ? (
                            <button
                                type="button"
                                className={QUICK_ACTION_BUTTON_CLASS_NAME}
                                aria-label={t('session.action.archive')}
                                title={t('session.action.archive')}
                                disabled={quickArchivePending}
                                onClick={() => void handleQuickArchive()}
                            >
                                {quickArchivePending
                                    ? <LoaderIcon className="h-4 w-4 animate-spin" />
                                    : <ArchiveIcon className="h-4 w-4" />}
                            </button>
                        ) : null}
                    </div>
                ) : null}
            </div>

            <SessionActionMenu
                isOpen={menuOpen}
                onClose={() => setMenuOpen(false)}
                sessionId={s.id}
                sessionTitle={sessionName}
                sessionActive={s.active}
                canArchive={canArchive}
                sessionPinned={Boolean(s.pinned)}
                sessionGlobalPinned={Boolean(s.globalPinned)}
                onSetPinMode={(mode) => void handleSetPinMode(mode)}
                onRename={() => setRenameOpen(true)}
                onLinkPr={githubPrAwarenessEnabled ? () => setLinkPrOpen(true) : undefined}
                linkedPr={linkedPr}
                onExport={() => setExportOpen(true)}
                readTarget={s}
                onForkSession={api && ((supportsCurrentFork && (!s.thinking || supportsCompletedFork)) || supportsArchivedFork)
                    ? () => forkFlow.openFork()
                    : undefined}
                forkDisabledReason={forkDisabledReason}
                onArchive={() => setArchiveOpen(true)}
                onRestartSession={s.active && api ? restart.ask : undefined}
                restartDisabledReason={restart.stage === 'starting' ? t('dialog.sessionRestart.confirming') : undefined}
                // Reopening a session whose archive is still being confirmed
                // races the hub (it refuses with "in progress"); the row already
                // reads as archived, so Reopen waits for the request to settle.
                onReopen={cursorReopenDisabledReason || quickArchivePending || restoring ? undefined : () => void handleReopen()}
                reopenDisabledReason={restoring
                    ? t('session.restoring')
                    : quickArchivePending
                        ? t('dialog.archive.confirming')
                        : cursorReopenDisabledReason}
                reopenHint={cursorReopenUnverifiedHint}
                onDelete={() => props.onRequestDelete(s)}
                anchorPoint={menuAnchorPoint}
            />

            <RestartSessionDialog
                restart={restart}
                sessionId={s.id}
                sessionName={sessionName}
                machineId={s.metadata?.machineId}
                machineName={machineLabel}
            />

            {forkFlow.preview ? (
                <Suspense fallback={null}>
                    <ForkPreviewDialog
                        isOpen
                        view={forkFlow.preview.view}
                        prefixMayHaveMore={forkFlow.preview.view.prefixTruncated}
                        stale={forkFlow.stale}
                        loading={forkFlow.loading}
                        onCancel={forkFlow.closePreview}
                        onConfirm={forkFlow.confirmPreview}
                    />
                </Suspense>
            ) : null}

            {forkFlow.legacyFallback ? (
                <ConfirmDialog
                    isOpen={true}
                    onClose={() => { if (!forkFlow.confirming) forkFlow.closePreview() }}
                    title={t('dialog.sessionFork.title')}
                    description={t(s.thinking && supportsCompletedFork ? 'dialog.sessionFork.completedDescription' : 'dialog.sessionFork.description')}
                    confirmLabel={t('dialog.sessionFork.confirm')}
                    confirmingLabel={t('dialog.sessionFork.confirming')}
                    isPending={forkFlow.confirming}
                    destructive
                    centerTitle
                    onConfirm={forkFlow.confirmLegacy}
                />
            ) : null}

            {forkFlow.errorMessage && !forkFlow.preview ? (
                <ConfirmDialog
                    isOpen={true}
                    onClose={forkFlow.closePreview}
                    title={t('dialog.sessionFork.title')}
                    description={forkFlow.errorMessage}
                    confirmLabel={forkFlow.errorWasConnectFailure ? t('button.retry') : t('dialog.reopen.dismiss')}
                    confirmingLabel={forkFlow.errorWasConnectFailure ? t('button.retry') : t('dialog.reopen.dismiss')}
                    isPending={forkFlow.loading}
                    hideCancel
                    keepOpenAfterConfirm={forkFlow.errorWasConnectFailure}
                    centerTitle
                    onConfirm={async () => {
                        if (forkFlow.errorWasConnectFailure) forkFlow.retryPreview()
                        else forkFlow.closePreview()
                    }}
                />
            ) : null}

            {renameOpen ? (
                <Suspense fallback={null}>
                    <RenameSessionDialog
                        isOpen={true}
                        onClose={() => setRenameOpen(false)}
                        currentName={sessionName}
                        currentTitleLocked={s.metadata?.titleLocked === true}
                        hasCustomName={Boolean(s.metadata?.name)}
                        sessionId={s.id}
                        onRename={renameSession}
                        onSuggestTitle={api && titleSuggestionAvailable ? suggestSessionTitle : undefined}
                        onUpdateSummary={api && titleSuggestionAvailable ? updateSessionSummary : undefined}
                        isPending={isPending}
                    />
                </Suspense>
            ) : null}

            {linkPrOpen ? (
                <Suspense fallback={null}>
                    <LinkPrDialog
                        isOpen={true}
                        onClose={() => setLinkPrOpen(false)}
                        currentPrimaryLabel={primaryPrRef ? `${primaryPrRef.repo}#${primaryPrRef.number}` : null}
                        onUpsert={upsertExternalRef}
                        onRemovePrimary={primaryPrRef ? removePrimaryExternalRef : undefined}
                        isPending={isPending}
                    />
                </Suspense>
            ) : null}

            {exportOpen ? (
                <Suspense fallback={null}>
                    <SessionExportDialog
                        isOpen={true}
                        onClose={() => setExportOpen(false)}
                        sessionId={s.id}
                        api={api}
                    />
                </Suspense>
            ) : null}

            {archiveOpen ? (
                <Suspense fallback={null}>
                    <ArchiveSessionDialog
                        isOpen={true}
                        onClose={() => setArchiveOpen(false)}
                        sessionId={s.id}
                        sessionName={sessionName}
                        // The row reads as inactive from the click on (the list's
                        // overlay), which is no proof the agent stopped yet: keep
                        // the window on its neutral "archiving" copy while the
                        // request runs rather than claiming a disconnect.
                        active={quickArchivePending || s.active}
                        // The conversation first; only once it is gone does the bot that lived in it go with it.
                        onConfirm={async () => {
                            await archiveSession()
                            await botHomeChat.archiveBotAfterRemoval()
                        }}
                        warning={botHomeChat.archiveWarning}
                        isPending={isPending || botHomeChat.isArchivingBot}
                    />
                </Suspense>
            ) : null}

        </>
    )
}, (previous, next) =>
    shallowEqualExcept(previous, next, 'session')
    // The watermark orders REST and SSE updates in the cache. The row renders the job value.
    && shallowEqualExcept(previous.session, next.session, 'attachedJobUpdatedAt')
)

// Keep confirmation alive if clearing a meter moves or removes its sidebar row.
export function SidebarDeleteDialog({ target, sessions, api, onClose }: {
    target: SessionSummary; sessions: SessionSummary[]; api: ApiClient | null; onClose: () => void
}) {
    const { t } = useTranslation()
    // The dialog stays with the row the user asked about even when that row moves or leaves the list; what it
    // says about the row is read from the list as it is now, so a job that lands while the dialog is open is
    // still named.
    const session = sessions.find((candidate) => candidate.id === target.id) ?? target
    const { deleteSession, isPending } = useSessionActions(api, session.id)
    // A bot lives in its home chat: deleting that conversation archives the bot too, and the confirmation names it.
    const botHomeChat = useBotHomeChatGuard(api, session.id)
    // tiann/hapi#1404, then 2026-12-11 audit (A): the sentence is only true of a *live* meter. Since v29.248 the
    // session delete asks by the same criterion (a heartbeat inside `ATTACHED_JOB_STALE_MS`), so a `running` row
    // whose supervisor is gone no longer blocks anything — the hub cascades it, and naming it here would warn
    // about a refusal that will not come. The leftover question ("may that record be erased?") is the hub's, asked
    // by `DeleteSessionDialog` when it opens (`GET /sessions/:id/jobs`'s `primaryState`): only `stale` shows the
    // erase box, and the job route's own live guard backs it (2026-12-12 audit, B).
    const hubClock = useHubClock()
    // "Busy" is the hub's answer for this row, aged on the hub's clock — the
    // list reads it with `?jobStates=true` (`attachedJobState`), so the sentence
    // and the 409 that follows it come from the same verdict instead of from a
    // second computation here. A zombie record reads `stale`: not work in
    // progress, and the hub cascades it on delete.
    // `hubClock.nowOrNull()`: before the first answer there is no hub clock, so there is
    // no claim — the chip below still draws `attachedJob`, the sentence waits.
    const liveAttachedJob = sessionJobState(session, hubClock?.nowOrNull()) === 'live'
    const handleDelete = async () => {
        // The dialog answers a 409 `attached_job_running` by name; a plain
        // `Error` here would hide the job the refusal carries.
        await deleteSession()
        await botHomeChat.archiveBotAfterRemoval()
    }
    return (
        <Suspense fallback={null}>
            <DeleteSessionDialog isOpen sessionId={session.id} api={api} onClose={onClose}
                description={`${t('dialog.delete.description', { name: getSessionTitle(session) })}${liveAttachedJob
                    ? ` ${t('dialog.delete.attachedJob')}`
                    : ''}${botHomeChat.deleteWarning
                    ? ` ${botHomeChat.deleteWarning}`
                    : ''}`}
                onConfirm={handleDelete} isPending={isPending || botHomeChat.isArchivingBot} />
        </Suspense>
    )
}

export type PullToRefreshState = 'idle' | 'pulling' | 'ready'

export const PULL_REFRESH_FEEDBACK_PX = 16
export const PULL_REFRESH_TRIGGER_PX = 64

export function getPullToRefreshState(distancePx: number): PullToRefreshState {
    if (distancePx >= PULL_REFRESH_TRIGGER_PX) {
        return 'ready'
    }
    if (distancePx >= PULL_REFRESH_FEEDBACK_PX) {
        return 'pulling'
    }
    return 'idle'
}

export function getPullRefreshIndicatorRotation(state: PullToRefreshState): number {
    return state === 'ready' ? 180 : 0
}

export function PullRefreshIcon(props: { rotation: number }) {
    return (
        <svg
            aria-hidden="true"
            className="h-4 w-4 shrink-0 transition-transform duration-200"
            viewBox="0 0 24 24"
            fill="none"
            style={{ transform: `rotate(${props.rotation}deg)` }}
        >
            <path d="M12 5v14M6 13l6 6 6-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
    )
}

