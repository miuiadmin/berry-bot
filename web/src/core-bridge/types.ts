import { CoreBridgeError, errorMessage, isCoreBridgeError } from '@/core/transport'
import { isRecord } from './projections'
import type { EventCursor, NormalizedSessionDto, ResolvedRecordLike, SessionListItem, SnapshotStateLike } from './projections'
import type { ClientHandle, LoadBerryClientModuleOptions } from '@/core/wasm'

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
    /** WS endpoint without credentials (the client mints and appends `?ticket=`). */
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
export const PAGE_ONLY_METADATA_KEYS = ['conversationHistoryPoints', 'tools', 'slashCommands'] as const

export interface CorePromptOptions {
    commandId?: string
    attachments?: Array<{ fileId: string; filename?: string; mime?: string; size?: number }>
}

export interface CoreSnapshotLoadOptions {
    signal?: AbortSignal
    limit?: number
    resetReason?: string
    /** Prefer the bounded `?light=1` snapshot for the open path; full snapshots stay for resync. */
    light?: boolean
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

export function parseStateChanges(json: unknown): StateChange[] {
    if (typeof json !== 'string' || json.length === 0) return []
    try {
        const parsed: unknown = JSON.parse(json)
        if (!Array.isArray(parsed)) return []
        return parsed.filter(isRecord) as StateChange[]
    } catch {
        return []
    }
}

export function finiteNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function nonEmptyString(value: unknown): string | null {
    if (typeof value !== 'string') return null
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : null
}

export function normalizeCommandResponse(raw: unknown): CoreCommandResponse {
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

export function parseJsonRecord(raw: string, label: string): Record<string, unknown> {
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
export function mapClientError(error: unknown, fallbackCode: string = 'core_error'): CoreBridgeError {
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

export interface PendingRequestMeta {
    kind: 'permission' | 'question'
    record: Record<string, unknown>
}

export interface SessionResolvedLog {
    permissions: Map<string, ResolvedRecordLike>
    questions: Map<string, ResolvedRecordLike>
}

export interface QueuedNotification {
    kind: string
    payload: string
    /** Recorded while a snapshot call is in flight (its changes are emitted settled). */
    suppressedChanges: boolean
}

// ---------------------------------------------------------------------------
// Bridge
// ---------------------------------------------------------------------------

