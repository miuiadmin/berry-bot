/**
 * Core-mode facade + legacy REST route table (W1.5).
 *
 * The old `ApiClient` (web/src/api/client.ts) asks this facade, when the
 * `?core=rust` flag is on, to handle a small P0 set of legacy REST routes.
 * Every handler converts the old wire shape to Berry Protocol v1 REST calls
 * and projects the answer back into the old model (`@/types/api`). Unmapped
 * routes never fall back to the legacy hub: they return
 * `501 {code:"core_route_unmapped", ...}` and are counted in diagnostics.
 *
 * Also owns the rust-mode singleton bridge (`ensureSingletonBridge`,
 * `activeBridge`, `dispose`) and the auth bridge (`CoreAuth`).
 */

import { AGENT_MESSAGE_PAYLOAD_TYPE, DEFAULT_PR_CHIP_DISPLAY } from '@berry/protocol'
import { sortSessionSummaries } from '@/lib/sessionListOrder'
import type { PrChipDisplayProfile, MachineMetadata } from '@berry/protocol'
import type {
    AuthResponse,
    HubHealthResponse,
    Machine,
    MessagesResponse,
    Session,
    SessionSummary,
    SyncEvent
} from '@/types/api'
import { CoreAuth, parseLegacyAccessToken } from './auth'
import { reclaimDeadClientStorage } from './clientStorage'
import { isCoreModeEnabled, resolveCoreConfig } from './config'
import type { CoreConfig, CoreConfigInput } from './config'
import { publishBridgeEvent } from './events'
import { clearOfflineWindows, getActiveOfflineCacheScope } from '@/lib/offlineCache'
import { recordSlowOperation } from '@/lib/webDiagnostics'
import { UNRESOLVED_DELIVERY, projectNoticeLine, projectToolCallMessage, projectToolImages, projectToolResultMessage } from './projections'
import { matchRoute } from './facadeRoutes'
import { asFiniteNumber, asString, bridgeHttpError, hubFileIdOfPath } from './routes-helpers'
import type { LegacyTransportRequest } from './routes-helpers'
export type { LegacyTransportRequest } from './routes-helpers'
import { catalogRoutes } from './routes-catalog'
import { searchRoutes } from './routes-search'
import { sessionRoutes, setSessionEffort } from './routes-sessions'
import { settingsRoutes } from './routes-settings'
import { machineRoutes } from './routes-machine'
import { pushRoutes } from './routes-push'
import { draftRoutes } from './routes-drafts'
import { maintenanceRoutes } from './routes-maintenance'
import { sessionOpsRoutes } from './routes-session-ops'
import { agentSessionRoutes } from './routes-agent-sessions'
import { taskRoutes } from './routes-tasks'
import {
    ServedSchedules,
    oneShotTaskBody,
    pendingScheduledTask,
    pendingScheduledTasks,
    readScheduledSend,
    scheduledRow,
    scheduledTaskIdFor,
    settleGoneSchedules,
    taskIdOfScheduledMessage
} from './scheduled-send'
import { botRoutes } from './routes-bots'
import {
    BerryCoreBridge,
    CoreBridgeError,
    CoreRest,
    buildRestUrl,
    createBerryCoreBridge,
    isCoreBridgeError,
    isRecord,
    projectMessages,
    projectSession,
    projectSessionSummary,
    projectSessionView,
    toLegacyErrorBody
} from './index'
import type {
    BerryCoreBridgeOptions,
    CoreSessionViewModel,
    FetchLike,
    LegacySession,
    LegacySessionSummary,
    NormalizedSessionDto,
    ProjectionContext,
    QueryValue,
    WebSocketLike
} from './index'

// ---------------------------------------------------------------------------
// Legacy transport contract (shared with web/src/api/client.ts)
// ---------------------------------------------------------------------------

export interface LegacyTransportResponse {
    status: number
    statusText: string
    body: string
    /** Headers the legacy response carried (e.g. `etag` for a conditional read). */
    headers?: Record<string, string>
}

export interface LegacyTransport {
    handleLegacy(request: LegacyTransportRequest): Promise<LegacyTransportResponse>
    authenticate(
        payload: { accessToken: string } | { initData: string } | { passkeySession: string },
        options?: { signal?: AbortSignal; keepalive?: boolean }
    ): Promise<AuthResponse>
}

export function statusTextFor(status: number): string {
    switch (status) {
        case 200: return 'OK'
        case 201: return 'Created'
        case 202: return 'Accepted'
        case 204: return 'No Content'
        case 400: return 'Bad Request'
        case 401: return 'Unauthorized'
        case 403: return 'Forbidden'
        case 404: return 'Not Found'
        case 405: return 'Method Not Allowed'
        case 409: return 'Conflict'
        case 410: return 'Gone'
        case 422: return 'Unprocessable Entity'
        case 429: return 'Too Many Requests'
        case 500: return 'Internal Server Error'
        case 501: return 'Not Implemented'
        case 502: return 'Bad Gateway'
        case 503: return 'Service Unavailable'
        default: return status >= 500 ? 'Server Error' : status >= 400 ? 'Client Error' : 'OK'
    }
}

