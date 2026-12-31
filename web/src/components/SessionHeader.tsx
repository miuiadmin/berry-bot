import { isLiveLifecycleState } from '@berry/protocol/sessionLifecycle'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { useIsMutating, useQueryClient } from '@tanstack/react-query'
import type { Session } from '@/types/api'
import type { FileChangeSummary } from '@/components/ToolCard/zcodeToolPresentation'
import { SessionHeaderWorkStatus } from '@/components/SessionHeaderWorkStatus'
import type { ApiClient } from '@/api/client'
import { isTelegramApp } from '@/hooks/useTelegram'
import { isSessionReopening, sessionArchiveMutationKey, sessionModelMutationKey, sessionReopenMutationKey, useSessionActions } from '@/hooks/mutations/useSessionActions'
import { SessionActionMenu } from '@/components/SessionActionMenu'
import { SessionOpenTraceDialog, isDeveloperModeOn } from '@/components/SessionOpenTraceDialog'
import { installSessionOpenTraceDebugHook } from '@/lib/sessionOpenTrace'
import { SessionExportDialog } from '@/components/SessionExportDialog'
import { RenameSessionDialog } from '@/components/RenameSessionDialog'
import { LinkPrDialog } from '@/components/LinkPrDialog'
import { ArchiveSessionDialog } from '@/components/ArchiveSessionDialog'
import { DeleteSessionDialog } from '@/components/DeleteSessionDialog'
import { RestartSessionDialog } from '@/components/RestartSessionDialog'
import { useScratchlistCount } from '@/lib/use-scratchlist-count'
import { useSessionListJobRow } from '@/hooks/queries/useSessionListAttachedJob'
import { useHubClock } from '@/lib/app-context'
import { sessionJobState } from '@/lib/attachedJob'
import { useBotHomeChatGuard } from '@/hooks/queries/useBots'
import { formatReasoningLabel, getReasoningEffortForFlavor } from '@/lib/codexStatusLabels'
import { retargetSharePendingTransfer } from '@/lib/sharePendingState'
import { getSessionModelLabel } from '@/lib/sessionModelLabel'
import { useTranslation } from '@/lib/use-translation'
import { AgentFlavorIcon } from '@/components/AgentFlavorIcon'
import { isFastServiceTier } from '@/components/AssistantChat/codexFastMode'
import { getSessionTitle } from '@/lib/sessionTitle'
import { SessionPresenceIndicator } from '@/components/SessionPresenceIndicator'
import { getSessionProjectLabel, getSessionProjectPath } from '@/lib/sessionProjectLabel'
import { useToast } from '@/lib/toast-context'
import { queryKeys } from '@/lib/query-keys'
import { markCodexSessionsImported } from '@/lib/codexImportedSessions'
import { useFeatures } from '@/hooks/queries/useFeatures'
import { useSessionInputTranslation } from '@/hooks/useSessionInputTranslation'
import { useSessionRestart } from '@/hooks/useSessionRestart'
import {
    DEFAULT_PR_CHIP_DISPLAY,
    getPrimaryGithubPrRef,
    resolveGithubPrChipDisplay
} from '@berry/protocol'
import { formatGithubPrChipDetailParts } from '@/components/SessionPrChip'
import { useMachines } from '@/hooks/queries/useMachines'
import { useMachineLabels } from '@/hooks/useMachineLabels'
import { formatAbsoluteDateTime, formatRelativeTime } from '@/lib/relativeTime'
import { useSessionHeaderMetadata } from '@/hooks/useSessionHeaderMetadata'
import { formatSessionHeaderTimestamp } from '@/lib/sessionHeaderTimestamp'
import { selectMobileSessionHeaderSecondary } from '@/lib/sessionHeaderMobileMetadata'
import { useMinuteTick } from '@/hooks/useMinuteTick'
import { useNarrowViewport } from '@/hooks/useNarrowViewport'

/** Same preference order as session-list chips: display label → host → short id. */
export function resolveSessionHeaderMachineLabel(
    session: Session,
    labelsById: Record<string, string>
): string | null {
    const machineId = session.metadata?.machineId?.trim() || null
    if (machineId && labelsById[machineId]) {
        return labelsById[machineId]
    }
    const host = session.metadata?.host?.trim()
    if (host) {
        return host
    }
    if (machineId) {
        return machineId.slice(0, 8)
    }
    return null
}

function FilesIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <path d="M14 2H7a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
            <path d="M14 2v6h6" />
        </svg>
    )
}

function ConciseViewIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
            <path d="M8 9h8" />
            <path d="M8 13h5" />
        </svg>
    )
}

