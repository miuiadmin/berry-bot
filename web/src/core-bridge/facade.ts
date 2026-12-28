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

import { AGENT_MESSAGE_PAYLOAD_TYPE, DEFAULT_PR_CHIP_DISPLAY, compareSessionSummaries } from '@berry/protocol'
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
import { isCoreModeEnabled, resolveCoreConfig } from './config'
import type { CoreConfig, CoreConfigInput } from './config'
import { publishBridgeEvent } from './events'
import { clearOfflineWindows, getActiveOfflineCacheScope } from '@/lib/offlineCache'
import { UNRESOLVED_DELIVERY, projectToolCallMessage, projectToolImages, projectToolResultMessage } from './projections'
import { degradeRoutes } from './routes-degrade'
import { asFiniteNumber, asString, bridgeHttpError, hubFileIdOfPath } from './routes-helpers'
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

export interface LegacyTransportRequest {
    method: string
    /** Path + query as the old ApiClient built it, e.g. `/api/sessions/s1/messages?limit=20`. */
    path: string
    /** JSON body text (old ApiClient serialises JSON); null/undefined when absent. */
    body?: string | null
    /** Bearer token the ApiClient resolved for this request (never logged). */
    token?: string | null
    /** Conditional-read validators (e.g. `if-none-match`) the caller presented. */
    headers?: Record<string, string>
    signal?: AbortSignal
    timeoutMs?: number | null
    keepalive?: boolean
}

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
    loadCore?: BerryCoreBridgeOptions['loadCore']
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

interface RouteContext {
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

interface RouteDef {
    method: string
    pattern: RegExp
    name: string
    handler: RouteHandler
}

function decodeSegment(raw: string): string {
    try {
        return decodeURIComponent(raw)
    } catch {
        throw new CoreBridgeError('Malformed path segment', { status: 400, code: 'invalid_path' })
    }
}

function numericParam(raw: string | null): number | null {
    if (raw === null) return null
    const trimmed = raw.trim()
    if (!trimmed) return null
    const value = Number(trimmed)
    return Number.isFinite(value) ? Math.trunc(value) : null
}

function clampInt(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, Math.trunc(value)))
}