/** Wrap a plain legacy response into a fetch `Response` (for tests/hosts that want one). */
export function toFetchResponse(legacy: LegacyTransportResponse): Response {
    const headers = { 'content-type': 'application/json' }
    if (typeof Response === 'function') {
        return new Response(legacy.body, { status: legacy.status, statusText: legacy.statusText, headers })
    }
    return {
        ok: legacy.status >= 200 && legacy.status < 300,
        status: legacy.status,
        statusText: legacy.statusText,
        headers,
        async text() { return legacy.body },
        async json() { return JSON.parse(legacy.body) as unknown }
    } as unknown as Response
}

// ---------------------------------------------------------------------------
// Facade options + class
// ---------------------------------------------------------------------------

export interface CoreFacadeDiagnostics {
    /** "GET /api/..." → number of times an unmapped route was asked for. */
    unmappedLegacyRoutes: Map<string, number>
    /** Legacy requests answered through the bridge. */
    bridgedRequests: number
    /** Catch-up message requests answered with a latest page (hub has no `after`). */
    messagesAfterFallback: number
    /** `PUT /read-state {type:'unread'}` no-ops (hub has no manual unread). */
    manualUnreadNoop: number
}

export interface CoreFacadeOptions {
    config?: CoreConfig
    configInput?: CoreConfigInput
    fetchImpl?: FetchLike
    webSocketFactory?: (url: string) => WebSocketLike
    loadClient?: BerryCoreBridgeOptions['loadClient']
    wasm?: BerryCoreBridgeOptions['wasm']
    storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null
    now?: () => number
    auth?: CoreAuth
    snapshotEventLimit?: number
    reconnect?: BerryCoreBridgeOptions['reconnect']
}

export interface HandlerResult {
    status?: number
    body?: unknown
    /** Response headers carried back to the old client (e.g. `etag`). */
    headers?: Record<string, string>
}

export interface RouteContext {
    facade: CoreFacade
    req: LegacyTransportRequest
    method: string
    pathname: string
    params: string[]
    query: URLSearchParams
    token: string | null
    signal?: AbortSignal
    timeoutMs: number | null | undefined
}

type RouteHandler = (ctx: RouteContext) => Promise<HandlerResult> | HandlerResult

export interface RouteDef {
    method: string
    pattern: RegExp
    name: string
    handler: RouteHandler
}

export function decodeSegment(raw: string): string {
    try {
        return decodeURIComponent(raw)
    } catch {
        throw new CoreBridgeError('Malformed path segment', { status: 400, code: 'invalid_path' })
    }
}

export function numericParam(raw: string | null): number | null {
    if (raw === null) return null
    const trimmed = raw.trim()
    if (!trimmed) return null
    const value = Number(trimmed)
    return Number.isFinite(value) ? Math.trunc(value) : null
}

export function clampInt(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, Math.trunc(value)))
}

export function parseBodyObject(req: LegacyTransportRequest): Record<string, unknown> {
    if (req.body === null || req.body === undefined || req.body === '') return {}
    if (typeof req.body !== 'string') {
        throw new CoreBridgeError('Invalid JSON body', { status: 400, code: 'invalid_json', hubMessage: 'Invalid JSON body' })
    }
    let parsed: unknown
    try {
        parsed = JSON.parse(req.body)
    } catch {
        throw new CoreBridgeError('Invalid JSON body', { status: 400, code: 'invalid_json', hubMessage: 'Invalid JSON body' })
    }
    if (parsed === null || parsed === undefined) return {}
    if (!isRecord(parsed)) {
        throw new CoreBridgeError('Request body must be a JSON object', { status: 400, code: 'invalid_json', hubMessage: 'Request body must be a JSON object' })
    }
    return parsed
}

export function badRequest(code: string, message: string): CoreBridgeError {
    return new CoreBridgeError(`HTTP 400 Bad Request: ${JSON.stringify({ error: { code, message } })}`, {
        status: 400,
        code,
        hubMessage: message
    })
}

export function contextForProjection(facade: CoreFacade): ProjectionContext {
    return { now: facade.now() }
}

export function asSummary(legacy: LegacySessionSummary): SessionSummary {
    return legacy as unknown as SessionSummary
}

export function asSession(legacy: LegacySession): Session {
    return legacy as unknown as Session
}

export function projectHealth(raw: unknown): HubHealthResponse {
    const record = isRecord(raw) ? raw : {}
    const status = typeof record.status === 'string' ? record.status : 'ok'
    const protocolVersion = typeof record.protocolVersion === 'number' ? record.protocolVersion : 0
    const out: HubHealthResponse = { status, protocolVersion }
    if (typeof record.apiVersion === 'number') out.apiVersion = record.apiVersion
    if (typeof record.version === 'string' || record.version === null) out.version = record.version
    return out
}

