/**
 * Berry Core Bridge (W1 skeleton) — thin TS host around the Rust Berry Core
 * wasm state machine + the Berry Protocol v1 REST/WS transport.
 *
 * Responsibilities (see `文档/技术调研/Berry-旧Web改造-W1桥接设计.md`):
 *   - config: hubBaseUrl + token; derive `ws(s)://…/ws/v1/client?token=…`
 *     (token is never logged, echoed in errors, or included in diagnostics);
 *   - WebSocket lifecycle: `client.hello`, `client.subscribe` (auto for open
 *     sessions), `client.ping`, simple configurable backoff reconnect, stop on
 *     `dispose()`;
 *   - every inbound WS frame is fed to wasm `ingestHubFrameJson`; a
 *     `hub.snapshot-required` / `hub.event-gap` (or `needs_resync` /
 *     `stream_desync` from the core) re-fetches the REST snapshot and
 *     re-subscribes;
 *   - snapshot loading: optional `resetSessionForResync` → `applyEventJson`
 *     per `recentEvents[i]` (ascending) → `applySnapshotStateJson(state)` →
 *     authoritative cursor (never `applySnapshotJson`: the REST snapshot is
 *     `{session,cursor,recentEvents,state}`, not `SessionSnapshot`);
 *   - commands: `sendPrompt` / `cancel` / `respondPermission` /
 *     `respondQuestion` (REST `/api/v1/*`, Bearer);
 *   - state listeners: wasm `state_changes` notifications + returned
 *     `StateChange[]` are bridged to `onStateChange(events)` (multiple
 *     subscribers, unsubscribe + dispose);
 *   - `view(sessionId)` projects `sessionViewJson` + the cached `SessionDto`
 *     through `projections.ts` into the minimal legacy Web models.
 *
 * W1 deliberately does NOT touch the old `web/src/api/client.ts`, hooks,
 * components or routes; nothing in the legacy app imports this module yet.
 */

import {
    CoreBridgeError,
    CoreRest,
    buildSubscribeParams,
    clampSnapshotLimit,
    deriveClientWsUrl,
    errorMessage,
    isCoreBridgeError,
    normalizeHubBaseUrl
} from './transport'
import type { ClientSubscribeParams, FetchLike, WebSocketLike } from './transport'
import {
    isRecord,
    normalizeCursor,
    normalizeSessionDto,
    projectSessionListItem,
    projectSessionView
} from './projections'
import type {
    CoreSessionViewModel,
    EventCursor,
    NormalizedSessionDto,
    PermissionOptionLike,
    ProjectionContext,
    ResolvedRecordLike,
    SessionListItem,
    SnapshotStateLike
} from './projections'
import { noteTranscriptEventsFromSnapshot, transcriptSeqIn } from './transcript'
import { loadBerryCore } from './wasm'
import { recordSlowOperation } from '@/lib/webDiagnostics'
import { recordWebDiagnostic } from '@/lib/webDiagnostics'
import type { CoreHandle, LoadedCore } from './wasm'

export const CORE_BRIDGE_CLIENT_VERSION = 'berry-web-core-bridge/0.1'
export const DEFAULT_RECONNECT_BASE_MS = 500
export const DEFAULT_RECONNECT_FACTOR = 2
export const DEFAULT_RECONNECT_MAX_MS = 30_000
export const DEFAULT_RECONNECT_JITTER = 0.2
export const MAX_PENDING_FRAMES = 5_000

const WS_READY_CONNECTING = 0
const WS_READY_OPEN = 1

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface BerryCoreBridgeConfig {
    hubBaseUrl: string
    token: string
}

export interface BridgeReconnectOptions {
    baseDelayMs?: number
    factor?: number
    maxDelayMs?: number
    /** Fractional jitter (±jitter); default 0.2. Set 0 for deterministic delays. */
    jitter?: number
}

export type BridgeConnectionState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'disconnected' | 'error'

export interface BridgeConnectionInfo {
    state: BridgeConnectionState
    hubBaseUrl: string
    /** WS endpoint without any token. */
    wsUrl: string
    hasToken: boolean
    hubVersion: string | null
    protocolVersion: number | null
    apiVersion: number | null
    reconnectAttempt: number
    resyncCount: number
    lastError: string | null
}

export interface BerryCoreBridgeOptions {
    config: BerryCoreBridgeConfig
    /** Injectable fetch (tests, telemetry wrapper). Defaults to global fetch. */
    fetchImpl?: FetchLike
    /** Injectable WebSocket factory (tests). Defaults to `new WebSocket(url)`. */
    webSocketFactory?: (url: string) => WebSocketLike
    /** Injectable core loader (tests). Defaults to `loadBerryCore`. */
    loadCore?: () => Promise<LoadedCore>
    reconnect?: BridgeReconnectOptions
    /** `GET …/snapshot?limit=` (clamped 1..500, default 200). */
    snapshotEventLimit?: number
    readTimeoutMs?: number
    writeTimeoutMs?: number
    now?: () => number
}

export interface CoreListSessionsOptions {
    limit?: number
    namespace?: string
    archived?: 'all' | 'only' | 'exclude'
    pinned?: boolean
    signal?: AbortSignal
}

export interface CoreListSessionsResult {
    sessions: SessionListItem[]
    nextCursor: string | null
}

export interface CoreListSessionsConditionalResult {
    notModified: boolean
    etag: string | null
    result: CoreListSessionsResult | null
}

export interface CoreSnapshotLoadResult {
    session: NormalizedSessionDto
    cursor: EventCursor
    recentEvents: unknown[]
    state: SnapshotStateLike | null
    changes: StateChange[]
}

/** First/last event timestamp observed for one tool call (from snapshot replay or live frames). */
export interface ToolEventTiming {
    firstSeen: number
    lastSeen: number
    /**
     * Whether the call's own `tool.started` is among the events seen. When it
     * is not, the call began before `firstSeen`: a snapshot's window of recent
     * events can begin in the middle of a call that runs long.
     */
    startedSeen?: boolean
}

export interface CoreCommandResponse {
    commandId: string
    state: string
    error: string | null
}

/** StateChange JSON emitted by the core (`type` tagged snake_case). */
export interface StateChange {
    type: string
    sessionId?: string
    reason?: string
    streamId?: string
    key?: string
    status?: string
    [key: string]: unknown
}

export interface CoreOpenSessionOptions {
    /** Explicit subscribe cursor (both required together); defaults to snapshot cursor. */
    afterEpoch?: number
    afterSeq?: number
    signal?: AbortSignal
}

export interface CoreRespondPermissionOptions {
    payload?: unknown
    commandId?: string
}

export interface CoreRespondQuestionOptions {
    commandId?: string
}

export type StateChangeListener = (events: StateChange[]) => void
export type ConnectionChangeListener = (info: BridgeConnectionInfo) => void
/** Live `hub.event` listener (W1.5 events.ts); receives the parsed BerryEvent envelope and
 *  what the core answered for its frame — the changes it made. A listener that can work from
 *  those need not read the whole view, which is written out and parsed again on every read. */
export type BerryEventListener = (sessionId: string, event: Record<string, unknown>, applied?: StateChange[]) => void

/** One session of a `hub.sessions.changed` notice: the session and what changed in it. */
export interface SessionsChangedEntry {
    sessionId: string
    reasons: string[]
}
export type SessionsChangedListener = (sessions: SessionsChangedEntry[]) => void

/** One bot of a `hub.bots.changed` notice: the bot, its home chat, and the items of its ledger that moved. */
export interface BotsChangedEntry {
    botId: string
    sessionId: string | null
    itemIds: string[]
}
export type BotsChangedListener = (changes: BotsChangedEntry[]) => void

/** Keys of a session's metadata that a row of the list leaves out (see `withPageOnlyMetadata`). */
const PAGE_ONLY_METADATA_KEYS = ['conversationHistoryPoints', 'tools', 'slashCommands'] as const

export interface CorePromptOptions {
    commandId?: string
    attachments?: Array<{ fileId: string; filename?: string; mime?: string; size?: number }>
}

export interface CoreSnapshotLoadOptions {
    signal?: AbortSignal
    limit?: number
    resetReason?: string
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

export function computeReconnectDelay(attempt: number, options: BridgeReconnectOptions = {}): number {
    const base = options.baseDelayMs ?? DEFAULT_RECONNECT_BASE_MS
    const factor = options.factor ?? DEFAULT_RECONNECT_FACTOR
    const max = options.maxDelayMs ?? DEFAULT_RECONNECT_MAX_MS
    const jitter = Math.min(Math.max(options.jitter ?? DEFAULT_RECONNECT_JITTER, 0), 1)
    const exponent = Math.min(Math.max(Math.trunc(attempt), 0), 16)
    const raw = Math.min(max, base * Math.pow(factor, exponent))
    if (jitter === 0) return Math.round(raw)
    const jitterFactor = 1 + (Math.random() * 2 - 1) * jitter
    return Math.round(Math.min(max, Math.max(0, raw * jitterFactor)))
}

function parseStateChanges(json: unknown): StateChange[] {
    if (typeof json !== 'string' || json.length === 0) return []
    try {
        const parsed: unknown = JSON.parse(json)
        if (!Array.isArray(parsed)) return []
        return parsed.filter(isRecord) as StateChange[]
    } catch {
        return []
    }
}

function finiteNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function nonEmptyString(value: unknown): string | null {
    if (typeof value !== 'string') return null
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : null
}

function normalizeCommandResponse(raw: unknown): CoreCommandResponse {
    const record = isRecord(raw) ? raw : {}
    // Hub `CommandResponse.error` is `Option<RpcError>` (object) — tolerate both
    // the object shape and a plain string.
    let error: string | null = null
    if (typeof record.error === 'string') {
        error = record.error
    } else if (isRecord(record.error)) {
        const message = typeof record.error.message === 'string' ? record.error.message : null
        const code = typeof record.error.code === 'string' ? record.error.code : null
        error = message ?? code
    }
    return {
        commandId: typeof record.commandId === 'string' ? record.commandId : '',
        state: typeof record.state === 'string' ? record.state : 'unknown',
        error
    }
}

function describeClose(event: { code?: number; reason?: string } | undefined): string {
    if (!event) return 'unknown reason'
    const code = typeof event.code === 'number' ? event.code : 1006
    if (code === 1006) return 'handshake/connection failed (invalid token or hub unreachable?)'
    return event.reason ? `code ${code}: ${event.reason}` : `code ${code}`
}

function defaultWebSocketFactory(url: string): WebSocketLike {
    if (typeof WebSocket !== 'function') {
        throw new CoreBridgeError('WebSocket is unavailable in this environment', { code: 'websocket_unavailable' })
    }
    return new WebSocket(url) as unknown as WebSocketLike
}

// ---------------------------------------------------------------------------
// Bridge
// ---------------------------------------------------------------------------

interface PendingRequestMeta {
    kind: 'permission' | 'question'
    record: Record<string, unknown>
}

interface SessionResolvedLog {
    permissions: Map<string, ResolvedRecordLike>
    questions: Map<string, ResolvedRecordLike>
}

export class BerryCoreBridge {
    readonly config: Readonly<BerryCoreBridgeConfig>

