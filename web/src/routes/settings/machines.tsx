import { MachineRecoveryStatusSchema, type MachineRecoveryItem, type MachineRecoveryStatus, type UpdateHubSettingsRequest } from '@berry/protocol/apiTypes'
import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { canUpgradeRunnerOverWire } from '@berry/protocol/runnerCapabilities'
import { safeCopyToClipboard } from '@/lib/clipboard'
import type { AttendedUpgradeNotice } from '@berry/protocol/apiTypes'
import { useAttendedUpgrades } from '@/hooks/queries/useAttendedUpgrades'
import { useNavigate } from '@tanstack/react-router'
import { MACHINE_DISPLAY_NAME_MAX_LENGTH } from '@berry/protocol'
import type { AgentModelConfigMachineStatus } from '@berry/protocol/agentModelConfig'
import { useAgentUpgrade } from '@/hooks/useAgentUpgrade'
import { useHubUpgrade } from '@/hooks/useHubUpgrade'
import { HubUpgradeCard } from '@/components/settings/HubUpgradeCard'
import { publishedAgentVersion } from './agentUpdate'
import { ApiError, type ApiClient } from '@/api/client'
import type { Machine } from '@/types/api'
import { useAppContext } from '@/lib/app-context'
import { useTranslation } from '@/lib/use-translation'
import { useMachines } from '@/hooks/queries/useMachines'
import { useSessions } from '@/hooks/queries/useSessions'
import { getMachineTitle } from '@/hooks/useMachineLabels'
import { useSessionRestartAll } from '@/hooks/useSessionRestartAll'
import { queryKeys } from '@/lib/query-keys'
import { getSessionTitle } from '@/lib/sessionTitle'
import { cn } from '@/lib/utils'
import { stateLabel } from '@/components/settings/agentModelConfigLabels'
import { getNamespaceFromToken } from '@/components/settings/SettingsNav'
import { RestartSessionsDialog } from '@/components/settings/RestartSessionsDialog'
import { Button } from '@/components/ui/button'
import { RunnerUpgradeModeSelect, type RunnerUpgradeMode } from '@/components/RunnerUpgradeModeSelect'
import { RefreshIcon } from '@/components/icons'
import { SettingsPageContent, SettingsRow, SettingsSection, SettingsSwitch } from '@/components/settings/SettingsPrimitives'
import { MachineHealthCard } from '@/components/settings/MachineHealthCard'

const MACHINES_COPIED_FEEDBACK_MS = 2_000

/** Read-only: how far this machine is with the hub's model configuration; leads to the page that manages it. */
function ModelConfigBadge(props: { status: AgentModelConfigMachineStatus }) {
    const { t } = useTranslation()
    const navigate = useNavigate()
    return (
        <button
            type="button"
            onClick={() => navigate({ to: '/settings/models' })}
            className="mt-0.5 block max-w-full truncate text-left text-xs text-[var(--app-hint)] hover:text-[var(--app-link)]"
        >
            {t('settings.models.badge', { state: stateLabel(t, props.status.state) })}
        </button>
    )
}

// ── RFC 002: the machine's recovery report ─────────────────────────────────────
//
// Read-only, one line of truth per machine: what the hub's recovery coordinator still owes this
// machine's sessions. Reading the report (`GET /api/machines/:id/recovery`) starts nothing —
// "Check again" re-reads it, it does not retry a recovery (RFC 002 §6). A hub from before the
// route answers `404`; that is "cannot say", never "nothing outstanding" — a silent zero would be
// the false success RFC 002 §5 forbids. Authorization is the hub's to enforce per namespace: this
// page asks only for machines its own `/api/machines` answer already scoped to the reader.

export type { MachineRecoveryItem, MachineRecoveryStatus }
const MACHINE_RECOVERY_STATUSES: ReadonlySet<MachineRecoveryStatus> = new Set(MachineRecoveryStatusSchema.options)

/** Review first, then waiting, then the work in hand; the settled kinds last (RFC 002 §2). */
const RECOVERY_DISPLAY_ORDER: Record<MachineRecoveryStatus, number> = {
    attention: 0,
    uncertain: 1,
    waiting: 2,
    verifying: 3,
    executing: 4,
    pending: 5,
    recovered: 6,
    cancelled: 7,
}

