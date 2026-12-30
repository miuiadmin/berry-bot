import type { AttendedUpgradesResponse, MachineRecoveryResponse } from '@berry/protocol/apiTypes'
import type { AgentDirectory, AgentProfile } from '@berry/protocol/agentDirectory'
import { HUB_CLOCK_HEADER, HubClock, parseHubClockHeader } from '@/lib/hubClock'
import { getConfiguredEndpointPool, isTransportFailureStatus, type EndpointPool } from '@/lib/endpointPool'
// `decodeJwtClaims` reads the token's `ns` (tenant) claim — half of the identity a remembered validator is bound
// to (`noteConditionalIdentity`). `offlineCache` pulls in nothing from this module, so there is no cycle.
export const WARM_BUDGET = { perScope: 50, perWindowBytes: 1024 * 1024, totalBytes: 8 * 1024 * 1024 } as const
import { decodeJwtClaims, estimateStructuredBytes } from '@/lib/offlineCache'
import type {
    AttachedJob,
    BotItemAskRequest,
    BotItemCommentRequest,
    BotItemListResponse,
    BotItemEventsResponse,
    BotDeletedResponse,
    BotListResponse,
    BotResponse,
    BotWorkersResponse,
    CreateBotItemRequest,
    CreateBotRequest,
    CreateSessionTaskRequest,
    NeedsYouResponse,
    SessionTaskDeleteResponse,
    SessionTaskListResponse,
    SessionTaskResponse,
    SessionTaskRunListResponse,
    UpdateBotItemRequest,
    UpdateBotRequest,
    UpdateSessionTaskRequest
} from '@berry/protocol'
import type {
    AgentModelConfigStatusResponse,
    InspectAgentModelConfigResponse,
    PreviewAgentModelConfigResponse,
    ReapplyAgentModelConfigResponse,
    UpdateAgentModelConfigRequest,
} from '@berry/protocol/agentModelConfig'
import type {
    AddModelCatalogModelRequest,
    ModelCallAuditResponse,
    ModelCatalogStatusResponse,
    SetModelCatalogModelsShownRequest,
    UpdateModelCatalogModelRequest,
    UpdateModelCatalogSourceRequest,
} from '@berry/protocol/modelCatalog'
import type { BranchConversationRequest, BranchConversationResponse } from '@berry/protocol/apiTypes'
import { MESSAGES_PAGE_MAX } from '@/lib/protocolLite'
import {
    RECONCILE_MAX_IDS,
    RECONCILE_MIN_LABELLED_ROWS,
    isFullLatestPage,
    isReconcileList,
    isReconcileManifestQuery,
    labelledRowCount,
    reconcileManifestQuery,
    rowsToFetch,
    takeReconcilePageMark,
    type ReconcileMark
} from './reconcilePage'
import { isAuthRejectionStatus } from '@/lib/authConnection'
import { isCoreModeEnabled, resolveCoreConfig } from '@/core-bridge/config'
import type { LegacyTransport } from '@/core-bridge/facade'
import type {
    AttachmentMetadata,
    AbortChunkedUploadResponse,
    AuthResponse,
    InitChunkedUploadRequest,
    InitChunkedUploadResponse,
    UploadChunkResponse,
    CodexLocalSessionsResponse,
    CodexDuplicateSessionsResponse,
    CodexMergeDuplicateSessionsResponse,
    CodexDesktopScriptResponse,
    CodexDesktopSyncRequest,
    CodexDesktopStatusResponse,
    CodexArchiveSessionResponse,
    DecryptedMessage,
    ForkBoundary,
    ForkPreviewResponse,
    CodexCollaborationMode,
    CopilotAgentMode,
    FileSearchResponse,
    MachinesResponse,
    MessageContextResponse,
    MessagesResponse,
    ClaudeImportSessionsResponse,
    ClaudeLocalSessionsResponse,
    CursorImportSessionsResponse,
    CursorLocalSessionsResponse,
    OpencodeImportSessionsResponse,
    OpencodeLocalSessionsResponse,
    DshImportSessionsResponse,
    DshLocalSessionsResponse,
    PermissionMode,
    PiImportSessionsResponse,
    PiLocalSessionsResponse,
    PushSubscriptionPayload,
    PushUnsubscribePayload,
    PushVapidPublicKeyResponse,
    SlashCommandsResponse,
    SkillsResponse,
    SpawnResponse,
    HubUpgradeRequest,
    HubUpgradeStatus,
    DbPruneDryRunResponse,
    DbPruneRunRequest,
    DbPruneStatus,
    SessionHistoryRetention,
    UpgradeRunnerRequest,
    UpgradeRunnerResponse,
    VisibilityPayload,
    BerrySessionExportResponse,
    HubHealthResponse,
    SessionResponse,
    SessionContentMatchesResponse,
    SessionTitleSuggestionResponse,
    ScratchlistSessionIdsResponse,
    SessionsResponse,
    SessionContentSearchResponse
} from '@/types/api'
import type {
    AgyModelsResponse,
    AgentAvailabilityResponse,
    AgentQuotasResponse,
    CodexModelsResponse,
    CursorMigrateOutcome,
    CursorMigrateToAcpRequest,
    CursorChatStoreStatus,
    CursorModelsResponse,
    DeleteUploadResponse,
    DshModelsResponse,
    HermesModelsResponse,
    FileReadResponse,
    GitCommandResponse,
    GrokModelsResponse,
    KimiModelsResponse,
    CopilotModelsResponse,
    GrokReasoningEffortResponse,
    CopilotReasoningEffortResponse,
    KimiReasoningEffortResponse,
    ListDirectoryResponse,
    MachineListDirectoryResponse,
    MachinePathsExistsResponse,
    OpencodeModelsResponse,
    OpencodeModelVariantsResponse,
    OpencodeReasoningEffortResponse,
    PiModelsResponse,
    ClaudeModelsResponse,
    QueuedStateResponse,
    SendMessageResponse,
    ReopenSessionResponse,
    SqliteStorageUsageResponse,
    HubSettingsResponse,
    UpdateHubSettingsRequest,
    UsageQuotasResponse,
    UsageSummaryResponse,
    UploadFileResponse
} from '@berry/protocol/apiTypes'
import type { CommandReceipt, SessionCommand } from '@berry/protocol/commands'
import {
    legacyCommand, readReceipt, sendCommandId, validateCommandId,
    type CommandInput, type CommandOptions, type CommandScope
} from './sessionCommands'
import { randomId } from '@/lib/randomId'
import { fetchThroughAuthProxy } from '@/api/authProxy'
import { FOLLOW_SESSION_REDIRECTS_HEADER } from '@berry/protocol'
import type { AttachedJobPrimaryState, SessionReadState, SessionReadStateRequest, AgentFlavor, MessageDeliveryMode } from '@berry/protocol'
import type { PasskeyListResponse, PasskeyBrowserStartRequest, PasskeyBrowserStartResponse, PasskeyBrowserExchangeResponse } from '@berry/protocol'

