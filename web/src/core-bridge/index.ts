/**
 * Berry Core Bridge — thin adapter over the shared Rust client
 * (`BerryClientWasm`, the wasm build of `berry_client_core::BerryClient`).
 *
 * The transport, reconnect supervisor, heartbeat, subscriptions + cursors,
 * snapshot/auto-resync and outbox all live in `berry-client-core` (the same
 * code the native and UniFFI clients run). This module only:
 *   - builds the client config (hub base URL, WS URL, token, limits) and
 *     loads/creates the wasm handle;
 *   - translates the client's notifications into the legacy listeners
 *     (`onStateChange`, `onBerryEvent`, `onSessionsChanged`, `onBotsChanged`,
 *     `onConnectionChange`);
 *   - keeps the legacy projection inputs: cached `SessionDto`s, tool event
 *     timings and permission/question resolution logs, and projects the
 *     canonical `SessionView` (`sessionViewJsonSync`) through `projections.ts`
 *     into the old Web's models (`view(sessionId)`);
 *   - forwards the few REST commands the facade uses (`listSessions*`,
 *     `sendPrompt`, `cancel`, `respondPermission`, `respondQuestion`) to the
 *     client.
 *
 * Nothing here opens sockets, fetches snapshots, tracks cursors or decides
 * when to resync — those decisions belong to the core.
 */

import {
    CoreBridgeError,
    deriveClientWsUrl,
    errorMessage,
    isCoreBridgeError,
    normalizeHubBaseUrl
} from './transport'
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
import { loadBerryClientModule } from './wasm'
import type {
    ClientHandle,
    LoadBerryClientModuleOptions
} from './wasm'
import { recordSlowOperation, recordWebDiagnostic } from '@/lib/webDiagnostics'

export const CORE_BRIDGE_CLIENT_VERSION = 'berry-web-core-bridge/0.1'
export const DEFAULT_RECONNECT_BASE_MS = 500
export const DEFAULT_RECONNECT_FACTOR = 2
export const DEFAULT_RECONNECT_MAX_MS = 30_000
export const DEFAULT_RECONNECT_JITTER = 0.2
export const DEFAULT_SNAPSHOT_EVENT_LIMIT = 200
export const MAX_SNAPSHOT_EVENT_LIMIT = 500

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

/** Config the bridge hands the client factory (tests) or the wasm client. */
export interface BerryClientFactoryConfig {
    hubBaseUrl: string
    token: string
    /** WS endpoint without the token (the client appends `?token=`). */
    wsUrl: string
    clientVersion: string
    reconnectBaseDelayMs: number
    snapshotEventLimit: number
    wsPingIntervalMs?: number
}

export interface BerryCoreBridgeOptions {
    config: BerryCoreBridgeConfig
    /** Client handle factory (tests). Defaults to loading the wasm module and creating `BerryClientWasm`. */
    loadClient?: (config: BerryClientFactoryConfig) => Promise<ClientHandle>
    /** Loader options for the default wasm module load (tests: importModule/init/wasmUrl). */
    wasm?: LoadBerryClientModuleOptions
    reconnect?: BridgeReconnectOptions
    /** `GET …/snapshot?limit=` (clamped 1..500, default 200). */
    snapshotEventLimit?: number
    /** Application-level WS heartbeat interval (ms); default 15 s, `0` disables. */
    wsPingIntervalMs?: number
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

function parseJsonRecord(raw: string, label: string): Record<string, unknown> {
    let parsed: unknown
    try {
        parsed = JSON.parse(raw)
    } catch (error) {
        throw new CoreBridgeError(`Invalid ${label} JSON: ${errorMessage(error)}`, { code: 'core_protocol_error' })
    }
    if (!isRecord(parsed)) {
        throw new CoreBridgeError(`Invalid ${label}: not an object`, { code: 'core_protocol_error' })
    }
    return parsed
}

/** Map an error thrown by the wasm client (`Error` with optional `code` /
 *  `status`) onto the bridge's `CoreBridgeError`. */
function mapClientError(error: unknown, fallbackCode: string = 'core_error'): CoreBridgeError {
    if (isCoreBridgeError(error)) return error
    const record = typeof error === 'object' && error !== null
        ? (error as { code?: unknown; status?: unknown })
        : {}
    const status = typeof record.status === 'number' && Number.isFinite(record.status) ? record.status : 0
    const code = typeof record.code === 'string' && record.code.length > 0
        ? record.code
        : (status > 0 ? 'hub_error' : fallbackCode)
    const message = errorMessage(error)
    return new CoreBridgeError(message, {
        status,
        code,
        hubMessage: status > 0 ? message : undefined,
        cause: error
    })
}

// ---------------------------------------------------------------------------
// Projection logs (legacy view inputs)
// ---------------------------------------------------------------------------

interface PendingRequestMeta {
    kind: 'permission' | 'question'
    record: Record<string, unknown>
}

interface SessionResolvedLog {
    permissions: Map<string, ResolvedRecordLike>
    questions: Map<string, ResolvedRecordLike>
}

interface QueuedNotification {
    kind: string
    payload: string
    /** Recorded while a snapshot call is in flight (its changes are emitted settled). */
    suppressedChanges: boolean
}

// ---------------------------------------------------------------------------
// Bridge
// ---------------------------------------------------------------------------

export class BerryCoreBridge {
    readonly config: Readonly<BerryCoreBridgeConfig>

