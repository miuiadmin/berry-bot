import { createHash } from 'node:crypto'

const MAX_BYTES = 512 * 1024 * 1024
const MAX_REQUESTS = 6

class InvalidDownload extends Error {}

function httpsUrl(value: string, base?: URL): URL {
    let url: URL
    try {
        url = new URL(value, base)
    } catch {
        throw new InvalidDownload('Invalid OTA URL')
    }
    if (url.protocol !== 'https:' || url.username || url.password || (base && url.origin !== base.origin)) {
        throw new InvalidDownload('OTA requires same-origin HTTPS')
    }
    return url
}

function bounds(response: Response, offset: number, size: number) {
    const encoding = response.headers.get('content-encoding')
    if (encoding && encoding.toLowerCase() !== 'identity') {
        throw new InvalidDownload('Unexpected OTA encoding')
    }
    const range = response.headers.get('content-range')
    // A server ignoring Range sends the entire object. Never append that to a prefix.
    let start = 0
    let limit = size
    if (response.status === 206) {
        const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(range ?? '')
        if (!match || Number(match[1]) !== offset || Number(match[3]) !== size
            || Number(match[2]) < offset || Number(match[2]) >= size) {
            throw new InvalidDownload('Invalid OTA Content-Range')
        }
        start = offset
        limit = Number(match[2]) + 1
    } else if (range !== null) {
        throw new InvalidDownload('Unexpected OTA Content-Range')
    }
    const length = response.headers.get('content-length')
    if (length !== null && (!/^\d+$/.test(length) || Number(length) !== limit - start)) {
        throw new InvalidDownload('Invalid OTA Content-Length')
    }
    return { start, limit }
}

export async function downloadVerifiedOta(
    url: string,
    expected: { size: number, sha256: string },
    options: { fetch?: typeof globalThis.fetch, idleTimeoutMs?: number, timeoutMs?: number } = {},
): Promise<Uint8Array> {
    const { size, sha256 } = expected
    const { fetch = globalThis.fetch, idleTimeoutMs = 30_000, timeoutMs = 600_000 } = options
    if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_BYTES
        || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(sha256)) {
        throw new InvalidDownload('Invalid OTA size or SHA256')
    }
    if (![idleTimeoutMs, timeoutMs].every(ms => Number.isSafeInteger(ms) && ms > 0 && ms <= 0x7fffffff)) {
        throw new InvalidDownload('Invalid OTA timeout')
    }
    let target = httpsUrl(url)
    const deadline = performance.now() + timeoutMs
    const bytes = new Uint8Array(size)
    let offset = 0
    let failure = 'OTA download truncated'

    for (let attempt = 0; attempt < MAX_REQUESTS; attempt++) {
        const controller = new AbortController()
        let idleDeadline = performance.now() + idleTimeoutMs
        let reader: Pick<ReadableStreamDefaultReader, 'cancel' | 'releaseLock'> | undefined
        let response: Response | undefined
        let done = false

        // Abort alone cannot settle a stalled custom fetch or reader. Race each wait,
        // counting only actual byte progress towards resetting the idle timer.
        const expired = new Error('timeout')
        async function wait<T>(operation: () => Promise<T>): Promise<T> {
            const until = Math.min(deadline, idleDeadline)
            const remaining = until - performance.now()
            if (remaining <= 0) throw expired
            let timer: ReturnType<typeof setTimeout> | undefined
            try {
                const result = await Promise.race([
                    operation(),
                    new Promise<never>((_, reject) => {
                        timer = setTimeout(() => reject(expired), Math.ceil(remaining))
                    }),
                ])
                if (performance.now() >= until) throw expired
                return result
            } finally {
                clearTimeout(timer)
            }
        }

        try {
            response = await wait(() => fetch(target.href, {
                redirect: 'manual', signal: controller.signal,
                headers: { Range: `bytes=${offset}-`, 'Accept-Encoding': 'identity' },
            }))
            if (response.url) httpsUrl(response.url, target)
            const { status, headers, body } = response
            if ([301, 302, 303, 307, 308].includes(status)) {
                const location = headers.get('location')
                if (!location) throw new InvalidDownload('Invalid OTA redirect')
                target = httpsUrl(location, target)
                failure = 'Too many OTA redirects'
                continue
            }
            if (status !== 200 && status !== 206) {
                failure = `OTA HTTP ${status}`
                if (status === 408 || status === 429 || status >= 500) continue
                throw new InvalidDownload(failure)
            }
            const { start, limit } = bounds(response, offset, size)
            if (!body) throw new InvalidDownload('Missing OTA body')
            offset = start
            const stream = body.getReader()
            reader = stream
            while (true) {
                const chunk = await wait(() => stream.read())
                if (chunk.done) {
                    done = true
                    break
                }
                if (!chunk.value.byteLength) continue
                if (chunk.value.byteLength > limit - offset) throw new InvalidDownload('OTA body too large')
                bytes.set(chunk.value, offset)
                offset += chunk.value.byteLength
                idleDeadline = performance.now() + idleTimeoutMs
            }
            if (offset < size) {
                failure = 'OTA download truncated or incomplete'
                continue
            }
            const digest = createHash('sha256').update(bytes).digest('hex')
            if (performance.now() >= deadline) throw new InvalidDownload('OTA total timeout')
            if (digest !== sha256.toLowerCase()) throw new InvalidDownload('OTA SHA256 mismatch')
            return bytes
        } catch (error) {
            if (error instanceof InvalidDownload) throw error
            if (performance.now() >= deadline || (error === expired && deadline <= idleDeadline)) {
                throw new InvalidDownload('OTA total timeout')
            }
            failure = error === expired || performance.now() >= idleDeadline ? 'OTA idle timeout' : 'OTA network error'
            // Without EOF, even a full buffer is not evidence of a bounded response.
            if (offset === size) offset = 0
        } finally {
            if (!done) {
                controller.abort()
                void (reader ?? response?.body)?.cancel().catch(() => {})
            }
            reader?.releaseLock()
        }
    }
    throw new InvalidDownload(failure)
}
