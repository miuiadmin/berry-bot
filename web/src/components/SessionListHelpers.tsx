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

export function PinnedSectionIcon(props: { className?: string }) {
    return (
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" className={props.className} aria-hidden="true">
            <path d="M12 17v5" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" />
            <path d="M5 17h14" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" />
            <path d="M7 4V2h10v2l-2 5v4l2 2H7l2-2V9Z" />
        </svg>
    )
}

export function MoreHorizontalIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
            aria-hidden="true"
        >
            <circle cx="5" cy="12" r="1.5" fill="currentColor" stroke="none" />
            <circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none" />
            <circle cx="19" cy="12" r="1.5" fill="currentColor" stroke="none" />
        </svg>
    )
}

/**
 * Small status dot whose pulse (when enabled) comes from the shared low-rate
 * ticker rather than a running CSS animation. `className` carries size/color.
 */
export function LowRatePulseDot({ pulse, className }: { pulse: boolean; className: string }) {
    const ref = useRef<HTMLSpanElement | null>(null)
    useLowRateAnimation(ref, 'pulse', pulse)
    return <span ref={ref} className={className} aria-hidden="true" />
}

/** Narrow-header overflow for shed secondary actions (tiann/hapi#2039). */
export function SessionListHeaderOverflow(props: { children: ReactNode }) {
    const { t } = useTranslation()
    return (
        <Popover.Root>
            <Popover.Trigger asChild>
                <button
                    type="button"
                    data-testid="session-list-header-overflow"
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[var(--app-hint)] transition-colors hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]"
                    title={t('sessions.toolbar.more')}
                    aria-label={t('sessions.toolbar.more')}
                >
                    <MoreHorizontalIcon className="h-5 w-5" />
                </button>
            </Popover.Trigger>
            <Popover.Portal>
                <Popover.Content
                    align="end"
                    sideOffset={6}
                    className="z-50 flex max-w-[min(100vw-1rem,20rem)] flex-wrap items-center justify-end gap-1 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] p-1.5 shadow-xl"
                >
                    {props.children}
                </Popover.Content>
            </Popover.Portal>
        </Popover.Root>
    )
}
export const SessionExportDialog = lazyWithRetry(() => import('@/components/SessionExportDialog').then((m) => ({ default: m.SessionExportDialog })), { preloadInTests: true })
export const RenameSessionDialog = lazyWithRetry(() => import('@/components/RenameSessionDialog').then((m) => ({ default: m.RenameSessionDialog })), { preloadInTests: true })
export const RenameGroupDialog = lazyWithRetry(() => import('@/components/RenameGroupDialog').then((m) => ({ default: m.RenameGroupDialog })), { preloadInTests: true })
export const LinkPrDialog = lazyWithRetry(() => import('@/components/LinkPrDialog').then((m) => ({ default: m.LinkPrDialog })), { preloadInTests: true })
export const ArchiveSessionDialog = lazyWithRetry(() => import('@/components/ArchiveSessionDialog').then((m) => ({ default: m.ArchiveSessionDialog })), { preloadInTests: true })
export const DeleteSessionDialog = lazyWithRetry(() => import('@/components/DeleteSessionDialog').then((m) => ({ default: m.DeleteSessionDialog })), { preloadInTests: true })
export const CreateBotDialog = lazyWithRetry(() => import('@/components/Bots/CreateBotDialog').then((m) => ({ default: m.CreateBotDialog })), { preloadInTests: true })
export const ForkPreviewDialog = lazyWithRetry(() => import('@/components/AssistantChat/ForkPreviewDialog').then((m) => ({ default: m.ForkPreviewDialog })), { preloadInTests: true })
export const SessionDateRangePicker = lazyWithRetry(() => import('@/components/SessionDateRangePicker').then((m) => ({ default: m.SessionDateRangePicker })), { preloadInTests: true })

export const SESSION_LIST_COPIED_FEEDBACK_MS = 1500

/** Hit targets that must stay visible: icon, clear, calendar. Not the query text. */
export function measureSearchChrome(
    search: HTMLElement,
    onMeasurePart?: (el: HTMLElement, width: number) => void
): number {
    const parts = [...search.querySelectorAll<HTMLElement>('[data-toolbar-chrome]')]
    if (parts.length === 0) return search.offsetWidth
    const gap = Number.parseFloat(getComputedStyle(search).columnGap) || 0
    const trigger = search.querySelector('button')
    const triggerStyle = trigger ? getComputedStyle(trigger) : null
    const triggerPad = triggerStyle
        ? (Number.parseFloat(triggerStyle.paddingLeft) || 0) + (Number.parseFloat(triggerStyle.paddingRight) || 0)
        : 0
    let total = 0
    for (const el of parts) {
        const width = el.offsetWidth
        total += width
        onMeasurePart?.(el, width)
    }
    return total + triggerPad + gap * Math.max(0, parts.length - 1)
}

export type SessionToolbarExtra = {
    id: string
    /** Higher sheds into More first. See sessionToolbarShed.ts. */
    keep: number
    node: ReactNode
    widthPx?: number
}

