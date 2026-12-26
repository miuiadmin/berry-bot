import { useEffect, useMemo, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import {
    compareSessionSummaries,
    computePendingRequestKinds,
    computePendingRequests,
    computePendingRequestsCount,
    computeTodoProgress,
    isObject,
    toSessionSummary,
    toSessionSummaryMetadata
} from '@berry/protocol'
import {
    isMachineRecord,
    isSessionRecord,
    mergeReadState,
    parseMachinePatch,
    parseSessionPatch,
    unwrapRoleWrappedRecordEnvelope
} from '@/lib/protocolLite'
import type {
    Machine,
    MachinesResponse,
    Session,
    SessionPatch,
    SessionResponse,
    SessionsResponse,
    SessionSummary,
    SyncEvent
} from '@/types/api'
import { observeSessionDetail } from '@/lib/sessionDetailRead'
import type { QueuedPromptWait } from '@berry/protocol'
import { notePromptWaitSaid, samePromptWait } from '@/lib/promptWait'
import { queryKeys } from '@/lib/query-keys'
import { appGapResyncQueue } from '@/lib/sseResync'
import { queueBotLedgerInvalidation, queueBotSummariesInvalidation } from '@/hooks/queries/useBots'
import { applyAgyCatalogAnnouncement } from '@/lib/agyCatalogAnnouncement'
import { markSubscriptionTornDown, reviveSubscription } from '@/lib/sseSubscriptionLiveness'
import { noteStreamEnded, noteStreamHandshake, noteStreamOpened } from '@/lib/streamLive'
import {
    applyStreamBaseline,
    applyStreamDelta,
    applyStreamEnd,
    clearMessageWindow,
    ingestIncomingMessages,
    markMessagesConsumed,
    markMessagesIndeterminate,
    markMessagesVerified,
    markMessagesDispatching,
    markMessagesRequeued,
    observeTimelineStamp,
    removeOptimisticMessage
} from '@/lib/windowStoreBridge'
import {
    armSessionStall,
    disarmSessionStall,
    noteSessionMessage,
    noteSessionThinking,
    startSseEpisode,
    type SseEpisodeHandle
} from '@/lib/sseTelemetryObserver'
import { noteAgentMessage, noteThinking } from '@/chat/turnLatency'
import {
    applySessionDetailPatch,
    isNewerVersionedPatch,
    isRenderIrrelevantSessionPatch
} from '@/lib/sessionPatch'
import {
    createGlobalSseCoordinator,
    isGlobalSseSharingSupported,
    type GlobalSseLeaderHandle
} from '@/lib/globalSseLeader'
import { getConfiguredEndpointPool, type EndpointPool } from '@/lib/endpointPool'
import { isCoreModeEnabled } from '@/core-bridge/config'

// Pure patch-application rules live in @/lib/sessionPatch (React-free, shared
// with the fixture generator); re-exported here so hook consumers and existing
// tests keep their import site. Named imports (not `export … from`) so this
// module can call `isNewerVersionedPatch` on attachedJob list patches.
export { applySessionDetailPatch, isNewerVersionedPatch, isRenderIrrelevantSessionPatch }

type SSESubscription = {
    all?: boolean
    sessionId?: string
    machineId?: string
}

export type SSEScope = 'global' | 'full'

const MESSAGE_STREAM_EVENT_TYPES = new Set<SyncEvent['type']>([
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

type VisibilityState = 'visible' | 'hidden'

type ToastEvent = Extract<SyncEvent, { type: 'toast' }>

// 60s = two missed heartbeats against the hub's 30s contract, with 2x
// margin remaining before a healthy-but-quiet connection false-positives.
// (Previously 90s; shortened to cut worst-case dead air after a FIN-less
// transport death by a third.)
const HEARTBEAT_STALE_MS = 60_000
// The hub sends a heartbeat every 30s. When a suspended mobile tab returns to
// the foreground, the connection may have been silently killed (no FIN/RST
// ever reaches the browser), so a single missed heartbeat interval is already
// enough to distrust it on resume. The watchdog keeps the longer 90s
// threshold for tabs that stayed visible throughout.
const VISIBILITY_RESUME_STALE_MS = 45_000
// A new EventSource that hasn't opened within this window is likely hung on a
// dead pooled socket (common right after a suspended tab resumes) — abandon
// it and retry on a fresh connection instead of waiting for the watchdog.
const CONNECT_TIMEOUT_MS = 10_000
const HEARTBEAT_WATCHDOG_INTERVAL_MS = 10_000
const RECONNECT_BASE_DELAY_MS = 1_000
const RECONNECT_MAX_DELAY_MS = 30_000
const RECONNECT_JITTER_MS = 500
// A hub that stays unreachable is usually offline for hours, not seconds.
// Retrying every 30s forever costs a full TLS handshake per attempt through
// the relay, so widen the ceiling once the fast retries have clearly failed.
// To a minute, not five: on a line that comes and goes without the browser
// saying so, the next try is a wait of whatever the ladder has left, and five
// minutes of a page standing still is more than the handshakes cost.
const RECONNECT_SLOW_AFTER_ATTEMPTS = 8
const RECONNECT_SLOW_MAX_DELAY_MS = 60_000
// What follows a connect-timeout is not put on the ladder (a hub slow to
// accept is not a hub that is down), and is not made at once either: a line
// that swallows every connection would otherwise be knocked on ten times a
// minute, each try a full handshake. Two seconds between tries.
const CONNECT_TIMEOUT_RETRY_DELAY_MS = 2_000
const INVALIDATION_BATCH_MS = 16
// After a visibility-recovery reconnect, the connection-changed handshake
// (subscription id + resume verdict) normally lands within a round-trip or
// two. If it has not arrived within this window the handshake is stuck on a
// dead pooled socket and the reconnect ladder may keep churning — fall back
// to the REST freshness floor (sessions + machines invalidation) so the UI
// converges through whichever path eventually delivers.
const WAKE_HANDSHAKE_FALLBACK_MS = 5_000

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

function getSessionPatch(value: unknown): SessionPatch | null {
    return parseSessionPatch(value)
}

/** Observation helper (turn_latency): classify a message-received payload as
 * agent-side and return a short kind label for the first-event distribution
 * (e.g. 'tool-call' vs 'text'), or null for user/system rows. */
function agentMessageEventKind(content: unknown): string | null {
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

function getMachinePatch(value: unknown): { active?: boolean; activeAt?: number; updatedAt?: number } | null {
    return parseMachinePatch(value)
}

function getVisibilityState(): VisibilityState {
    if (typeof document === 'undefined') {
        return 'hidden'
    }
    return document.visibilityState === 'visible' ? 'visible' : 'hidden'
}

function buildEventsUrl(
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

export function useSSE(options: {
    enabled: boolean
    token: string
    baseUrl: string
    /** Optional active transport origin override (OPT-26). Defaults to `baseUrl`. */
    transportOrigin?: string
    /** Optional EndpointPool for reporting SSE transport health and resolving failover origin (OPT-26). */
    endpointPool?: EndpointPool
    subscription?: SSESubscription
    timelineApi?: import('@/api/client').ApiClient | null
    scope?: SSEScope
    /** When true, appends `summaryOnly=1` so the hub skips non-selected message bodies on global streams (OPT-05). */
    summaryOnly?: boolean
    /** When true (defaults to true for single-session streams), appends `streamDelta=1` for compact live delta frames (R3-08). */
    streamDelta?: boolean
    hubClock?: import('@/lib/hubClock').HubClock
    onEvent: (event: SyncEvent) => void
    /** Called when an incoming `stream-delta` frame skips an offset so the caller can trigger tail sync self-healing. */
    onStreamGap?: (sessionId: string) => void
    /**
     * Fires on the server's connection-changed handshake. `resumed` is true
     * when the hub replayed everything missed since the last connection, so
     * the caller can skip its full REST resync.
     */
    onConnect?: (info: SseConnectInfo) => void
    onDisconnect?: (reason: string) => void
    /** Called before scheduling a reconnect on `closed` (401 / auth failure) so a refreshed token is awaited first. */
    onAuthError?: () => Promise<string | null> | void
    onError?: (error: unknown) => void
    onToast?: (event: ToastEvent) => void
}): { subscriptionId: string | null; subscriptionVisibility: VisibilityState | null; isSharedFollower: boolean } {
    // W1.5: `?core=rust` replaces the EventSource with the Rust Core bridge's
    // live subscription (below); in `old` mode this is false and the hook's
    // behaviour is unchanged.
    const coreModeEnabled = isCoreModeEnabled()
    const queryClient = useQueryClient()
    const lastPropTokenRef = useRef(options.token)
    const tokenRef = useRef(options.token)
    if (options.token !== lastPropTokenRef.current) {
        lastPropTokenRef.current = options.token
        tokenRef.current = options.token
    }
    const onEventRef = useRef(options.onEvent)
    const onConnectRef = useRef(options.onConnect)
    const onDisconnectRef = useRef(options.onDisconnect)
    const onAuthErrorRef = useRef(options.onAuthError)
    const onErrorRef = useRef(options.onError)
    const onToastRef = useRef(options.onToast)
    const onStreamGapRef = useRef(options.onStreamGap)
    const eventSourceRef = useRef<EventSource | null>(null)
    const invalidationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    const pendingInvalidationsRef = useRef<{
        sessions: boolean
        machines: boolean
        sessionIds: Set<string>
        scratchlistSessionIds: Set<string>
        scratchlistStatus: boolean
    }>({ sessions: false, machines: false, sessionIds: new Set(), scratchlistSessionIds: new Set(), scratchlistStatus: false })
    const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    const reconnectAttemptRef = useRef(0)
    // Set when a reconnect was due while the tab was hidden. Hidden tabs do
    // not schedule retries at all - they wait for the tab to come back.
    const reconnectDeferredRef = useRef(false)
    // Last SSE event id seen, keyed by the subscription it belongs to. Sent
    // as ?lastEventId on reconnects of the SAME subscription so the hub can
    // replay the gap instead of the client refetching everything. A cursor
    // from a different subscription (e.g. after a session switch) would make
    // the hub replay against the wrong filter set, hence the key check.
    const lastEventCursorRef = useRef<{ key: string; id: string } | null>(null)
    // The subscription the last connection was set up for. A setup for the
    // same key is a reconnect of that subscription; one for another key is a
    // subscription the caller newly selected.
    const connectedKeyRef = useRef<string | null>(null)
    const lastActivityAtRef = useRef(0)
    // Mirror of the subscriptionId React state, readable synchronously from
    // teardown paths (requestReconnect / effect cleanup) that must mark the
    // dying subscription before React flushes the null state.
    const subscriptionIdRef = useRef<string | null>(null)
    // REST fallback armed by a visibility-recovery reconnect: fires only if
    // no connection-changed handshake lands within WAKE_HANDSHAKE_FALLBACK_MS.
    const wakeFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    const [reconnectNonce, setReconnectNonce] = useState(0)
    const [subscriptionId, setSubscriptionId] = useState<string | null>(null)
    // The visibility state this connection's URL declared at the hub (the
    // `visibility` query param the hub applies as the subscription's initial
    // state). Exposed so useVisibilityReporter can seed its "last reported"
    // state and skip a redundant first POST after a reconnect.
    const [subscriptionVisibility, setSubscriptionVisibility] = useState<VisibilityState | null>(null)

    useEffect(() => {
        onEventRef.current = options.onEvent
    }, [options.onEvent])

    useEffect(() => {
        onErrorRef.current = options.onError
    }, [options.onError])

    useEffect(() => {
        onConnectRef.current = options.onConnect
    }, [options.onConnect])

    useEffect(() => {
        onDisconnectRef.current = options.onDisconnect
    }, [options.onDisconnect])

    useEffect(() => {
        onAuthErrorRef.current = options.onAuthError
    }, [options.onAuthError])

    useEffect(() => {
        onToastRef.current = options.onToast
    }, [options.onToast])

    useEffect(() => {
        onStreamGapRef.current = options.onStreamGap
    }, [options.onStreamGap])

    const hasToken = Boolean(options.token)

    const subscription = options.subscription ?? {}
    const scope = options.scope ?? 'full'
    const summaryOnly = Boolean(options.summaryOnly)
    const streamDelta = options.streamDelta ?? (Boolean(subscription.sessionId) && !summaryOnly)

    const subscriptionKey = useMemo(() => {
        return `${scope}|${subscription.all ? '1' : '0'}|${summaryOnly ? '1' : '0'}|${streamDelta ? '1' : '0'}|${subscription.sessionId ?? ''}|${subscription.machineId ?? ''}`
    }, [scope, subscription.all, summaryOnly, streamDelta, subscription.sessionId, subscription.machineId])

    const activeEndpointPool = options.endpointPool ?? getConfiguredEndpointPool(options.baseUrl)
    const [poolOrigin, setPoolOrigin] = useState<string>(() => (
        activeEndpointPool?.getActiveOrigin() ?? options.baseUrl
    ))
    useEffect(() => {
        if (!activeEndpointPool) {
            setPoolOrigin(options.baseUrl)
            return
        }
        setPoolOrigin(activeEndpointPool.getActiveOrigin())
        return activeEndpointPool.subscribe((nextOrigin) => {
            setPoolOrigin(nextOrigin)
        })
    }, [activeEndpointPool, options.baseUrl])
    const effectiveTransportOrigin = options.transportOrigin ?? (activeEndpointPool ? poolOrigin : options.baseUrl)

    const timelineApi = scope === 'full' && subscription.sessionId && !subscription.all ? options.timelineApi : null
    const timelineToken = timelineApi ? options.token : null
    const useSharedLeader = Boolean(!coreModeEnabled && options.enabled && subscription.all && isGlobalSseSharingSupported())
    const [sharedRole, setSharedRole] = useState<'pending' | 'leader' | 'follower'>('pending')
    const coordinatorRef = useRef<GlobalSseLeaderHandle | null>(null)
    const forwardedHandlersRef = useRef<{
        onEvent: (rawData: string, lastEventId?: string) => void
        onConnect: (info: { subscriptionId: string | null; resumed: boolean }) => void
        onDisconnect: (reason: string) => void
    } | null>(null)
    const coordinatorChannelKey = `${options.baseUrl}|${subscriptionKey}`

    useEffect(() => {
        if (!useSharedLeader) {
            coordinatorRef.current?.close()
            coordinatorRef.current = null
            setSharedRole('pending')
            return
        }
        setSharedRole('pending')
        const coordinator = createGlobalSseCoordinator({
            channelKey: coordinatorChannelKey,
            onRoleChange: (nextRole) => {
                setSharedRole(nextRole)
            },
            onForwardedEvent: (rawData, lastEventId) => {
                forwardedHandlersRef.current?.onEvent(rawData, lastEventId)
            },
            onForwardedConnect: (info) => {
                forwardedHandlersRef.current?.onConnect(info)
            },
            onForwardedDisconnect: (reason) => {
                forwardedHandlersRef.current?.onDisconnect(reason)
            }
        })
        coordinatorRef.current = coordinator
        return () => {
            coordinator.close()
            if (coordinatorRef.current === coordinator) {
                coordinatorRef.current = null
            }
        }
    }, [useSharedLeader, coordinatorChannelKey])

    const effectiveRole: 'direct' | 'pending' | 'leader' | 'follower' = useSharedLeader ? sharedRole : 'direct'
    const isSharedFollower = effectiveRole === 'follower'

    useEffect(() => {
        if (!options.enabled) {
            forwardedHandlersRef.current = null
            if (eventSourceRef.current) {
                eventSourceRef.current.close()
                noteStreamEnded(eventSourceRef.current)
            }
            eventSourceRef.current = null
            if (invalidationTimerRef.current) {
                clearTimeout(invalidationTimerRef.current)
                invalidationTimerRef.current = null
            }
            pendingInvalidationsRef.current.sessions = false
            pendingInvalidationsRef.current.machines = false
            pendingInvalidationsRef.current.sessionIds.clear()
            pendingInvalidationsRef.current.scratchlistSessionIds.clear()
            pendingInvalidationsRef.current.scratchlistStatus = false
            if (reconnectTimerRef.current) {
                clearTimeout(reconnectTimerRef.current)
                reconnectTimerRef.current = null
            }
            reconnectAttemptRef.current = 0
            reconnectDeferredRef.current = false
            if (wakeFallbackTimerRef.current) {
                clearTimeout(wakeFallbackTimerRef.current)
                wakeFallbackTimerRef.current = null
            }
            markSubscriptionTornDown(subscriptionIdRef.current)
            subscriptionIdRef.current = null
            setSubscriptionId(null)
            setSubscriptionVisibility(null)
            connectedKeyRef.current = null
            return
        }

        // Set when this connection is torn down: a frame the browser still had
        // queued for it belongs to a subscription the caller has left.
        let tornDown = false
        let eventSource: EventSource | null = null
        // Each connection owns its acknowledgements, including across replayed reconnects.
        const timelineCurrent = () => !tornDown && eventSourceRef.current === eventSource
            && getVisibilityState() === 'visible' && navigator.onLine !== false
            && tokenRef.current === timelineToken && timelineApi?.getAuthToken() === timelineToken
            && (timelineApi.getActiveTransportOrigin() ?? '') === (effectiveTransportOrigin ?? '')
        let episode: SseEpisodeHandle | null = null
        let handshakeReceived = false
        let initialConnect = false
        let connectVisibility: VisibilityState = getVisibilityState()
        let connectDeadlineTimer: ReturnType<typeof setTimeout> | null = null
        const clearConnectDeadline = () => {
            if (connectDeadlineTimer !== null) {
                clearTimeout(connectDeadlineTimer)
                connectDeadlineTimer = null
            }
        }

        let disconnectNotified = false
        let reconnectRequested = false

        /** Waits the ladder's turn before the next try, or `notBeforeMs` should that be longer. */
        const scheduleReconnect = (notBeforeMs = 0) => {
            // Nobody is looking at a hidden tab, and every retry through the
            // relay costs a TLS handshake. Defer until the tab is visible
            // again; onVisibilityChange reconnects immediately at that point.
            if (getVisibilityState() === 'hidden') {
                reconnectDeferredRef.current = true
                if (reconnectTimerRef.current) {
                    clearTimeout(reconnectTimerRef.current)
                    reconnectTimerRef.current = null
                }
                return
            }

            const attempt = reconnectAttemptRef.current
            const maxDelay = attempt >= RECONNECT_SLOW_AFTER_ATTEMPTS
                ? RECONNECT_SLOW_MAX_DELAY_MS
                : RECONNECT_MAX_DELAY_MS
            // First attempt reconnects immediately (jitter only) — backoff is
            // for repeated failures, not for the initial recovery.
            const exponentialDelay = attempt === 0
                ? 0
                : Math.min(maxDelay, RECONNECT_BASE_DELAY_MS * (2 ** (attempt - 1)))
            const delay = Math.max(exponentialDelay, notBeforeMs)
            const jitter = Math.floor(Math.random() * (RECONNECT_JITTER_MS + 1))
            reconnectAttemptRef.current = attempt + 1
            if (reconnectTimerRef.current) {
                clearTimeout(reconnectTimerRef.current)
            }
            reconnectTimerRef.current = setTimeout(() => {
                reconnectTimerRef.current = null
                setReconnectNonce((value) => value + 1)
            }, delay + jitter)
        }

        const notifyDisconnect = (reason: string) => {
            if (disconnectNotified) {
                return
            }
            disconnectNotified = true
            if (effectiveRole === 'leader') {
                coordinatorRef.current?.broadcastDisconnect(reason)
            }
            onDisconnectRef.current?.(reason)
        }

        const requestReconnect = (reason: string, force = false) => {
            if (reconnectRequested && !force) {
                return
            }
            reconnectRequested = true
            clearConnectDeadline()
            // A connect-timeout means the hub was merely slow to accept the
            // handshake (proxied entry points can exceed 10s under load).
            // Escalating the backoff ladder for a hub that never reached
            // OPEN converts "slow" into "effectively down" — the retry
            // counter is reserved for connections that actually established
            // and then dropped, where repeated failure genuinely signals
            // degradation. Reset the counter so the next attempt starts
            // fresh with immediate retry.
            if (reason === 'connect-timeout') {
                reconnectAttemptRef.current = 0
            }
            if (
                reason === 'connect-timeout'
                || reason === 'transport-error'
                || reason === 'heartbeat-timeout'
            ) {
                activeEndpointPool?.reportFailure(effectiveTransportOrigin, new Error(reason))
            }
            notifyDisconnect(reason)
            episode?.end(reason)
            if (eventSource) {
                eventSource.close()
                noteStreamEnded(eventSource)
                if (eventSourceRef.current === eventSource) {
                    eventSourceRef.current = null
                }
            }
            // The hub-side subscription this connection carried is dying with
            // the socket; mark it synchronously so the visibility reporter
            // (whose visibilitychange listener runs in the same dispatch as
            // the visibility-recovery path) skips its doomed POST.
            markSubscriptionTornDown(subscriptionIdRef.current)
            subscriptionIdRef.current = null
            setSubscriptionId(null)
            setSubscriptionVisibility(null)
            const notBeforeMs = reason === 'connect-timeout' ? CONNECT_TIMEOUT_RETRY_DELAY_MS : 0
            // On `closed` (typically 401 JWT expiry), await token refresh before
            // scheduling the reconnect so the new EventSource does not race out
            // with the stale expired token and climb the backoff ladder.
            if (reason === 'closed' && onAuthErrorRef.current) {
                void Promise.resolve(onAuthErrorRef.current())
                    .then((refreshed) => {
                        if (typeof refreshed === 'string' && refreshed) {
                            tokenRef.current = refreshed
                        }
                    })
                    .catch(() => {})
                    .finally(() => {
                        if (!tornDown) {
                            scheduleReconnect(notBeforeMs)
                        }
                    })
                return
            }
            scheduleReconnect(notBeforeMs)
        }

        const flushInvalidations = () => {
            const pending = pendingInvalidationsRef.current
            if (
                !pending.sessions
                && !pending.machines
                && pending.sessionIds.size === 0
                && pending.scratchlistSessionIds.size === 0
                && !pending.scratchlistStatus
            ) {
                return
            }

            const shouldInvalidateSessions = pending.sessions
            const shouldInvalidateMachines = pending.machines
            const shouldInvalidateScratchlistStatus = pending.scratchlistStatus
            const sessionIds = Array.from(pending.sessionIds)
            const scratchlistSessionIds = Array.from(pending.scratchlistSessionIds)

            pending.sessions = false
            pending.machines = false
            pending.scratchlistStatus = false
            pending.sessionIds.clear()
            pending.scratchlistSessionIds.clear()

            const tasks: Array<Promise<unknown>> = []
            if (shouldInvalidateSessions) {
                tasks.push(queryClient.invalidateQueries({ queryKey: queryKeys.sessions }))
            }
            for (const sessionId of sessionIds) {
                tasks.push(queryClient.invalidateQueries({ queryKey: queryKeys.session(sessionId) }))
            }
            for (const sessionId of scratchlistSessionIds) {
                tasks.push(queryClient.invalidateQueries({ queryKey: queryKeys.scratchlist(sessionId) }))
            }
            if (shouldInvalidateScratchlistStatus) {
                tasks.push(queryClient.invalidateQueries({ queryKey: queryKeys.scratchlistSessionIds }))
            }
            if (shouldInvalidateMachines) {
                tasks.push(queryClient.invalidateQueries({ queryKey: queryKeys.machines }))
            }

            if (tasks.length === 0) {
                return
            }
            void Promise.all(tasks).catch(() => {})
        }

        const scheduleInvalidationFlush = () => {
            if (invalidationTimerRef.current) {
                return
            }
            invalidationTimerRef.current = setTimeout(() => {
                invalidationTimerRef.current = null
                flushInvalidations()
            }, INVALIDATION_BATCH_MS)
        }

        const queueSessionListInvalidation = () => {
            pendingInvalidationsRef.current.sessions = true
            scheduleInvalidationFlush()
        }

        const queueSessionDetailInvalidation = (sessionId: string) => {
            pendingInvalidationsRef.current.sessionIds.add(sessionId)
            scheduleInvalidationFlush()
        }

        const queueScratchlistInvalidation = (sessionId: string) => {
            pendingInvalidationsRef.current.scratchlistSessionIds.add(sessionId)
            scheduleInvalidationFlush()
        }

        const queueScratchlistStatusInvalidation = () => {
            pendingInvalidationsRef.current.scratchlistStatus = true
            scheduleInvalidationFlush()
        }

        const queueMachinesInvalidation = () => {
            pendingInvalidationsRef.current.machines = true
            scheduleInvalidationFlush()
        }

        const disarmWakeRestFallback = (invalidateMachines: boolean) => {
            if (!wakeFallbackTimerRef.current) {
                return
            }
            clearTimeout(wakeFallbackTimerRef.current)
            wakeFallbackTimerRef.current = null
            if (invalidateMachines) {
                // A gap verdict means the hub could not replay machine
                // events either, and App's resync (sessions / details / agy)
                // does not cover the machines query — keep that one REST
                // freshness floor, in its turn on the line.
                try {
                    void appGapResyncQueue.enqueue({
                        run: () => queryClient.invalidateQueries({ queryKey: queryKeys.machines })
                    }).catch(() => { /* a refresh nothing waits for */ })
                } catch { /* mock/test environments */ }
            }
        }

        const armWakeRestFallback = () => {
            if (wakeFallbackTimerRef.current) {
                return
            }
            wakeFallbackTimerRef.current = setTimeout(() => {
                wakeFallbackTimerRef.current = null
                if (getVisibilityState() !== 'visible') {
                    // The tab hid again before the handshake landed; nobody
                    // is watching, and the next wake re-arms a fresh
                    // fallback through onVisibilityChange.
                    return
                }
                // Handshake blackhole: REST freshness floor while the
                // reconnect ladder keeps retrying in the background.
                try {
                    void queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
                    void queryClient.invalidateQueries({ queryKey: queryKeys.machines })
                } catch { /* mock/test environments */ }
            }, WAKE_HANDSHAKE_FALLBACK_MS)
        }

        const upsertSessionSummary = (session: Session) => {
            queryClient.setQueryData<SessionsResponse | undefined>(queryKeys.sessions, (previous) => {
                if (!previous) {
                    return previous
                }

                const existingIndex = previous.sessions.findIndex((item) => item.id === session.id)
                const existing = existingIndex >= 0 ? previous.sessions[existingIndex] : undefined
                const summary = {
                    ...toSessionSummary(session),
                    // The row's last answer about what its prompts wait for stands: a record does not carry it.
                    ...(existing?.promptWait !== undefined ? { promptWait: existing.promptWait } : {}),
                    attachedJob: existing?.attachedJob ?? null,
                    attachedJobUpdatedAt: existing?.attachedJobUpdatedAt ?? 0,
                    // The hub's opt-in verdict rides with the projection it
                    // describes; this row keeps that projection, so it keeps the
                    // verdict too (absent on rows seeded before the switch).
                    ...(existing?.attachedJobState !== undefined
                        ? {
                            attachedJobState: existing.attachedJobState,
                            attachedJobLiveUntil: existing.attachedJobLiveUntil ?? null
                        }
                        : {}),
                    contentRevision: Math.max(existing?.contentRevision ?? 0, session.contentRevision ?? 0),
                    readState: mergeReadState(existing?.readState, session.readState),
                    lastUserMessageAt: session.lastUserMessageAt === undefined
                        ? existing?.lastUserMessageAt
                        : Math.max(existing?.lastUserMessageAt ?? 0, session.lastUserMessageAt),
                    futureScheduledMessageCount: existing?.futureScheduledMessageCount ?? 0,
                    nextScheduledAt: existing?.nextScheduledAt ?? null,
                    // Neither a Session record nor its summary derive these; the list refetch brings them.
                    activeTaskCount: existing?.activeTaskCount ?? 0,
                    nextTaskRunAt: existing?.nextTaskRunAt ?? null
                }
                const nextSessions = previous.sessions.slice()
                if (existingIndex >= 0) {
                    nextSessions[existingIndex] = summary
                } else {
                    nextSessions.push(summary)
                }
                nextSessions.sort(compareSessionSummaries)
                return { ...previous, sessions: nextSessions }
            })
        }

        const patchSessionSummary = (sessionId: string, patch: SessionPatch): boolean => {
            let patched = false
            queryClient.setQueryData<SessionsResponse | undefined>(queryKeys.sessions, (previous) => {
                if (!previous) {
                    return previous
                }

                const nextSessions = previous.sessions.slice()
                const index = nextSessions.findIndex((item) => item.id === sessionId)
                if (index < 0) {
                    return previous
                }

                const current = nextSessions[index]
                if (!current) {
                    return previous
                }

                const nextSummary: SessionSummary = {
                    ...current,
                    contentRevision: Math.max(current.contentRevision ?? 0, patch.contentRevision ?? 0),
                    readState: mergeReadState(current.readState, patch.readState),
                    active: patch.active ?? current.active,
                    thinking: patch.thinking ?? current.thinking,
                    activeAt: patch.activeAt ?? current.activeAt,
                    // Monotonic: stale versioned-patch replays can carry an
                    // older updatedAt; never move the list clock backward.
                    updatedAt: patch.updatedAt !== undefined
                        ? Math.max(current.updatedAt, patch.updatedAt)
                        : current.updatedAt,
                    lastUserMessageAt: patch.lastUserMessageAt !== undefined
                        ? Math.max(current.lastUserMessageAt ?? 0, patch.lastUserMessageAt)
                        : current.lastUserMessageAt,
                    backgroundTaskCount: Object.prototype.hasOwnProperty.call(patch, 'backgroundTaskCount')
                        ? patch.backgroundTaskCount ?? 0
                        : current.backgroundTaskCount,
                    derivedToolWork: Object.prototype.hasOwnProperty.call(patch, 'derivedToolWork')
                        ? patch.derivedToolWork === true
                        : current.derivedToolWork === true,
                    attachedJob: current.attachedJob ?? null,
                    attachedJobUpdatedAt: current.attachedJobUpdatedAt ?? 0,
                    model: Object.prototype.hasOwnProperty.call(patch, 'model') ? patch.model ?? null : current.model,
                    modelReasoningEffort: Object.prototype.hasOwnProperty.call(patch, 'modelReasoningEffort')
                        ? patch.modelReasoningEffort ?? null
                        : current.modelReasoningEffort,
                    effort: Object.prototype.hasOwnProperty.call(patch, 'effort') ? patch.effort ?? null : current.effort
                }

                // Gate versioned fields against THIS summary's watermarks —
                // not the detail query. Global SSE covers every session;
                // requiring detail would force O(N) /sessions invalidation.
                // teamState is a summary no-op (not rendered on the list).
                if (patch.todos !== undefined && patch.todos.version >= current.todosUpdatedAt) {
                    nextSummary.todoProgress = computeTodoProgress(patch.todos.value)
                    nextSummary.todosUpdatedAt = patch.todos.version
                }
                if (patch.agentState !== undefined && patch.agentState.version >= current.agentStateVersion) {
                    nextSummary.pendingRequestsCount = computePendingRequestsCount(patch.agentState.value)
                    nextSummary.pendingRequestKinds = computePendingRequestKinds(patch.agentState.value)
                    nextSummary.pendingRequests = computePendingRequests(patch.agentState.value, nextSummary.updatedAt)
                    nextSummary.agentStateVersion = patch.agentState.version
                }
                if (patch.metadata !== undefined && patch.metadata.version >= current.metadataVersion) {
                    nextSummary.metadata = toSessionSummaryMetadata(patch.metadata.value)
                    nextSummary.metadataVersion = patch.metadata.version
                }
                if (
                    patch.attachedJob !== undefined
                    && isNewerVersionedPatch(
                        patch.attachedJob.version,
                        current.attachedJobUpdatedAt ?? 0
                    )
                ) {
                    nextSummary.attachedJob = patch.attachedJob.value
                    nextSummary.attachedJobUpdatedAt = patch.attachedJob.version
                    // The opt-in verdict described the projection this patch
                    // just replaced. Drop it rather than answer "not busy" about
                    // a job that just started (or name a clear-stale for one
                    // that just came alive): the row falls back to the shared
                    // protocol predicate until the next list read answers again.
                    delete nextSummary.attachedJobState
                    delete nextSummary.attachedJobLiveUntil
                }

                patched = true
                // The keep-alive patch repeats every field every ~10s per active
                // session, and `activeAt` is the only one that actually moves.
                // Nothing renders `activeAt`, so writing a new object for it just
                // hands React Query a fresh reference and re-renders the list.
                if (isRenderIrrelevantPatch(current, nextSummary)) {
                    return previous
                }
                nextSessions[index] = nextSummary
                nextSessions.sort(compareSessionSummaries)
                return { ...previous, sessions: nextSessions }
            })
            return patched
        }

        const patchSessionDetail = (sessionId: string, patch: SessionPatch): boolean => {
            let patched = false
            queryClient.setQueryData<SessionResponse | undefined>(queryKeys.session(sessionId), (previous) => {
                if (!previous?.session) {
                    return previous
                }
                patched = true
                const nextSession = applySessionDetailPatch(previous.session, patch)
                if (!nextSession) {
                    return previous
                }
                return {
                    ...previous,
                    session: nextSession
                }
            })
            return patched
        }

        // What a session's waiting prompts are waiting for rides with its detail and its list row, from REST; a change
        // to it arrives as its own event (`prompt-wait-changed`), which names the session and says the whole of it.
        // Both connections deliver the same event: an unchanged wait leaves the caches as they are.
        const setSessionPromptWait = (sessionId: string, promptWait: QueuedPromptWait | null) => {
            queryClient.setQueryData<SessionResponse | undefined>(queryKeys.session(sessionId), (previous) => {
                if (!previous?.session || samePromptWait(previous.session.promptWait, promptWait)) {
                    return previous
                }
                return { ...previous, session: { ...previous.session, promptWait } }
            })
            queryClient.setQueryData<SessionsResponse | undefined>(queryKeys.sessions, (previous) => {
                if (!previous) {
                    return previous
                }
                const index = previous.sessions.findIndex((item) => item.id === sessionId)
                if (index < 0 || samePromptWait(previous.sessions[index].promptWait, promptWait)) {
                    return previous
                }
                const nextSessions = previous.sessions.slice()
                nextSessions[index] = { ...previous.sessions[index], promptWait }
                return { ...previous, sessions: nextSessions }
            })
        }

        const removeSessionSummary = (sessionId: string) => {
            queryClient.setQueryData<SessionsResponse | undefined>(queryKeys.sessions, (previous) => {
                if (!previous) {
                    return previous
                }
                const nextSessions = previous.sessions.filter((item) => item.id !== sessionId)
                if (nextSessions.length === previous.sessions.length) {
                    return previous
                }
                return { ...previous, sessions: nextSessions }
            })
        }

        const upsertMachine = (machine: Machine) => {
            queryClient.setQueryData<MachinesResponse | undefined>(queryKeys.machines, (previous) => {
                if (!previous) {
                    return previous
                }

                const nextMachines = previous.machines.slice()
                const index = nextMachines.findIndex((item) => item.id === machine.id)
                if (!machine.active) {
                    if (index >= 0) {
                        nextMachines.splice(index, 1)
                        return { ...previous, machines: nextMachines }
                    }
                    return previous
                }

                if (index >= 0) {
                    nextMachines[index] = machine
                } else {
                    nextMachines.push(machine)
                }
                return { ...previous, machines: nextMachines }
            })
        }

        const removeMachine = (machineId: string) => {
            queryClient.setQueryData<MachinesResponse | undefined>(queryKeys.machines, (previous) => {
                if (!previous) {
                    return previous
                }
                const nextMachines = previous.machines.filter((item) => item.id !== machineId)
                if (nextMachines.length === previous.machines.length) {
                    return previous
                }
                return { ...previous, machines: nextMachines }
            })
        }

        const handleSyncEvent = (event: SyncEvent) => {
            if (tornDown) {
                // A frame the browser still had queued for a connection whose
                // subscription the caller has left (a handshake of the session
                // switched away from, say): it is nobody's now.
                return
            }
            lastActivityAtRef.current = Date.now()

            if (event.type === 'heartbeat') {
                if (event.data) options.hubClock?.observe(event.data.timestamp)
                const hint = event.data?.timeline
                if (timelineApi && subscription.sessionId && hint?.contract === 1
                    && hint.sessionId === subscription.sessionId && timelineCurrent()) {
                    observeTimelineStamp(timelineApi, subscription.sessionId, hint.stamp, timelineCurrent)
                }
                return
            }

            // Observation funnels (fail-silent): every connection-changed
            // handshake completes the episode's connect leg; every
            // message-received feeds the stall tracker (pipe is alive) and
            // the turn_latency first-agent clock for its session.
            if (event.type === 'connection-changed') {
                handshakeReceived = true
                clearConnectDeadline()
                activeEndpointPool?.reportSuccess(effectiveTransportOrigin)
                // From here on this stream's events are the hub's word as of now (lib/streamLive).
                if (eventSource) {
                    noteStreamHandshake(eventSource)
                }
                const data = event.data
                let handshakeSubscriptionId: string | null = null
                if (data && typeof data === 'object' && 'subscriptionId' in data) {
                    const nextId = (data as { subscriptionId?: unknown }).subscriptionId
                    if (typeof nextId === 'string' && nextId.length > 0) {
                        handshakeSubscriptionId = nextId
                        setSubscriptionId(nextId)
                        subscriptionIdRef.current = nextId
                        reviveSubscription(nextId)
                    }
                }
                // The connect callback fires here, not on EventSource open:
                // only the server handshake knows whether the gap was replayed
                // (`resume: 'ok'`) or the caller must resync. Older hubs omit
                // the field, which safely reads as a full resync.
                const resumed = data && typeof data === 'object'
                    && (data as { resume?: unknown }).resume === 'ok'
                setSubscriptionVisibility(connectVisibility)
                // The wake reconnect's handshake landed: cancel the REST
                // fallback. Only a non-replayed gap still needs a (machines
                // only) invalidation — sessions/details are App's job, and
                // App's onConnect queues those first, so this follows them.
                episode?.noteConnect(handshakeSubscriptionId, Boolean(resumed))
                if (effectiveRole === 'leader') {
                    coordinatorRef.current?.broadcastConnect(handshakeSubscriptionId, Boolean(resumed))
                }
                // The handshake is this connection's own: it says which session
                // its stream is scoped to and whether this is the
                // subscription's first connection.
                onConnectRef.current?.({
                    resumed: Boolean(resumed),
                    initial: initialConnect,
                    sessionId: subscription.sessionId ?? null
                })
                disarmWakeRestFallback(!resumed)
            }

            if (event.type === 'stream-baseline') {
                try {
                    noteSessionMessage(event.sessionId)
                } catch {
                    // fail-silent
                }
                applyStreamBaseline(event.sessionId, event)
                onEventRef.current(event)
                return
            }

            if (event.type === 'stream-delta') {
                try {
                    noteSessionMessage(event.sessionId)
                } catch {
                    // fail-silent
                }
                const outcome = applyStreamDelta(event.sessionId, event)
                if (outcome === 'gap') {
                    onStreamGapRef.current?.(event.sessionId)
                }
                onEventRef.current(event)
                return
            }

            if (event.type === 'stream-end') {
                applyStreamEnd(event.sessionId, event)
                onEventRef.current(event)
                return
            }

            if (event.type === 'message-received') {
                try {
                    noteSessionMessage(event.sessionId)
                    const agentKind = agentMessageEventKind(event.message.content)
                    if (agentKind) {
                        noteAgentMessage(event.sessionId, agentKind)
                    }
                } catch {
                    // fail-silent
                }
            }

            if (event.type === 'toast') {
                onToastRef.current?.(event)
                return
            }

            // The event names the session only; the tasks themselves (and their
            // run history, keyed under them) are refetched. The session list row
            // shows the task count and next run, so it is refreshed below.
            if (event.type === 'session-tasks-changed') {
                void queryClient.invalidateQueries({ queryKey: queryKeys.sessionTasks(event.sessionId) })
            }

            // What the session's waiting prompts wait for changed (`wait: null` once the last of them is taken). Also
            // kept for a detail read that is on the wire now, so that read cannot land with the answer from before.
            if (event.type === 'prompt-wait-changed') {
                notePromptWaitSaid(event.sessionId, event.wait)
                setSessionPromptWait(event.sessionId, event.wait)
            }

            // Bots: `bots-changed` names a bot (or none, for a new one) and
            // is what refreshes the list and its counts; `bot-items-changed`
            // names the bot and maybe the item and refreshes only its
            // ledger. Both are coalesced: both SSE connections deliver the
            // same event, and one change arrives as a burst.
            if (event.type === 'bots-changed') {
                queueBotSummariesInvalidation(queryClient, event.botId ?? null)
            }
            if (event.type === 'bot-items-changed') {
                queueBotLedgerInvalidation(queryClient, event.botId, event.itemId ?? null)
            }

            if (shouldInvalidateSessionListForEvent(scope, event.type)) {
                queueSessionListInvalidation()
            }

            if (scope === 'global' && MESSAGE_STREAM_EVENT_TYPES.has(event.type)) {
                if (event.type === 'message-received' && event.message.scheduledAt != null) {
                    queueSessionListInvalidation()
                }
                if (
                    event.type === 'message-cancelled'
                    || event.type === 'messages-consumed'
                    || event.type === 'messages-indeterminate'
                    || event.type === 'messages-requeued'
                    || event.type === 'scheduled-matured'
                ) {
                    queueSessionListInvalidation()
                }
                // The global `all` subscription also receives message-stream events.
                // Session-scoped SSE normally drives the message window, but during
                // reconnect gaps or while another session is selected, only the global
                // connection may be alive — still clear the queued bar / optimistic rows.
                if (event.type === 'messages-consumed') {
                    markMessagesConsumed(event.sessionId, event.localIds, event.invokedAt, event.steered)
                }
                if (event.type === 'messages-indeterminate') {
                    event.dispatching
                        ? markMessagesDispatching(event.sessionId, event.localIds)
                        : markMessagesIndeterminate(event.sessionId, event.localIds)
                }
                if (event.type === 'delivery-verified') {
                    // A settled answer: `invoked` already arrived as `messages-consumed`; the others stop being unsettled.
                    markMessagesVerified(
                        event.sessionId,
                        event.verdicts.filter((verdict) => verdict.state !== 'invoked') as Array<{ localId: string; state: 'held' | 'absent' | 'unknown' }>
                    )
                }
                if (event.type === 'messages-requeued') {
                    markMessagesRequeued(event.sessionId, event.localIds)
                }
                if (event.type === 'message-cancelled') {
                    removeOptimisticMessage(event.sessionId, event.messageId)
                }
                // Failover ingestion: the global `all` subscription receives
                // message-received for every session. When this event targets
                // the session this hook is scoped to (the one the user has
                // open), the session-scoped connection normally drives the
                // live window. But if that connection is dark (reconnect gap,
                // independent failure), ingest here too — mergeIntoWindow's
                // position-cursor dedup makes double delivery from both
                // connections a no-op, so this only fills the gap, never
                // duplicates.
                if (event.type === 'message-received' && subscription?.sessionId === event.sessionId) {
                    ingestIncomingMessages(event.sessionId, [event.message])
                }
                onEventRef.current(event)
                return
            }

            if (event.type === 'messages-consumed') {
                markMessagesConsumed(event.sessionId, event.localIds, event.invokedAt, event.steered)
            }

            if (event.type === 'messages-indeterminate') {
                event.dispatching
                        ? markMessagesDispatching(event.sessionId, event.localIds)
                        : markMessagesIndeterminate(event.sessionId, event.localIds)
            }

            if (event.type === 'delivery-verified') {
                markMessagesVerified(
                    event.sessionId,
                    event.verdicts.filter((verdict) => verdict.state !== 'invoked') as Array<{ localId: string; state: 'held' | 'absent' | 'unknown' }>
                )
            }
            if (event.type === 'messages-requeued') {
                markMessagesRequeued(event.sessionId, event.localIds)
            }

            if (event.type === 'message-cancelled') {
                // Remove the cancelled message from the store. If the local
                // optimistic removal already cleared it, this is a no-op.
                removeOptimisticMessage(event.sessionId, event.messageId)
            }

            if (event.type === 'message-received') {
                ingestIncomingMessages(event.sessionId, [event.message])
            }

            if (event.type === 'session-added' || event.type === 'session-updated' || event.type === 'session-removed') {
                if (event.type === 'session-removed') {
                    removeSessionSummary(event.sessionId)
                    void queryClient.removeQueries({ queryKey: queryKeys.session(event.sessionId) })
                    clearMessageWindow(event.sessionId)
                    queueScratchlistStatusInvalidation()
                } else if (isSessionRecord(event.data) && event.data.id === event.sessionId) {
                    const incoming = event.data
                    observeSessionDetail(queryClient, event.sessionId, incoming)
                    queryClient.setQueryData<SessionResponse>(queryKeys.session(event.sessionId), previous => ({ session: {
                        ...incoming,
                        // A record does not say what the session's prompts wait for: the last answer stands until the
                        // event or a read says otherwise.
                        ...(incoming.promptWait === undefined && previous?.session.promptWait !== undefined
                            ? { promptWait: previous.session.promptWait }
                            : {}),
                        contentRevision: Math.max(previous?.session.contentRevision ?? 0, incoming.contentRevision ?? 0),
                        readState: mergeReadState(previous?.session.readState, incoming.readState)
                    } }))
                    upsertSessionSummary(event.data)
                    if (event.type === 'session-added') {
                        queueScratchlistStatusInvalidation()
                    }
                } else {
                    const patch = getSessionPatch(event.data)
                    if (patch) {
                        if (patch.thinking !== undefined) {
                            // Observation funnel: a thinking transition both
                            // completes a turn_latency turn and clears/arms
                            // the session's stall silence clock.
                            try {
                                noteThinking(event.sessionId, patch.thinking)
                                noteSessionThinking(event.sessionId, patch.thinking)
                            } catch {
                                // fail-silent
                            }
                        }
                        observeSessionDetail(queryClient, event.sessionId, patch)
                        const detailPatched = patchSessionDetail(event.sessionId, patch)
                        const summaryPatched = patchSessionSummary(event.sessionId, patch)

                        if (!detailPatched) {
                            queueSessionDetailInvalidation(event.sessionId)
                        }
                        if (!summaryPatched) {
                            queueSessionListInvalidation()
                        }
                        // tiann/hapi#893: piggybacked scratchlist token.
                        // The patch itself does not carry the entries -
                        // the timestamp is the change-detection signal,
                        // which triggers the dedicated query refetch.
                        if (Object.prototype.hasOwnProperty.call(patch, 'scratchlistUpdatedAt')) {
                            queueScratchlistInvalidation(event.sessionId)
                            queueScratchlistStatusInvalidation()
                        }
                    } else {
                        queueSessionDetailInvalidation(event.sessionId)
                        queueSessionListInvalidation()
                    }
                }
            }

            if (event.type === 'machine-agy-models-updated') {
                void applyAgyCatalogAnnouncement(queryClient, event.machineId)
            }

            if (event.type === 'machine-updated') {
                if (isMachineRecord(event.data)) {
                    upsertMachine(event.data)
                } else if (event.data === null) {
                    removeMachine(event.machineId)
                } else {
                    const patch = getMachinePatch(event.data)
                    if (patch?.active === false) {
                        removeMachine(event.machineId)
                    } else {
                        queueMachinesInvalidation()
                    }
                }
                if (event.data === undefined) {
                    queueMachinesInvalidation()
                }
            }

            onEventRef.current(event)
        }

        const handleMessage = (message: MessageEvent<string>) => {
            if (typeof message.data !== 'string') {
                return
            }

            let parsed: unknown
            try {
                parsed = JSON.parse(message.data)
            } catch {
                return
            }

            if (!isObject(parsed)) {
                return
            }
            if (typeof parsed.type !== 'string') {
                return
            }

            // Observation only: count every parsed event and its wire bytes
            // (serialized.length * 2, the hub sseManager byte convention).
            episode?.noteEvent(typeof message.data === 'string' ? message.data.length * 2 : 0)

            handleSyncEvent(parsed as SyncEvent)

            // Forward non-handshake frames from Leader to Followers over BroadcastChannel.
            if (effectiveRole === 'leader' && parsed.type !== 'connection-changed') {
                coordinatorRef.current?.broadcastEvent(message.data, message.lastEventId || undefined)
            }

            // Track the hub's replay cursor - after handling, so a throwing
            // handler leaves the cursor behind the event and the hub replays
            // it on the next reconnect (at-least-once). EventSource keeps
            // lastEventId sticky across frames, so heartbeats (no id field)
            // simply repeat the previous cursor.
            if (message.lastEventId) {
                lastEventCursorRef.current = { key: subscriptionKey, id: message.lastEventId }
            }
        }

        // W1.5 core mode: no EventSource. Subscribe to the Rust Core bridge's
        // live SyncEvent projection instead, feeding the *same*
        // `handleSyncEvent` pipeline above so React Query cache patching,
        // message-window stream handling and App's onConnect/onDisconnect
        // remain identical to the legacy chain.
        if (coreModeEnabled) {
            let coreDisposed = false
            let coreSubscription: { dispose(): void } | null = null
            let firstCoreHandshake = true
            forwardedHandlersRef.current = null
            initialConnect = connectedKeyRef.current !== subscriptionKey
            connectedKeyRef.current = subscriptionKey
            setSubscriptionId(null)
            setSubscriptionVisibility(null)
            connectVisibility = getVisibilityState()
            const currentCoreSessionId = subscription.sessionId ?? null

            const handleCoreEvent = (event: SyncEvent) => {
                if (coreDisposed || tornDown) return
                if (event.type === 'connection-changed') {
                    initialConnect = firstCoreHandshake ? initialConnect : false
                    firstCoreHandshake = false
                }
                handleSyncEvent(event)
            }
            const handleCoreDisconnect = (reason: string) => {
                if (coreDisposed || tornDown) return
                markSubscriptionTornDown(subscriptionIdRef.current)
                subscriptionIdRef.current = null
                setSubscriptionId(null)
                setSubscriptionVisibility(null)
                connectedKeyRef.current = null
                onDisconnectRef.current?.(reason)
            }
            const handleCoreGap = (gapSessionId: string) => {
                if (coreDisposed || tornDown) return
                onStreamGapRef.current?.(gapSessionId)
            }

            void (async () => {
                try {
                    const [facadeMod, eventsMod] = await Promise.all([
                        import('@/core-bridge/facade'),
                        import('@/core-bridge/events')
                    ])
                    if (coreDisposed || tornDown) return
                    const facade = facadeMod.getDefaultCoreFacade()
                    if (!facade) {
                        onErrorRef.current?.(new Error('Rust core mode is enabled but the core facade is unavailable'))
                        onDisconnectRef.current?.('transport-error')
                        return
                    }
                    const bridge = facade.ensureBridge(tokenRef.current)
                    // Namespace filtering is applied by the facade's list route;
                    // the global poll uses the same token-derived value.
                    const namespaceFilter = facade.namespaceForToken(tokenRef.current)
                    if (coreDisposed || tornDown) return
                    coreSubscription = eventsMod.subscribeCoreEvents({
                        bridge,
                        scope,
                        sessionId: currentCoreSessionId,
                        namespace: namespaceFilter,
                        onEvent: handleCoreEvent,
                        onDisconnect: handleCoreDisconnect,
                        onStreamGap: handleCoreGap
                    })
                    if (coreDisposed || tornDown) {
                        coreSubscription.dispose()
                        coreSubscription = null
                    }
                } catch (error) {
                    if (coreDisposed || tornDown) return
                    onErrorRef.current?.(error)
                    onDisconnectRef.current?.('transport-error')
                }
            })()

            return () => {
                coreDisposed = true
                tornDown = true
                try { coreSubscription?.dispose() } catch { /* ignore */ }
                coreSubscription = null
                markSubscriptionTornDown(subscriptionIdRef.current)
                subscriptionIdRef.current = null
                connectedKeyRef.current = null
                setSubscriptionId(null)
                setSubscriptionVisibility(null)
            }
        }

        // Multi-tab follower (or pending election): receive events & connection
        // status forwarded by the Leader over BroadcastChannel instead of opening
        // a second global EventSource.
        if (effectiveRole === 'pending' || effectiveRole === 'follower') {
            forwardedHandlersRef.current = {
                onEvent: (rawData, lastEventId) => {
                    if (tornDown) return
                    handleMessage({ data: rawData, lastEventId: lastEventId ?? '' } as MessageEvent<string>)
                },
                onConnect: ({ subscriptionId: forwardedSubId, resumed }) => {
                    if (tornDown) return
                    const isInitial = connectedKeyRef.current !== subscriptionKey
                    connectedKeyRef.current = subscriptionKey
                    lastActivityAtRef.current = Date.now()
                    const resolvedId = forwardedSubId ?? 'shared-global'
                    subscriptionIdRef.current = resolvedId
                    setSubscriptionId(resolvedId)
                    setSubscriptionVisibility(getVisibilityState())
                    onConnectRef.current?.({
                        resumed,
                        initial: isInitial,
                        sessionId: subscription.sessionId ?? null
                    })
                },
                onDisconnect: (reason) => {
                    if (tornDown) return
                    subscriptionIdRef.current = null
                    setSubscriptionId(null)
                    setSubscriptionVisibility(null)
                    onDisconnectRef.current?.(reason)
                }
            }
            return () => {
                tornDown = true
                forwardedHandlersRef.current = null
                if (invalidationTimerRef.current) {
                    clearTimeout(invalidationTimerRef.current)
                    invalidationTimerRef.current = null
                    flushInvalidations()
                }
                pendingInvalidationsRef.current.sessions = false
                pendingInvalidationsRef.current.machines = false
                pendingInvalidationsRef.current.sessionIds.clear()
                pendingInvalidationsRef.current.scratchlistSessionIds.clear()
                pendingInvalidationsRef.current.scratchlistStatus = false
                subscriptionIdRef.current = null
                setSubscriptionId(null)
                setSubscriptionVisibility(null)
            }
        }

        forwardedHandlersRef.current = null
        initialConnect = connectedKeyRef.current !== subscriptionKey
        connectedKeyRef.current = subscriptionKey
        setSubscriptionId(null)
        setSubscriptionVisibility(null)
        const resumeCursor = lastEventCursorRef.current?.key === subscriptionKey
            ? lastEventCursorRef.current.id
            : null
        // The visibility declared on this connection's URL becomes the
        // hub-side subscription's initial state, so the reporter must not
        // re-POST it after the handshake.
        connectVisibility = getVisibilityState()
        const url = buildEventsUrl(effectiveTransportOrigin, tokenRef.current, {
            ...subscription,
            sessionId: subscription.sessionId ?? undefined
        }, connectVisibility, resumeCursor, summaryOnly, streamDelta)
        const liveEventSource = new EventSource(url)
        eventSource = liveEventSource
        noteStreamOpened()
        // Observation only: this effect run's connection episode (perf) and,
        // for a session-scoped subscription, the thinking-phase stall tracker
        // (diag). Both are fail-silent and never touch connection behavior.
        episode = startSseEpisode(scope, subscriptionKey)
        const stallSessionId = subscription.sessionId
        if (stallSessionId) {
            armSessionStall(stallSessionId)
        }
        eventSourceRef.current = liveEventSource
        lastActivityAtRef.current = Date.now()

        liveEventSource.onmessage = handleMessage
        // A connection attempt that never receives the initial `connection-changed`
        // handshake within CONNECT_TIMEOUT_MS is likely hung on a dead pooled socket
        // or stalled between HTTP 200 `onopen` and the first SSE frame. Abandon it
        // and retry on a fresh connection. force bypasses the one-shot
        // reconnectRequested guard: a hung attempt is a new attempt cycle, not a
        // duplicate of the previous reconnect request.
        connectDeadlineTimer = setTimeout(() => {
            connectDeadlineTimer = null
            if (eventSourceRef.current !== liveEventSource) {
                return
            }
            if (handshakeReceived) {
                return
            }
            requestReconnect('connect-timeout', true)
        }, CONNECT_TIMEOUT_MS)

        liveEventSource.onopen = () => {
            if (reconnectTimerRef.current) {
                clearTimeout(reconnectTimerRef.current)
                reconnectTimerRef.current = null
            }
            reconnectAttemptRef.current = 0
            reconnectDeferredRef.current = false
            disconnectNotified = false
            lastActivityAtRef.current = Date.now()
            // connectDeadlineTimer is intentionally NOT cleared here: HTTP 200
            // headers alone do not guarantee the first `connection-changed`
            // handshake frame arrives. It is cleared when that handshake lands.
            // onConnect intentionally does NOT fire here: it fires on the
            // connection-changed handshake, which carries the resume verdict.
        }
        liveEventSource.onerror = (error) => {
            onErrorRef.current?.(error)
            if (liveEventSource.readyState === EventSource.CLOSED) {
                requestReconnect('closed')
                return
            }
            // CONNECTING means the browser would keep retrying natively - at
            // its own few-second interval, with the original (stale) URL, and
            // regardless of tab visibility. Take the source down and route the
            // retry through our scheduler so hidden-tab deferral and the slow
            // backoff actually govern every reconnect path.
            requestReconnect('transport-error')
        }

        const watchdogTimer = setInterval(() => {
            if (eventSourceRef.current !== liveEventSource) {
                return
            }
            if (getVisibilityState() === 'hidden') {
                return
            }
            if (Date.now() - lastActivityAtRef.current < HEARTBEAT_STALE_MS) {
                return
            }
            requestReconnect('heartbeat-timeout')
        }, HEARTBEAT_WATCHDOG_INTERVAL_MS)

        // When the tab becomes visible again, check immediately whether the
        // SSE connection went stale while hidden (the watchdog skips checks
        // for hidden tabs). Uses the tighter VISIBILITY_RESUME_STALE_MS
        // threshold: a device suspend can kill the connection without the
        // browser ever noticing, so a missed heartbeat interval at resume
        // already warrants a proactive reconnect.
        const onVisibilityChange = () => {
            if (getVisibilityState() !== 'visible') {
                // A retry that was given its turn while the page was visible is not made under a hidden
                // page: its turn came, or the page went before it did. It is the first thing on coming back.
                if (reconnectTimerRef.current) {
                    clearTimeout(reconnectTimerRef.current)
                    reconnectTimerRef.current = null
                    reconnectDeferredRef.current = true
                }
                return
            }
            // A retry fell due while the tab was hidden and was deliberately
            // not scheduled. Run it now, before the identity guard below:
            // requestReconnect has already cleared eventSourceRef.
            if (reconnectDeferredRef.current) {
                reconnectDeferredRef.current = false
                setReconnectNonce((value) => value + 1)
                return
            }
            if (eventSourceRef.current !== liveEventSource) {
                // A retry that was given its turn on the ladder is still waiting for it. Someone is
                // looking again: it is made now.
                if (reconnectTimerRef.current) {
                    clearTimeout(reconnectTimerRef.current)
                    reconnectTimerRef.current = null
                    setReconnectNonce((value) => value + 1)
                }
                return
            }
            if (Date.now() - lastActivityAtRef.current >= VISIBILITY_RESUME_STALE_MS) {
                // No preemptive REST invalidation: the reconnect's
                // connection-changed handshake decides everything. With
                // `resume: 'ok'` the hub replayed the gap (refetching would
                // duplicate it); otherwise App's onConnect resync already
                // invalidates sessions/details/agy. The REST floor survives
                // only as a delayed fallback for a handshake that never
                // lands (WAKE_HANDSHAKE_FALLBACK_MS).
                armWakeRestFallback()
                requestReconnect('visibility-recovery')
            }
        }
        document.addEventListener('visibilitychange', onVisibilityChange)

        // The browser says the network is back. A retry waiting for its turn on the ladder is made now:
        // on a line that drops and returns without a FIN reaching the page, that turn could be a minute off.
        const onOnline = () => {
            if (getVisibilityState() === 'hidden') return
            if (!reconnectTimerRef.current) return
            clearTimeout(reconnectTimerRef.current)
            reconnectTimerRef.current = null
            setReconnectNonce((value) => value + 1)
        }
        window.addEventListener('online', onOnline)

        return () => {
            tornDown = true
            clearInterval(watchdogTimer)
            clearConnectDeadline()
            document.removeEventListener('visibilitychange', onVisibilityChange)
            window.removeEventListener('online', onOnline)
            // Observation teardown (idempotent: a requestReconnect already
            // ended the episode with its reason code).
            episode?.end('unsubscribe')
            if (stallSessionId) {
                disarmSessionStall(stallSessionId)
            }
            if (invalidationTimerRef.current) {
                clearTimeout(invalidationTimerRef.current)
                invalidationTimerRef.current = null
                // The refresh was queued for a frame the page did get, and the
                // cursor is past that frame: a reconnect will not bring it again.
                // (In a hidden tab these timers run late, so one is often still
                // queued when the page comes back and its stream is replaced.)
                // Run the refresh now rather than drop it.
                flushInvalidations()
            }
            pendingInvalidationsRef.current.sessions = false
            pendingInvalidationsRef.current.machines = false
            pendingInvalidationsRef.current.sessionIds.clear()
            pendingInvalidationsRef.current.scratchlistSessionIds.clear()
            pendingInvalidationsRef.current.scratchlistStatus = false
            if (reconnectTimerRef.current) {
                clearTimeout(reconnectTimerRef.current)
                reconnectTimerRef.current = null
            }
            // The wake REST fallback timer deliberately survives this
            // cleanup: a visibility-recovery reconnect re-runs this effect
            // immediately, and the fallback must stay armed until the new
            // connection's handshake disarms it (or it fires).
            markSubscriptionTornDown(subscriptionIdRef.current)
            subscriptionIdRef.current = null
            liveEventSource.close()
            noteStreamEnded(liveEventSource)
            if (eventSourceRef.current === liveEventSource) {
                eventSourceRef.current = null
            }
            setSubscriptionId(null)
            setSubscriptionVisibility(null)
        }
    }, [effectiveTransportOrigin, activeEndpointPool, options.enabled, options.scope, hasToken, options.hubClock, timelineApi, timelineToken, scope, summaryOnly, streamDelta, subscriptionKey, effectiveRole, queryClient, reconnectNonce, coreModeEnabled])

    return { subscriptionId, subscriptionVisibility, isSharedFollower }
}