import type { CancelMessageResponse, ForceStopResponse, SteerQueuedMessageResponse, DeliverQueuedMessageNowResponse } from '@berry/protocol/schemas'
import type { TranscriptionMode, TranscriptionProvider, TranscriptionProviderInfo } from '@berry/protocol/voice'
import { deadlinePassed } from '@berry/protocol/wait'


export type RetryIndeterminateMessageResponse =
    | { status: 'retried' | 'already-queued' | 'retry-unavailable'; localId: string | null }
    | { status: 'invoked'; message: DecryptedMessage }
    | { status: 'not-found' }

export type ProviderCredentialSource = 'env' | 'settings' | 'none'

export interface MaskedCredentialStatus {
    configured: boolean
    source: ProviderCredentialSource
    hint: string | null
    editable: boolean
}

export interface TranscriptionCredentialStatus {
    openai: MaskedCredentialStatus
    elevenlabs: MaskedCredentialStatus
    deepgram: MaskedCredentialStatus
    groq: MaskedCredentialStatus
    openaiCompatible: {
        configured: boolean
        source: ProviderCredentialSource
        baseUrl: string | null
        model: string | null
        baseUrlEditable: boolean
        modelEditable: boolean
        apiKey: MaskedCredentialStatus
    }
    voiceBackends: {
        elevenlabs: MaskedCredentialStatus
        geminiLive: MaskedCredentialStatus
        qwenRealtime: MaskedCredentialStatus
    }
    /** Optional: older hub versions won't send this. */
    elevenLabsMaxDurationSeconds?: {
        value: number
        source: ProviderCredentialSource
        editable: boolean
    }
}

export interface TranscriptionCredentialsUpdate {
    openai?: string | null
    elevenlabs?: string | null
    deepgram?: string | null
    groq?: string | null
    openaiCompatible?: {
        baseUrl?: string | null
        model?: string | null
        apiKey?: string | null
    }
    geminiLive?: string | null
    qwenRealtime?: string | null
    /** null resets to the hub default (1800s) */
    elevenLabsMaxDurationSeconds?: number | null
}

// Keep scoped content-search bodies comfortably below the Hub's 256 KiB
// request limit. The remaining space covers the query, limit, and JSON body
// framing; callers still get one merged result set for large visible scopes.
export const CONTENT_SEARCH_SCOPE_CHUNK_BYTES = 192 * 1024

export function chunkContentSearchSessionIds(sessionIds: readonly string[]): string[][] {
    if (sessionIds.length === 0) return []

    const encoder = new TextEncoder()
    const chunks: string[][] = []
    let current: string[] = []
    let currentBytes = 2 // []

    for (const sessionId of sessionIds) {
        const itemBytes = encoder.encode(JSON.stringify(sessionId)).byteLength
        const separatorBytes = current.length > 0 ? 1 : 0
        if (
            current.length > 0
            && currentBytes + separatorBytes + itemBytes > CONTENT_SEARCH_SCOPE_CHUNK_BYTES
        ) {
            chunks.push(current)
            current = []
            currentBytes = 2
        }

        current.push(sessionId)
        currentBytes += (current.length > 1 ? 1 : 0) + itemBytes
    }

    if (current.length > 0) chunks.push(current)
    return chunks
}