    private readonly hubOrigin: string
    private readonly token: string
    private readonly loadClient: (config: BerryClientFactoryConfig) => Promise<ClientHandle>
    private readonly snapshotEventLimit: number
    private readonly wsPingIntervalMs: number | undefined
    private readonly now: () => number

    private client: ClientHandle | null = null
    private initPromise: Promise<void> | null = null
    private disposed = false

    // Connection (mirrors the core's notifications)
    private wantConnected = false
    private hadConnected = false
    private linkState: BridgeConnectionState = 'idle'
    private lastError: string | null = null
    private hubVersion: string | null = null
    private protocolVersion: number | null = null
    private apiVersion: number | null = null
    private reconnectAttempt = 0
    private resyncCount = 0

    // Legacy view inputs
    private readonly sessionDtos = new Map<string, NormalizedSessionDto>()
    private readonly openSessions = new Set<string>()
    private readonly pendingSubscribes = new Set<string>()
    private readonly subscribeOverrides = new Map<string, EventCursor>()
    private activeSessionId: string | null = null

    // Snapshot coordination
    private readonly snapshotLoads = new Map<string, Promise<CoreSnapshotLoadResult>>()
    /** Sessions whose view this bridge has loaded from a snapshot at least once. */
    private readonly snapshottedSessions = new Set<string>()
    private inSnapshotCall = 0
    private readonly resyncInFlight = new Set<string>()
    private readonly resyncQueued = new Set<string>()
    private readonly queuedResyncReasons = new Map<string, string>()
    private readonly resyncPromises = new Map<string, Promise<void>>()

    // Projection logs
    private readonly pendingSeenAtBySession = new Map<string, Map<string, number>>()
    private readonly pendingMetaBySession = new Map<string, Map<string, PendingRequestMeta>>()
    private readonly resolvedBySession = new Map<string, SessionResolvedLog>()
    private readonly toolTimingsBySession = new Map<string, Map<string, ToolEventTiming>>()

    // Listeners
    private readonly stateListeners = new Set<StateChangeListener>()
    private readonly connectionListeners = new Set<ConnectionChangeListener>()
    private readonly berryEventListeners = new Set<BerryEventListener>()
    private readonly sessionsChangedListeners = new Set<SessionsChangedListener>()
    private readonly botsChangedListeners = new Set<BotsChangedListener>()
    private listWants = 0
    private listWantedNamespace: string | null = null
    private listScopeAcked = false
    private pageVisible: boolean | null = null
    /** The value last handed to the client (same value twice is not told twice). */
    private visibilityTold: boolean | null = null
    private onDocumentVisibility: (() => void) | null = null

    // Notifications from the wasm listener are queued and dispatched in a
    // microtask so listeners never re-enter the wasm object while it is borrowed.
    private readonly notificationQueue: QueuedNotification[] = []
    private notificationScheduled = false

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
        this.snapshotEventLimit = options.snapshotEventLimit ?? DEFAULT_SNAPSHOT_EVENT_LIMIT
        this.wsPingIntervalMs = options.wsPingIntervalMs
        this.now = options.now ?? (() => Date.now())
        this.loadClient = options.loadClient ?? ((config) => this.createDefaultClient(config, options.wasm ?? {}))
        this.watchDocumentVisibility()
    }

    /** Load the wasm module and create the browser client (with localStorage). */
    private async createDefaultClient(
        factory: BerryClientFactoryConfig,
        wasm: LoadBerryClientModuleOptions
    ): Promise<ClientHandle> {
        const loaded = await loadBerryClientModule(wasm)
        this.protocolVersion = loaded.protocolVersion
        this.apiVersion = loaded.apiVersion
        const config = {
            httpUrl: factory.hubBaseUrl,
            wsUrl: factory.wsUrl,
            clientToken: factory.token,
            clientVersion: factory.clientVersion,
            reconnectBaseDelayMs: factory.reconnectBaseDelayMs,
            snapshotEventLimit: factory.snapshotEventLimit,
            ...(factory.wsPingIntervalMs !== undefined ? { wsPingIntervalMs: factory.wsPingIntervalMs } : {})
        }
        const prefix = `berry_client_v1:${shortHash(`${factory.hubBaseUrl}|${factory.token}`)}`
        return loaded.module.BerryClientWasm.withLocalStorage(JSON.stringify(config), prefix)
    }

