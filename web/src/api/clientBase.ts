import type { AttendedUpgradesResponse, MachineRecoveryResponse } from '@berry/protocol/apiTypes'
import type { AgentDirectory, AgentProfile } from '@berry/protocol/agentDirectory'
import { HUB_CLOCK_HEADER, HubClock, parseHubClockHeader } from '@/lib/hubClock'
import { getConfiguredEndpointPool, isTransportFailureStatus, type EndpointPool } from '@/lib/endpointPool'
// `decodeJwtClaims` reads the token's `ns` (tenant) claim — half of the identity a remembered validator is bound
// to (`noteConditionalIdentity`). `offlineCache` pulls in nothing from this module, so there is no cycle.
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
import { isCoreModeEnabled, resolveCoreConfig } from '@/core/mode'
import type { LegacyTransport } from '@/core-bridge/facade'
import { CoreBridgeError, parseErrorPayload, toLegacyErrorBody } from '@/core/transport'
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

import type { CancelMessageResponse, ForceStopResponse, SteerQueuedMessageResponse, DeliverQueuedMessageNowResponse } from '@berry/protocol/schemas'
import { deadlinePassed } from '@berry/protocol/wait'

import type { CoreNativeTransport, CoreV1RawInit, CoreV1RawResponse, CoreV1RequestInit } from './coreNative'
import { ApiError, ApiTimeoutError, READ_REQUEST_TIMEOUT_MS, SESSION_EXPIRED_MESSAGE, WRITE_REQUEST_TIMEOUT_MS, authFailureStatusText, beginWait, chunkContentSearchSessionIds, immediateLegacyTransport, loadRustLegacyTransport, mergeContentSearchResponses, parseErrorCode, parseErrorDisplay } from './clientTypes'
import type { ApiClientOptions, ApiRequestInit, ConditionalRead, PrefetchedPage, TimelineFeatures, TimelineScope } from './clientTypes'

let directoryGeneration = 0

/**
 * The body a legacy bridge route receives: JSON text stays text; binary upload
 * chunks (Blob / ArrayBuffer / typed array — including a typed array created in
 * another JS realm, so `instanceof` is avoided) become bytes. Dropping the body
 * made chunked attachment uploads send 0 bytes and the hub answer 400
 * `upload_invalid_chunk`.
 */
async function legacyTransportBody(body: unknown): Promise<string | Uint8Array | null> {
    if (body === undefined || body === null) return null
    if (typeof body === 'string') return body
    if (ArrayBuffer.isView(body)) {
        const view = body as ArrayBufferView
        return new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
    }
    if (Object.prototype.toString.call(body) === '[object ArrayBuffer]') {
        return new Uint8Array(body as ArrayBuffer)
    }
    if (typeof Blob !== 'undefined' && body instanceof Blob) {
        if (typeof body.arrayBuffer === 'function') {
            return new Uint8Array(await body.arrayBuffer())
        }
        return await new Promise<Uint8Array>((resolve, reject) => {
            const reader = new FileReader()
            reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer))
            reader.onerror = () => reject(reader.error ?? new Error('could not read the upload chunk'))
            reader.readAsArrayBuffer(body)
        })
    }
    return null
}

export class ApiClientBase {
    /** Return the current auth token (for WebSocket query-param auth). */
    getAuthToken(): string | null {
        return this.getToken ? this.getToken() : this.token
    }
    protected directoryScope?: { token: string; origin: string | null; generation: number }
    protected directoryListeners = new Set<() => void>()
    protected directoryUnavailable = false

    protected setDirectoryScope(identity?: { token: string; origin: string | null }): void {
        if (this.directoryScope?.token === identity?.token && this.directoryScope?.origin === identity?.origin) return
        this.directoryUnavailable = false
        this.directoryScope = identity && { ...identity, generation: ++directoryGeneration }
        for (const listener of this.directoryListeners) listener()
    }

    // Opaque query key: keep credentials out of the React Query cache.
    readonly agentDirectoryGeneration = (): number => {
        const scope = this.directoryScope
        return scope && scope.token === this.getAuthToken() && scope.origin === this.getActiveTransportOrigin()
            ? scope.generation : 0
    }

    readonly subscribeAgentDirectory = (listener: () => void) => {
        this.directoryListeners.add(listener)
        return () => { this.directoryListeners.delete(listener) }
    }

    protected bootstrapGeneration = 0
    protected commandScope?: CommandScope

    protected currentCommands(token = this.getAuthToken(), origin = this.getActiveTransportOrigin()): CommandScope | undefined {
        const held = this.commandScope
        if (held && (held.token !== token || held.origin !== origin)) this.commandScope = undefined
        return this.commandScope
    }

    sessionCommandsAvailable(): boolean {
        return !!this.currentCommands()
    }

    protected timeline: TimelineScope | undefined
    protected timelineFeatures: TimelineFeatures | undefined

    protected currentTimelineFeatures(token = this.getAuthToken(), origin = this.getActiveTransportOrigin()): TimelineFeatures | undefined {
        const held = this.timelineFeatures
        if (held && (held.token !== token || held.origin !== origin)) {
            this.timelineFeatures = undefined
            return undefined
        }
        return held
    }

    /** Whether the hub negotiated `timelineRange: 1` for this client's current credentials and transport. */
    timelineRangeAvailable(): boolean {
        return this.currentTimelineFeatures()?.timelineRange === true
    }

    /** Whether the hub negotiated `previewBatch: 1` for this client's current credentials and transport. */
    previewBatchAvailable(): boolean {
        return this.currentTimelineFeatures()?.previewBatch === true
    }

    /** Whether the hub negotiated `changeCheck: 1` for this client's current credentials and transport. */
    changeCheckAvailable(): boolean {
        return this.currentTimelineFeatures()?.changeCheck === true
    }

    /** A batch or range route answered its explicit disabled verdict: stop speaking that contract. */
    protected revokeTimelineFeature(feature: 'timelineRange' | 'previewBatch' | 'changeCheck'): void {
        const held = this.timelineFeatures
        if (held) this.timelineFeatures = { ...held, [feature]: false }
    }

    protected currentTimeline(token = this.getAuthToken(), origin = this.getActiveTransportOrigin()): TimelineScope | undefined {
        const scope = this.timeline
        if (scope && (scope.token !== token || scope.origin !== origin)) {
            this.timeline = undefined
        }
        return this.timeline
    }

