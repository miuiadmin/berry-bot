import { AGENT_MESSAGE_PAYLOAD_TYPE } from '@berry/protocol'
import type { SyncEvent } from '@/types/api'
import type { BerryCoreBridge, StateChange } from './index'
import { isRecord, projectToolCallMessage, projectToolResultMessage, type LegacyTodoItem, type NormalizedSessionView, type PlanEntryLike } from './projections'

export interface CoreEventHubDiagnostics {
    unmappedEventTypes: Map<string, number>
    /** Known event types intentionally absorbed without a visible projection. */
    noopEventTypes: Map<string, number>
}

export interface CoreEventHubOptions {
    bridge: BerryCoreBridge
    now?: () => number
}

export interface StreamTrackerEntry {
    kind: 'text' | 'reasoning'
    text: string
    /** Whether a `stream-baseline` for this stream was already emitted to old UI. */
    announced: boolean
}

export type EventListener = (event: SyncEvent) => void
export type GapListener = (sessionId: string) => void

export function nonEmptyString(value: unknown): string | null {
    if (typeof value !== 'string') return null
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : null
}

export function finiteNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function streamKindOf(value: unknown): 'text' | 'reasoning' {
    return value === 'reasoning' ? 'reasoning' : 'text'
}

/** The delta the core says it took of `streamId` among the changes it answered for one frame. */
export function streamDeltaTaken(applied: StateChange[], sessionId: string, streamId: string): string | undefined {
    for (const change of applied) {
        if (!isRecord(change) || change.type !== 'stream_delta' || change.streamId !== streamId) continue
        if (typeof change.sessionId === 'string' && change.sessionId !== sessionId) continue
        return typeof change.delta === 'string' ? change.delta : ''
    }
    return undefined
}

export function todoFromEntry(entry: PlanEntryLike): LegacyTodoItem {
    const rawStatus = typeof entry.status === 'string' ? entry.status : ''
    const status: LegacyTodoItem['status'] = rawStatus === 'in_progress' || rawStatus === 'completed' || rawStatus === 'pending'
        ? rawStatus
        : 'pending'
    const rawPriority = typeof entry.priority === 'string' ? entry.priority : ''
    const priority: LegacyTodoItem['priority'] = rawPriority === 'high' || rawPriority === 'medium' || rawPriority === 'low'
        ? rawPriority
        : 'medium'
    const item: LegacyTodoItem = {
        id: typeof entry.id === 'string' ? entry.id : '',
        content: typeof entry.content === 'string' ? entry.content : '',
        status,
        priority
    }
    if (typeof entry.activeForm === 'string' && entry.activeForm.length > 0) item.activeForm = entry.activeForm
    return item
}

export function backgroundTasksFromView(view: NormalizedSessionView | null): Array<{ id: string; type: string; description: string }> {
    if (!view) return []
    return view.background.filter(isRecord).map((task) => {
        const kind = typeof task.kind === 'string' ? task.kind : 'unknown'
        return {
            id: typeof task.taskId === 'string' ? task.taskId : '',
            type: kind,
            description: (typeof task.label === 'string' && task.label)
                || (typeof task.description === 'string' && task.description)
                || (typeof task.command === 'string' && task.command)
                || kind
        }
    })
}

/**
 * Shared per-bridge event mapper. One instance per `BerryCoreBridge` (obtained
 * through `subscribeCoreEvents`); tests may construct it directly and drive
 * `handleBerryEvent` / `handleStateChanges`.
 */

// ---------------------------------------------------------------------------

/** The subagent a ToolCallRecord belongs to, when it is a child's tool. */
export function subagentToolAgentId(tool: unknown): string | null {
    if (!isRecord(tool)) return null
    return nonEmptyString(tool.agentId) ?? nonEmptyString(tool.agent_id)
}

export type SubagentToolTraceRow = { id: string; content: Record<string, unknown> }

