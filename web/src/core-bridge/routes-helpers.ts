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

/** Decode the legacy single-upload base64 payload (optionally a data: URL). */
export function decodeBase64Content(raw: unknown): Uint8Array | null {
    if (typeof raw !== 'string') return null
    let body = raw
    if (body.startsWith('data:')) {
        const comma = body.indexOf(',')
        if (comma < 0) return null
        body = body.slice(comma + 1)
    }
    try {
        const binary = atob(body)
        const out = new Uint8Array(binary.length)
        for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i)
        return out
    } catch {
        return null
    }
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

export interface CoreUploadResult {
    ok: true
    fileId: string
    filename: string
    mimeType: string
    size: number
}

export interface CoreUploadFailure {
    ok: false
    status: number
    code: string
    message: string
}

/**
 * Upload bytes to the Rust hub's `POST /api/v1/files?sessionId=&filename=`.
 * Returns the hub FileDto identity or the hub's refusal — callers translate
 * that into the legacy `{success:false,error,code}` shape (HTTP 200) so the
 * old attachment adapter shows its normal failure instead of a 501 toast.
 */
export async function uploadToCoreHub(
    ctx: RouteContext,
    options: { sessionId: string; filename: string; bytes: Uint8Array; mimeType: string }
): Promise<CoreUploadResult | CoreUploadFailure> {
    const filename = options.filename.trim() || 'file'
    const mimeType = options.mimeType.trim() || 'application/octet-stream'
    let res: Response
    try {
        res = await ctx.facade.rawFetch('POST', '/api/v1/files', {
            query: { sessionId: options.sessionId, filename },
            headers: { 'content-type': mimeType },
            // DOM typings bind Uint8Array to ArrayBuffer; fetch accepts any view at runtime.
            body: options.bytes as unknown as BodyInit,
            token: ctx.token,
            signal: ctx.signal,
            timeoutMs: null
        })
    } catch (error) {
        return {
            ok: false,
            status: 0,
            code: 'upload_failed',
            message: error instanceof Error ? error.message : 'Upload failed'
        }
    }
    let text = ''
    try {
        text = await res.text()
    } catch {
        // ignore body read failures
    }
    if (!res.ok) {
        // Reuse the bridge's hub error parser (imported lazily through the
        // exported transport helper to keep this module dependency-light).
        let code = `http_${res.status}`
        let message = `Upload failed (HTTP ${res.status})`
        try {
            const parsed = JSON.parse(text) as unknown
            if (isRecord(parsed) && isRecord(parsed.error)) {
                if (typeof parsed.error.code === 'string') code = parsed.error.code
                if (typeof parsed.error.message === 'string') message = parsed.error.message
            } else if (isRecord(parsed)) {
                if (typeof parsed.code === 'string') code = parsed.code
                if (typeof parsed.error === 'string') message = parsed.error
                else if (typeof parsed.message === 'string') message = parsed.message
            }
        } catch {
            // non-JSON error body: keep the generic message
        }
        const legacyCode = res.status === 413 || code === 'file_too_large' || code === 'too_large'
            ? 'upload_too_large'
            : code
        return { ok: false, status: res.status, code: legacyCode, message }
    }
    let parsed: unknown = null
    try {
        parsed = text ? JSON.parse(text) : null
    } catch {
        parsed = null
    }
    if (isRecord(parsed)) {
        const fileRecord = isRecord(parsed.file) ? parsed.file : parsed
        const fileId = typeof fileRecord.fileId === 'string'
            ? fileRecord.fileId
            : (typeof fileRecord.id === 'string' ? fileRecord.id : null)
        if (fileId) {
            return {
                ok: true,
                fileId,
                filename: typeof fileRecord.filename === 'string' ? fileRecord.filename : filename,
                mimeType: typeof fileRecord.mime === 'string'
                    ? fileRecord.mime
                    : (typeof fileRecord.mimeType === 'string' ? fileRecord.mimeType : mimeType),
                size: typeof fileRecord.size === 'number' && Number.isFinite(fileRecord.size) ? fileRecord.size : options.bytes.byteLength
            }
        }
    }
    return { ok: false, status: res.status, code: 'invalid_upload_response', message: 'Upload response did not carry a file id' }
}