export function mergeContentSearchResponses(
    responses: SessionContentSearchResponse[],
    limit: number
): SessionContentSearchResponse {
    const results = responses
        .flatMap(response => response.results)
        .sort((a, b) => (
            b.session.updatedAt - a.session.updatedAt
            || b.match.seq - a.match.seq
            || b.match.createdAt - a.match.createdAt
            || a.session.id.localeCompare(b.session.id)
        ))

    return {
        results: results.slice(0, limit),
        hasPotentiallyIncompleteResults: responses.some(response => response.hasPotentiallyIncompleteResults)
    }
}

export type ApiClientOptions = {
    baseUrl?: string
    /** Optional dynamic transport origin resolver (OPT-26). Defaults to `endpointPool` / `baseUrl`. */
    getTransportOrigin?: () => string | null
    /** Optional EndpointPool for resolving active transport origin and reporting failures (OPT-26). */
    endpointPool?: EndpointPool | null
    getToken?: () => string | null
    onUnauthorized?: (options?: { keepalive?: boolean }) => Promise<string | null>
    /**
     * W1.5 optional hook: when set, every REST request and `authenticate()`
     * is offered to it before the legacy transport. Used by rust mode to
     * route P0 calls through the core facade; absent in old mode.
     */
    legacyTransport?: LegacyTransport | null
}

export type { LegacyTransport, LegacyTransportRequest, LegacyTransportResponse } from '@/core-bridge/facade'

// W1.5 rust-mode transport registry. `undefined` = resolve lazily from the
// `?core=rust` flag; `null` = explicitly disabled; object = injected transport
// (tests / host). Never set in old mode, where the legacy chain is untouched.
let defaultLegacyTransport: LegacyTransport | null | undefined

export function setDefaultLegacyTransport(transport: LegacyTransport | null | undefined): void {
    defaultLegacyTransport = transport
}

/**
 * Synchronous decision for the common case: in `old` mode this returns null
 * without any await, so the legacy fetch path (and its synchronous timing
 * that tests and callers rely on) is byte-for-byte unchanged.
 * `undefined` means rust mode is enabled and the facade must be loaded from
 * its singleton: the facade is re-read on every call because `dispose()` (on
 * logout / token change) replaces the singleton, and a cached reference would
 * leave REST requests talking to a disposed facade while SSE subscribes to a
 * new one.
 */
export function immediateLegacyTransport(explicit: LegacyTransport | null): LegacyTransport | null | undefined {
    if (explicit) return explicit
    if (defaultLegacyTransport !== undefined) return defaultLegacyTransport
    if (!isCoreModeEnabled()) return null
    return undefined
}

export async function loadRustLegacyTransport(): Promise<LegacyTransport> {
    const mod = await import('@/core-bridge/facade')
    const facade = mod.getDefaultCoreFacade()
    if (!facade) {
        throw new Error('Rust core bridge is unavailable (core mode is enabled but the facade failed to initialise)')
    }
    return facade
}

export function authFailureStatusText(status: number): string {
    switch (status) {
        case 400: return 'Bad Request'
        case 401: return 'Unauthorized'
        case 403: return 'Forbidden'
        case 404: return 'Not Found'
        case 409: return 'Conflict'
        case 429: return 'Too Many Requests'
        case 500: return 'Internal Server Error'
        case 501: return 'Not Implemented'
        case 502: return 'Bad Gateway'
        case 503: return 'Service Unavailable'
        default: return 'Error'
    }
}

export type ErrorPayload = {
    error?: unknown
    code?: unknown
}

/**
 * The sentence `request()` throws when the token was rejected and a refresh did
 * not bring one back. Not an `ApiError` on purpose — no status, no body, nothing
 * a caller could retry — but a caller that has words for it can tell it apart by
 * this constant rather than by matching a string of its own (2026-12-11 audit,
 * C15: a page showed this English sentence under a Chinese dialog).
 */
export const SESSION_EXPIRED_MESSAGE = 'Session expired. Please sign in again.'

export function parseErrorCode(bodyText: string): string | undefined {
    try {
        const parsed = JSON.parse(bodyText) as ErrorPayload
        if (typeof parsed.code === 'string') return parsed.code
        if (typeof parsed.error === 'string') return parsed.error
        return undefined
    } catch {
        return undefined
    }
}

export function parseErrorDisplay(bodyText: string): string | undefined {
    try {
        const parsed = JSON.parse(bodyText) as ErrorPayload
        if (typeof parsed.error === 'string' && parsed.error.trim().length > 0) return parsed.error
        return undefined
    } catch {
        return undefined
    }
}

/**
 * User-facing message for a failed API call: unwrap the hub's human error
 * string instead of leaking the raw `HTTP <status>: <body>` envelope.
 */
export function apiErrorMessage(error: unknown, fallback: string): string {
    if (!(error instanceof ApiError)) {
        return error instanceof Error && error.message.trim().length > 0 ? error.message : fallback
    }
    return parseErrorDisplay(error.body ?? '') ?? error.code?.trim() ?? fallback
}

export class ApiError extends Error {
    commandId?: string
    status: number
    code?: string
    body?: string

    constructor(message: string, status: number, code?: string, body?: string) {
        super(message)
        this.name = 'ApiError'
        this.status = status
        this.code = code
        this.body = body
    }
}

/**
 * The page stopped waiting for the hub's answer to a request that changes something. Whether the hub
 * had done the thing by then is not known: it may have, and what it says of it still arrives.
 */
