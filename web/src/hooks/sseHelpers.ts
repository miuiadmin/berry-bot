import { isObject } from '@berry/protocol'
import { parseMachinePatch, parseSessionPatch, unwrapRoleWrappedRecordEnvelope } from '@/lib/protocolLite'
import type { SessionPatch, SessionSummary, SyncEvent } from '@/types/api'

export type SSESubscription = {
    all?: boolean
    sessionId?: string
    machineId?: string
}

export type SSEScope = 'global' | 'full'

export const MESSAGE_STREAM_EVENT_TYPES = new Set<SyncEvent['type']>([
    'message-received',
    'messages-consumed',
    'messages-indeterminate',
    'delivery-verified',
    'messages-requeued',
    'message-cancelled',
    'scheduled-matured'
])

export function isGlobalScopedMessageStreamEvent(scope: SSEScope, eventType: SyncEvent['type']): boolean {
    return scope === 'global' && MESSAGE_STREAM_EVENT_TYPES.has(eventType)
}

export function shouldInvalidateSessionListForEvent(scope: SSEScope, eventType: SyncEvent['type']): boolean {
    // A session's task count and next run are part of its list row, on every connection scope.
    if (eventType === 'session-tasks-changed') return true
    return scope === 'global' && eventType === 'messages-invalidated'
}

export type VisibilityState = 'visible' | 'hidden'

export type ToastEvent = Extract<SyncEvent, { type: 'toast' }>

// 60s = two missed heartbeats against the hub's 30s contract, with 2x
// margin remaining before a healthy-but-quiet connection false-positives.
// (Previously 90s; shortened to cut worst-case dead air after a FIN-less
// transport death by a third.)
export const HEARTBEAT_STALE_MS = 60_000
// The hub sends a heartbeat every 30s. When a suspended mobile tab returns to
// the foreground, the connection may have been silently killed (no FIN/RST
// ever reaches the browser), so a single missed heartbeat interval is already
// enough to distrust it on resume. The watchdog keeps the longer 90s
// threshold for tabs that stayed visible throughout.
export const VISIBILITY_RESUME_STALE_MS = 45_000
// A new EventSource that hasn't opened within this window is likely hung on a
// dead pooled socket (common right after a suspended tab resumes) — abandon
// it and retry on a fresh connection instead of waiting for the watchdog.
export const CONNECT_TIMEOUT_MS = 10_000
export const HEARTBEAT_WATCHDOG_INTERVAL_MS = 10_000
export const RECONNECT_BASE_DELAY_MS = 1_000
export const RECONNECT_MAX_DELAY_MS = 30_000
export const RECONNECT_JITTER_MS = 500
// A hub that stays unreachable is usually offline for hours, not seconds.
// Retrying every 30s forever costs a full TLS handshake per attempt through
// the relay, so widen the ceiling once the fast retries have clearly failed.
// To a minute, not five: on a line that comes and goes without the browser
// saying so, the next try is a wait of whatever the ladder has left, and five
// minutes of a page standing still is more than the handshakes cost.
export const RECONNECT_SLOW_AFTER_ATTEMPTS = 8
export const RECONNECT_SLOW_MAX_DELAY_MS = 60_000
// What follows a connect-timeout is not put on the ladder (a hub slow to
// accept is not a hub that is down), and is not made at once either: a line
// that swallows every connection would otherwise be knocked on ten times a
// minute, each try a full handshake. Two seconds between tries.
export const CONNECT_TIMEOUT_RETRY_DELAY_MS = 2_000
export const INVALIDATION_BATCH_MS = 16
// After a visibility-recovery reconnect, the connection-changed handshake
// (subscription id + resume verdict) normally lands within a round-trip or
// two. If it has not arrived within this window the handshake is stuck on a
// dead pooled socket and the reconnect ladder may keep churning — fall back
// to the REST freshness floor (sessions + machines invalidation) so the UI
// converges through whichever path eventually delivers.
export const WAKE_HANDSHAKE_FALLBACK_MS = 5_000

/**
 * True when the only difference between two summaries is `activeAt`.
 *
 * The CLI keep-alive makes the hub re-broadcast a full session patch about
 * every 10s per active session even when nothing changed, and `activeAt` is
 * the sole field that moves. No component reads `activeAt` - the list shows
 * `updatedAt` but sorts on pins and user input - so storing
 * it costs a new object identity and a full list re-render for nothing.
 */
export function sameSessionSummaryMetadata(
    current: SessionSummary['metadata'],
    next: SessionSummary['metadata']
): boolean {
    if (current === next) {
        return true
    }
    if (current == null || next == null) {
        return current == null && next == null
    }
    return current.name === next.name
        && current.path === next.path
        && current.machineId === next.machineId
        && current.summary?.text === next.summary?.text
        && current.flavor === next.flavor
        && current.agentSessionId === next.agentSessionId
        && current.lifecycleState === next.lifecycleState
        && current.conversationHistory?.forkCurrent === next.conversationHistory?.forkCurrent
        && current.conversationHistory?.forkAtMessage === next.conversationHistory?.forkAtMessage
        && current.conversationHistory?.rewindToMessage === next.conversationHistory?.rewindToMessage
        && current.worktree?.basePath === next.worktree?.basePath
        && current.worktree?.branch === next.worktree?.branch
        && current.worktree?.name === next.worktree?.name
        && current.worktree?.worktreePath === next.worktree?.worktreePath
        && current.worktree?.createdAt === next.worktree?.createdAt
}