/**
 * A subagent child's tool call and its outcome as legacy agent-run-trace
 * messages: the old shell renders them as tool blocks inside the card of the
 * subagent they belong to. The call id is the protocol's (already unique
 * across parent and child); ids keep the call and its result apart.
 */
export function subagentToolTraceRows(
    agentId: string,
    inputTool: unknown
): { call: SubagentToolTraceRow; result: SubagentToolTraceRow | null } | null {
    if (!isRecord(inputTool)) return null
    const tool = inputTool
    const callId = nonEmptyString(tool.callId)
    if (!callId) return null
    const name = nonEmptyString(tool.name) ?? nonEmptyString(tool.title) ?? nonEmptyString(tool.nativeName) ?? 'tool'
    const input = tool.input === undefined || tool.input === null ? {} : tool.input
    const call: SubagentToolTraceRow = {
        id: `subagent:${agentId}:tool:${callId}`,
        content: {
            type: 'agent-run-trace',
            agentId,
            message: { id: callId, type: 'tool-call', callId, name, input }
        }
    }
    const status = (nonEmptyString(tool.status) ?? '').toLowerCase()
    const hasOutput = tool.output !== undefined && tool.output !== null
    const error = nonEmptyString(tool.error)
    let resultPayload: { output: unknown; isError: boolean } | null = null
    if (status === 'failed') {
        resultPayload = { output: error ?? (hasOutput ? tool.output : 'Tool failed'), isError: true }
    } else if (status === 'completed') {
        resultPayload = { output: hasOutput ? tool.output : (error ?? ''), isError: false }
    } else if (status === 'cancelled' || status === 'canceled' || status === 'interrupted') {
        resultPayload = { output: hasOutput ? tool.output : (error ?? status), isError: false }
    }
    const result: SubagentToolTraceRow | null = resultPayload
        ? {
            id: `subagent:${agentId}:tool-result:${callId}`,
            content: {
                type: 'agent-run-trace',
                agentId,
                message: {
                    id: `${callId}:result`,
                    type: 'tool-call-result',
                    callId,
                    output: resultPayload.output,
                    is_error: resultPayload.isError
                }
            }
        }
        : null
    return { call, result }
}

export function formatErrorRecord(err: Record<string, unknown>): string {
    const message = typeof err.message === 'string' && err.message.trim().length > 0 ? err.message.trim() : null
    if (message) return message
    const code = typeof err.code === 'string' && err.code.trim().length > 0 ? err.code.trim() : null
    if (code) return code
    const kind = typeof err.kind === 'string' && err.kind.trim().length > 0 ? err.kind.trim() : null
    return kind ?? 'Error'
}

/**
 * Map the new `UsageRecord` onto the old codex `token_count` wire shape so
 * `normalizeCodexTokenUsage` attaches `usage` and the old status bar's
 * `latestUsage` (context window / token counts) stays populated.
 */
