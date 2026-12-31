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
import { idbGet, idbSet, MultiTabCoordinator, type TabSyncMessage } from './multiTabSync'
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

import {
    type FacadeHost, type HandlerResult, type RouteContext, type RouteDef, type LegacyFeaturesPayload,
    badRequest, cachedOnlineMachineIds, clampInt, contextForProjection, coreRequest, decodeSegment,
    ensureSessionDto, ensureView, fetchSessionDto, getFeaturesPayload, listMachines, listSummaries,
    listSummariesConditional, normalizeAttachmentRefs, numericParam, parseBodyObject,
    projectFeatures, projectHealth, projectMachine, viewFor, asSession, asSummary
} from './facadeHelpers'
export {
    type FacadeHost, type HandlerResult, type RouteContext, type RouteDef, type LegacyFeaturesPayload,
    badRequest, cachedOnlineMachineIds, clampInt, contextForProjection, coreRequest, decodeSegment,
    ensureSessionDto, ensureView, fetchSessionDto, getFeaturesPayload, listMachines, listSummaries,
    listSummariesConditional, normalizeAttachmentRefs, numericParam, parseBodyObject,
    projectFeatures, projectHealth, projectMachine, viewFor, asSession, asSummary
} from './facadeHelpers'

export class CoreFacade implements LegacyTransport {
    readonly config: CoreConfig
    readonly auth: CoreAuth
    readonly diagnostics: CoreFacadeDiagnostics
    /** The scheduled rows each session's pages were last served (`./scheduled-send`). */
    readonly servedSchedules = new ServedSchedules()
    /** Multi-tab Web Locks / BroadcastChannel leader & IndexedDB cache coordinator (`WB-P7`). */
    readonly multiTab = new MultiTabCoordinator()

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
        void this.multiTab.acquireLeadership()
    }

    isLeaderTab(): boolean {
        return this.multiTab.isLeader()
    }

    broadcastTabSync(type: TabSyncMessage['type'], payload?: unknown): void {
        this.multiTab.broadcast(type, payload)
    }

    async persistCursorState(key: string, value: string): Promise<void> {
        await idbSet(key, value)
    }

    async readCursorState(key: string): Promise<string | null> {
        return await idbGet(key)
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
            const serverTime = this.restClient.getLastServerTime()
            const headers: Record<string, string> | undefined =
                result.headers || serverTime !== null
                    ? {
                        ...(result.headers ?? {}),
                        ...(serverTime !== null ? { 'X-Berry-Server-Time': String(serverTime) } : {})
                    }
                    : undefined
            return {
                status,
                statusText: statusTextFor(status),
                body: JSON.stringify(body),
                ...(headers ? { headers } : {})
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
        this.multiTab.close()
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