function parseBodyObject(req: LegacyTransportRequest): Record<string, unknown> {
    if (req.body === null || req.body === undefined || req.body === '') return {}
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

function badRequest(code: string, message: string): CoreBridgeError {
    return new CoreBridgeError(`HTTP 400 Bad Request: ${JSON.stringify({ error: { code, message } })}`, {
        status: 400,
        code,
        hubMessage: message
    })
}

function contextForProjection(facade: CoreFacade): ProjectionContext {
    return { now: facade.now() }
}

function asSummary(legacy: LegacySessionSummary): SessionSummary {
    return legacy as unknown as SessionSummary
}

function asSession(legacy: LegacySession): Session {
    return legacy as unknown as Session
}

function projectHealth(raw: unknown): HubHealthResponse {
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

function normalizeAttachmentRefs(raw: unknown): Array<{ fileId: string; filename?: string; mime?: string; size?: number }> {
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

    private readonly fetchImpl: FetchLike | undefined
    private readonly webSocketFactory: ((url: string) => WebSocketLike) | undefined
    private readonly loadCore: BerryCoreBridgeOptions['loadCore']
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
        this.loadCore = options.loadCore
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
            fetchImpl: this.fetchImpl,
            webSocketFactory: this.webSocketFactory,
            loadCore: this.loadCore,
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

function coreRequest(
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

async function fetchSessionDto(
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

async function ensureSessionDto(
    ctx: RouteContext,
    bridge: BerryCoreBridge,
    sessionId: string
): Promise<NormalizedSessionDto> {
    return bridge.getSessionDto(sessionId) ?? await fetchSessionDto(ctx, bridge, sessionId)
}

function viewFor(bridge: BerryCoreBridge, sessionId: string): CoreSessionViewModel | null {
    const vm = bridge.view(sessionId)
    return vm && vm.sessionId === sessionId ? vm : null
}

async function ensureView(ctx: RouteContext, bridge: BerryCoreBridge, sessionId: string): Promise<CoreSessionViewModel> {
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
    summaries.sort(compareSessionSummaries)
    return summaries
}

async function listSummaries(ctx: RouteContext, limit: number = 500, onlineIds?: ReadonlySet<string>): Promise<SessionSummary[]> {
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
async function listSummariesConditional(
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

async function listMachines(ctx: RouteContext): Promise<Machine[]> {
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

function cachedOnlineMachineIds(ctx: RouteContext): ReadonlySet<string> | undefined {
    return ctx.facade.onlineMachineSets.get(ctx.token ?? '')
}

async function getFeaturesPayload(ctx: RouteContext): Promise<LegacyFeaturesPayload> {
    const raw = await coreRequest(ctx, 'GET', '/api/v1/features')
    return projectFeatures(raw)
}

// ---------------------------------------------------------------------------
// Route handlers (P0 set, DESIGN §6.3)
// ---------------------------------------------------------------------------

const SESSION_ID = '([^/]+)'
const REQUEST_ID = '([^/]+)'

const routes: RouteDef[] = [
    {
        method: 'GET',
        pattern: /^\/health$/,
        name: 'getHealth',
        handler: async (ctx) => {
            const rest = ctx.facade.getRestClient(ctx.token)
            const raw = await rest.request('GET', '/health', { signal: ctx.signal, timeoutMs: ctx.timeoutMs })
            return { body: projectHealth(raw) }
        }
    },
    {
        method: 'GET',
        pattern: /^\/api\/features$/,
        name: 'getFeatures',
        handler: async (ctx) => ({ body: await getFeaturesPayload(ctx) })
    },
    {
        method: 'PATCH',
        pattern: /^\/api\/features$/,
        name: 'patchFeatures',
        // The Rust hub has no PATCH /features; GitHub PR awareness stays off.
        // Answering the current projected payload keeps the old Settings
        // toggle from turning into a 501 toast (the next 30s poll re-reads it).
        handler: async (ctx) => ({ body: await getFeaturesPayload(ctx) })
    },
    {
        method: 'GET',
        pattern: /^\/api\/bootstrap$/,
        name: 'getBootstrap',
        handler: async (ctx) => {
            const [machines, features] = await Promise.all([
                listMachines(ctx),
                getFeaturesPayload(ctx)
            ])
            const onlineIds = new Set(machines.filter((m) => m.active).map((m) => m.id))
            const sessions = await listSummaries(ctx, 500, onlineIds)
            return {
                body: {
                    sessions,
                    machines,
                    features,
                    voiceBackend: { backend: null, backends: [] }
                }
            }
        }
    },
    {
        method: 'GET',
        pattern: /^\/api\/sessions$/,
        name: 'getSessions',
        // The one route the old page polls every 5–15 s: carry the hub's ETag
        // and answer a matching If-None-Match with 304 (the old ApiClient
        // answers it from the rows it holds).
        handler: async (ctx) => {
            const ifNoneMatch = ctx.req.headers?.['if-none-match']
            const list = await listSummariesConditional(ctx, ifNoneMatch)
            const headers = list.etag ? { etag: list.etag } : undefined
            if (list.notModified) return { status: 304, headers }
            return { body: { sessions: list.summaries ?? [] }, headers }
        }
    },
    // W1.6 static session routes (content-search, scratchlist-status, …) must
    // be matched before the generic `/api/sessions/:id` GET below.
    // Session operations and what a session's machine does for the page
    // (fork, rewind, restart, clear, receipts, skills, files, Git): before
    // the generic `/api/sessions/:id` reads and before any degradation.
    ...draftRoutes,
    ...maintenanceRoutes,
    ...sessionOpsRoutes,
    ...machineRoutes,
    ...agentSessionRoutes,
    ...searchRoutes,
    ...pushRoutes,
    ...degradeRoutes,
    {
        method: 'GET',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}$`),
        name: 'getSession',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const bridge = ctx.facade.ensureBridge(ctx.token)
            const dto = await fetchSessionDto(ctx, bridge, sessionId)
            let vm = viewFor(bridge, sessionId)
            if (!vm) {
                try {
                    await bridge.loadSnapshot(sessionId, { signal: ctx.signal })
                } catch (error) {
                    if (isCoreBridgeError(error) && error.status === 404) throw error
                    // Fall through to the DTO-only projection.
                }
                vm = viewFor(bridge, sessionId)
            }
            const onlineMachineIds = cachedOnlineMachineIds(ctx)
            const projectionCtx = { ...contextForProjection(ctx.facade), onlineMachineIds }
            if (vm) {
                const reprojected = vm.raw
                    ? projectSession(dto, vm.raw, projectionCtx)
                    : projectSession(dto, null, projectionCtx)
                return { body: { session: asSession(reprojected) } }
            }
            return { body: { session: asSession(projectSession(dto, null, projectionCtx)) } }
        }
    },
    {
        method: 'PATCH',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}$`),
        name: 'patchSession',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const body = parseBodyObject(ctx.req)
            // What the page changes on a session: its name and whether that
            // name is locked, and whether its input is translated before it
            // reaches the agent. A lock is changed on its own when the name
            // stays (`name` absent), so the two are read separately.
            const named = body.name !== undefined
            const locked = typeof body.titleLocked === 'boolean'
            const translated = typeof body.translateInput === 'boolean'
            if (!named && !locked && !translated) {
                throw new CoreBridgeError(
                    `HTTP 501 Not Implemented: legacy PATCH /api/sessions/:id fields ${Object.keys(body).join(',') || '(none)'} are not bridged yet`,
                    { status: 501, code: 'core_route_unmapped', hubMessage: 'legacy session patch not bridged yet' }
                )
            }
            const bridge = ctx.facade.ensureBridge(ctx.token)
            const hubBody: Record<string, unknown> = {}
            // A name (`null` or empty clears it) goes to the hub as the title.
            if (named) hubBody.title = typeof body.name === 'string' ? body.name.trim() : ''
            if (locked) hubBody.titleLocked = body.titleLocked
            if (translated) {
                // Send only the key being changed: the hub merges it atomically
                // so a cached (or absent) full metadata blob cannot erase pin
                // mode, native session ids, model effort, etc.
                hubBody.metadataPatch = { translateInput: body.translateInput }
            }
            const raw = await coreRequest(ctx, 'PATCH', `/api/v1/sessions/${encodeURIComponent(sessionId)}`, {
                body: hubBody
            })
            if (isRecord(raw) && isRecord(raw.session)) bridge.rememberSessionDto(raw.session)
            return { body: { ok: true } }
        }
    },
    {
        method: 'DELETE',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}$`),
        name: 'deleteSession',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const path = `/api/v1/sessions/${encodeURIComponent(sessionId)}`
            try {
                await coreRequest(ctx, 'DELETE', path)
            } catch (error) {
                if (isCoreBridgeError(error) && error.status === 409 && error.code === 'session_not_archived') {
                    await coreRequest(ctx, 'PATCH', path, { body: { status: 'archived' } })
                    await coreRequest(ctx, 'DELETE', path)
                } else {
                    throw error
                }
            }
            return { body: { ok: true } }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}/archive$`),
        name: 'archiveSession',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const raw = await coreRequest(ctx, 'PATCH', `/api/v1/sessions/${encodeURIComponent(sessionId)}`, {
                body: { status: 'archived' }
            })
            if (isRecord(raw) && isRecord(raw.session)) ctx.facade.ensureBridge(ctx.token).rememberSessionDto(raw.session)
            return { body: { ok: true } }
        }
    },
    {
        method: 'PATCH',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}/summary$`),
        name: 'updateSessionSummary',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const body = parseBodyObject(ctx.req)
            const text = typeof body.text === 'string' ? body.text.trim() : ''
            // The page sends the lock along with the text; it is kept when it comes.
            const raw = await coreRequest(ctx, 'PATCH', `/api/v1/sessions/${encodeURIComponent(sessionId)}`, {
                body: {
                    title: text,
                    ...(typeof body.titleLocked === 'boolean' ? { titleLocked: body.titleLocked } : {})
                }
            })
            if (isRecord(raw) && isRecord(raw.session)) ctx.facade.ensureBridge(ctx.token).rememberSessionDto(raw.session)
            return { body: { ok: true } }
        }
    },
    {
        method: 'PUT',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}/pin$`),
        name: 'setSessionPinMode',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const body = parseBodyObject(ctx.req)
            const mode = typeof body.mode === 'string' ? body.mode : 'none'
            const bridge = ctx.facade.ensureBridge(ctx.token)
            // The old Web pins in two scopes: project (the hub's `pinned`)
            // and global (kept in the session's metadata as `globalPinned`);
            // a mode is exclusive, so picking one clears the other. The hub
            // merges metadataPatch atomically, so concurrent metadata writers
            // (model, effort, runner native ids) are never overwritten.
            const raw = await coreRequest(ctx, 'PATCH', `/api/v1/sessions/${encodeURIComponent(sessionId)}`, {
                body: {
                    pinned: mode === 'project',
                    metadataPatch: { globalPinned: mode === 'global' }
                }
            })
            if (isRecord(raw) && isRecord(raw.session)) bridge.rememberSessionDto(raw.session)
            return { body: { ok: true } }
        }
    },
    {
        method: 'PUT',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}/read-state$`),
        name: 'updateSessionReadState',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const body = parseBodyObject(ctx.req)
            const bridge = ctx.facade.ensureBridge(ctx.token)
            const kind = body.type === 'unread' ? 'unread' : 'read'
            const cachedReadSeq = bridge.getSessionDto(sessionId)?.lastReadSeq ?? 0
            const dto = await fetchSessionDto(ctx, bridge, sessionId)
            const hubBody: Record<string, unknown> = { type: kind }
            if (typeof body.expectedVersion === 'number' && Number.isFinite(body.expectedVersion)) {
                hubBody.expectedVersion = Math.trunc(body.expectedVersion)
            }
            let requestedReadSeq: number | null = null
            if (kind === 'read') {
                const wanted = typeof body.readRevision === 'number' && Number.isFinite(body.readRevision)
                    ? Math.trunc(body.readRevision)
                    : dto.lastSeq
                // Reads are monotonic: a queued/stale lower revision must never
                // pull the server watermark back below another device's read.
                const floor = Math.max(dto.lastReadSeq ?? 0, cachedReadSeq)
                requestedReadSeq = clampInt(Math.max(wanted, floor), 0, Math.max(0, dto.lastSeq))
                hubBody.readRevision = requestedReadSeq
            }
            const raw = await coreRequest(ctx, 'PUT', `/api/v1/sessions/${encodeURIComponent(sessionId)}/read-state`, {
                body: hubBody
            })
            const applied = isRecord(raw) && typeof raw.lastReadSeq === 'number'
                ? raw.lastReadSeq
                : (requestedReadSeq ?? dto.lastReadSeq ?? 0)
            const manualUnread = isRecord(raw) && typeof raw.manualUnread === 'boolean'
                ? raw.manualUnread
                : kind === 'unread'
            const version = isRecord(raw) && typeof raw.version === 'number'
                ? raw.version
                : (dto.readStateVersion ?? ((dto.epoch ?? 0) * 1_000_000_000 + applied))
            const unreadCount = isRecord(raw) && typeof raw.unreadCount === 'number' ? raw.unreadCount : null
            bridge.patchSessionDto(sessionId, {
                lastReadSeq: applied,
                ...(unreadCount !== null ? { unreadCount } : {}),
                manualUnread,
                readStateVersion: version
            })
            return { body: { readState: { readRevision: applied, manualUnread, version } } }
        }
    },
    {
        method: 'GET',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}/messages$`),
        name: 'getMessages',
        handler: getMessagesHandler
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}/messages$`),
        name: 'sendMessage',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const body = parseBodyObject(ctx.req)
            if (body.scheduledAt !== undefined && body.scheduledAt !== null) {
                throw badRequest('unsupported_scheduled_message', 'Scheduled messages are not supported by the Rust hub yet')
            }
            const text = typeof body.text === 'string' ? body.text : ''
            if (!text) throw badRequest('invalid_request', 'text must be a non-empty string')
            const localId = typeof body.localId === 'string' && body.localId.length > 0 ? body.localId : undefined
            const attachments = normalizeAttachmentRefs(body.attachments)
            const bridge = ctx.facade.ensureBridge(ctx.token)
            const commandId = typeof body.commandId === 'string' && body.commandId.length > 0 ? body.commandId : undefined
            const command = await bridge.sendPrompt(sessionId, text, localId, {
                ...(attachments.length > 0 ? { attachments } : {}),
                ...(commandId ? { commandId } : {})
            })
            // The Rust hub emits `prompt.consumed` only when a queued prompt is
            // dequeued; a prompt dispatched directly gets no acknowledgement
            // event. The old Web keeps its optimistic row out of the timeline
            // (invokedAt === null) until `messages-consumed` arrives, so publish
            // that acknowledgement here for the immediate-dispatch case. Queued
            // prompts still wait for the hub's own prompt.consumed event.
            if (localId && command.state === 'dispatched') {
                publishBridgeEvent(bridge, {
                    type: 'messages-consumed',
                    sessionId,
                    localIds: [localId],
                    invokedAt: ctx.facade.now()
                } as unknown as SyncEvent)
            }
            return { body: {} }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}/messages/queued-state$`),
        name: 'getQueuedState',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const body = parseBodyObject(ctx.req)
            const localIds: string[] = []
            if (Array.isArray(body.localIds)) {
                for (const id of body.localIds) {
                    if (typeof id === 'string' && id.length > 0 && !localIds.includes(id)) localIds.push(id)
                }
            }
            const empty = { queuedLocalIds: [] as string[], indeterminateLocalIds: [] as string[], invokedLocalMessages: [] as Array<{ localId: string; invokedAt: number }> }
            if (localIds.length === 0) return { body: empty }
            // The hub's own facts, as the old hub answered from its rows: the
            // durable queue, and what became of each prompt row — never a guess
            // from what this page happened to see.
            const base = `/api/v1/sessions/${encodeURIComponent(sessionId)}`
            const [queueRaw, statesRaw] = await Promise.all([
                coreRequest(ctx, 'GET', `${base}/queue`),
                coreRequest(ctx, 'POST', `${base}/messages/states`, { body: { localIds } })
            ])
            const items = isRecord(queueRaw) && Array.isArray(queueRaw.items) ? queueRaw.items.filter(isRecord) : []
            const queuedSet = new Set<string>()
            for (const item of items) {
                if (typeof item.clientMessageId === 'string') queuedSet.add(item.clientMessageId)
            }
            const states = new Map<string, { createdAt: number; invokedAt: number | null; deliveryState: string | null }>()
            const rows = isRecord(statesRaw) && Array.isArray(statesRaw.states) ? statesRaw.states.filter(isRecord) : []
            for (const state of rows) {
                const localId = asString(state.localId)
                if (localId === null) continue
                states.set(localId, {
                    createdAt: asFiniteNumber(state.createdAt) ?? 0,
                    invokedAt: asFiniteNumber(state.invokedAt),
                    deliveryState: asString(state.deliveryState)
                })
            }
            const queuedLocalIds: string[] = []
            const indeterminateLocalIds: string[] = []
            const invokedLocalMessages: Array<{ localId: string; invokedAt: number }> = []
            const cancelledLocalIds: string[] = []
            for (const localId of localIds) {
                const state = states.get(localId)
                if (state && state.invokedAt !== null) {
                    invokedLocalMessages.push({ localId, invokedAt: state.invokedAt })
                } else if (state && (state.deliveryState === 'dispatched' || state.deliveryState === 'sent')) {
                    // Handed to the runner: sent, the same way a page load
                    // shows it (placed at when it was made), so a page holding
                    // it as unconfirmed settles the same way on both paths.
                    invokedLocalMessages.push({ localId, invokedAt: state.createdAt })
                } else if (queuedSet.has(localId) || state?.deliveryState === 'queued') {
                    queuedLocalIds.push(localId)
                } else if (state && UNRESOLVED_DELIVERY.has(state.deliveryState ?? '')) {
                    // Never going to run, or unverifiable: the person decides.
                    indeterminateLocalIds.push(localId)
                } else if (state?.deliveryState === 'cancelled') {
                    // Cancelled here: the page drops it instead of going on
                    // asking whether it ran — the old hub's word for a prompt
                    // that will not be had.
                    cancelledLocalIds.push(localId)
                }
                // No row, `failed`: nothing of this page's to report.
            }
            return {
                body: {
                    queuedLocalIds,
                    indeterminateLocalIds,
                    invokedLocalMessages,
                    ...(cancelledLocalIds.length ? { cancelledBeforeArrivalLocalIds: cancelledLocalIds } : {})
                }
            }
        }
    },
    {
        method: 'DELETE',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}/messages/${REQUEST_ID}$`),
        name: 'cancelMessage',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const messageId = ctx.params[1]!
            // The hub answers for the row itself — queued, left behind with no
            // queue row, taken by the agent (409 `not_queued`) or unknown (404
            // `queued_prompt_not_found`) — so cancelling always ends in an
            // answer from the record rather than from a queue snapshot.
            const raw = await coreRequest(ctx, 'POST', `/api/v1/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(messageId)}/cancel`)
            const cancelled = isRecord(raw) && raw.state === 'cancelled'
            if (!cancelled) throw bridgeHttpError(502, 'bad_gateway', 'The hub did not confirm the cancellation')
            return { body: { status: 'cancelled', localId: messageId } }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}/messages/${REQUEST_ID}/steer$`),
        name: 'steerMessage',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const messageId = ctx.params[1]!
            await coreRequest(ctx, 'POST', `/api/v1/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(messageId)}/steer`)
            return { body: { status: 'steered', localId: messageId } }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}/abort$`),
        name: 'abortSession',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const bridge = ctx.facade.ensureBridge(ctx.token)
            await bridge.cancel(sessionId, 'user')
            return { body: { ok: true } }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}/force-stop$`),
        name: 'forceStopSession',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const bridge = ctx.facade.ensureBridge(ctx.token)
            await bridge.cancel(sessionId, 'user')
            // The new hub has no kill-process force-stop; an accepted cancel is
            // reported as `aborted` (process still alive) so old UI settles.
            return { body: { ok: true, outcome: 'aborted', pausedTasks: 0 } }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}/resume$`),
        name: 'resumeSession',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            // Rust runners are persistent; there is no per-session resume call.
            return { body: { sessionId } }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}/permissions/${REQUEST_ID}/approve$`),
        name: 'approvePermission',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const requestId = ctx.params[1]!
            const body = parseBodyObject(ctx.req)
            const bridge = ctx.facade.ensureBridge(ctx.token)
            const vm = await ensureView(ctx, bridge, sessionId)
            const pendingQuestion = vm.raw.questions.find((q) => q.requestId === requestId)
            const hasAnswers = body.answers !== undefined
            if (pendingQuestion || hasAnswers) {
                const answers = hasAnswers ? body.answers : (body.decision === 'denied' || body.decision === 'abort' ? null : undefined)
                await bridge.respondQuestion(sessionId, requestId, answers ?? null)
                return { body: { ok: true } }
            }
            const pending = vm.raw.pendingPermissions.find((p) => p.requestId === requestId)
            const options = Array.isArray(pending?.options) ? pending.options : []
            const decision = typeof body.decision === 'string' ? body.decision : undefined
            const allowTools = Array.isArray(body.allowTools) ? body.allowTools : undefined
            const wantsSession = decision === 'approved_for_session' || (allowTools !== undefined && allowTools.length > 0)
            const optionId = selectPermissionOption(options, wantsSession ? 'session' : 'approve')
            const payload = buildPermissionPayload(body, !optionId)
            await bridge.respondPermission(sessionId, requestId, optionId, payload !== undefined ? { payload } : {})
            return { body: { ok: true } }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}/permissions/${REQUEST_ID}/deny$`),
        name: 'denyPermission',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const requestId = ctx.params[1]!
            const body = parseBodyObject(ctx.req)
            const bridge = ctx.facade.ensureBridge(ctx.token)
            const vm = await ensureView(ctx, bridge, sessionId)
            const pendingQuestion = vm.raw.questions.find((q) => q.requestId === requestId)
            if (pendingQuestion) {
                await bridge.respondQuestion(sessionId, requestId, null)
                return { body: { ok: true } }
            }
            const pending = vm.raw.pendingPermissions.find((p) => p.requestId === requestId)
            const options = Array.isArray(pending?.options) ? pending.options : []
            const decision = typeof body.decision === 'string' ? body.decision : 'denied'
            const optionId = decision === 'abort'
                ? null
                : (pickOptionId(options, ['reject_once', 'reject_always']) ?? (options.length > 0 ? null : null))
            await bridge.respondPermission(sessionId, requestId, optionId, { payload: { decision } })
            return { body: { ok: true } }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${SESSION_ID}/effort$`),
        name: 'setSessionEffort',
        handler: async (ctx) => setSessionEffort(ctx, ctx.params[0] ?? '')
    },
    {
        method: 'GET',
        pattern: /^\/api\/voice\/backend$/,
        name: 'getVoiceBackend',
        handler: async () => ({ body: { backend: null, backends: [] } })
    },
    {
        method: 'GET',
        pattern: /^\/api\/machines$/,
        name: 'getMachines',
        handler: async (ctx) => ({ body: { machines: await listMachines(ctx) } })
    },
    {
        method: 'POST',
        pattern: /^\/api\/visibility$/,
        name: 'setVisibility',
        // The page says it is on screen or hidden: told to the hub over the
        // page's connection, which decides by it whether to send a Web Push.
        handler: async (ctx) => {
            const body = parseBodyObject(ctx.req)
            ctx.facade.ensureBridge(ctx.token).setVisibility(body.visibility === 'visible')
            return { body: { ok: true } }
        }
    },
    // W1.6 session creation / model discovery / session setters.
    ...sessionRoutes,
    // Session tasks (C-06, H-14): the hub's scheduler behind the old routes.
    ...taskRoutes,
    // Bots (G-05, H-15): the hub's own routes under the old names.
    ...botRoutes,
    // W2.3 the model catalog: the Rust hub's own routes under their old names.
    ...catalogRoutes,
    // W1.6 settings / usage / maintenance safe routes.
    ...settingsRoutes
]

