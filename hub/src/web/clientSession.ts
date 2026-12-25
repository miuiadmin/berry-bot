import type { QueuedPromptWait } from '@berry/protocol'
import type { AgentState, AgentStateCompletedRequest, Metadata, Session, SyncEvent } from '@berry/protocol/types'
import { computeWeakEtag } from './weakEtag'

/**
 * Pure CLI-internal `metadata` keys that clients never read. Stripped on
 * client-facing projections (`GET /api/sessions/:id` and `summaryOnly=1` SSE
 * broadcasts) without mutating SQLite or `/cli` routes.
 */
export const CLIENT_OMITTED_METADATA_KEYS = [
    'conversationHistoryEntryIds',
    'conversationHistoryTurns',
    'conversationHistoryIndexes',
    'opencodeHistoryCheckpoint',
    'opencodeWorkerProcess',
    'happyToolsDir',
    'happyLibDir',
    'happyHomeDir',
    'hostStartMarker',
    'titleSuggestionTurn',
    'titleSuggestionAutoAttemptedAt',
    'jobsAcceptedFromSessionIds',
    'jobKeyRedirects',
] as const

const CLIENT_OMITTED_METADATA_KEY_SET: ReadonlySet<string> = new Set(CLIENT_OMITTED_METADATA_KEYS)

const SUMMARY_ONLY_OMITTED_METADATA_KEY_SET: ReadonlySet<string> = new Set([
    ...CLIENT_OMITTED_METADATA_KEYS,
    'tools',
])

export const CLIENT_MAX_COMPLETED_REQUESTS = 30
export const CLIENT_COMPLETED_REQUEST_ARGUMENTS_MAX_BYTES = 512

const INTERACTIVE_COMPLETED_REQUEST_TOOLS: ReadonlySet<string> = new Set([
    'AskUserQuestion',
    'ask_user_question',
    'CursorAskQuestion',
    'mcp__berry__ask_user_question',
    'request_user_input',
    'ExitPlanMode',
    'exit_plan_mode',
])

function omitMetadataKeys(
    metadata: Metadata | null | undefined,
    omittedKeys: ReadonlySet<string>
): Metadata | null {
    if (!metadata) {
        return metadata ?? null
    }
    let hasOmitted = false
    for (const key of omittedKeys) {
        if (Object.prototype.hasOwnProperty.call(metadata, key)) {
            hasOmitted = true
            break
        }
    }
    if (!hasOmitted) {
        return metadata
    }
    const projected: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(metadata)) {
        if (!omittedKeys.has(key)) {
            projected[key] = value
        }
    }
    return projected as Metadata
}

/**
 * Pure client-facing projection of `Session.metadata` that strips CLI-internal
 * bookkeeping keys while leaving the underlying store and `/cli` routes intact.
 */
export function toClientSessionMetadata(metadata: Metadata | null | undefined): Metadata | null {
    return omitMetadataKeys(metadata, CLIENT_OMITTED_METADATA_KEY_SET)
}

function serializedUtf8ByteLength(value: unknown): number {
    try {
        const json = JSON.stringify(value)
        return json === undefined ? 0 : Buffer.byteLength(json, 'utf8')
    } catch {
        return Number.POSITIVE_INFINITY
    }
}

function completedRequestTimestamp(entry: AgentStateCompletedRequest): number {
    return entry.completedAt ?? entry.createdAt ?? 0
}

/**
 * Pure client-facing projection of `Session.agentState`:
 * - Keeps at most the 30 newest `completedRequests` (sorted by `completedAt` desc).
 * - For non-interactive tools, omits `arguments` larger than 512 bytes UTF-8
 *   and stamps `argumentsOmitted: true`.
 * - Preserves interactive question/plan tool arguments verbatim.
 */
export function toClientAgentState(agentState: AgentState | null | undefined): AgentState | null {
    if (!agentState) {
        return agentState ?? null
    }
    const completed = agentState.completedRequests
    if (!completed) {
        return agentState
    }
    const entries = Object.entries(completed)
    if (entries.length === 0) {
        return agentState
    }

    let changed = false
    let selected = entries
    if (entries.length > CLIENT_MAX_COMPLETED_REQUESTS) {
        selected = entries
            .slice()
            .sort(([, a], [, b]) => completedRequestTimestamp(b) - completedRequestTimestamp(a))
            .slice(0, CLIENT_MAX_COMPLETED_REQUESTS)
        changed = true
    }

    const projectedCompleted: Record<string, AgentStateCompletedRequest> = {}
    for (const [id, entry] of selected) {
        if (
            !INTERACTIVE_COMPLETED_REQUEST_TOOLS.has(entry.tool)
            && entry.arguments !== undefined
            && serializedUtf8ByteLength(entry.arguments) > CLIENT_COMPLETED_REQUEST_ARGUMENTS_MAX_BYTES
        ) {
            const { arguments: _omittedArgs, ...rest } = entry
            projectedCompleted[id] = {
                ...rest,
                argumentsOmitted: true,
            }
            changed = true
        } else {
            projectedCompleted[id] = entry
        }
    }

    if (!changed) {
        return agentState
    }
    return {
        ...agentState,
        completedRequests: projectedCompleted,
    }
}

/**
 * Pure client-facing projection of `Session` for `GET /api/sessions/:id`.
 * Never mutates the input session or persists changes to SQLite.
 */
export function toClientSession(session: Session): Session {
    const metadata = toClientSessionMetadata(session.metadata)
    const agentState = toClientAgentState(session.agentState)
    if (metadata === session.metadata && agentState === session.agentState) {
        return session
    }
    return {
        ...session,
        metadata,
        agentState,
    }
}

