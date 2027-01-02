import type { AgentEvent, CodexReview, CodexReviewFinding, NormalizedAgentContent, NormalizedMessage, RoundModelUsage, RoundSummary, ToolResultPermission, UsageData } from '@/chat/types'
import { inlineMediaSourceFromWire } from '@/chat/inlineMediaSource'
import { AGENT_MESSAGE_PAYLOAD_TYPE, asNumber, asString, isObject } from '@berry/protocol'
import { getAgyTaskLogId, isClaudeChatVisibleMessage, stripAgyEchoedTaskResult } from '@berry/protocol/messages'
export { stripAgyEchoedTaskResult } from '@berry/protocol/messages'
import { parseAgentTimestampMs } from '@/chat/agentTimestamp'

function normalizeToolResultPermissions(value: unknown): ToolResultPermission | undefined {
    if (!isObject(value)) return undefined
    const date = asNumber(value.date)
    const result = value.result
    if (date === null) return undefined
    if (result !== 'approved' && result !== 'denied') return undefined

    const mode = asString(value.mode) ?? undefined
    const allowedTools = Array.isArray(value.allowedTools)
        ? value.allowedTools.filter((tool) => typeof tool === 'string')
        : undefined
    const decision = value.decision
    const normalizedDecision = decision === 'approved' || decision === 'approved_for_session' || decision === 'denied' || decision === 'abort'
        ? decision
        : undefined

    return {
        date,
        result,
        mode,
        allowedTools,
        decision: normalizedDecision
    }
}

function normalizeAgentEvent(value: unknown): AgentEvent | null {
    if (!isObject(value) || typeof value.type !== 'string') return null
    return value as AgentEvent
}

function nonNegativeNumber(value: unknown): number | undefined {
    const number = asNumber(value)
    return number !== null && Number.isFinite(number) && number >= 0 ? number : undefined
}

function nonNegativeSafeInteger(value: unknown): number | undefined {
    const number = asNumber(value)
    return number !== null && Number.isSafeInteger(number) && number >= 0 ? number : undefined
}

function normalizeResultUsage(value: unknown): UsageData | undefined {
    if (!isObject(value)) return undefined
    const inputTokens = nonNegativeSafeInteger(value.input_tokens)
    const outputTokens = nonNegativeSafeInteger(value.output_tokens)
    if (inputTokens === undefined || outputTokens === undefined) return undefined
    return {
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        cache_creation_input_tokens: nonNegativeSafeInteger(value.cache_creation_input_tokens),
        cache_read_input_tokens: nonNegativeSafeInteger(value.cache_read_input_tokens)
    }
}

function normalizeRoundSummary(value: unknown): RoundSummary | undefined {
    if (!isObject(value)) return undefined

    const parsedModelUsage: Array<[string, RoundModelUsage]> = []
    if (isObject(value.modelUsage)) {
        for (const [model, rawUsage] of Object.entries(value.modelUsage)) {
            if (!isObject(rawUsage)) continue
            const usage: RoundModelUsage = {
                inputTokens: nonNegativeSafeInteger(rawUsage.inputTokens),
                outputTokens: nonNegativeSafeInteger(rawUsage.outputTokens),
                cacheReadInputTokens: nonNegativeSafeInteger(rawUsage.cacheReadInputTokens),
                cacheCreationInputTokens: nonNegativeSafeInteger(rawUsage.cacheCreationInputTokens)
            }
            parsedModelUsage.push([model, usage])
        }
    }

    const hasModelTokens = parsedModelUsage.some(([, usage]) => Object.values(usage).some(token => token !== undefined))
    const modelUsage = hasModelTokens ? Object.fromEntries(parsedModelUsage) : {}

    const usage = normalizeResultUsage(value.usage)
    const totalCostUsd = nonNegativeNumber(value.total_cost_usd)
    const numTurns = nonNegativeSafeInteger(value.num_turns)
    const durationMs = nonNegativeNumber(value.duration_ms)
    if (!usage && Object.keys(modelUsage).length === 0 && totalCostUsd === undefined && numTurns === undefined && durationMs === undefined) {
        return undefined
    }

    const generationMs = nonNegativeSafeInteger(value.generation_ms)
    const generationOutputTokens = nonNegativeSafeInteger(value.generation_output_tokens)
    const generation = generationMs !== undefined && generationMs > 0
        && generationOutputTokens !== undefined && generationOutputTokens > 0
        ? { generationMs, generationOutputTokens } : {}

    return {
        usage,
        modelUsage,
        totalCostUsd: totalCostUsd && totalCostUsd > 0 ? totalCostUsd : undefined,
        numTurns: numTurns && numTurns > 0 ? numTurns : undefined,
        durationMs,
        ...generation
    }
}