export { getWorktreeSessionLabel } from '@/lib/sessionWorktreeLabel'

export type SessionGroup = {
    key: string
    directory: string
    displayName: string
    machineId: string | null
    sessions: SessionSummary[]
    latestOrderAt: number
    hasActiveSession: boolean
    hasPinnedSession: boolean
    /** Every row in the group is archived and none is running: in fixed order the group sinks below live ones. */
    archivedOnly: boolean
}

export type SessionSearchMode = 'default' | 'exclude'
export const MIN_CONTENT_SEARCH_QUERY_LENGTH = 2

export const RUNNING_BUCKETS = [
    { key: 'jobs', labelKey: 'session.item.attachedJob', colorClass: 'text-[var(--app-badge-success-text)]', pulse: true },
    { key: 'working', labelKey: 'session.item.running', colorClass: 'text-[var(--app-badge-success-text)]', pulse: true },
    { key: 'pending', labelKey: 'session.item.pending', colorClass: 'text-[var(--app-badge-warning-text)]', pulse: true },
] as const

export type RunningBucketKey = (typeof RUNNING_BUCKETS)[number]['key']

/** True when the agent is working or waiting on the operator — not merely connected. */
export function hasAgentInProgressActivity(session: SessionSummary): boolean {
    if (!session.active) {
        return false
    }
    return hasAgentForegroundWork(session)
        || (session.pendingRequestsCount ?? 0) > 0
}

export function emptyRunningBuckets(): Record<RunningBucketKey, SessionSummary[]> {
    return { jobs: [], working: [], pending: [] }
}

/**
 * Split sessions into the in-progress / active sub-buckets the pinned sections
 * render. Pure so the bucketing rules stay testable. Quiet connected never
 * floats (#1404); keepalive-idle zombies (#1820) also stay out unless they have
 * agent activity or a running attached job.
 */
export function bucketRunningSessions(
    sessions: SessionSummary[],
    pinInProgressMode: PinInProgressMode,
    compare: (a: SessionSummary, b: SessionSummary) => number = compareSessionsByOrderKeyDesc,
    now = Date.now()
): Record<RunningBucketKey, SessionSummary[]> {
    const wasm = getWasmSemantics()
    if (wasm && typeof wasm.bucketRunningSessionsJson === 'function') {
        try {
            const out = JSON.parse(wasm.bucketRunningSessionsJson(
                sessionRowsJson(sessions),
                pinInProgressMode,
                now
            )) as { jobs?: string[]; working?: string[]; pending?: string[] }
            if (Array.isArray(out.jobs) && Array.isArray(out.working) && Array.isArray(out.pending)) {
                const buckets: Record<RunningBucketKey, SessionSummary[]> = {
                    jobs: rowsFromIds(sessions, out.jobs),
                    working: rowsFromIds(sessions, out.working),
                    pending: rowsFromIds(sessions, out.pending)
                }
                for (const key of Object.keys(buckets) as RunningBucketKey[]) buckets[key].sort(compare)
                return buckets
            }
        } catch {
            /* fall back to the TS rule */
        }
    }
    const buckets = emptyRunningBuckets()
    if (pinInProgressMode === 'off') {
        return buckets
    }
    for (const session of sessions) {
        if (session.globalPinned || session.pinned) {
            continue
        }
        if (!isPinnedInProgressSession(session, pinInProgressMode, now)) {
            continue
        }
        const agentWorking = hasAgentForegroundWork(session)
        const agentPending = session.active
            && (session.pendingRequestsCount ?? 0) > 0
            && !agentWorking
        if (agentWorking) {
            buckets.working.push(session)
        } else if (agentPending) {
            // Operator action outranks the Jobs meter when both apply.
            buckets.pending.push(session)
        } else if (hasRunningAttachedJob(session)) {
            // Outliving job while agent is idle — not foreground "Running".
            buckets.jobs.push(session)
        }
        // Quiet connected never reaches here: isPinnedInProgressSession excludes it.
    }
    for (const key of Object.keys(buckets) as RunningBucketKey[]) {
        buckets[key].sort(compare)
    }
    return buckets
}

/**
 * Sessions that float into the pinned In progress section.
 * Mode is a degree: off → jobs (outliving attachedJob) → all (jobs + working + pending).
 * Quiet connected (socket up, not working, not pending) never floats — that is not
 * in-progress work. Storage key `all` is historical; UI copy says Working & pending.
 */
export function isPinnedInProgressSession(
    session: SessionSummary,
    mode: PinInProgressMode,
    now = Date.now()
): boolean {
    // The shared predicate (wasm-backed when Berry Core is loaded).
    if (isPinnedInProgressSessionShared(session, mode, now)) return true
    if (mode === 'off') {
        return false
    }
    if (mode === 'jobs') {
        return hasInProgressJobSession(session, now)
    }
    return hasInProgressJobSession(session, now) || hasAgentInProgressActivity(session)
}


