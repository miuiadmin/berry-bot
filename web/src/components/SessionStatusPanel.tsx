import * as Popover from '@radix-ui/react-popover'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { formatDuration } from '@/chat/presentation'
import { ChecklistList } from '@/components/ToolCard/checklist'
import type {
    SessionStatusActivityItemLike,
    SessionStatusLike,
    SessionStatusLineSegmentLike,
    SessionStatusSummaryLike,
} from '@/core-bridge/projections'
import { activityElapsedText, splitActivityByTerminal } from '@/lib/sessionStatusView'
import { useTranslation } from '@/lib/use-translation'

const STATUS_PANEL_TICK_MS = 1000

function Section(props: { title: string; children: ReactNode }) {
    return (
        <section className="min-w-0">
            <h3 className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-[var(--app-hint)]">
                {props.title}
            </h3>
            {props.children}
        </section>
    )
}

function activityKey(activity: string | undefined): string {
    return activity === 'foreground' || activity === 'background' || activity === 'awaiting_human'
        ? activity
        : 'idle'
}

function segmentText(
    segment: SessionStatusLineSegmentLike,
    t: (key: string, params?: Record<string, string | number>) => string
): string | null {
    switch (segment.kind) {
        case 'activity': {
            const activity = typeof segment.params?.activity === 'string' ? segment.params.activity : 'idle'
            return t(`session.status.activity.${activityKey(activity)}`)
        }
        case 'phase': {
            const phase = typeof segment.params?.phase === 'string' ? segment.params.phase : ''
            return phase ? t(`session.status.phase.${phase}`) : null
        }
        case 'goal': {
            if (typeof segment.count === 'number' && typeof segment.total === 'number') {
                return t('session.status.line.goal', { current: segment.count, total: segment.total })
            }
            return t('session.status.line.goalActive')
        }
        case 'tasks':
            return t('session.status.line.tasks', {
                completed: segment.count ?? 0,
                total: segment.total ?? 0,
            })
        case 'background': {
            if (segment.code === 'waiting') {
                return t('session.status.line.backgroundWaiting', { count: segment.count ?? 0 })
            }
            return t('session.status.line.background', { count: segment.count ?? 0 })
        }
        case 'subagent': {
            if (segment.code === 'waiting') {
                return t('session.status.line.subagentWaiting', { count: segment.count ?? 0 })
            }
            return t('session.status.line.subagent', { count: segment.count ?? 0 })
        }
        case 'workflow':
            return t('session.status.line.workflow', { count: segment.count ?? 0 })
        case 'wait': {
            if (segment.code === 'permission') {
                return t('session.status.line.permission', { count: segment.count ?? 0 })
            }
            if (segment.code === 'question') {
                return t('session.status.line.question', { count: segment.count ?? 0 })
            }
            return t('session.status.line.promptWait')
        }
        case 'context':
            return t('session.status.line.context', { percent: segment.count ?? 0 })
        case 'notice':
            return t('session.status.line.notice')
        default:
            return null
    }
}