export function isMachineRecoveryStatus(value: unknown): value is MachineRecoveryStatus {
    return typeof value === 'string' && MACHINE_RECOVERY_STATUSES.has(value as MachineRecoveryStatus)
}

/**
 * The hub's items, read defensively: a row this page cannot make out is dropped, not guessed at —
 * one malformed entry must not cost the report the entries it can read.
 */
export function parseMachineRecoveryItems(payload: unknown): MachineRecoveryItem[] {
    if (payload === null || typeof payload !== 'object') return []
    const items = (payload as { items?: unknown }).items
    if (!Array.isArray(items)) return []
    const parsed: MachineRecoveryItem[] = []
    for (const item of items) {
        if (item === null || typeof item !== 'object') continue
        const row = item as Record<string, unknown>
        if (typeof row.sessionId !== 'string' || !row.sessionId) continue
        if (typeof row.status !== 'string' || !row.status) continue
        if (typeof row.reason !== 'string') continue
        parsed.push({
            sessionId: row.sessionId,
            status: isMachineRecoveryStatus(row.status) ? row.status : 'attention',
            reason: row.reason,
            attempts: typeof row.attempts === 'number' && Number.isFinite(row.attempts)
                ? Math.max(0, Math.trunc(row.attempts))
                : 0,
            nextCheckAt: typeof row.nextCheckAt === 'number' && Number.isFinite(row.nextCheckAt)
                ? row.nextCheckAt
                : null,
            updatedAt: typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt) ? row.updatedAt : 0,
        })
    }
    return parsed
}

export type MachineRecoveryCounts = {
    total: number
    /** Back and verified: the session is usable again — not a finished task. */
    recovered: number
    /** Still being checked: pending, executing or verifying. */
    inProgress: number
    waiting: number
    /** Needs a person: uncertain or attention (RFC 002 §2 — 待确认 / 需处理). */
    review: number
    cancelled: number
}

export function summarizeMachineRecovery(items: MachineRecoveryItem[]): MachineRecoveryCounts {
    const counts: MachineRecoveryCounts = { total: items.length, recovered: 0, inProgress: 0, waiting: 0, review: 0, cancelled: 0 }
    for (const item of items) {
        if (item.status === 'recovered') counts.recovered++
        else if (item.status === 'cancelled') counts.cancelled++
        else if (item.status === 'waiting') counts.waiting++
        else if (item.status === 'uncertain' || item.status === 'attention') counts.review++
        else counts.inProgress++
    }
    return counts
}

/** The open recovery items, needs-check first; the settled kinds are the counts' to report. */
export function outstandingMachineRecovery(items: MachineRecoveryItem[]): MachineRecoveryItem[] {
    return items
        .filter((item) => item.status !== 'recovered' && item.status !== 'cancelled')
        .sort((a, b) => (
            RECOVERY_DISPLAY_ORDER[a.status] - RECOVERY_DISPLAY_ORDER[b.status]
            || a.sessionId.localeCompare(b.sessionId)
        ))
}

function machineRecoveryStatusKey(status: MachineRecoveryStatus): string {
    return `settings.machines.recovery.status.${status}`
}

/**
 * The item's reason in the reader's words when a sentence exists for the code the hub wrote,
 * and the code itself when it does not: evidence, never a paraphrase the hub did not give.
 */
function machineRecoveryReasonLabel(t: (key: string, params?: Record<string, string | number>) => string, reason: string): string {
    const key = `settings.machines.recovery.reason.${reason}`
    const translated = t(key)
    return translated !== key ? translated : reason
}