function headerToggleClass(active: boolean): string {
    return `flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-colors ${
        active
            ? 'bg-[var(--app-button)] text-[var(--app-button-text)] hover:opacity-90'
            : 'text-[var(--app-hint)] hover:bg-[var(--app-secondary-bg)] hover:text-[var(--app-fg)]'
    }`
}

function TerminalIcon(props: { className?: string }) {
    return (
        <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={props.className}>
            <polyline points="4 17 10 11 4 5" />
            <line x1="12" y1="19" x2="20" y2="19" />
        </svg>
    )
}

function LedgerIcon(props: { className?: string }) {
    return (
        <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={props.className}>
            <rect x="5" y="3" width="14" height="18" rx="2" />
            <path d="M9 8h6M9 12h6M9 16h4" />
        </svg>
    )
}

function MoreVerticalIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="currentColor"
            className={props.className}
        >
            <circle cx="12" cy="5" r="2" />
            <circle cx="12" cy="12" r="2" />
            <circle cx="12" cy="19" r="2" />
        </svg>
    )
}

function ModelChangingStatus() {
    const { t } = useTranslation()
    return (
        <span data-testid="session-header-model-changing" className="inline-flex items-center gap-1" title={t('session.modelChange.pendingTooltip')}>
            <span aria-hidden="true" className="h-2.5 w-2.5 shrink-0 animate-spin rounded-full border border-current border-r-transparent" />
            <span>{t('session.modelChange.pending')}</span>
        </span>
    )
}