export type SessionTimeRange = {
    start: number | null
    end: number | null
}

export function getSessionTimeRange(start: string, end: string): SessionTimeRange | null {
    const startDate = parseLocalDate(start)
    const endDate = parseLocalDate(end)
    if (!startDate || !endDate) return null
    if (endDate) endDate.setDate(endDate.getDate() + 1)
    return { start: startDate.getTime(), end: endDate.getTime() }
}

export function sessionMatchesTimeRange(
    session: SessionSummary,
    range: SessionTimeRange | null,
    selectedSessionId?: string | null
): boolean {
    if (!range || session.id === selectedSessionId) return true
    if (range.start !== null && session.updatedAt < range.start) return false
    if (range.end !== null && session.updatedAt >= range.end) return false
    return true
}
export function SessionsEmptyState(props: {
    onNewSession: () => void
    onBrowse?: () => void
}) {
    const { t } = useTranslation()
    return (
        <div className="flex flex-col items-center justify-center gap-3 px-6 py-16 text-center">
            <svg
                xmlns="http://www.w3.org/2000/svg"
                width="44"
                height="44"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="text-[var(--app-hint)] opacity-60"
            >
                <rect x="3" y="4" width="18" height="16" rx="2" />
                <path d="M3 9h18" />
                <path d="M8 14h8" />
                <path d="M8 17h5" />
            </svg>
            <div className="text-base font-medium text-[var(--app-fg)]">
                {t('sessions.empty.title')}
            </div>
            <div className="max-w-sm text-sm text-[var(--app-hint)]">
                {t('sessions.empty.hint')}
            </div>
            <div className="flex items-center gap-2 mt-2">
                <button
                    type="button"
                    onClick={props.onNewSession}
                    className="px-4 py-1.5 text-sm rounded-lg bg-[var(--app-button)] text-[var(--app-button-text)] font-medium hover:opacity-90 transition-opacity"
                >
                    {t('sessions.empty.startSession')}
                </button>
                {props.onBrowse && (
                    <button
                        type="button"
                        onClick={props.onBrowse}
                        className="px-4 py-1.5 text-sm rounded-lg border border-[var(--app-border)] text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)] transition-colors"
                    >
                        {t('sessions.empty.browse')}
                    </button>
                )}
            </div>
        </div>
    )
}

export type MachineGroup = {
    machineId: string | null
    label: string
    projectGroups: SessionGroup[]
    totalSessions: number
    hasActiveSession: boolean
    hasPinnedSession: boolean
    latestOrderAt: number
}

export const UNKNOWN_MACHINE_ID = '__unknown__'
export const GROUP_SESSION_PREVIEW_LIMIT = DEFAULT_SESSION_PREVIEW_LIMIT

export const MACHINE_LOCAL_AGENT_FLAVORS = new Set(['codex', 'claude', 'pi', 'opencode'])

export function getSessionDedupKey(session: SessionSummary): string | null {
    const wasm = getWasmSemantics()
    if (wasm && typeof wasm.sessionDedupKeyJson === 'function') {
        try {
            return wasm.sessionDedupKeyJson(sessionListRowJson(session)) ?? null
        } catch {
            /* fall back to the TS rule */
        }
    }
    const agentId = session.metadata?.agentSessionId?.trim()
    if (!agentId) return null
    // Scope by flavor: agentSessionId is flattened from native ids and can retain a
    // stale cross-flavor value (codexSessionId ?? claudeSessionId ?? ...).
    const flavor = session.metadata?.flavor ?? 'unknown'
    // These native ids live in one machine's local store, and the hub keeps
    // sessions recorded on different machines apart: hiding one behind the
    // other would make an imported session look deleted.
    const machineId = MACHINE_LOCAL_AGENT_FLAVORS.has(flavor) ? session.metadata?.machineId : undefined
    return machineId ? `${flavor}:${machineId}:${agentId}` : `${flavor}:${agentId}`
}

export function deduplicateSessionsByAgentId(sessions: SessionSummary[], selectedSessionId?: string | null): SessionSummary[] {
    const wasm = getWasmSemantics()
    if (wasm && typeof wasm.deduplicateSessionsJson === 'function') {
        try {
            const ids = parseSessionIds(wasm.deduplicateSessionsJson(
                sessionRowsJson(sessions),
                selectedSessionId ?? null
            ))
            if (ids) return rowsFromIds(sessions, ids)
        } catch {
            /* fall back to the TS rule */
        }
    }
    const byAgentId = new Map<string, SessionSummary[]>()
    const result: SessionSummary[] = []

    for (const session of sessions) {
        const dedupKey = getSessionDedupKey(session)
        if (!dedupKey) {
            result.push(session)
            continue
        }
        const group = byAgentId.get(dedupKey)
        if (group) {
            group.push(session)
        } else {
            byAgentId.set(dedupKey, [session])
        }
    }

    for (const group of byAgentId.values()) {
        group.sort((a, b) => {
            // Active session always wins — it's the live connection
            if (a.active !== b.active) return a.active ? -1 : 1
            // Among inactive duplicates, keep the selected one visible
            if (a.id === selectedSessionId) return -1
            if (b.id === selectedSessionId) return 1
            // Preserve an explicit pin when otherwise choosing by recency
            if (Boolean(a.globalPinned) !== Boolean(b.globalPinned)) return a.globalPinned ? -1 : 1
            if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1
            return b.updatedAt - a.updatedAt
        })
        const winner = group[0]!
        result.push(winner)
        // Hub skips merge when two rows stay active — keep job-bearing losers so the
        // outliving meter is not hidden behind a jobless duplicate winner.
        // A second live Claude row is a real process the hub will not merge;
        // hiding it would leave no way to reach (or stop) it.
        for (const duplicate of group.slice(1)) {
            if (hasRunningAttachedJob(duplicate) || (duplicate.active && duplicate.metadata?.flavor === 'claude')) {
                result.push(duplicate)
            }
        }
    }

    return result
}

