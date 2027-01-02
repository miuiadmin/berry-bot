/**
 * Thin transport helpers for Berry Protocol v1:
 *   - pure URL / WS-URL derivation (token never logged or embedded in errors)
 *   - `CoreBridgeError` (structured error with `status`, `code`, `hubMessage`)
 *   - `CoreRest` (fetch wrapper with Bearer auth, timeout + AbortSignal, JSON
 *     parsing, error mapping, injectable `fetchImpl`)
 *
 * This file has no dependency on the old `web/src/api/client.ts` or on the
 * React app; it only imports pure types from `./projections`.
 */

import type { CommandResponseLike, EventCursor, HealthResponseLike, SessionListResponseLike, SnapshotResponseLike } from './projections'
import { isRecord } from './projections'
import { attachWebDiagnosticSink, parseServerTimingMs, recordHttpDiagnostic } from '@/lib/webDiagnostics'

export const DEFAULT_READ_TIMEOUT_MS = 25_000
export const DEFAULT_WRITE_TIMEOUT_MS = 30_000
export const DEFAULT_SNAPSHOT_EVENT_LIMIT = 200
export const MAX_SESSION_LIST_LIMIT = 500
export const MAX_SNAPSHOT_EVENT_LIMIT = 500

/** Minimal WebSocket surface (structural subset of the DOM `WebSocket`). */
export interface WebSocketLike {
    readonly readyState: number
    onopen: (() => void) | null
    onmessage: ((event: { data: unknown }) => void) | null
    onerror: (() => void) | null
    onclose: ((event: { code?: number; reason?: string }) => void) | null
    send(data: string): void
    close(code?: number, reason?: string): void
}

export interface CoreBridgeErrorOptions {
    status?: number
    code?: string
    body?: string
    details?: unknown
    hubMessage?: string
    retryable?: boolean
    cause?: unknown
}

/**
 * Structured error thrown by the bridge. `message` keeps the old `ApiError`
 * wire envelope (`HTTP <status> <statusText>: <body>`) so callers matching
 * `HTTP 404` keep working, while `code`, `status` and `hubMessage` are the
 * parsed hub error (`{error:{code,message,details?}}`).
 */
export class CoreBridgeError extends Error {
    readonly status: number
    readonly code: string
    readonly body?: string
    readonly details?: unknown
    readonly hubMessage?: string
    readonly retryable: boolean
    declare cause?: unknown

    constructor(message: string, options: CoreBridgeErrorOptions = {}) {
        super(message)
        this.name = 'CoreBridgeError'
        this.status = options.status ?? 0
        this.code = options.code ?? 'core_bridge_error'
        if (options.body !== undefined) this.body = options.body
        if (options.details !== undefined) this.details = options.details
        if (options.hubMessage !== undefined) this.hubMessage = options.hubMessage
        this.retryable = options.retryable ?? false
        if (options.cause !== undefined) this.cause = options.cause
    }
}

export function isCoreBridgeError(value: unknown): value is CoreBridgeError {
    return value instanceof CoreBridgeError
}

// ---------------------------------------------------------------------------
// URL helpers
// ---------------------------------------------------------------------------

/**
 * Validate and normalise a hub base URL to its `origin` (`http:` / `https:`).
 * Rejects credentials, non-http(s) schemes, and anything unparseable without
 * echoing the raw value in the error message.
 */
export function normalizeHubBaseUrl(raw: string): string {
    const trimmed = typeof raw === 'string' ? raw.trim() : ''
    if (!trimmed) {
        throw new CoreBridgeError('hubBaseUrl is required', { code: 'invalid_hub_base_url' })
    }
    let parsed: URL
    try {
        parsed = new URL(trimmed)
    } catch {
        throw new CoreBridgeError('hubBaseUrl is not a valid URL', { code: 'invalid_hub_base_url' })
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new CoreBridgeError('hubBaseUrl must use http or https', { code: 'invalid_hub_base_url' })
    }
    if (parsed.username || parsed.password) {
        throw new CoreBridgeError('hubBaseUrl must not contain credentials', { code: 'invalid_hub_base_url' })
    }
    return parsed.origin
}

/**
 * Derive `ws(s)://…/ws/v1/client` from an http(s) hub base URL. The optional
 * `token` parameter is ignored (kept for call-site compatibility): 2.2-W0-02
 * keeps bearer tokens out of URLs and uses 30s single-use stream tickets.
 */