/**
 * O(1) weak ETag for `GET /api/sessions/:id` derived strictly from version
 * stamps and scalar runtime fields (no `JSON.stringify` of metadata/agentState).
 * Excludes the 20s heartbeat `activeAt` so keep-alives preserve 304 cache hits.
 * The wait of a queued prompt is part of the body when there is one, so it is part of the validator: a `304` is a
 * promise about the bytes, and a queue that came to wait for something else is different bytes.
 */
export function computeSessionDetailWeakEtag(session: Session, promptWait?: QueuedPromptWait | null): string {
    const bgTasksSig = session.backgroundTasks?.length
        ? `${session.backgroundTasks.length}:${session.backgroundTasks.map((t) => `${t.id}:${t.type}`).join(',')}`
        : ''
    const rawKey = [
        'sd1',
        session.id,
        session.seq,
        session.prunedBeforeSeq ?? 0,
        session.updatedAt,
        session.metadataVersion,
        session.agentStateVersion,
        session.contentRevision ?? 0,
        session.readState?.version ?? 0,
        session.readState?.readRevision ?? 0,
        session.readState?.manualUnread ? 1 : 0,
        session.lastUserMessageAt ?? 0,
        session.hasConversationContent ? 1 : 0,
        session.pinned ? 1 : 0,
        session.globalPinned ? 1 : 0,
        session.active ? 1 : 0,
        session.thinking ? 1 : 0,
        session.thinkingAt,
        session.activeTurnStartedAt ?? '',
        session.backgroundTaskCount ?? 0,
        bgTasksSig,
        session.derivedToolWork ? 1 : 0,
        session.todosUpdatedAt ?? 0,
        session.todos?.length ?? 0,
        session.teamStateUpdatedAt ?? 0,
        session.teamState?.updatedAt ?? 0,
        session.model ?? '',
        session.modelReasoningEffort ?? '',
        session.effort ?? '',
        session.serviceTier ?? '',
        session.permissionMode ?? '',
        session.collaborationMode ?? '',
        session.copilotAgentMode ?? '',
        promptWait
            ? `wait:${promptWait.reason}:${promptWait.since}:${promptWait.turnStartedAt ?? ''}:${promptWait.lastProgressAt ?? ''}:${promptWait.attempts ?? ''}`
            : ''
    ].join('|')
    return computeWeakEtag(rawKey)
}

function toSummaryOnlyMetadata(metadata: Metadata | null | undefined): Metadata | null {
    return omitMetadataKeys(metadata, SUMMARY_ONLY_OMITTED_METADATA_KEY_SET)
}

function toSummaryOnlyAgentState(agentState: AgentState | null | undefined): AgentState | null {
    if (!agentState) {
        return agentState ?? null
    }
    if (!Object.prototype.hasOwnProperty.call(agentState, 'completedRequests')) {
        return agentState
    }
    const { completedRequests: _omittedCompleted, ...rest } = agentState
    return rest
}

function isVersionedPatchEnvelope(value: unknown): value is { version: number; value: unknown } {
    return typeof value === 'object'
        && value !== null
        && typeof (value as Record<string, unknown>).version === 'number'
        && 'value' in (value as Record<string, unknown>)
        && !('path' in (value as Record<string, unknown>))
}

/**
 * Pure slim projection for `summaryOnly=1` global SSE `session-updated` events.
 * Handles both full `Session` payloads and versioned `SessionPatch` payloads:
 * strips CLI-internal metadata keys, `metadata.tools`, and `agentState.completedRequests`
 * while preserving `agentState.requests` and all list/patch fields.
 */
export function toSummaryOnlySessionUpdatedEvent(
    event: Extract<SyncEvent, { type: 'session-updated' }>
): Extract<SyncEvent, { type: 'session-updated' }> {
    const data = event.data
    if (!data || typeof data !== 'object') {
        return event
    }

    const record = data as Record<string, unknown>
    let changed = false
    let nextMetadata: unknown = record.metadata
    let nextAgentState: unknown = record.agentState

    if ('metadata' in record && record.metadata !== null && record.metadata !== undefined) {
        if (isVersionedPatchEnvelope(record.metadata)) {
            const inner = record.metadata.value as Metadata | null | undefined
            const slimmed = toSummaryOnlyMetadata(inner)
            if (slimmed !== inner) {
                nextMetadata = { version: record.metadata.version, value: slimmed }
                changed = true
            }
        } else {
            const inner = record.metadata as Metadata
            const slimmed = toSummaryOnlyMetadata(inner)
            if (slimmed !== inner) {
                nextMetadata = slimmed
                changed = true
            }
        }
    }

    if ('agentState' in record && record.agentState !== null && record.agentState !== undefined) {
        if (isVersionedPatchEnvelope(record.agentState)) {
            const inner = record.agentState.value as AgentState | null | undefined
            const slimmed = toSummaryOnlyAgentState(inner)
            if (slimmed !== inner) {
                nextAgentState = { version: record.agentState.version, value: slimmed }
                changed = true
            }
        } else {
            const inner = record.agentState as AgentState
            const slimmed = toSummaryOnlyAgentState(inner)
            if (slimmed !== inner) {
                nextAgentState = slimmed
                changed = true
            }
        }
    }

    if (!changed) {
        return event
    }

    return {
        ...event,
        data: {
            ...data,
            ...('metadata' in record ? { metadata: nextMetadata } : {}),
            ...('agentState' in record ? { agentState: nextAgentState } : {}),
        } as Extract<SyncEvent, { type: 'session-updated' }>['data'],
    }
}