export function isSidebarEmptySessionStub(session: SessionSummary): boolean {
    const wasm = getWasmSemantics()
    if (wasm && typeof wasm.sessionIsStubJson === 'function') {
        try {
            return wasm.sessionIsStubJson(sessionListRowJson(session))
        } catch {
            /* fall back to the TS rule */
        }
    }
    if (session.active || session.hasConversationContent) return false
    const meta = session.metadata
    if (!meta) return true
    if (meta.agentSessionId?.trim()) return false
    if (hasSessionTitleSignal(session)) return false
    return true
}

export function shouldShowSessionInSidebar(session: SessionSummary, selectedSessionId?: string | null): boolean {
    const wasm = getWasmSemantics()
    if (wasm && typeof wasm.sessionShouldShowJson === 'function') {
        try {
            return wasm.sessionShouldShowJson(sessionListRowJson(session), selectedSessionId ?? null)
        } catch {
            /* fall back to the TS rule */
        }
    }
    if (session.id === selectedSessionId) return true
    // Running attached jobs must survive before the empty-stub filter — a job can
    // register before agentSessionId/name/summary land, and idle agents still
    // need the outliving meter visible in the list.
    if (
        session.active
        || session.pinned
        || session.globalPinned
        || hasRunningAttachedJob(session)
    ) {
        return true
    }
    return !isSidebarEmptySessionStub(session)
}

export function prepareSidebarSessions(sessions: SessionSummary[], selectedSessionId?: string | null): SessionSummary[] {
    const wasm = getWasmSemantics()
    if (wasm && typeof wasm.prepareSidebarSessionsJson === 'function') {
        try {
            const ids = parseSessionIds(wasm.prepareSidebarSessionsJson(
                sessionRowsJson(sessions),
                selectedSessionId ?? null
            ))
            if (ids) return rowsFromIds(sessions, ids)
        } catch {
            /* fall back to the TS rule */
        }
    }
    return deduplicateSessionsByAgentId(sessions, selectedSessionId)
        .filter(session => shouldShowSessionInSidebar(session, selectedSessionId))
}

// "Active sessions only" view: hide inactive sessions, but never hide the one the
// operator currently has open — otherwise toggling the filter would yank the
// selected session out from under them. Idle sessions with a running attached
// job stay visible too — that is the headline use case for session jobs.
export function filterActiveSessionsOnly(sessions: SessionSummary[], selectedSessionId?: string | null): SessionSummary[] {
    const wasm = getWasmSemantics()
    if (wasm && typeof wasm.filterSessionsStatusJson === 'function') {
        try {
            const ids = parseSessionIds(wasm.filterSessionsStatusJson(
                sessionRowsJson(sessions),
                'active',
                selectedSessionId ?? null
            ))
            if (ids) return rowsFromIds(sessions, ids)
        } catch {
            /* fall back to the TS rule */
        }
    }
    return sessions.filter(session =>
        session.active
        || session.id === selectedSessionId
        || hasUnarchivedJob(session)
    )
}

/**
 * List-view status filter with the #1404 jobs exception on "active": idle rows
 * that still have a running attachedJob stay visible (and stay out of archived).
 */
export function filterSessionsForListStatus(
    sessions: SessionSummary[],
    status: SessionListView['status'],
    selectedSessionId?: string | null
): SessionSummary[] {
    const wasm = getWasmSemantics()
    if (wasm && typeof wasm.filterSessionsStatusJson === 'function') {
        try {
            const ids = parseSessionIds(wasm.filterSessionsStatusJson(
                sessionRowsJson(sessions),
                status,
                selectedSessionId ?? null
            ))
            if (ids) return rowsFromIds(sessions, ids)
        } catch {
            /* fall back to the TS rule */
        }
    }
    if (status === 'all') return sessions
    if (status === 'active') return filterActiveSessionsOnly(sessions, selectedSessionId)
    if (status === 'archived') return sessions.filter(session =>
        session.id === selectedSessionId
        || (session.metadata?.lifecycleState === 'archived' && !hasUnarchivedJob(session))
    )
    return sessions.filter(session =>
        session.id === selectedSessionId
        || (!session.active && !hasUnarchivedJob(session))
    )
}