function normalizeAgyRoundSummary(value: Record<string, unknown>): RoundSummary | undefined {
    const raw = value.agy_usage
    const agyUsage: NonNullable<RoundSummary['agyUsage']> = {}
    if (isObject(raw) && !Array.isArray(raw)) {
        for (const key of ['input_tokens', 'output_tokens', 'thinking_tokens', 'cache_read_tokens', 'total_tokens'] as const) {
            const token = nonNegativeSafeInteger(raw[key])
            if (token !== undefined) agyUsage[key] = token
        }
    }
    const durationMs = nonNegativeNumber(value.duration_ms)
    const model = asString(value.model)
    const numTurns = nonNegativeSafeInteger(value.num_turns)
    const hasUsage = Object.keys(agyUsage).length > 0
    if (!hasUsage && durationMs === undefined) return undefined
    const generationMs = nonNegativeSafeInteger(value.generation_ms)
    const generationOutputTokens = nonNegativeSafeInteger(value.generation_output_tokens)
    return {
        provider: 'agy',
        modelUsage: model ? { [model]: {} } : {},
        ...(hasUsage ? { agyUsage } : {}),
        ...(numTurns !== undefined && numTurns > 0 ? { numTurns } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(generationMs && generationOutputTokens ? { generationMs, generationOutputTokens } : {})
    }
}

function normalizeOpencodeRoundSummary(value: unknown): RoundSummary | undefined {
    if (!isObject(value) || Array.isArray(value)) return undefined
    const usage = normalizeResultUsage(value.usage)
    if (
        !usage
        || usage.cache_creation_input_tokens === undefined
        || usage.cache_read_input_tokens === undefined
    ) return undefined

    if (!isObject(value.modelUsage) || Array.isArray(value.modelUsage)) return undefined
    const entries: Array<[string, RoundModelUsage]> = []
    for (const [model, rawUsage] of Object.entries(value.modelUsage)) {
        if (!model || !isObject(rawUsage) || Array.isArray(rawUsage)) return undefined
        const inputTokens = nonNegativeSafeInteger(rawUsage.inputTokens)
        const outputTokens = nonNegativeSafeInteger(rawUsage.outputTokens)
        const cacheReadInputTokens = nonNegativeSafeInteger(rawUsage.cacheReadInputTokens)
        const cacheCreationInputTokens = nonNegativeSafeInteger(rawUsage.cacheCreationInputTokens)
        if (
            inputTokens === undefined
            || outputTokens === undefined
            || cacheReadInputTokens === undefined
            || cacheCreationInputTokens === undefined
        ) return undefined
        entries.push([model, { inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens }])
    }
    if (entries.length === 0) return undefined

    const numTurns = nonNegativeSafeInteger(value.num_turns)
    const durationMs = nonNegativeNumber(value.duration_ms)
    if (numTurns === undefined || numTurns <= 0 || durationMs === undefined) return undefined

    const hasCost = Object.prototype.hasOwnProperty.call(value, 'total_cost_usd')
    const totalCostUsd = hasCost ? nonNegativeNumber(value.total_cost_usd) : undefined
    if (hasCost && (totalCostUsd === undefined || totalCostUsd <= 0)) return undefined

    const generationMs = nonNegativeSafeInteger(value.generation_ms)
    const generationOutputTokens = nonNegativeSafeInteger(value.generation_output_tokens)
    const generation = generationMs !== undefined && generationMs > 0
        && generationOutputTokens !== undefined && generationOutputTokens > 0
        ? { generationMs, generationOutputTokens } : {}

    return {
        ...generation,
        usage,
        modelUsage: Object.fromEntries(entries),
        totalCostUsd,
        numTurns,
        durationMs
    }
}

function normalizeThreadGoal(value: unknown) {
    if (!isObject(value)) return null
    const threadId = asString(value.threadId ?? value.thread_id)
    const objective = asString(value.objective)
    const status = asString(value.status)
    if (!threadId || !objective || !status) return null
    if (
        status !== 'active'
        && status !== 'paused'
        && status !== 'budgetLimited'
        && status !== 'usageLimited'
        && status !== 'blocked'
        && status !== 'complete'
    ) return null
    return {
        threadId,
        objective,
        status,
        tokenBudget: asNumber(value.tokenBudget ?? value.token_budget),
        tokensUsed: asNumber(value.tokensUsed ?? value.tokens_used) ?? 0,
        timeUsedSeconds: asNumber(value.timeUsedSeconds ?? value.time_used_seconds) ?? 0,
        createdAt: asNumber(value.createdAt ?? value.created_at) ?? 0,
        updatedAt: asNumber(value.updatedAt ?? value.updated_at) ?? 0
    }
}

function normalizeCodexTokenUsage(value: unknown, data?: Record<string, unknown>) {
    const info = isObject(value) ? value : null
    if (!info) return null
    const scope = data && isObject(data.scope) ? data.scope : null
    // Codex reports both:
    // - `total`: cumulative usage for the whole session (can be millions).
    // - `last`: current turn/request usage, which matches the live context bar.
    // Prefer `last`; falling back to `total` keeps older payloads working.
    const usageSource = isObject(info.last)
        ? info.last
        : isObject(info.lastTokenUsage)
            ? info.lastTokenUsage
            : isObject(info.last_token_usage)
                ? info.last_token_usage
                : isObject(info.total)
                    ? info.total
                    : isObject(info.totalTokenUsage)
                        ? info.totalTokenUsage
                        : isObject(info.total_token_usage)
                            ? info.total_token_usage
                            : info
    const inputTokens = asNumber(usageSource.inputTokens ?? usageSource.input_tokens)
    const outputTokens = asNumber(usageSource.outputTokens ?? usageSource.output_tokens)
    if (inputTokens === null || outputTokens === null) return null

    return {
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        // Codex `inputTokens` already includes cached input tokens; expose cache
        // hits for display, but use `context_tokens` to avoid double-counting.
        cache_creation_input_tokens: undefined,
        cache_read_input_tokens: asNumber(
            usageSource.cachedInputTokens
            ?? usageSource.cached_input_tokens
            ?? usageSource.cacheReadInputTokens
            ?? usageSource.cache_read_input_tokens
        ) ?? undefined,
        context_tokens: asNumber(
            info.contextTokens
            ?? info.context_tokens
            ?? usageSource.contextTokens
            ?? usageSource.context_tokens
        ) ?? inputTokens,
        context_window: asNumber(info.modelContextWindow ?? info.model_context_window) ?? undefined,
        thread_id: asString(
            data?.thread_id
            ?? data?.threadId
            ?? scope?.thread_id
            ?? scope?.threadId
            ?? info.thread_id
            ?? info.threadId
        ) ?? undefined,
        scope_role: asString(data?.scope_role ?? data?.scopeRole ?? scope?.role) ?? undefined
    }
}

function normalizePlanStatus(value: unknown): 'pending' | 'in_progress' | 'completed' {
    const raw = typeof value === 'string' ? value.trim().toLowerCase().replace(/[\s-]/g, '_') : ''
    if (raw === 'completed' || raw === 'complete' || raw === 'done') return 'completed'
    if (raw === 'in_progress' || raw === 'inprogress' || raw === 'active' || raw === 'running') return 'in_progress'
    return 'pending'
}

function normalizePlanEntries(value: unknown): Array<{ step: string; status: 'pending' | 'in_progress' | 'completed' }> {
    const record = isObject(value) ? value : null
    const entries = Array.isArray(value)
        ? value
        : Array.isArray(record?.plan)
            ? record.plan
            : Array.isArray(record?.items)
                ? record.items
                : Array.isArray(record?.steps)
                    ? record.steps
                    : []

    const plan: Array<{ step: string; status: 'pending' | 'in_progress' | 'completed' }> = []
    for (const entry of entries) {
        if (typeof entry === 'string') {
            plan.push({ step: entry, status: 'pending' })
            continue
        }
        if (!isObject(entry)) continue
        const step = asString(entry.step)
            ?? asString(entry.content)
            ?? asString(entry.text)
            ?? asString(entry.title)
            ?? asString(entry.description)
        if (!step) continue
        plan.push({
            step,
            status: normalizePlanStatus(entry.status ?? entry.state)
        })
    }
    return plan
}

function normalizeCodexReviewFinding(value: unknown): CodexReviewFinding | null {
    if (!isObject(value)) return null
    const title = asString(value.title)
    const body = asString(value.body)
    if (!title || !body) return null

    const codeLocation = isObject(value.code_location)
        ? value.code_location
        : isObject(value.codeLocation)
            ? value.codeLocation
            : null
    const lineRange = codeLocation && isObject(codeLocation.line_range)
        ? codeLocation.line_range
        : codeLocation && isObject(codeLocation.lineRange)
            ? codeLocation.lineRange
            : null

    return {
        title,
        body,
        priority: asNumber(value.priority),
        confidenceScore: asNumber(value.confidence_score ?? value.confidenceScore),
        filePath: codeLocation ? asString(codeLocation.absolute_file_path ?? codeLocation.absoluteFilePath ?? codeLocation.path) : null,
        lineStart: lineRange ? asNumber(lineRange.start) : null,
        lineEnd: lineRange ? asNumber(lineRange.end) : null
    }
}

function normalizeCodexReviewJson(value: unknown): CodexReview | null {
    if (!isObject(value)) return null
    const hasReviewMarker = Array.isArray(value.findings)
        || 'overall_correctness' in value
        || 'overallCorrectness' in value
        || 'overall_explanation' in value
        || 'overallExplanation' in value
    if (!hasReviewMarker) return null

    const findings = Array.isArray(value.findings)
        ? value.findings
            .map(normalizeCodexReviewFinding)
            .filter((finding): finding is CodexReviewFinding => finding !== null)
        : []

    const overallCorrectness = asString(value.overall_correctness ?? value.overallCorrectness)
    const overallExplanation = asString(value.overall_explanation ?? value.overallExplanation)
    const overallConfidenceScore = asNumber(value.overall_confidence_score ?? value.overallConfidenceScore)

    if (findings.length === 0 && !overallCorrectness && !overallExplanation && overallConfidenceScore === null) {
        return null
    }

    return {
        findings,
        overallCorrectness,
        overallExplanation,
        overallConfidenceScore
    }
}

function parseCodexReviewMessage(message: string): CodexReview | null {
    const trimmed = message.trim()
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null
    try {
        return normalizeCodexReviewJson(JSON.parse(trimmed) as unknown)
    } catch {
        return null
    }
}

function normalizeAssistantOutput(
    messageId: string,
    localId: string | null,
    createdAt: number,
    data: Record<string, unknown>,
    meta?: unknown,
): NormalizedMessage | null {
    const uuid = asString(data.uuid) ?? messageId
    const parentUUID = asString(data.parentUuid) ?? null
    const isSidechain = Boolean(data.isSidechain)
    const agentTimestamp = parseAgentTimestampMs(data.timestamp)
    const parentToolUseId = asString(data.parentToolUseId) ?? null

    const message = isObject(data.message) ? data.message : null
    if (!message) return null

    // Live-stream markers (cli utils/streamSnapshots.ts): the settled line
    // carries the ids of the live text / reasoning snapshots it supersedes, so
    // the timeline collapses each streaming bubble into the matching final
    // block instead of showing both.
    const settledTextStreamId = asString(data.streamId)
    const settledReasoningStreamId = asString(data.reasoningStreamId)
    let textMarkerAttached = false
    let reasoningMarkerAttached = false

    const modelContent = message.content
    const blocks: NormalizedAgentContent[] = []

    if (typeof modelContent === 'string') {
        blocks.push({
            type: 'text',
            text: modelContent,
            uuid,
            ...(settledTextStreamId !== null && !textMarkerAttached ? { streamId: settledTextStreamId } : {}),
            parentUUID
        })
        textMarkerAttached = true
    } else if (Array.isArray(modelContent)) {
        for (const block of modelContent) {
            if (!isObject(block) || typeof block.type !== 'string') continue
            if (block.type === 'text' && typeof block.text === 'string') {
                blocks.push({
                    type: 'text',
                    text: block.text,
                    uuid,
                    ...(settledTextStreamId !== null && !textMarkerAttached ? { streamId: settledTextStreamId } : {}),
                    parentUUID
                })
                textMarkerAttached = true
                continue
            }
            if (block.type === 'thinking' && typeof block.thinking === 'string') {
                blocks.push({
                    type: 'reasoning',
                    text: block.thinking,
                    uuid,
                    ...(settledReasoningStreamId !== null && !reasoningMarkerAttached
                        ? { streamId: settledReasoningStreamId }
                        : {}),
                    parentUUID
                })
                reasoningMarkerAttached = true
                continue
            }
            if (block.type === 'tool_use' && typeof block.id === 'string') {
                const name = asString(block.name) ?? 'Tool'
                const input = 'input' in block ? (block as Record<string, unknown>).input : undefined
                const description = isObject(input) && typeof input.description === 'string' ? input.description : null
                blocks.push({ type: 'tool-call', id: block.id, name, input, description, uuid, parentUUID })
            }
        }
    }

    const usage = isObject(message.usage) ? (message.usage as Record<string, unknown>) : null
    const inputTokens = usage ? asNumber(usage.input_tokens) : null
    const outputTokens = usage ? asNumber(usage.output_tokens) : null
    const model = asString(message.model) ?? null
    // A record whose every figure is zero measured nothing. Older stores
    // carry migrated assistant rows like this (usage {0, 0, 0, 0} with a
    // context_window): attached as a measurement, the last such row made the
    // status bar read "0% · 0 / 960k" whenever no live usage row stood after it.
    const hasUsage = inputTokens !== null && outputTokens !== null
        && (inputTokens > 0 || outputTokens > 0
            || (asNumber(usage?.cache_creation_input_tokens) ?? 0) > 0
            || (asNumber(usage?.cache_read_input_tokens) ?? 0) > 0)

    return {
        id: messageId,
        localId,
        createdAt,
        model,
        role: 'agent',
        isSidechain,
        parentToolUseId,
        content: blocks,
        meta,
        agentTimestamp,
        usage: hasUsage ? {
            input_tokens: inputTokens,
            output_tokens: outputTokens,
            cache_creation_input_tokens: asNumber(usage?.cache_creation_input_tokens) ?? undefined,
            cache_read_input_tokens: asNumber(usage?.cache_read_input_tokens) ?? undefined,
            service_tier: asString(usage?.service_tier) ?? undefined,
            context_window: asNumber(usage?.context_window) ?? undefined
        } : undefined
    }
}

function normalizeUserOutput(
    messageId: string,
    localId: string | null,
    createdAt: number,
    data: Record<string, unknown>,
    meta?: unknown,
): NormalizedMessage | null {
    const uuid = asString(data.uuid) ?? messageId
    const parentUUID = asString(data.parentUuid) ?? null
    const isSidechain = Boolean(data.isSidechain)
    const agentTimestamp = parseAgentTimestampMs(data.timestamp)
    const parentToolUseId = asString(data.parentToolUseId) ?? null

    const message = isObject(data.message) ? data.message : null
    if (!message) return null

    const messageContent = message.content

    if (isSidechain && typeof messageContent === 'string') {
        return {
            id: messageId,
            localId,
            createdAt,
            role: 'agent',
            isSidechain: true,
            parentToolUseId,
            content: [{ type: 'sidechain', uuid, parentUUID, prompt: messageContent }],
            agentTimestamp
        }
    }

    // Handle system-injected messages that arrive as type:'user' through
    // the agent output path. Real user text goes through normalizeUserRecord.
    //
    // All string-content user messages here are system-injected (subagent
    // prompts, task notifications, system reminders, etc.).  Always emit as
    // sidechain so the uuid/parentUUID chain is preserved — the reducer uses
    // sidechain UUIDs to identify sentinel auto-replies.  Task-notification
    // summaries are extracted as events by the reducer, not here.
    if (typeof messageContent === 'string') {
        return {
            id: messageId,
            localId,
            createdAt,
            role: 'agent',
            isSidechain: true,
            parentToolUseId,
            content: [{ type: 'sidechain', uuid, parentUUID, prompt: messageContent }],
            agentTimestamp
        }
    }

    // Sidechain user messages with array content (e.g. subagent prompts
    // that Claude Code serialised as [{type:'text', text:'...'}] instead
    // of a plain string).  Extract the text and treat as sidechain so the
    // tracer can match it to the parent Task tool call.
    if (isSidechain && Array.isArray(messageContent)) {
        const textParts = messageContent
            .filter((b: unknown) => isObject(b) && b.type === 'text' && typeof b.text === 'string')
            .map((b: Record<string, unknown>) => b.text as string)
        if (textParts.length > 0) {
            return {
                id: messageId,
                localId,
                createdAt,
                role: 'agent',
                isSidechain: true,
                parentToolUseId,
                content: [{ type: 'sidechain', uuid, parentUUID, prompt: textParts.join('\n\n') }],
                agentTimestamp
            }
        }
    }

    // Non-sidechain array content that is all text blocks — these are real
    // user messages that the CLI wrapped as agent output because
    // isExternalUserMessage rejects array content. Emit as role:'user' so
    // they display in the user lane.
    if (!isSidechain && Array.isArray(messageContent)) {
        const textParts = messageContent
            .filter((b: unknown) => isObject(b) && b.type === 'text' && typeof b.text === 'string')
            .map((b: Record<string, unknown>) => b.text as string)
        if (textParts.length > 0 && textParts.length === messageContent.length) {
            return {
                id: messageId,
                localId,
                createdAt,
                role: 'user',
                isSidechain: false,
                content: { type: 'text', text: textParts.join('\n\n') },
                meta,
                agentTimestamp
            }
        }
    }

    const blocks: NormalizedAgentContent[] = []

    if (Array.isArray(messageContent)) {
        for (const block of messageContent) {
            if (!isObject(block) || typeof block.type !== 'string') continue
            if (block.type === 'text' && typeof block.text === 'string') {
                blocks.push({ type: 'text', text: block.text, uuid, parentUUID })
                continue
            }
            if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
                const isError = Boolean(block.is_error)
                const rawContent = 'content' in block ? (block as Record<string, unknown>).content : undefined
                const embeddedToolUseResult = 'toolUseResult' in data ? (data as Record<string, unknown>).toolUseResult : null

                const permissions = normalizeToolResultPermissions(block.permissions)

                blocks.push({
                    type: 'tool-result',
                    tool_use_id: block.tool_use_id,
                    content: embeddedToolUseResult ?? rawContent,
                    is_error: isError,
                    uuid,
                    parentUUID,
                    permissions
                })
            }
        }
    }

    return {
        id: messageId,
        localId,
        createdAt,
        role: 'agent',
        isSidechain,
        parentToolUseId,
        content: blocks,
        meta,
        agentTimestamp
    }
}