export class ApiTimeoutError extends Error {
    commandId?: string
    readonly timedOut = true

    constructor(readonly method: string, readonly timeoutMs: number) {
        super(`No answer from the hub within ${Math.round(timeoutMs / 1000)}s: ${method}`)
        this.name = 'ApiTimeoutError'
    }
}

/**
 * How long the page waits for one session's restart (`POST /api/sessions/:id/restart`): the hub ends the
 * process and opens the session again before it answers, which is the RPC it waits 30 s for
 * (`DEFAULT_RPC_TIMEOUT_MS`, `shared/src/rpcMethods.ts`) plus the 15 s it gives the new process to say it came
 * (`restartConfig.processCameMs`, `hub/src/sync/syncEngine.ts`). A hub that never answers is then an error the
 * dialog can say, rather than a confirm stuck on "Starting…" with both of its buttons disabled (2026-12-11 audit).
 */
export const SESSION_RESTART_REQUEST_TIMEOUT_MS = 45_000

/**
 * How long the page waits for the hub's answer to a request that changes something. An answer lost
 * on the way would otherwise leave the request hanging until the browser gave up on the connection,
 * with the row it took away gone and nothing said. Most of what the hub asks of a CLI it waits 30s
 * for itself, and answers with a reason when that runs out.
 */
export const WRITE_REQUEST_TIMEOUT_MS = 30_000

/**
 * How long the page waits for the hub's answer to a model picked for a session
 * (`setModel`). Longer than an ordinary write, by the hub's own longest ordinary
 * path for it: first up to 4 s for the session's process to say what it can do
 * with the hub's model catalog (`SyncEngine.CAPABILITY_WAIT_MS`, in
 * `hub/src/sync/syncEngine.ts`; only a process that has not said yet is waited
 * for), then the SetSessionConfig RPC the hub waits 30 s for
 * (`DEFAULT_RPC_TIMEOUT_MS`, in `shared/src/rpcMethods.ts`). The session's process
 * answers once it has taken the plan in — it does not wait for the Claude Code
 * restart that the next prompt starts — so only a process that is slow to answer at
 * all takes the hub past 30 s; when it does, a page that had given up at the
 * ordinary 30 s said "no answer" of a switch that landed a moment later. The two numbers are mirrored here: change
 * them together. (`setModelReasoningEffort` and `setEffort` are not picks and keep
 * the ordinary timeout.)
 */
export const MODEL_SWITCH_TIMEOUT_MS = 40_000

/**
 * Default timeout for read requests (GET / HEAD). Prevents half-open or stalled connections
 * from hanging indefinitely; callers streaming or downloading large exports may pass `timeoutMs: null`.
 */
export const READ_REQUEST_TIMEOUT_MS = 25_000

/**
 * Minimum hidden duration before returning to foreground triggers a sweep of in-flight
 * read requests whose wall-clock deadline expired while OS sleep froze `setTimeout`.
 */
export const SLEEP_WAKE_CLEANUP_THRESHOLD_MS = 15_000

/**
 * Default timeout for generated inline media (`GET /api/sessions/:id/generated-images/:id`).
 * Prevents half-open or stalled CLI RPC transfers from hanging indefinitely on weak networks.
 */
export const GENERATED_IMAGE_TIMEOUT_MS = 25_000

export type GeneratedImageRequestOptions = {
    signal?: AbortSignal
    timeoutMs?: number | null
}

/** 一次传输的进度：已收字节与总字节（服务端没给 Content-Length 时为 null）。 */
export type TransferProgress = { loaded: number; total: number | null }

export type RequestSignalOptions = {
    signal?: AbortSignal
    timeoutMs?: number | null
    /** 下载进度回调：给了它，响应体按流读取，边读边报字节数（见 `readBodyWithProgress`）。 */
    onProgress?: (progress: TransferProgress) => void
}

/**
 * What a request is sent with: what fetch takes, and `timeoutMs`, how long to wait for the answer
 * in place of `WRITE_REQUEST_TIMEOUT_MS` / `READ_REQUEST_TIMEOUT_MS` — `null` to wait for as long
 * as it takes, for what may legitimately take longer: a body still on its way up, a large export,
 * or a process to start.
 */
export type ApiRequestInit = RequestInit & {
    timeoutMs?: number | null
    /**
     * What to answer when the hub replies `304 Not Modified` — the bytes the
     * caller already holds, since a `304` carries none — and, by being present,
     * what makes this read *conditional*: the `ETag` of this identity's last
     * answer on this path goes out as `If-None-Match`.
     *
     * Both halves are one switch on purpose. A `304` is only honest for a caller
     * that can produce the bytes, and this hub puts weak validators on several
     * read routes (`/api/sessions`, `/api/sessions/:id`, `/api/machines`, …): a
     * client that asked without being able to answer would turn a read into
     * `undefined` at the call site. Callers that say nothing here keep the
     * unconditional read they have always had.
     *
     * Which bytes a `304` means is the caller's call, and it must be the bytes
     * the page *currently* holds — not a snapshot taken when the validator was
     * minted. The hub's `304` says its own projection is unchanged; it says
     * nothing about SSE patches this page applied since, and re-answering with
     * the older snapshot would put back rows SSE has since removed.
     */
    onNotModified?: () => unknown
}