function MachineRecoveryReport(props: {
    api: ApiClient | null
    machineId: string
    /** The session's own name, the one the list and its page show it under; unknown names are omitted. */
    sessionTitleOf: (sessionId: string) => string | undefined
}) {
    const { t, locale } = useTranslation()
    const [showRest, setShowRest] = useState(false)
    const query = useQuery({
        queryKey: ['machines', 'recovery', props.machineId],
        queryFn: async ({ signal }) => {
            if (!props.api) throw new Error('API unavailable')
            return parseMachineRecoveryItems(await props.api.getMachineRecovery(props.machineId, { signal }))
        },
        enabled: Boolean(props.api),
        retry: false,
        // While the hub still owes this machine sessions, the page asks for the report again —
        // a read, never a command. Nothing open: it stops asking.
        refetchInterval: (current) => (outstandingMachineRecovery(current.state.data ?? []).length > 0 ? 10_000 : false),
    })

    // 404 is a hub that cannot speak of recovery (an older one, or a machine it no longer knows):
    // said as that, not as a report of zero items.
    const unknownToThisHub = query.error instanceof ApiError && query.error.status === 404
    const readFailed = query.error !== null
    // "Check again" reads the report a moment sooner; it reruns nothing (RFC 002 §6).
    const recheckButton = (
        <button
            type="button"
            disabled={query.isFetching}
            onClick={() => void query.refetch()}
            className="rounded text-[var(--app-link)] hover:underline disabled:opacity-60"
        >
            {query.isFetching ? t('settings.machines.recovery.checking') : t('settings.machines.recovery.recheck')}
        </button>
    )
    const errorLine = (
        <div role="alert" className="mt-0.5 text-xs leading-snug text-red-600 dark:text-red-400">
            {t('settings.machines.recovery.error')}
            {' '}
            {recheckButton}
        </div>
    )
    const items = query.data
    // The report is only what the hub said. No answer yet, or nothing open: no line — and a read
    // that failed is said as a failure, never as an empty tally (a silent zero would be the false
    // success RFC 002 §5 forbids). A refetch that fails keeps the last report beside the failure.
    if (items === undefined || items.length === 0) {
        if (unknownToThisHub && items === undefined) {
            return (
                <div className="mt-0.5 text-xs leading-snug text-[var(--app-hint)]">
                    {t('settings.machines.recovery.unavailable')}
                </div>
            )
        }
        return readFailed ? errorLine : null
    }

    const counts = summarizeMachineRecovery(items)
    const outstanding = outstandingMachineRecovery(items)
    const needsCheck = outstanding.filter((item) => item.status === 'uncertain' || item.status === 'attention')
    const rest = outstanding.slice(Math.min(2, needsCheck.length))
    const fmt = (count: number) => new Intl.NumberFormat(locale).format(count)
    const countSegments = [
        counts.inProgress > 0 ? t('settings.machines.recovery.count.inProgress', { count: fmt(counts.inProgress) }) : '',
        counts.waiting > 0 ? t('settings.machines.recovery.count.waiting', { count: fmt(counts.waiting) }) : '',
        counts.review > 0 ? t('settings.machines.recovery.count.review', { count: fmt(counts.review) }) : '',
        counts.cancelled > 0 ? t('settings.machines.recovery.count.cancelled', { count: fmt(counts.cancelled) }) : '',
    ].filter(Boolean)
    const timeOf = (at: number) => new Intl.DateTimeFormat(locale, { timeStyle: 'short' }).format(at)

    const renderItem = (item: MachineRecoveryItem) => {
        const name = props.sessionTitleOf(item.sessionId)
        const segments = [
            name ?? '',
            t(machineRecoveryStatusKey(item.status)),
            machineRecoveryReasonLabel(t, item.reason),
            item.nextCheckAt !== null ? t('settings.machines.recovery.nextCheck', { time: timeOf(item.nextCheckAt) }) : '',
        ].filter(Boolean)
        return (
            <li
                key={item.sessionId}
                data-testid={`machine-recovery-item-${item.sessionId}`}
                className={item.status === 'uncertain' || item.status === 'attention'
                    ? 'text-[var(--app-fg)]'
                    : 'text-[var(--app-hint)]'}
            >
                {segments.join(' · ')}
            </li>
        )
    }

    return (
        <div className="mt-3 min-w-0 w-full border-t border-[var(--app-border)] pt-2.5 text-xs leading-relaxed text-[var(--app-hint)] [overflow-wrap:anywhere]" data-testid={`machine-recovery-${props.machineId}`}>
            {/* Plain text, like the online count: a tally that moves as the hub works is not a status
                to announce once per change (2026-12-11 audit). */}
            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                <span className="font-medium text-[var(--app-fg)]">
                    {t('settings.machines.recovery.summary', { recovered: fmt(counts.recovered), total: fmt(counts.total) })}
                </span>
                {recheckButton}
            </div>
            {countSegments.length > 0 ? (
                <div className="my-1.5 flex flex-wrap gap-1.5">
                    {countSegments.map(segment => <span key={segment} className="rounded-md bg-[var(--app-subtle-bg)] px-2 py-0.5">{segment}</span>)}
                </div>
            ) : null}
            {/* A recovered session is interactive again, not a finished task: the last turn's result may
                still be unknown. The report says so under the tally, once (RFC 002 §5, 宪法 C2). */}
            <p className="mt-0.5">{t('settings.machines.recovery.hint')}</p>
            {needsCheck.length > 0 ? (
                <ul className="mt-1 space-y-0.5">
                    {needsCheck.slice(0, 2).map(renderItem)}
                </ul>
            ) : null}
            {rest.length > 0 ? (
                <div className="mt-1">
                    <button
                        type="button"
                        aria-expanded={showRest}
                        onClick={() => setShowRest((value) => !value)}
                        className="rounded text-[var(--app-link)] hover:underline"
                    >
                        {showRest
                            ? t('settings.machines.recovery.hideOthers')
                            : t('settings.machines.recovery.showOthers', { count: fmt(rest.length) })}
                    </button>
                    {showRest ? (
                        <ul className="mt-1 space-y-0.5">
                            {rest.map(renderItem)}
                        </ul>
                    ) : null}
                </div>
            ) : null}
            {readFailed ? errorLine : null}
        </div>
    )
}

