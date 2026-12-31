import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import type { WorkflowNoticeEvent, WorkflowNoticePhase } from '@/chat/types'
import { NoticeCard, type NoticeTone } from '@/components/NoticeCard'
import { CheckIcon, CloseIcon, LoaderIcon, ScheduleIcon } from '@/components/icons'
import { AlertTriangleIcon, ChevronRightIcon, PuzzleIcon } from '@/components/ToolCard/icons'
import { useTranslation } from '@/lib/use-translation'

const KNOWN_STATUSES = new Set([
    'running',
    'waiting',
    'paused',
    'completed',
    'failed',
    'cancelled',
    'backgrounded',
    'unknown',
])

const KNOWN_PHASE_STATUSES = new Set([
    'pending',
    'running',
    'completed',
    'failed',
    'cancelled',
    'skipped',
])

function toneForStatus(status: string): NoticeTone {
    switch (status) {
        case 'failed':
            return 'error'
        case 'cancelled':
            return 'warning'
        case 'completed':
            return 'success'
        default:
            return 'info'
    }
}

function StatusIcon({ status }: { status: string }): ReactNode {
    switch (status) {
        case 'completed':
            return <CheckIcon className="h-4 w-4" />
        case 'failed':
            return <AlertTriangleIcon className="h-4 w-4" />
        case 'cancelled':
            return <CloseIcon className="h-4 w-4" />
        case 'backgrounded':
        case 'waiting':
        case 'paused':
            return <ScheduleIcon className="h-4 w-4" />
        case 'running':
            return <LoaderIcon className="h-4 w-4 animate-spin" />
        default:
            return <PuzzleIcon className="h-4 w-4" />
    }
}

function normalizePhaseStatus(status: string | undefined): string {
    if (!status) return 'pending'
    const normalized = status.trim().toLowerCase()
    if (normalized === 'done' || normalized === 'succeeded' || normalized === 'success') return 'completed'
    if (normalized === 'in_progress' || normalized === 'in-progress' || normalized === 'started') return 'running'
    if (normalized === 'error') return 'failed'
    if (normalized === 'canceled') return 'cancelled'
    return normalized
}

function PhaseMarker({ status }: { status: string }) {
    switch (status) {
        case 'completed':
            return <CheckIcon className="h-3.5 w-3.5 text-[var(--app-badge-success-text)]" />
        case 'failed':
            return <AlertTriangleIcon className="h-3.5 w-3.5 text-[var(--app-badge-error-text)]" />
        case 'cancelled':
        case 'skipped':
            return <CloseIcon className="h-3.5 w-3.5 text-[var(--app-fg-subtle)]" />
        case 'running':
            return <LoaderIcon className="h-3.5 w-3.5 animate-spin text-[var(--app-fg-subtle)]" />
        default:
            return <span aria-hidden="true" className="block h-1.5 w-1.5 rounded-full border border-current text-[var(--app-fg-subtlest)]" />
    }
}

function phaseLabel(
    t: (key: string, params?: Record<string, string | number>) => string,
    phase: WorkflowNoticePhase,
    position: number
): string {
    const title = phase.title.trim()
    return title || t('workflow.notice.phase', { index: position + 1 })
}

/**
 * Structured workflow row rendered inside the shared notice card. Replaces
 * the old flattened "Workflow \"wf-…\" backgrounded (0/2 phases)" system line:
 * the card owns the localized status, phase progress, tone, error and a
 * disclosure with the phase list and raw workflow id.
 */