function matchRoute(method: string, pathname: string): { def: RouteDef; params: string[] } | null {
    for (const def of routes) {
        if (def.method !== method) continue
        const match = def.pattern.exec(pathname)
        if (!match) continue
        return { def, params: match.slice(1) }
    }
    return null
}

function selectPermissionOption(
    options: Array<{ optionId?: string; kind?: string }>,
    intent: 'session' | 'approve'
): string | undefined {
    if (options.length === 0) return undefined
    const preferred = intent === 'session'
        ? ['allow_always', 'allow_once']
        : ['allow_once', 'allow_always']
    const picked = pickOptionId(options, preferred) ?? pickOptionId(options, ['allow_once', 'allow_always'])
    if (picked) return picked
    // Fall back to the first `allow_*` option.
    for (const option of options) {
        if (typeof option.kind === 'string' && option.kind.startsWith('allow') && typeof option.optionId === 'string') return option.optionId
    }
    return undefined
}

function pickOptionId(options: Array<{ optionId?: string; kind?: string }>, kinds: string[]): string | undefined {
    for (const kind of kinds) {
        const found = options.find((option) => option.kind === kind && typeof option.optionId === 'string' && option.optionId.length > 0)
        if (found?.optionId) return found.optionId
    }
    return undefined
}

function buildPermissionPayload(body: Record<string, unknown>, includeDefaultDecision: boolean): Record<string, unknown> | undefined {
    const payload: Record<string, unknown> = {}
    let hasExplicit = false
    if (body.decision !== undefined) {
        if (typeof body.decision === 'string') payload.decision = body.decision
        hasExplicit = true
    }
    if (body.mode !== undefined) {
        if (typeof body.mode === 'string') payload.mode = body.mode
        hasExplicit = true
    }
    if (body.allowTools !== undefined) {
        payload.allowTools = body.allowTools
        hasExplicit = true
    }
    if (body.answers !== undefined) {
        payload.answers = body.answers
        hasExplicit = true
    }
    if (!hasExplicit) return includeDefaultDecision ? { decision: 'approved' } : undefined
    if (payload.decision === undefined) payload.decision = 'approved'
    return payload
}