export {
    AGY_ASYNC_TASK_TOOL,
    AGY_ERROR_TOOL,
    AGY_TASK_LOG_TOOL,
    parseAgyAsyncTaskMessage,
    parseAgyErrorMessage,
    stripAgyActionPreamble,
    stripAgyReadArtifacts,
} from './normalizeAgy'
import {
    AGY_ASYNC_TASK_TOOL,
    AGY_ERROR_TOOL,
    AGY_TASK_LOG_TOOL,
    humanizeAgyActionType,
    mapAgyToolCall,
    normalizeAgyToolInput,
    parseAgyAsyncTaskMessage,
    parseAgyErrorMessage,
    stripAgyActionPreamble,
    stripAgyReadArtifacts,
} from './normalizeAgy'

export function isSkippableAgentContent(content: unknown): boolean {
    if (!isObject(content) || content.type !== 'output') return false
    const data = isObject(content.data) ? content.data : null
    if (!data) return false
    if (Boolean(data.isMeta) || Boolean(data.isCompactSummary)) return true
    // A recap with no text is pure noise — drop it here rather than let it reach
    // the away_summary branch (a bare "recap:" row) or, via a null return, fall
    // through to the raw-JSON stringify fallback in normalize.ts.
    if (data.type === 'system' && data.subtype === 'away_summary' && !asString(data.content)?.trim()) return true
    // Empty agy planner steps (no text, no tool calls) carry nothing to render —
    // skip cleanly so they don't fall through to the raw-JSON stringify fallback.
    if (data.type === 'agy_message' && !(asString(data.content) ?? '').trim()) return true
    return !isClaudeChatVisibleMessage({ type: data.type, subtype: data.subtype })
}