export function SessionHeader(props: {
    session: Session
    /** Latest-turn changed files + line stats, shown in the session top bar. */
    fileChanges?: FileChangeSummary | null
    serviceTier?: string | null
    onBack: () => void
    onToggleFiles?: () => void
    filesActive?: boolean
    onToggleOutline?: () => void
    outlineActive?: boolean
    /** Only set on a bot's home chat: opens that bot's ledger. */
    onToggleLedger?: () => void
    ledgerActive?: boolean
    /** Things waiting on the owner in the bot's ledger; shown on the toggle. */
    ledgerBadge?: number
    onToggleConciseView?: () => void
    conciseViewActive?: boolean
    onToggleTerminal?: () => void
    terminalActive?: boolean
    api: ApiClient | null
    titleSuggestionAvailable?: boolean
    canReopen?: boolean
    reopenDisabledReason?: string
    reopenHint?: string
    onSessionDeleted?: () => void
    onSessionReopened?: (newSessionId: string) => void | Promise<void>
}) {
    const { t, locale } = useTranslation()
    const queryClient = useQueryClient()
    const { addToast } = useToast()
    const { session, api, onSessionDeleted, onSessionReopened } = props
    const title = useMemo(() => getSessionTitle(session), [session])
    const projectPath = getSessionProjectPath(session.metadata)
    const projectLabel = projectPath ? getSessionProjectLabel(projectPath) : null
    const worktreeBranch = session.metadata?.worktree?.branch?.trim() || null
    const { preferences: headerMetadata } = useSessionHeaderMetadata()
    const modelLabel = getSessionModelLabel(session)
    const isModelChanging = useIsMutating({
        mutationKey: sessionModelMutationKey(session.id),
        exact: true,
    }) > 0
    const agentFlavor = session.metadata?.flavor ?? null
    const agentLabel = agentFlavor?.trim() || null
    const reasoningEffort = getReasoningEffortForFlavor(
        agentFlavor,
        session.modelReasoningEffort,
        session.effort
    )
    const reasoningLabel = reasoningEffort
        ? formatReasoningLabel(reasoningEffort, headerMetadata.showLabels)
        : null
    // Match expected Fast badge semantics (#1004): only explicit service tier, no effort/model heuristics.
    const showFastBadge = agentFlavor === 'codex' && isFastServiceTier(props.serviceTier ?? session.serviceTier)
    const createdAtLabel = headerMetadata.createdAt ? formatSessionHeaderTimestamp(session.createdAt, locale) : null
    const updatedAtLabel = headerMetadata.updatedAt ? formatSessionHeaderTimestamp(session.updatedAt, locale) : null
    const codexSessionId = session.metadata?.flavor === 'codex'
        ? session.metadata.codexSessionId?.trim() || null
        : null
    const piSessionId = session.metadata?.flavor === 'pi'
        ? session.metadata.piSessionId?.trim() || null
        : null
    const { machines } = useMachines(api, Boolean(api))
    const machineLabelsById = useMachineLabels(machines)
    const machineLabel = useMemo(
        () => resolveSessionHeaderMachineLabel(session, machineLabelsById),
        [session, machineLabelsById]
    )
    const lastActiveAt = session.activeAt || session.updatedAt || session.createdAt
    // Relative labels cross minute/hour boundaries without new patches; tick
    // once a minute so "just now" does not freeze forever on inactive sessions.
    const relativeTimeTick = useMinuteTick(headerMetadata.lastActive)
    const ageLabel = useMemo(
        () => (headerMetadata.lastActive && lastActiveAt > 0 ? formatRelativeTime(lastActiveAt, t) : null),
        [headerMetadata.lastActive, lastActiveAt, t, relativeTimeTick]
    )
    const ageAbsolute = ageLabel ? formatAbsoluteDateTime(lastActiveAt) : null
    const mobileSecondary = selectMobileSessionHeaderSecondary({
        project: headerMetadata.project && projectLabel !== null,
        model: headerMetadata.model && modelLabel !== null,
        reasoning: headerMetadata.reasoning && reasoningLabel !== null,
        machine: headerMetadata.machine && machineLabel !== null,
        lastActive: ageLabel !== null,
        updatedAt: updatedAtLabel !== null,
        createdAt: createdAtLabel !== null,
        worktree: headerMetadata.worktree && Boolean(worktreeBranch),
        fastMode: headerMetadata.fastMode && showFastBadge,
    })
    const showMobileMetadata = (headerMetadata.agent && agentLabel !== null) || mobileSecondary !== null

    // Narrow layouts show one pane at a time: opening a conversation replaces
    // the list, so the keyboard focus and the screen reader's place have to
    // follow the content instead of staying on a row that is no longer there.
    // Wide layouts keep focus where the user put it (the list rail is still on
    // screen), so this only runs below the split breakpoint.
    const isNarrowViewport = useNarrowViewport()
    const titleHeadingRef = useRef<HTMLHeadingElement | null>(null)
    const [pageAnnouncement, setPageAnnouncement] = useState('')
    const announceTitleRef = useRef(title)
    announceTitleRef.current = title
    const announceRef = useRef(t)
    announceRef.current = t
    useEffect(() => {
        if (!isNarrowViewport) return
        const heading = titleHeadingRef.current
        if (!heading) return
        heading.focus({ preventScroll: true })
        setPageAnnouncement(announceRef.current('session.pageAnnounce', { title: announceTitleRef.current }))
    }, [isNarrowViewport, session.id])

    const [menuOpen, setMenuOpen] = useState(false)
    const [menuAnchorPoint, setMenuAnchorPoint] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
    const menuId = useId()
    const menuAnchorRef = useRef<HTMLButtonElement | null>(null)
    const [renameOpen, setRenameOpen] = useState(false)
    const [linkPrOpen, setLinkPrOpen] = useState(false)
    const [exportOpen, setExportOpen] = useState(false)
    const [archiveOpen, setArchiveOpen] = useState(false)
    const [deleteOpen, setDeleteOpen] = useState(false)
    const [openTraceOpen, setOpenTraceOpen] = useState(false)
    const showOpenTrace = isDeveloperModeOn()
    // Measuring tools read an open's timeline without opening the dialog.
    useEffect(() => {
        if (showOpenTrace) installSessionOpenTraceDebugHook()
    }, [showOpenTrace])
    const [isSyncingCodex, setIsSyncingCodex] = useState(false)
    const [isSyncingPi, setIsSyncingPi] = useState(false)
    const { features } = useFeatures(api)
    const githubPrAwarenessEnabled = Boolean(features?.githubPrAwareness.enabled)
    const prChipDisplay = features?.prChipDisplay
    const primaryPrRef = getPrimaryGithubPrRef(session.metadata?.externalRefs)
    const prClockTick = useMinuteTick(githubPrAwarenessEnabled && Boolean(primaryPrRef))
    const linkedPr = useMemo(() => {
        if (!githubPrAwarenessEnabled || !primaryPrRef) return null
        void prClockTick
        const nowMs = Date.now()
        const profile = prChipDisplay ?? DEFAULT_PR_CHIP_DISPLAY
        const display = resolveGithubPrChipDisplay(primaryPrRef, profile, nowMs)
        const parts = formatGithubPrChipDetailParts(primaryPrRef, display, t)
        return {
            glyph: parts.glyph,
            detail: parts.detail,
            href: primaryPrRef.url
        }
    }, [githubPrAwarenessEnabled, primaryPrRef, prChipDisplay, prClockTick, t])

    const { archiveSession, reopenSession, renameSession, upsertExternalRef, removePrimaryExternalRef, suggestSessionTitle, updateSessionSummary, setPinMode, deleteSession, isPending: isActionPending } = useSessionActions(
        api,
        session.id,
        session.metadata?.flavor ?? null
    )
    const isArchiving = useIsMutating({ mutationKey: sessionArchiveMutationKey(session.id), exact: true }) > 0
    // Keyed like the archive: a reopen started anywhere shows as in flight here.
    const isReopening = useIsMutating({ mutationKey: sessionReopenMutationKey(session.id), exact: true }) > 0
    const isPending = isActionPending || isArchiving
    // One session onto the build its machine's runner starts now — the entry the endpoint has always had and the page
    // never reached (2026-12-11 audit). It sits in the session's own menu, next to Archive, because that is where the
    // things that happen to this session are.
    const restart = useSessionRestart(api, session.id)

    const handleSetPinMode = async (mode: 'none' | 'project' | 'global') => {
        try {
            await setPinMode(mode)
        } catch (error) {
            addToast({
                title: t('session.action.pinFailed'),
                body: error instanceof Error ? error.message : t('dialog.error.default'),
                sessionId: session.id,
                url: `/sessions/${session.id}`
            })
        }
    }
    const inputTranslation = useSessionInputTranslation(api, session)
    const handleToggleTranslateInput = async () => {
        try {
            await inputTranslation.toggle()
        } catch (error) {
            addToast({
                title: t('dialog.error.default'),
                body: error instanceof Error ? error.message : t('dialog.error.default'),
                sessionId: session.id,
                url: `/sessions/${session.id}`
            })
        }
    }
    const historyRetentionPinned = session.metadata?.historyRetention === 'pinned'
    const handleToggleHistoryRetention = async () => {
        if (!api) return
        const next = historyRetentionPinned ? 'standard' : 'pinned'
        try {
            await api.setSessionHistoryRetention(session.id, next)
        } catch (error) {
            addToast({
                title: t('dialog.error.default'),
                body: error instanceof Error ? error.message : t('dialog.error.default'),
                sessionId: session.id,
                url: `/sessions/${session.id}`
            })
        }
    }
    // tiann/hapi#893: surface the scratchlist entry count in the
    // delete-confirm copy so the operator knows what cascades when they
    // confirm. Read-only hook reuses the cache filled by SessionChat -
    // no extra network when both components are mounted.
    const scratchlistCount = useScratchlistCount(session.id, api)
    // The detail `session` carries no attached job; the list row does, and the hub refuses to delete
    // while a *live* one outlives the session (heartbeat inside `ATTACHED_JOB_STALE_MS` — the same
    // criterion the hub's delete asks by since v29.248). A zombie row is named by nobody and blocks
    // nothing: the hub cascades it. Whether a leftover record may be erased is not decided here and
    // not read from this row either — the delete confirm asks the hub (`GET /sessions/:id/jobs`'s
    // `primaryState`, `DeleteSessionDialog`) and offers the erase only for `stale`, so this copy never
    // promises a sweep that the gate would refuse (2026-12-12 audit, B).
    const hubClock = useHubClock()
    const jobRow = useSessionListJobRow(session.id)
    // "Busy" is the hub's answer, aged on the hub's clock: `live` while the
    // deadline it sent has not passed, `stale` after (a record nobody names and
    // nothing blocks), `none` with no running row. The list asks for it
    // (`?jobStates=true`); a row that predates the switch falls back to the same
    // predicate the hub used.
    const hasRunningAttachedJob = sessionJobState(jobRow, hubClock?.nowOrNull()) === 'live'
    // A bot lives in its home chat: archiving or deleting that conversation archives the bot too, and both confirmations say so.
    const botHomeChat = useBotHomeChatGuard(api, session.id)
    const deleteDescription = `${scratchlistCount > 0
        ? `${t('dialog.delete.description', { name: title })} ${t(
            scratchlistCount === 1
                ? 'dialog.delete.scratchlist.one'
                : 'dialog.delete.scratchlist.other',
            { n: String(scratchlistCount) }
        )}`
        : t('dialog.delete.description', { name: title })}${hasRunningAttachedJob
        ? ` ${t('dialog.delete.attachedJob')}`
        : ''}${botHomeChat.deleteWarning
        ? ` ${botHomeChat.deleteWarning}`
        : ''}`

    const handleDelete = async () => {
        // Let the dialog see the error it knows how to answer: a 409
        // `attached_job_running` carries the job, and flattening it into a plain
        // `Error` here made the copy generic (2026-12-11 audit).
        await deleteSession()
        // The conversation first; only once it is gone does the bot that lived in it go with it.
        await botHomeChat.archiveBotAfterRemoval()
        onSessionDeleted?.()
    }

    // The reopen runs keyed in the mutation cache, and its failure is reported
    // to the app's failure dialog by the mutation itself, not here.
    const handleReopen = async () => {
        if (isReopening || isSessionReopening(queryClient, session.id)) return
        try {
            const result = await reopenSession()
            if (result.sessionId && result.sessionId !== session.id) {
                retargetSharePendingTransfer(session.id, result.sessionId)
                await onSessionReopened?.(result.sessionId)
            }
        } catch {
            // Reported by the mutation (useSessionActions).
        }
    }

    const handleSyncCodex = async () => {
        if (!api || !codexSessionId || isSyncingCodex || session.active) return

        setIsSyncingCodex(true)
        try {
            // 中文注释：手动同步必须携带当前会话归属机器和目录；多台 runner 在线时后端不能靠猜。
            const result = await api.syncCodexSession({
                sessionIds: [codexSessionId],
                cwd: typeof session.metadata?.path === 'string' ? session.metadata.path : undefined,
                machineId: typeof session.metadata?.machineId === 'string' ? session.metadata.machineId : undefined
            })
            if (!result.success) {
                throw new Error(result.error || t('codexSync.failed.body'))
            }

            markCodexSessionsImported([codexSessionId])
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: queryKeys.session(session.id) }),
                queryClient.invalidateQueries({ queryKey: queryKeys.messages(session.id) }),
                queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
            ])
            addToast({
                title: t('codexSync.manual.success.title'),
                body: (result.syncedCount ?? 1) === 0
                    ? t('codexSync.manual.success.noNewMessages')
                    : t('codexSync.manual.success.body', { n: result.syncedCount ?? 1 }),
                sessionId: session.id,
                url: `/sessions/${session.id}`
            })
        } catch (error) {
            addToast({
                title: t('codexSync.manual.failed.title'),
                body: error instanceof Error ? error.message : t('codexSync.failed.body'),
                sessionId: session.id,
                url: `/sessions/${session.id}`
            })
        } finally {
            setIsSyncingCodex(false)
        }
    }

    const handleSyncPi = async () => {
        if (!api || !piSessionId || session.active || isSyncingPi) return

        setIsSyncingPi(true)
        try {
            const result = await api.importPiSessions({
                sessionIds: [piSessionId],
                cwd: typeof session.metadata?.path === 'string' ? session.metadata.path : undefined,
                machineId: typeof session.metadata?.machineId === 'string' ? session.metadata.machineId : undefined
            })
            const imported = result.results.find((item) => item.piSessionId === piSessionId)
            if (imported?.error) {
                const message = imported.error.code === 'transcript_diverged'
                    ? t('piImport.error.diverged')
                    : imported.error.code === 'session_active'
                        ? t('piImport.error.active')
                        : imported.error.message
                throw new Error(message)
            }
            if (!imported) throw new Error(result.error || t('piImport.failed.body'))

            await Promise.all([
                queryClient.invalidateQueries({ queryKey: queryKeys.session(session.id) }),
                queryClient.invalidateQueries({ queryKey: queryKeys.messages(session.id) }),
                queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
            ])
            addToast({
                title: t('piImport.manual.success.title'),
                body: (imported.appended ?? 0) === 0
                    ? t('piImport.manual.success.noNewMessages')
                    : t('piImport.manual.success.body', { n: imported.appended ?? 0 }),
                sessionId: session.id,
                url: `/sessions/${session.id}`
            })
        } catch (error) {
            addToast({
                title: t('piImport.manual.failed.title'),
                body: error instanceof Error ? error.message : t('piImport.failed.body'),
                sessionId: session.id,
                url: `/sessions/${session.id}`
            })
        } finally {
            setIsSyncingPi(false)
        }
    }

    const handleMenuToggle = () => {
        if (!menuOpen && menuAnchorRef.current) {
            const rect = menuAnchorRef.current.getBoundingClientRect()
            setMenuAnchorPoint({ x: rect.left + rect.width / 2, y: rect.bottom })
        }
        setMenuOpen((open) => !open)
    }

    // In Telegram, don't render header (Telegram provides its own)
    if (isTelegramApp()) {
        return null
    }

    return (
        <>
            <div className="min-w-0 w-full max-w-full overflow-x-hidden bg-[var(--app-bg)] pt-[var(--route-safe-area-top,env(safe-area-inset-top))]">
                <div className="mx-auto flex w-full max-w-content min-w-0 items-center gap-1.5 py-2.5 pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] sm:gap-2 sm:p-3">
                    {/* Back button */}
                    <button
                        type="button"
                        onClick={props.onBack}
                        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--app-hint)] transition-colors hover:bg-[var(--app-secondary-bg)] hover:text-[var(--app-fg)]"
                    >
                        <svg
                            xmlns="http://www.w3.org/2000/svg"
                            width="20"
                            height="20"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                        >
                            <polyline points="15 18 9 12 15 6" />
                        </svg>
                    </button>

                    {/* Session info - two lines: title and path. The title is the
                        page's h1 (the shell's other panes carry their own) and the
                        focus target of a narrow-screen entry into the conversation. */}
                    <div className="min-w-0 flex-1">
                        <h1
                            ref={titleHeadingRef}
                            tabIndex={-1}
                            data-testid="session-title-heading"
                            className="truncate font-semibold outline-none"
                        >
                            {title}
                        </h1>
                        {/* One line under the title: the connection light, then the fields, then the picker that
                            says which fields are worth the room. */}
                        <div className="flex min-w-0 items-center gap-2">
                            <SessionPresenceIndicator active={session.active} />
                            <div className="min-w-0 flex-1">
                            {showMobileMetadata ? (
                                <div className="flex min-w-0 flex-nowrap items-center gap-2 overflow-hidden text-xs text-[var(--app-hint)] sm:hidden">
                                    {headerMetadata.agent && agentLabel ? (
                                        <span className="inline-flex shrink-0 items-center gap-1">
                                            <AgentFlavorIcon flavor={session.metadata?.flavor} className="h-3.5 w-3.5 shrink-0 -translate-y-px" />
                                            {agentLabel}
                                        </span>
                                    ) : null}
                                    {mobileSecondary === 'project' && projectLabel ? <span className="truncate" title={projectPath ?? undefined}>{headerMetadata.showLabels ? `${t('session.item.project')}: ` : ''}{projectLabel}</span> : null}
                                    {mobileSecondary === 'model' && modelLabel ? <span className="inline-flex truncate items-center gap-1.5">{headerMetadata.showLabels ? `${t(modelLabel.key)}: ` : ''}{modelLabel.value}{isModelChanging ? <ModelChangingStatus /> : null}</span> : null}
                                    {mobileSecondary === 'reasoning' && reasoningLabel ? <span className="truncate">{reasoningLabel}</span> : null}
                                    {mobileSecondary === 'machine' && machineLabel ? <span className="truncate">{headerMetadata.showLabels ? `${t('session.item.machine')}: ` : ''}{machineLabel}</span> : null}
                                    {mobileSecondary === 'lastActive' && ageLabel ? <span className="truncate" title={ageAbsolute ?? undefined}>{ageLabel}</span> : null}
                                    {mobileSecondary === 'updatedAt' && updatedAtLabel ? <span className="truncate">{headerMetadata.showLabels ? `${t('session.header.updatedAt')}: ` : ''}{updatedAtLabel}</span> : null}
                                    {mobileSecondary === 'createdAt' && createdAtLabel ? <span className="truncate">{headerMetadata.showLabels ? `${t('session.header.createdAt')}: ` : ''}{createdAtLabel}</span> : null}
                                    {mobileSecondary === 'worktree' && worktreeBranch ? <span className="truncate">{headerMetadata.showLabels ? `${t('session.item.worktree')}: ` : ''}{worktreeBranch}</span> : null}
                                    {mobileSecondary === 'fastMode' ? <span className="truncate text-[#34C759]">fast</span> : null}
                                </div>
                            ) : null}
                            <div className="hidden flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-[var(--app-hint)] sm:flex">
                                {headerMetadata.agent && agentLabel ? (
                                    <span className="inline-flex items-center gap-1">
                                        <AgentFlavorIcon flavor={session.metadata?.flavor} className="h-3.5 w-3.5 shrink-0 -translate-y-px" />
                                        {agentLabel}
                                    </span>
                                ) : null}
                                {headerMetadata.project && projectLabel ? (
                                    <span data-testid="session-header-project" className="max-w-[12rem] truncate" title={projectPath ?? undefined}>
                                        {headerMetadata.showLabels ? `${t('session.item.project')}: ` : ''}{projectLabel}
                                    </span>
                                ) : null}
                                {headerMetadata.machine && machineLabel ? (
                                    <span data-testid="session-header-machine" className="max-w-[12rem] truncate" title={machineLabel}>
                                        {headerMetadata.showLabels ? `${t('session.item.machine')}: ` : ''}{machineLabel}
                                    </span>
                                ) : null}
                                {ageLabel ? (
                                    <span data-testid="session-header-age" title={ageAbsolute ?? undefined}>
                                        {ageLabel}
                                    </span>
                                ) : null}
                                {headerMetadata.model && modelLabel ? (
                                    <span className="inline-flex items-center gap-1.5">
                                        <span>{headerMetadata.showLabels ? `${t(modelLabel.key)}: ` : ''}{modelLabel.value}</span>
                                        {isModelChanging ? <ModelChangingStatus /> : null}
                                    </span>
                                ) : null}
                                {headerMetadata.reasoning && reasoningLabel ? (
                                    <span data-testid="session-header-reasoning">
                                        {reasoningLabel}
                                    </span>
                                ) : null}
                                {headerMetadata.fastMode && showFastBadge ? (
                                    <span data-testid="session-header-fast" className="text-[#34C759]">
                                        fast
                                    </span>
                                ) : null}
                                {createdAtLabel ? <span>{headerMetadata.showLabels ? `${t('session.header.createdAt')}: ` : ''}{createdAtLabel}</span> : null}
                                {updatedAtLabel ? <span>{headerMetadata.showLabels ? `${t('session.header.updatedAt')}: ` : ''}{updatedAtLabel}</span> : null}
                                {headerMetadata.worktree && worktreeBranch ? (
                                    <span>{headerMetadata.showLabels ? `${t('session.item.worktree')}: ` : ''}{worktreeBranch}</span>
                                ) : null}
                            </div>
                            </div>
                        </div>
                        <SessionHeaderWorkStatus todos={session.todos} fileChanges={props.fileChanges} />
                    </div>

                    {props.onToggleFiles ? (
                        <button
                            type="button"
                            onClick={props.onToggleFiles}
                            className={headerToggleClass(props.filesActive ?? false)}
                            title={props.filesActive ? t('session.view.returnToChat') : t('session.title')}
                            aria-label={props.filesActive ? t('session.view.returnToChat') : t('session.title')}
                            aria-pressed={props.filesActive ?? false}
                        >
                            <FilesIcon />
                        </button>
                    ) : null}

                    {props.onToggleConciseView ? (
                        <button
                            type="button"
                            onClick={props.onToggleConciseView}
                            className={headerToggleClass(props.conciseViewActive ?? false)}
                            title={props.conciseViewActive ? t('session.conciseView.disable') : t('session.conciseView.enable')}
                            aria-label={props.conciseViewActive ? t('session.conciseView.disable') : t('session.conciseView.enable')}
                            aria-pressed={props.conciseViewActive ?? false}
                        >
                            <ConciseViewIcon />
                        </button>
                    ) : null}

                    {/* From phones down the ledger is reached through the row under the header (BotLedgerBar); the header has no room for a sixth icon. */}
                    {props.onToggleLedger ? (
                        <span className="hidden sm:contents" data-testid="session-header-ledger-slot">
                            <button
                                type="button"
                                onClick={props.onToggleLedger}
                                className={`relative shrink-0 ${headerToggleClass(props.ledgerActive ?? false)}`}
                                title={props.ledgerActive ? t('bots.ledger.close') : t('bots.ledger.open')}
                                aria-label={props.ledgerActive ? t('bots.ledger.close') : t('bots.ledger.open')}
                                aria-pressed={props.ledgerActive ?? false}
                                data-testid="session-header-ledger"
                                data-ledger-entry=""
                            >
                                <LedgerIcon />
                                {(props.ledgerBadge ?? 0) > 0 ? (
                                    <span
                                        className="absolute -right-0.5 -top-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-red-600 px-1 text-[10px] font-semibold leading-none text-white tabular-nums"
                                        data-testid="session-header-ledger-badge"
                                    >
                                        <span className="sr-only">{t('bots.needsYou.badge', { count: props.ledgerBadge ?? 0 })}</span>
                                        <span aria-hidden="true">{(props.ledgerBadge ?? 0) > 99 ? '99+' : props.ledgerBadge}</span>
                                    </span>
                                ) : null}
                            </button>
                        </span>
                    ) : null}

                    {props.onToggleTerminal ? (
                        <button
                            type="button"
                            onClick={props.onToggleTerminal}
                            className={headerToggleClass(props.terminalActive ?? false)}
                            title={t('chat.terminal')}
                            aria-label={t('chat.terminal')}
                            aria-pressed={props.terminalActive ?? false}
                        >
                            <TerminalIcon />
                        </button>
                    ) : null}

                    <button
                        type="button"
                        onClick={handleMenuToggle}
                        onPointerDown={(e) => e.stopPropagation()}
                        ref={menuAnchorRef}
                        aria-haspopup="menu"
                        aria-expanded={menuOpen}
                        aria-controls={menuOpen ? menuId : undefined}
                        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--app-hint)] transition-colors hover:bg-[var(--app-secondary-bg)] hover:text-[var(--app-fg)]"
                        title={t('session.more')}
                    >
                        <MoreVerticalIcon />
                    </button>
                </div>
            </div>

            {/* Announces the page a narrow-screen entry just landed on; the
                heading takes focus, this says what it is for screen readers
                that do not read the focused heading's role aloud. */}
            <div role="status" aria-live="polite" className="sr-only" data-testid="session-page-announcement">
                {pageAnnouncement}
            </div>

            <SessionActionMenu
                isOpen={menuOpen}
                onClose={() => setMenuOpen(false)}
                sessionId={session.id}
                sessionTitle={title}
                sessionActive={session.active}
                canArchive={session.active || isLiveLifecycleState(session.metadata?.lifecycleState)}
                sessionPinned={Boolean(session.pinned)}
                sessionGlobalPinned={Boolean(session.globalPinned)}
                onRename={() => setRenameOpen(true)}
                onLinkPr={githubPrAwarenessEnabled ? () => setLinkPrOpen(true) : undefined}
                linkedPr={linkedPr}
                readTarget={session}
                onToggleTranslateInput={inputTranslation.visible ? () => void handleToggleTranslateInput() : undefined}
                translateInputEnabled={inputTranslation.enabled}
                onToggleHistoryRetention={api ? () => void handleToggleHistoryRetention() : undefined}
                historyRetentionPinned={historyRetentionPinned}
                onSetPinMode={api ? (mode) => void handleSetPinMode(mode) : undefined}
                onExport={() => setExportOpen(true)}
                onSyncCodex={api && codexSessionId && !session.active ? handleSyncCodex : undefined}
                onSyncPi={api && piSessionId && !session.active ? handleSyncPi : undefined}
                onShowOpenTrace={showOpenTrace ? () => setOpenTraceOpen(true) : undefined}
                onToggleOutline={props.onToggleOutline}
                outlineActive={props.outlineActive ?? false}
                onArchive={() => setArchiveOpen(true)}
                onRestartSession={session.active ? restart.ask : undefined}
                restartDisabledReason={restart.stage === 'starting' ? t('dialog.sessionRestart.confirming') : undefined}
                onReopen={props.canReopen === false ? undefined : handleReopen}
                reopenDisabledReason={isReopening ? t('session.restoring') : props.reopenDisabledReason}
                reopenHint={props.reopenHint}
                onDelete={() => setDeleteOpen(true)}
                anchorPoint={menuAnchorPoint}
                menuId={menuId}
            />

            <SessionOpenTraceDialog
                isOpen={openTraceOpen}
                onClose={() => setOpenTraceOpen(false)}
                sessionId={session.id}
            />

            <RestartSessionDialog
                restart={restart}
                sessionId={session.id}
                sessionName={title}
                machineId={session.metadata?.machineId}
                machineName={machineLabel ?? undefined}
            />

            <RenameSessionDialog
                isOpen={renameOpen}
                onClose={() => setRenameOpen(false)}
                currentName={title}
                currentTitleLocked={session.metadata?.titleLocked === true}
                sessionId={session.id}
                onRename={renameSession}
                onSuggestTitle={api && props.titleSuggestionAvailable ? suggestSessionTitle : undefined}
                onUpdateSummary={api && props.titleSuggestionAvailable ? updateSessionSummary : undefined}
                isPending={isPending}
            />

            <LinkPrDialog
                isOpen={linkPrOpen}
                onClose={() => setLinkPrOpen(false)}
                currentPrimaryLabel={primaryPrRef ? `${primaryPrRef.repo}#${primaryPrRef.number}` : null}
                onUpsert={upsertExternalRef}
                onRemovePrimary={primaryPrRef ? removePrimaryExternalRef : undefined}
                isPending={isPending}
            />

            <SessionExportDialog
                isOpen={exportOpen}
                onClose={() => setExportOpen(false)}
                sessionId={session.id}
                api={api}
            />

            <ArchiveSessionDialog
                isOpen={archiveOpen}
                onClose={() => setArchiveOpen(false)}
                sessionId={session.id}
                sessionName={title}
                active={session.active}
                // The conversation first; only once it is gone does the bot that lived in it go with it.
                onConfirm={async () => {
                    await archiveSession()
                    await botHomeChat.archiveBotAfterRemoval()
                }}
                warning={botHomeChat.archiveWarning}
                isPending={isPending || botHomeChat.isArchivingBot}
            />

            <DeleteSessionDialog
                isOpen={deleteOpen}
                sessionId={session.id}
                api={api}
                onClose={() => setDeleteOpen(false)}
                description={deleteDescription}
                onConfirm={handleDelete}
                isPending={isPending || botHomeChat.isArchivingBot}
            />
        </>
    )
}