/**
 * One remembered validator: the `ETag` the hub answered with, the bytes it
 * stood for, and the identity that obtained it.
 *
 * Kept per request path, in one small map (only reads that opted in by passing
 * `onNotModified` are ever stored). Everything a `304` needs is here, because a
 * `304` carries none of it.
 */
export type ConditionalRead = {
    /** Who presented this validator; nothing of it may outlive that identity. */
    identity: string
    /** The hub's weak validator, verbatim (`W/"…"`). */
    etag: string
    /** The body the hub called current at that `ETag`. */
    body: unknown
}

export type Wait = {
    /** The signal the request goes out with; none when there is nothing to abort it for. */
    signal?: AbortSignal
    /** Whether the wait ran out: the request is over for this page, whatever the hub goes on to do. */
    gaveUp: () => boolean
    /** Ends the watch: the answer came, or the caller took the request back. */
    stopWaiting: () => void
}

export const NOTHING_TO_STOP: Wait = { gaveUp: () => false, stopWaiting: () => {} }

export type TrackedReadWait = {
    startedAt: number
    waitMs: number
    expireNow: () => void
}

export const inFlightReadWaits = new Set<TrackedReadWait>()
let pageHiddenAt: number | null = null
let sleepWakeListenerInstalled = false

export function reapExpiredReadWaits(now: number): void {
    for (const entry of [...inFlightReadWaits]) {
        if (now - entry.startedAt >= entry.waitMs) {
            entry.expireNow()
        }
    }
}

export function handleDocumentVisibilityForReadWaits(): void {
    if (typeof document === 'undefined') return
    if (document.visibilityState === 'hidden') {
        if (pageHiddenAt === null) {
            pageHiddenAt = Date.now()
        }
        return
    }
    if (document.visibilityState === 'visible' && pageHiddenAt !== null) {
        const hiddenMs = Date.now() - pageHiddenAt
        pageHiddenAt = null
        if (hiddenMs >= SLEEP_WAKE_CLEANUP_THRESHOLD_MS) {
            reapExpiredReadWaits(Date.now())
        }
    }
}

export function ensureSleepWakeListener(): void {
    if (sleepWakeListenerInstalled || typeof document === 'undefined') return
    sleepWakeListenerInstalled = true
    if (document.visibilityState === 'hidden') {
        pageHiddenAt = Date.now()
    }
    document.addEventListener('visibilitychange', handleDocumentVisibilityForReadWaits)
}

/**
 * Watches one request's wait for its answer. With no wait and no signal of the caller's the request
 * goes out as it is; with both, it goes out with a signal that aborts when either does, with the
 * reason of the one that did — the caller's cancel stays a cancel, and the wait running out is known
 * here as that. (`AbortSignal.any` is not in every browser the page runs in.)
 */
export function beginWait(
    callerSignal: AbortSignal | null | undefined,
    waitMs: number | null,
    trackSleepExpiry: boolean = false
): Wait {
    if (waitMs === null) return callerSignal ? { ...NOTHING_TO_STOP, signal: callerSignal } : NOTHING_TO_STOP
    const own = new AbortController()
    let gaveUp = false
    let tracked: TrackedReadWait | undefined
    const triggerTimeout = () => {
        if (timer !== undefined) {
            clearTimeout(timer)
            timer = undefined
        }
        if (tracked) {
            inFlightReadWaits.delete(tracked)
            tracked = undefined
        }
        if (gaveUp) return
        gaveUp = true
        // What `AbortSignal.timeout()` rejects with too: a request the page gave up on tells apart from one it cancelled.
        own.abort(new DOMException('No answer in time', 'TimeoutError'))
    }
    let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(triggerTimeout, waitMs)
    if (trackSleepExpiry) {
        ensureSleepWakeListener()
        tracked = {
            startedAt: Date.now(),
            waitMs,
            expireNow: triggerTimeout
        }
        inFlightReadWaits.add(tracked)
    }
    const stopWaiting = () => {
        if (timer !== undefined) clearTimeout(timer)
        timer = undefined
        if (tracked) {
            inFlightReadWaits.delete(tracked)
            tracked = undefined
        }
    }
    if (!callerSignal) return { signal: own.signal, gaveUp: () => gaveUp, stopWaiting }
    const either = new AbortController()
    const onCallerAbort = () => either.abort(callerSignal.reason)
    const onOwnAbort = () => either.abort(own.signal.reason)
    // A signal aborted already does not say so again: the request is not to go out at all.
    if (callerSignal.aborted) onCallerAbort()
    else callerSignal.addEventListener('abort', onCallerAbort, { once: true })
    own.signal.addEventListener('abort', onOwnAbort, { once: true })
    return {
        signal: either.signal,
        gaveUp: () => gaveUp,
        stopWaiting: () => {
            stopWaiting()
            callerSignal.removeEventListener('abort', onCallerAbort)
            own.signal.removeEventListener('abort', onOwnAbort)
        },
    }
}

/** Conversation rows a short latest page must contain before the hub stops widening it. */
export const FIRST_PAINT_MIN_CONVERSATION = 1

/**
 * How long a page started on the tap (first page or reconcile's fingerprint list) waits for the
 * session to ask for it. This is the least it waits, and all it waits on a line that answers
 * quickly.
 */
