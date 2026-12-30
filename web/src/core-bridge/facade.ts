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
import { degradeRoutes } from './routes-degrade'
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
    return sortSessionSummaries(summaries)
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
            const cached = bridge.getSessionDto(sessionId)
            const dto = await fetchSessionDto(ctx, bridge, sessionId)
            // A queued read made before a clear/rewind carries the old epoch's
            // watermark; revisions restart per epoch, so such a floor must not
            // be carried into the new one.
            const cachedReadSeq = cached && cached.epoch === dto.epoch ? cached.lastReadSeq ?? 0 : 0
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
                : (dto.readStateVersion ?? applied)
            const unreadCount = isRecord(raw) && typeof raw.unreadCount === 'number' ? raw.unreadCount : null
            const safeInt = (value: number): number => (
                Number.isSafeInteger(value) && value >= 0 ? value : Math.max(0, Math.trunc(Number.isFinite(value) ? value : 0))
            )
            const readRevision = safeInt(applied)
            const readStateVersion = safeInt(version)
            const readState = { readRevision, manualUnread, version: readStateVersion }
            bridge.patchSessionDto(sessionId, {
                lastReadSeq: readRevision,
                ...(unreadCount !== null ? { unreadCount } : {}),
                manualUnread,
                readStateVersion
            })
            // The page's own summary holds the read state it last saw from a
            // list read; announcing the acknowledged state keeps its version
            // and manual flag current at once, instead of waiting for the next
            // poll to catch up with the write it just made.
            publishBridgeEvent(bridge, {
                type: 'session-updated',
                sessionId,
                data: { readState }
            } as unknown as SyncEvent)
            return { body: { readState } }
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
            const scheduled = readScheduledSend(body, ctx.facade.now())
            if (!scheduled.ok) throw badRequest('invalid_request', scheduled.message)
            const text = typeof body.text === 'string' ? body.text : ''
            if (!text) throw badRequest('invalid_request', 'text must be a non-empty string')
            const localId = typeof body.localId === 'string' && body.localId.length > 0 ? body.localId : undefined
            const bridge = ctx.facade.ensureBridge(ctx.token)
            if (scheduled.scheduledAt !== null) {
                // A message for a time of the person's own is a task that runs
                // once, on the hub's schedule (`./scheduled-send`). The hub
                // keeps the client id too, so a page that lost this answer
                // asks again under it and gets the same task. The page's own
                // optimistic copy goes, and the hub's pending row — under the
                // id the sent row will have — takes its place at once.
                const created = await coreRequest(ctx, 'POST', `/api/v1/sessions/${encodeURIComponent(sessionId)}/tasks`, {
                    body: oneShotTaskBody(text, scheduled.scheduledAt, localId)
                })
                const task = pendingScheduledTask(isRecord(created) ? created.task : null)
                if (task) {
                    const row = scheduledRow(task)
                    ctx.facade.servedSchedules.note(sessionId, [row.id])
                    if (localId) {
                        publishBridgeEvent(bridge, {
                            type: 'message-cancelled',
                            sessionId,
                            messageId: localId
                        } as unknown as SyncEvent)
                    }
                    publishBridgeEvent(bridge, { type: 'message-received', sessionId, message: row } as unknown as SyncEvent)
                }
                return { body: {} }
            }
            const attachments = normalizeAttachmentRefs(body.attachments)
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
            // durable queue, what became of each prompt row, and the tasks
            // still waiting for their time — never a guess from what this
            // page happened to see.
            const base = `/api/v1/sessions/${encodeURIComponent(sessionId)}`
            const [queueRaw, statesRaw, tasksRaw] = await Promise.all([
                coreRequest(ctx, 'GET', `${base}/queue`),
                coreRequest(ctx, 'POST', `${base}/messages/states`, { body: { localIds } }),
                // A hub without the task routes hides the schedules, not the answer.
                coreRequest(ctx, 'GET', `${base}/tasks`).catch(() => null)
            ])
            const pendingSchedules = pendingScheduledTasks(tasksRaw)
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
                if (scheduledTaskIdFor(pendingSchedules, localId) !== null) {
                    // A scheduled send still waiting for its time: the hub's
                    // task holds it, not the prompt queue. One whose task is
                    // gone or has fired falls through to the row's own answer.
                    queuedLocalIds.push(localId)
                    continue
                }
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
            // A scheduled send still waiting for its time is the hub's task:
            // cancelling it deletes the task. (404 once it has fired — then
            // the prompt's own row is cancelled like any other below.)
            const scheduledTaskId = taskIdOfScheduledMessage(messageId)
            if (scheduledTaskId !== null) {
                let removed = true
                try {
                    await coreRequest(ctx, 'DELETE', `/api/v1/sessions/${encodeURIComponent(sessionId)}/tasks/${encodeURIComponent(scheduledTaskId)}`)
                } catch (error) {
                    if (!isCoreBridgeError(error) || error.status !== 404) throw error
                    removed = false
                }
                if (removed) return { body: { status: 'cancelled', localId: messageId } }
            }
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
// Messages page from the hub's (epoch, seq) timeline (M7.4)
// ---------------------------------------------------------------------------