function hashString(input: string): string {
    let h1 = 0x811c9dc5
    let h2 = 0x01000193
    for (let i = 0; i < input.length; i += 1) {
        const code = input.charCodeAt(i)
        h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0
        h2 = Math.imul(h2 + code, 0x85ebca6b) >>> 0
    }
    return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')
}

/** The largest page the old window paints a session's open from (`INITIAL_PAGE_SIZE` in its store). */
const FIRST_PAINT_PAGE_LIMIT = 20

function positionOfMessage(message: Record<string, unknown>): { at: number; seq: number } | null {
    const at = typeof message.createdAt === 'number' && Number.isFinite(message.createdAt) ? message.createdAt : null
    const seq = typeof message.seq === 'number' && Number.isFinite(message.seq) ? message.seq : null
    return at !== null && seq !== null ? { at, seq } : null
}

// ---------------------------------------------------------------------------
// Transcript rows: the tool calls and thinking blocks between a page's rows
// ---------------------------------------------------------------------------

/** One tool call of a transcript read: the call as the hub folded it from the log, and when it began and ended. */
interface TranscriptTool {
    callId: string
    startedAt: number
    completedAt: number | null
    tool: unknown
}

/** One reasoning block of a transcript read. `id` is the stream's id, told apart from an earlier turn's when a restarted runner gave the same one. */
interface TranscriptReasoning {
    id: string
    streamId: string
    itemId: string | null
    startedAt: number
    settledAt: number
    text: string
}