    private factoryConfig(): BerryClientFactoryConfig {
        return {
            hubBaseUrl: this.hubOrigin,
            token: this.token,
            wsUrl: deriveClientWsUrl(this.hubOrigin),
            clientVersion: CORE_BRIDGE_CLIENT_VERSION,
            reconnectBaseDelayMs: DEFAULT_RECONNECT_BASE_MS,
            snapshotEventLimit: Math.min(MAX_SNAPSHOT_EVENT_LIMIT, Math.max(1, Math.trunc(this.snapshotEventLimit))),
            ...(this.wsPingIntervalMs !== undefined ? { wsPingIntervalMs: this.wsPingIntervalMs } : {})
        }
    }

    // -- lifecycle ----------------------------------------------------------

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

    /** Initialise the client handle (idempotent; does not connect the WS). */
    async init(): Promise<void> {
        await this.ensureClient()
    }

    private async ensureClient(): Promise<ClientHandle> {
        if (this.client) return this.client
        if (this.initPromise) {
            await this.initPromise
            if (!this.client) throw new CoreBridgeError('Bridge is disposed', { code: 'disposed' })
            return this.client
        }
        this.initPromise = (async () => {
            try {
                const client = await this.loadClient(this.factoryConfig())
                if (!client) {
                    throw new CoreBridgeError('Client loader returned no handle', { code: 'core_load_failed' })
                }
                if (this.disposed) {
                    try { client.clearListener() } catch { /* ignore */ }
                    try { client.free?.() } catch { /* ignore */ }
                    throw new CoreBridgeError('Bridge is disposed', { code: 'disposed' })
                }
                this.client = client
                this.registerClientListener(client)
                if (this.pageVisible !== null) {
                    this.visibilityTold = this.pageVisible
                    void client.setVisibility(this.pageVisible).catch(() => { /* sent on connect anyway */ })
                }
                if (this.listWants > 0) {
                    // Subscribed before the client existed: the core stores the
                    // scope and sends it on every (re)connect.
                    this.listScopeAcked = false
                    void client.subscribeNamespace(this.listWantedNamespace).catch(() => { /* hub without scopes */ })
                }
            } catch (error) {
                this.initPromise = null
                if (isCoreBridgeError(error)) throw error
                throw new CoreBridgeError(`Failed to initialise Berry Core: ${this.redact(errorMessage(error))}`, {
                    code: 'core_load_failed',
                    cause: error
                })
            }
        })()
        await this.initPromise
        if (!this.client) throw new CoreBridgeError('Bridge is disposed', { code: 'disposed' })
        return this.client
    }

    /** Open the WS connection (idempotent while connecting/open/reconnecting). */
    async connect(): Promise<void> {
        this.assertUsable()
        await this.ensureClient()
        this.wantConnected = true
        if (this.linkState === 'connected' || this.linkState === 'connecting' || this.linkState === 'reconnecting') {
            return
        }
        const client = this.client!
        this.reconnectAttempt = 0
        this.setConnectionState(this.hadConnected ? 'reconnecting' : 'connecting')
        try {
            // Tolerates a failed first attempt: the core supervisor keeps
            // retrying with backoff and reports through notifications.
            await client.connectWsPersistent()
        } catch (error) {
            this.lastError = this.redact(errorMessage(error))
            this.setConnectionState('error')
        }
    }

    /** Stop reconnecting and close the socket (keeps core state/listeners). */
    disconnect(): void {
        this.wantConnected = false
        if (this.client) {
            void this.client.disconnectWs().catch(() => { /* closed anyway */ })
        }
        this.setConnectionState('disconnected')
    }

    /** Stop all background activity and free the wasm handle. Idempotent. */
    dispose(): void {
        if (this.disposed) return
        this.disposed = true
        this.wantConnected = false
        if (this.onDocumentVisibility && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
            document.removeEventListener('visibilitychange', this.onDocumentVisibility)
        }
        this.onDocumentVisibility = null
        const client = this.client
        this.client = null
        if (client) {
            try { client.clearListener() } catch { /* ignore */ }
            try {
                void client.shutdown()
                    .catch(() => { /* ignore */ })
                    .then(() => {
                        try { client.free?.() } catch { /* ignore */ }
                    })
            } catch {
                try { client.free?.() } catch { /* ignore */ }
            }
        }
        this.notificationQueue.length = 0
        this.stateListeners.clear()
        this.connectionListeners.clear()
        this.berryEventListeners.clear()
        this.sessionsChangedListeners.clear()
        this.botsChangedListeners.clear()
    }

