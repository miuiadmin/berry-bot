/**
 * Shared plumbing for the ApiClient's native `/api/v1` core paths (W2-03 /
 * W3-02 Web strangler). The old `core-bridge` route modules translated hub
 * answers into the page's legacy shapes while routing every request through
 * the facade; these helpers let the client do the same translation directly
 * on the hub's native REST surface in core mode, so those legacy RouteDefs
 * can be deleted instead of kept forever.
 */

import { CoreBridgeError, isRecord, toLegacyErrorBody } from '@/core/transport'
import { ApiError } from './clientTypes'

export interface CoreV1RequestInit {
    query?: Record<string, string | number | boolean | null | undefined>
    body?: unknown
    signal?: AbortSignal
    /** `null` = no timeout (the answer takes as long as the hub's own budget). */
    timeoutMs?: number | null
    attempt?: number
    overrideToken?: string | null
}

/** A raw (non-JSON) `/api/v1` request: upload chunks and other byte bodies. */
export interface CoreV1RawInit {
    query?: Record<string, string | number | boolean | null | undefined>
    body?: BodyInit | null
    headers?: Record<string, string>
    signal?: AbortSignal
}

export interface CoreV1RawResponse {
    status: number
    ok: boolean
    text: string
    json: unknown
    headers: Headers
}

export interface CoreNativeTransport {
    /** The ApiClient this surface belongs to (session-level overlays key on it). */
    owner: object
    request<T = unknown>(method: string, path: string, init?: CoreV1RequestInit): Promise<T>
    raw(method: string, path: string, init?: CoreV1RawInit): Promise<CoreV1RawResponse>
    token(): string | null
    now(): number
    namespace(): string | null
}

const STATUS_TEXT: Record<number, string> = {
    400: 'Bad Request',
    401: 'Unauthorized',
    403: 'Forbidden',
    404: 'Not Found',
    409: 'Conflict',
    410: 'Gone',
    413: 'Payload Too Large',
    422: 'Unprocessable Entity',
    429: 'Too Many Requests',
    500: 'Internal Server Error',
    501: 'Not Implemented',
    502: 'Bad Gateway',
    503: 'Service Unavailable'
}

/**
 * Build the same `ApiError` the facade path produced for a bridge error:
 * `code`, the legacy `{code,error,message}` body and `HTTP <status> <text>`
 * in the message.
 */
export function coreNativeError(
    status: number,
    code: string,
    message: string,
    extra?: Record<string, unknown>
): ApiError {
    const bridge = new CoreBridgeError(`HTTP ${status} ${STATUS_TEXT[status] ?? ''}: ${JSON.stringify({ error: { code, message } })}`.trim(), {
        status,
        code,
        hubMessage: message,
        ...(extra ? { details: extra } : {})
    })
    const legacyBody = JSON.stringify({ ...toLegacyErrorBody(bridge), ...(extra ?? {}) })
    return new ApiError(`HTTP ${status} ${STATUS_TEXT[status] ?? ''}: ${legacyBody}`.replace(' :', ':'), status, code, legacyBody)
}

export function coreNativeErrorCode(error: unknown): string | undefined {
    return error instanceof ApiError ? error.code : (error as { code?: unknown } | null)?.code as string | undefined
}

export function coreNativeErrorStatus(error: unknown): number {
    return error instanceof ApiError ? error.status : (typeof (error as { status?: unknown } | null)?.status === 'number'
        ? (error as { status: number }).status
        : 0)
}

export function coreNativeErrorMessage(error: unknown, fallback?: string): string {
    if (error instanceof ApiError) {
        if (error.body) {
            try {
                const parsed = JSON.parse(error.body) as unknown
                if (isRecord(parsed)) {
                    if (typeof parsed.message === 'string' && parsed.message) return parsed.message
                    if (typeof parsed.error === 'string' && parsed.error) return parsed.error
                }
            } catch {
                // not a JSON envelope: fall through
            }
        }
        return error.message
    }
    if (error instanceof Error) return error.message
    return fallback ?? String(error)
}

export { isRecord }

/** A hub error body (`{error:{code,message}}`) as the page's `{success:false,error,code}` shape. */
export function legacyFailure(status: number, json: unknown, fallback: string): Record<string, unknown> {
    const body = isRecord(json) ? json : {}
    const error = isRecord(body.error) ? body.error : {}
    const message = typeof error.message === 'string' ? error.message : fallback
    const code = typeof error.code === 'string' ? error.code : `http_${status}`
    return { success: false, error: message, code }
}

export interface CoreUploadOutcome {
    ok: boolean
    status: number
    code?: string
    message?: string
    fileId?: string
    filename?: string
    mimeType?: string
    size?: number
}

/**
 * Upload bytes to the Rust hub's `POST /api/v1/files?sessionId=&filename=`.
 * The native replacement for the facade's `uploadToCoreHub`.
 */
export async function nativeUploadToCoreHub(
    t: CoreNativeTransport,
    options: { sessionId: string; filename: string; bytes: Uint8Array; mimeType: string }
): Promise<CoreUploadOutcome> {
    const filename = options.filename.trim() || 'file'
    const mimeType = options.mimeType.trim() || 'application/octet-stream'
    let res: CoreV1RawResponse
    try {
        res = await t.raw('POST', '/api/v1/files', {
            query: { sessionId: options.sessionId, filename },
            headers: { 'content-type': mimeType },
            body: options.bytes as unknown as BodyInit
        })
    } catch (error) {
        return { ok: false, status: 0, code: 'upload_failed', message: error instanceof Error ? error.message : 'Upload failed' }
    }
    if (!res.ok) {
        const parsed = isRecord(res.json) ? res.json : {}
        const err = isRecord(parsed.error) ? parsed.error : {}
        const code = (typeof err.code === 'string' && err.code) || `http_${res.status}`
        const message = (typeof err.message === 'string' && err.message) || `Upload failed (HTTP ${res.status})`
        const legacyCode = res.status === 413 || code === 'file_too_large' || code === 'too_large'
            ? 'upload_too_large'
            : code
        return { ok: false, status: res.status, code: legacyCode, message }
    }
    if (isRecord(res.json)) {
        const fileRecord = isRecord(res.json.file) ? res.json.file : res.json
        const fileId = typeof fileRecord.fileId === 'string'
            ? fileRecord.fileId
            : (typeof fileRecord.id === 'string' ? fileRecord.id : null)
        if (fileId) {
            return {
                ok: true,
                status: res.status,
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

/** Decode a legacy single-upload base64 payload (optionally a data: URL). */
export function decodeBase64Bytes(raw: unknown): Uint8Array | null {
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
export function isHubFileId(value: unknown): value is string {
    return typeof value === 'string' && /^file_[0-9a-f]+$/i.test(value)
}