export function isRenderIrrelevantPatch(current: SessionSummary, next: SessionSummary): boolean {
    return current.contentRevision === next.contentRevision
        && current.readState?.version === next.readState?.version
        && current.active === next.active
        && current.thinking === next.thinking
        && current.updatedAt === next.updatedAt
        && current.lastUserMessageAt === next.lastUserMessageAt
        && current.backgroundTaskCount === next.backgroundTaskCount
        && current.derivedToolWork === next.derivedToolWork
        && current.attachedJob?.key === next.attachedJob?.key
        && current.attachedJob?.label === next.attachedJob?.label
        && current.attachedJob?.status === next.attachedJob?.status
        && current.attachedJob?.done === next.attachedJob?.done
        && current.attachedJob?.total === next.attachedJob?.total
        && current.attachedJob?.remaining === next.attachedJob?.remaining
        && current.attachedJob?.unit === next.attachedJob?.unit
        && current.attachedJob?.detail === next.attachedJob?.detail
        && current.attachedJob?.heartbeatAt === next.attachedJob?.heartbeatAt
        && current.attachedJob?.startedAt === next.attachedJob?.startedAt
        && (current.attachedJob == null) === (next.attachedJob == null)
        && (current.attachedJobUpdatedAt ?? 0) === (next.attachedJobUpdatedAt ?? 0)
        && current.model === next.model
        && current.modelReasoningEffort === next.modelReasoningEffort
        && current.effort === next.effort
        && current.pendingRequestsCount === next.pendingRequestsCount
        // Structured SSE patches (#897) can move these without touching the
        // keep-alive fields above; omit them and a todos/metadata/agentState
        // patch would be dropped as "activeAt-only" churn.
        && current.todoProgress?.completed === next.todoProgress?.completed
        && current.todoProgress?.total === next.todoProgress?.total
        && (current.todoProgress == null) === (next.todoProgress == null)
        // The slim list projection deletes empty pending fields (they are typed
        // as required but omitted on the wire), so both sides may legitimately
        // lack them — compare null-tolerantly like todoProgress above.
        && (current.pendingRequestKinds == null) === (next.pendingRequestKinds == null)
        && current.pendingRequestKinds?.length === next.pendingRequestKinds?.length
        && (current.pendingRequestKinds ?? []).every((kind, i) => kind === next.pendingRequestKinds?.[i])
        && (current.pendingRequests == null) === (next.pendingRequests == null)
        && current.pendingRequests?.length === next.pendingRequests?.length
        && (current.pendingRequests ?? []).every((req, i) => {
            const nextReq = next.pendingRequests?.[i]
            return req.id === nextReq?.id
                && req.kind === nextReq?.kind
                && req.tool === nextReq?.tool
        })
        && sameSessionSummaryMetadata(current.metadata, next.metadata)
        && current.metadataVersion === next.metadataVersion
        && current.agentStateVersion === next.agentStateVersion
        && current.todosUpdatedAt === next.todosUpdatedAt
}

export function getSessionPatch(value: unknown): SessionPatch | null {
    return parseSessionPatch(value)
}

/** Observation helper (turn_latency): classify a message-received payload as
 * agent-side and return a short kind label for the first-event distribution
 * (e.g. 'tool-call' vs 'text'), or null for user/system rows. */
export function agentMessageEventKind(content: unknown): string | null {
    try {
        const unwrapped = unwrapRoleWrappedRecordEnvelope(content)
        if (!unwrapped || unwrapped.role !== 'agent') {
            return null
        }
        const payload = unwrapped.content as { type?: unknown; data?: { type?: unknown } } | null
        if (payload && typeof payload === 'object' && typeof payload.data?.type === 'string') {
            return payload.data.type
        }
        return 'message'
    } catch {
        return null
    }
}

export function getMachinePatch(value: unknown): { active?: boolean; activeAt?: number; updatedAt?: number } | null {
    return parseMachinePatch(value)
}

export function getVisibilityState(): VisibilityState {
    if (typeof document === 'undefined') {
        return 'hidden'
    }
    return document.visibilityState === 'visible' ? 'visible' : 'hidden'
}

export function buildEventsUrl(
    baseUrl: string,
    token: string,
    subscription: SSESubscription,
    visibility: VisibilityState,
    lastEventId: string | null,
    summaryOnly?: boolean,
    streamDelta?: boolean
): string {
    const params = new URLSearchParams()
    params.set('token', token)
    params.set('visibility', visibility)
    if (subscription.all) {
        params.set('all', 'true')
    }
    if (summaryOnly) {
        params.set('summaryOnly', '1')
    }
    if (subscription.sessionId) {
        params.set('sessionId', subscription.sessionId)
    }
    if (streamDelta) {
        params.set('streamDelta', '1')
    }
    if (subscription.machineId) {
        params.set('machineId', subscription.machineId)
    }
    if (lastEventId) {
        params.set('lastEventId', lastEventId)
    }
    // Hold while hidden. A phone that has put the browser away stops
    // acknowledging what the hub sends it, and whatever the hub keeps sending
    // waits in the socket: the first request the page makes on waking queues
    // behind it, for as long as the socket's retransmissions stay unanswered.
    // With this the hub ends the connection a little after the page goes
    // hidden, while the phone still acknowledges, and the page reconnects
    // with its cursor once it is visible again — as it does on its own
    // after 45 s away in any case.
    params.set('hold', 'true')

    const path = `/api/events?${params.toString()}`
    try {
        return new URL(path, baseUrl).toString()
    } catch {
        return path
    }
}

export type SseConnectInfo = {
    /** The hub replayed everything missed since the last connection. */
    resumed: boolean
    /**
     * The first handshake of this subscription since it was selected: not the
     * return of one of its connections that dropped. A subscription that is
     * set up again for the same session because the connection dropped, the
     * tab woke, or the token changed, reports false.
     */
    initial: boolean
    /**
     * The session the handshake's stream is scoped to, null for the global
     * stream. A handshake that lands after the app moved on to another
     * session still carries the one it belongs to.
     */
    sessionId: string | null
}