    private readonly hubOrigin: string
    private readonly token: string
    private readonly rest: CoreRest
    private readonly webSocketFactory: (url: string) => WebSocketLike
    private readonly loadCore: () => Promise<LoadedCore>
    private readonly reconnectOptions: Required<BridgeReconnectOptions>
    private readonly snapshotEventLimit: number
    private readonly now: () => number

    private loadedCore: LoadedCore | null = null
    private initPromise: Promise<void> | null = null
    private disposed = false

    // WebSocket / connection
    private ws: WebSocketLike | null = null
    private wsWelcomed = false
    private wantConnected = false
    private generation = 0
    private pendingHelloId: string | null = null
    private reconnectTimer: ReturnType<typeof setTimeout> | null = null
    private reconnectAttempt = 0
    private linkState: BridgeConnectionState = 'idle'
    private lastError: string | null = null
    private hubVersion: string | null = null
    private protocolVersion: number | null = null
    private apiVersion: number | null = null

    // Session state mirrors needed by the TS host (cursor, SessionDto, open set)
    private readonly cursors = new Map<string, EventCursor>()
    private readonly sessionDtos = new Map<string, NormalizedSessionDto>()
    private readonly openSessions = new Set<string>()
    private activeSessionId: string | null = null
    private readonly subscribeOverrides = new Map<string, EventCursor>()

    // Snapshot buffering / resync coordination
    private readonly bufferingSessions = new Set<string>()
    private readonly frameBuffers = new Map<string, string[]>()
    private readonly resyncInFlight = new Set<string>()
    private readonly resyncQueued = new Set<string>()
    private readonly queuedResyncReasons = new Map<string, string>()
    private readonly resyncPromises = new Map<string, Promise<void>>()
    /** One snapshot fetch per session at a time: several callers (session detail,
     *  the event stream's open, a resync) asking together share the same answer
     *  instead of downloading and replaying the snapshot two or three times. */
    private readonly snapshotLoads = new Map<string, Promise<CoreSnapshotLoadResult>>()
    /** Sessions whose view this bridge has loaded from a snapshot at least once. */
    private readonly snapshottedSessions = new Set<string>()
    private resyncCount = 0

    // Projection logs (pending seen-at, request metadata, resolved log)
    private readonly pendingSeenAtBySession = new Map<string, Map<string, number>>()
    private readonly pendingMetaBySession = new Map<string, Map<string, PendingRequestMeta>>()
    private readonly resolvedBySession = new Map<string, SessionResolvedLog>()
    private readonly toolTimingsBySession = new Map<string, Map<string, ToolEventTiming>>()

    // Listeners / wasm listener suppression
    private readonly stateListeners = new Set<StateChangeListener>()
    private readonly connectionListeners = new Set<ConnectionChangeListener>()
    private readonly berryEventListeners = new Set<BerryEventListener>()
    private readonly sessionsChangedListeners = new Set<SessionsChangedListener>()
    private readonly botsChangedListeners = new Set<BotsChangedListener>()
    // How many listeners want the hub's notices of list changes, and whether
    // the hub acknowledged the scope subscription on this connection.
    private listWants = 0
    private listWantedNamespace: string | null = null
    private listScopeAcked = false
    // Whether the page is on screen (null: nothing says — no page here), and
    // what the hub was told of it on this connection. The hub pushes only to
    // pages that are not on screen (Web Push).
    private pageVisible: boolean | null = null
    private visibilityTold: boolean | null = null
    private onDocumentVisibility: (() => void) | null = null
    private inCoreCall = 0
    private frameIdCounter = 0

    constructor(options: BerryCoreBridgeOptions) {
        if (!options || !options.config) {
            throw new CoreBridgeError('BerryCoreBridge requires a config', { code: 'invalid_config' })
        }
        const hubOrigin = normalizeHubBaseUrl(options.config.hubBaseUrl)
        const token = typeof options.config.token === 'string' ? options.config.token.trim() : ''
        if (!token) {
            throw new CoreBridgeError('BerryCoreBridge requires a non-empty token', { code: 'invalid_config' })
        }
        this.hubOrigin = hubOrigin
        this.token = token
        this.config = Object.freeze({ hubBaseUrl: hubOrigin, token })
        this.rest = new CoreRest({
            hubBaseUrl: hubOrigin,
            token,
            fetchImpl: options.fetchImpl,
            readTimeoutMs: options.readTimeoutMs,
            writeTimeoutMs: options.writeTimeoutMs
        })
        this.webSocketFactory = options.webSocketFactory ?? defaultWebSocketFactory
        this.loadCore = options.loadCore ?? (() => loadBerryCore())
        this.reconnectOptions = {
            baseDelayMs: options.reconnect?.baseDelayMs ?? DEFAULT_RECONNECT_BASE_MS,
            factor: options.reconnect?.factor ?? DEFAULT_RECONNECT_FACTOR,
            maxDelayMs: options.reconnect?.maxDelayMs ?? DEFAULT_RECONNECT_MAX_MS,
            jitter: options.reconnect?.jitter ?? DEFAULT_RECONNECT_JITTER
        }
        this.snapshotEventLimit = clampSnapshotLimit(options.snapshotEventLimit)
        this.now = options.now ?? (() => Date.now())
    }

    // -----------------------------------------------------------------------
    // Lifecycle
    // -----------------------------------------------------------------------

    /** Initialise the core handle (idempotent; does not connect the WS). */
    async init(): Promise<void> {
        this.assertUsable()
        await this.ensureInit()
    }

    /** Open the WS connection (idempotent while connecting/open). */
    async connect(): Promise<void> {
        if (this.disposed) return
        await this.ensureInit()
        if (this.disposed) return
        this.watchDocumentVisibility()
        this.wantConnected = true
        this.clearReconnectTimer()
        if (this.ws && (this.ws.readyState === WS_READY_CONNECTING || this.ws.readyState === WS_READY_OPEN)) {
            return
        }
        this.openSocket()
    }

    /** Stop reconnecting and close the socket (keeps core state/listeners). */
    disconnect(): void {
        this.wantConnected = false
        this.clearReconnectTimer()
        this.closeSocket()
        if (!this.disposed) this.setConnectionState('disconnected')
    }

    /** Stop all timers/sockets/listeners and free the wasm handle. Idempotent. */
    dispose(): void {
        if (this.disposed) return
        this.disposed = true
        this.wantConnected = false
        this.clearReconnectTimer()
        this.closeSocket()
        if (this.onDocumentVisibility && typeof document !== 'undefined') {
            document.removeEventListener('visibilitychange', this.onDocumentVisibility)
        }
        this.stateListeners.clear()
        this.connectionListeners.clear()
        this.berryEventListeners.clear()
        this.resyncQueued.clear()
        this.queuedResyncReasons.clear()
        for (const promise of this.resyncPromises.values()) {
            void promise.catch(() => { /* ignore */ })
        }
        this.resyncPromises.clear()
        this.resyncInFlight.clear()
        this.snapshottedSessions.clear()
        this.bufferingSessions.clear()
        this.frameBuffers.clear()
        const loaded = this.loadedCore
        this.loadedCore = null
        this.initPromise = null
        if (loaded) {
            try {
                loaded.core.clearListener?.()
            } catch {
                /* ignore */
            }
            try {
                loaded.dispose?.()
            } catch {
                /* ignore */
            }
        }
        this.linkState = 'disconnected'
    }

    // -----------------------------------------------------------------------
    // Diagnostics
    // -----------------------------------------------------------------------

    get connectionState(): BridgeConnectionState {
        return this.linkState
    }

    /** Sanitized connection diagnostics — never includes the token. */
    getConnectionInfo(): BridgeConnectionInfo {
        return {
            state: this.linkState,
            hubBaseUrl: this.hubOrigin,
            wsUrl: deriveClientWsUrl(this.hubOrigin),
            hasToken: this.token.length > 0,
            hubVersion: this.hubVersion,
            protocolVersion: this.protocolVersion,
            apiVersion: this.apiVersion,
            reconnectAttempt: this.reconnectAttempt,
            resyncCount: this.resyncCount,
            lastError: this.lastError
        }
    }

    onStateChange(listener: StateChangeListener): () => void {
        this.stateListeners.add(listener)
        return () => {
            this.stateListeners.delete(listener)
        }
    }

    onConnectionChange(listener: ConnectionChangeListener): () => void {
        this.connectionListeners.add(listener)
        return () => {
            this.connectionListeners.delete(listener)
        }
    }

    /**
     * Subscribe to live `hub.event` payloads (not snapshot `recentEvents`).
     * W1.5's `events.ts` maps these raw BerryEvents to legacy `SyncEvent`s.
     */
    onBerryEvent(listener: BerryEventListener): () => void {
        this.berryEventListeners.add(listener)
        return () => {
            this.berryEventListeners.delete(listener)
        }
    }