    // -- connection info / listeners ---------------------------------------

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
     * Told, a moment after they happen, which bots changed in a way their
     * lists show (the hub's `hub.bots.changed`): the bot's row and counts,
     * and the items of its ledger that moved. The notices ride the list
     * scope's subscription (see [onSessionsChanged]), so a listener has no
     * subscription of its own; a hub without them stays silent.
     */
    onBotsChanged(listener: BotsChangedListener): () => void {
        this.botsChangedListeners.add(listener)
        return () => {
            this.botsChangedListeners.delete(listener)
        }
    }

    /**
     * Told, a moment after they happen, which sessions changed in a way a
     * list's row shows (the hub's `hub.sessions.changed`); it is then for the
     * listener to read their rows again. The first listener makes the client
     * subscribe to the notices of `namespace` (its own namespace when null;
     * every namespace for an administrator), again on every reconnect; the
     * last one's leaving unsubscribes. A hub without the notices stays silent,
     * and [sessionsNotices] stays false.
     */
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
            if (this.client) {
                void this.client.unsubscribeNamespace().catch(() => { /* hub without scopes */ })
            }
        }
    }

    /** Whether the hub acknowledged the list-change subscription on the current connection. */
    get sessionsNotices(): boolean {
        return this.listScopeAcked
    }

    private sendScopeSubscribe(): void {
        if (!this.client || this.disposed) return
        this.listScopeAcked = false
        // The core remembers the scope subscription and re-sends it after
        // every reconnect; before the first connection it is sent on connect.
        void this.client.subscribeNamespace(this.listWantedNamespace).catch(() => { /* hub without scopes */ })
    }

    /**
     * Whether the page is on screen. The hub sends no Web Push for what a
     * page on screen is told itself, so this is told on every connection
     * (`client.visibility`) and again whenever it changes.
     */
    setVisibility(visible: boolean): void {
        this.pageVisible = visible
        if (this.visibilityTold === visible) return
        this.visibilityTold = visible
        if (this.client) {
            void this.client.setVisibility(visible).catch(() => { /* hub ignores visibility */ })
        }
    }

    private watchDocumentVisibility(): void {
        if (this.onDocumentVisibility) return
        if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return
        this.pageVisible = document.visibilityState === 'visible'
        this.onDocumentVisibility = () => {
            this.setVisibility(document.visibilityState === 'visible')
        }
        document.addEventListener('visibilitychange', this.onDocumentVisibility)
    }

    // -- notification pump --------------------------------------------------

    private registerClientListener(client: ClientHandle): void {
        client.setListener((kind: string, payloadJson: string) => {
            // Runs synchronously inside the wasm call: only record.
            this.notificationQueue.push({
                kind,
                payload: payloadJson,
                suppressedChanges: this.inSnapshotCall > 0
            })
            if (this.notificationScheduled) return
            this.notificationScheduled = true
            queueMicrotask(() => this.drainNotifications())
        })
    }

    private drainNotifications(): void {
        this.notificationScheduled = false
        const queue = this.notificationQueue.splice(0, this.notificationQueue.length)
        for (const item of queue) {
            if (this.disposed) return
            try {
                this.handleNotification(item)
            } catch (error) {
                this.lastError = this.redact(errorMessage(error))
                this.emitConnectionChange()
            }
        }
    }

    private handleNotification(item: QueuedNotification): void {
        switch (item.kind) {
            case 'state_changes': {
                if (item.suppressedChanges) return
                // `needs_resync` / `stream_desync` produced outside a snapshot
                // call are live gap signals from core (a hub `snapshot-required`
                // or a sequence break) and must reach subscribers: dropping them
                // left the mounted window and React Query cache stale while the
                // core rebuilt its own state. Rebuild flags raised synchronously
                // inside a snapshot call are suppressed above instead.
                this.emitStateChanges(parseStateChanges(item.payload))
                return
            }
            case 'event': {
                const record = parseJsonRecord(item.payload, 'client notification')
                const sessionId = nonEmptyString(record.sessionId)
                const event = isRecord(record.event) ? record.event : null
                const changes = Array.isArray(record.changes) ? (record.changes.filter(isRecord) as StateChange[]) : []
                if (!sessionId || !event) return
                this.scanBerryEvent(event)
                this.emitBerryEvent(sessionId, event, changes)
                this.emitStateChanges(changes)
                return
            }
            case 'connected': {
                const record = parseJsonRecord(item.payload, 'connected notification')
                this.onWelcome(record)
                return
            }
            case 'disconnected': {
                const record = parseJsonRecord(item.payload, 'disconnected notification')
                const message = typeof record.message === 'string' && record.message.length > 0
                    ? record.message
                    : 'WebSocket closed'
                this.lastError = this.redact(message)
                // Subscriptions are connection-scoped: nothing is acknowledged
                // until the hub says so on the next connection.
                this.listScopeAcked = false
                if (!this.wantConnected) {
                    this.setConnectionState('disconnected')
                    return
                }
                if (!this.hadConnected) {
                    // A first connection that never succeeded is an error the
                    // page can show, not a "reconnecting" that looks alive.
                    // The core supervisor keeps retrying; `connected` clears it.
                    this.setConnectionState('error')
                    recordWebDiagnostic('ws_close', 1, {
                        was_welcomed: false,
                        attempt: this.reconnectAttempt + 1,
                        hidden: typeof document !== 'undefined' && document.visibilityState === 'hidden'
                    })
                    return
                }
                this.reconnectAttempt += 1
                this.setConnectionState('reconnecting')
                recordWebDiagnostic('ws_close', 1, {
                    was_welcomed: this.hadConnected,
                    attempt: this.reconnectAttempt,
                    hidden: typeof document !== 'undefined' && document.visibilityState === 'hidden'
                })
                return
            }
            case 'error': {
                const record = parseJsonRecord(item.payload, 'error notification')
                const message = typeof record.message === 'string' && record.message.length > 0 ? record.message : 'core error'
                this.lastError = this.redact(message)
                this.emitConnectionChange()
                return
            }
            case 'sessions_changed': {
                const record = parseJsonRecord(item.payload, 'sessions_changed notification')
                const sessions: SessionsChangedEntry[] = []
                for (const change of Array.isArray(record.sessions) ? record.sessions : []) {
                    const sessionId = isRecord(change) ? nonEmptyString(change.sessionId) : null
                    if (!sessionId) continue
                    const reasons = isRecord(change) && Array.isArray(change.reasons)
                        ? change.reasons.filter((reason): reason is string => typeof reason === 'string')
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
            case 'bots_changed': {
                const record = parseJsonRecord(item.payload, 'bots_changed notification')
                const changes: BotsChangedEntry[] = []
                for (const change of Array.isArray(record.changes) ? record.changes : []) {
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
            case 'scope_subscribed': {
                this.listScopeAcked = true
                return
            }
            default:
                // `hub_frame` and unknown kinds: not needed by the adapter.
                return
        }
    }

    private onWelcome(record: Record<string, unknown>): void {
        const attempts = this.reconnectAttempt
        this.hadConnected = true
        this.reconnectAttempt = 0
        this.hubVersion = typeof record.hubVersion === 'string' ? record.hubVersion : this.hubVersion
        this.protocolVersion = finiteNumber(record.protocolVersion) ?? this.protocolVersion
        this.apiVersion = finiteNumber(record.apiVersion) ?? this.apiVersion
        this.lastError = null
        this.listScopeAcked = false
        this.setConnectionState('connected')
        if (attempts > 0) recordWebDiagnostic('ws_reconnected', attempts, { attempts })
        void this.flushPendingSubscribes()
    }

    private async flushPendingSubscribes(): Promise<void> {
        const client = this.client
        if (!client || this.linkState !== 'connected') return
        for (const sessionId of [...this.pendingSubscribes]) {
            if (!this.openSessions.has(sessionId)) {
                this.pendingSubscribes.delete(sessionId)
                this.subscribeOverrides.delete(sessionId)
                continue
            }
            const override = this.subscribeOverrides.get(sessionId) ?? null
            try {
                await client.openSession(sessionId, override ? JSON.stringify(override) : null)
                this.pendingSubscribes.delete(sessionId)
                this.subscribeOverrides.delete(sessionId)
            } catch (error) {
                this.lastError = this.redact(errorMessage(error))
                this.emitConnectionChange()
                break
            }
        }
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

    // -- sessions: list -----------------------------------------------------

    async listSessions(options: CoreListSessionsOptions = {}): Promise<CoreListSessionsResult> {
        this.assertUsable()
        const client = await this.ensureClient()
        const query = this.listQuery(options)
        const raw = await client.listSessionsFiltered(JSON.stringify(query)).catch((error) => {
            throw mapClientError(error)
        })
        const page = parseJsonRecord(raw, 'session list')
        if (page.notModified === true) {
            throw new CoreBridgeError('Unexpected 304 for an unconditional session list read', {
                status: 502,
                code: 'invalid_sessions_response'
            })
        }
        return this.rememberSessionList(page.data)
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
        const client = await this.ensureClient()
        const query = this.listQuery(options)
        if (options.ifNoneMatch) query.ifNoneMatch = options.ifNoneMatch
        const raw = await client.listSessionsFiltered(JSON.stringify(query)).catch((error) => {
            throw mapClientError(error)
        })
        const page = parseJsonRecord(raw, 'session list')
        const etag = typeof page.etag === 'string' && page.etag.length > 0 ? page.etag : null
        if (page.notModified === true) {
            return { notModified: true, etag, result: null }
        }
        return { notModified: false, etag, result: this.rememberSessionList(page.data) }
    }

    private listQuery(options: CoreListSessionsOptions): {
        limit: number
        namespace?: string
        archived?: string
        pinned?: string
        ifNoneMatch?: string
    } {
        const limitRaw = typeof options.limit === 'number' && Number.isFinite(options.limit)
            ? Math.trunc(options.limit)
            : 500
        const query: {
            limit: number
            namespace?: string
            archived?: string
            pinned?: string
            ifNoneMatch?: string
        } = {
            limit: Math.min(500, Math.max(1, limitRaw))
        }
        if (typeof options.namespace === 'string' && options.namespace.length > 0) query.namespace = options.namespace
        if (options.archived) query.archived = options.archived
        if (typeof options.pinned === 'boolean') query.pinned = options.pinned ? 'true' : 'false'
        return query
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

    // -- sessions: DTO cache / view -----------------------------------------

    /**
     * A row of the list leaves out what only the session's own reads carry
     * (`PAGE_ONLY_METADATA_KEYS`): keep what the session's last own read said
     * of them.
     */
    private withPageOnlyMetadata(dto: NormalizedSessionDto): NormalizedSessionDto {
        const held = this.sessionDtos.get(dto.id)?.metadata
        if (!dto.metadata || !held) return dto
        for (const key of PAGE_ONLY_METADATA_KEYS) {
            if (dto.metadata[key] === undefined && held[key] !== undefined) dto.metadata[key] = held[key]
        }
        return dto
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

    /** Cached `SessionDto` for a session (from `listSessions` or the latest
     *  snapshot), or null when never seen. Returns a shallow copy. */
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

    /** Project the core's current `SessionView` (+ cached SessionDto) to legacy models. */
    view(sessionId: string): CoreSessionViewModel | null {
        if (this.disposed || !this.client) return null
        let raw: string | null | undefined
        try {
            raw = this.client.sessionViewJsonSync(sessionId)
        } catch (error) {
            this.lastError = this.redact(errorMessage(error))
            this.emitConnectionChange()
            return null
        }
        if (!raw) return null
        let parsed: unknown
        try {
            parsed = JSON.parse(raw)
        } catch (error) {
            this.lastError = this.redact(`Invalid session view JSON for ${sessionId}: ${errorMessage(error)}`)
            this.emitConnectionChange()
            return null
        }
        if (!isRecord(parsed)) return null
        return projectSessionView(parsed, this.sessionDtos.get(sessionId) ?? null, this.projectionContextFor(sessionId))
    }

    // -- snapshots ----------------------------------------------------------

    async loadSnapshot(sessionId: string, options: CoreSnapshotLoadOptions = {}): Promise<CoreSnapshotLoadResult> {
        this.assertUsable()
        return await this.loadSnapshotInternal(sessionId, options)
    }

    /**
     * Resolves to whether the session's view has been loaded from a snapshot.
     * Only a load already in flight is joined, for at most `timeoutMs`.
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
        const client = await this.ensureClient()
        if (this.disposed) throw new CoreBridgeError('Bridge is disposed', { code: 'disposed' })
        const rawLimit = options.limit ?? this.snapshotEventLimit
        const limit = Math.min(MAX_SNAPSHOT_EVENT_LIMIT, Math.max(1, Math.trunc(rawLimit)))
        const nowMs = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now())
        const snapshotStartedAt = nowMs()
        this.inSnapshotCall += 1
        let outcome: Record<string, unknown>
        let outcomeBytes = 0
        try {
            const raw = await client.syncFromSnapshotOutcome(sessionId, limit)
            outcomeBytes = raw.length
            outcome = parseJsonRecord(raw, 'snapshot outcome')
        } catch (error) {
            if (isCoreBridgeError(error)) throw error
            // The core rejected the snapshot because the REST snapshot
            // described another session: report it the way the old bridge did.
            const message = errorMessage(error)
            if (/session mismatch/i.test(message)) {
                throw new CoreBridgeError('Invalid snapshot response: session.id does not match the requested session', {
                    status: 502,
                    code: 'invalid_snapshot_response',
                    cause: error
                })
            }
            // An HTTP failure keeps its status and protocol error code.
            const status = typeof (error as { status?: unknown } | null)?.status === 'number'
                ? (error as { status: number }).status
                : 0
            if (status > 0) throw mapClientError(error)
            throw new CoreBridgeError(`Snapshot load failed for ${sessionId}: ${this.redact(message)}`, {
                status: 0,
                code: 'snapshot_load_failed',
                cause: error
            })
        } finally {
            this.inSnapshotCall -= 1
        }
        // The core fetched the snapshot and applied it (reset, replay,
        // overlay, cursor) before resolving; the REST fetch and the state
        // apply are one phase here.
        const snapshotFetchedAt = nowMs()
        const applyMs = Math.round(snapshotFetchedAt - snapshotStartedAt)
        const cursor = normalizeCursor(outcome.cursor)
        if (!cursor) {
            throw new CoreBridgeError('Invalid snapshot response: missing or invalid cursor', {
                status: 502,
                code: 'invalid_snapshot_response'
            })
        }
        const recentEvents: unknown[] = Array.isArray(outcome.recentEvents) ? outcome.recentEvents : []
        const state = isRecord(outcome.state) ? outcome.state as SnapshotStateLike : null
        const sessionRaw = isRecord(outcome.session) ? outcome.session : null
        if (!sessionRaw) {
            throw new CoreBridgeError('Invalid snapshot response: missing session', {
                status: 502,
                code: 'invalid_snapshot_response'
            })
        }
        // Tool timings + resolution logs describe this snapshot's window.
        const scanStartedAt = nowMs()
        this.toolTimingsBySession.delete(sessionId)
        for (const event of recentEvents) this.scanBerryEvent(event)
        noteTranscriptEventsFromSnapshot(this, sessionId, recentEvents)
        const snapshotScannedAt = nowMs()
        recordSlowOperation('snapshot_apply', snapshotStartedAt, {
            bytes: outcomeBytes,
            events: recentEvents.length,
        })

        const normalizedDto = normalizeSessionDto(sessionRaw)
        const previousDto = this.sessionDtos.get(sessionId)
        if (previousDto) {
            // A snapshot from an older hub may omit the caller's decorated
            // fields; never replace what the detail/list fetch just knew with
            // null (availability/thinking and the read-state version).
            if (normalizedDto.unreadCount === null && previousDto.unreadCount !== null) normalizedDto.unreadCount = previousDto.unreadCount
            if (normalizedDto.lastReadSeq === null && previousDto.lastReadSeq !== null) normalizedDto.lastReadSeq = previousDto.lastReadSeq
            if (normalizedDto.manualUnread === null && previousDto.manualUnread !== null) normalizedDto.manualUnread = previousDto.manualUnread
            if (normalizedDto.readStateVersion === null && previousDto.readStateVersion !== null) normalizedDto.readStateVersion = previousDto.readStateVersion
            if (normalizedDto.availability === null && previousDto.availability !== null) normalizedDto.availability = previousDto.availability
        }
        this.sessionDtos.set(sessionId, this.withTranscriptSeq(normalizedDto))
        this.snapshottedSessions.add(sessionId)

        const changes = Array.isArray(outcome.changes)
            ? (outcome.changes.filter(isRecord) as StateChange[])
            : []
        const settledChanges = changes.filter((change) => change.type !== 'needs_resync' && change.type !== 'stream_desync')
        const emitStartedAt = nowMs()
        this.emitStateChanges(settledChanges)
        recordSlowOperation('snapshot_load', snapshotStartedAt, {
            fetch_ms: applyMs,
            scan_ms: Math.round(snapshotScannedAt - snapshotFetchedAt),
            stringify_ms: 0,
            apply_ms: applyMs,
            emit_ms: Math.round(nowMs() - emitStartedAt),
            bytes: outcomeBytes,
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
    }

    // -- sessions: open / close / resync -----------------------------------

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
        const client = await this.ensureClient()
        if (this.linkState === 'connected') {
            try {
                await client.openSession(sessionId, subscribeOverride ? JSON.stringify(subscribeOverride) : null)
                this.pendingSubscribes.delete(sessionId)
                this.subscribeOverrides.delete(sessionId)
            } catch (error) {
                this.lastError = this.redact(errorMessage(error))
                this.emitConnectionChange()
                this.pendingSubscribes.add(sessionId)
                if (subscribeOverride) this.subscribeOverrides.set(sessionId, subscribeOverride)
            }
        } else {
            this.pendingSubscribes.add(sessionId)
            if (subscribeOverride) this.subscribeOverrides.set(sessionId, subscribeOverride)
            await this.connect().catch(() => { /* reported through notifications */ })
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

    private closeOneSession(sessionId: string): void {
        this.openSessions.delete(sessionId)
        this.pendingSubscribes.delete(sessionId)
        this.subscribeOverrides.delete(sessionId)
        if (this.client && this.linkState === 'connected') {
            void this.client.wsUnsubscribe(sessionId).catch(() => { /* socket closed meanwhile */ })
        }
    }

    /**
     * Manual/resync-triggered full snapshot reload for a session: fresh
     * snapshot applied by the core, then re-subscribe from its cursor.
     * Coalesces when already in flight (queues one follow-up resync).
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
                const outcome = await this.loadSnapshotInternal(target, { resetReason: reason })
                if (this.openSessions.has(target) && this.linkState === 'connected' && this.client) {
                    await this.client.openSession(target, JSON.stringify(outcome.cursor)).catch(() => { /* pending on next connect */ })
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

    // -- commands -----------------------------------------------------------

    async sendPrompt(sessionId: string, prompt: string, clientMessageId?: string, options: CorePromptOptions = {}): Promise<CoreCommandResponse> {
        this.assertUsable()
        this.assertSessionId(sessionId)
        if (typeof prompt !== 'string') {
            throw new CoreBridgeError('prompt must be a string', { code: 'invalid_argument' })
        }
        const client = await this.ensureClient()
        const attachments = Array.isArray(options.attachments) && options.attachments.length > 0
            ? JSON.stringify(options.attachments)
            : null
        const raw = await client.sendPromptWith(
            sessionId,
            prompt,
            typeof clientMessageId === 'string' && clientMessageId.length > 0 ? clientMessageId : null,
            typeof options.commandId === 'string' && options.commandId.length > 0 ? options.commandId : null,
            attachments
        ).catch((error) => {
            throw mapClientError(error)
        })
        return normalizeCommandResponse(parseJsonRecord(raw, 'prompt acknowledgement'))
    }

    async cancel(sessionId: string, reason?: string): Promise<CoreCommandResponse> {
        this.assertUsable()
        this.assertSessionId(sessionId)
        const client = await this.ensureClient()
        const raw = await client.cancel(sessionId, typeof reason === 'string' && reason.length > 0 ? reason : null).catch((error) => {
            throw mapClientError(error)
        })
        return normalizeCommandResponse(parseJsonRecord(raw, 'cancel response'))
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
        const client = await this.ensureClient()
        const raw = await client.respondPermission(
            sessionId,
            requestId,
            optionId === undefined ? undefined : optionId,
            options.payload === undefined ? null : JSON.stringify(options.payload),
            typeof options.commandId === 'string' && options.commandId.length > 0 ? options.commandId : null
        ).catch((error) => {
            throw mapClientError(error)
        })
        return normalizeCommandResponse(parseJsonRecord(raw, 'permission response'))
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
        const client = await this.ensureClient()
        const raw = await client.respondQuestion(
            sessionId,
            requestId,
            answers === undefined ? null : JSON.stringify(answers),
            typeof options.commandId === 'string' && options.commandId.length > 0 ? options.commandId : null
        ).catch((error) => {
            throw mapClientError(error)
        })
        return normalizeCommandResponse(parseJsonRecord(raw, 'question response'))
    }

    /** Send `client.ping` over the open WS. Returns false when not connected. */
    ping(): boolean {
        if (this.disposed || !this.client || this.linkState !== 'connected') return false
        void this.client.wsPing().catch(() => { /* socket closed meanwhile */ })
        return true
    }

    // -- projection logs ----------------------------------------------------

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
     * permission/question request + resolution lifecycle and tool timings.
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

/** Stable short hash of a string (djb2, hex) for storage prefixes. */
function shortHash(input: string): string {
    let hash = 5381
    for (let i = 0; i < input.length; i += 1) {
        hash = ((hash << 5) + hash + input.charCodeAt(i)) >>> 0
    }
    return hash.toString(16)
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
    loadBerryClientModule,
    loadBerryCore,
    WASM_BINARY_FILE_NAME,
    WASM_GLUE_RELATIVE_PATH
} from './wasm'
export type {
    ClientHandle,
    CoreHandle,
    LoadBerryClientModuleOptions,
    LoadBerryCoreOptions,
    LoadedClientModule,
    LoadedCore,
    WasmClientModule,
    WasmCoreModule
} from './wasm'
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