interface TranscriptPage {
    tools: TranscriptTool[]
    reasoning: TranscriptReasoning[]
    toolsTruncated: boolean
    oldestToolAt: number | null
}

type PageRow = Record<string, unknown> & { id: string; createdAt: number }

/** How long a page waits for its transcript read before it is answered with its messages alone. */
const TRANSCRIPT_READ_TIMEOUT_MS = 5_000

function rowCreatedAt(row: Record<string, unknown>): number | null {
    return typeof row.createdAt === 'number' && Number.isFinite(row.createdAt) ? row.createdAt : null
}

/** The page's rows by the old window's own order: the moment, then the seq of rows that have one, then the id. */
function byTimelinePosition(left: PageRow, right: PageRow): number {
    if (left.createdAt !== right.createdAt) return left.createdAt - right.createdAt
    const leftSeq = typeof left.seq === 'number' ? left.seq : null
    const rightSeq = typeof right.seq === 'number' ? right.seq : null
    if (leftSeq !== null && rightSeq !== null && leftSeq !== rightSeq) return leftSeq - rightSeq
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
}

/**
 * How many tool calls a page brings, by what the page is for. The old window
 * keeps 400 rows of a conversation in view and reads older ones as the person
 * scrolls; a call is two rows, its call and its result. A page an open is
 * painted from brings the newest 130 calls of its stretch — some five turns of
 * a session that calls a hundred tools a turn — so the page is what the window
 * holds and nothing of it is fetched to be trimmed away; an older page, read
 * into an 800-row window, brings 240. A catch-up page is merged into rows
 * already shown and is cut by the window that asked for it, so it is read wide.
 */