export const PREFETCHED_PAGE_TTL_MS = 5_000
/**
 * The most it waits, however slow the line showed itself to be: a page read half a minute ago
 * is not the conversation as it is now.
 */
export const PREFETCHED_PAGE_TTL_MAX_MS = 30_000
/**
 * How many times the line's recent page time a page started on the tap waits for its reader.
 * The list that leaves next to the first page is asked for once that page has landed: on a
 * line where a page takes six seconds the list was dropped after five and read twice
 * (measured: it came at 452 ms, the first page at 6 s, and the list was asked for again at
 * 6.04 s). Four leaves room for a first page slower than the line's average.
 */
export const PREFETCHED_PAGE_TTL_PAGE_TIMES = 4
/** How much the latest page counts against the ones before it in the line's recent page time. */
export const PAGE_TIME_EWMA_ALPHA = 0.5

/**
 * A request the page cut on purpose, because something took its place before the answer
 * came: another request for the same page, a newer sync of the window, a new tap. Not a
 * line that failed and not a page that timed out.
 */
export class SupersededRequestError extends Error {
    readonly superseded = true

    constructor(what: string) {
        super(what)
        this.name = 'SupersededRequestError'
    }
}

export type MessagesPageOptions = {
    beforeSeq?: number | null
    beforeAt?: number | null
    afterSeq?: number | null
    afterAt?: number | null
    untilSeq?: number | null
    untilAt?: number | null
    epoch?: number | null
    limit?: number
    /** Latest pages only: the hub widens the page to the full size when
     *  fewer than this many conversation rows are in it (tool-only tail).
     *  Short latest pages ask for one conversation row unless told otherwise. */
    minConversation?: number
    /** When true, appends `previewMode=1` so collapsible tool/thinking payloads
     *  are truncated on first paint and expanded on demand via `getMessage`. */
    previewMode?: boolean
}

// Speculative pages are a small in-memory handoff, never durable history.
// The normal (shorter, adaptive) tap TTL still applies once promoted.
export const WARM_PAGE_TTL_MS = 30_000
export const MAX_WARM_PAGES = WARM_BUDGET.perScope
export const MAX_WARM_PAGE_BYTES = WARM_BUDGET.perWindowBytes
export const WARM_PAGE_BUDGET = WARM_BUDGET.totalBytes

export type PrefetchedPage = {
    sessionId: string
    /** A tap takes ownership and detaches the scheduler's cancellation. */
    warm?: { version: string; bytes: number; detach: () => void }
    warmExpiresAt?: number
    headersArrived?: () => boolean
    stillRelevant?: () => boolean
    isCurrent: () => boolean
    /** The query the page answers, the client's own `withRowHashes` included. */
    query: string
    at: number
    response: Promise<MessagesResponse>
    /** Cuts the request. */
    abort: (reason: unknown) => void
}

/** A page answered as its fingerprint list (`page.rowHashes`). */
export type ListResponse = MessagesResponse & { page: { rowHashes: NonNullable<MessagesResponse['page']['rowHashes']> } }

/** What a restart of one session asks of the hub (`POST /api/sessions/:id/restart`). */
export type SessionRestartRequest = import('@berry/protocol/schemas').SingleSessionRestartRequest

/** What a restart of one session came to: restarted, or left alone with the hub's reason. */
export type SessionRestartResponse = {
    forced?: true
    releasedBusy?: ('thinking' | 'requests' | 'derived_tool_work' | 'session_job')[]
    ok: boolean
    outcome: 'restarted' | 'skipped' | 'failed'
    reason?: string
    code?: string
    ms?: number
    beforeHostPid?: number
    afterHostPid?: number
}

/** One session of a restart-all run, as the run reports it. */
export type SessionRestartRunResult = {
    sessionId: string
    machineId: string
    flavor: string
    status: 'queued' | 'ending' | 'resuming' | 'restarted' | 'skipped' | 'failed'
    /** The hub's own words for a skip or a failure; its `code` is what the page can say in its language. */
    reason?: string
    code?: string
    ms?: number
    beforeHostPid?: number
    afterHostPid?: number
}

/** A restart of many sessions, run in the hub's own process. `state === 'running'` is the one to keep watching. */
export type SessionRestartRun = {
    runId: string
    state: 'running' | 'done' | 'cancelled' | 'timed_out'
    total: number
    done: number
    startedAt: number
    finishedAt?: number
    results: SessionRestartRunResult[]
}

export function isSessionRestartRun(value: unknown): value is SessionRestartRun {
    if (value === null || typeof value !== 'object') return false
    const run = value as Partial<SessionRestartRun>
    return typeof run.runId === 'string'
        && typeof run.state === 'string'
        && typeof run.total === 'number'
        && typeof run.done === 'number'
        && Array.isArray(run.results)
}

/**
 * The run a `410 Gone` (`run_expired`) carries: how it ended, with the
 * per-session results.
 *
 * A run is kept for a while after it ends and then dropped (`RESTART_RUNS_KEPT`,
 * `RESTART_RUN_KEEP_MS` in the hub), and a hub started again forgets every run
 * it had. A page polling one of those used to get a `404`, which cannot be told
 * apart from "this id never existed": it retried for half a minute and then said
 * it could not see a run that had been over for an hour, with none of the
 * per-session results it was promised (2026-12-11 audit, R2-01). The tombstone
 * is the hub saying "this run ended, here is what came of it".
 *
 * `null` for anything that is not that answer — including the `404`, which is a
 * run this hub never knew (a stray id, another hub's page).
 */