export function isCodexContent(content: unknown): boolean {
    return isObject(content) && content.type === AGENT_MESSAGE_PAYLOAD_TYPE
}

export function normalizeAgentRecord(
    messageId: string,
    localId: string | null,
    createdAt: number,
    content: unknown,
    meta?: unknown,
): NormalizedMessage | null {
    if (!isObject(content) || typeof content.type !== 'string') return null

    if (content.type === 'output') {
        const data = isObject(content.data) ? content.data : null
        if (!data || typeof data.type !== 'string') return null

        // Skip meta/compact-summary messages (parity with berry-app)
        if (data.isMeta) return null
        if (data.isCompactSummary) return null
        if (!isClaudeChatVisibleMessage({ type: data.type, subtype: data.subtype })) return null

        // Claude Code reports a failed API call ("Prompt is too long", usage
        // limits, logged out) as a synthetic assistant message with a top-level
        // `error`. Render it as an error, and keep its all-zero usage out of
        // the context gauge.
        if (data.type === 'assistant' && typeof data.error === 'string') {
            const message = isObject(data.message) ? data.message : null
            const text = Array.isArray(message?.content)
                ? message.content
                    .flatMap((block) => isObject(block) && typeof block.text === 'string' ? [block.text] : [])
                    .join('\n')
                : asString(message?.content)
            return {
                id: messageId,
                localId,
                createdAt,
                role: 'event',
                content: { type: 'error', message: text?.trim() || data.error },
                isSidechain: Boolean(data.isSidechain),
                parentToolUseId: asString(data.parentToolUseId) ?? null,
                meta
            }
        }

        if (data.type === 'assistant') {
            return normalizeAssistantOutput(messageId, localId, createdAt, data, meta)
        }
        if (data.type === 'user') {
            return normalizeUserOutput(messageId, localId, createdAt, data, meta)
        }
        if (data.type === 'summary' && typeof data.summary === 'string') {
            return {
                id: messageId,
                localId,
                createdAt,
                role: 'agent',
                isSidechain: false,
                content: [{ type: 'summary', summary: data.summary }],
                meta
            }
        }
        if (data.type === 'system' && data.subtype === 'api_error') {
            return {
                id: messageId,
                localId,
                createdAt,
                role: 'event',
                content: {
                    type: 'api-error',
                    retryAttempt: asNumber(data.retryAttempt) ?? 0,
                    maxRetries: asNumber(data.maxRetries) ?? 0,
                    error: data.error
                },
                isSidechain: false,
                meta
            }
        }
        if (data.type === 'system' && data.subtype === 'turn_duration') {
            const summary = normalizeRoundSummary(data.resultSummary)
            const isSidechain = Boolean(data.isSidechain)
            const parentToolUseId = asString(data.parentToolUseId) ?? null
            if (summary) {
                return {
                    id: messageId,
                    localId,
                    createdAt,
                    role: 'event',
                    content: { type: 'turn-summary', summary },
                    isSidechain,
                    parentToolUseId,
                    meta
                }
            }
            return {
                id: messageId,
                localId,
                createdAt,
                role: 'event',
                content: {
                    type: 'turn-duration',
                    durationMs: asNumber(data.durationMs) ?? 0,
                    targetMessageId: asString(data.messageId) ?? undefined
                },
                isSidechain,
                parentToolUseId,
                meta
            }
        }
        if (data.type === 'system' && data.subtype === 'away_summary') {
            // Recap text lives in `content`. Empty recaps are dropped upstream by
            // isSkippableAgentContent, so content is a non-empty string here.
            return {
                id: messageId,
                localId,
                createdAt,
                role: 'event',
                content: {
                    type: 'recap',
                    text: asString(data.content) ?? ''
                },
                isSidechain: false,
                meta
            }
        }
        if (data.type === 'system' && data.subtype === 'microcompact_boundary') {
            const metadata = isObject(data.microcompactMetadata) ? data.microcompactMetadata : null
            return {
                id: messageId,
                localId,
                createdAt,
                role: 'event',
                content: {
                    type: 'microcompact',
                    trigger: asString(metadata?.trigger) ?? 'auto',
                    preTokens: asNumber(metadata?.preTokens) ?? 0,
                    tokensSaved: asNumber(metadata?.tokensSaved) ?? 0
                },
                isSidechain: false,
                meta
            }
        }
        if (data.type === 'system' && data.subtype === 'compact_boundary') {
            const metadata = isObject(data.compactMetadata) ? data.compactMetadata : null
            return {
                id: messageId,
                localId,
                createdAt,
                role: 'event',
                content: {
                    type: 'compact',
                    trigger: asString(metadata?.trigger) ?? 'auto',
                    preTokens: asNumber(metadata?.preTokens) ?? 0
                },
                isSidechain: false,
                meta
            }
        }

        // agy (Antigravity) PTY messages — render the actual response text and
        // tool calls instead of falling through to the raw-JSON stringify
        // fallback. Empty planner steps (intermediate, no content) are skipped so
        // they don't produce empty chat bubbles.
        if (data.type === 'agy_message') {
            const text = stripAgyEchoedTaskResult(asString(data.content) ?? '')
            if (!text.trim()) return null
            // Transitional "Inside the task-NNN log…" narration → a compact
            // Send-Message-style chip, not a full agent bubble. The actual task
            // result renders in its own background-task card, so this stays a thin
            // marker of what the agent is doing.
            const taskLogId = getAgyTaskLogId(text)
            if (taskLogId) {
                const toolCallId = `${messageId}:tasklog`
                return {
                    id: messageId,
                    localId,
                    createdAt,
                    role: 'agent',
                    isSidechain: false,
                    content: [
                        { type: 'tool-call', id: toolCallId, name: AGY_TASK_LOG_TOOL, input: { task: `task-${taskLogId}` }, description: null, uuid: messageId, parentUUID: null },
                        { type: 'tool-result', tool_use_id: toolCallId, content: '', is_error: false, uuid: messageId, parentUUID: null }
                    ],
                    meta
                }
            }
            return {
                id: messageId,
                localId,
                createdAt,
                role: 'agent',
                isSidechain: false,
                content: [{ type: 'text', text, uuid: messageId, parentUUID: null }],
                // Per-turn model (display name from the conversation DB), surfaced
                // in the message metadata footer like the other flavors.
                model: asString(data.model) ?? null,
                meta
            }
        }
        // agy tool ACTION (VIEW_FILE, RUN_COMMAND, …): render as a collapsible tool
        // card keyed by the (humanized) action type, with the result as detail —
        // instead of dumping the raw result text as a chat bubble.
        if (data.type === 'agy_tool_action') {
            const rawActionName = asString(data.name) ?? 'Tool'
            // Key the tool-call by conversationId:stepIdx when present — the SAME id
            // the PreToolUse permission request uses — so a gated tool's approval
            // card and this result merge into ONE card (no stuck "running"
            // duplicate), while the pending approval still shows in real time.
            // Falls back to messageId for auto-allowed tools (no permission raised).
            const toolCallId = asString(data.toolUseId) ?? messageId

            let name: string
            let input: Record<string, unknown> | undefined
            let description: string | null
            let content: string
            let isError = false
            if (rawActionName === 'SYSTEM_MESSAGE') {
                // Not a real tool call — a deferred async/background task result.
                // Strip the "<SYSTEM_MESSAGE> not actually sent by the user…"
                // framing and render it as a dedicated background-task card so the
                // output stays visible without masquerading as an invocation.
                const parsed = parseAgyAsyncTaskMessage(asString(data.content) ?? '')
                name = AGY_ASYNC_TASK_TOOL
                input = undefined
                description = parsed.summary
                content = parsed.body
                isError = parsed.isError
            } else if (rawActionName === 'ERROR_MESSAGE') {
                // Not a tool result — agy's feedback that the model emitted a
                // malformed tool call (with agent-directed retry guidance). Render
                // as a dedicated error card so it reads as a failure, not a
                // mislabeled "Error message" tool invocation.
                const parsed = parseAgyErrorMessage(asString(data.content) ?? '')
                name = AGY_ERROR_TOOL
                input = undefined
                description = parsed.summary
                content = parsed.body
                isError = true
            } else {
                // Pair the invocation (toolName + input) the CLI forwarded from the
                // preceding PLANNER_RESPONSE with this action's result, so the card
                // shows the command/path/args like the other flavors instead of
                // just the raw result blob.
                const mapped = mapAgyToolCall(
                    asString(data.toolName),
                    rawActionName,
                    isObject(data.input) ? data.input : undefined
                )
                name = mapped.name
                input = mapped.input
                description = mapped.description
                content = stripAgyActionPreamble(asString(data.content) ?? '', name, rawActionName)
                // view_file → Read: also drop agy's per-line "<n>: " prefixes and
                // the "The above content shows…" trailer so the code block renders
                // clean, single-gutter line numbers.
                if (name === 'Read' || rawActionName === 'VIEW_FILE') content = stripAgyReadArtifacts(content)
            }
            // agy action entries are already DONE, so pair the tool-call with a
            // tool-result (matching ids) — that makes the card render as COMPLETED
            // (with its result) instead of perpetually "Running".
            return {
                id: messageId,
                localId,
                createdAt,
                role: 'agent',
                isSidechain: false,
                content: [
                    {
                        type: 'tool-call',
                        id: toolCallId,
                        name,
                        input,
                        description,
                        nativeKind: name === 'Read' || rawActionName === 'VIEW_FILE'
                            ? 'agy-numbered-read'
                            : null,
                        uuid: messageId,
                        parentUUID: null
                    },
                    {
                        type: 'tool-result',
                        tool_use_id: toolCallId,
                        content,
                        is_error: isError,
                        uuid: messageId,
                        parentUUID: null
                    }
                ],
                meta
            }
        }
        return null
    }

    if (content.type === 'event') {
        const event = normalizeAgentEvent(content.data)
        if (!event) return null
        return {
            id: messageId,
            localId,
            createdAt,
            role: 'event',
            content: event,
            isSidechain: false,
            meta
        }
    }

    if (content.type === AGENT_MESSAGE_PAYLOAD_TYPE) {
        const data = isObject(content.data) ? content.data : null
        if (!data || typeof data.type !== 'string') return null
        const turnId = asString(data.turn_id ?? data.turnId) ?? undefined
        if (turnId) meta = { ...(isObject(meta) ? meta : {}), codexTurnId: turnId }

        if (
            data.type === 'agent-run-start'
            || data.type === 'agent-run-update'
            || data.type === 'agent-run-trace'
        ) {
            return {
                id: messageId,
                localId,
                createdAt,
                role: 'event',
                content: data as AgentEvent,
                isSidechain: false,
                meta
            }
        }

        if (data.type === 'round-summary') {
            const summary = isObject(data.summary) && data.summary.provider === 'agy'
                ? normalizeAgyRoundSummary(data.summary)
                : normalizeOpencodeRoundSummary(data.summary)
            if (!summary) return null
            return {
                id: messageId,
                localId,
                createdAt,
                role: 'event',
                content: { type: 'turn-summary', summary },
                isSidechain: false,
                meta
            }
        }

        if (data.type === 'generated-image') {
            const imageId = asString(data.imageId ?? data.image_id)
            if (!imageId) return null
            const uuid = asString(data.id) ?? messageId
            const source = inlineMediaSourceFromWire(data.source)
            return {
                id: messageId,
                localId,
                createdAt,
                role: 'agent',
                isSidechain: false,
                content: [{
                    type: 'generated-image',
                    imageId,
                    fileName: asString(data.fileName ?? data.file_name) ?? 'generated-image',
                    mimeType: asString(data.mimeType ?? data.mime_type),
                    uuid,
                    parentUUID: null,
                    source,
                }],
                meta
            }
        }

        if (data.type === 'delivered-file') {
            const fileId = asString(data.fileId ?? data.file_id)
            if (!fileId) return null
            const uuid = asString(data.id) ?? messageId
            const rawSize = data.size
            const size = typeof rawSize === 'number' && Number.isFinite(rawSize) ? Math.max(0, Math.trunc(rawSize)) : 0
            const rawExpires = data.expiresAt ?? data.expires_at
            const expiresAt = typeof rawExpires === 'number' && Number.isFinite(rawExpires) ? rawExpires : null
            const rawMode = asString(data.displayMode ?? data.display_mode)
            const displayMode: 'inline' | 'card' | null = rawMode === 'inline' || rawMode === 'card' ? rawMode : null
            const width = typeof data.width === 'number' && Number.isFinite(data.width) && data.width > 0 ? Math.trunc(data.width) : null
            const height = typeof data.height === 'number' && Number.isFinite(data.height) && data.height > 0 ? Math.trunc(data.height) : null
            const rawDur = data.durationMs ?? data.duration_ms
            const durationMs = typeof rawDur === 'number' && Number.isFinite(rawDur) && rawDur > 0 ? Math.trunc(rawDur) : null
            const posterFileId = asString(data.posterFileId ?? data.poster_file_id)
            return {
                id: messageId,
                localId,
                createdAt,
                role: 'agent',
                isSidechain: false,
                content: [{
                    type: 'delivered-file',
                    fileId,
                    fileName: asString(data.fileName ?? data.file_name ?? data.filename) ?? fileId,
                    mimeType: asString(data.mimeType ?? data.mime_type) ?? 'application/octet-stream',
                    size,
                    sha256: asString(data.sha256),
                    title: asString(data.title),
                    caption: asString(data.caption),
                    expiresAt,
                    displayMode,
                    width,
                    height,
                    durationMs,
                    posterFileId,
                    uuid,
                    parentUUID: null,
                }],
                meta
            }
        }

        if (data.type === 'error' && typeof data.message === 'string') {
            return {
                id: messageId,
                localId,
                createdAt,
                role: 'event',
                content: {
                    type: 'error',
                    message: data.message
                },
                isSidechain: false,
                meta
            }
        }

        if (data.type === 'message' && typeof data.message === 'string') {
            const streamId = asString(data.id)
            const isPiStreamSnapshot = data.streamSnapshot === true
                || (streamId !== null && /^pi-.+-turn-\d+-message-\d+-text-\d+$/.test(streamId))
            const review = isPiStreamSnapshot ? null : parseCodexReviewMessage(data.message)
            if (review) {
                return {
                    id: messageId,
                    localId,
                    createdAt,
                    role: 'agent',
                    isSidechain: false,
                    content: [{ type: 'codex-review', review, uuid: messageId, parentUUID: null }],
                    meta
                }
            }
            return {
                id: messageId,
                localId,
                createdAt,
                role: 'agent',
                isSidechain: false,
                content: [{
                    type: 'text',
                    text: data.message,
                    uuid: messageId,
                    ...(streamId !== null ? { streamId } : {}),
                    parentUUID: null
                }],
                meta
            }
        }

        if (data.type === 'reasoning' && typeof data.message === 'string') {
            const streamId = asString(data.id) ?? messageId
            return {
                id: messageId,
                localId,
                createdAt,
                role: 'agent',
                isSidechain: false,
                content: [{ type: 'reasoning', text: data.message, uuid: messageId, streamId, parentUUID: null }],
                meta
            }
        }

        if (data.type === 'context_compacted') {
            return {
                id: messageId,
                localId,
                createdAt,
                role: 'event',
                content: {
                    type: 'compact-summary',
                    // Native completion alone does not imply summary or token
                    // content; the common presentation uses only available facts.
                    summary: '',
                    compactionId: asString(data.id) ?? undefined,
                    tokensBefore: asNumber(data.preTokens ?? data.pre_tokens) ?? undefined
                },
                isSidechain: false,
                meta
            }
        }

        // Defensive parity with context_compacted above: a compact-summary
        // arriving in the codex envelope (e.g. from an older import path or a
        // future producer) must not be silently dropped by the codex-content
        // filter — preserve its facts for the common compaction presentation.
        if (data.type === 'compact-summary' && typeof data.summary === 'string') {
            return {
                id: messageId,
                localId,
                createdAt,
                role: 'event',
                content: {
                    type: 'compact-summary',
                    summary: data.summary,
                    compactionId: asString(data.compactionId) ?? undefined,
                    tokensBefore: asNumber(data.tokensBefore) ?? undefined,
                    tokensAfter: asNumber(data.tokensAfter) ?? undefined,
                    estimatedTokensAfter: asNumber(data.estimatedTokensAfter) ?? undefined
                },
                isSidechain: false,
                meta
            }
        }

        if (data.type === 'turn_duration') {
            const durationMs = nonNegativeNumber(data.durationMs)
            const scope = isObject(data.scope) ? data.scope : null
            const scopeRole = asString(data.scope_role ?? data.scopeRole ?? scope?.role)
            if (data.flavor !== 'codex' || data.berryUsageScope === 'imported-history'
                || scopeRole === 'child' || !turnId || durationMs === undefined) return null
            const generationMs = nonNegativeSafeInteger(data.generationMs)
            const generationOutputTokens = nonNegativeSafeInteger(data.generationOutputTokens)
            const generation = generationMs !== undefined && generationMs > 0
                && generationOutputTokens !== undefined && generationOutputTokens > 0
                ? { generationMs, generationOutputTokens } : {}
            return {
                id: messageId,
                localId,
                createdAt,
                role: 'event',
                content: { type: 'turn-duration', provider: 'codex', durationMs, turnId, ...generation },
                isSidechain: false,
                meta
            }
        }

        if (data.type === 'token_count') {
            const usage = normalizeCodexTokenUsage(data.info, data)
            return usage ? {
                id: messageId,
                localId,
                createdAt,
                role: 'event',
                content: {
                    type: 'token-count',
                    info: data.info,
                    ...(data.flavor === 'codex'
                        ? {
                            provider: 'codex' as const,
                            turnId,
                            model: asString(data.model) ?? undefined
                        }
                        : {})
                },
                isSidechain: false,
                meta,
                usage
            } : null
        }

        if (data.type === 'thread_goal_updated') {
            const goal = normalizeThreadGoal(data.goal)
            if (!goal) return null
            return {
                id: messageId,
                localId,
                createdAt,
                role: 'event',
                content: {
                    type: 'thread-goal-updated',
                    threadId: asString(data.threadId ?? data.thread_id) ?? goal.threadId,
                    turnId: asString(data.turnId ?? data.turn_id) ?? undefined,
                    goal
                },
                isSidechain: false,
                meta
            }
        }

        if (data.type === 'thread_goal_cleared') {
            return {
                id: messageId,
                localId,
                createdAt,
                role: 'event',
                content: {
                    type: 'thread-goal-cleared',
                    threadId: asString(data.threadId ?? data.thread_id) ?? undefined
                },
                isSidechain: false,
                meta
            }
        }

        if (data.type === 'tool-call' && typeof data.callId === 'string') {
            const uuid = asString(data.id) ?? messageId
            return {
                id: messageId,
                localId,
                createdAt,
                role: 'agent',
                isSidechain: false,
                content: [{
                    type: 'tool-call',
                    id: data.callId,
                    name: asString(data.name) ?? 'unknown',
                    input: data.input,
                    description: asString(data.description),
                    nativeTitle: asString(data.nativeTitle ?? data.title),
                    nativeKind: asString(data.nativeKind ?? data.kind),
                    ...('progress' in data ? { progress: data.progress } : {}),
                    uuid,
                    parentUUID: null
                }],
                meta
            }
        }

        if (data.type === 'tool-call-result' && typeof data.callId === 'string') {
            const uuid = asString(data.id) ?? messageId
            const command = isObject(data.output) && data.output.type === 'exec_command_end' ? data.output : null
            const commandFailed = command !== null && (
                ['failed', 'cancelled', 'canceled', 'declined', 'interrupted'].includes(String(command.status))
                || (typeof command.exit_code === 'number' && command.exit_code !== 0)
                || Boolean(command.error)
            )
            const duration = command?.duration_ms
            const commandExecution = command ? {
                input: Object.fromEntries(['command', 'cwd', 'command_actions', 'command_source']
                    .filter(key => command[key] !== undefined).map(key => [key, command[key]])),
                ...(typeof duration === 'number' && Number.isFinite(duration) && duration >= 0 ? { durationMs: duration } : {})
            } : undefined
            return {
                id: messageId,
                localId,
                createdAt,
                role: 'agent',
                isSidechain: false,
                content: [{
                    type: 'tool-result',
                    tool_use_id: data.callId,
                    content: data.output,
                    is_error: Boolean(data.is_error) || commandFailed,
                    ...(commandExecution ? { commandExecution } : {}),
                    uuid,
                    parentUUID: null
                }],
                meta
            }
        }

        if (data.type === 'plan') {
            const plan = normalizePlanEntries(data.entries ?? data.items ?? data)
            if (plan.length === 0) return null
            const uuid = asString(data.id) ?? messageId
            return {
                id: messageId,
                localId,
                createdAt,
                role: 'agent',
                isSidechain: false,
                content: [
                    {
                        type: 'tool-call',
                        id: 'cursor-plan-state',
                        name: 'update_plan',
                        input: {
                            plan,
                            source: 'cursor'
                        },
                        description: null,
                        uuid,
                        parentUUID: null
                    },
                    {
                        type: 'tool-result',
                        tool_use_id: 'cursor-plan-state',
                        content: {
                            plan,
                            source: 'cursor'
                        },
                        is_error: false,
                        uuid,
                        parentUUID: null
                    }
                ],
                meta
            }
        }

        if (data.type === 'plan_update') {
            const plan = normalizePlanEntries(data.plan ?? data.update ?? data.items ?? data.steps ?? data)
            if (plan.length === 0) return null
            const uuid = asString(data.id) ?? messageId
            return {
                id: messageId,
                localId,
                createdAt,
                role: 'agent',
                isSidechain: false,
                content: [
                    {
                        type: 'tool-call',
                        id: 'codex-plan-state',
                        name: 'update_plan',
                        input: {
                            plan,
                            source: 'codex'
                        },
                        description: null,
                        uuid,
                        parentUUID: null
                    },
                    {
                        type: 'tool-result',
                        tool_use_id: 'codex-plan-state',
                        content: {
                            plan,
                            source: 'codex',
                            status: 'updated'
                        },
                        is_error: false,
                        uuid: `${uuid}:result`,
                        parentUUID: null
                    }
                ],
                meta
            }
        }
    }

    return null
}