    readonly hubClock = new HubClock()
    protected token: string
    /** Logical Hub origin: anchors credentials, ReadStateScope, and QueryCache identity. */
    protected readonly baseUrl: string | null
    protected readonly getTransportOriginFn: (() => string | null) | null
    protected readonly endpointPool: EndpointPool | null
    protected readonly getToken: (() => string | null) | null
    protected readonly onUnauthorized: ((options?: { keepalive?: boolean }) => Promise<string | null>) | null
    protected readonly legacyTransport: LegacyTransport | null
    /**
     * Validators this client may present on a read (`If-None-Match`), by request
     * path — the paths whose callers pass `onNotModified`, nothing else.
     */
    protected readonly conditionalReads = new Map<string, ConditionalRead>()
    /** The identity the entries in `conditionalReads` belong to; see `noteConditionalIdentity`. */
    protected conditionalIdentity: string | null = null
    /** The token `conditionalIdentity` was derived from — decoding a JWT per poll is waste. */
    protected conditionalIdentityToken: string | null | undefined = undefined
    /** Pages started before anything asked for them (`prefetchMessages`,
     *  `prefetchReconcileManifest`), by session and query: the first page and
     *  the reconcile's fingerprint list of one open are in flight together. */
    protected readonly prefetchedPages = new Map<string, PrefetchedPage>()
    /**
     * How long a page of messages took to come, lately: an average over the pages that landed,
     * the latest counting most. Null until the first one lands. Read by `prefetchedPageTtlMs`.
     */
    protected pageTimeEwma: number | null = null

    constructor(token: string, options?: ApiClientOptions) {
        this.token = token
        this.baseUrl = options?.baseUrl ?? null
        this.getTransportOriginFn = options?.getTransportOrigin ?? null
        this.endpointPool = options?.endpointPool ?? null
        this.getToken = options?.getToken ?? null
        this.onUnauthorized = options?.onUnauthorized ?? null
        this.legacyTransport = options?.legacyTransport ?? null
    }

    protected static prefetchedKey(sessionId: string, query: string): string {
        return `${sessionId}?${query}`
    }

    protected resolvePool(): EndpointPool | null {
        if (this.endpointPool) {
            return this.endpointPool
        }
        if (this.baseUrl) {
            return getConfiguredEndpointPool(this.baseUrl)
        }
        return null
    }

    /** Returns the logical Hub origin bound to credentials and cache scopes. */
    getLogicalHubOrigin(): string | null {
        return this.baseUrl
    }

    /** Returns the active transport origin used for outgoing HTTP requests. */
    getActiveTransportOrigin(): string | null {
        if (this.getTransportOriginFn) {
            return this.getTransportOriginFn() ?? this.baseUrl
        }
        const pool = this.resolvePool()
        if (pool) {
            return pool.getActiveOrigin()
        }
        return this.baseUrl
    }

    protected noteTransportResponse(origin: string | null, status: number): void {
        const pool = this.resolvePool()
        if (!pool) return
        if (isTransportFailureStatus(status)) {
            pool.reportFailure(origin ?? undefined, new ApiError(`HTTP ${status}`, status))
        } else {
            pool.reportSuccess(origin ?? undefined)
        }
    }

    protected noteTransportError(origin: string | null, error: unknown): void {
        const pool = this.resolvePool()
        if (!pool) return
        pool.reportFailure(origin ?? undefined, error)
    }

    /**
     * Notes with the endpoint pool what a failed request's answer says of the
     * origin it came through: the whole of what that request tells the pool,
     * told once. A 5xx the hub answers with its error body (`{ error, code? }`,
     * as when it cannot say what state the model list is in) is the hub up and
     * answering: the origin carried the answer, and it is a success of the
     * transport, not a failure. The settings page asks for that state every 5
     * s, and three of those answers in a row must not move the page to another
     * entry, and back, re-opening both event streams with each move. A 5xx with
     * any other body (a proxy's page, or nothing) is the origin failing, as
     * before. The answer is the error the caller gets either way. The two blob
     * readers, which do not go through `request`, tell it the same way from the
     * body of a 5xx: a session whose machine is offline is answered 503 for
     * each of its generated images.
     */
    protected noteFailedAnswer(origin: string | null, status: number, body: string): void {
        if (isTransportFailureStatus(status) && parseErrorDisplay(body) !== undefined) {
            this.resolvePool()?.reportSuccess(origin ?? undefined)
            return
        }
        this.noteTransportResponse(origin, status)
    }

    /**
     * Records the hub clock an answer carried in its header — `true` when the
     * answer carried a readable one.
     *
     * The answer to "what time is it on the hub" rides the header rather than the
     * body because a `304` has no body: the three list surfaces emit it on both
     * `200` and `304` (`hubClockHeaders`), and the CORS `exposeHeaders` lets this
     * origin read it. Every other route sends nothing here, and an answer without
     * it is not a sample — `HubClock.now()` then keeps ageing the last real one
     * (or, with none at all, answers with the device clock, as before).
     *
     * The order was reserved before the request went out, so a `304` to an older
     * in-flight read is dropped by `HubClock.observe` instead of replacing a
     * newer sample with a smaller instant — the sample is never moved *back* to a
     * time the hub has already passed.
     */
    protected observeHubClockHeader(value: string | null, order: number): boolean {
        const epoch = parseHubClockHeader(value)
        if (epoch === undefined) return false
        this.hubClock.observe(epoch, order)
        return true
    }

    /**
     * The body's `serverTime`, for hubs that predate the header. Header first:
     * the two describe the same instant, and the header is the one that survives
     * a `304`.
     *
     * Nothing is sampled from a body that has no numeric `serverTime` — most
     * answers, and every answer whose shape this client does not own.
     */
    protected observeHubClockBody(payload: unknown, order: number): void {
        if (payload === null || typeof payload !== 'object') return
        const serverTime = (payload as { serverTime?: unknown }).serverTime
        if (typeof serverTime !== 'number' || !Number.isFinite(serverTime)) return
        this.hubClock.observe(serverTime, order)
    }

    /**
     * The identity a remembered validator is bound to: the hub it was read from,
     * the tenant the token names (`ns`), and the token itself.
     *
     * A validator is only meaningful for the caller that obtained it, so the
     * identity is stored beside every entry and this map is dropped whole the
     * moment it changes. Presenting `A`'s `If-None-Match` as `B` would invite a
     * `304` that tells `B` its own stale bytes are current — the hub cannot know
     * which of the two showed up.
     *
     * A refresh that rotates the token is an identity change here too. That is
     * the safe direction (one full body after a refresh), and the entry comes
     * back with the first answer the new token earns.
     */
    protected noteConditionalIdentity(token: string | null): string {
        if (this.conditionalIdentity !== null && this.conditionalIdentityToken === token) {
            return this.conditionalIdentity
        }
        const namespace = token ? decodeJwtClaims(token).ns : 'default'
        const identity = `${this.baseUrl ?? ''}\u0000${namespace}\u0000${token ?? ''}`
        if (this.conditionalIdentity !== null && this.conditionalIdentity !== identity) {
            this.conditionalReads.clear()
        }
        this.conditionalIdentity = identity
        this.conditionalIdentityToken = token
        return identity
    }

    /** The validator this identity may present on `key` — never one another identity earned. */
    protected rememberedValidator(key: string, identity: string): string | null {
        const entry = this.conditionalReads.get(key)
        if (!entry) return null
        if (entry.identity !== identity) {
            this.conditionalReads.delete(key)
            return null
        }
        return entry.etag
    }