function transcriptToolBudget(direction: 'latest' | 'before' | 'after', limit: number): number {
    if (direction === 'after') return 600
    return direction === 'latest' && limit <= FIRST_PAINT_PAGE_LIMIT ? 130 : 240
}

function transcriptReasoningBudget(direction: 'latest' | 'before' | 'after', limit: number): number {
    if (direction === 'after') return 600
    return direction === 'latest' && limit <= FIRST_PAINT_PAGE_LIMIT ? 80 : 160
}

/**
 * The most rows a page read before a cursor may bring back at once, calls and
 * thinking blocks counted with the messages. The old window keeps 800 rows:
 * a page larger than that (a stretch with 240 calls is up to 480 call/result
 * rows plus 160 thinking rows on top of its 200 messages) was trimmed down to
 * its oldest rows when it landed, which dropped the rows the reader was
 * looking at — the row the scroll restore names — and left the restore to
 * fall back on the height difference, landing the reader deep in old history.
 * A bounded page leaves the window room to keep the reader's rows and prepend
 * the older ones above them; what lies before the page's newest older rows is
 * the next page's to bring, by the cursor those rows leave.
 */
const OLDER_PAGE_ROW_BUDGET = 300

/**
 * The seq part of a cursor placed at a transcript row's moment: no message
 * seq is lower, so a page read from it includes every message at that moment
 * (the window merges repeated rows by id). It stays within JS's exact
 * integers and below i64's maximum.
 */
const BEFORE_ANY_SEQ = 9_007_199_254_740_991

/**
 * The transcript of a stretch of the session: from `since` on, and before
 * `until` when the page stops there. `null` when the hub has no such read
 * (one from before it existed): the page is then its messages alone, as it
 * was. A read that fails or is too slow is not answered as a page without
 * its calls and thinking — a reconcile would replace rows the window shows
 * with that page and they would be gone — it is the error it is, and the
 * window keeps what it has and asks again.
 */
async function fetchTranscript(
    ctx: RouteContext,
    sessionId: string,
    window: { since: number; until: number | null; maxTools: number; maxReasoning: number }
): Promise<TranscriptPage | null> {
    try {
        const raw = await coreRequest(ctx, 'GET', `/api/v1/sessions/${encodeURIComponent(sessionId)}/transcript`, {
            // An open does not wait on this read for long: one that is slow
            // is dropped, and the page's next reconcile brings its rows.
            timeoutMs: TRANSCRIPT_READ_TIMEOUT_MS,
            query: {
                since: window.since,
                ...(window.until !== null ? { until: window.until } : {}),
                maxTools: window.maxTools,
                maxReasoning: window.maxReasoning
            }
        })
        if (!isRecord(raw)) return null
        const tools: TranscriptTool[] = []
        for (const entry of Array.isArray(raw.tools) ? raw.tools : []) {
            if (!isRecord(entry)) continue
            const callId = asString(entry.callId)
            const startedAt = asFiniteNumber(entry.startedAt)
            if (!callId || startedAt === null) continue
            const completedAt = asFiniteNumber(entry.completedAt)
            tools.push({ callId, startedAt, completedAt, tool: entry.tool })
        }
        const reasoning: TranscriptReasoning[] = []
        for (const entry of Array.isArray(raw.reasoning) ? raw.reasoning : []) {
            if (!isRecord(entry)) continue
            const id = asString(entry.id) ?? asString(entry.streamId)
            const streamId = asString(entry.streamId)
            const startedAt = asFiniteNumber(entry.startedAt)
            const settledAt = asFiniteNumber(entry.settledAt) ?? startedAt
            if (!id || !streamId || startedAt === null || settledAt === null) continue
            reasoning.push({
                id,
                streamId,
                itemId: asString(entry.itemId),
                startedAt: Math.min(startedAt, settledAt),
                settledAt,
                text: asString(entry.text) ?? ''
            })
        }
        return {
            tools,
            reasoning,
            toolsTruncated: raw.toolsTruncated === true,
            oldestToolAt: asFiniteNumber(raw.oldestToolAt)
        }
    } catch (error) {
        if (error instanceof CoreBridgeError && error.status === 404) return null
        throw error
    }
}

/**
 * The rows a transcript read adds to a page: a call row where the call began,
 * its result row where it ended, and one row per thinking block where the
 * block began to show — the same rows, under the same ids, that the live
 * event stream gives them (`tool-call:<id>`, `tool-result:<id>`,
 * `live-stream:<stream>`), so the window merges the two as one row. A
 * thinking row is the stream's settled line: it carries no `live` mark, and
 * a late delta of the stream does not write over it.
 *
 * A call whose `started` event is before `cut`, and a block that settled
 * before it, are left out: they belong to an older page.
 */