export interface LegacyFeaturesPayload {
    githubPrAwareness: { enabled: boolean; source: 'env' | 'file' | 'default' }
    prChipDisplay: PrChipDisplayProfile
    inputTranslation?: { available: boolean }
    toolSemantics?: unknown
    /**
     * Legacy telemetry uplink capability bit. The Rust hub's
     * `POST /api/v1/telemetry/events` expects a different body than the old
     * SDK sends, so core mode keeps this false (the old SDK then disables
     * itself cleanly instead of posting to an unbridged `/api/telemetry/events`).
     */
    telemetry: boolean
    telemetryLevel: number
}

function featureEnabled(raw: unknown, name: string): boolean {
    if (!isRecord(raw) || !Array.isArray(raw.features)) return false
    for (const entry of raw.features) {
        if (isRecord(entry) && entry.name === name) return entry.enabled === true
    }
    return false
}

/**
 * Map the Rust hub's `{features:[{name,enabled}]}` onto the old Web's
 * `/api/features` payload. The old shell only reads four keys:
 *   - `githubPrAwareness.enabled` → PR chips / link-PR menu (Rust hub: false),
 *   - `prChipDisplay` → chip profile (defaults),
 *   - `inputTranslation.available` → per-session input translation (false),
 *   - `toolSemantics` → tool-card labels (undefined → built-in catalog),
 * plus `telemetry` / `telemetryLevel` consumed by the old telemetry SDK.
 * bots / voice / files / git / terminal / agent-terminal / passkey / usage /
 * search / tasks / skills / attachments / export / scratchlist have no entry
 * in this payload; they are degraded by the route table instead.
 */
export function projectFeatures(raw: unknown): LegacyFeaturesPayload {
    return {
        githubPrAwareness: {
            enabled: featureEnabled(raw, 'githubProxy') || featureEnabled(raw, 'githubPrAwareness'),
            source: 'default'
        },
        prChipDisplay: DEFAULT_PR_CHIP_DISPLAY,
        inputTranslation: { available: false },
        telemetry: false,
        telemetryLevel: 0
    }
}

export function projectMachine(raw: unknown): Machine {
    const record = isRecord(raw) ? raw : {}
    const id = typeof record.id === 'string' ? record.id : ''
    const namespace = typeof record.namespace === 'string' ? record.namespace : 'default'
    const name = typeof record.name === 'string' && record.name.length > 0 ? record.name : undefined
    const createdAt = typeof record.createdAt === 'number' ? record.createdAt : 0
    const updatedAt = typeof record.updatedAt === 'number' ? record.updatedAt : createdAt
    const lastSeenAt = typeof record.lastSeenAt === 'number' ? record.lastSeenAt : null
    const online = record.onlineState === 'online'
    const runnerVersion = typeof record.runnerVersion === 'string' ? record.runnerVersion : ''
    const capabilities = isRecord(record.capabilities) ? record.capabilities : {}
    // A Rust runner reports its build (`buildLabel`, a commit short hash) and
    // the unified app version. The hash belongs in the build field/upgrade
    // matching, never in the user-facing "CLI" number: the machine picker
    // must show a semantic version (e.g. 0.2.87), not a 8-char code.
    const buildLabel = typeof capabilities.buildLabel === 'string' ? capabilities.buildLabel.trim() : ''
    const capabilityVersion = typeof capabilities.cliVersion === 'string' ? capabilities.cliVersion.trim() : ''
    const appVersion = (() => {
        try {
            return typeof __APP_VERSION__ === 'string' && __APP_VERSION__.trim().length > 0 ? __APP_VERSION__.trim() : ''
        } catch {
            return ''
        }
    })()
    const cliVersion = capabilityVersion
        || (buildLabel && appVersion ? appVersion : '')
        || runnerVersion
        || buildLabel
    const metadata: MachineMetadata = {
        host: name ?? id,
        platform: (() => {
            if (typeof record.platform === 'string' && record.platform.length > 0) return record.platform
            if (typeof capabilities.platform === 'string' && capabilities.platform.length > 0) {
                return capabilities.platform
            }
            return 'unknown'
        })(),
        happyCliVersion: cliVersion,
        ...(buildLabel ? { runnerBuild: buildLabel } : {})
    }
    if (name) metadata.displayName = name
    if (Array.isArray(record.capabilities)) {
        const capabilities = record.capabilities.filter((item): item is string => typeof item === 'string')
        if (capabilities.length > 0) metadata.capabilities = capabilities
    } else if (record.capabilities && typeof record.capabilities === 'object') {
        // New Rust runner advertises an object ({terminal, streaming, ...}); the
        // legacy shell's skew banner checks the required machine-capability
        // strings. The bridge implements availability checks and degrades the
        // rest, so advertise the two required capabilities to avoid a false
        // "runner too old" banner (and the click-blocking status stack).
        metadata.capabilities = ['agent-availability', 'cursor-chat-store-status']
        // A runner that says which build it is (`buildSha256`) can be brought
        // to another over the wire (`runner.upgrade`): the page offers that.
        if (typeof capabilities.buildSha256 === 'string' && capabilities.buildSha256.length > 0) {
            metadata.capabilities = ['agent-availability', 'cursor-chat-store-status', 'upgrade-runner']
        }
    }
    return {
        id,
        namespace,
        seq: 0,
        createdAt,
        updatedAt,
        active: online,
        activeAt: lastSeenAt ?? updatedAt,
        metadata,
        metadataVersion: updatedAt,
        runnerState: online ? { status: 'running' } : null,
        runnerStateVersion: updatedAt
    } as Machine
}

