import type { WorkflowNoticeEvent, WorkflowNoticePhase } from '@/chat/types'

function isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | null {
    if (typeof value !== 'string') return null
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : null
}

/** Script labels persisted before the scanner skipped dynamic template
 *  literals can still spell raw `${expr}` source; never show that in a card. */
function cleanLabel(value: unknown): string | null {
    const text = nonEmptyString(value)
    if (!text || text.includes('${') || text.includes('`')) return null
    return text
}

function statusAlias(value: string): string {
    const normalized = value.trim().toLowerCase()
    switch (normalized) {
        case 'in_progress':
        case 'in-progress':
        case 'started':
            return 'running'
        case 'done':
        case 'succeeded':
        case 'success':
            return 'completed'
        case 'error':
            return 'failed'
        case 'canceled':
            return 'cancelled'
        case 'pending':
            return 'pending'
        default:
            return normalized || 'unknown'
    }
}

function statusFromEventType(type: string): string {
    switch (type) {
        case 'workflow.completed':
            return 'completed'
        case 'workflow.failed':
            return 'failed'
        case 'workflow.cancelled':
            return 'cancelled'
        case 'workflow.backgrounded':
            return 'backgrounded'
        default:
            return 'running'
    }
}

function projectPhases(raw: unknown): WorkflowNoticePhase[] {
    if (!Array.isArray(raw)) return []
    const phases: WorkflowNoticePhase[] = []
    raw.forEach((entry, position) => {
        if (!isRecord(entry)) return
        const index = typeof entry.index === 'number' && Number.isFinite(entry.index) ? entry.index : position
        const title = cleanLabel(entry.title) ?? ''
        const status = nonEmptyString(entry.status)
        const detail = nonEmptyString(entry.detail)
        phases.push({
            index,
            title,
            ...(status ? { status: statusAlias(status) } : {}),
            ...(detail ? { detail } : {}),
        })
    })
    return phases
}

/**
 * Project a runner/hub workflow record into the structured chat event. Both
 * historical snapshot rows and live `workflow.*` events go through this one
 * conversion so the timeline renders the same thing wherever it came from.
 * Accepts camelCase (protocol) and snake_case (legacy fixtures) records.
 */
export function workflowNoticeEvent(
    raw: Record<string, unknown>,
    eventType: string
): WorkflowNoticeEvent | null {
    const workflowId = nonEmptyString(raw.workflowId) ?? nonEmptyString(raw.workflow_id)
    if (!workflowId) return null
    const rawStatus = nonEmptyString(raw.status)
    const status = rawStatus ? statusAlias(rawStatus) : statusFromEventType(eventType)
    const name = cleanLabel(raw.name)
    const description = nonEmptyString(raw.description)
    const error = nonEmptyString(raw.error)
    const returnValue = nonEmptyString(raw.returnValue) ?? nonEmptyString(raw.return_value)
    return {
        type: 'workflow',
        workflowId,
        ...(name ? { name } : {}),
        ...(description ? { description } : {}),
        status,
        phases: projectPhases(raw.phases),
        ...(raw.background === true ? { background: true } : {}),
        ...(error ? { error } : {}),
        ...(returnValue ? { returnValue } : {}),
    }
}

/** Plain-text label for outlines, traces and compact contexts; the chat renders the card. */
export function workflowNoticeSummary(event: WorkflowNoticeEvent): string {
    const name = event.name ?? event.description ?? event.workflowId ?? 'workflow'
    const completed = event.phases.filter((phase) => phase.status === 'completed' || phase.status === 'done').length
    const progress = event.phases.length > 0 ? ` (${completed}/${event.phases.length} phases)` : ''
    const detail = event.error ? ` — ${event.error}` : ''
    return `Workflow "${name}" ${event.status}${progress}${detail}`
}