/**
 * Copy a command an operator has to run elsewhere. A command that cannot be selected on a phone is a screenshot; the
 * clipboard is what makes the row actionable, and the confirmation is what makes it trustworthy.
 */
function CopyCommandButton(props: { command: string }) {
    const { t } = useTranslation()
    const [copied, setCopied] = useState(false)
    return (
        <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
                void (async () => {
                    try {
                        await safeCopyToClipboard(props.command)
                        setCopied(true)
                        window.setTimeout(() => setCopied(false),MACHINES_COPIED_FEEDBACK_MS)
                    } catch {
                        setCopied(false)
                    }
                })()
            }}
        >
            {copied ? t('settings.machines.attended.copied') : t('settings.machines.attended.copy')}
        </Button>
    )
}

function MachineRow(props: {
    api: ApiClient | null
    machine: Machine
    modelConfig?: AgentModelConfigMachineStatus
    /** How many of this machine's sessions are running: the number "restart this machine's sessions" takes. */
    onlineCount: number
    onRestart?: () => void
    /** A restart of many is under way: the row's button is here, but not for pressing. */
    restartDisabled?: boolean
    canUpgradeRunner?: boolean
    /** This device cannot be upgraded over the wire: the row states it and carries the one command that does. */
    attended?: AttendedUpgradeNotice
    sessionTitleOf: (sessionId: string) => string | undefined
}) {
    const { t } = useTranslation()
    const queryClient = useQueryClient()
    const [editing, setEditing] = useState(false)
    const [draft, setDraft] = useState('')
    const [error, setError] = useState<string | null>(null)
    const upgrade = useAgentUpgrade(props.api, props.machine)
    const [upgradeMode, setUpgradeMode] = useState<RunnerUpgradeMode>('stalled')
    const [rechecking, setRechecking] = useState(false)
    async function recheckDevice() {
        setRechecking(true)
        try {
            await queryClient.invalidateQueries({ queryKey: queryKeys.machines }, { cancelRefetch: false })
        } finally {
            setRechecking(false)
        }
    }
    const savingRef = useRef(false)

    const label = getMachineTitle(props.machine)
    const host = props.machine.metadata?.host
    const platform = props.machine.metadata?.platform
    const subtitle = [host, platform].filter(Boolean).join(' · ')
    const cliVersion = props.machine.metadata?.happyCliVersion

    const officialSite = window.location.origin === 'https://berry.ucyy.cn'
    const release = useQuery({
        queryKey: ['berry-public-ota-version'],
        queryFn: ({ signal }) => publishedAgentVersion(signal),
        enabled: officialSite && Boolean(props.canUpgradeRunner),
        retry: false,
        staleTime: 60_000,
        refetchInterval: 300_000,
    })
    const atPublishedVersion = officialSite && !release.isError && Boolean(cliVersion && release.data === cliVersion)
    const checkOnly = officialSite && (atPublishedVersion || !release.data || release.isError)
    async function checkRelease() {
        const index = await release.refetch({ cancelRefetch: false })
        if (index.isError || !index.data) throw new Error('Network unavailable')
        if (index.data === cliVersion) return 'checked' as const
        // A check never turns into an install, including if the release changed during the request.
        if (checkOnly || index.data !== release.data) return 'available' as const
        return 'install' as const
    }

    const renameMutation = useMutation({
        mutationFn: async (displayName: string) => {
            if (!props.api) {
                throw new Error('API unavailable')
            }
            await props.api.renameMachine(props.machine.id, displayName)
        },
        onSuccess: () => {
            setEditing(false)
            setError(null)
            void queryClient.invalidateQueries({ queryKey: queryKeys.machines })
        },
        onError: () => setError(t('settings.machines.error')),
    })

    function startEditing() {
        setDraft(props.machine.metadata?.displayName ?? '')
        setError(null)
        setEditing(true)
    }

    function save() {
        // Disabling the focused input on submit forces a blur, so `save` is
        // reached twice for a single Enter. A ref (not `isPending`, which is a
        // render-timing-dependent closure value) keeps that to one request.
        if (savingRef.current) {
            return
        }
        const next = draft.trim()
        if (next === (props.machine.metadata?.displayName ?? '')) {
            setEditing(false)
            return
        }
        savingRef.current = true
        renameMutation.mutate(next, {
            onSettled: () => {
                savingRef.current = false
            },
        })
    }

    // The button names this machine: "Restart this machine's sessions" is the same label on every row, and a screen
    // reader listing them has nothing to tell one from another (WCAG 2.4.6 / 2.5.3). Naming one falls back to the
    // other when the machine is not fully known.
    const restartLabel = t('settings.machines.restartAll.machineButtonFor', { name: label })

    return (
        <div className="px-3 py-3">
            <div className="flex min-h-9 min-w-0 flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0 flex-1">
                    {editing ? (
                        <input
                            autoFocus
                            value={draft}
                            maxLength={MACHINE_DISPLAY_NAME_MAX_LENGTH}
                            disabled={renameMutation.isPending}
                            placeholder={host ?? t('settings.machines.namePlaceholder')}
                            aria-label={t('settings.machines.rename', { name: label })}
                            onChange={(event) => setDraft(event.target.value)}
                            onBlur={save}
                            onKeyDown={(event) => {
                                if (event.key === 'Enter') {
                                    event.preventDefault()
                                    save()
                                } else if (event.key === 'Escape') {
                                    event.preventDefault()
                                    setEditing(false)
                                    setError(null)
                                }
                            }}
                            className="w-full rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] px-2 py-1 text-sm text-[var(--app-fg)] outline-none focus:border-[var(--app-link)] disabled:opacity-60"
                        />
                    ) : (
                        <button
                            type="button"
                            onClick={startEditing}
                            aria-label={t('settings.machines.rename', { name: label })}
                            className="block w-full truncate text-left text-sm font-medium text-[var(--app-fg)] hover:text-[var(--app-link)]"
                        >
                            {label}
                        </button>
                    )}
                    {subtitle ? (
                        <div className="mt-0.5 truncate text-xs leading-snug text-[var(--app-hint)]">{subtitle}</div>
                    ) : null}
                    {props.modelConfig ? <ModelConfigBadge status={props.modelConfig} /> : null}
                    {cliVersion ? <div className="mt-1 flex flex-wrap items-center gap-2 text-xs">
                        <span className="font-medium tabular-nums">Berry Agent · {cliVersion}</span>
                        {props.machine.metadata?.runnerBuild ? <span className="rounded bg-[var(--app-subtle-bg)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--app-hint)]">构建 {props.machine.metadata.runnerBuild}</span> : null}
                        {atPublishedVersion && !upgrade.blocked ? <span className="text-[var(--app-hint)]">{t('settings.machines.ota.current')}</span> : null}
                    </div> : null}
                    {/* A device no OTA can reach: say which release it should take and give the command, instead of a
                        version number with no owner and no next step. */}
                    {props.attended ? (
                        <div
                            className="mt-1 rounded-lg border border-[var(--app-border)] bg-[var(--app-subtle-bg)] px-2 py-1.5 text-xs"
                            data-testid={`machine-attended-${props.machine.id}`}
                        >
                            <div className="font-medium text-[var(--app-fg)]">{t('settings.machines.attended.title')}</div>
                            <div className="mt-0.5 text-[var(--app-hint)]">
                                {props.attended.fromVersion
                                    ? t('settings.machines.attended.transition', {
                                        from: props.attended.fromVersion,
                                        to: props.attended.targetVersion,
                                    })
                                    : t('settings.machines.attended.versionUnknown', { to: props.attended.targetVersion })}
                            </div>
                            <div className="mt-1 flex flex-wrap items-center gap-2">
                                <code className="break-all rounded bg-[var(--app-bg)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--app-fg)]">
                                    {props.attended.command}
                                </code>
                                <CopyCommandButton command={props.attended.command} />
                            </div>
                            <div className="mt-0.5 text-[var(--app-hint)]">{t('settings.machines.attended.hint')}</div>
                        </div>
                    ) : null}
                </div>
                {/* One machine's sessions only: the same dialog, asked about this machine. The button is here whatever
                    the run is doing and says so with `disabled` — a button that vanishes moves the row and takes the
                    focus with it, while the same action at the top of the page is only disabled (2026-12-11 audit). */}
                <div className="flex min-w-0 flex-wrap items-center gap-2 sm:max-w-[60%] sm:justify-end">
                    {props.canUpgradeRunner ? (
                        <>
                        <RunnerUpgradeModeSelect
                            value={upgradeMode}
                            onChange={setUpgradeMode}
                            disabled={upgrade.blocked || (officialSite && release.isLoading)}
                            testId={`machine-upgrade-mode-${props.machine.id}`}
                        />
                        <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="min-w-0 max-w-full flex-1 sm:flex-none"
                            disabled={upgrade.blocked || (officialSite && release.isLoading)}
                            aria-label={`${t(checkOnly ? 'settings.machines.ota.check' : 'settings.machines.upgradeRunner')}: ${label}`}
                            onClick={() => void upgrade.start(officialSite ? checkRelease : undefined, upgradeMode)}
                        >
                            {upgrade.blocked && !upgrade.verify
                                ? t(checkOnly ? 'settings.machines.recovery.checking' : 'settings.machines.upgradingRunner')
                                : t(checkOnly ? 'settings.machines.ota.check' : 'settings.machines.upgradeRunner')}
                        </Button>
                        </>
                    ) : null}
                    {props.onRestart && props.onlineCount > 0 ? (
                        <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={props.restartDisabled}
                            aria-disabled={props.restartDisabled || undefined}
                            aria-label={restartLabel}
                            onClick={props.onRestart}
                        >
                            {/* Narrow screens: the Russian label alone is 29 characters and eats the row, so the phone
                                gets the glyph and the name stays in `aria-label`. */}
                            <RefreshIcon className="h-4 w-4 sm:hidden" />
                            <span className="hidden sm:inline">{t('settings.machines.restartAll.machineButton')}</span>
                        </Button>
                    ) : null}
                </div>
            </div>
            {upgrade.text ? (
                <div
                    role={upgrade.error ? 'alert' : 'status'}
                    className={upgrade.error
                        ? 'mt-2 rounded-lg bg-red-500/10 px-3 py-2 text-xs leading-relaxed text-red-700 dark:text-red-300'
                        : 'mt-1 text-xs text-[var(--app-hint)]'}
                >
                    {upgrade.text}
                    {upgrade.verify ? (
                        <button type="button" className="ml-2 underline" disabled={rechecking} onClick={recheckDevice}>
                            {t(rechecking ? 'settings.machines.recovery.checking' : 'settings.machines.recovery.recheck')}
                        </button>
                    ) : null}
                    {upgrade.dismiss ? (
                        <button type="button" className="ml-2 underline" onClick={upgrade.dismiss}>
                            {t('settings.machines.ota.dismiss')}
                        </button>
                    ) : null}
                </div>
            ) : null}
            <MachineHealthCard machine={props.machine} />
            <MachineRecoveryReport
                api={props.api}
                machineId={props.machine.id}
                sessionTitleOf={props.sessionTitleOf}
            />
            {error ? <div role="alert" className="mt-1 text-xs text-red-600 dark:text-red-400">{error}</div> : null}
        </div>
    )
}