export function normalizeAttachmentRefs(raw: unknown): Array<{ fileId: string; filename?: string; mime?: string; size?: number }> {
    if (!Array.isArray(raw)) return []
    const out: Array<{ fileId: string; filename?: string; mime?: string; size?: number }> = []
    for (const item of raw) {
        if (!isRecord(item)) continue
        // The legacy upload adapter sends `{id, path}` where `path` is what the
        // upload endpoint returned. In core mode uploads return a Rust hub
        // `file_<hex>` id as `path`, so prefer it over the client-local `id`.
        const fileId = typeof item.fileId === 'string' && item.fileId.length > 0
            ? item.fileId
            : (hubFileIdOfPath(item.path)
                ?? (typeof item.id === 'string' && item.id.length > 0 ? item.id : null))
        if (!fileId) continue
        const ref: { fileId: string; filename?: string; mime?: string; size?: number } = { fileId }
        if (typeof item.filename === 'string') ref.filename = item.filename
        const mime = typeof item.mime === 'string' ? item.mime : (typeof item.mimeType === 'string' ? item.mimeType : null)
        if (mime) ref.mime = mime
        if (typeof item.size === 'number' && Number.isFinite(item.size)) ref.size = item.size
        out.push(ref)
    }
    return out
}

export class CoreFacade implements LegacyTransport {
    readonly config: CoreConfig
    readonly auth: CoreAuth
    readonly diagnostics: CoreFacadeDiagnostics
    /** The scheduled rows each session's pages were last served (`./scheduled-send`). */
    readonly servedSchedules = new ServedSchedules()

    private readonly fetchImpl: FetchLike | undefined
    private readonly webSocketFactory: ((url: string) => WebSocketLike) | undefined
    private readonly loadClient: BerryCoreBridgeOptions['loadClient']
    private readonly wasm: BerryCoreBridgeOptions['wasm']
    private readonly nowFn: () => number
    private readonly snapshotEventLimit: number | undefined
    private readonly reconnect: BerryCoreBridgeOptions['reconnect']
    private readonly restClient: CoreRest

    private bridgeInstance: BerryCoreBridge | null = null
    private bridgeToken: string | null = null
    private lastToken: string | null = null
    /** Latest online machine ids per token key (filled by listMachines). */
    readonly onlineMachineSets = new Map<string, Set<string>>()

    constructor(options: CoreFacadeOptions = {}) {
        this.config = options.config ?? resolveCoreConfig(options.configInput)
        this.fetchImpl = options.fetchImpl
        this.webSocketFactory = options.webSocketFactory
        this.loadClient = options.loadClient
        this.wasm = options.wasm
        this.nowFn = options.now ?? (() => Date.now())
        this.snapshotEventLimit = options.snapshotEventLimit
        this.reconnect = options.reconnect
        this.auth = options.auth ?? new CoreAuth({
            config: this.config,
            fetchImpl: options.fetchImpl,
            storage: options.storage,
            now: this.nowFn
        })
        this.restClient = new CoreRest({
            hubBaseUrl: this.config.httpBase,
            token: null,
            fetchImpl: options.fetchImpl
        })
        const stored = this.auth.storedToken()
        if (stored) this.restClient.setToken(stored)
        this.diagnostics = {
            unmappedLegacyRoutes: new Map(),
            bridgedRequests: 0,
            messagesAfterFallback: 0,
            manualUnreadNoop: 0
        }
    }

    now(): number {
        return this.nowFn()
    }

    /**
     * Namespace filter for list/machine reads. Remembers the namespace from a
     * pasted static token (`tok:work`) even though only the base token is
     * stored/sent as the bearer; `?coreNamespace=all` disables the filter.
     */
    namespaceForToken(token: string | null): string | null {
        if (this.config.namespaceFilter === null) return null
        if (token) {
            const parsed = parseLegacyAccessToken(token)
            if (parsed && parsed.namespace !== 'default') return parsed.namespace
            const identity = this.auth.storedIdentity()
            if (identity && this.auth.storedToken() === token && identity.namespace.length > 0) {
                return identity.namespace
            }
        }
        return this.config.namespaceHint || 'default'
    }

