import { createHash } from 'node:crypto'
import type { Context } from 'hono'

/**
 * Compute a compact weak ETag (`W/"<sha256-base64url>"`) for a read-only JSON
 * payload. Weak ETags remain valid across content-coding transformations (e.g.
 * gzip) per RFC 9110 §8.8.3.2.
 */
export function computeWeakEtag(payload: string | Uint8Array): string {
    const digest = createHash('sha256').update(payload).digest('base64url').slice(0, 22)
    return `W/"${digest}"`
}

/**
 * RFC 9110 §13.1.2 weak comparison of an `If-None-Match` header against a
 * weak or strong ETag. Supports comma-separated lists, `*`, and optional `W/`.
 */
export function ifNoneMatchMatches(header: string | undefined, etag: string): boolean {
    if (!header) {
        return false
    }
    const normalized = etag.replace(/^W\//, '')
    return header.split(',').some((candidate) => {
        const trimmed = candidate.trim()
        return trimmed === '*' || trimmed.replace(/^W\//, '') === normalized
    })
}

export type WeakEtagJsonOptions = {
    /**
     * Optional semantic payload used solely for ETag calculation. Useful when
     * the wire response contains volatile metadata (e.g. `serverTime` or
     * monotonic watermarks) that should not invalidate conditional requests
     * while the underlying resource is unchanged.
     */
    etagSource?: unknown
    /**
     * Optional precomputed weak ETag (e.g. an O(1) version-based tag).
     * When supplied, `body` is neither evaluated nor serialized on a 304 hit.
     */
    etag?: string
    /** Defaults to `no-cache` so clients always revalidate with `If-None-Match`. */
    cacheControl?: string
    /**
     * Extra response headers, emitted on the `200` **and** on the `304`.
     *
     * A `304` has no body, so anything the caller needs from the payload
     * *besides* the payload itself — above all the instant the payload was
     * measured on — has to ride a header or it is lost on exactly the answers
     * that repeat most. Emitting from one list keeps the two responses from
     * disagreeing about it.
     */
    headers?: Record<string, string>
}

/**
 * Respond with JSON and a weak `ETag` + `Cache-Control: no-cache`, returning
 * `304 Not Modified` with an empty body when the request's `If-None-Match`
 * header matches.
 *
 * Computes the ETag from `options.etag` or `options.etagSource ?? body` FIRST
 * and checks `If-None-Match` before serializing `body`, so conditional 304
 * hits perform zero `body` serialization.
 *
 * `304` is answered for safe methods only (`GET`/`HEAD`): RFC 9110 §15.4.5
 * lets a conditional request of any method meet the precondition, but a `304`
 * on a `POST` tells a caller "the effect you asked for already stands", which
 * none of the read-shaped endpoints here can promise.
 */
export function jsonWithWeakEtag(
    c: Context,
    body: unknown | (() => unknown),
    options?: WeakEtagJsonOptions
): Response {
    const cacheControl = options?.cacheControl ?? 'no-cache'
    const extraHeaders = options?.headers
    const method = c.req.method
    const conditional = method === 'GET' || method === 'HEAD'
    let etag: string
    let serializedBody: string | undefined

    if (options?.etag !== undefined) {
        etag = options.etag
    } else if (options?.etagSource !== undefined) {
        const etagPayload = typeof options.etagSource === 'string'
            ? options.etagSource
            : JSON.stringify(options.etagSource)
        etag = computeWeakEtag(etagPayload)
    } else {
        const resolvedBody = typeof body === 'function' ? (body as () => unknown)() : body
        serializedBody = JSON.stringify(resolvedBody)
        etag = computeWeakEtag(serializedBody)
    }

    if (conditional && ifNoneMatchMatches(c.req.header('If-None-Match'), etag)) {
        return c.body(null, 304, {
            ...extraHeaders,
            ETag: etag,
            'Cache-Control': cacheControl
        })
    }

    if (serializedBody === undefined) {
        const resolvedBody = typeof body === 'function' ? (body as () => unknown)() : body
        serializedBody = JSON.stringify(resolvedBody)
    }

    return c.body(serializedBody, 200, {
        ...extraHeaders,
        'Content-Type': 'application/json; charset=UTF-8',
        ETag: etag,
        'Cache-Control': cacheControl
    })
}