    /**
     * Keeps what a `200` says is current, so the next read of the same path can
     * ask "still?" instead of paying for the body again.
     *
     * An answer without a validator (a hub older than these routes' ETag work, or
     * something in front that strips the header) keeps nothing: the next read
     * goes out unconditional rather than guessing at a validator.
     */
    protected rememberConditionalAnswer(key: string, identity: string, etag: string | null, body: unknown): void {
        if (!etag) {
            this.conditionalReads.delete(key)
            return
        }
        this.conditionalReads.set(key, { identity, etag, body })
    }

    /**
     * The bytes a `304` stands for. The one place that is decided.
     *
     * The caller's current bytes win, always — see `ApiRequestInit.onNotModified`:
     * a `304` says the hub's projection is unchanged, not that this page has not
     * patched it since. The body remembered at the last `200` is the fallback for
     * a caller whose own cache is gone, and answering with it is still better than
     * dropping rows on the floor.
     *
     * With neither, the validator is forgotten and the answer is `undefined` — the
     * same answer this route gave before any of this existed — so the next read
     * goes out unconditional and brings real bytes instead of `304`-ing forever on
     * a body this client no longer has.
     */
    protected answerNotModified<T>(args: {
        key: string
        identity: string
        /** The validator the hub repeated on the `304`; the remembered one stands in if it is bare. */
        etag: string | null
        onNotModified?: () => unknown
    }): T {
        const entry = this.conditionalReads.get(args.key)
        const held = entry && entry.identity === args.identity ? entry : undefined
        const produced = args.onNotModified?.()
        const body = produced !== undefined ? produced : held?.body
        if (body === undefined) {
            this.conditionalReads.delete(args.key)
            return undefined as T
        }
        const etag = args.etag ?? held?.etag
        if (etag) {
            // The bytes the page holds *now* become the remembered ones: a later `304` that has to fall
            // back must not reach past them to the rows this client saw before the patch.
            this.conditionalReads.set(args.key, { identity: args.identity, etag, body })
        }
        return body as T
    }

    protected buildUrl(path: string, transportOrigin?: string | null): string {
        const origin = transportOrigin !== undefined ? transportOrigin : this.getActiveTransportOrigin()
        if (!origin) {
            return path
        }
        try {
            return new URL(path, origin).toString()
        } catch {
            return path
        }
    }

    /**
     * Native `/api/v1` routes: with Rust core mode active and no injected
     * legacy transport, the call goes straight to the hub's native route —
     * no legacy `/api/*` table and no facade. Old-mode and injected-transport
     * callers keep the legacy path they already had.
     */
    protected usesNativeCoreRoutes(): boolean {
        return isCoreModeEnabled() && immediateLegacyTransport(this.legacyTransport) === undefined
    }

    /** One request against the Rust hub's native `/api/v1` surface. */
    protected async coreV1Request<T>(
        method: string,
        path: string,
        init: CoreV1RequestInit = {}
    ): Promise<T> {
        const upper = method.toUpperCase()
        const changesSomething = upper === 'POST' || upper === 'PUT' || upper === 'PATCH' || upper === 'DELETE'
        const waitMs = init.timeoutMs !== undefined
            ? init.timeoutMs
            : (changesSomething ? WRITE_REQUEST_TIMEOUT_MS : READ_REQUEST_TIMEOUT_MS)
        const liveToken = this.getToken ? this.getToken() : null
        const authToken = init.overrideToken !== undefined
            ? (init.overrideToken ?? (liveToken ?? this.token))
            : (liveToken ?? this.token)
        const headers = new Headers()
        if (authToken) headers.set('authorization', `Bearer ${authToken}`)
        let bodyText: string | undefined
        if (init.body !== undefined) {
            headers.set('content-type', 'application/json')
            bodyText = typeof init.body === 'string' ? init.body : JSON.stringify(init.body)
        }
        const params = new URLSearchParams()
        for (const [key, value] of Object.entries(init.query ?? {})) {
            if (value === null || value === undefined) continue
            params.append(key, String(value))
        }
        const query = params.toString()
        const base = resolveCoreConfig().httpBase.replace(/\/+$/, '')
        const url = `${base}${path}${query ? (path.includes('?') ? '&' : '?') + query : ''}`
        const requestOrigin = this.getActiveTransportOrigin()
        const wait = beginWait(init.signal, waitMs, !changesSomething)
        let failureNoted = false
        try {
            const res = await fetchThroughAuthProxy(url, {
                method: upper,
                headers,
                ...(bodyText !== undefined ? { body: bodyText } : {}),
                ...(wait.signal ? { signal: wait.signal } : {})
            })
            if (res.status === 401) {
                this.noteTransportResponse(requestOrigin, res.status)
                wait.stopWaiting()
                if ((init.attempt ?? 0) === 0 && this.onUnauthorized) {
                    const refreshed = await this.onUnauthorized()
                    if (refreshed) {
                        this.token = refreshed
                        return await this.coreV1Request<T>(method, path, {
                            ...init,
                            attempt: 1,
                            overrideToken: refreshed
                        })
                    }
                }
                throw new Error(SESSION_EXPIRED_MESSAGE)
            }
            if (!isTransportFailureStatus(res.status)) this.noteTransportResponse(requestOrigin, res.status)
            const text = res.status === 204 ? '' : await res.text().catch(() => '')
            if (!res.ok) {
                const parsed = parseErrorPayload(text)
                const code = parsed.code ?? `http_${res.status}`
                const error = new CoreBridgeError(`HTTP ${res.status} ${res.statusText || ''}: ${text}`, {
                    status: res.status,
                    code,
                    ...(text ? { body: text } : {}),
                    details: parsed.details,
                    hubMessage: parsed.message
                })
                const legacyBody = JSON.stringify(toLegacyErrorBody(error))
                if (isTransportFailureStatus(res.status)) this.noteFailedAnswer(requestOrigin, res.status, legacyBody)
                failureNoted = true
                throw new ApiError(
                    `HTTP ${res.status} ${res.statusText || ''}: ${legacyBody}`,
                    res.status,
                    code,
                    legacyBody
                )
            }
            if (!text) return undefined as T
            return JSON.parse(text) as T
        } catch (error) {
            const thrown = wait.gaveUp() ? new ApiTimeoutError(upper, waitMs as number) : error
            if (!failureNoted && thrown === error) this.noteTransportError(requestOrigin, thrown)
            throw thrown
        } finally {
            wait.stopWaiting()
        }
    }