export function expiredSessionRestartRun(error: unknown): SessionRestartRun | null {
    if (!(error instanceof ApiError) || error.status !== 410) return null
    try {
        const parsed = JSON.parse(error.body ?? '') as { run?: unknown }
        return isSessionRestartRun(parsed.run) ? parsed.run : null
    } catch {
        return null
    }
}

/** What a restart-all asks of the hub: everything it would restart, or only these machines / sessions. */
export type SessionRestartAllRequest = {
    machineIds?: string[]
    sessionIds?: string[]
    includeBusy?: boolean
    /** Answer the plan and start nothing. */
    dryRun?: boolean
}

/**
 * What a restart-all would do, as the hub's own plan counts it: `queued` is the
 * number of sessions a run would actually restart, and `byReason` says why the
 * rest are left alone. A page that showed the count of *online* sessions instead
 * promised a restart for every one of them, while the plan was leaving most of
 * them alone (2026-12-11 audit, R-14/C5).
 */
export type SessionRestartPlanCounts = {
    total: number
    queued: number
    skipped: number
    byReason: Record<string, number>
    /**
     * Of `queued`, how many sessions still show a `running` background job whose
     * supervisor stopped reporting. Nothing is under way — the session is
     * restarted — but a restart does not clear that meter, and the confirm says so
     * rather than promising a clean sheet (2026-12-11 audit, I-4).
     *
     * Optional: a hub from before the field cannot say, and a page that read a
     * missing number as zero would claim there is nothing to say.
     */
    staleJobs?: number
    /**
     * The records behind `staleJobs`, when the hub names them: one entry per session, enough for `clear-stale` to
     * remove exactly what the confirm showed. It rides on the counts rather than in a second field because the confirm
     * reads one answer — the same dry run — and a page holding the count without the records could only say "there is
     * no way to clear this" (2026-12-11 audit, I-4).
     */
    staleMeters?: SessionRestartStaleJob[]
}

/**
 * The record `POST /api/sessions/:id/jobs/:key/clear-stale` is asked to remove, as the page was shown it: the key in the
 * path and the generation, start and heartbeat in the body. The hub compares all four with the row it holds and answers
 * `409 job_changed` rather than removing a record nobody confirmed — a key reused by a newer run, or a heartbeat that
 * moved on, is a different record (2026-12-11 audit, I-4).
 */
export type SessionJobObservation = {
    key: string
    runId?: string
    startedAt: number
    heartbeatAt: number
}

/**
 * One background-job meter a restart plan names as stale: its session's `session_jobs` row still says `running` while
 * the supervisor that owns it stopped reporting. Nothing is under way — the restart is not held back by it — but a
 * restart does not clear it either, so the confirm offers to, and the offer needs the whole record rather than a count
 * (2026-12-11 audit, I-4).
 */
export type SessionRestartStaleJob = {
    sessionId: string
    /** The job's key, as `clear-stale` takes it in its path. */
    jobKey: string
    /**
     * The generation the key belongs to. Absent when the row was written without one (`StaleJobMeter.runId` is
     * optional): the clear then names none, and a hub that does have a generation refuses a caller that has none
     * (`job_changed`) rather than removing another run's meter.
     */
    runId?: string
    startedAt: number
    heartbeatAt: number
}

export function stringOrNull(value: unknown): string | null {
    return typeof value === 'string' && value.length > 0 ? value : null
}