// "Unread only" view: same rule as above, the open session always stays visible.
export function filterUnreadSessionsOnly<T extends Pick<SessionSummary, 'id'>>(
    sessions: T[],
    isUnread: (session: T) => boolean,
    selectedSessionId?: string | null
): T[] {
    return sessions.filter(session => session.id === selectedSessionId || isUnread(session))
}

// "Working only" view (#2002): same predicate as the running-sessions
// "working" bucket — mid-turn or driving a background task, not merely
// connected. The selected session stays visible, same rule as the other
// ephemeral lenses.
export function filterWorkingSessionsOnly(
    sessions: SessionSummary[],
    selectedSessionId?: string | null
): SessionSummary[] {
    const wasm = getWasmSemantics()
    if (wasm && typeof wasm.filterWorkingSessionsJson === 'function') {
        try {
            const ids = parseSessionIds(wasm.filterWorkingSessionsJson(
                sessionRowsJson(sessions),
                selectedSessionId ?? null
            ))
            if (ids) return rowsFromIds(sessions, ids)
        } catch {
            /* fall back to the TS rule */
        }
    }
    return sessions.filter(session =>
        session.id === selectedSessionId
        || hasAgentForegroundWork(session)
    )
}

// Keep the open session visible while filtering so changing the lens never
// removes the conversation currently shown in the main pane.
export function filterScratchlistSessionsOnly(
    sessions: SessionSummary[],
    selectedSessionId: string | null | undefined,
    scratchlistSessionIds: ReadonlySet<string>
): SessionSummary[] {
    return sessions.filter(session =>
        session.id === selectedSessionId
        || scratchlistSessionIds.has(session.id)
    )
}

// Paginated session previews move one batch at a time in either direction.
// Counts always stay within the configured preview floor and the group total.
export function getNextSessionVisibleCount(current: number, step: number, total: number): number {
    return Math.min(current + Math.max(1, step), total)
}

export function getPreviousSessionVisibleCount(current: number, step: number): number {
    const normalizedStep = Math.max(1, step)
    return Math.max(normalizedStep, current - normalizedStep)
}

// Without a view this is the long-standing order: by the user's last message,
// so agent output and liveness never reorder the list.
export const LEGACY_LIST_ORDER: Pick<SessionListView, 'sort' | 'activeFirst'> = { sort: 'last-message', activeFirst: false }

/**
 * Rows the hub is still answering about. Until it answers, such a row ranks as
 * what it was before the click: an archive in flight as the running session it
 * was, a reopen in flight as the stopped one. So the row stays where the user put
 * it down, grey or spinning, and it is the answer, not the click, that moves it.
 */
export type SettlingSessions = { archiving?: ReadonlySet<string>; reopening?: ReadonlySet<string> }
export const NO_SESSIONS: ReadonlySet<string> = new Set()

export function sessionGroupRowForWasm(session: SessionSummary): Record<string, unknown> {
    const metadata = session.metadata
    return {
        id: session.id,
        path: getSessionProjectPath(metadata) ?? 'Other',
        machineId: metadata?.machineId ?? null,
        active: session.active === true,
        pinned: Boolean(session.pinned),
        archived: metadata?.lifecycleState === 'archived',
        createdAt: session.createdAt ?? 0,
        lastUserMessageAt: session.lastUserMessageAt ?? null,
        activeAt: session.activeAt ?? null,
        updatedAt: session.updatedAt ?? null
    }
}