function transcriptRows(page: TranscriptPage, cut: number | null): PageRow[] {
    const rows: PageRow[] = []
    for (const call of page.tools) {
        if (cut !== null && call.startedAt < cut) continue
        const toolRow = projectToolCallMessage(call.tool, call.startedAt)
        if (toolRow) rows.push(toolRow as unknown as PageRow)
        if (call.completedAt !== null) {
            const resultRow = projectToolResultMessage(call.tool, call.completedAt)
            if (resultRow) rows.push({ ...(resultRow as unknown as PageRow), invokedAt: null })
            // An image the tool returned follows its result row (`image:<call>:<image>`).
            for (const image of projectToolImages(call.tool, call.completedAt, AGENT_MESSAGE_PAYLOAD_TYPE)) {
                rows.push(image as unknown as PageRow)
            }
        }
    }
    for (const block of page.reasoning) {
        // A block belongs to the page whose stretch it settled in, though its
        // thinking began before — a Claude turn thinks, then calls tools for
        // an hour, and settles the block at its end.
        if (cut !== null && block.settledAt < cut) continue
        rows.push({
            id: `live-stream:${block.id}`,
            seq: null,
            localId: null,
            createdAt: block.startedAt,
            content: {
                role: 'agent',
                content: {
                    type: AGENT_MESSAGE_PAYLOAD_TYPE,
                    data: { type: 'reasoning', id: block.id, message: block.text }
                },
                meta: { sentFrom: 'cli' }
            },
            invokedAt: null,
            role: 'assistant',
            text: null
        })
    }
    return rows
}