function fallbackSegments(summary: SessionStatusSummaryLike): SessionStatusLineSegmentLike[] {
    const segments: SessionStatusLineSegmentLike[] = []
    const activity = summary.activity ?? 'idle'
    segments.push({ kind: 'activity', params: { activity } })
    if (summary.phase) segments.push({ kind: 'phase', params: { phase: summary.phase } })
    if (summary.goalProgress && typeof summary.goalProgress.total === 'number') {
        segments.push({
            kind: 'goal',
            count: summary.goalProgress.current ?? 0,
            total: summary.goalProgress.total,
        })
    } else if (summary.goalActive) {
        segments.push({ kind: 'goal', code: 'active' })
    }
    if ((summary.tasksTotal ?? 0) > 0) {
        segments.push({
            kind: 'tasks',
            count: summary.tasksCompleted ?? 0,
            total: summary.tasksTotal ?? 0,
        })
    }
    if ((summary.backgroundRunning ?? 0) > 0) {
        segments.push({ kind: 'background', code: 'running', count: summary.backgroundRunning })
    }
    if ((summary.backgroundWaiting ?? 0) > 0) {
        segments.push({ kind: 'background', code: 'waiting', count: summary.backgroundWaiting })
    }
    if ((summary.subagentsRunning ?? 0) > 0) {
        segments.push({ kind: 'subagent', code: 'running', count: summary.subagentsRunning })
    }
    if ((summary.subagentsWaiting ?? 0) > 0) {
        segments.push({ kind: 'subagent', code: 'waiting', count: summary.subagentsWaiting })
    }
    if ((summary.workflowsRunning ?? 0) > 0) {
        segments.push({ kind: 'workflow', count: summary.workflowsRunning })
    }
    if ((summary.permissionsPending ?? 0) > 0) {
        segments.push({ kind: 'wait', code: 'permission', count: summary.permissionsPending })
    }
    if ((summary.questionsPending ?? 0) > 0) {
        segments.push({ kind: 'wait', code: 'question', count: summary.questionsPending })
    }
    if (summary.contextPercent !== null && summary.contextPercent !== undefined) {
        segments.push({ kind: 'context', count: summary.contextPercent })
    }
    if (summary.activeNoticeSeverity) {
        segments.push({ kind: 'notice' })
    }
    return segments
}

function toneForStatus(status: string | undefined): string {
    if (status === 'failed' || status === 'lost' || status === 'error') return 'text-red-600'
    if (status === 'waiting' || status === 'blocked' || status === 'paused') return 'text-amber-600'
    if (status === 'completed' || status === 'running' || status === 'monitoring' || status === 'active') return 'text-emerald-600'
    return 'text-[var(--app-hint)]'
}

function ActivityRow({ item, now }: { item: SessionStatusActivityItemLike; now: number }) {
    const { t } = useTranslation()
    const elapsed = activityElapsedText(item, now)
    const progressText =
        item.progress && typeof item.progress === 'object' && 'message' in item.progress
            ? String((item.progress as { message?: unknown }).message ?? '')
            : null
    return (
        <div className="min-w-0">
            <div className="flex min-w-0 items-baseline gap-1.5">
                <span className={`shrink-0 text-xs ${toneForStatus(item.status)}`}>●</span>
                <span className="min-w-0 break-words text-xs text-[var(--app-fg)]">{item.title ?? item.id}</span>
                <span className={`ml-auto shrink-0 text-[11px] ${toneForStatus(item.status)}`}>
                    {item.status ?? item.phase}
                    {item.needsUserAction ? ` · ${t('session.status.line.backgroundWaiting', { count: 1 })}` : ''}
                </span>
            </div>
            {item.command ? (
                <code className="mt-0.5 block overflow-hidden text-ellipsis whitespace-nowrap text-[11px] text-[var(--app-hint)]" title={item.command}>
                    {item.command}
                </code>
            ) : null}
            {progressText ? (
                <div className="break-words text-[11px] text-[var(--app-hint)]">{progressText}</div>
            ) : null}
            {(item.cwd || elapsed || item.exitCode !== null && item.exitCode !== undefined) ? (
                <div className="overflow-hidden text-ellipsis whitespace-nowrap text-[11px] text-[var(--app-hint)]">
                    {[
                        item.cwd,
                        elapsed,
                        item.exitCode !== null && item.exitCode !== undefined ? `exit ${item.exitCode}` : null,
                    ].filter(Boolean).join(' · ')}
                </div>
            ) : null}
        </div>
    )
}