    /** The active bridge for the current token, or null if none was created yet. */
    getBridge(): BerryCoreBridge | null {
        return this.bridgeInstance
    }

    /** Create (or refresh) the singleton bridge for `token` (falls back to stored token). */
    ensureBridge(token?: string | null): BerryCoreBridge {
        const candidate = typeof token === 'string' && token.trim().length > 0
            ? token.trim()
            : (this.lastToken ?? this.auth.storedToken())
        if (!candidate) {
            throw new CoreBridgeError('HTTP 401 Unauthorized: {"error":{"code":"missing_token","message":"Missing access token"}}', {
                status: 401,
                code: 'missing_token',
                hubMessage: 'Missing access token'
            })
        }
        if (this.bridgeInstance && this.bridgeToken === candidate) {
            this.restClient.setToken(candidate)
            return this.bridgeInstance
        }
        this.disposeBridge()
        const bridge = createBerryCoreBridge({
            config: { hubBaseUrl: this.config.httpBase, token: candidate },
            loadClient: this.loadClient,
            wasm: this.wasm,
            reconnect: this.reconnect,
            snapshotEventLimit: this.snapshotEventLimit,
            now: this.nowFn
        })
        this.bridgeInstance = bridge
        this.bridgeToken = candidate
        this.lastToken = candidate
        this.restClient.setToken(candidate)
        return bridge
    }

    getRestClient(token?: string | null): CoreRest {
        if (typeof token === 'string' && token.trim().length > 0) this.restClient.setToken(token.trim())
        else if (token === null) this.restClient.setToken(null)
        return this.restClient
    }

    /**
     * Raw binary fetch against the core hub (upload/file routes cannot go
     * through the JSON-only `CoreRest`). Never logs the token; the response is
     * returned unparsed so callers decide how to map errors.
     */
    async rawFetch(
        method: string,
        path: string,
        options: {
            query?: Record<string, QueryValue>
            body?: BodyInit | null
            headers?: Record<string, string>
            token?: string | null
            signal?: AbortSignal
            timeoutMs?: number | null
        } = {}
    ): Promise<Response> {
        const fetchImpl = this.fetchImpl ?? (typeof fetch === 'function' ? fetch.bind(globalThis) : undefined)
        if (!fetchImpl) {
            throw new CoreBridgeError('fetch is unavailable in this environment', { code: 'fetch_unavailable' })
        }
        const url = buildRestUrl(this.config.httpBase, path, options.query)
        const headers: Record<string, string> = { accept: 'application/json', ...(options.headers ?? {}) }
        const token = options.token !== undefined ? options.token : (this.lastToken ?? this.auth.storedToken())
        if (token) headers.authorization = `Bearer ${token}`
        const controller = new AbortController()
        let timedOut = false
        let timer: ReturnType<typeof setTimeout> | null = null
        const outer = options.signal
        if (outer) {
            if (outer.aborted) controller.abort()
            else outer.addEventListener('abort', () => controller.abort(), { once: true })
        }
        const waitMs = options.timeoutMs === undefined ? 60_000 : options.timeoutMs
        if (waitMs !== null && waitMs >= 0) {
            timer = setTimeout(() => {
                timedOut = true
                controller.abort()
            }, waitMs)
        }
        const display = `${method.toUpperCase()} ${path}`
        try {
            const init: RequestInit = {
                method: method.toUpperCase(),
                headers,
                signal: controller.signal
            }
            if (options.body !== undefined && options.body !== null) init.body = options.body
            return await fetchImpl(url, init)
        } catch (error) {
            if (timedOut) {
                throw new CoreBridgeError(`Request timed out after ${waitMs}ms: ${display}`, {
                    status: 0, code: 'timeout', retryable: true, cause: error
                })
            }
            if (outer?.aborted) {
                throw new CoreBridgeError(`Request aborted: ${display}`, {
                    status: 0, code: 'aborted', retryable: false, cause: error
                })
            }
            throw new CoreBridgeError(`Network error: ${display}`, {
                status: 0, code: 'network_error', retryable: true, cause: error
            })
        } finally {
            if (timer) clearTimeout(timer)
        }
    }

    async authenticate(
        payload: { accessToken: string } | { initData: string } | { passkeySession: string },
        options?: { signal?: AbortSignal; keepalive?: boolean }
    ): Promise<AuthResponse> {
        const auth = await this.auth.authenticate(payload, options)
        if (this.bridgeInstance && this.bridgeToken !== auth.token) this.disposeBridge()
        this.lastToken = auth.token
        this.restClient.setToken(auth.token)
        return auth
    }

