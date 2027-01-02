/**
 * Shared helpers for the W1.6 legacy route modules (`routes-*.ts`).
 *
 * The facade contract these routes are written against is declared here, not
 * in `./facade`: the facade imports the route tables, so a route module that
 * imported the facade would form an import cycle (RFC 001 — the architecture
 * gate flags every `import type` cycle too). The facade class satisfies this
 * interface structurally.
 */

import { HUB_SCRATCHLIST_ATTACHMENT_PATH_PREFIX } from '@berry/protocol'

import { CoreBridgeError, isRecord } from './index'
import type { BerryCoreBridge } from './index'
import type { CoreRest, QueryValue } from '@/core/transport'

/**
 * Legacy API request as the old `ApiClient` builds it (shared with
 * `web/src/api/client.ts`).
 */
export interface LegacyTransportRequest {
    method: string
    /** Path + query as the old ApiClient built it, e.g. `/api/sessions/s1/messages?limit=20`. */
    path: string
    /** JSON body text (old ApiClient serialises JSON), or raw bytes for a binary
     * write such as `uploadFileChunk` (a chunk body is never JSON); null/undefined
     * when absent. */
    body?: string | Uint8Array | null
    /** Bearer token the ApiClient resolved for this request (never logged). */
    token?: string | null
    /** Conditional-read validators (e.g. `if-none-match`) the caller presented. */
    headers?: Record<string, string>
    signal?: AbortSignal
    timeoutMs?: number | null
    keepalive?: boolean
}

/** The facade surface the route modules call (a structural subset of `CoreFacade`). */
export interface CoreFacade {
    now(): number
    namespaceForToken(token: string | null): string | null
    ensureBridge(token?: string | null): BerryCoreBridge
    getRestClient(token?: string | null): CoreRest
    rawFetch(
        method: string,
        path: string,
        options?: {
            query?: Record<string, QueryValue>
            body?: BodyInit | null
            headers?: Record<string, string>
            token?: string | null
            signal?: AbortSignal
            timeoutMs?: number | null
        }
    ): Promise<Response>
    /**
     * The scheduled rows each session's pages were last served
     * (`./scheduled-send`, `ServedSchedules`; declared here by shape so the
     * helper module need not be imported for it).
     */
    readonly onlineMachineSets: Map<string, Set<string>>
    readonly diagnostics: { messagesAfterFallback: number }
    readonly servedSchedules: {
        /** Note what a page was served; answer the ids served before that this list no longer holds. */
        note(sessionId: string, ids: readonly string[]): string[]
        /** Put an id back among the served, for the next list to ask of again. */
        keep(sessionId: string, id: string): void
        forget(sessionId: string): void
    }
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

export interface HandlerResult {
    status?: number
    body?: unknown
    /** Response headers carried back to the old client (e.g. `etag`). */
    headers?: Record<string, string>
}

export type RouteHandler = (ctx: RouteContext) => Promise<HandlerResult> | HandlerResult

export interface RouteDef {
    method: string
    pattern: RegExp
    name: string
    handler: RouteHandler
}

export function statusTextForStatus(status: number): string {
    switch (status) {
        case 200: return 'OK'
        case 201: return 'Created'
        case 202: return 'Accepted'
        case 204: return 'No Content'
        case 400: return 'Bad Request'
        case 401: return 'Unauthorized'
        case 403: return 'Forbidden'
        case 404: return 'Not Found'
        case 409: return 'Conflict'
        case 410: return 'Gone'
        case 413: return 'Payload Too Large'
        case 422: return 'Unprocessable Entity'
        case 429: return 'Too Many Requests'
        case 500: return 'Internal Server Error'
        case 501: return 'Not Implemented'
        case 502: return 'Bad Gateway'
        case 503: return 'Service Unavailable'
        default: return status >= 500 ? 'Server Error' : status >= 400 ? 'Client Error' : 'OK'
    }
}

/** Build a CoreBridgeError whose legacy envelope matches the hub's `{error:{code,message}}` body. */
export function bridgeHttpError(status: number, code: string, message: string, body?: string): CoreBridgeError {
    const text = body ?? JSON.stringify({ error: { code, message } })
    return new CoreBridgeError(`HTTP ${status} ${statusTextForStatus(status)}: ${text}`, {
        status,
        code,
        body: text,
        hubMessage: message
    })
}

export function badRequest(code: string, message: string): CoreBridgeError {
    return bridgeHttpError(400, code, message)
}

export function notFound(code: string, message: string): CoreBridgeError {
    return bridgeHttpError(404, code, message)
}

export function coreRequest(
    ctx: RouteContext,
    method: string,
    path: string,
    options: { query?: Record<string, QueryValue>; body?: unknown; timeoutMs?: number | null } = {}
): Promise<unknown> {
    const rest = ctx.facade.getRestClient(ctx.token)
    return rest.request(method, path, {
        query: options.query,
        body: options.body,
        signal: ctx.signal,
        timeoutMs: options.timeoutMs !== undefined ? options.timeoutMs : ctx.timeoutMs
    })
}

export function parseBodyObject(req: LegacyTransportRequest): Record<string, unknown> {
    if (req.body === null || req.body === undefined || req.body === '') return {}
    if (typeof req.body !== 'string') throw badRequest('invalid_json', 'Request body must be JSON')
    let parsed: unknown
    try {
        parsed = JSON.parse(req.body)
    } catch {
        throw badRequest('invalid_json', 'Invalid JSON body')
    }
    if (parsed === null || parsed === undefined) return {}
    if (!isRecord(parsed)) throw badRequest('invalid_json', 'Request body must be a JSON object')
    return parsed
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

export function asString(value: unknown): string | null {
    return typeof value === 'string' ? value : null
}

export function asFiniteNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** Hub file ids are `file_<hex>` (see `AppState::gen_id`). */
export function looksLikeHubFileId(value: unknown): value is string {
    return typeof value === 'string' && /^file_[0-9a-f]+$/i.test(value)
}

/** The hub file a legacy attachment's `path` names: the file id itself, or
 * the form the page parks a draft's file under,
 * `berry-bot:scratchlist/<file id>` (`HUB_SCRATCHLIST_ATTACHMENT_PATH_PREFIX`). */
export function hubFileIdOfPath(value: unknown): string | null {
    if (typeof value !== 'string' || !value) return null
    const key = value.startsWith(HUB_SCRATCHLIST_ATTACHMENT_PATH_PREFIX)
        ? value.slice(HUB_SCRATCHLIST_ATTACHMENT_PATH_PREFIX.length)
        : value
    return looksLikeHubFileId(key) ? key : null
}