export function usageTokenCountEnvelope(usage: Record<string, unknown>, agent?: string | null): Record<string, unknown> | null {
    const inputTokens = finiteNumber(usage.inputTokens) ?? finiteNumber(usage.input_tokens) ?? 0
    const outputTokens = finiteNumber(usage.outputTokens) ?? finiteNumber(usage.output_tokens) ?? 0
    const cachedInputTokens = finiteNumber(usage.cacheReadTokens) ?? finiteNumber(usage.cache_read_tokens) ?? finiteNumber(usage.cacheReadInputTokens)
    const cacheCreationInputTokens = finiteNumber(usage.cacheCreationTokens) ?? finiteNumber(usage.cache_creation_tokens) ?? finiteNumber(usage.cacheCreationInputTokens)
    let contextTokens = finiteNumber(usage.contextTokens) ?? finiteNumber(usage.context_tokens)
    const contextWindow = finiteNumber(usage.contextWindow) ?? finiteNumber(usage.context_window)
    const model = typeof usage.model === 'string' && usage.model.length > 0 ? usage.model : undefined
    // A context cannot be larger than its window: a runner that fell back to a
    // long turn's summed cache reads reported tens of millions for a 1M window.
    // The old Web would fall back to inputTokens and show another turn total;
    // drop such an unusable record so the meter waits for an accurate turn.
    if (contextTokens !== null && contextWindow !== null && contextWindow > 0 && contextTokens > contextWindow * 1.1) {
        return null
    }
    // Claude's usage record carries the call's uncached input beside the cache
    // it read and wrote; an older runner left contextTokens null. Derive the
    // call's context only when the sum is plausible (a turn total for a long
    // session is not one call's context).
    if (contextTokens === null && (agent === 'claude' || (typeof model === 'string' && /claude/i.test(model)))) {
        const derived = inputTokens + (cachedInputTokens ?? 0) + (cacheCreationInputTokens ?? 0)
        const plausible = contextWindow !== null && contextWindow > 0 ? contextWindow : 2_000_000
        if (derived > 0 && derived <= plausible) contextTokens = derived
    }
    if (contextTokens === null && inputTokens > (contextWindow ?? 2_000_000)) {
        return null
    }
    const last: Record<string, unknown> = { inputTokens, outputTokens }
    if (cachedInputTokens !== null) last.cachedInputTokens = cachedInputTokens
    if (cacheCreationInputTokens !== null) last.cacheCreationInputTokens = cacheCreationInputTokens
    const info: Record<string, unknown> = { last }
    if (contextTokens !== null) info.contextTokens = contextTokens
    if (contextWindow !== null) info.modelContextWindow = contextWindow
    if (model) info.model = model
    return {
        role: 'agent',
        content: {
            type: 'codex',
            data: {
                type: 'token_count',
                info,
                ...(model ? { model } : {})
            }
        }
    }
}

export function epochSeconds(value: unknown): number | null {
    const raw = finiteNumber(value)
    if (raw === null) return null
    // Accept both Unix seconds and epoch milliseconds.
    return raw > 100_000_000_000 ? Math.trunc(raw / 1000) : Math.trunc(raw)
}

/**
 * Project `usage.rate_limit.info` (Claude `rate_limit_info` / Codex
 * `account/rateLimits/updated` / ACP `rate_limit`) onto the old
 * `limit-reached` / `limit-warning` events.
 */
export function projectRateLimitEvent(rawInfo: unknown): Record<string, unknown> | null {
    if (!isRecord(rawInfo)) return null
    let info = rawInfo
    if (isRecord(rawInfo.rateLimitInfo)) info = rawInfo.rateLimitInfo
    else if (isRecord(rawInfo.info)) info = rawInfo.info
    else if (isRecord(rawInfo.rateLimits)) info = rawInfo.rateLimits
    else if (isRecord(rawInfo.primary)) info = rawInfo.primary

    const statusRaw = typeof info.status === 'string' ? info.status.toLowerCase() : ''
    const endsAt = epochSeconds(
        info.resetsAt ?? info.resets_at ?? info.resetAt ?? info.reset_at
        ?? info.endsAt ?? info.ends_at ?? info.resetTime ?? info.reset_time
        ?? info.windowResetsAt ?? info.window_resets_at
    )
    const utilizationRaw = finiteNumber(
        info.utilization ?? info.utilizationRatio ?? info.usedPercent ?? info.used_percent
        ?? info.percent ?? info.usagePercent ?? info.ratio
    )
    let utilization: number | null = null
    if (utilizationRaw !== null) {
        utilization = utilizationRaw > 1 ? utilizationRaw / 100 : utilizationRaw
        utilization = Math.max(0, Math.min(1, utilization))
    }
    const limitType = typeof info.rateLimitType === 'string' ? info.rateLimitType
        : typeof info.limitType === 'string' ? info.limitType
            : typeof info.type === 'string' ? info.type
                : typeof info.window === 'string' ? info.window
                    : ''

    const reached = statusRaw === 'rejected' || statusRaw === 'exceeded'
        || (utilization !== null && utilization >= 1)
        || info.allowed === false
    if (reached) {
        return {
            type: 'limit-reached',
            endsAt: endsAt ?? 0,
            limitType
        }
    }
    if (statusRaw === 'allowed' && utilization === null && endsAt === null) return null
    if (utilization === null && endsAt === null) return null
    return {
        type: 'limit-warning',
        utilization: utilization ?? 0,
        endsAt: endsAt ?? 0,
        limitType
    }
}