    /**
     * Told, a moment after they happen, which sessions changed in a way a
     * list's row shows (the hub's `hub.sessions.changed`); it is then for the
     * listener to read their rows again. The first listener makes the bridge
     * subscribe to the notices of `namespace` (its own namespace when null;
     * every namespace for an administrator), again on every reconnect; the
     * last one's leaving unsubscribes. A hub without the notices stays silent,
     * and [sessionsNotices] stays false.
     */
    /**
     * Told which bots changed in a way their lists show (the hub's
     * `hub.bots.changed`): the bot's row and counts, and the items of its
     * ledger that moved. The notices ride the list scope's subscription (see
     * [onSessionsChanged]), so a listener has no subscription of its own; a
     * hub without them stays silent.
     */
    onBotsChanged(listener: BotsChangedListener): () => void {
        this.botsChangedListeners.add(listener)
        return () => {
            this.botsChangedListeners.delete(listener)
        }
    }

    onSessionsChanged(listener: SessionsChangedListener, namespace?: string | null): () => void {
        this.sessionsChangedListeners.add(listener)
        this.listWants += 1
        this.listWantedNamespace = namespace ?? null
        if (this.listWants === 1) this.sendScopeSubscribe()
        return () => {
            this.sessionsChangedListeners.delete(listener)
            this.listWants -= 1
            if (this.listWants > 0) return
            this.listScopeAcked = false
            if (this.ws && this.wsWelcomed && this.ws.readyState === WS_READY_OPEN) {
                this.sendFrame({ method: 'client.unsubscribe', params: { scope: 'namespace' } })
            }
        }
    }

    /** Whether the hub acknowledged the list-change subscription on the current connection. */
    get sessionsNotices(): boolean {
        return this.listScopeAcked
    }

    // A notification and not a request: a hub that knows no scopes answers
    // nothing, where a request would be answered with an error the page shows.
    private sendScopeSubscribe(): void {
        if (!this.ws || !this.wsWelcomed || this.ws.readyState !== WS_READY_OPEN) return
        this.listScopeAcked = false
        const params: Record<string, unknown> = { scope: 'namespace' }
        if (this.listWantedNamespace) params.namespace = this.listWantedNamespace
        this.sendFrame({ method: 'client.subscribe', params })
    }

    /**
     * Whether the page is on screen. The hub sends no Web Push for what a
     * page on screen is told itself, so this is told on every connection
     * (`client.visibility`) and again whenever it changes. The old Web's
     * `POST /api/visibility` comes here too.
     */
    setVisibility(visible: boolean): void {
        this.pageVisible = visible
        this.tellVisibility()
    }

    // The page's own visibility is the page's to tell: read when it first
    // connects, and again whenever it changes.
    private watchDocumentVisibility(): void {
        if (this.onDocumentVisibility) return
        if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return
        this.pageVisible = document.visibilityState === 'visible'
        this.onDocumentVisibility = () => {
            const visible = document.visibilityState === 'visible'
            this.setVisibility(visible)
            if (!visible) {
                // Do not keep knocking on the hub from a page nobody is looking at.
                this.clearReconnectTimer()
                return
            }
            if (this.wantConnected && !this.disposed && !this.ws) {
                // Back on screen: reconnect now instead of waiting out the backoff.
                this.clearReconnectTimer()
                this.reconnectAttempt = 0
                this.openSocket()
            }
        }
        document.addEventListener('visibilitychange', this.onDocumentVisibility)
    }

    private tellVisibility(): void {
        if (this.pageVisible === null || this.visibilityTold === this.pageVisible) return
        if (!this.ws || !this.wsWelcomed || this.ws.readyState !== WS_READY_OPEN) return
        // A notification and not a request: a hub that knows no visibility
        // answers nothing, where a request would be answered with an error.
        this.sendFrame({ method: 'client.visibility', params: { visible: this.pageVisible } })
        this.visibilityTold = this.pageVisible
    }

    // -----------------------------------------------------------------------
    // Sessions: list / snapshot / open / close / view
    // -----------------------------------------------------------------------

    async listSessions(options: CoreListSessionsOptions = {}): Promise<CoreListSessionsResult> {
        this.assertUsable()
        const raw = await this.rest.listSessions({
            limit: options.limit,
            namespace: options.namespace,
            archived: options.archived,
            pinned: options.pinned,
            signal: options.signal
        })
        return this.rememberSessionList(raw)
    }

    /**
     * The session list as a conditional read: an unchanged list (hub `304`)
     * comes back `notModified` with its ETag and leaves the cached DTOs alone;
     * a `200` updates the DTO cache exactly like [`listSessions`].
     */
    async listSessionsConditional(
        options: CoreListSessionsOptions & { ifNoneMatch?: string } = {}
    ): Promise<CoreListSessionsConditionalResult> {
        this.assertUsable()
        const out = await this.rest.listSessionsConditional({
            limit: options.limit,
            namespace: options.namespace,
            archived: options.archived,
            pinned: options.pinned,
            signal: options.signal,
            ifNoneMatch: options.ifNoneMatch
        })
        if (out.status === 304) {
            return { notModified: true, etag: out.etag, result: null }
        }
        return { notModified: false, etag: out.etag, result: this.rememberSessionList(out.data) }
    }

    private rememberSessionList(raw: unknown): CoreListSessionsResult {
        if (!isRecord(raw) || !Array.isArray(raw.sessions)) {
            throw new CoreBridgeError('Invalid sessions response: missing sessions array', {
                status: 502,
                code: 'invalid_sessions_response'
            })
        }
        const sessions: SessionListItem[] = []
        for (const item of raw.sessions) {
            if (!isRecord(item)) continue
            sessions.push(projectSessionListItem(item))
            const dto = normalizeSessionDto(item)
            if (dto.id) this.sessionDtos.set(dto.id, this.withTranscriptSeq(this.withPageOnlyMetadata(dto)))
        }
        const nextCursor = typeof raw.nextCursor === 'string' && raw.nextCursor.length > 0 ? raw.nextCursor : null
        return { sessions, nextCursor }
    }

    /**
     * A row of the list leaves out what only the session's own reads carry
     * (`PAGE_ONLY_METADATA_KEYS`: the page reads them, a list reading them for
     * every row was most of its bytes). What the session's last own read — its
     * detail or its snapshot — said of them is kept, so a record projected from
     * the cache for a page that is open does not lose them.
     */
    private withPageOnlyMetadata(dto: NormalizedSessionDto): NormalizedSessionDto {
        const held = this.sessionDtos.get(dto.id)?.metadata
        if (!dto.metadata || !held) return dto
        for (const key of PAGE_ONLY_METADATA_KEYS) {
            if (dto.metadata[key] === undefined && held[key] !== undefined) dto.metadata[key] = held[key]
        }
        return dto
    }

    async loadSnapshot(sessionId: string, options: CoreSnapshotLoadOptions = {}): Promise<CoreSnapshotLoadResult> {
        this.assertUsable()
        return await this.loadSnapshotInternal(sessionId, options)
    }

    /**
     * Resolves to whether the session's view has been loaded from a snapshot.
     *
     * The view's own rows — the tool cards of its recent events, the current
     * usage, the open error — are published to the old message window as the
     * snapshot applies. A caller about to publish the session's first page
     * joins the load in flight here, so that its rows and those land as one
     * publication: a page answered first is painted first, and the tail then
     * changes under the reader a moment later.
     *
     * Only a load already in flight is joined, for at most `timeoutMs`. It
     * never starts one: the core that applies a snapshot loads first on a cold
     * page, and on a slow line a first page that waited for it (it used to ask
     * for one and wait four seconds) left the chat blank that long while its
     * rows were already in hand. The caller then goes on without it, exactly
     * as it did before, and the view's rows join the window as they arrive.
     */
    async whenSnapshotApplied(sessionId: string, timeoutMs = 400): Promise<boolean> {
        if (this.snapshottedSessions.has(sessionId)) return true
        const inFlight = this.snapshotLoads.get(sessionId)
        if (!inFlight) return false
        let timer: ReturnType<typeof setTimeout> | undefined
        const bounded = new Promise<false>((resolve) => {
            timer = setTimeout(() => resolve(false), timeoutMs)
        })
        try {
            await Promise.race([inFlight.then(() => true, () => false), bounded])
        } finally {
            if (timer !== undefined) clearTimeout(timer)
        }
        return this.snapshottedSessions.has(sessionId)
    }

    async openSession(sessionId: string, options: CoreOpenSessionOptions = {}): Promise<CoreSessionViewModel | null> {
        this.assertUsable()
        this.assertSessionId(sessionId)
        let subscribeOverride: EventCursor | null = null
        if (options.afterEpoch !== undefined || options.afterSeq !== undefined) {
            const epoch = finiteNumber(options.afterEpoch)
            const seq = finiteNumber(options.afterSeq)
            if (epoch === null || seq === null) {
                throw new CoreBridgeError('afterEpoch and afterSeq must both be finite numbers', { code: 'invalid_argument' })
            }
            subscribeOverride = { epoch, seq }
        }

        await this.loadSnapshotInternal(sessionId, { signal: options.signal })
        this.openSessions.add(sessionId)
        this.activeSessionId = sessionId
        if (subscribeOverride) this.subscribeOverrides.set(sessionId, subscribeOverride)

        const subscribeCursor = subscribeOverride ?? this.cursors.get(sessionId) ?? null
        if (this.ws && this.wsWelcomed && this.ws.readyState === WS_READY_OPEN) {
            this.subscribeOverrides.delete(sessionId)
            this.sendSubscribe(sessionId, subscribeCursor)
        } else {
            await this.connect()
        }
        return this.view(sessionId)
    }

    /** Unsubscribe one session (or every open session when omitted). */
    closeSession(sessionId?: string): void {
        if (this.disposed) return
        if (sessionId === undefined) {
            for (const sid of [...this.openSessions]) this.closeOneSession(sid)
            this.activeSessionId = null
            return
        }
        this.closeOneSession(sessionId)
        if (this.activeSessionId === sessionId) {
            const remaining = [...this.openSessions]
            this.activeSessionId = remaining.length > 0 ? remaining[remaining.length - 1] : null
        }
    }