export function SessionStatusPanel({
    status,
    onAckNotice,
}: {
    status?: SessionStatusLike | null
    onAckNotice?: (noticeId: string) => void | Promise<unknown>
}) {
    const { t } = useTranslation()
    const summary = status?.summary ?? {}
    const hasLive = (status?.items ?? []).some((item) => item.phase === 'active' || item.phase === 'waiting')
    const [now, setNow] = useState(() => Date.now())
    const [ackedNoticeIds, setAckedNoticeIds] = useState<ReadonlySet<string>>(() => new Set())

    useEffect(() => {
        if (!hasLive) return
        const timer = window.setInterval(() => setNow(Date.now()), STATUS_PANEL_TICK_MS)
        return () => window.clearInterval(timer)
    }, [hasLive])

    const segments = useMemo(() => {
        if (summary.line && summary.line.length > 0) return summary.line
        return fallbackSegments(summary)
    }, [summary])
    const summaryText = useMemo(
        () => segments
            .map((segment) => segmentText(segment, t))
            .filter((part): part is string => Boolean(part))
            .join(' · '),
        [segments, t]
    )

    if (!status) return null
    const items = status.items ?? []
    const backgroundItems = items.filter((item) => item.kind !== 'subagent' && item.kind !== 'workflow')
    const liveBackground = backgroundItems.filter((item) => item.phase !== 'terminal')
    const terminalBackground = backgroundItems.filter((item) => item.phase === 'terminal')
    const { live: liveSubagents, terminal: terminalSubagents } = splitActivityByTerminal(
        items.filter((item) => item.kind === 'subagent')
    )
    const { live: liveWorkflows, terminal: terminalWorkflows } = splitActivityByTerminal(
        items.filter((item) => item.kind === 'workflow')
    )
    const waiting = status.waiting
    const activeNotices = (status.activeNotices ?? []).filter(
        (notice) => !notice.noticeId || !ackedNoticeIds.has(notice.noticeId),
    )
    const hasPendingWait = Boolean(
        waiting && ((waiting.permissions?.length ?? 0) > 0
            || (waiting.questions?.length ?? 0) > 0
            || waiting.promptWait?.waiting)
    )
    const hasLiveBackgroundWork = liveBackground.length > 0 || liveSubagents.length > 0 || liveWorkflows.length > 0
    // The trigger is a notice strip, not a live activity readout. Routine
    // "running · thinking · task 4/4 · context 14%" summaries are already in
    // the session header / working row; keeping a second bar for them reads
    // as a permanent loading banner. Only surface the strip when something
    // needs the user (a notice or waiting request) or a background task /
    // subagent / workflow is actually alive. Plan and goal details stay in
    // the conversation cards; the summary popover is reachable in these
    // exceptional cases.
    const wantsAttention = activeNotices.length > 0 || hasPendingWait || hasLiveBackgroundWork
    if (!wantsAttention) return null
    const handleAckNotice = (noticeId: string) => {
        setAckedNoticeIds((prev) => {
            const next = new Set(prev)
            next.add(noticeId)
            return next
        })
        void Promise.resolve(onAckNotice?.(noticeId)).catch(() => {
            setAckedNoticeIds((prev) => {
                if (!prev.has(noticeId)) return prev
                const next = new Set(prev)
                next.delete(noticeId)
                return next
            })
        })
    }
    const planEntries = Array.isArray((status.plan as { entries?: unknown } | undefined)?.entries)
        ? ((status.plan as { entries?: Array<{ id?: string; content?: string; status?: string }> }).entries ?? [])
        : []
    return (
        <Popover.Root>
            <Popover.Trigger asChild>
                <button
                    type="button"
                    data-testid="session-status-trigger"
                    aria-label={t('session.status.title')}
                    className="mx-3 mt-3 flex min-w-0 max-w-[calc(100%-1.5rem)] cursor-pointer items-center gap-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-secondary-bg)] px-3 py-2.5 text-left text-ui-base text-[var(--app-fg)] transition-colors hover:bg-[var(--app-subtle-bg)]"
                >
                    <span className="min-w-0 truncate font-medium">{summaryText || t('session.status.title')}</span>
                    <span className="ml-auto shrink-0 text-[10px] text-[var(--app-hint)]" aria-hidden="true">▾</span>
                </button>
            </Popover.Trigger>
            <Popover.Portal>
                <Popover.Content
                    side="bottom"
                    align="start"
                    sideOffset={6}
                    collisionPadding={8}
                    className="z-50 max-h-[min(65dvh,30rem)] w-[min(28rem,calc(100vw-1rem))] overflow-y-auto rounded-md border border-[var(--app-border)] bg-[var(--app-bg)] p-3 text-xs shadow-lg"
                >
                    <div className="flex flex-col gap-3">
                        <Section title={t('session.status.title')}>
                            <div className="break-words text-sm text-[var(--app-fg)]">{summaryText}</div>
                            {activeNotices.length > 0 ? (
                                <div className="mt-1.5 flex flex-col gap-1">
                                    {activeNotices.map((notice, index) => (
                                        <div
                                            key={notice.noticeId ?? `${notice.code ?? 'notice'}-${index}`}
                                            className="flex items-start gap-2 text-[11px] text-[var(--app-hint)]"
                                        >
                                            <div className="min-w-0 flex-1 break-words">
                                                <span className={notice.severity === 'error' || notice.severity === 'critical' ? 'text-red-600' : 'text-amber-600'}>
                                                    {notice.title ?? notice.code ?? 'notice'}
                                                </span>
                                                {notice.message ? ` — ${notice.message}` : ''}
                                            </div>
                                            {onAckNotice && notice.noticeId ? (
                                                <button
                                                    type="button"
                                                    data-testid={`ack-notice-${notice.noticeId}`}
                                                    aria-label={t('common.dismiss')}
                                                    onClick={() => handleAckNotice(notice.noticeId!)}
                                                    className="shrink-0 rounded px-1 py-0.5 text-[10px] text-[var(--app-hint)] hover:bg-[var(--app-hover-bg)] hover:text-[var(--app-fg)]"
                                                >
                                                    ×
                                                </button>
                                            ) : null}
                                        </div>
                                    ))}
                                </div>
                            ) : null}
                        </Section>

                        {status.goal ? (
                            <Section title={t('session.status.goal')}>
                                <div className="break-words text-sm text-[var(--app-fg)]">
                                    {String((status.goal as { objective?: unknown }).objective ?? '')}
                                </div>
                                <div className="mt-0.5 text-xs text-[var(--app-hint)]">
                                    {String((status.goal as { status?: unknown }).status ?? '')}
                                    {typeof (status.goal as { timeUsedSeconds?: unknown }).timeUsedSeconds === 'number' && (status.goal as { timeUsedSeconds: number }).timeUsedSeconds > 0
                                        ? ` · ${formatDuration((status.goal as { timeUsedSeconds: number }).timeUsedSeconds * 1000)}`
                                        : ''}
                                </div>
                            </Section>
                        ) : null}

                        {planEntries.length > 0 ? (
                            <Section title={`${t('session.status.tasks')} · ${planEntries.filter((entry) => entry.status === 'completed').length}/${planEntries.length}`}>
                                <ChecklistList items={planEntries.map((entry, index) => ({
                                    id: entry.id || `plan-${index}`,
                                    text: entry.content ?? '',
                                    status: (entry.status === 'completed' || entry.status === 'in_progress') ? entry.status : 'pending',
                                }))} />
                            </Section>
                        ) : null}

                        {liveSubagents.length > 0 || terminalSubagents.length > 0 ? (
                            <Section title={t('session.status.subagents')}>
                                <div className="flex flex-col gap-1.5">
                                    {liveSubagents.map((item) => (
                                        <ActivityRow key={`subagent-${item.id}`} item={item} now={now} />
                                    ))}
                                </div>
                                {terminalSubagents.length > 0 ? (
                                    <details className="mt-1.5">
                                        <summary className="cursor-pointer text-[11px] text-[var(--app-hint)]">
                                            {t('session.status.finished')} ({terminalSubagents.length})
                                        </summary>
                                        <div className="mt-1 flex flex-col gap-1.5 opacity-70">
                                            {terminalSubagents.slice(0, 8).map((item) => (
                                                <ActivityRow key={`subagent-done-${item.id}`} item={item} now={now} />
                                            ))}
                                        </div>
                                    </details>
                                ) : null}
                            </Section>
                        ) : null}

                        {liveBackground.length > 0 || terminalBackground.length > 0 ? (
                            <Section title={t('session.status.terminals')}>
                                <div className="flex flex-col gap-1.5">
                                    {liveBackground.map((item) => (
                                        <ActivityRow key={`bg-${item.id}`} item={item} now={now} />
                                    ))}
                                </div>
                                {terminalBackground.length > 0 ? (
                                    <details className="mt-1.5">
                                        <summary className="cursor-pointer text-[11px] text-[var(--app-hint)]">
                                            {t('session.status.completed')} ({terminalBackground.length})
                                        </summary>
                                        <div className="mt-1 flex flex-col gap-1.5 opacity-70">
                                            {terminalBackground.slice(0, 8).map((item) => (
                                                <ActivityRow key={`bg-done-${item.id}`} item={item} now={now} />
                                            ))}
                                        </div>
                                    </details>
                                ) : null}
                            </Section>
                        ) : null}

                        {liveWorkflows.length > 0 || terminalWorkflows.length > 0 ? (
                            <Section title={t('session.status.workflows')}>
                                <div className="flex flex-col gap-1.5">
                                    {liveWorkflows.map((item) => (
                                        <ActivityRow key={`wf-${item.id}`} item={item} now={now} />
                                    ))}
                                </div>
                                {terminalWorkflows.length > 0 ? (
                                    <details className="mt-1.5">
                                        <summary className="cursor-pointer text-[11px] text-[var(--app-hint)]">
                                            {t('session.status.finished')} ({terminalWorkflows.length})
                                        </summary>
                                        <div className="mt-1 flex flex-col gap-1.5 opacity-70">
                                            {terminalWorkflows.slice(0, 8).map((item) => (
                                                <ActivityRow key={`wf-done-${item.id}`} item={item} now={now} />
                                            ))}
                                        </div>
                                    </details>
                                ) : null}
                            </Section>
                        ) : null}

                        {waiting && ((waiting.permissions?.length ?? 0) > 0 || (waiting.questions?.length ?? 0) > 0 || waiting.promptWait?.waiting) ? (
                            <Section title={t('session.status.waiting')}>
                                <div className="flex flex-col gap-1 text-xs text-[var(--app-fg)]">
                                    {(waiting.permissions ?? []).map((permission, index) => {
                                        const record = permission as { title?: string; kind?: string }
                                        return (
                                            <div key={`permission-${index}`} className="break-words">
                                                {record.title ?? record.kind ?? 'permission'}
                                            </div>
                                        )
                                    })}
                                    {(waiting.questions ?? []).map((question, index) => {
                                        const record = question as { title?: string; prompt?: string }
                                        return (
                                            <div key={`question-${index}`} className="break-words">
                                                {record.title ?? record.prompt ?? 'question'}
                                            </div>
                                        )
                                    })}
                                    {waiting.promptWait?.waiting ? (
                                        <div className="break-words text-[var(--app-hint)]">
                                            {t('session.status.promptWait.reason', {
                                                reason: waiting.promptWait.reason ?? '',
                                            })}
                                        </div>
                                    ) : null}
                                </div>
                            </Section>
                        ) : null}

                        {(status.scheduledTasks?.length ?? 0) > 0 ? (
                            <Section title={t('session.status.scheduled')}>
                                <div className="flex flex-col gap-1 text-xs text-[var(--app-fg)]">
                                    {(status.scheduledTasks ?? []).map((task, index) => (
                                        <div key={task.taskId ?? `task-${index}`} className="flex items-baseline gap-2">
                                            <span className="min-w-0 break-words">{task.title ?? task.taskId}</span>
                                            <span className="ml-auto shrink-0 text-[11px] text-[var(--app-hint)]">{task.status ?? ''}</span>
                                        </div>
                                    ))}
                                </div>
                            </Section>
                        ) : null}
                    </div>
                </Popover.Content>
            </Popover.Portal>
        </Popover.Root>
    )
}