    /**
     * One raw request against the Rust hub's native `/api/v1` surface: no JSON
     * parsing of the body, no typed error envelope. Used by chunked uploads
     * (byte bodies) and file uploads, which the old facade used `rawFetch`
     * for. The caller decides what a non-2xx answer means.
     */
    protected async coreV1Raw(
        method: string,
        path: string,
        init: CoreV1RawInit = {}
    ): Promise<CoreV1RawResponse> {
        const upper = method.toUpperCase()
        const headers = new Headers(init.headers)
        const authToken = this.getToken ? this.getToken() : this.token
        if (authToken) headers.set('authorization', `Bearer ${authToken}`)
        const params = new URLSearchParams()
        for (const [key, value] of Object.entries(init.query ?? {})) {
            if (value === null || value === undefined) continue
            params.append(key, String(value))
        }
        const query = params.toString()
        const base = resolveCoreConfig().httpBase.replace(/\/+$/, '')
        const url = `${base}${path}${query ? (path.includes('?') ? '&' : '?') + query : ''}`
        const res = await fetchThroughAuthProxy(url, {
            method: upper,
            headers,
            ...(init.body !== undefined && init.body !== null ? { body: init.body } : {}),
            ...(init.signal ? { signal: init.signal } : {})
        })
        const text = res.status === 204 ? '' : await res.text().catch(() => '')
        let json: unknown = null
        if (text) {
            try {
                json = JSON.parse(text) as unknown
            } catch {
                json = null
            }
        }
        return { status: res.status, ok: res.ok, text, json, headers: res.headers }
    }

    /**
     * The native-core surface handed to the `core*.ts` adapters: the two
     * request helpers bound to this client plus the small ambient facts the
     * legacy route modules used to read off the facade (`now`, namespace).
     */
    protected nativeCore(): CoreNativeTransport {
        return {
            owner: this,
            request: <T = unknown>(method: string, path: string, init?: CoreV1RequestInit): Promise<T> =>
                this.coreV1Request<T>(method, path, init),
            raw: (method: string, path: string, init?: CoreV1RawInit): Promise<CoreV1RawResponse> =>
                this.coreV1Raw(method, path, init),
            token: () => (this.getToken ? this.getToken() : this.token),
            now: () => Date.now(),
            namespace: () => this.coreNamespaceHint()
        }
    }

    /** The namespace filter the legacy facade applied to list/usage reads. */
    protected coreNamespaceHint(): string | null {
        const config = resolveCoreConfig()
        if (config.namespaceFilter === null) return null
        const token = this.getToken ? this.getToken() : this.token
        if (token) {
            const i = token.lastIndexOf(':')
            if (i > 0 && i < token.length - 1) {
                const base = token.slice(0, i)
                const namespace = token.slice(i + 1)
                if (base && namespace && base.trim() === base && namespace.trim() === namespace && namespace !== 'default') {
                    return namespace
                }
            }
        }
        return config.namespaceHint || 'default'
    }