    /**
     * Cached `SessionDto` for a session (from `listSessions` or the latest
     * snapshot), or null when never seen. Returns a shallow copy so callers
     * cannot mutate the bridge's cache. Needed to project `SessionSummary`
     * for sessions that are not open yet (`view()` needs a wasm SessionView).
     */
    getSessionDto(sessionId: string): NormalizedSessionDto | null {
        const dto = this.sessionDtos.get(sessionId)
        return dto ? { ...dto } : null
    }

    /** First/last observed tool.* event timestamps for a session (copy). */
    toolTimings(sessionId: string): Map<string, ToolEventTiming> {
        const source = this.toolTimingsBySession.get(sessionId)
        const out = new Map<string, ToolEventTiming>()
        if (source) for (const [callId, timing] of source) out.set(callId, { ...timing })
        return out
    }

    /** Shallow copies of every SessionDto cached from list / detail / snapshot reads. */
    cachedSessionDtos(): NormalizedSessionDto[] {
        const out: NormalizedSessionDto[] = []
        for (const dto of this.sessionDtos.values()) out.push({ ...dto })
        return out
    }

    /** Stamp a cached DTO with the transcript position the bridge has seen in the DTO's epoch. */
    private withTranscriptSeq(dto: NormalizedSessionDto): NormalizedSessionDto {
        // The hub states the transcript watermark of the session's current
        // epoch (`transcriptSeq`); the bridge's own latest sighting from live
        // events may be newer still. Never overwrite the hub's value with null.
        const seen = transcriptSeqIn(this, dto.id, dto.epoch)
        const stated = typeof dto.transcriptSeq === 'number' && Number.isFinite(dto.transcriptSeq) ? dto.transcriptSeq : null
        if (seen !== null && stated !== null) dto.transcriptSeq = Math.max(stated, seen)
        else if (seen !== null) dto.transcriptSeq = seen
        return dto
    }

    /**
     * Refresh the cached SessionDto from a REST read (list/detail/snapshot).
     * Caller-scoped read fields absent on the new DTO (`null`) keep the values
     * cached from an earlier list/detail response instead of resetting them.
     */
    rememberSessionDto(raw: unknown): NormalizedSessionDto | null {
        if (!isRecord(raw)) return null
        const dto = normalizeSessionDto(raw)
        if (!dto.id) return null
        const previous = this.sessionDtos.get(dto.id)
        if (previous) {
            if (dto.unreadCount === null && previous.unreadCount !== null) dto.unreadCount = previous.unreadCount
            if (dto.lastReadSeq === null && previous.lastReadSeq !== null) dto.lastReadSeq = previous.lastReadSeq
            if (raw.title === undefined && dto.title === null && previous.title !== null) dto.title = previous.title
            if (raw.titleLocked === undefined && previous.titleLocked) dto.titleLocked = true
            if (raw.pinned === undefined && previous.pinned) dto.pinned = true
            if (raw.status === undefined && dto.status === null && previous.status !== null) dto.status = previous.status
        }
        this.sessionDtos.set(dto.id, this.withTranscriptSeq(dto))
        return { ...dto }
    }

    /** Patch a cached SessionDto in place (e.g. `session.title.changed` before the next REST read). */
    patchSessionDto(sessionId: string, patch: Record<string, unknown>): NormalizedSessionDto | null {
        const previous = this.sessionDtos.get(sessionId)
        if (!previous) return null
        const merged = normalizeSessionDto({ ...previous, ...patch })
        if (!merged.id) merged.id = sessionId
        if (patch.unreadCount === undefined) merged.unreadCount = previous.unreadCount
        if (patch.lastReadSeq === undefined) merged.lastReadSeq = previous.lastReadSeq
        if (patch.updatedAt === undefined) merged.updatedAt = previous.updatedAt
        if (patch.lastSeq === undefined) merged.lastSeq = previous.lastSeq
        if (patch.epoch === undefined) merged.epoch = previous.epoch
        if (patch.createdAt === undefined) merged.createdAt = previous.createdAt
        this.sessionDtos.set(sessionId, this.withTranscriptSeq(merged))
        return { ...merged }
    }

    /** Project the current wasm `SessionView` (+ cached SessionDto) to legacy models. */
    view(sessionId: string): CoreSessionViewModel | null {
        if (this.disposed || !this.loadedCore) return null
        const rawJson = this.readViewJson(sessionId)
        if (!rawJson) return null
        let parsed: unknown
        try {
            parsed = JSON.parse(rawJson)
        } catch (error) {
            this.lastError = this.redact(`Invalid session view JSON for ${sessionId}: ${errorMessage(error)}`)
            this.emitConnectionChange()
            return null
        }
        if (!isRecord(parsed)) return null
        return projectSessionView(parsed, this.sessionDtos.get(sessionId) ?? null, this.projectionContextFor(sessionId))
    }

    /**
     * Manually/resync-triggered full snapshot reload for a session:
     * reset core → fetch snapshot → replay events → overlay state → update
     * cursor → re-subscribe with the new cursor. Coalesces when already in
     * flight (queues one follow-up resync).
     */
    async resyncSession(sessionId?: string, reason: string = 'manual_resync'): Promise<void> {
        if (this.disposed) return
        const target = sessionId ?? this.activeSessionId ?? null
        if (!target) return
        if (this.resyncInFlight.has(target)) {
            this.resyncQueued.add(target)
            this.queuedResyncReasons.set(target, reason)
            const inFlight = this.resyncPromises.get(target)
            if (inFlight) await inFlight.catch(() => { /* handled by caller below */ })
            return
        }
        const run = (async () => {
            this.resyncInFlight.add(target)
            this.resyncCount += 1
            try {
                await this.loadSnapshotInternal(target, { resetReason: reason })
                if (this.openSessions.has(target) && this.wsWelcomed) {
                    this.sendSubscribe(target, this.cursors.get(target) ?? null)
                }
                this.lastError = null
                this.emitConnectionChange()
            } catch (error) {
                this.lastError = this.redact(`Resync failed (${reason}): ${errorMessage(error)}`)
                this.emitConnectionChange()
                throw error
            } finally {
                this.resyncInFlight.delete(target)
                this.resyncPromises.delete(target)
                if (this.resyncQueued.has(target)) {
                    this.resyncQueued.delete(target)
                    const nextReason = this.queuedResyncReasons.get(target) ?? reason
                    this.queuedResyncReasons.delete(target)
                    if (!this.disposed) {
                        void this.resyncSession(target, nextReason).catch(() => { /* internal trigger */ })
                    }
                }
            }
        })()
        this.resyncPromises.set(target, run)
        return run
    }

    // -----------------------------------------------------------------------
    // Commands (new protocol REST / WS)
    // -----------------------------------------------------------------------

    async sendPrompt(sessionId: string, prompt: string, clientMessageId?: string, options: CorePromptOptions = {}): Promise<CoreCommandResponse> {
        this.assertUsable()
        this.assertSessionId(sessionId)
        if (typeof prompt !== 'string') {
            throw new CoreBridgeError('prompt must be a string', { code: 'invalid_argument' })
        }
        const body: {
            prompt: string
            clientMessageId?: string
            commandId?: string
            attachments?: Array<{ fileId: string; filename?: string; mime?: string; size?: number }>
        } = { prompt }
        if (typeof clientMessageId === 'string' && clientMessageId.length > 0) {
            body.clientMessageId = clientMessageId
        }
        if (typeof options.commandId === 'string' && options.commandId.length > 0) {
            body.commandId = options.commandId
        }
        if (Array.isArray(options.attachments) && options.attachments.length > 0) {
            body.attachments = options.attachments
        }
        const result = normalizeCommandResponse(await this.rest.prompt(sessionId, body))
        // Optimistically seat the local user row in core (deduped by the same
        // clientMessageId the hub echoes on `prompt.queued`). Only safe once a
        // snapshot has seeded epoch/cursor for the session.
        const core = this.loadedCore?.core
        if (typeof core?.appendLocalUserMessage === 'function' && this.readViewJson(sessionId) !== null) {
            try {
                const raw = this.invokeCore('appendLocalUserMessage', (handle) => handle.appendLocalUserMessage!(sessionId, prompt, clientMessageId ?? null))
                const userChanges = parseStateChanges(raw)
                if (userChanges.length > 0) this.emitStateChanges(userChanges)
            } catch {
                /* optimistic row is best effort — never fail a sent prompt */
            }
        }
        return result
    }

    async cancel(sessionId: string, reason?: string): Promise<CoreCommandResponse> {
        this.assertUsable()
        this.assertSessionId(sessionId)
        const body: { reason?: string } = {}
        if (typeof reason === 'string' && reason.length > 0) body.reason = reason
        return normalizeCommandResponse(await this.rest.cancel(sessionId, body))
    }

    async respondPermission(
        sessionId: string,
        requestId: string,
        optionId?: string | null,
        options: CoreRespondPermissionOptions = {}
    ): Promise<CoreCommandResponse> {
        this.assertUsable()
        this.assertSessionId(sessionId)
        this.assertRequestId(requestId)
        const body: { optionId?: string | null; payload?: unknown; commandId?: string } = {}
        if (optionId !== undefined) body.optionId = optionId
        if (options.payload !== undefined) body.payload = options.payload
        if (typeof options.commandId === 'string' && options.commandId.length > 0) body.commandId = options.commandId
        return normalizeCommandResponse(await this.rest.respondPermission(sessionId, requestId, body))
    }

    async respondQuestion(
        sessionId: string,
        requestId: string,
        answers?: unknown,
        options: CoreRespondQuestionOptions = {}
    ): Promise<CoreCommandResponse> {
        this.assertUsable()
        this.assertSessionId(sessionId)
        this.assertRequestId(requestId)
        // `answers: null` (omitted/undefined) declines; never send `{}` for a decline.
        const body: { answers: unknown; commandId?: string } = { answers: answers === undefined ? null : answers }
        if (typeof options.commandId === 'string' && options.commandId.length > 0) body.commandId = options.commandId
        return normalizeCommandResponse(await this.rest.respondQuestion(sessionId, requestId, body))
    }