export function deriveClientWsUrl(hubBaseUrl: string, _token?: string | null, wsPath: string = '/ws/v1/client'): string {
    const origin = normalizeHubBaseUrl(hubBaseUrl)
    const parsed = new URL(origin)
    parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:'
    const path = wsPath.startsWith('/') ? wsPath : `/${wsPath}`
    return `${parsed.protocol}//${parsed.host}${path}`
}

/**
 * Attach a fresh 30s single-use stream ticket to a WS URL, replacing an
 * existing `ticket=` query parameter so reconnect never replays a consumed
 * ticket. Mirrors `berry-client-core::frame::ws_url_with_ticket`.
 */
export function wsUrlWithTicket(wsUrl: string, ticket: string): string {
    if (!wsUrl || !ticket) return wsUrl
    const encoded = encodeURIComponent(ticket)
    if (/([?&])ticket=/.test(wsUrl)) {
        return wsUrl.replace(/([?&]ticket=)[^&#]*/, `$1${encoded}`)
    }
    const hashIndex = wsUrl.indexOf('#')
    const base = hashIndex >= 0 ? wsUrl.slice(0, hashIndex) : wsUrl
    const hash = hashIndex >= 0 ? wsUrl.slice(hashIndex) : ''
    const sep = base.includes('?') ? '&' : '?'
    return `${base}${sep}ticket=${encoded}${hash}`
}

/** Mint a 30s single-use stream ticket with the bearer token in a header. */
export async function mintStreamTicket(
    hubBaseUrl: string,
    token: string,
    path: string,
    options: { sessionId?: string; fetchImpl?: typeof fetch } = {},
): Promise<string> {
    if (!token || !token.trim()) {
        throw new CoreBridgeError('stream ticket requires a bearer token', { code: 'missing_token' })
    }
    const fetchImpl = options.fetchImpl ?? globalThis.fetch
    if (typeof fetchImpl !== 'function') {
        throw new CoreBridgeError('fetch is unavailable for stream ticket minting', { code: 'stream_ticket_failed' })
    }
    const origin = normalizeHubBaseUrl(hubBaseUrl)
    const body: Record<string, string> = { path }
    if (options.sessionId) body.sessionId = options.sessionId
    let response: Response
    try {
        response = await fetchImpl(buildRestUrl(origin, '/api/v1/auth/stream-ticket'), {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(body),
        })
    } catch (error) {
        throw new CoreBridgeError(`stream ticket request failed: ${(error as Error).message}`, {
            code: 'stream_ticket_failed',
        })
    }
    if (!response.ok) {
        throw new CoreBridgeError(`stream ticket refused (${response.status})`, {
            code: 'stream_ticket_failed',
            status: response.status,
        })
    }
    const payload = (await response.json().catch(() => null)) as { ticket?: unknown } | null
    const ticket = typeof payload?.ticket === 'string' ? payload.ticket.trim() : ''
    if (!ticket) {
        throw new CoreBridgeError('stream ticket response missing ticket', { code: 'stream_ticket_failed' })
    }
    return ticket
}

/** Remove any `token=` query value from a URL (for diagnostics). */
export function stripTokenFromUrl(url: string): string {
    return url
        .replace(/([?&])token=[^&#]*/g, '$1token=')
        .replace(/\?token=$/, '')
        .replace(/&token=$/, '')
        .replace(/\?$/, '')
}

export type QueryValue = string | number | boolean | null | undefined

/** Join a hub base URL + path + query; `null`/`undefined` query values are skipped. */
export function buildRestUrl(hubBaseUrl: string, path: string, query?: Record<string, QueryValue>): string {
    if (!path.startsWith('/')) {
        throw new CoreBridgeError(`REST path must start with "/": ${path}`, { code: 'invalid_argument' })
    }
    const base = hubBaseUrl.replace(/\/+$/, '')
    const parts: string[] = []
    if (query) {
        for (const [key, value] of Object.entries(query)) {
            if (value === null || value === undefined) continue
            parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
        }
    }
    if (parts.length === 0) return `${base}${path}`
    const separator = path.includes('?') ? '&' : '?'
    return `${base}${path}${separator}${parts.join('&')}`
}

export function clampSessionListLimit(limit?: number): number {
    if (typeof limit !== 'number' || !Number.isFinite(limit)) return MAX_SESSION_LIST_LIMIT
    const integer = Math.trunc(limit)
    return Math.min(MAX_SESSION_LIST_LIMIT, Math.max(1, integer))
}

export function clampSnapshotLimit(limit?: number): number {
    if (typeof limit !== 'number' || !Number.isFinite(limit)) return DEFAULT_SNAPSHOT_EVENT_LIMIT
    const integer = Math.trunc(limit)
    return Math.min(MAX_SNAPSHOT_EVENT_LIMIT, Math.max(1, integer))
}

export function encodePathSegment(value: string, label: string = 'id'): string {
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw new CoreBridgeError(`${label} must be a non-empty string`, { code: 'invalid_argument' })
    }
    return encodeURIComponent(value)
}

// ---------------------------------------------------------------------------
// WS subscribe parameter shape (wire: `{sessionId, after?: {epoch, seq}}`)
// ---------------------------------------------------------------------------

export interface ClientSubscribeParams {
    sessionId: string
    after?: EventCursor
}

export type SubscribeCursorInput = EventCursor | { afterEpoch?: number | null; afterSeq?: number | null }

/**
 * Build the wire params for `client.subscribe`. Accepts either an
 * `EventCursor` (`{epoch, seq}`) or the FFI-style `{afterEpoch, afterSeq}`
 * pair (both numbers required together); the wire form is always
 * `{sessionId, after?: {epoch, seq}}` per `ClientSubscribeParams`.
 */
export function buildSubscribeParams(sessionId: string, cursor?: SubscribeCursorInput | null): ClientSubscribeParams {
    const params: ClientSubscribeParams = { sessionId }
    if (!cursor) return params
    let epoch: number | null = null
    let seq: number | null = null
    if ('afterEpoch' in cursor || 'afterSeq' in cursor) {
        const pair = cursor as { afterEpoch?: number | null; afterSeq?: number | null }
        const e = pair.afterEpoch
        const s = pair.afterSeq
        if (typeof e === 'number' && Number.isFinite(e) && typeof s === 'number' && Number.isFinite(s)) {
            epoch = e
            seq = s
        }
    } else {
        const eventCursor = cursor as Partial<EventCursor>
        if (typeof eventCursor.epoch === 'number' && Number.isFinite(eventCursor.epoch) && typeof eventCursor.seq === 'number' && Number.isFinite(eventCursor.seq)) {
            epoch = eventCursor.epoch
            seq = eventCursor.seq
        }
    }
    if (epoch !== null && seq !== null) params.after = { epoch, seq }
    return params
}

// ---------------------------------------------------------------------------
// Error parsing / legacy compatibility
// ---------------------------------------------------------------------------

export interface ParsedErrorPayload {
    code?: string
    message?: string
    details?: unknown
}

/** Parse the new `{error:{code,message,details?}}` shape and the old top-level shape. */
export function parseErrorPayload(bodyText: string): ParsedErrorPayload {
    if (typeof bodyText !== 'string' || bodyText.trim().length === 0) return {}
    let parsed: unknown
    try {
        parsed = JSON.parse(bodyText)
    } catch {
        return {}
    }
    if (!isRecord(parsed)) return {}
    const out: ParsedErrorPayload = {}
    const nested = parsed.error
    if (isRecord(nested)) {
        const code = typeof nested.code === 'string' ? nested.code : (typeof nested.type === 'string' ? nested.type : undefined)
        const message = typeof nested.message === 'string'
            ? nested.message
            : (typeof nested.error === 'string' ? nested.error : undefined)
        if (code !== undefined) out.code = code
        if (message !== undefined && message.length > 0) out.message = message
        if (nested.details !== undefined) out.details = nested.details
        else if (nested.data !== undefined) out.details = nested.data
        // RpcError (WS) / some HTTP errors spell it `detail`.
        else if (nested.detail !== undefined) out.details = nested.detail
    } else if (typeof nested === 'string' && nested.trim().length > 0) {
        out.message = nested
        if (typeof parsed.code === 'string') out.code = parsed.code
        else out.code = nested
    } else {
        if (typeof parsed.code === 'string') out.code = parsed.code
        if (typeof parsed.message === 'string' && parsed.message.trim().length > 0) out.message = parsed.message
        if (typeof parsed.error === 'string' && parsed.error.trim().length > 0) out.message = parsed.error
    }
    if (parsed.details !== undefined && out.details === undefined) out.details = parsed.details
    return out
}

/** The old client's top-level error body, with what the hub said beside its code. */
export type LegacyErrorBody = { code: string; error: string; message: string } & Record<string, unknown>

/**
 * Rewrite a bridge error into the old client's top-level error body shape.
 * What the hub said beside its code travels on under its own names (a
 * refused model switch's `reasonCode`, the machines a deletion is refused
 * for): the old page reads those off the body.
 */
export function toLegacyErrorBody(error: CoreBridgeError): LegacyErrorBody {
    const text = error.hubMessage ?? error.message
    const body: LegacyErrorBody = { code: error.code, error: text, message: text }
    const carry = (fields: unknown): void => {
        if (!isRecord(fields)) return
        for (const [key, value] of Object.entries(fields)) {
            if (key !== 'code' && key !== 'error' && key !== 'message' && !(key in body)) body[key] = value
        }
    }
    // The hub puts what it says beside `error` in its body, and inside it.
    if (error.body) {
        try {
            const parsed: unknown = JSON.parse(error.body)
            if (isRecord(parsed)) {
                carry(parsed)
                carry(parsed.error)
            }
        } catch {
            // Not JSON: nothing more to carry.
        }
    }
    carry(error.details)
    return body
}

function buildHttpError(response: Response, bodyText: string): CoreBridgeError {
    const parsed = parseErrorPayload(bodyText)
    const statusText = typeof response.statusText === 'string' ? response.statusText : ''
    const prefix = statusText ? `HTTP ${response.status} ${statusText}` : `HTTP ${response.status}`
    const message = bodyText ? `${prefix}: ${bodyText}` : prefix
    return new CoreBridgeError(message, {
        status: response.status,
        code: parsed.code ?? `http_${response.status}`,
        body: bodyText.length > 0 ? bodyText : undefined,
        details: parsed.details,
        hubMessage: parsed.message,
        retryable: response.status === 429 || response.status >= 500
    })
}

// ---------------------------------------------------------------------------
// REST client
// ---------------------------------------------------------------------------

export interface CoreRestOptions {
    hubBaseUrl: string
    token: string | null
    fetchImpl?: typeof fetch
    readTimeoutMs?: number
    writeTimeoutMs?: number
}

export interface CoreRestRequestOptions {
    query?: Record<string, QueryValue>
    body?: unknown
    signal?: AbortSignal
    /** Extra request headers (e.g. `if-none-match` for conditional reads). */
    headers?: Record<string, string>
    /** `undefined` → default read/write timeout; `null` → wait forever. */
    timeoutMs?: number | null
}

export interface CoreRestListSessionsOptions {
    limit?: number
    namespace?: string
    archived?: 'all' | 'only' | 'exclude'
    pinned?: boolean
    signal?: AbortSignal
}

export interface CoreRestSnapshotOptions {
    limit?: number
    light?: boolean
    signal?: AbortSignal
}

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

export class CoreRest {
    readonly hubBaseUrl: string
    private token: string | null
    private readonly fetchImpl: FetchLike | undefined
    private readonly readTimeoutMs: number
    private readonly writeTimeoutMs: number
    private lastServerTimeMs: number | null = null

    constructor(options: CoreRestOptions) {
        this.hubBaseUrl = normalizeHubBaseUrl(options.hubBaseUrl)
        this.token = typeof options.token === 'string' && options.token.length > 0 ? options.token : null
        this.fetchImpl = options.fetchImpl ?? (typeof fetch === 'function' ? fetch.bind(globalThis) : undefined)
        this.readTimeoutMs = options.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS
        this.writeTimeoutMs = options.writeTimeoutMs ?? DEFAULT_WRITE_TIMEOUT_MS
        attachWebDiagnosticSink(this.hubBaseUrl, this.token)
    }

    setToken(token: string | null): void {
        this.token = typeof token === 'string' && token.length > 0 ? token : null
        attachWebDiagnosticSink(this.hubBaseUrl, this.token)
    }

    hasToken(): boolean {
        return this.token !== null
    }

    /** Most recent authentic Hub wall-clock timestamp observed via `X-Berry-Server-Time` (`WB-P14`). */
    getLastServerTime(): number | null {
        return this.lastServerTimeMs
    }
    async request<T>(method: string, path: string, options: CoreRestRequestOptions = {}): Promise<T> {
        const response = await this.requestWithStatus<T>(method, path, options)
        return response.data as T
    }

    /**
     * One REST request with its status and ETag: a `304 Not Modified` is an
     * answer, not an error (used by the conditional session-list read).
     */
    async requestWithStatus<T>(
        method: string,
        path: string,
        options: CoreRestRequestOptions = {}
    ): Promise<{ status: number; etag: string | null; data: T | undefined }> {
        const upperMethod = method.toUpperCase()
        const url = buildRestUrl(this.hubBaseUrl, path, options.query)
        const headers: Record<string, string> = { accept: 'application/json', ...(options.headers ?? {}) }
        if (this.token) headers.authorization = `Bearer ${this.token}`
        let body: string | undefined
        if (options.body !== undefined) {
            const serialized = JSON.stringify(options.body)
            if (serialized !== undefined) {
                body = serialized
                headers['content-type'] = 'application/json'
            }
        }
        const isRead = upperMethod === 'GET' || upperMethod === 'HEAD'
        const defaultTimeout = isRead ? this.readTimeoutMs : this.writeTimeoutMs
        const waitMs = options.timeoutMs === undefined ? defaultTimeout : options.timeoutMs
        const fetchImpl = this.fetchImpl
        if (!fetchImpl) {
            throw new CoreBridgeError('fetch is unavailable in this environment', { code: 'fetch_unavailable' })
        }

        const controller = new AbortController()
        let timedOut = false
        let timer: ReturnType<typeof setTimeout> | null = null
        if (waitMs !== null && waitMs >= 0) {
            timer = setTimeout(() => {
                timedOut = true
                controller.abort()
            }, waitMs)
        }
        const outerSignal = options.signal
        let outerAbortHandler: (() => void) | null = null
        if (outerSignal) {
            if (outerSignal.aborted) controller.abort()
            else {
                outerAbortHandler = () => controller.abort()
                outerSignal.addEventListener('abort', outerAbortHandler, { once: true })
            }
        }

        const displayRequest = `${upperMethod} ${path}`
        const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now()
        let responseStatus = 0
        let responseBytes = 0
        let serverMs: number | undefined
        let outcome = 'ok'
        try {
            const response = await fetchImpl(url, {
                method: upperMethod,
                headers,
                ...(body !== undefined ? { body } : {}),
                signal: controller.signal,
                cache: 'no-store'
            })
            responseStatus = response.status
            const headerOf = (name: string): string | null =>
                typeof response.headers?.get === 'function' ? response.headers.get(name) : null
            const serverTimeHeader = headerOf('x-berry-server-time')
            if (serverTimeHeader && /^\d+$/.test(serverTimeHeader.trim())) {
                const parsed = Number(serverTimeHeader.trim())
                if (Number.isSafeInteger(parsed) && parsed > 0) {
                    this.lastServerTimeMs = parsed
                }
            }
            serverMs = parseServerTimingMs(headerOf('server-timing'))
            const etag = headerOf('etag')
            if (response.status === 304) {
                outcome = 'not_modified'
                return { status: 304, etag, data: undefined }
            }
            if (!response.ok) {
                const text = await response.text().catch(() => '')
                responseBytes = text.length
                throw buildHttpError(response, text)
            }
            if (response.status === 204) {
                return { status: 204, etag, data: undefined }
            }
            const text = await response.text()
            responseBytes = text.length
            if (!text) {
                return { status: response.status, etag, data: undefined }
            }
            try {
                return { status: response.status, etag, data: JSON.parse(text) as T }
            } catch (error) {
                throw new CoreBridgeError(`Invalid JSON response from ${displayRequest}: ${errorMessage(error)}`, {
                    status: 502,
                    code: 'invalid_json_response',
                    cause: error
                })
            }
        } catch (error) {
            if (error instanceof CoreBridgeError) {
                outcome = error.code
                throw error
            }
            if (timedOut) {
                outcome = 'timeout'
                throw new CoreBridgeError(`Request timed out after ${waitMs}ms: ${displayRequest}`, {
                    status: 0,
                    code: 'timeout',
                    retryable: true,
                    cause: error
                })
            }
            if (outerSignal?.aborted) {
                outcome = 'aborted'
                throw new CoreBridgeError(`Request aborted: ${displayRequest}`, {
                    status: 0,
                    code: 'aborted',
                    retryable: false,
                    cause: error
                })
            }
            outcome = 'network_error'
            throw new CoreBridgeError(`Network error: ${displayRequest}: ${errorMessage(error)}`, {
                status: 0,
                code: 'network_error',
                retryable: true,
                cause: error
            })
        } finally {
            if (timer !== null) clearTimeout(timer)
            if (outerSignal && outerAbortHandler) outerSignal.removeEventListener('abort', outerAbortHandler)
            recordHttpDiagnostic({
                method: upperMethod,
                path,
                status: responseStatus,
                durationMs: (typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt,
                outcome,
                responseBytes,
                requestBytes: body?.length ?? 0,
                timeout: timedOut,
                aborted: outerSignal?.aborted === true,
                hidden: typeof document !== 'undefined' && document.visibilityState === 'hidden',
                online: typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean' ? navigator.onLine : undefined,
                serverMs
            })
        }
    }

    async health(options: { signal?: AbortSignal } = {}): Promise<HealthResponseLike> {
        return await this.request<HealthResponseLike>('GET', '/health', { signal: options.signal })
    }

    async listSessions(options: CoreRestListSessionsOptions = {}): Promise<SessionListResponseLike> {
        const query: Record<string, QueryValue> = {
            limit: clampSessionListLimit(options.limit),
            namespace: options.namespace,
            archived: options.archived,
            pinned: options.pinned
        }
        return await this.request<SessionListResponseLike>('GET', '/api/v1/sessions', {
            query,
            signal: options.signal
        })
    }

    /**
     * The session list as a conditional read: `ifNoneMatch` goes out as
     * `If-None-Match`; a `304` comes back with its ETag and no body.
     */
    async listSessionsConditional(
        options: CoreRestListSessionsOptions & { ifNoneMatch?: string } = {}
    ): Promise<{ status: number; etag: string | null; data: SessionListResponseLike | undefined }> {
        const query: Record<string, QueryValue> = {
            limit: clampSessionListLimit(options.limit),
            namespace: options.namespace,
            archived: options.archived,
            pinned: options.pinned
        }
        return await this.requestWithStatus<SessionListResponseLike>('GET', '/api/v1/sessions', {
            query,
            signal: options.signal,
            ...(options.ifNoneMatch ? { headers: { 'if-none-match': options.ifNoneMatch } } : {})
        })
    }

    async getSnapshot(sessionId: string, options: CoreRestSnapshotOptions = {}): Promise<SnapshotResponseLike> {
        const id = encodePathSegment(sessionId, 'sessionId')
        return await this.request<SnapshotResponseLike>('GET', `/api/v1/sessions/${id}/snapshot`, {
            query: {
                limit: clampSnapshotLimit(options.limit),
                ...(options.light ? { light: '1' } : {})
            },
            signal: options.signal
        })
    }

    async prompt(
        sessionId: string,
        body: {
            prompt: string
            clientMessageId?: string
            commandId?: string
            attachments?: Array<{ fileId: string; filename?: string; mime?: string; size?: number }>
        },
        options: { signal?: AbortSignal } = {}
    ): Promise<CommandResponseLike> {
        const id = encodePathSegment(sessionId, 'sessionId')
        return await this.request<CommandResponseLike>('POST', `/api/v1/sessions/${id}/prompt`, {
            body,
            signal: options.signal
        })
    }

    async cancel(
        sessionId: string,
        body: { commandId?: string; reason?: string } = {},
        options: { signal?: AbortSignal } = {}
    ): Promise<CommandResponseLike> {
        const id = encodePathSegment(sessionId, 'sessionId')
        return await this.request<CommandResponseLike>('POST', `/api/v1/sessions/${id}/cancel`, {
            body,
            signal: options.signal
        })
    }

    async respondPermission(
        sessionId: string,
        requestId: string,
        body: { commandId?: string; optionId?: string | null; payload?: unknown },
        options: { signal?: AbortSignal } = {}
    ): Promise<CommandResponseLike> {
        const id = encodePathSegment(sessionId, 'sessionId')
        const rid = encodePathSegment(requestId, 'requestId')
        return await this.request<CommandResponseLike>('POST', `/api/v1/sessions/${id}/permissions/${rid}`, {
            body,
            signal: options.signal
        })
    }

    async respondQuestion(
        sessionId: string,
        requestId: string,
        body: { commandId?: string; answers?: unknown },
        options: { signal?: AbortSignal } = {}
    ): Promise<CommandResponseLike> {
        const id = encodePathSegment(sessionId, 'sessionId')
        const rid = encodePathSegment(requestId, 'requestId')
        return await this.request<CommandResponseLike>('POST', `/api/v1/sessions/${id}/questions/${rid}`, {
            body,
            signal: options.signal
        })
    }
}

export function errorMessage(error: unknown): string {
    if (error instanceof Error) return error.message
    if (typeof error === 'string') return error
    try {
        return JSON.stringify(error)
    } catch {
        return String(error)
    }
}