    async handleLegacy(req: LegacyTransportRequest): Promise<LegacyTransportResponse> {
        const method = (req.method || 'GET').toUpperCase()
        let url: URL
        try {
            url = new URL(req.path, 'http://core.local')
        } catch {
            return this.errorResponse(badRequest('invalid_path', 'Invalid request path'))
        }
        const token = typeof req.token === 'string' && req.token.trim().length > 0
            ? req.token.trim()
            : (this.lastToken ?? this.auth.storedToken())
        if (this.bridgeInstance && this.bridgeToken !== token) {
            // Identity changed (login as another user / token rotation): close
            // the old WS bridge so the next ensureBridge() rebuilds it for the
            // new token instead of keeping a subscription on the old one.
            this.disposeBridge()
        }
        if (token) {
            this.lastToken = token
            this.restClient.setToken(token)
        } else {
            this.restClient.setToken(null)
        }
        const matched = matchRoute(method, url.pathname)
        if (!matched) {
            this.recordUnmapped(method, url.pathname)
            return {
                status: 501,
                statusText: statusTextFor(501),
                body: JSON.stringify({
                    code: 'core_route_unmapped',
                    error: `legacy route ${method} ${url.pathname} is not bridged to the Rust hub yet`,
                    message: `legacy route ${method} ${url.pathname} is not bridged to the Rust hub yet`
                })
            }
        }
        const ctx: RouteContext = {
            facade: this,
            req,
            method,
            pathname: url.pathname,
            params: matched.params.map(decodeSegment),
            query: url.searchParams,
            token,
            signal: req.signal,
            timeoutMs: req.timeoutMs
        }
        try {
            this.diagnostics.bridgedRequests += 1
            const result = await matched.def.handler(ctx)
            const status = result.status ?? 200
            const body = result.body === undefined ? { ok: true } : result.body
            return {
                status,
                statusText: statusTextFor(status),
                body: JSON.stringify(body),
                ...(result.headers ? { headers: result.headers } : {})
            }
        } catch (error) {
            if (isCoreBridgeError(error)) return this.errorResponse(error)
            if (error instanceof Error) {
                return {
                    status: 500,
                    statusText: statusTextFor(500),
                    body: JSON.stringify({ code: 'core_bridge_internal', error: error.message, message: error.message })
                }
            }
            return {
                status: 500,
                statusText: statusTextFor(500),
                body: JSON.stringify({ code: 'core_bridge_internal', error: String(error), message: String(error) })
            }
        }
    }

    private errorResponse(error: CoreBridgeError): LegacyTransportResponse {
        if (error.status >= 400) {
            return {
                status: error.status,
                statusText: statusTextFor(error.status),
                body: JSON.stringify(toLegacyErrorBody(error))
            }
        }
        // Network / timeout / abort (status 0): throw so the old request() retry
        // / auth-refresh wrapper can treat it like a fetch rejection.
        throw error
    }

    supportsLegacyRoute(method: string, path: string): boolean {
        const upper = method.toUpperCase()
        if (upper === 'POST' && /^\/api\/auth(?:\?|$)/.test(path)) return true
        try {
            const url = new URL(path, 'http://core.local')
            return matchRoute(upper, url.pathname) !== null
        } catch {
            return false
        }
    }

    recordUnmapped(method: string, pathname: string): void {
        const key = `${method} ${pathname}`
        this.diagnostics.unmappedLegacyRoutes.set(key, (this.diagnostics.unmappedLegacyRoutes.get(key) ?? 0) + 1)
    }

    private disposeBridge(): void {
        if (this.bridgeInstance) {
            try {
                this.bridgeInstance.dispose()
            } catch {
                /* ignore */
            }
        }
        this.bridgeInstance = null
        this.bridgeToken = null
    }

    dispose(): void {
        this.disposeBridge()
        this.lastToken = null
        this.restClient.setToken(null)
    }
}

export function createCoreFacade(options: CoreFacadeOptions = {}): CoreFacade {
    return new CoreFacade(options)
}

// ---------------------------------------------------------------------------
// Facade helpers shared by route handlers
// ---------------------------------------------------------------------------

export function coreRequest(
    ctx: RouteContext,
    method: string,
    path: string,
    options: { query?: Record<string, string | number | boolean | null | undefined>; body?: unknown; timeoutMs?: number | null } = {}
): Promise<unknown> {
    const rest = ctx.facade.getRestClient(ctx.token)
    return rest.request(method, path, {
        query: options.query,
        body: options.body,
        signal: ctx.signal,
        timeoutMs: options.timeoutMs !== undefined ? options.timeoutMs : ctx.timeoutMs
    })
}

export async function fetchSessionDto(
    ctx: RouteContext,
    bridge: BerryCoreBridge,
    sessionId: string
): Promise<NormalizedSessionDto> {
    const raw = await coreRequest(ctx, 'GET', `/api/v1/sessions/${encodeURIComponent(sessionId)}`)
    const dtoRaw = isRecord(raw) && isRecord(raw.session) ? raw.session : null
    const dto = dtoRaw ? bridge.rememberSessionDto(dtoRaw) : null
    if (!dto) {
        throw new CoreBridgeError('HTTP 404 Not Found: {"error":{"code":"session_not_found","message":"session not found"}}', {
            status: 404,
            code: 'session_not_found',
            hubMessage: 'Session not found'
        })
    }
    return dto
}

