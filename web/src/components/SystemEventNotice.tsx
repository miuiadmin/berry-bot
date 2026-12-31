import type { ReactNode } from 'react'
import type { AgentEvent, WorkflowNoticeEvent } from '@/chat/types'
import { getEventPresentation } from '@/chat/presentation'
import { NoticeCard, type NoticeTone } from '@/components/NoticeCard'
import { WorkflowNoticeCard } from '@/components/WorkflowNoticeCard'
import { CheckIcon, InfoIcon, RefreshIcon, ScheduleIcon } from '@/components/icons'
import { AlertTriangleIcon, MessageSquareIcon, PackageIcon } from '@/components/ToolCard/icons'

function toneForEvent(event: AgentEvent): NoticeTone {
    switch (event.type) {
        case 'api-error':
        case 'error':
        case 'limit-warning':
        case 'limit-reached':
        case 'modelError':
        case 'abort-restore':
            return 'warning'
        case 'modelErrorBridged':
        case 'ready':
            return 'success'
        default:
            return 'info'
    }
}

function EventIcon({ event }: { event: AgentEvent }) {
    const className = 'h-4 w-4'
    switch (event.type) {
        case 'api-error':
        case 'error':
        case 'limit-warning':
        case 'limit-reached':
        case 'modelError':
        case 'abort-restore':
            return <AlertTriangleIcon className={className} />
        case 'modelErrorBridged':
        case 'ready':
            return <CheckIcon className={className} />
        case 'switch':
            return <RefreshIcon className={className} />
        case 'turn-duration':
            return <ScheduleIcon className={className} />
        case 'microcompact':
        case 'compact':
        case 'compaction-started':
        case 'compact-summary':
            return <PackageIcon className={className} />
        case 'message':
        case 'recap':
        case 'thread-goal-updated':
        case 'thread-goal-cleared':
            return <MessageSquareIcon className={className} />
        case 'title-changed':
        case 'permission-mode-changed':
        default:
            return <InfoIcon className={className} />
    }
}

/** One compact card for a system/agent event line (title change, error, limit, compaction...). */
export function SystemEventNotice({
    event,
    subtitle,
    testId,
    className,
}: {
    event: AgentEvent
    subtitle?: ReactNode
    testId?: string
    className?: string
}) {
    if (event.type === 'workflow') {
        return (
            <WorkflowNoticeCard
                event={event as WorkflowNoticeEvent}
                subtitle={subtitle}
                testId={testId}
                className={className}
            />
        )
    }
    const presentation = getEventPresentation(event)
    const tone = toneForEvent(event)
    return (
        <NoticeCard
            inline
            className={className}
            testId={testId ?? `system-event-${event.type}`}
            tone={tone}
            icon={<EventIcon event={event} />}
            title={presentation.text}
            subtitle={subtitle}
        />
    )
}