    /** Send `client.ping` over the open WS. Returns false when the socket is not open. */
    ping(): boolean {
        if (this.disposed || !this.ws || this.ws.readyState !== WS_READY_OPEN) return false
        return this.sendFrame({ id: this.nextFrameId('ping'), method: 'client.ping', params: {} })
    }

    // -----------------------------------------------------------------------
    // Init / wasm handle
    // -----------------------------------------------------------------------

    private assertUsable(): void {
        if (this.disposed) {
            throw new CoreBridgeError('Bridge is disposed', { code: 'disposed' })
        }
    }

    private assertSessionId(sessionId: string): void {
        if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
            throw new CoreBridgeError('sessionId must be a non-empty string', { code: 'invalid_argument' })
        }
    }

    private assertRequestId(requestId: string): void {
        if (typeof requestId !== 'string' || requestId.trim().length === 0) {
            throw new CoreBridgeError('requestId must be a non-empty string', { code: 'invalid_argument' })
        }
    }

    private async ensureInit(): Promise<void> {
        if (this.loadedCore) return
        if (this.initPromise) return await this.initPromise
        this.initPromise = (async () => {
            try {
                const loaded = await this.loadCore()
                if (!loaded || !loaded.core) {
                    throw new CoreBridgeError('Core loader returned no handle', { code: 'core_load_failed' })
                }
                if (this.disposed) {
                    try {
                        loaded.dispose?.()
                    } catch {
                        /* ignore */
                    }
                    throw new CoreBridgeError('Bridge is disposed', { code: 'disposed' })
                }
                this.loadedCore = loaded
                this.registerCoreListener(loaded.core)
            } catch (error) {
                this.initPromise = null
                if (isCoreBridgeError(error)) throw error
                throw new CoreBridgeError(`Failed to initialise Berry Core: ${this.redact(errorMessage(error))}`, {
                    code: 'core_load_failed',
                    cause: error
                })
            }
        })()
        return await this.initPromise
    }

    private registerCoreListener(core: CoreHandle): void {
        if (typeof core.setListener !== 'function') return
        core.setListener((kind: string, payloadJson: string) => {
            if (kind !== 'state_changes') return
            // Calls made through this bridge already emit their returned
            // changes; the wasm listener fires synchronously during the same
            // call and would duplicate them. Only out-of-band notifications
            // are forwarded (deferred to a microtask so subscribers can never
            // re-enter the wasm object while it is borrowed).
            if (this.inCoreCall > 0) return
            const changes = parseStateChanges(payloadJson)
            if (changes.length === 0) return
            queueMicrotask(() => {
                if (this.disposed) return
                this.emitStateChanges(changes)
            })
        })
    }

    private invokeCore<T>(label: string, fn: (core: CoreHandle) => T): T {
        const core = this.loadedCore?.core
        if (!core) {
            throw new CoreBridgeError('Berry Core is not initialised', { code: 'core_not_initialized' })
        }
        this.inCoreCall += 1
        try {
            return fn(core)
        } catch (error) {
            if (isCoreBridgeError(error)) throw error
            throw new CoreBridgeError(`Berry Core ${label} failed: ${this.redact(errorMessage(error))}`, {
                status: 502,
                code: 'core_error',
                cause: error
            })
        } finally {
            this.inCoreCall -= 1
        }
    }

    private readViewJson(sessionId: string): string | null {
        if (!this.loadedCore) return null
        const raw = this.invokeCore('sessionViewJson', (core) => core.sessionViewJson(sessionId))
        if (typeof raw !== 'string' || raw.length === 0 || raw === 'null') return null
        return raw
    }

    // -----------------------------------------------------------------------
    // Snapshot loading (fixed order)
    // -----------------------------------------------------------------------

    private loadSnapshotInternal(sessionId: string, options: CoreSnapshotLoadOptions = {}): Promise<CoreSnapshotLoadResult> {
        const existing = this.snapshotLoads.get(sessionId)
        if (existing) return existing
        const load = this.performSnapshotLoad(sessionId, options).finally(() => {
            if (this.snapshotLoads.get(sessionId) === load) this.snapshotLoads.delete(sessionId)
        })
        this.snapshotLoads.set(sessionId, load)
        return load
    }