export function groupSessionsByDirectory(
    sessions: SessionSummary[],
    order: Pick<SessionListView, 'sort' | 'activeFirst'> = LEGACY_LIST_ORDER,
    settling: SettlingSessions = {}
): SessionGroup[] {
    const archiving = settling.archiving ?? NO_SESSIONS
    const reopening = settling.reopening ?? NO_SESSIONS
    // Shared grouping rules (K1-2 `session_list`) once the Berry Core wasm is loaded.
    const wasm = getWasmSemantics()
    if (wasm && typeof wasm.groupSessionsJson === 'function') {
        try {
            const out = JSON.parse(wasm.groupSessionsJson(
                JSON.stringify(sessions.map(sessionGroupRowForWasm)),
                order.sort === 'created' ? 'created' : 'last-message',
                order.activeFirst,
                JSON.stringify([...archiving]),
                JSON.stringify([...reopening])
            )) as Array<{
                key?: unknown
                directory?: unknown
                machineId?: unknown
                sessionIds?: unknown
                latestOrderAt?: unknown
                hasActiveSession?: unknown
                hasPinnedSession?: unknown
                archivedOnly?: unknown
            }>
            if (Array.isArray(out)) {
                const byId = new Map(sessions.map((session) => [session.id, session]))
                const groups: SessionGroup[] = []
                for (const group of out) {
                    if (typeof group.key !== 'string' || !Array.isArray(group.sessionIds)) {
                        throw new Error('group shape')
                    }
                    const members: SessionSummary[] = []
                    for (const id of group.sessionIds) {
                        const session = typeof id === 'string' ? byId.get(id) : undefined
                        if (!session) throw new Error('group member missing')
                        members.push(session)
                    }
                    const directory = typeof group.directory === 'string' ? group.directory : 'Other'
                    groups.push({
                        key: group.key,
                        directory,
                        displayName: getSessionProjectLabel(directory),
                        machineId: typeof group.machineId === 'string' ? group.machineId : null,
                        sessions: members,
                        latestOrderAt: typeof group.latestOrderAt === 'number' ? group.latestOrderAt : 0,
                        hasActiveSession: group.hasActiveSession === true,
                        hasPinnedSession: group.hasPinnedSession === true,
                        archivedOnly: group.archivedOnly === true
                    })
                }
                if (groups.length === out.length) return groups
            }
        } catch {
            /* fall back to the TS rule */
        }
    }
    // With archived rows: an archive in flight is not one yet, a reopen in flight still is.
    const withArchived = (session: SessionSummary) => archiving.has(session.id)
        ? false
        : reopening.has(session.id) || session.metadata?.lifecycleState === 'archived'
    // The comparator ranks on `active`: a held row is ranked on a copy that says what it was.
    const asRanked = (session: SessionSummary): SessionSummary => archiving.has(session.id)
        ? { ...session, active: true }
        : reopening.has(session.id) ? { ...session, active: false } : session
    const runs = (session: SessionSummary) => archiving.has(session.id) || (session.active && !reopening.has(session.id))
    const groups = new Map<string, { directory: string; machineId: string | null; sessions: SessionSummary[] }>()

    sessions.forEach(session => {
        const path = getSessionProjectPath(session.metadata) ?? 'Other'
        const machineId = session.metadata?.machineId ?? null
        const key = `${machineId ?? UNKNOWN_MACHINE_ID}::${path}`
        if (!groups.has(key)) {
            groups.set(key, {
                directory: path,
                machineId,
                sessions: []
            })
        }
        groups.get(key)!.sessions.push(session)
    })

    return Array.from(groups.entries())
        .map(([key, group]) => {
            // Shared row order first (wasm-backed when Berry Core is loaded),
            // then a stable pass for the group rules: pinned first, archived
            // sink to the bottom in BOTH sort modes — archiving is an explicit
            // "I'm done with this" signal, not an activity change.
            const originalById = new Map(group.sessions.map(session => [session.id, session]))
            const ranked = sortSessionsForList(group.sessions.map(asRanked), order)
                .map(session => originalById.get(session.id))
                .filter((session): session is SessionSummary => session !== undefined)
            const sortedSessions = ranked.sort((a, b) => {
                if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1
                const archivedA = withArchived(a)
                const archivedB = withArchived(b)
                if (archivedA !== archivedB) return archivedA ? 1 : -1
                return 0
            })
            // A group's recency is its newest session's sort key; `0` (before any timestamp) is the seed rather than
            // `-Infinity`, which the pitfalls gate flags as a forever value (2026-12-18 review).
            const latestOrderAt = group.sessions.reduce(
                (max, s) => Math.max(max, getSessionSortKey(s, order.sort)),
                0
            )
            const hasActiveSession = group.sessions.some(runs)
            const hasPinnedSession = group.sessions.some(s => s.pinned)
            const archivedOnly = group.sessions.every(s => withArchived(s) && !runs(s))
            const displayName = getSessionProjectLabel(group.directory)

            return {
                key,
                directory: group.directory,
                displayName,
                machineId: group.machineId,
                sessions: sortedSessions,
                latestOrderAt,
                hasActiveSession,
                hasPinnedSession,
                archivedOnly
            }
        })
        .sort((a, b) => {
            if (a.hasPinnedSession !== b.hasPinnedSession) {
                return a.hasPinnedSession ? -1 : 1
            }
            // Outside Active-first, a group whose every row is archived sinks
            // below the live ones, as archived rows do inside their group — an
            // explicit action, not liveness. (Active-first already ranks
            // running groups ahead of stopped ones.)
            if (order.sort === 'created' && !order.activeFirst && a.archivedOnly !== b.archivedOnly) {
                return a.archivedOnly ? 1 : -1
            }
            if (order.activeFirst && a.hasActiveSession !== b.hasActiveSession) {
                return a.hasActiveSession ? -1 : 1
            }
            return compareDescWithKeyTiebreak(
                { key: a.key, order: a.latestOrderAt },
                { key: b.key, order: b.latestOrderAt }
            )
        })
}


export function readClosedProjects(storageKey: string | null): Set<string> {
    if (!storageKey) return new Set()
    try {
        const stored: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]')
        return new Set(Array.isArray(stored) ? stored.filter((key): key is string => typeof key === 'string') : [])
    } catch { return new Set() }
}

export function writeClosedProjects(storageKey: string, closed: Set<string>): void {
    try {
        localStorage.setItem(storageKey, JSON.stringify([...closed]))
    } catch { /* in-memory override still works */ }
}