export async function ensureSessionDto(
    ctx: RouteContext,
    bridge: BerryCoreBridge,
    sessionId: string
): Promise<NormalizedSessionDto> {
    return bridge.getSessionDto(sessionId) ?? await fetchSessionDto(ctx, bridge, sessionId)
}

export function viewFor(bridge: BerryCoreBridge, sessionId: string): CoreSessionViewModel | null {
    const vm = bridge.view(sessionId)
    return vm && vm.sessionId === sessionId ? vm : null
}

export async function ensureView(ctx: RouteContext, bridge: BerryCoreBridge, sessionId: string): Promise<CoreSessionViewModel> {
    let vm = viewFor(bridge, sessionId)
    if (vm) return vm
    const dto = await fetchSessionDto(ctx, bridge, sessionId)
    try {
        await bridge.loadSnapshot(sessionId, { signal: ctx.signal })
    } catch (error) {
        if (isCoreBridgeError(error) && error.status === 404) throw error
        // Keep a readable fallback below (e.g. snapshot unavailable); the old
        // page still gets the DTO projection instead of crashing.
    }
    vm = viewFor(bridge, sessionId)
    if (vm) return vm
    const fallback = projectSessionView({
        sessionId,
        epoch: dto.epoch,
        lastSeq: dto.lastSeq,
        title: dto.title
    }, dto)
    if (fallback) return fallback
    throw new CoreBridgeError('Session view is unavailable', { status: 502, code: 'core_view_unavailable' })
}

async function summarizeBridgeSessions(
    ctx: RouteContext,
    bridge: ReturnType<CoreFacade['ensureBridge']>,
    sessions: ReadonlyArray<{ id: string }>,
    onlineMachineIds?: ReadonlySet<string>
): Promise<SessionSummary[]> {
    const summaries: SessionSummary[] = []
    for (const item of sessions) {
        const dto = bridge.getSessionDto(item.id) ?? item
        const vm = viewFor(bridge, item.id)
        const projectionCtx = { ...contextForProjection(ctx.facade), onlineMachineIds }
        if (vm) summaries.push(asSummary(projectSessionSummary(dto, vm.raw, projectionCtx)))
        else summaries.push(asSummary(projectSessionSummary(dto, null, projectionCtx)))
    }
    return sortSessionSummaries(summaries)
}

export async function listSummaries(ctx: RouteContext, limit: number = 500, onlineIds?: ReadonlySet<string>): Promise<SessionSummary[]> {
    const onlineMachineIds = onlineIds ?? cachedOnlineMachineIds(ctx)
    const bridge = ctx.facade.ensureBridge(ctx.token)
    const namespace = ctx.facade.namespaceForToken(ctx.token)
    const result = await bridge.listSessions({
        limit,
        archived: 'all',
        namespace: namespace ?? undefined,
        signal: ctx.signal
    })
    return await summarizeBridgeSessions(ctx, bridge, result.sessions, onlineMachineIds)
}

/** The list read that keeps the hub's ETag: an unchanged list answers `304`. */
export async function listSummariesConditional(
    ctx: RouteContext,
    ifNoneMatch?: string
): Promise<{ notModified: boolean; etag: string | null; summaries: SessionSummary[] | null }> {
    const bridge = ctx.facade.ensureBridge(ctx.token)
    const namespace = ctx.facade.namespaceForToken(ctx.token)
    const out = await bridge.listSessionsConditional({
        limit: 500,
        archived: 'all',
        namespace: namespace ?? undefined,
        signal: ctx.signal,
        ifNoneMatch
    })
    if (out.notModified) return { notModified: true, etag: out.etag, summaries: null }
    const summaries = await summarizeBridgeSessions(
        ctx,
        bridge,
        out.result?.sessions ?? [],
        cachedOnlineMachineIds(ctx)
    )
    return { notModified: false, etag: out.etag, summaries }
}

export async function listMachines(ctx: RouteContext): Promise<Machine[]> {
    const namespace = ctx.facade.namespaceForToken(ctx.token)
    const raw = await coreRequest(ctx, 'GET', '/api/v1/machines', {
        query: namespace ? { namespace } : undefined
    })
    if (!isRecord(raw) || !Array.isArray(raw.machines)) {
        throw new CoreBridgeError('Invalid machines response', { status: 502, code: 'invalid_machines_response' })
    }
    const machines = raw.machines.filter(isRecord).map(projectMachine)
    const tokenKey = ctx.token ?? ''
    this_facade_online(ctx).set(tokenKey, new Set(machines.filter((m) => m.active).map((m) => m.id)))
    return machines
}