    private async performSnapshotLoad(sessionId: string, options: CoreSnapshotLoadOptions = {}): Promise<CoreSnapshotLoadResult> {
        this.assertSessionId(sessionId)
        await this.ensureInit()
        if (this.disposed) throw new CoreBridgeError('Bridge is disposed', { code: 'disposed' })

        this.bufferingSessions.add(sessionId)
        let loaded = false
        try {
            const nowMs = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now())
            const snapshotStartedAt = nowMs()
            const snap = await this.rest.getSnapshot(sessionId, { limit: options.limit ?? this.snapshotEventLimit, signal: options.signal })
            const snapshotFetchedAt = nowMs()
            if (this.disposed) throw new CoreBridgeError('Bridge is disposed', { code: 'disposed' })
            if (!isRecord(snap) || !isRecord(snap.session)) {
                throw new CoreBridgeError('Invalid snapshot response: missing session', {
                    status: 502,
                    code: 'invalid_snapshot_response'
                })
            }
            // The REST snapshot must describe the session we asked for; never
            // splice another session's events/state into this session's view.
            const snapshotSessionId = nonEmptyString(snap.session.id)
            if (!snapshotSessionId || snapshotSessionId !== sessionId) {
                throw new CoreBridgeError('Invalid snapshot response: session.id does not match the requested session', {
                    status: 502,
                    code: 'invalid_snapshot_response'
                })
            }
            const cursor = normalizeCursor(snap.cursor)
            if (!cursor) {
                throw new CoreBridgeError('Invalid snapshot response: missing or invalid cursor', {
                    status: 502,
                    code: 'invalid_snapshot_response'
                })
            }
            if (snap.recentEvents !== undefined && !Array.isArray(snap.recentEvents)) {
                throw new CoreBridgeError('Invalid snapshot response: recentEvents must be an array', {
                    status: 502,
                    code: 'invalid_snapshot_response'
                })
            }
            const recentEvents: unknown[] = Array.isArray(snap.recentEvents) ? snap.recentEvents : []
            for (let i = 0; i < recentEvents.length; i += 1) {
                if (!isRecord(recentEvents[i])) {
                    throw new CoreBridgeError(`Invalid snapshot response: recentEvents[${i}] is not an object`, {
                        status: 502,
                        code: 'invalid_snapshot_response'
                    })
                }
            }
            const state = isRecord(snap.state) ? snap.state : null

            // Scan resolved permission/question events + record tool event
            // timestamps BEFORE applying (these logs are independent of wasm
            // state and feed projections / synthetic tool-card history). The
            // tool timings describe this snapshot's window: the synthetic
            // history replays only the tools in it.
            this.toolTimingsBySession.delete(sessionId)
            for (const event of recentEvents) this.scanBerryEvent(event)
            const snapshotScannedAt = nowMs()

            const snapshotJson = JSON.stringify(snap)
            const stringifyMs = Math.round(nowMs() - snapshotScannedAt)
            let changes: StateChange[]
            const core = this.loadedCore?.core
            const applyStartedAt = nowMs()
            if (core && typeof core.applyRemoteSnapshotJson === 'function') {
                // W1.6: atomically reset + replay recentEvents + state overlay
                // + seat title/cursor/epoch/lastSeq (the wasm export mirrors
                // native `sync_from_snapshot`; older hubs that omit `state`
                // are handled inside the export from the session DTO).
                changes = parseStateChanges(
                    this.invokeCore('applyRemoteSnapshotJson', (handle) =>
                        handle.applyRemoteSnapshotJson!(sessionId, snapshotJson))
                )
            } else {
                // Fallback for older cores / test doubles lacking the atomic
                // export: reset → events → state overlay (preserves the W1.5
                // behaviour and title/cursor seating done by this host).
                if (this.readViewJson(sessionId) !== null) {
                    this.invokeCore('resetSessionForResync', (handle) =>
                        handle.resetSessionForResync(sessionId, options.resetReason ?? 'load_snapshot'))
                }
                changes = []
                for (const event of recentEvents) {
                    const eventJson = JSON.stringify(event)
                    const eventChanges = this.invokeCore('applyEventJson', (handle) => parseStateChanges(handle.applyEventJson(eventJson)))
                    changes.push(...eventChanges)
                }
                if (state) {
                    const stateJson = JSON.stringify(state)
                    const stateChanges = this.invokeCore('applySnapshotStateJson', (handle) => parseStateChanges(handle.applySnapshotStateJson(sessionId, stateJson)))
                    changes.push(...stateChanges)
                }
            }
            const applyMs = Math.round(nowMs() - applyStartedAt)
            recordSlowOperation('snapshot_apply', applyStartedAt, {
                bytes: snapshotJson.length,
                events: recentEvents.length,
            })

            // The snapshot's recentEvents are transcript history too: remember where
            // the transcript last changed so a read-through page keeps the session
            // read when status-only events (a turn ending, a prompt settling) follow.
            noteTranscriptEventsFromSnapshot(this, sessionId, recentEvents)
            // The snapshot export begins by resetting the session (reporting a
            // `needs_resync` / `stream_desync` for that reset and for any stream
            // window that started mid-stream) and ends by seating the cursor and
            // clear of that flag. Those internal signals must not look like a live
            // gap to subscribers: they would ask the old window to invalidate
            // itself on every snapshot.
            const settledChanges = changes.filter((change) => {
                if (!isRecord(change)) return true
                return change.type !== 'needs_resync' && change.type !== 'stream_desync'
            })
            const normalizedDto = normalizeSessionDto(snap.session)
            // `GET /api/v1/sessions/{id}/snapshot` returns `session.to_dto()`
            // WITHOUT the caller-scoped read fields that `GET /sessions` and
            // `GET /sessions/{id}` decorate (`unreadCount` / `lastReadSeq` are
            // null there — rust/crates/berry-store/src/models.rs, http.rs
            // get_snapshot). Keep the values cached from an earlier list/detail
            // response instead of resetting the legacy readState to zero.
            const previousDto = this.sessionDtos.get(sessionId)
            if (previousDto) {
                if (normalizedDto.unreadCount === null && previousDto.unreadCount !== null) {
                    normalizedDto.unreadCount = previousDto.unreadCount
                }
                if (normalizedDto.lastReadSeq === null && previousDto.lastReadSeq !== null) {
                    normalizedDto.lastReadSeq = previousDto.lastReadSeq
                }
            }
            this.sessionDtos.set(sessionId, this.withTranscriptSeq(normalizedDto))
            this.cursors.set(sessionId, cursor)
            this.snapshottedSessions.add(sessionId)
            loaded = true
            const emitStartedAt = nowMs()
            this.emitStateChanges(settledChanges)
            recordSlowOperation('snapshot_load', snapshotStartedAt, {
                fetch_ms: Math.round(snapshotFetchedAt - snapshotStartedAt),
                scan_ms: Math.round(snapshotScannedAt - snapshotFetchedAt),
                stringify_ms: stringifyMs,
                apply_ms: applyMs,
                emit_ms: Math.round(nowMs() - emitStartedAt),
                bytes: snapshotJson.length,
                events: recentEvents.length,
                changes: settledChanges.length,
            })
            return {
                session: normalizedDto,
                cursor,
                recentEvents,
                state,
                changes: settledChanges
            }
        } catch (error) {
            if (isCoreBridgeError(error)) throw error
            throw new CoreBridgeError(`Snapshot load failed for ${sessionId}: ${this.redact(errorMessage(error))}`, {
                status: 0,
                code: 'snapshot_load_failed',
                cause: error
            })
        } finally {
            this.bufferingSessions.delete(sessionId)
            if (loaded) this.flushBufferedFrames(sessionId)
            else this.frameBuffers.delete(sessionId)
        }
    }

    // -----------------------------------------------------------------------
    // WebSocket lifecycle
    // -----------------------------------------------------------------------

    private openSocket(): void {
        if (this.disposed || !this.wantConnected) return
        this.clearReconnectTimer()
        const generation = ++this.generation
        this.wsWelcomed = false
        this.listScopeAcked = false
        this.visibilityTold = null
        this.pendingHelloId = null

        let socket: WebSocketLike
        try {
            const wsUrl = deriveClientWsUrl(this.hubOrigin, this.token)
            socket = this.webSocketFactory(wsUrl)
        } catch (error) {
            this.lastError = this.redact(`WebSocket connection failed: ${errorMessage(error)}`)
            this.setConnectionState('error')
            this.scheduleReconnect()
            return
        }
        this.ws = socket
        this.setConnectionState(this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting')

        socket.onopen = () => {
            if (generation !== this.generation || this.disposed) return
            this.sendHello()
        }
        socket.onmessage = (event) => {
            if (generation !== this.generation || this.disposed) return
            const data = event && typeof event === 'object' ? (event as { data?: unknown }).data : undefined
            if (typeof data !== 'string') return
            this.handleFrame(data)
        }
        socket.onerror = () => {
            if (generation !== this.generation || this.disposed) return
            this.lastError = 'WebSocket connection error (invalid token or hub unreachable)'
            this.emitConnectionChange()
        }
        socket.onclose = (event) => {
            if (generation !== this.generation || this.disposed) return
            const wasWelcomed = this.wsWelcomed
            if (this.ws === socket) this.ws = null
            this.wsWelcomed = false
            this.listScopeAcked = false
            this.visibilityTold = null
            this.pendingHelloId = null
            if (!this.wantConnected) {
                this.setConnectionState('disconnected')
                return
            }
            this.lastError = this.redact(`WebSocket closed (${describeClose(event)})`)
            this.setConnectionState('reconnecting')
            recordWebDiagnostic('ws_close', 1, {
                was_welcomed: wasWelcomed,
                attempt: this.reconnectAttempt,
                hidden: typeof document !== 'undefined' && document.visibilityState === 'hidden'
            })
            this.scheduleReconnect()
        }
    }

    private closeSocket(): void {
        this.generation += 1
        const socket = this.ws
        this.ws = null
        this.wsWelcomed = false
        this.pendingHelloId = null
        if (!socket) return
        try {
            socket.onopen = null
            socket.onmessage = null
            socket.onerror = null
            socket.onclose = null
            socket.close()
        } catch {
            /* ignore */
        }
    }

    private clearReconnectTimer(): void {
        if (this.reconnectTimer !== null) {
            clearTimeout(this.reconnectTimer)
            this.reconnectTimer = null
        }
    }

    private scheduleReconnect(): void {
        if (!this.wantConnected || this.disposed) return
        if (this.reconnectTimer !== null) return
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
            // A hidden page reconnects on the visibility handler when it returns.
            recordWebDiagnostic('ws_reconnect_deferred', 1, { attempt: this.reconnectAttempt })
            return
        }
        const attempt = this.reconnectAttempt
        const delay = computeReconnectDelay(attempt, this.reconnectOptions)
        this.reconnectAttempt = attempt + 1
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null
            if (!this.wantConnected || this.disposed) return
            this.openSocket()
        }, delay)
    }

    private sendHello(): void {
        const loaded = this.loadedCore
        if (!loaded || !this.ws) return
        const id = this.nextFrameId('hello')
        this.pendingHelloId = id
        this.sendFrame({
            id,
            method: 'client.hello',
            params: {
                protocolVersion: loaded.protocolVersion,
                apiVersion: loaded.apiVersion,
                // `HubHello.clientKind` is documented as `client | runner`
                // (protocol-v1.md §2/§5.2, rust/crates/berry-protocol/src/protocol.rs).
                clientKind: 'client',
                clientVersion: CORE_BRIDGE_CLIENT_VERSION,
                capabilities: {
                    agents: true,
                    streaming: true,
                    goal: true,
                    workflow: true,
                    background: true
                }
            }
        })
    }

    private sendFrame(frame: unknown): boolean {
        const socket = this.ws
        if (!socket || socket.readyState !== WS_READY_OPEN) return false
        try {
            socket.send(JSON.stringify(frame))
            return true
        } catch (error) {
            this.lastError = this.redact(`WebSocket send failed: ${errorMessage(error)}`)
            this.emitConnectionChange()
            return false
        }
    }

    private sendSubscribe(sessionId: string, cursor: EventCursor | null): boolean {
        const params: ClientSubscribeParams = buildSubscribeParams(sessionId, cursor)
        return this.sendFrame({
            id: this.nextFrameId('sub'),
            method: 'client.subscribe',
            params
        })
    }

    private sendUnsubscribe(sessionId: string): boolean {
        return this.sendFrame({
            id: this.nextFrameId('unsub'),
            method: 'client.unsubscribe',
            params: { sessionId }
        })
    }

    private nextFrameId(prefix: string): string {
        this.frameIdCounter += 1
        return `${prefix}-${this.frameIdCounter}`
    }

    private setConnectionState(state: BridgeConnectionState): void {
        this.linkState = state
        this.emitConnectionChange()
    }

    private emitConnectionChange(): void {
        if (this.disposed) return
        const info = this.getConnectionInfo()
        for (const listener of [...this.connectionListeners]) {
            try {
                listener(info)
            } catch {
                /* listener errors must not break the transport */
            }
        }
    }

    private redact(message: string): string {
        let output = message
        if (this.token) output = output.split(this.token).join('<redacted>')
        return output.replace(/([?&]token=)[^&\s'"<>]+/g, '$1<redacted>')
    }

    // -----------------------------------------------------------------------
    // Inbound WS frames
    // -----------------------------------------------------------------------

    private handleFrame(text: string): void {
        let parsed: unknown
        try {
            parsed = JSON.parse(text)
        } catch {
            this.lastError = 'Received non-JSON WebSocket frame'
            this.emitConnectionChange()
            return
        }
        if (!isRecord(parsed)) return
        const frame = parsed
        const method = typeof frame.method === 'string' ? frame.method : null

        // RPC response to client.hello.
        if (this.pendingHelloId !== null && frame.id === this.pendingHelloId) {
            this.pendingHelloId = null
            if (isRecord(frame.error)) {
                const err = frame.error
                this.lastError = this.redact(`client.hello failed: ${typeof err.code === 'string' ? err.code : 'error'}${typeof err.message === 'string' ? ` — ${err.message}` : ''}`)
                this.setConnectionState('error')
                return
            }
            const welcome = isRecord(frame.result) ? frame.result : {}
            this.onWelcome(welcome)
            const changes = this.ingestRawFrame(text)
            this.emitStateChanges(changes)
            return
        }

        if (method === 'hub.welcome') {
            const welcome = isRecord(frame.params) ? frame.params : {}
            this.onWelcome(welcome)
            const changes = this.ingestRawFrame(text)
            this.emitStateChanges(changes)
            return
        }

        if (method === 'hub.subscribed') {
            const params = isRecord(frame.params) ? frame.params : {}
            if (params.scope === 'namespace') {
                // From here the hub tells of list changes itself.
                this.listScopeAcked = true
            }
            const sessionId = nonEmptyString(params.sessionId)
            const cursor = normalizeCursor(params.cursor)
            if (sessionId && cursor) this.advanceCursor(sessionId, cursor)
            if (this.linkState !== 'connected') this.setConnectionState('connected')
            const changes = this.ingestRawFrame(text)
            this.emitStateChanges(changes)
            return
        }

        if (method === 'hub.sessions.changed') {
            // Not a journal frame: it names sessions and says nothing of their
            // events, so the core is not asked about it.
            const params = isRecord(frame.params) ? frame.params : {}
            const sessions: SessionsChangedEntry[] = []
            for (const change of Array.isArray(params.sessions) ? params.sessions : []) {
                const sessionId = isRecord(change) ? nonEmptyString(change.sessionId) : null
                if (!sessionId) continue
                const reasons = Array.isArray(change.reasons)
                    ? (change.reasons as unknown[]).filter((reason): reason is string => typeof reason === 'string')
                    : []
                sessions.push({ sessionId, reasons })
            }
            for (const listener of [...this.sessionsChangedListeners]) {
                try {
                    listener(sessions)
                } catch {
                    /* listener errors must not break the transport */
                }
            }
            return
        }

        if (method === 'hub.bots.changed') {
            // Not a journal frame either: it names bots and the items of
            // their ledgers that moved.
            const params = isRecord(frame.params) ? frame.params : {}
            const changes: BotsChangedEntry[] = []
            for (const change of Array.isArray(params.changes) ? params.changes : []) {
                if (!isRecord(change)) continue
                const botId = nonEmptyString(change.botId)
                if (!botId) continue
                changes.push({
                    botId,
                    sessionId: nonEmptyString(change.sessionId),
                    itemIds: Array.isArray(change.itemIds)
                        ? change.itemIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
                        : []
                })
            }
            for (const listener of [...this.botsChangedListeners]) {
                try {
                    listener(changes)
                } catch {
                    /* listener errors must not break the transport */
                }
            }
            return
        }

        if (method === 'hub.pong') {
            const changes = this.ingestRawFrame(text)
            this.emitStateChanges(changes)
            return
        }

        if (method === 'hub.error') {
            const params = isRecord(frame.params) ? frame.params : {}
            const code = typeof params.code === 'string' ? params.code : 'error'
            const message = typeof params.message === 'string' ? ` — ${params.message}` : ''
            this.lastError = this.redact(`hub.error: ${code}${message}`)
            const changes = this.ingestRawFrame(text)
            this.emitStateChanges(changes)
            this.emitConnectionChange()
            return
        }

        if (method === 'hub.event') {
            const sessionId = this.eventSessionId(frame)
            if (sessionId && this.bufferingSessions.has(sessionId)) {
                this.bufferFrame(sessionId, text)
                return
            }
            this.processEventText(text, frame)
            return
        }

        if (method === 'hub.snapshot-required' || method === 'hub.event-gap') {
            const params = isRecord(frame.params) ? frame.params : {}
            const isGap = method === 'hub.event-gap'
            const reason = isGap
                ? 'event_gap'
                : (nonEmptyString(params.reason) ?? 'snapshot_required')
            let sessionId = nonEmptyString(params.sessionId)
            if (!sessionId && this.openSessions.size === 1) {
                sessionId = [...this.openSessions][0] ?? null
            }
            const changes = this.ingestRawFrame(text)
            this.emitStateChanges(changes)
            if (sessionId && this.openSessions.has(sessionId)) {
                this.scheduleResync(sessionId, reason)
            }
            return
        }

        if (frame.id !== undefined && isRecord(frame.error)) {
            const err = frame.error
            this.lastError = this.redact(`RPC error (${String(frame.id)}): ${typeof err.code === 'string' ? err.code : 'error'}${typeof err.message === 'string' ? ` — ${err.message}` : ''}`)
            const changes = this.ingestRawFrame(text)
            this.emitStateChanges(changes)
            this.emitConnectionChange()
            return
        }

        // Unknown frames are handed to the core classifier (returns []).
        const changes = this.ingestRawFrame(text)
        this.emitStateChanges(changes)
    }

    private onWelcome(welcome: Record<string, unknown>): void {
        const wasWelcomed = this.wsWelcomed
        const attempts = this.reconnectAttempt
        this.wsWelcomed = true
        this.reconnectAttempt = 0
        this.hubVersion = typeof welcome.hubVersion === 'string' ? welcome.hubVersion : null
        this.protocolVersion = finiteNumber(welcome.protocolVersion)
        this.apiVersion = finiteNumber(welcome.apiVersion)
        this.lastError = null
        this.setConnectionState('connected')
        if (attempts > 0) recordWebDiagnostic('ws_reconnected', attempts, { attempts })
        if (!wasWelcomed) {
            for (const sessionId of [...this.openSessions]) {
                const override = this.subscribeOverrides.get(sessionId)
                this.subscribeOverrides.delete(sessionId)
                const cursor = override ?? this.cursors.get(sessionId) ?? null
                this.sendSubscribe(sessionId, cursor)
            }
            // A subscription lasts as long as its connection.
            if (this.listWants > 0) this.sendScopeSubscribe()
            // So does what the hub knows of the page being on screen.
            this.tellVisibility()
        }
    }

    private processEventText(text: string, frame: Record<string, unknown>): void {
        const params = isRecord(frame.params) ? frame.params : {}
        const event = isRecord(params.event) ? params.event : null
        const sessionId = this.eventSessionId(frame)
        if (event) {
            this.scanBerryEvent(event)
            const cursor = normalizeCursor(event)
            if (sessionId && cursor) this.advanceCursor(sessionId, cursor)
        }
        const changes = this.ingestRawFrame(text)
        if (event && sessionId) this.emitBerryEvent(sessionId, event, changes)
        this.emitStateChanges(changes)
        if (sessionId) {
            const reason = this.resyncReasonFromChanges(changes, sessionId)
            if (reason) {
                if (this.openSessions.has(sessionId)) this.scheduleResync(sessionId, reason)
            }
        }
    }

    private eventSessionId(frame: Record<string, unknown>): string | null {
        const params = isRecord(frame.params) ? frame.params : null
        if (!params) return null
        const direct = nonEmptyString(params.sessionId)
        if (direct) return direct
        if (isRecord(params.event)) return nonEmptyString(params.event.sessionId)
        return null
    }

    private advanceCursor(sessionId: string, cursor: EventCursor): void {
        const current = this.cursors.get(sessionId)
        if (!current || cursor.epoch > current.epoch || (cursor.epoch === current.epoch && cursor.seq > current.seq)) {
            this.cursors.set(sessionId, { epoch: cursor.epoch, seq: cursor.seq })
        }
    }

    private ingestRawFrame(text: string): StateChange[] {
        if (!this.loadedCore) return []
        try {
            const raw = this.invokeCore('ingestHubFrameJson', (core) => core.ingestHubFrameJson(text))
            return parseStateChanges(raw)
        } catch (error) {
            this.lastError = this.redact(errorMessage(error))
            this.emitConnectionChange()
            return []
        }
    }

    private resyncReasonFromChanges(changes: StateChange[], sessionId?: string | null): string | null {
        for (const change of changes) {
            if (!isRecord(change)) continue
            if (sessionId && typeof change.sessionId === 'string' && change.sessionId !== sessionId) continue
            // A live stream whose deltas do not line up with what the core holds
            // (`stream_offset_mismatch:…` / `stream_desync`) is a stream gap,
            // not a hole in the event log. It is reported to subscribers as a
            // gap (see `events.ts` `handleStateChanges`), so the old window
            // catches its tail up; taking a full snapshot and re-subscribing
            // for every such delta turned a turn that streamed out of step into
            // a snapshot + resubscribe loop several times a second, and that
            // is what made the conversation appear to reload and jump. A
            // `seq_gap` (events actually missing from the log) still resyncs.
            if (change.type === 'stream_desync') continue
            if (change.type === 'needs_resync') {
                const reason = typeof change.reason === 'string' && change.reason.length > 0 ? change.reason : 'needs_resync'
                if (reason.startsWith('stream_offset_mismatch')) continue
                return reason
            }
        }
        return null
    }

    private scheduleResync(sessionId: string, reason: string): void {
        if (this.disposed || !this.openSessions.has(sessionId)) return
        void this.resyncSession(sessionId, reason).catch(() => { /* lastError recorded */ })
    }

    // -----------------------------------------------------------------------
    // Snapshot buffering
    // -----------------------------------------------------------------------

    private bufferFrame(sessionId: string, text: string): void {
        const list = this.frameBuffers.get(sessionId) ?? []
        if (list.length >= MAX_PENDING_FRAMES) {
            this.lastError = `Too many buffered hub frames (${MAX_PENDING_FRAMES}) while loading snapshot for ${sessionId}`
            this.emitConnectionChange()
            return
        }
        list.push(text)
        this.frameBuffers.set(sessionId, list)
    }

    private flushBufferedFrames(sessionId: string): void {
        const frames = this.frameBuffers.get(sessionId)
        this.frameBuffers.delete(sessionId)
        if (!frames || frames.length === 0) return
        for (const text of frames) {
            if (this.disposed) break
            let parsed: unknown
            try {
                parsed = JSON.parse(text)
            } catch {
                continue
            }
            if (!isRecord(parsed)) continue
            if (parsed.method === 'hub.event') this.processEventText(text, parsed)
            else this.handleFrame(text)
        }
    }

    // -----------------------------------------------------------------------
    // Resync helpers / listeners
    // -----------------------------------------------------------------------

    private emitBerryEvent(sessionId: string, event: Record<string, unknown>, applied: StateChange[]): void {
        if (this.berryEventListeners.size === 0 || this.disposed) return
        for (const listener of [...this.berryEventListeners]) {
            try {
                listener(sessionId, event, applied)
            } catch {
                /* listener errors must not break the transport */
            }
        }
    }

    private emitStateChanges(changes: StateChange[]): void {
        if (changes.length === 0 || this.disposed) return
        for (const listener of [...this.stateListeners]) {
            try {
                listener(changes)
            } catch {
                /* listener errors must not break the transport */
            }
        }
    }

    private closeOneSession(sessionId: string): void {
        this.openSessions.delete(sessionId)
        this.bufferingSessions.delete(sessionId)
        this.frameBuffers.delete(sessionId)
        this.subscribeOverrides.delete(sessionId)
        if (this.ws && this.ws.readyState === WS_READY_OPEN) this.sendUnsubscribe(sessionId)
    }

    // -----------------------------------------------------------------------
    // Projection logs (resolved permissions / questions)
    // -----------------------------------------------------------------------

    private seenMap(sessionId: string): Map<string, number> {
        let map = this.pendingSeenAtBySession.get(sessionId)
        if (!map) {
            map = new Map()
            this.pendingSeenAtBySession.set(sessionId, map)
        }
        return map
    }

    private metaMap(sessionId: string): Map<string, PendingRequestMeta> {
        let map = this.pendingMetaBySession.get(sessionId)
        if (!map) {
            map = new Map()
            this.pendingMetaBySession.set(sessionId, map)
        }
        return map
    }

    private resolvedLog(sessionId: string): SessionResolvedLog {
        let log = this.resolvedBySession.get(sessionId)
        if (!log) {
            log = { permissions: new Map(), questions: new Map() }
            this.resolvedBySession.set(sessionId, log)
        }
        return log
    }

    private projectionContextFor(sessionId: string): ProjectionContext {
        const resolved = this.resolvedBySession.get(sessionId)
        return {
            now: this.now(),
            pendingSeenAt: this.pendingSeenAtBySession.get(sessionId),
            resolved: resolved
                ? { permissions: resolved.permissions, questions: resolved.questions }
                : undefined
        }
    }

    private recordSeen(sessionId: string, requestId: string, timestamp: number | null): void {
        const seen = this.seenMap(sessionId)
        if (!seen.has(requestId)) seen.set(requestId, timestamp ?? this.now())
    }

    private permissionResolvedRecord(meta: PendingRequestMeta | undefined, requestId: string, timestamp: number | null, extra: Partial<ResolvedRecordLike>): ResolvedRecordLike {
        const record = meta?.record ?? {}
        const options = Array.isArray(record.options) ? (record.options as PermissionOptionLike[]) : undefined
        return {
            requestId,
            timestamp,
            toolCallId: typeof record.toolCallId === 'string' ? record.toolCallId : null,
            title: typeof record.title === 'string' ? record.title : null,
            input: record.input,
            options,
            ...extra
        }
    }

    private questionResolvedRecord(meta: PendingRequestMeta | undefined, requestId: string, timestamp: number | null, extra: Partial<ResolvedRecordLike>): ResolvedRecordLike {
        const record = meta?.record ?? {}
        return {
            requestId,
            timestamp,
            toolCallId: typeof record.toolCallId === 'string' ? record.toolCallId : null,
            prompt: typeof record.prompt === 'string' ? record.prompt : null,
            fields: record.fields,
            ...extra
        }
    }

    /**
     * Scan one BerryEvent (from REST `recentEvents` or a live `hub.event`) for
     * permission/question request + resolution lifecycle. Tolerant of unknown
     * payload shapes.
     */
    private scanBerryEvent(raw: unknown): void {
        if (!isRecord(raw)) return
        const sessionId = nonEmptyString(raw.sessionId)
        if (!sessionId) return
        const payload = isRecord(raw.payload) ? raw.payload : null
        if (!payload) return
        const type = typeof payload.type === 'string' ? payload.type : ''
        const timestamp = finiteNumber(raw.timestamp)
        const metaMap = this.metaMap(sessionId)
        const log = this.resolvedLog(sessionId)

        switch (type) {
            case 'permission.requested': {
                const record = isRecord(payload.request) ? payload.request : null
                const requestId = record ? nonEmptyString(record.requestId) : null
                if (!record || !requestId) return
                this.recordSeen(sessionId, requestId, timestamp)
                metaMap.set(requestId, { kind: 'permission', record })
                return
            }
            case 'question.requested': {
                const record = isRecord(payload.question) ? payload.question : null
                const requestId = record ? nonEmptyString(record.requestId) : null
                if (!record || !requestId) return
                this.recordSeen(sessionId, requestId, timestamp)
                metaMap.set(requestId, { kind: 'question', record })
                return
            }
            case 'permission.resolved': {
                const requestId = nonEmptyString(payload.requestId)
                if (!requestId) return
                const meta = metaMap.get(requestId)
                const record = this.permissionResolvedRecord(meta, requestId, timestamp, {
                    resolution: 'resolved',
                    optionId: typeof payload.optionId === 'string' ? payload.optionId : null,
                    outcome: typeof payload.outcome === 'string' ? payload.outcome : null,
                    payload: payload.payload
                })
                log.permissions.set(requestId, record)
                return
            }
            case 'permission.cancelled': {
                const requestId = nonEmptyString(payload.requestId)
                if (!requestId) return
                const meta = metaMap.get(requestId)
                const record = this.permissionResolvedRecord(meta, requestId, timestamp, {
                    resolution: 'cancelled',
                    reason: typeof payload.reason === 'string' ? payload.reason : null
                })
                log.permissions.set(requestId, record)
                return
            }
            case 'question.resolved': {
                const requestId = nonEmptyString(payload.requestId)
                if (!requestId) return
                const meta = metaMap.get(requestId)
                const record = this.questionResolvedRecord(meta, requestId, timestamp, {
                    resolution: 'resolved',
                    answers: payload.answers
                })
                log.questions.set(requestId, record)
                return
            }
            case 'question.cancelled': {
                const requestId = nonEmptyString(payload.requestId)
                if (!requestId) return
                const meta = metaMap.get(requestId)
                const record = this.questionResolvedRecord(meta, requestId, timestamp, {
                    resolution: 'cancelled',
                    reason: typeof payload.reason === 'string' ? payload.reason : null
                })
                log.questions.set(requestId, record)
                return
            }
            case 'tool.started':
            case 'tool.updated':
            case 'tool.output':
            case 'tool.diff':
            case 'tool.completed':
            case 'tool.failed':
            case 'tool.cancelled': {
                const tool = isRecord(payload.tool) ? payload.tool : null
                const callId = tool ? nonEmptyString(tool.callId) : null
                if (!callId) return
                const times = this.toolTimingMap(sessionId)
                const at = timestamp ?? this.now()
                const started = type === 'tool.started'
                const previous = times.get(callId)
                if (previous) {
                    times.set(callId, {
                        firstSeen: previous.firstSeen,
                        lastSeen: at,
                        startedSeen: previous.startedSeen === true || started
                    })
                } else {
                    times.set(callId, { firstSeen: at, lastSeen: at, startedSeen: started })
                }
                return
            }
            default:
                return
        }
    }

    private toolTimingMap(sessionId: string): Map<string, ToolEventTiming> {
        let map = this.toolTimingsBySession.get(sessionId)
        if (!map) {
            map = new Map()
            this.toolTimingsBySession.set(sessionId, map)
        }
        return map
    }
}

export function createBerryCoreBridge(options: BerryCoreBridgeOptions): BerryCoreBridge {
    return new BerryCoreBridge(options)
}

// Re-export the other bridge modules from the single public entry point.
export {
    CoreBridgeError,
    CoreRest,
    buildRestUrl,
    buildSubscribeParams,
    clampSessionListLimit,
    clampSnapshotLimit,
    deriveClientWsUrl,
    isCoreBridgeError,
    normalizeHubBaseUrl,
    parseErrorPayload,
    stripTokenFromUrl,
    toLegacyErrorBody,
    wsUrlWithToken
} from './transport'
export type {
    CoreBridgeErrorOptions,
    CoreRestListSessionsOptions,
    WebSocketLike,
    CoreRestOptions,
    CoreRestRequestOptions,
    CoreRestSnapshotOptions,
    ClientSubscribeParams,
    FetchLike,
    ParsedErrorPayload,
    QueryValue,
    SubscribeCursorInput
} from './transport'
export {
    isRecord,
    normalizeCursor,
    normalizeQuestionFields,
    normalizeSessionDto,
    normalizeSessionView,
    projectAgentState,
    projectCoreMessage,
    projectMessageRow,
    projectMessages,
    projectMetadata,
    projectSession,
    projectSessionListItem,
    projectSessionStatus,
    projectSessionSummary,
    projectSessionView,
    projectThreadGoal,
    projectTool,
    projectToolCallMessage,
    projectToolMessages,
    projectToolResultMessage,
    projectTools,
    projectViewMessages
} from './projections'
export type {
    BackgroundTaskRecordLike,
    CommandResponseLike,
    CoreSessionViewModel,
    EventCursor,
    HealthResponseLike,
    LegacyAgentState,
    LegacyAgentStateCompletedRequest,
    LegacyAgentStatePermissionOption,
    LegacyAgentStateRequest,
    LegacyBackgroundTask,
    LegacyMessageItem,
    LegacyPendingRequest,
    LegacyPermissionItem,
    LegacyQuestionArguments,
    LegacyQuestionItem,
    LegacyReadState,
    LegacySession,
    LegacySessionMetadata,
    LegacySessionStatus,
    LegacySessionSummary,
    LegacySessionSummaryMetadata,
    LegacyTodoItem,
    LegacyToolItem,
    MessageDtoLike,
    MessageItem,
    NormalizedSessionDto,
    NormalizedSessionView,
    PermissionOptionLike,
    PermissionRequestLike,
    PlanEntryLike,
    PlanRecordLike,
    ProjectionContext,
    PromptStateLike,
    PromptWaitLike,
    QuestionRecordLike,
    ResolvedLogContainer,
    ResolvedRecordLike,
    SessionDtoLike,
    SessionListItem,
    SessionListResponseLike,
    SessionModeInfoLike,
    SessionViewLike,
    SnapshotResponseLike,
    SnapshotStateLike,
    StreamBufferLike,
    TimelineMessageLike,
    ToolCallRecordLike,
    TurnStateLike
} from './projections'
export {
    createWasmCoreHandle,
    defaultWasmBinaryUrl,
    importDefaultWasmModule,
    loadBerryCore,
    WASM_BINARY_FILE_NAME,
    WASM_GLUE_RELATIVE_PATH
} from './wasm'
export type { CoreHandle, LoadBerryCoreOptions, LoadedCore, WasmCoreModule } from './wasm'
export {
    CoreTerminalClient,
    buildTerminalWsUrl,
    computeTerminalReconnectDelay,
    createCoreTerminalClient,
    decodeTerminalBase64,
    decodeTerminalOutput,
    encodeTerminalInput
} from './terminal'
export type {
    CoreTerminalClientOptions,
    CoreTerminalEvent,
    CoreTerminalReconnectOptions
} from './terminal'