export default function SettingsMachinesPage() {
    const { t, locale } = useTranslation()
    const { api, token } = useAppContext()
    const { machines, refetch } = useMachines(api, true)
    const [refreshing, setRefreshing] = useState(false)
    async function refreshMachines() {
        setRefreshing(true)
        try {
            await refetch()
        } finally {
            setRefreshing(false)
        }
    }
    // The same list the session list holds: the online ones are what a restart of everything takes.
    const { sessions } = useSessions(api)
    const restart = useSessionRestartAll(api)
    // What the dialog names as about to restart: this ask's sessions only, not the whole list's.
    const [restartScope, setRestartScope] = useState<{ machineIds?: string[] } | null>(null)
    const batchButtonRef = useRef<HTMLButtonElement | null>(null)
    // The hub's model configuration is the owner's to see; anyone else gets no badge and no request.
    const isOwner = getNamespaceFromToken(token ?? '') === 'default'
    const hubUpgrade = useHubUpgrade(api, isOwner)

    const queryClient = useQueryClient()
    const attended = useAttendedUpgrades()
    const hubSettingsQuery = useQuery({
        queryKey: queryKeys.hubSettings,
        queryFn: async ({ signal }) => {
            if (!api) throw new Error('API unavailable')
            return await api.getHubSettings({ signal })
        },
        enabled: Boolean(api) && isOwner,
        staleTime: 30_000,
        retry: false
    })
    const autoUpgradeMutation = useMutation({
        mutationFn: async (patch: UpdateHubSettingsRequest) => {
            if (!api) throw new Error('API unavailable')
            return await api.updateHubSettings(patch)
        },
        onSuccess: (data) => queryClient.setQueryData(queryKeys.hubSettings, data)
    })
    const modelConfig = useQuery({
        queryKey: queryKeys.agentModelConfig,
        queryFn: async ({ signal }) => {
            if (!api) throw new Error('API unavailable')
            return await api.getAgentModelConfig({ signal })
        },
        enabled: Boolean(api) && isOwner,
        retry: false,
    })

    const online = sessions.filter((session) => session.active)
    const onlineOf = (machineId: string) => online.filter((session) => session.metadata?.machineId === machineId).length
    const scopedCount = restartScope?.machineIds
        ? restartScope.machineIds.reduce((count, machineId) => count + onlineOf(machineId), 0)
        : online.length
    // A run or a confirm is the page's: a second ask would be refused (or, worse, taken as the first one's).
    const restartBusy = restart.stage !== 'idle'

    // Neither dialog has a `DialogTrigger`, so Radix hands focus back to the page body when one closes: put it on the
    // button that opened it (2026-12-11 audit). Only after a dialog was open — on the first render there is nothing to
    // give focus back from, and taking it on page load would move the reader away from the top of the page.
    const hadDialogRef = useRef(false)
    useEffect(() => {
        if (restart.stage !== 'idle') {
            hadDialogRef.current = true
            return
        }
        if (!hadDialogRef.current) return
        hadDialogRef.current = false
        batchButtonRef.current?.focus()
    }, [restart.stage])

    function askRestart(scope: { machineIds?: string[] }) {
        setRestartScope(scope)
        restart.ask(scope)
    }

    return (
        <SettingsPageContent description={t('settings.machines.description')}>
            {/* The header's line says what the button would take, so the confirm is not the first place the count
                appears. Plain text: a count that changes with every session patch is not a status to announce — it
                interrupted the page once per refresh (2026-12-11 audit). */}
            {isOwner ? (
                <SettingsSection>
                    <SettingsRow
                        label={t(
                            online.length === 1
                                ? 'settings.machines.restartAll.onlineCount.one'
                                : 'settings.machines.restartAll.onlineCount.other',
                            { count: new Intl.NumberFormat(locale).format(online.length) }
                        )}
                        trailing={
                            <Button
                                ref={batchButtonRef}
                                type="button"
                                variant="outline"
                                disabled={online.length === 0 || restartBusy}
                                onClick={() => askRestart({})}
                            >
                                {t('settings.machines.restartAll.button')}
                            </Button>
                        }
                    />
                </SettingsSection>
            ) : null}
            {/* The fleet's own convergence: a device that is behind cannot know it, so the hub asks it to take this
                build — the same signed OTA a manual upgrade uses, with no operator on that host. */}
            <SettingsSection title={t('settings.machines.autoUpgrade.title')}>
                <SettingsSwitch
                    label={t('settings.machines.autoUpgrade.label')}
                    description={autoUpgradeMutation.error instanceof Error
                        && autoUpgradeMutation.variables?.agentAutoUpgrade !== undefined
                        ? autoUpgradeMutation.error.message
                        : t('settings.machines.autoUpgrade.desc')}
                    checked={hubSettingsQuery.data?.agentAutoUpgrade !== false}
                    disabled={!isOwner || !hubSettingsQuery.data || autoUpgradeMutation.isPending}
                    onChange={(checked) => {
                        if (autoUpgradeMutation.isPending) return
                        autoUpgradeMutation.mutate({ agentAutoUpgrade: checked })
                    }}
                />
            </SettingsSection>
            {isOwner ? (
                <HubUpgradeCard controller={hubUpgrade} />
            ) : null}
            <SettingsSection title={t('settings.machines.section')}>
                <div className="flex items-center justify-between gap-2 border-b border-[var(--app-divider)] px-3 py-2">
                    <span className="text-xs text-[var(--app-hint)]">{t('settings.health.refreshHint')}</span>
                    <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={refreshing}
                        onClick={() => void refreshMachines()}
                    >
                        <RefreshIcon className={cn('h-3.5 w-3.5', refreshing && 'animate-spin')} />
                        {t('settings.health.refresh')}
                    </Button>
                </div>
                {machines.length === 0 ? (
                    <div className="px-3 py-3 text-sm text-[var(--app-hint)]">{t('settings.machines.empty')}</div>
                ) : (
                    machines.map((machine) => (
                        <MachineRow
                            key={machine.id}
                            api={api}
                            machine={machine}
                            modelConfig={modelConfig.data?.machines.find((status) => status.machineId === machine.id)}
                            onlineCount={onlineOf(machine.id)}
                            restartDisabled={restartBusy}
                            onRestart={isOwner ? () => askRestart({ machineIds: [machine.id] }) : undefined}
                            canUpgradeRunner={Boolean(
                                isOwner
                                && machine.active
                                && canUpgradeRunnerOverWire(machine.metadata?.capabilities)
                            )}
                            attended={attended.byMachineId.get(machine.id)}
                            // The same name the session list and the session's own page show a
                            // recovery item's session under; a session this list no longer holds is
                            // named by no one here (2026-12-11 audit).
                            sessionTitleOf={(sessionId) => {
                                const session = sessions.find((candidate) => candidate.id === sessionId)
                                return session ? getSessionTitle(session) : undefined
                            }}
                        />
                    ))
                )}
            </SettingsSection>
            <RestartSessionsDialog
                restart={restart}
                onlineCount={scopedCount}
                machineName={(machineId) => {
                    const machine = machines.find((candidate) => candidate.id === machineId)
                    return machine ? getMachineTitle(machine) : undefined
                }}
                // The same name the session list and the session's own page show it under. A path's last segment or an
                // id prefix was a third name for the same session (2026-12-11 audit).
                sessionName={(sessionId) => {
                    const session = sessions.find((candidate) => candidate.id === sessionId)
                    return session ? getSessionTitle(session) : undefined
                }}
            />
        </SettingsPageContent>
    )
}