type PageRow = Record<string, unknown> & { id: string; createdAt: number }

/** The seq part of an `epoch:seq` timeline cursor (`null` when absent). */
function timelineCursorSeq(value: unknown): number | null {
    const text = asString(value)
    if (!text) return null
    const colon = text.lastIndexOf(':')
    const seq = Number(colon >= 0 ? text.slice(colon + 1) : text)
    return Number.isFinite(seq) ? seq : null
}

/** The hub's head: the newest message row's `(at, seq)` in the timeline. */
function timelineHead(hub: Record<string, unknown>): { at: number; seq: number } | null {
    const head = isRecord(hub.head) ? hub.head : null
    const at = head ? asFiniteNumber(head.at) : null
    const seq = head ? asFiniteNumber(head.seq) : null
    return at !== null && seq !== null ? { at, seq } : null
}

function timelineAt(row: PageRow): number {
    return typeof row.createdAt === 'number' && Number.isFinite(row.createdAt) ? row.createdAt : 0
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
 * Turn the hub's timeline rows into the old shell's rows: message rows pass
 * through unchanged, a tool call becomes its `tool-call:` row, its result the
 * `tool-result:` row and any `image:` rows, a thinking block the
 * `live-stream:` reasoning row, and a line the runner kept a `notice:` row —
 * the same rows (and ids) the live event stream gives them, so the window
 * merges the two as one. Hashes are computed over the rows that were read, so
 * a repeated poll keeps the same row objects.
 */
function legacyRowsFromTimeline(rows: unknown[]): {
    messageRows: Array<Record<string, unknown>>
    extraRows: PageRow[]
    rowHashes: Map<string, string>
} {
    const messageRows: Array<Record<string, unknown>> = []
    const extraRows: PageRow[] = []
    const rowHashes = new Map<string, string>()
    for (const item of rows) {
        if (!isRecord(item)) continue
        const kind = asString(item.kind)
        if (kind === 'message') {
            const id = asString(item.id)
            if (!id) continue
            const { kind: _kind, ...row } = item
            messageRows.push(row)
            rowHashes.set(id, hashString(JSON.stringify(item)))
            continue
        }
        if (kind === 'toolCall') {
            const startedAt = asFiniteNumber(item.startedAt)
            const callId = asString(item.callId) ?? asString(isRecord(item.tool) ? item.tool.callId : undefined)
            if (!callId || startedAt === null) continue
            const row = projectToolCallMessage(item.tool, startedAt) as unknown as PageRow | null
            if (!row) continue
            extraRows.push(row)
            rowHashes.set(row.id, hashString(JSON.stringify(row)))
            continue
        }
        if (kind === 'toolResult') {
            const completedAt = asFiniteNumber(item.completedAt)
            if (completedAt === null) continue
            const result = projectToolResultMessage(item.tool, completedAt) as unknown as PageRow | null
            if (result) {
                const row = { ...result, invokedAt: null }
                extraRows.push(row)
                rowHashes.set(row.id, hashString(JSON.stringify(row)))
            }
            for (const image of projectToolImages(item.tool, completedAt, AGENT_MESSAGE_PAYLOAD_TYPE)) {
                const row = image as unknown as PageRow
                extraRows.push(row)
                rowHashes.set(row.id, hashString(JSON.stringify(row)))
            }
            continue
        }
        if (kind === 'reasoning') {
            const id = asString(item.id)
            const startedAt = asFiniteNumber(item.startedAt)
            if (!id || startedAt === null) continue
            const row: PageRow = {
                id: `live-stream:${id}`,
                seq: null,
                localId: null,
                createdAt: startedAt,
                content: {
                    role: 'agent',
                    content: {
                        type: AGENT_MESSAGE_PAYLOAD_TYPE,
                        data: { type: 'reasoning', id, message: asString(item.text) ?? '' }
                    },
                    meta: { sentFrom: 'cli' }
                },
                invokedAt: null,
                role: 'assistant',
                text: null
            } as unknown as PageRow
            extraRows.push(row)
            rowHashes.set(row.id, hashString(JSON.stringify(row)))
            continue
        }
        if (kind === 'notice') {
            const id = asString(item.id)
            const at = asFiniteNumber(item.at)
            const message = asString(item.message)
            if (!id || at === null || !message) continue
            const row = projectNoticeLine(id, at, message) as unknown as PageRow
            extraRows.push(row)
            rowHashes.set(row.id, hashString(JSON.stringify(row)))
        }
    }
    return { messageRows, extraRows, rowHashes }
}

function emptyMessagesPage(
    direction: 'latest' | 'before' | 'after',
    limit: number,
    epoch: number
): Record<string, unknown> {
    return {
        direction, limit, epoch, reset: false,
        nextBeforeSeq: null, nextBeforeAt: null,
        nextAfterSeq: null, nextAfterAt: null,
        snapshotHeadSeq: null, snapshotHeadAt: null,
        hasMore: false
    }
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
    const direction: 'latest' | 'before' | 'after' =
        beforeSeq !== null || beforeAt !== null
            ? 'before'
            : (afterSeq !== null || afterAt !== null ? 'after' : 'latest')
    const bridge = ctx.facade.ensureBridge(ctx.token)
    // Use the cached DTO when one exists: a fresh GET /sessions/{id} on every
    // latest page was one serial round trip before the timeline page on every
    // cold/warm open. The timeline response itself carries the fresh epoch and
    // journal head; `readThroughRevision` is taken from its `lastSeq` below.
    const dto = await ensureSessionDto(ctx, bridge, sessionId)
    const vm = viewFor(bridge, sessionId)
    let epoch = dto.epoch || vm?.raw.epoch || 0
    const now = ctx.facade.now()

    // A position-only cursor from before the timeline (or a caller without a
    // seq) names no journal position: there is no page to read.
    if (direction === 'before' && beforeSeq === null) {
        ctx.facade.diagnostics.messagesAfterFallback += 1
        return { body: { messages: [], page: emptyMessagesPage('before', limit, epoch) } }
    }

    const hubQuery: Record<string, string | number | null | undefined> = { limit }
    if (direction === 'before') {
        hubQuery.before = `${epoch}:${beforeSeq}`
    } else if (direction === 'after') {
        hubQuery.after = `${epoch}:${afterSeq ?? 0}`
        // The old after-range `until` was inclusive; the timeline cursor is
        // an exclusive upper bound, so ask for `untilSeq + 1` (and drop the
        // extra seq below, which the hub never returns as it is < bound).
        if (untilSeq !== null) hubQuery.before = `${epoch}:${untilSeq + 1}`
    }

    // The page an open is painted from (the old window's first page: twenty
    // rows, a cold open's or a cached re-entry's) waits for the session's
    // view. The view publishes its rows — the recent tool cards, the current
    // usage — as its snapshot applies; answered ahead of it, the page painted
    // a tail that then changed under the reader, which on a slow device read
    // as the chat flashing between older and newer rows.
    const viewSettled = direction === 'latest' && limit <= FIRST_PAINT_PAGE_LIMIT
        ? bridge.whenSnapshotApplied(sessionId).catch(() => false)
        : Promise.resolve(true)
    // The scheduled sends still waiting for their time are the hub's tasks;
    // read alongside the page they are shown on, so the page does not wait
    // for them (and a failure to read them hides the schedules, not the page).
    const scheduledTasks = direction === 'latest'
        ? coreRequest(ctx, 'GET', `/api/v1/sessions/${encodeURIComponent(sessionId)}/tasks`).catch(() => null)
        : Promise.resolve(null)
    const timelineFetchStartedAt = typeof performance !== 'undefined' ? performance.now() : Date.now()
    const raw = await coreRequest(ctx, 'GET', `/api/v1/sessions/${encodeURIComponent(sessionId)}/timeline`, { query: hubQuery })
    recordSlowOperation('timeline_fetch', timelineFetchStartedAt, {
        limit,
        direction,
        rows: isRecord(raw) && Array.isArray(raw.rows) ? raw.rows.length : 0,
    })
    await viewSettled
    if (!isRecord(raw)) {
        throw bridgeHttpError(502, 'core_bad_timeline', 'the hub answered the timeline with no page')
    }
    if (raw.kind === 'snapshot_required') {
        // The session's epoch moved under a cached cursor: the window is
        // rebuilt from a fresh first page, never patched.
        const fresh = await fetchSessionDto(ctx, bridge, sessionId).catch(() => dto)
        const page = { ...emptyMessagesPage(direction, limit, fresh.epoch ?? epoch), reset: true }
        return { body: { messages: [], page } }
    }
    if (raw.kind !== 'timeline') {
        throw bridgeHttpError(502, 'core_bad_timeline', 'the hub answered the timeline with an unknown kind')
    }
    const hubRows = Array.isArray(raw.rows) ? raw.rows.filter(isRecord) : []
    const projectStartedAt = typeof performance !== 'undefined' ? performance.now() : Date.now()
    const { messageRows, extraRows, rowHashes } = legacyRowsFromTimeline(hubRows)
    const projected = projectMessages(messageRows, { now }) as unknown as PageRow[]
    const messages = [...projected, ...extraRows].sort(byTimelinePosition)
    for (const message of messages) {
        const hash = rowHashes.get(message.id)
        if (hash) message.rowHash = hash
    }
    recordSlowOperation('timeline_project', projectStartedAt, {
        rows: hubRows.length,
        messages: messages.length,
        direction,
    })

    const responseEpoch = asFiniteNumber(raw.epoch)
    if (responseEpoch !== null) epoch = responseEpoch
    const nextBeforeSeq = timelineCursorSeq(raw.nextBefore)
    const nextAfterSeq = timelineCursorSeq(raw.nextAfter)
    const firstAt = messages.length > 0 ? timelineAt(messages[0]!) : null
    const lastAt = messages.length > 0 ? timelineAt(messages[messages.length - 1]!) : null
    const hubHead = timelineHead(raw)
    const lastProjected = projected.length > 0 ? projected[projected.length - 1]! : null
    const lastProjectedPos = lastProjected ? positionOfMessage(lastProjected) : null
    const headPos = hubHead ?? lastProjectedPos
    // The old shell compares `(at, seq)` positions and uses `snapshotHead` as
    // the bound every cursor of this page must stay inside. The hub's
    // `lastSeq` is the journal head (tool calls / thinking included), while
    // `head` is only the newest message row; an active turn's later tool rows
    // put `nextAfter` past the message head and the old catch-up rejected the
    // page ("Message tail cursor outside snapshot"). Pair `lastSeq` with the
    // latest event time and include the page's own rows/cursor so the bound
    // holds whether the mock omitted `lastEventAt` or a row is newer still.
    const lastEventAt = asFiniteNumber(raw.lastEventAt)
    const lastSeq = asFiniteNumber(raw.lastSeq)
    const rowSeqMax = messages.reduce((max, row) => (
        typeof row.seq === 'number' && Number.isFinite(row.seq) ? Math.max(max, row.seq) : max
    ), 0)
    const snapshotSeq = Math.max(
        0,
        hubHead?.seq ?? 0,
        lastProjectedPos?.seq ?? 0,
        lastSeq ?? 0,
        nextBeforeSeq ?? 0,
        nextAfterSeq ?? 0,
        rowSeqMax
    )
    const snapshotAt = Math.max(
        0,
        hubHead?.at ?? 0,
        lastEventAt ?? 0,
        lastAt ?? 0,
        afterAt ?? 0
    )
    const snapshotHead = snapshotSeq > 0 ? { at: snapshotAt, seq: snapshotSeq } : headPos

    if (direction === 'latest') {
        // The read cursor is a content revision (`transcriptSeq` — the newest
        // event that changed the visible conversation), the same space the
        // hub stores and unread is computed in. A journal seq past it belongs
        // to thinking/tool events and must not be called read. Older hubs
        // without transcriptSeq keep the old journal-head receipt.
        const transcriptHead = asFiniteNumber(raw.transcriptSeq)
        const page = {
            direction: 'latest' as const,
            limit,
            epoch,
            reset: false,
            nextBeforeSeq,
            nextBeforeAt: nextBeforeSeq !== null
                ? Math.min(firstAt ?? lastAt ?? 0, beforeAt ?? firstAt ?? lastAt ?? 0)
                : null,
            nextAfterSeq: null,
            nextAfterAt: null,
            snapshotHeadSeq: snapshotHead?.seq ?? null,
            snapshotHeadAt: snapshotHead?.at ?? null,
            hasMore: raw.hasMoreBefore === true,
            // A page served at the tail is read through the content head it
            // was cut at — the old hub's rule, and the only thing that moves
            // the read watermark on. The watermark itself is never the
            // receipt: handed back, a session could be opened for ever and
            // its new activity would never count as read.
            readThroughRevision: Math.max(0, Math.trunc(transcriptHead ?? lastSeq ?? dto.lastSeq))
        }
        // After the page's own arithmetic: a row that is only a schedule has
        // no journal position and must not move the page's bounds. Its id is
        // the one the sent row will have, so the row is replaced in place.
        const pending = pendingScheduledTasks(await scheduledTasks)
        void settleGoneSchedules(ctx, sessionId, pending).catch(() => {})
        const scheduled = pending.map((task) => scheduledRow(task)) as unknown as PageRow[]
        return { body: { messages: [...messages, ...scheduled], page } }
    }

    if (direction === 'before') {
        const page = {
            direction: 'before' as const,
            limit,
            epoch,
            reset: false,
            nextBeforeSeq,
            nextBeforeAt: nextBeforeSeq !== null
                ? Math.min(firstAt ?? lastAt ?? 0, beforeAt ?? firstAt ?? lastAt ?? 0)
                : null,
            nextAfterSeq: null,
            nextAfterAt: null,
            snapshotHeadSeq: snapshotHead?.seq ?? null,
            snapshotHeadAt: snapshotHead?.at ?? null,
            hasMore: raw.hasMoreBefore === true
        }
        return { body: { messages, page } }
    }

    const page = {
        direction: 'after' as const,
        limit,
        epoch,
        reset: false,
        nextBeforeSeq: null,
        nextBeforeAt: null,
        nextAfterSeq,
        nextAfterAt: nextAfterSeq !== null
            ? Math.max(lastAt ?? firstAt ?? 0, afterAt ?? Number.MIN_SAFE_INTEGER)
            : null,
        snapshotHeadSeq: snapshotHead?.seq ?? null,
        snapshotHeadAt: snapshotHead?.at ?? null,
        hasMore: raw.hasMoreAfter === true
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