/** The list's own sections — pinned rows, and the running ones — fold like groups and stay folded across a reload. */
export type SessionListSectionKey = 'pinned' | 'running' | 'bots'

export function expandSelectedSessionCollapseOverrides(
    overrides: Map<string, boolean>,
    group: { key: string }
): Map<string, boolean> {
    // Keep auto-expanded paths open after selection moves so content above the
    // clicked row does not collapse and displace the sidebar viewport.
    if (overrides.get(group.key) === false) {
        return overrides
    }

    const next = new Map(overrides)
    next.set(group.key, false)
    return next
}

export function groupByMachine(
    groups: SessionGroup[],
    resolveMachineLabel: (id: string | null) => string
): MachineGroup[] {
    const wasm = getWasmSemantics()
    if (wasm && typeof wasm.groupSessionMachinesJson === 'function') {
        try {
            const out = JSON.parse(wasm.groupSessionMachinesJson(JSON.stringify(groups.map((group) => ({
                key: group.key,
                directory: group.directory,
                machineId: group.machineId,
                sessionIds: group.sessions.map((session) => session.id),
                latestOrderAt: group.latestOrderAt,
                hasActiveSession: group.hasActiveSession,
                hasPinnedSession: group.hasPinnedSession,
                archivedOnly: group.archivedOnly
            }))))) as Array<{
                machineId?: unknown
                groupKeys?: unknown
                totalSessions?: unknown
                hasActiveSession?: unknown
                hasPinnedSession?: unknown
                latestOrderAt?: unknown
            }>
            if (Array.isArray(out)) {
                const byKey = new Map(groups.map((group) => [group.key, group]))
                const result: MachineGroup[] = []
                for (const machine of out) {
                    if (!Array.isArray(machine.groupKeys)) throw new Error('machine group shape')
                    const projectGroups: SessionGroup[] = []
                    for (const key of machine.groupKeys) {
                        const group = typeof key === 'string' ? byKey.get(key) : undefined
                        if (!group) throw new Error('machine group missing')
                        projectGroups.push(group)
                    }
                    const machineId = typeof machine.machineId === 'string' ? machine.machineId : null
                    result.push({
                        machineId,
                        label: resolveMachineLabel(machineId),
                        projectGroups,
                        totalSessions: typeof machine.totalSessions === 'number' ? machine.totalSessions : 0,
                        hasActiveSession: machine.hasActiveSession === true,
                        hasPinnedSession: machine.hasPinnedSession === true,
                        latestOrderAt: typeof machine.latestOrderAt === 'number' ? machine.latestOrderAt : 0
                    })
                }
                if (result.length === out.length) return result
            }
        } catch {
            /* fall back to the TS rule */
        }
    }
    const map = new Map<string, MachineGroup>()
    for (const g of groups) {
        const key = g.machineId ?? UNKNOWN_MACHINE_ID
        let mg = map.get(key)
        if (!mg) {
            mg = {
                machineId: g.machineId,
                label: resolveMachineLabel(g.machineId),
                projectGroups: [],
                totalSessions: 0,
                hasActiveSession: false,
                hasPinnedSession: false,
                latestOrderAt: 0,
            }
            map.set(key, mg)
        }
        mg.projectGroups.push(g)
        mg.totalSessions += g.sessions.length
        if (g.hasActiveSession) mg.hasActiveSession = true
        if (g.hasPinnedSession) mg.hasPinnedSession = true
        if (g.latestOrderAt > mg.latestOrderAt) mg.latestOrderAt = g.latestOrderAt
    }
    return [...map.values()].sort((a, b) => {
        if (a.hasPinnedSession !== b.hasPinnedSession) return a.hasPinnedSession ? -1 : 1
        return compareDescWithKeyTiebreak(
            { key: a.machineId ?? UNKNOWN_MACHINE_ID, order: a.latestOrderAt },
            { key: b.machineId ?? UNKNOWN_MACHINE_ID, order: b.latestOrderAt }
        )
    })
}

// Same pin glyph language as the session action menu, so a pinned group and a
// pinned session read as the same gesture.
export function CopyPathButton({ path, className }: { path: string; className?: string }) {
    const [copied, setCopied] = useState(false)
    const timerRef = useRef<ReturnType<typeof setTimeout>>(undefined)

    const handleClick = (e: React.MouseEvent) => {
        e.stopPropagation()
        void safeCopyToClipboard(path).then(
            () => {
                setCopied(true)
                clearTimeout(timerRef.current)
                timerRef.current = setTimeout(() => setCopied(false),SESSION_LIST_COPIED_FEEDBACK_MS)
            },
            () => {
                // Copy is a convenience action; stay quiet when the browser blocks it.
            }
        )
    }

    useEffect(() => () => clearTimeout(timerRef.current), [])

    return (
        <button
            type="button"
            className={`shrink-0 p-0.5 rounded transition-colors ${copied ? 'text-[var(--app-badge-success-text)]' : 'text-[var(--app-hint)] hover:text-[var(--app-fg)]'} ${className ?? ''}`}
            title={copied ? 'Copied!' : `Copy: ${path}`}
            onClick={handleClick}
        >
            {copied
                ? <CheckIcon className="h-3.5 w-3.5" />
                : <CopyIcon className="h-3.5 w-3.5" />
            }
        </button>
    )
}