function this_facade_online(ctx: RouteContext): Map<string, Set<string>> {
    return ctx.facade.onlineMachineSets
}

export function cachedOnlineMachineIds(ctx: RouteContext): ReadonlySet<string> | undefined {
    return ctx.facade.onlineMachineSets.get(ctx.token ?? '')
}

export async function getFeaturesPayload(ctx: RouteContext): Promise<LegacyFeaturesPayload> {
    const raw = await coreRequest(ctx, 'GET', '/api/v1/features')
    return projectFeatures(raw)
}


export async function routeLegacyRequest(facade: CoreFacade, req: LegacyTransportRequest): Promise<LegacyTransportResponse> {
    return await facade.handleLegacy(req)
}

// ---------------------------------------------------------------------------
// Default (rust-mode) facade singleton
// ---------------------------------------------------------------------------

let defaultFacade: CoreFacade | null | undefined

/**
 * One-time reset of the old Web's persisted message windows after the bridge
 * changed how pages are read. Windows saved by earlier builds can hold rows
 * the server no longer serves (old synthetic tool cards, stale cursors), and
 * the window only upserts — never drops them — so they would keep crowding the
 * newest messages out of a revisit.
 */
const WINDOW_CACHE_REV = '2026-12-28-timeline-single-cursor'
function resetStaleWindowCachesOnce(): void {
    try {
        if (typeof localStorage === 'undefined') return
        if (localStorage.getItem('berry_core_window_cache_rev') === WINDOW_CACHE_REV) return
        localStorage.setItem('berry_core_window_cache_rev', WINDOW_CACHE_REV)
        const prefixes = ['berry:message-window:v2:', 'berry:message-window:v3:']
        for (const storage of [localStorage, typeof sessionStorage !== 'undefined' ? sessionStorage : null]) {
            if (!storage) continue
            for (let i = storage.length - 1; i >= 0; i -= 1) {
                const key = storage.key(i)
                if (key && prefixes.some((prefix) => key.startsWith(prefix))) storage.removeItem(key)
            }
        }
        void clearOfflineWindows(getActiveOfflineCacheScope())
    } catch {
        // Best effort; a failure only costs one cached repaint.
    }
}

/** True iff the resolved mode is `rust` (query > session > env > storage > old). */
export function isRustCoreEnabled(input?: CoreConfigInput): boolean {
    return isCoreModeEnabled(input)
}

/**
 * The process-wide rust-mode facade. Returns null in `old` mode (and does not
 * create an instance), so the legacy chain stays untouched.
 */
export function getDefaultCoreFacade(): CoreFacade | null {
    if (!isCoreModeEnabled()) return null
    if (defaultFacade === undefined) {
        reclaimDeadClientStorage()
        resetStaleWindowCachesOnce()
        try {
            defaultFacade = createCoreFacade()
        } catch {
            defaultFacade = null
        }
    }
    return defaultFacade ?? null
}

/**
 * The runner build the hub brings its machines to — the newest one put on
 * the hub — for the page's "is there a newer Agent" hint. On the Rust stack
 * that is the hub's own list of builds, not a public release index. The
 * build's name, '' when none has been put on the hub; null when the Rust
 * core is not in use.
 */
export async function coreRunnerReleaseVersion(signal?: AbortSignal): Promise<string | null> {
    const facade = getDefaultCoreFacade()
    if (!facade) return null
    const raw = await facade.getRestClient().request('GET', '/api/v1/runner-builds', { signal, timeoutMs: 8000 })
    const builds = isRecord(raw) && Array.isArray(raw.builds) ? raw.builds : []
    const newest = builds.find(isRecord)
    return newest ? asString(newest.version) ?? '' : ''
}

/** The active bridge of the default facade if one has been created, else null (never creates one). */
export function activeBridge(): BerryCoreBridge | null {
    if (!isCoreModeEnabled()) return null
    if (defaultFacade === undefined) return null
    return defaultFacade?.getBridge() ?? null
}

/** Ensure the default facade's singleton bridge exists for `token`; null in old mode. */
export function ensureSingletonBridge(token?: string | null): BerryCoreBridge | null {
    const facade = getDefaultCoreFacade()
    if (!facade) return null
    return facade.ensureBridge(token)
}

/** Dispose the default facade + bridge (leaves storage and the old chain untouched). */
export function dispose(): void {
    if (defaultFacade) {
        try {
            defaultFacade.dispose()
        } catch {
            /* ignore */
        }
    }
    defaultFacade = undefined
}

/** Tests only: inject a facade (or null to force "no facade") as the default. */
export function __setDefaultCoreFacadeForTests(facade: CoreFacade | null): void {
    defaultFacade = facade
}

/** Tests only: return to the lazily resolved default. */
export function __resetDefaultCoreFacadeForTests(): void {
    if (defaultFacade) {
        try {
            defaultFacade.dispose()
        } catch {
            /* ignore */
        }
    }
    defaultFacade = undefined
}