    /** The model catalog's page status: the hub's sentence becomes the page's two words + reason. */
    protected async coreCatalogStatus(
        method: string,
        path: string,
        init: CoreV1RequestInit = {}
    ): Promise<ModelCatalogStatusResponse> {
        const raw = await this.coreV1Request<Record<string, unknown> | null>(method, path, init)
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            return { disabled: null, broken: null, unreadable: false, catalog: null, machines: [] }
        }
        const brokenReason = typeof raw.broken === 'string' && raw.broken.trim() ? raw.broken : null
        return {
            ...raw,
            broken: brokenReason ? 'migration-failed' : null,
            ...(brokenReason ? { brokenReason } : {})
        } as unknown as ModelCatalogStatusResponse
    }

    /**
     * Core-mode direct-fetch fallback: returns the injected / rust legacy
     * transport when one is active, else null (old mode). Unlike `request()`
     * this treats a rust-mode facade that failed to load as a hard error —
     * a direct fetch must never silently reach the old hub in core mode.
     */
    protected async legacyTransportForDirect(): Promise<LegacyTransport | null> {
        const immediate = immediateLegacyTransport(this.legacyTransport)
        if (immediate) return immediate
        if (immediate === undefined) return await loadRustLegacyTransport()
        return null
    }

    /** Route a direct (non-`request()`) POST through the legacy transport when core mode is active. */
    protected async postDirectLegacy<T>(
        path: string,
        body: unknown,
        label: string
    ): Promise<{ routed: false } | { routed: true; value: T }> {
        const transport = await this.legacyTransportForDirect()
        if (!transport) return { routed: false }
        const requestOrigin = this.getActiveTransportOrigin()
        let legacyRes
        try {
            legacyRes = await transport.handleLegacy({
                method: 'POST',
                path,
                body: JSON.stringify(body),
                token: null,
                timeoutMs: null
            })
        } catch (error) {
            this.noteTransportError(requestOrigin, error)
            throw error
        }
        this.noteTransportResponse(requestOrigin, legacyRes.status)
        if (legacyRes.status < 200 || legacyRes.status >= 300) {
            const text = legacyRes.body ?? ''
            const code = parseErrorCode(text)
            const detail = text ? `: ${text}` : ''
            throw new ApiError(
                `${label}: HTTP ${legacyRes.status} ${legacyRes.statusText}${detail}`,
                legacyRes.status,
                code,
                text || undefined
            )
        }
        return { routed: true, value: (legacyRes.body ? JSON.parse(legacyRes.body) : null) as T }
    }

    protected async request<T>(
        path: string,
        init?: ApiRequestInit & {
            onHeaders?: () => void
            onDispatch?: (token: string, origin: string | null) => void
            readOnlyPost?: boolean
            malformedJsonAsNull?: boolean
            commandIdentity?: CommandScope
        },
        attempt: number = 0,
        overrideToken?: string | null
    ): Promise<T> {
        // `timeoutMs` is for this method and not for fetch; `onNotModified` is the caller's own answer to a
        // `304` and never goes on the wire — it is read below to decide, with the method, whether this read may
        // go out conditional at all.
        const { timeoutMs, signal, onNotModified, onHeaders, onDispatch, readOnlyPost, commandIdentity, malformedJsonAsNull, ...rest } = init ?? {}
        const method = (rest.method ?? 'GET').toUpperCase()
        const changesSomething = method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE'
        const waitMs = timeoutMs !== undefined
            ? timeoutMs
            : changesSomething
                ? WRITE_REQUEST_TIMEOUT_MS
                : READ_REQUEST_TIMEOUT_MS
        const headers = new Headers(rest.headers)
        const liveToken = this.getToken ? this.getToken() : null
        const authToken = overrideToken !== undefined
            ? (overrideToken ?? (liveToken ?? this.token))
            : (liveToken ?? this.token)
        if (authToken) {
            headers.set('authorization', `Bearer ${authToken}`)
        }
        // The session route rebinds to a survivor's id (getMergedSessionRedirectId).
        headers.set(FOLLOW_SESSION_REDIRECTS_HEADER, '1')
        if (rest.body !== undefined && !(rest.body instanceof FormData) && !headers.has('content-type')) {
            headers.set('content-type', 'application/json')
        }

        const requestOrigin = this.getActiveTransportOrigin()
        if (this.timeline) this.currentTimeline(authToken, requestOrigin)
        const currentToken = this.getToken ? liveToken : authToken
        if (this.directoryScope && (this.directoryScope.token !== currentToken || this.directoryScope.origin !== requestOrigin)) {
            this.setDirectoryScope(undefined)
        }
        if (this.commandScope) this.currentCommands(currentToken, requestOrigin)
        if (commandIdentity && (currentToken !== commandIdentity.token || requestOrigin !== commandIdentity.origin)) {
            throw new Error('Command identity changed')
        }
        onDispatch?.(authToken, requestOrigin)
        // A conditional read is one whose caller said what a `304` means (`onNotModified`): only then may the
        // hub be asked "still?". Every other request goes out unconditional, even on routes that carry a
        // validator — a caller that cannot produce the bytes must never be answered without them.
        // `HEAD` is conditional like `GET`; the hub only ever answers `304` to those two.
        const conditionalKey = `${method} ${path}`
        const conditional = !changesSomething && typeof onNotModified === 'function'
        // Asked of every request, not only conditional ones: an identity that changed must drop what the old one
        // held even when the first request after the change is a write, or the drop would wait for the next poll.
        const identity = this.noteConditionalIdentity(authToken ?? null)
        if (conditional && !headers.has('if-none-match')) {
            const validator = this.rememberedValidator(conditionalKey, identity)
            if (validator) {
                headers.set('if-none-match', validator)
            }
        }
        // The wait covers the answer's body too: headers that arrive and a body that does not is no answer.
        const wait = beginWait(signal, waitMs, !changesSomething || (method === 'POST' && readOnlyPost === true))
        // Set once a failed answer was noted with its status. The pool hears of a failed request once, from the answer: the
        // error thrown for that answer says nothing the status has not said, and told again it made one request two failures.
        let failureNoted = false
        try {
            // W1.5 core-mode hook: when the `?core=rust` flag is on (or a
            // transport was injected), P0 legacy routes are answered by the
            // core facade before the legacy fetch. In `old` mode
            // `resolveLegacyTransport` returns null and nothing below changes.
            const immediateTransport = immediateLegacyTransport(this.legacyTransport)
            const legacyTransport = immediateTransport === undefined
                ? await loadRustLegacyTransport()
                : immediateTransport
            if (legacyTransport) {
                const legacyBody = await legacyTransportBody(rest.body)
                const legacyRes = await legacyTransport.handleLegacy({
                    method,
                    path,
                    body: legacyBody,
                    token: authToken ?? null,
                    ...(conditional && headers.has('if-none-match')
                        ? { headers: { 'if-none-match': headers.get('if-none-match') ?? '' } }
                        : {}),
                    signal: wait.signal,
                    timeoutMs: waitMs,
                    keepalive: rest.keepalive === true
                })
                onHeaders?.()
                if (!commandIdentity && legacyRes.status === 304) {
                    this.noteTransportResponse(requestOrigin, legacyRes.status)
                    return this.answerNotModified<T>({
                        key: conditionalKey,
                        identity,
                        etag: legacyRes.headers?.etag ?? null,
                        onNotModified
                    })
                }
                if (!commandIdentity && legacyRes.status === 401) {
                    this.noteTransportResponse(requestOrigin, legacyRes.status)
                    wait.stopWaiting()
                    if (attempt === 0 && this.onUnauthorized) {
                        const refreshed = await this.onUnauthorized(rest.keepalive ? { keepalive: true } : undefined)
                        if (refreshed) {
                            this.token = refreshed
                            return await this.request<T>(path, init, attempt + 1, refreshed)
                        }
                    }
                    throw new Error(SESSION_EXPIRED_MESSAGE)
                }
                if (commandIdentity ? legacyRes.status !== 200 : (legacyRes.status < 200 || legacyRes.status >= 300)) {
                    const body = legacyRes.body ?? ''
                    this.noteFailedAnswer(requestOrigin, legacyRes.status, body)
                    failureNoted = true
                    const code = parseErrorCode(body)
                    throw new ApiError(
                        `HTTP ${legacyRes.status} ${legacyRes.statusText || ''}: ${body}`,
                        legacyRes.status,
                        code,
                        body || undefined
                    )
                }
                this.noteTransportResponse(requestOrigin, legacyRes.status)
                let legacyPayload: T
                try {
                    legacyPayload = legacyRes.body ? JSON.parse(legacyRes.body) as T : null as unknown as T
                } catch (error) {
                    if (malformedJsonAsNull && error instanceof SyntaxError) legacyPayload = null as unknown as T
                    else throw error
                }
                // A conditional read keeps the validator the facade carried
                // back (the hub's ETag), so the next poll can ask "still?".
                if (conditional) {
                    this.rememberConditionalAnswer(
                        conditionalKey,
                        identity,
                        legacyRes.headers?.etag ?? null,
                        legacyPayload
                    )
                }
                return legacyPayload
            }

            // The clock order is reserved before the request goes out, so two overlapping reads are ordered by
            // start: a `304` to the older one cannot land on top of a newer sample (the rule `HubClock.observe`
            // enforces against the order it is handed).
            const clockOrder = this.hubClock.beginSample()
            const res = await fetchThroughAuthProxy(this.buildUrl(path, requestOrigin), {
                ...rest,
                ...(commandIdentity ? { redirect: 'error' as const } : {}),
                headers,
                ...(wait.signal ? { signal: wait.signal } : {})
            })
            onHeaders?.()
            // Sampled before any status branch, because a `304` is where the header matters most: it has no body,
            // so the header is the only clock it carries, and a client that sampled bodies alone would age the
            // hub's verdicts from the last full body it saw. `200` samples here too; a route without the header
            // (most of them) is not a sample at all.
            const sampledFromHeader = this.observeHubClockHeader(res.headers.get(HUB_CLOCK_HEADER), clockOrder)
            // A pinned request must neither replay after an auth refresh nor accept a non-200 receipt.
            if (!commandIdentity && res.status === 304) {
                // An answer, not a failure — and deliberately not routed through the `!res.ok` branch below, which
                // would throw `HTTP 304` at a caller that asked for a conditional read and got exactly what it asked
                // for. The body is the caller's to produce (`onNotModified`); the bytes this client remembered at the
                // last `200` stand in when the caller's own cache is gone (`answerNotModified`).
                this.noteTransportResponse(requestOrigin, res.status)
                return this.answerNotModified<T>({
                    key: conditionalKey,
                    identity,
                    etag: res.headers.get('etag'),
                    onNotModified
                })
            }
            if (!commandIdentity && res.status === 401) {
                this.noteTransportResponse(requestOrigin, res.status)
                wait.stopWaiting()
                if (attempt === 0 && this.onUnauthorized) {
                    const refreshed = await this.onUnauthorized(rest.keepalive ? { keepalive: true } : undefined)
                    if (refreshed) {
                        this.token = refreshed
                        return await this.request<T>(path, init, attempt + 1, refreshed)
                    }
                }
                throw new Error(SESSION_EXPIRED_MESSAGE)
            }

            if (commandIdentity ? res.status !== 200 : !res.ok) {
                const body = await res.text().catch(() => '')
                this.noteFailedAnswer(requestOrigin, res.status, body)
                failureNoted = true
                const code = parseErrorCode(body)
                throw new ApiError(
                    `HTTP ${res.status} ${res.statusText}: ${body}`,
                    res.status,
                    code,
                    body || undefined
                )
            }

            this.noteTransportResponse(requestOrigin, res.status)
            const payload = await res.json().catch((error: unknown) => {
                if (malformedJsonAsNull && error instanceof SyntaxError) return null
                throw error
            }) as T
            // The header wins when both are there: it is the clock of *this* answer, and the only one a `304` has.
            // The body's `serverTime` stays readable for one reason — a hub older than the header still answers it,
            // and those hubs are why `HubClock.now()` has a fallback at all.
            if (!sampledFromHeader) this.observeHubClockBody(payload, clockOrder)
            // What this answer says is current, kept for the next conditional read of the same path. Only reads
            // that opted in (`onNotModified`) are remembered: the validator of a one-shot read is dead weight.
            if (conditional) this.rememberConditionalAnswer(conditionalKey, identity, res.headers.get('etag'), payload)
            return payload
        } catch (error) {
            // A browser rejects an aborted fetch with its own AbortError; the wait running out is told apart here.
            const thrown = wait.gaveUp() ? new ApiTimeoutError(method, waitMs as number) : error
            // The failed answer was noted with its status. An answer whose status came and whose body did not was not: that
            // is the failure counted here, as a request the line did not carry is.
            if (!failureNoted) this.noteTransportError(requestOrigin, thrown)
            throw thrown
        } finally {
            wait.stopWaiting()
        }
    }

    async authenticate(
        auth: { initData: string } | { accessToken: string },
        options?: { signal?: AbortSignal; keepalive?: boolean }
    ): Promise<AuthResponse> {
        // W1.5 core-mode hook: `POST /api/auth` is bridged to the Rust hub's
        // `/api/v1/auth/me` probe (static/user token) or login helper. Errors
        // are rewritten as `ApiError` so `useAuth`'s rejected/transient
        // classification keeps working unchanged.
        const immediateTransport = immediateLegacyTransport(this.legacyTransport)
        const legacyTransport = immediateTransport === undefined
            ? await loadRustLegacyTransport()
            : immediateTransport
        if (legacyTransport) {
            try {
                return await legacyTransport.authenticate(auth, options)
            } catch (error) {
                if (error instanceof ApiError) throw error
                const status = typeof (error as { status?: unknown } | null)?.status === 'number'
                    ? (error as { status: number }).status
                    : 0
                const rawCode = (error as { code?: unknown } | null)?.code
                const code = typeof rawCode === 'string' ? rawCode : undefined
                const hubMessage = (error as { hubMessage?: unknown } | null)?.hubMessage
                const rawBody = (error as { body?: unknown } | null)?.body
                const bodyText = typeof rawBody === 'string' && rawBody.length > 0
                    ? rawBody
                    : (typeof hubMessage === 'string' && hubMessage.length > 0
                        ? JSON.stringify({ code: code ?? 'auth_failed', error: hubMessage, message: hubMessage })
                        : undefined)
                const detail = bodyText ? `: ${bodyText}` : ''
                const message = status > 0
                    ? `Auth failed: HTTP ${status} ${authFailureStatusText(status)}${detail}`
                    : (error instanceof Error ? error.message : 'Auth failed')
                throw new ApiError(message, status, code, bodyText)
            }
        }
        const requestOrigin = this.getActiveTransportOrigin()
        let res: Response
        try {
            res = await fetchThroughAuthProxy(this.buildUrl('/api/auth', requestOrigin), {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(auth),
                ...(options?.signal ? { signal: options.signal } : {}),
                ...(options?.keepalive ? { keepalive: true } : {})
            })
        } catch (error) {
            this.noteTransportError(requestOrigin, error)
            throw error
        }
        this.noteTransportResponse(requestOrigin, res.status)

        if (!res.ok) {
            let body: string
            try { body = await res.text() }
            catch (error) {
                // Headers already establish a transient server failure. A partial
                // credential rejection must still remain retryable.
                if (!isAuthRejectionStatus(res.status)) {
                    throw new ApiError(`Auth failed: HTTP ${res.status} ${res.statusText}`, res.status)
                }
                throw error
            }
            const code = parseErrorCode(body)
            const detail = body ? `: ${body}` : ''
            throw new ApiError(`Auth failed: HTTP ${res.status} ${res.statusText}${detail}`, res.status, code, body || undefined)
        }

        return await res.json() as AuthResponse
    }

    async bind(auth: { initData: string; accessToken: string }): Promise<AuthResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { coreNativeError } = await import('./coreNative')
            throw coreNativeError(501, 'core_auth_unsupported', 'Telegram login is not supported by the Rust hub yet')
        }
        const direct = await this.postDirectLegacy<AuthResponse>('/api/bind', auth, 'Bind failed')
        if (direct.routed) return direct.value
        const requestOrigin = this.getActiveTransportOrigin()
        let res: Response
        try {
            res = await fetchThroughAuthProxy(this.buildUrl('/api/bind', requestOrigin), {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(auth)
            })
        } catch (error) {
            this.noteTransportError(requestOrigin, error)
            throw error
        }
        this.noteTransportResponse(requestOrigin, res.status)

        if (!res.ok) {
            const body = await res.text().catch(() => '')
            const code = parseErrorCode(body)
            const detail = body ? `: ${body}` : ''
            throw new ApiError(`Bind failed: HTTP ${res.status} ${res.statusText}${detail}`, res.status, code, body || undefined)
        }

        return await res.json() as AuthResponse
    }

    /**
     * The identity this browser keeps session read state (and the session list's folded groups) under: one account on one
     * hub. A web JWT names its account in `ns`. **The hub's CLI token is no JWT** — 64 hex characters, no `ns` — and
     * reading `ns` off it threw, so every CLI-token browser got `null`: nothing was ever saved, and a refresh unfolded
     * every group (and the read watermark never left the page). Such a token names an account too, so the scope is its
     * fingerprint: stable for that account on that hub, and not the secret itself.
     */
    getReadStateScope(): string | null {
        const token = this.getToken?.() ?? this.token
        if (!token) return null
        const baseUrl = this.baseUrl ?? (typeof window === 'undefined' ? '' : window.location.origin)
        const parts = token.split('.')
        if (parts.length === 3) {
            try {
                const segment = parts[1]!.replace(/-/g, '+').replace(/_/g, '/')
                const payload = JSON.parse(atob(segment.padEnd(Math.ceil(segment.length / 4) * 4, '='))) as { ns?: unknown }
                if (typeof payload.ns === 'string' && payload.ns.trim()) return JSON.stringify([baseUrl, payload.ns.trim()])
                return JSON.stringify([baseUrl, 'default'])
            } catch { return JSON.stringify([baseUrl, 'default']) }
        }
        // 53-bit FNV-1a, hex: short, stable, and it does not put the token itself into a storage key.
        let hash = 0x811c9dc5
        for (let i = 0; i < token.length; i++) {
            hash ^= token.charCodeAt(i)
            hash = Math.imul(hash, 0x01000193) >>> 0
        }
        return JSON.stringify([baseUrl, `t:${hash.toString(16).padStart(8, '0')}:${token.length}`])
    }

    async updateSessionReadState(sessionId: string, state: SessionReadStateRequest): Promise<{ readState: SessionReadState }> {
        // `keepalive`: the last of what the page has read is told as the page goes away, and is to arrive.
        return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/read-state`, {
            method: 'PUT', body: JSON.stringify(state), keepalive: true
        })
    }

    /** `view: 'slim'` asks the hub for the compact list projection
     *  (SessionSummarySlim): detail-only fields (model/effort/berryMcpUrl/
     *  model-error diagnostics) and empty-default fields are omitted from the
     *  wire. Rows are runtime-subsets of SessionSummary — every list consumer
     *  reads them through optional chaining / `?? default` (audited), so the
     *  response still satisfies SessionsResponse. Detail flows must NOT pass
     *  slim; they use getSession() for full metadata. */
    async getSessions(options?: {
        view?: 'slim'
        /** Ask the hub for its job verdict on each row (`attachedJobState` /
         *  `attachedJobLiveUntil`). Opt-in: a request without it gets exactly
         *  the JSON older hubs sent, which is what every other client reads. */
        jobStates?: true
        signal?: AbortSignal
        /** The rows the caller already holds, for a `304` — and, by being
         *  supplied, what makes this read conditional (`If-None-Match` with the
         *  validator of this identity's last answer on this exact path).
         *
         *  This is the one read the page polls every 5–15 s, so it is the one
         *  where a `304` pays: the hub answers "unchanged" with headers alone
         *  and skips serializing the whole list (`hub/src/web/routes/sessions.ts`,
         *  `sessionListEtagSource`). It must answer with the rows on screen
         *  *now* — SSE patches included — not with the projection that minted
         *  the validator (see `ApiRequestInit.onNotModified`). */
        onNotModified?: () => SessionsResponse | undefined
    }): Promise<SessionsResponse> {
        const params = new URLSearchParams()
        if (options?.view === 'slim') params.set('view', 'slim')
        if (options?.jobStates) params.set('jobStates', 'true')
        const search = params.toString()
        const query = search ? `?${search}` : ''
        // The clock comes with the answer, and `request` is where every answer is
        // read (`X-Berry-Server-Time` first, so a `304` still refreshes it).
        return await this.request<SessionsResponse>(`/api/sessions${query}`, {
            signal: options?.signal,
            onNotModified: options?.onNotModified
        })
    }

    async getScratchlistSessionIds(options?: { signal?: AbortSignal }): Promise<string[]> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeGetScratchlistSessionIds } = await import('./coreDrafts')
            return await nativeGetScratchlistSessionIds(this.nativeCore(), options)
        }
        const response = await this.request<ScratchlistSessionIdsResponse>('/api/sessions/scratchlist-status', options)
        return response.sessionIds
    }

    async getHealth(options?: { signal?: AbortSignal }): Promise<HubHealthResponse> {
        return await this.request<HubHealthResponse>('/health', options)
    }

    async searchSessionContent(
        query: string,
        limit: number = 50,
        signal?: AbortSignal,
        sessionIds?: readonly string[]
    ): Promise<SessionContentSearchResponse> {
        const normalizedQuery = query.trim()
        if (this.usesNativeCoreRoutes()) {
            const { nativeSearchSessionContent } = await import('./coreSearch')
            if (sessionIds !== undefined) {
                const normalizedSessionIds = [...new Set(sessionIds.map((sessionId) => sessionId.trim()).filter(Boolean))]
                const chunks = chunkContentSearchSessionIds(normalizedSessionIds)
                if (chunks.length <= 1) {
                    return await nativeSearchSessionContent(this.nativeCore(), {
                        method: 'POST',
                        query: normalizedQuery,
                        limit,
                        sessionIds: normalizedSessionIds,
                        signal
                    })
                }
                const responses = await Promise.all(chunks.map((chunk) => nativeSearchSessionContent(this.nativeCore(), {
                    method: 'POST',
                    query: normalizedQuery,
                    limit,
                    sessionIds: chunk,
                    signal
                })))
                return mergeContentSearchResponses(responses, limit)
            }
            return await nativeSearchSessionContent(this.nativeCore(), {
                method: 'GET',
                query: normalizedQuery,
                limit,
                signal
            })
        }
        if (sessionIds !== undefined) {
            const normalizedSessionIds = [...new Set(sessionIds.map((sessionId) => sessionId.trim()).filter(Boolean))]
            const chunks = chunkContentSearchSessionIds(normalizedSessionIds)
            if (chunks.length <= 1) {
                return await this.request<SessionContentSearchResponse>(
                    '/api/sessions/content-search',
                    {
                        method: 'POST',
                        signal,
                        body: JSON.stringify({
                            query: normalizedQuery,
                            limit,
                            sessionIds: normalizedSessionIds
                        })
                    }
                )
            }

            const responses = await Promise.all(chunks.map((chunk) => this.request<SessionContentSearchResponse>(
                '/api/sessions/content-search',
                {
                    method: 'POST',
                    signal,
                    body: JSON.stringify({
                        query: normalizedQuery,
                        limit,
                        sessionIds: chunk
                    })
                }
            )))
            return mergeContentSearchResponses(responses, limit)
        }
        const params = new URLSearchParams({ query: normalizedQuery, limit: String(limit) })
        return await this.request<SessionContentSearchResponse>(
            `/api/sessions/content-search?${params.toString()}`,
            { signal }
        )
    }

    async searchSessionContentMatches(
        sessionId: string,
        query: string,
        limit: number = 500,
        signal?: AbortSignal
    ): Promise<SessionContentMatchesResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeSearchSessionContentMatches } = await import('./coreSearch')
            return await nativeSearchSessionContentMatches(this.nativeCore(), sessionId, query, limit, { signal })
        }
        const params = new URLSearchParams({ query: query.trim(), limit: String(limit) })
        return await this.request<SessionContentMatchesResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/content-search?${params.toString()}`,
            { signal }
        )
    }

    async getPushVapidPublicKey(): Promise<PushVapidPublicKeyResponse> {
        if (this.usesNativeCoreRoutes()) {
            const raw = await this.coreV1Request<{ publicKey?: unknown }>('GET', '/api/v1/push/key')
            return { publicKey: typeof raw?.publicKey === 'string' ? raw.publicKey : '' }
        }
        return await this.request<PushVapidPublicKeyResponse>('/api/push/vapid-public-key')
    }

    async subscribePushNotifications(payload: PushSubscriptionPayload): Promise<void> {
        if (this.usesNativeCoreRoutes()) {
            const keys = payload.keys ?? { p256dh: '', auth: '' }
            await this.coreV1Request('PUT', '/api/v1/push/subscriptions', {
                body: {
                    endpoint: typeof payload.endpoint === 'string' ? payload.endpoint.trim() : '',
                    keys: {
                        p256dh: typeof keys.p256dh === 'string' ? keys.p256dh.trim() : '',
                        auth: typeof keys.auth === 'string' ? keys.auth.trim() : ''
                    }
                }
            })
            return
        }
        await this.request('/api/push/subscribe', {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    async syncCodexSession(payload?: CodexDesktopSyncRequest): Promise<CodexDesktopScriptResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeSyncCodexSession } = await import('./coreAgentSessions')
            return await nativeSyncCodexSession(this.nativeCore(), (payload ?? {}) as Record<string, unknown>) as unknown as CodexDesktopScriptResponse
        }
        // 中文注释：当前按钮语义已改为“从 Codex 导入到 Berry Bot”；这里提交的是本地 transcript 对应的 Codex thread ID 列表。
        return await this.request<CodexDesktopScriptResponse>('/api/codex/sync-session', {
            method: 'POST',
            ...(payload ? { body: JSON.stringify(payload) } : {}),
            timeoutMs: null
        })
    }

    async getCodexSessions(cwd?: string | null, machineId?: string | null): Promise<CodexLocalSessionsResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeListAgentSessions } = await import('./coreAgentSessions')
            return await nativeListAgentSessions(this.nativeCore(), 'codex', { cwd, machineId }) as unknown as CodexLocalSessionsResponse
        }
        const params = new URLSearchParams()
        if (cwd?.trim()) params.set('cwd', cwd.trim())
        if (machineId?.trim()) params.set('machineId', machineId.trim())
        const query = params.size ? `?${params.toString()}` : ''
        return await this.request<CodexLocalSessionsResponse>(`/api/codex/sessions${query}`)
    }

    async getPiSessions(cwd?: string | null, machineId?: string | null): Promise<PiLocalSessionsResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeListAgentSessions } = await import('./coreAgentSessions')
            return await nativeListAgentSessions(this.nativeCore(), 'pi', { cwd, machineId }) as unknown as PiLocalSessionsResponse
        }
        const params = new URLSearchParams()
        if (cwd?.trim()) params.set('cwd', cwd.trim())
        if (machineId?.trim()) params.set('machineId', machineId.trim())
        const query = params.size ? `?${params.toString()}` : ''
        return await this.request<PiLocalSessionsResponse>(`/api/pi/sessions${query}`)
    }

    async importPiSessions(payload: { sessionIds: string[]; cwd?: string | null; machineId?: string | null }): Promise<PiImportSessionsResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeImportAgentSessions } = await import('./coreAgentSessions')
            return await nativeImportAgentSessions(this.nativeCore(), 'pi', payload as unknown as Record<string, unknown>) as unknown as PiImportSessionsResponse
        }
        return await this.request<PiImportSessionsResponse>('/api/pi/import-sessions', {
            method: 'POST',
            body: JSON.stringify(payload),
            timeoutMs: null
        })
    }

    async getOpencodeSessions(cwd?: string | null, machineId?: string | null): Promise<OpencodeLocalSessionsResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeListAgentSessions } = await import('./coreAgentSessions')
            return await nativeListAgentSessions(this.nativeCore(), 'opencode', { cwd, machineId }) as unknown as OpencodeLocalSessionsResponse
        }
        const params = new URLSearchParams()
        if (cwd?.trim()) params.set('cwd', cwd.trim())
        if (machineId?.trim()) params.set('machineId', machineId.trim())
        const query = params.size ? `?${params.toString()}` : ''
        return await this.request<OpencodeLocalSessionsResponse>(`/api/opencode/sessions${query}`)
    }

    async importOpencodeSessions(payload: { sessionIds: string[]; cwd?: string | null; machineId?: string | null; model?: string | null; modelReasoningEffort?: string | null; permissionMode?: PermissionMode }): Promise<OpencodeImportSessionsResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeImportAgentSessions } = await import('./coreAgentSessions')
            return await nativeImportAgentSessions(this.nativeCore(), 'opencode', payload as unknown as Record<string, unknown>) as unknown as OpencodeImportSessionsResponse
        }
        return await this.request<OpencodeImportSessionsResponse>('/api/opencode/import-sessions', {
            method: 'POST',
            body: JSON.stringify(payload),
            timeoutMs: null
        })
    }

    async getClaudeSessions(cwd?: string | null, machineId?: string | null): Promise<ClaudeLocalSessionsResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeListAgentSessions } = await import('./coreAgentSessions')
            return await nativeListAgentSessions(this.nativeCore(), 'claude', { cwd, machineId }) as unknown as ClaudeLocalSessionsResponse
        }
        const params = new URLSearchParams()
        if (cwd?.trim()) params.set('cwd', cwd.trim())
        if (machineId?.trim()) params.set('machineId', machineId.trim())
        const query = params.size ? `?${params.toString()}` : ''
        return await this.request<ClaudeLocalSessionsResponse>(`/api/claude/sessions${query}`)
    }

    async importClaudeSessions(payload: { sessionIds: string[]; cwd?: string | null; machineId?: string | null; model?: string | null; effort?: string | null; permissionMode?: PermissionMode }): Promise<ClaudeImportSessionsResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeImportAgentSessions } = await import('./coreAgentSessions')
            return await nativeImportAgentSessions(this.nativeCore(), 'claude', payload as unknown as Record<string, unknown>) as unknown as ClaudeImportSessionsResponse
        }
        return await this.request<ClaudeImportSessionsResponse>('/api/claude/import-sessions', {
            method: 'POST',
            body: JSON.stringify(payload),
            timeoutMs: null
        })
    }

    async getDshSessions(cwd?: string | null, machineId?: string | null): Promise<DshLocalSessionsResponse> {
        if (this.usesNativeCoreRoutes()) {
            const { nativeListAgentSessions } = await import('./coreAgentSessions')
            return await nativeListAgentSessions(this.nativeCore(), 'dsh', { cwd, machineId }) as unknown as DshLocalSessionsResponse
        }
        const params = new URLSearchParams()
        if (cwd?.trim()) params.set('cwd', cwd.trim())
        if (machineId?.trim()) params.set('machineId', machineId.trim())
        const query = params.size ? `?${params.toString()}` : ''
        return await this.request<DshLocalSessionsResponse>(`/api/dsh/sessions${query}`)
    }

}