async function getMessagesHandler(ctx: RouteContext): Promise<HandlerResult> {
    const sessionId = ctx.params[0]!
    const query = ctx.query
    const requestedLimit = numericParam(query.get('limit'))
    const limit = clampInt(requestedLimit ?? 50, 1, 200)
    const beforeSeq = numericParam(query.get('beforeSeq'))
    const beforeAt = numericParam(query.get('beforeAt'))
    const afterSeq = numericParam(query.get('afterSeq'))
    const afterAt = numericParam(query.get('afterAt'))
    const untilSeq = numericParam(query.get('untilSeq'))
    const untilAt = numericParam(query.get('untilAt'))
    const direction: 'latest' | 'before' | 'after' =
        beforeSeq !== null || beforeAt !== null
            ? 'before'
            : (afterSeq !== null || afterAt !== null ? 'after' : 'latest')
    const bridge = ctx.facade.ensureBridge(ctx.token)
    // Latest pages move the read watermark, so they must cut at a fresh head:
    // a cached DTO's `lastSeq` can lag behind the page and the old Web would
    // take the session as read only up to where it was already read.
    const dto = direction === 'latest'
        ? await fetchSessionDto(ctx, bridge, sessionId)
        : await ensureSessionDto(ctx, bridge, sessionId)
    const vm = viewFor(bridge, sessionId)
    const epoch = dto.epoch || vm?.raw.epoch || 0
    const now = ctx.facade.now()
    const fetchLimit = limit + 1

    let hubQuery: Record<string, string | number | null | undefined>
    if (direction === 'before') {
        if (beforeAt !== null) {
            // The old Web pages by timeline position `(createdAt, seq)`.
            hubQuery = {
                order: 'position',
                limit: fetchLimit,
                beforeAt,
                before: beforeSeq !== null ? beforeSeq : '9223372036854775807'
            }
        } else if (beforeSeq !== null) {
            // A bare seq cursor keeps the hub's seq-order page.
            hubQuery = { limit: fetchLimit, before: beforeSeq }
        } else {
            ctx.facade.diagnostics.messagesAfterFallback += 1
            return {
                body: {
                    messages: [],
                    page: {
                        direction: 'before',
                        limit,
                        epoch,
                        reset: false,
                        nextBeforeSeq: null,
                        nextBeforeAt: null,
                        nextAfterSeq: null,
                        nextAfterAt: null,
                        snapshotHeadSeq: null,
                        snapshotHeadAt: null,
                        hasMore: false
                    }
                }
            }
        }
    } else if (direction === 'after') {
        if (afterAt !== null) {
            hubQuery = {
                order: 'position',
                limit: fetchLimit,
                afterAt,
                after: afterSeq !== null ? afterSeq : 0
            }
            if (untilAt !== null) {
                hubQuery.untilAt = untilAt
                hubQuery.until = untilSeq !== null ? untilSeq : '9223372036854775807'
            }
        } else if (afterSeq !== null) {
            hubQuery = { limit: fetchLimit, after: afterSeq }
        } else {
            hubQuery = { order: 'position', limit: fetchLimit }
        }
    } else {
        hubQuery = { order: 'position', limit: fetchLimit }
    }

    // The page an open is painted from (the old window's first page: twenty rows,
    // a cold open's or a cached re-entry's) waits for the session's view. The
    // view publishes its rows — the recent tool cards, the current usage — as
    // its snapshot applies; answered ahead of it, the page painted a tail that
    // then changed under the reader, which on a slow device read as the chat
    // flashing between older and newer rows. The wait is bounded and never
    // applies to the larger pages a reset or a recovery reads.
    const viewSettled = direction === 'latest' && limit <= FIRST_PAINT_PAGE_LIMIT
        ? bridge.whenSnapshotApplied(sessionId).catch(() => false)
        : Promise.resolve(true)
    const raw = await coreRequest(ctx, 'GET', `/api/v1/sessions/${encodeURIComponent(sessionId)}/messages`, { query: hubQuery })
    await viewSettled
    const rows = isRecord(raw) && Array.isArray(raw.messages) ? raw.messages.filter(isRecord) : []
    let hasMore = rows.length > limit
    let kept = direction === 'after'
        ? (hasMore ? rows.slice(0, limit) : rows)
        : (hasMore ? rows.slice(rows.length - limit) : rows)

    // The calls and thinking blocks between the page's rows are rows of the
    // page. The hub's `messages` are prompts and final answers; a tool card
    // or a thinking block lived only in the session's snapshot — its last 200
    // events, so the latest turn or two — and every reconcile dropped whatever
    // the page had not brought before the next snapshot put a different few
    // back: a long conversation showed only its newest calls, then other,
    // newer ones, and lost its thinking as it went. Read for the stretch the
    // page covers, they are complete for that stretch, at the moment each
    // happened, and still there after a resync.
    let transcript: PageRow[] = []
    const createdAts = kept.map(rowCreatedAt).filter((at): at is number => at !== null)
    if (createdAts.length > 0 && !(direction === 'before' && beforeAt === null)) {
        const since = Math.min(...createdAts)
        // A page read before a cursor stops there: what came after is the
        // newer page's. The newest page runs to the end of the log.
        const until = direction === 'before' ? beforeAt : (direction === 'after' ? untilAt : null)
        const read = await fetchTranscript(ctx, sessionId, {
            since,
            until,
            maxTools: transcriptToolBudget(direction, limit),
            maxReasoning: transcriptReasoningBudget(direction, limit)
        })
        if (read) {
            // More calls in the stretch than the page brings: these are its
            // newest, and the page keeps the rows from where they begin —
            // what lies before is an older page's to bring, by the page's own
            // cursor. A catch-up page is cut by the window that asked for it
            // and keeps its rows whole. The newest message row always stays,
            // so a page is never left without a cursor.
            let cut: number | null = null
            if (read.toolsTruncated && read.oldestToolAt !== null && direction !== 'after') {
                const from = Math.min(read.oldestToolAt, Math.max(...createdAts))
                kept = kept.filter((row) => (rowCreatedAt(row) ?? Number.NEGATIVE_INFINITY) >= from)
                hasMore = true
                cut = from
            }
            transcript = transcriptRows(read, cut)
        }
    }

    // A fingerprint the old window compares to keep unchanged row objects:
    // a poll that brings the same rows then leaves the rendered list alone.
    const rowHashes = new Map<string, string>()
    for (const row of kept) {
        const id = typeof row.id === 'string' && row.id.length > 0 ? row.id : null
        if (id) rowHashes.set(id, hashString(JSON.stringify(row)))
    }
    const projected = projectMessages(kept, { now }) as unknown as PageRow[]
    for (const row of transcript) {
        rowHashes.set(row.id, hashString(JSON.stringify(row)))
    }
    let messages = [...projected, ...transcript].sort(byTimelinePosition)
    const projectedRows = new Set(projected)
    if (direction === 'before' && messages.length > OLDER_PAGE_ROW_BUDGET) {
        // Keep the page's newest rows; the oldest ones it drops are the next
        // older page's to bring, from the cursor those kept rows leave.
        messages = messages.slice(messages.length - OLDER_PAGE_ROW_BUDGET)
        hasMore = true
    }
    for (const message of messages) {
        const hash = rowHashes.get(message.id)
        if (hash) message.rowHash = hash
    }

    // The cursors move on the kept message rows; a page cut to its newest
    // rows may hold none of the older message rows it was cut from.
    const pageProjected = direction === 'before'
        ? messages.filter((row) => projectedRows.has(row))
        : projected
    const firstPos = pageProjected.length > 0 ? positionOfMessage(pageProjected[0]!) : null
    const lastPos = pageProjected.length > 0 ? positionOfMessage(pageProjected[pageProjected.length - 1]!) : null

    if (direction === 'latest') {
        const page: NonNullable<MessagesResponse['page']> = {
            direction: 'latest',
            limit,
            epoch,
            reset: false,
            nextBeforeSeq: firstPos?.seq ?? null,
            nextBeforeAt: firstPos?.at ?? null,
            nextAfterSeq: null,
            nextAfterAt: null,
            snapshotHeadSeq: lastPos?.seq ?? null,
            snapshotHeadAt: lastPos?.at ?? null,
            hasMore
        }
        // A page served at the tail is read through the head it was cut at —
        // the old hub's rule, and the only thing that moves the read watermark
        // on. The watermark itself is never the receipt: handed back, a session
        // could be opened for ever and its new activity would never count as read.
        page.readThroughRevision = Math.max(0, Math.trunc(dto.lastSeq))
        return { body: { messages, page } }
    }

    if (direction === 'before') {
        // The cursor stops at the oldest row of the page, calls and thinking
        // blocks included: a page cut to its newest rows can end inside a
        // stretch of calls whose first message row lies above them. A moment
        // taken from a call row names no message seq, so every message at that
        // moment stays in the older page (the window merges repeated rows).
        let nextBeforeAt: number | null = firstPos?.at ?? null
        let nextBeforeSeq: number | null = firstPos?.seq ?? null
        const oldestRow = messages.length > 0 ? messages[0]! : null
        if (oldestRow && (nextBeforeAt === null || oldestRow.createdAt < nextBeforeAt)) {
            nextBeforeAt = oldestRow.createdAt
            nextBeforeSeq = BEFORE_ANY_SEQ
            if (beforeAt !== null && nextBeforeAt === beforeAt && beforeSeq !== null && nextBeforeSeq >= beforeSeq) {
                nextBeforeSeq = beforeSeq - 1
            }
        }
        const page: NonNullable<MessagesResponse['page']> = {
            direction: 'before',
            limit,
            epoch,
            reset: false,
            nextBeforeSeq,
            nextBeforeAt,
            nextAfterSeq: null,
            nextAfterAt: null,
            snapshotHeadSeq: lastPos?.seq ?? null,
            snapshotHeadAt: lastPos?.at ?? null,
            hasMore
        }
        return { body: { messages, page } }
    }

    // `after`: the catch-up page the window merges into its timeline. Its
    // `nextAfter*` is the newest position the page reaches; `snapshotHead*`
    // is the session's head so the old window's loop guard stays fixed while
    // it walks pages. When this page is the tail itself they coincide.
    let head = lastPos
    if (hasMore) {
        try {
            const headRaw = await coreRequest(ctx, 'GET', `/api/v1/sessions/${encodeURIComponent(sessionId)}/messages`, {
                query: { order: 'position', limit: 1 }
            })
            const headRows = isRecord(headRaw) && Array.isArray(headRaw.messages) ? headRaw.messages.filter(isRecord) : []
            const newest = headRows.length > 0 ? positionOfMessage(headRows[headRows.length - 1]!) : null
            if (newest) head = newest
        } catch {
            // Keep what this page reached; the next sync tries again.
        }
    }
    const page: NonNullable<MessagesResponse['page']> = {
        direction: 'after',
        limit,
        epoch,
        reset: false,
        nextBeforeSeq: null,
        nextBeforeAt: null,
        nextAfterSeq: lastPos?.seq ?? null,
        nextAfterAt: lastPos?.at ?? null,
        snapshotHeadSeq: head?.seq ?? null,
        snapshotHeadAt: head?.at ?? null,
        hasMore
    }
    return { body: { messages, page } }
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
const WINDOW_CACHE_REV = '2026-12-28-subagent-cleanup'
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