export function finiteOrNull(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * The stale meters a dry run's `plan` names, read from `decisions[].staleJob` — the records behind the `jobStale`
 * decisions. Read defensively: a hub from before the field cannot say, and one malformed row must not cost the confirm
 * the entries it can read. An empty list is the ordinary answer for a hub whose meters are all live.
 */
export function staleJobMetersOf(plan: unknown): SessionRestartStaleJob[] {
    if (plan === null || typeof plan !== 'object') return []
    const decisions = (plan as { decisions?: unknown }).decisions
    if (!Array.isArray(decisions)) return []
    const meters: SessionRestartStaleJob[] = []
    for (const decision of decisions) {
        if (decision === null || typeof decision !== 'object') continue
        const row = decision as { sessionId?: unknown; staleJob?: unknown }
        const sessionId = stringOrNull(row.sessionId)
        if (sessionId === null || row.staleJob === null || typeof row.staleJob !== 'object') continue
        const job = row.staleJob as { key?: unknown; jobKey?: unknown; runId?: unknown; startedAt?: unknown; heartbeatAt?: unknown }
        const jobKey = stringOrNull(job.key) ?? stringOrNull(job.jobKey)
        const startedAt = finiteOrNull(job.startedAt)
        const heartbeatAt = finiteOrNull(job.heartbeatAt)
        // A generation the hub did not write is absent, not empty; one it wrote wrong is a record this page will not
        // claim to be able to clear.
        const runId = job.runId === undefined ? undefined : stringOrNull(job.runId)
        if (jobKey === null || runId === null || startedAt === null || heartbeatAt === null) continue
        meters.push({ sessionId, jobKey, ...(runId === undefined ? {} : { runId }), startedAt, heartbeatAt })
    }
    return meters
}

/** The hub's answer to a restart-all that started: the run to watch. */
export type SessionRestartRunStarted = {
    runId: string
    status: 'queued' | 'running'
}

export const TIMELINE_PROJECTION = 'messages.v1'
export const TIMELINE_BASE_TTL_MS = 5 * 60_000

export type TimelineBaseline = {
    next: string
    epoch: number
    manifest: ReadonlyMap<string, string>
}

export type TimelineScope = {
    token: string
    origin: string | null
    // One fixed projection per client; the entry object also owns the request generation.
    sessions: Map<string, { baseline?: TimelineBaseline; expires: number }>
}

/**
 * The range/batch capabilities bootstrap advertised, bound to the credentials
 * and transport origin that answered — the same isolation the timeline read
 * scope uses. Each number is checked exactly: a hub that advertises another
 * version of `timelineRange` is a hub this client must not speak the contract
 * to, not one whose meaning it can guess. They stand alone: `timelineRange`
 * needs no `timelineRead`, and the batch routes answer for themselves.
 */
export type TimelineFeatures = {
    token: string
    origin: string | null
    timelineRange: boolean
    previewBatch: boolean
    changeCheck: boolean
}

export function matchesTimelineBaseline(
    response: import('@berry/protocol/timeline').TimelineQueryResponse,
    prior: TimelineBaseline | undefined
): boolean {
    const { page, messages, result } = response
    if (result === 'replace' || result === 'reset') return true
    if (!prior || page.epoch !== prior.epoch) return false
    if (result === 'unchanged') {
        if (page.rowHashes.length !== prior.manifest.size) return false
        const ids = prior.manifest.keys()
        return page.rowHashes.every(({ id, hash }) => id === ids.next().value && prior.manifest.get(id) === hash)
    }
    // The window can contain newer SSE rows or history outside the prior tail.
    // A patch may only omit rows in both the token's manifest and that window.
    const supplied = new Set(messages.map(row => row.id))
    return page.rowHashes.every(({ id, hash }) => supplied.has(id) || prior.manifest.get(id) === hash)
}

export type TimelineRangeIntent = import('@berry/protocol/timeline').TimelineRangeQuery['intent']
export type RangePageIntent = Extract<TimelineRangeIntent, { kind: 'before' | 'after' }>

/**
 * The range intent a page option set maps onto, or null when the options are
 * not a range page (a latest page — the GET's widening owns those — or a
 * cursor pair the contract cannot express). Self-contained: a range page
 * never carries a base token, so nothing local can make its answer stale.
 */
export function timelineRangeIntent(options: MessagesPageOptions): RangePageIntent | null {
    const { limit } = options
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MESSAGES_PAGE_MAX) return null
    if (options.beforeAt != null && options.beforeSeq != null && options.afterAt == null && options.afterSeq == null) {
        return { kind: 'before', cursor: { at: options.beforeAt, seq: options.beforeSeq }, limit }
    }
    if (options.afterAt != null && options.afterSeq != null && options.beforeAt == null && options.beforeSeq == null) {
        const intent: { kind: 'after'; cursor: { at: number; seq: number }; limit: number; until?: { at: number; seq: number }; epoch?: number }
            = { kind: 'after', cursor: { at: options.afterAt, seq: options.afterSeq }, limit }
        if (options.untilAt != null && options.untilSeq != null) {
            intent.until = { at: options.untilAt, seq: options.untilSeq }
        }
        if (typeof options.epoch === 'number') {
            intent.epoch = options.epoch
        }
        return intent
    }
    return null
}

/** Only the answer the hub signs with its own `code` revokes a capability; prose never does. */
export function isTimelineUnavailableAnswer(error: unknown): boolean {
    return explicitCode(error, 409, 'timeline_unavailable')
}

export function explicitCode(error: unknown, status: number, code: string): boolean {
    if (!(error instanceof ApiError) || error.status !== status || error.code !== code) return false
    try {
        return error.body !== undefined && JSON.parse(error.body)?.code === code
    } catch {
        return false
    }
}

export type AgentDirectoryRequest = Pick<AgentDirectory, 'scope' | 'id' | 'flavor' | 'section'> & {
    cwd?: string
    refresh?: boolean
}

export type DirectoryOptions = Pick<ApiRequestInit, 'signal' | 'timeoutMs'>

export function directoryPaths({ scope, id, flavor, section, cwd, refresh }: AgentDirectoryRequest) {
    const base = `/api/${scope}s/${encodeURIComponent(id)}`
    const suffix = { models: 'models', efforts: 'reasoning-effort-options', variants: 'model-variants' }[section]
    const query = [cwd !== undefined ? `cwd=${encodeURIComponent(cwd)}` : '', refresh ? 'refresh=true' : '']
        .filter(Boolean).join('&')
    return {
        directory: `${base}/agent-directory?flavor=${encodeURIComponent(flavor)}&section=${section}${query ? `&${query}` : ''}`,
        legacy: `${base}/${flavor}-${suffix}${query ? `?${query}` : ''}`
    }
}