export function WorkflowNoticeCard({
    event,
    subtitle,
    testId,
    className,
}: {
    event: WorkflowNoticeEvent
    subtitle?: ReactNode
    testId?: string
    className?: string
}) {
    const { t } = useTranslation()
    const [open, setOpen] = useState(() => event.status === 'failed' || event.status === 'cancelled')
    useEffect(() => {
        if (event.status === 'failed' || event.status === 'cancelled') setOpen(true)
    }, [event.status])

    const status = KNOWN_STATUSES.has(event.status) ? event.status : 'unknown'
    const statusLabel = KNOWN_STATUSES.has(event.status)
        ? t(`workflow.notice.status.${status}`)
        : event.status
    const done = event.phases.filter((phase) => normalizePhaseStatus(phase.status) === 'completed').length
    const progress = event.phases.length > 0
        ? t('workflow.notice.phases', { done, total: event.phases.length })
        : null
    const titleName = event.name ?? event.description ?? t('workflow.notice.title')
    const hasPhases = event.phases.length > 0
    const hasReturnValue = Boolean(event.returnValue && event.returnValue.length > 0)

    const toggle = (
        <button
            type="button"
            aria-expanded={open}
            aria-label={t(open ? 'workflow.notice.collapse' : 'workflow.notice.expand')}
            onClick={() => setOpen((value) => !value)}
            className="inline-flex min-w-0 max-w-full items-center gap-1.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-focus-ring)]"
        >
            <span className="min-w-0 break-words font-medium text-[var(--app-fg)]">{titleName}</span>
            <span className="shrink-0 font-normal text-[var(--app-fg-subtle)]">
                {statusLabel}
                {progress ? ` · ${progress}` : ''}
            </span>
            <ChevronRightIcon
                open={open}
                className="h-3.5 w-3.5 text-[var(--app-fg-subtlest)]"
            />
        </button>
    )

    return (
        <NoticeCard
            inline
            className={className}
            testId={testId ?? 'workflow-notice'}
            tone={toneForStatus(event.status)}
            dataState={event.status}
            icon={<StatusIcon status={event.status} />}
            title={toggle}
            subtitle={subtitle}
        >
            {open ? (
                <div className="flex min-w-0 flex-col gap-2" data-testid="workflow-notice-details">
                    {event.error ? (
                        <div
                            data-testid="workflow-notice-error"
                            className="break-words text-[var(--app-badge-error-text)]"
                        >
                            {event.error}
                        </div>
                    ) : null}
                    {hasPhases ? (
                        <ol className="flex min-w-0 flex-col gap-1.5">
                            {event.phases.map((phase, position) => {
                                const phaseStatus = normalizePhaseStatus(phase.status)
                                const label = KNOWN_PHASE_STATUSES.has(phaseStatus)
                                    ? t(`workflow.notice.phaseStatus.${phaseStatus}`)
                                    : phaseStatus
                                return (
                                    <li
                                        key={`${phase.index}:${position}`}
                                        data-testid="workflow-notice-phase"
                                        data-phase-status={phaseStatus}
                                        className="flex min-w-0 items-start gap-2"
                                    >
                                        <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center">
                                            <PhaseMarker status={phaseStatus} />
                                        </span>
                                        <span className="min-w-0 flex-1">
                                            <span className="block break-words text-[var(--app-fg)]">
                                                {phaseLabel(t, phase, position)}
                                            </span>
                                            {phase.detail ? (
                                                <span className="block break-words text-[var(--app-fg-subtle)]">
                                                    {phase.detail}
                                                </span>
                                            ) : null}
                                        </span>
                                        <span className="shrink-0 text-ui-sm text-[var(--app-fg-subtle)]">
                                            {label}
                                        </span>
                                    </li>
                                )
                            })}
                        </ol>
                    ) : null}
                    {hasReturnValue ? (
                        <div data-testid="workflow-notice-result" className="min-w-0">
                            <span className="block text-[var(--app-fg-subtle)]">{t('workflow.notice.result')}</span>
                            <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] px-2.5 py-2 font-mono text-ui-sm text-[var(--app-fg)]">
                                {event.returnValue}
                            </pre>
                        </div>
                    ) : null}
                    <div
                        data-testid="workflow-notice-id"
                        className="break-all font-mono text-ui-sm text-[var(--app-fg-subtlest)]"
                    >
                        {event.workflowId}
                    </div>
                </div>
            ) : null}
        </NoticeCard>
    )
}