/** A display title with script template residue (`${...}`) is never shown. */
function cleanSubagentLabel(value: unknown): string | null {
    const text = nonEmptyString(value)
    if (!text || text.includes('${') || text.includes('`')) return null
    return text
}

export function subagentEventData(type: string, sub: Record<string, unknown>, ts: number): Record<string, unknown> {
    const statusByType: Record<string, string> = {
        'subagent.started': 'running',
        'subagent.completed': 'completed',
        'subagent.failed': 'failed',
        'subagent.cancelled': 'cancelled'
    }
    const status = nonEmptyString(sub.status) ?? statusByType[type] ?? 'running'
    const title = cleanSubagentLabel(sub.title) ?? cleanSubagentLabel(sub.prompt)
        ?? cleanSubagentLabel(sub.agentType) ?? cleanSubagentLabel(sub.agent_type) ?? 'Subagent'
    const prompt = nonEmptyString(sub.prompt)
    const model = nonEmptyString(sub.model)
    const agentType = cleanSubagentLabel(sub.agentType) ?? cleanSubagentLabel(sub.agent_type)
    const parentAgentId = nonEmptyString(sub.parentAgentId) ?? nonEmptyString(sub.parent_agent_id)
    const input: Record<string, unknown> = { agentId: nonEmptyString(sub.agentId) ?? nonEmptyString(sub.agent_id) ?? '' }
    if (prompt) input.prompt = prompt
    if (model) input.model = model
    if (agentType) input.agentType = agentType
    if (parentAgentId) input.parentAgentId = parentAgentId
    const data: Record<string, unknown> = {
        type: type === 'subagent.started' ? 'agent-run-start' : 'agent-run-update',
        agentId: input.agentId,
        status,
        statusText: title,
        input
    }
    if (type === 'subagent.started') data.startedAt = ts
            const result = nonEmptyString(sub.result)
            if (result) data.result = result
            const error = nonEmptyString(sub.error)
            if (error) data.error = error
            else if (status === 'failed') data.error = 'Subagent failed'
            const liveText = nonEmptyString(sub.liveText) ?? nonEmptyString(sub.live_text)
            const activity = liveText ? liveText.trim().split('\n').filter((line) => line.trim().length > 0).at(-1) : null
            if (activity && status === 'running') data.activity = activity.trim().slice(0, 120)
            return data
}

// ---------------------------------------------------------------------------
// Live subscription adapter used by useSSE's core branch

/**
 * W1-07: feed opened sessions' reducer changes into the Rust
 * `TimelinePresenterWasm` (via the bridge). Failures never touch the legacy
 * SyncEvent pipeline.
 */
export function consumeTimelineChanges(
    bridge: { timelinePresenterFor(sessionId: string): { applyChanges(changes: readonly unknown[]): unknown } | null; dropTimelinePresenter(sessionId: string): void },
    openedSessions: ReadonlySet<string>,
    changes: readonly { sessionId?: unknown; type?: unknown }[]
): void {
    const bySession = new Map<string, Array<{ sessionId?: unknown; type?: unknown }>>()
    for (const change of changes) {
        const sid = typeof change.sessionId === 'string' ? change.sessionId : ''
        if (!sid || !openedSessions.has(sid)) continue
        const list = bySession.get(sid)
        if (list) list.push(change)
        else bySession.set(sid, [change])
    }
    for (const [sid, list] of bySession) {
        try {
            if (list.some((change) => change.type === 'snapshot_applied')) bridge.dropTimelinePresenter(sid)
            bridge.timelinePresenterFor(sid)?.applyChanges(list)
        } catch {
            /* optional presenter: never breaks SyncEvent mapping */
        }
    }
}