export function GroupMoreIcon(props: { className?: string }) {
    return (
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" className={props.className}>
            <circle cx="12" cy="5" r="1.6" />
            <circle cx="12" cy="12" r="1.6" />
            <circle cx="12" cy="19" r="1.6" />
        </svg>
    )
}


export function SearchIcon(props: { className?: string }) {
    return (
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
            className={props.className}
        >
            <circle cx="11" cy="11" r="8" />
            <path d="m21 21-4.35-4.35" />
        </svg>
    )
}

export function ChevronDownIcon(props: { className?: string }) {
    return (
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
            className={props.className}
            aria-hidden="true"
        >
            <path d="m6 9 6 6 6-6" />
        </svg>
    )
}

export function XIcon(props: { className?: string }) {
    return (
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
            className={props.className}
        >
            <path d="M18 6 6 18" />
            <path d="m6 6 12 12" />
        </svg>
    )
}

/** Metadata scope: an ID card, for title/summary/path/Agent/machine/ID. */
export function ScopeMetadataIcon(props: { className?: string }) {
    return (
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
            className={props.className}
            aria-hidden="true"
        >
            <rect x="3" y="4" width="18" height="16" rx="2" />
            <circle cx="8.5" cy="10" r="1.8" />
            <path d="M5.5 16.6c.5-1.3 1.6-2 3-2s2.5.7 3 2" />
            <path d="M14.5 9.5h4M14.5 13.5h4" />
        </svg>
    )
}

/** Content scope: a speech bubble with text, for the message full-text index. */
export function ScopeContentIcon(props: { className?: string }) {
    return (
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
            className={props.className}
            aria-hidden="true"
        >
            <path d="M21 15a2 2 0 0 1-2 2H8l-4 4V5a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2Z" />
            <path d="M8 8.5h9M8 12.5h6" />
        </svg>
    )
}

export function PlusIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="24"
            height="24"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <line x1="12" y1="5" x2="12" y2="19" />
            <line x1="5" y1="12" x2="19" y2="12" />
        </svg>
    )
}

export function ChevronIcon(props: { className?: string; collapsed?: boolean }) {
    return (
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
            className={`${props.className ?? ''} transition-transform duration-200 ${props.collapsed ? '' : 'rotate-90'}`}
        >
            <polyline points="9 18 15 12 9 6" />
        </svg>
    )
}

export function SessionPreviewArrowIcon(props: { direction: 'up' | 'down'; className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
            aria-hidden="true"
        >
            {props.direction === 'up' ? (
                <path d="M12 19V5m-6 6 6-6 6 6" />
            ) : (
                <path d="M12 5v14m6-6-6 6-6-6" />
            )}
        </svg>
    )
}

export { getSessionTitle } from '@/lib/sessionTitle'
export { sessionMatchesQuery } from '@/lib/sessionListSearch'

export function normalizeSearch(value: string | null | undefined): string {
    return (value ?? '').trim().toLowerCase()
}

export function sessionMatchesSearchMode(
    session: SessionSummary,
    query: string,
    machineLabel: string,
    mode: SessionSearchMode = 'default'
): boolean {
    if (!query) return true
    const matches = sessionMatchesQuery(session, query, machineLabel)
    return mode === 'exclude' ? !matches : matches
}

export function getVisibleSessionPreview(
    sessions: SessionSummary[],
    options: {
        expanded?: boolean
        selectedSessionId?: string | null
        limit?: number
        isUnread?: (session: SessionSummary) => boolean
    } = {}
): SessionSummary[] {
    const limit = options.limit ?? GROUP_SESSION_PREVIEW_LIMIT
    if (options.expanded || sessions.length <= limit) return sessions

    const requiredIds = new Set<string>()
    for (const session of sessions) {
        if (session.active && session.pendingRequestsCount > 0) requiredIds.add(session.id)
        else if (options.isUnread?.(session)) requiredIds.add(session.id)
    }
    if (options.selectedSessionId && sessions.some(session => session.id === options.selectedSessionId)) {
        requiredIds.add(options.selectedSessionId)
    }

    const visible: SessionSummary[] = sessions.filter((session, index) => {
        return index < limit || requiredIds.has(session.id)
    })

    for (let index = visible.length - 1; visible.length > limit && index >= 0; index -= 1) {
        const session = visible[index]
        if (!session || requiredIds.has(session.id)) continue
        visible.splice(index, 1)
    }

    return visible
}

export function shouldShowPinnedDivider(sessions: SessionSummary[], index: number): boolean {
    if (index <= 0 || index >= sessions.length) return false
    return Boolean(sessions[index - 1]?.pinned) && !sessions[index]?.pinned
}

