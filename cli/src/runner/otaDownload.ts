import { createHash } from 'node:crypto'

const MAX_BYTES = 512 * 1024 * 1024
const MAX_REQUESTS = 6
const MAX_PROBE_REDIRECTS = 4
const MAX_CONCURRENCY = 4

class InvalidDownload extends Error {}

// A recoverable per-source failure: every source still answers to the one
// signed size + SHA256, so the attempt can rotate to another source and keep
// resuming the shared buffer by Range instead of restarting from zero.
class ProbeFailure extends Error {}

const EXPIRED = new Error('timeout')

/** One setTimeout grain: the slop between a deadline timer firing and the clock reading it. */
const TIMER_SLOP_MS = 1

/**
 * A download source. Plain strings keep the strict same-origin redirect rule.
 * A spec with `httpsRedirects: true` (release CDNs such as GitHub's, whose
 * downloads bounce to objects.githubusercontent.com) may follow cross-origin
 * HTTPS redirects without credentials — the same policy the bounded manifest
 * reader and system curl already apply to those pinned URLs.
 */
export type OtaSourceInput = string | { url: string, httpsRedirects: boolean }

export type DownloadVerifiedOtaOptions = {
    fetch?: typeof globalThis.fetch
    idleTimeoutMs?: number
    timeoutMs?: number
    /** First body byte budget per source before rotating; defaults to idleTimeoutMs. */
    firstByteTimeoutMs?: number
    /** Sustained-throughput floor in bytes/s; a slower source is rotated out mid-stream. */
    minBytesPerSecond?: number
    /** Streaming time that must elapse before low-throughput rotation applies. */
    lowSpeedWindowMs?: number
    /** How many sources race per attempt when several URLs are given. */
    concurrency?: number
}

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

// Local structural types for a body reader and one read result, so Node's
// stream/web, undici and Bun globals never fight over the same declaration.
type OtaChunk = { done: false, value: Uint8Array } | { done: true, value?: undefined }
type OtaReader = {
    read(): Promise<OtaChunk>
    cancel(reason?: unknown): Promise<void>
    releaseLock(): void
}

type Winner = {
    ticket: ProbeTicket
    reader: OtaReader
    first: OtaChunk
    start: number
    limit: number
}

type ProbeTicket = {
    controller: AbortController
    response?: Response
    reader?: OtaReader
    promise: Promise<Winner>
    released: boolean
}

export async function downloadVerifiedOta(
    urls: string | readonly OtaSourceInput[],
    expected: { size: number, sha256: string },
    options: DownloadVerifiedOtaOptions = {},
): Promise<Uint8Array> {
    const { size, sha256 } = expected
    const { fetch = globalThis.fetch, idleTimeoutMs = 30_000, timeoutMs = 600_000 } = options
    const firstByteTimeoutMs = options.firstByteTimeoutMs ?? idleTimeoutMs
    const lowSpeedWindowMs = options.lowSpeedWindowMs ?? 2_500
    const { minBytesPerSecond, concurrency = 2 } = options
    if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_BYTES
        || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(sha256)) {
        throw new InvalidDownload('Invalid OTA size or SHA256')
    }
    if (![idleTimeoutMs, timeoutMs, firstByteTimeoutMs, lowSpeedWindowMs].every(ms =>
        Number.isSafeInteger(ms) && ms > 0 && ms <= 0x7fffffff)) {
        throw new InvalidDownload('Invalid OTA timeout')
    }
    if (minBytesPerSecond !== undefined && (!Number.isSafeInteger(minBytesPerSecond) || minBytesPerSecond <= 0)) {
        throw new InvalidDownload('Invalid OTA speed')
    }
    if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY) {
        throw new InvalidDownload('Invalid OTA concurrency')
    }
    const sources = (typeof urls === 'string' ? [urls] : [...urls]).map(value => {
        const spec = typeof value === 'string' ? { url: value, httpsRedirects: false } : value
        return { url: httpsUrl(spec.url), httpsRedirects: spec.httpsRedirects }
    })
    if (!sources.length) throw new InvalidDownload('Missing OTA source')
    const deadline = performance.now() + timeoutMs
    // A timer that fired is the truth; the clock read after it can lag the deadline by a
    // sub-millisecond of scheduler slop, which once let a spent budget be retried and
    // reclassified as a transport error (CI, 2026-12-16). The budget is spent when the
    // clock is within one timer grain of it, not only past it.
    const totalBudgetSpent = () => performance.now() >= deadline - TIMER_SLOP_MS
    const bytes = new Uint8Array(size)
    let offset = 0
    let failure = 'OTA download truncated'
    let rotation = 0

    // Abort alone cannot settle a stalled custom fetch or reader. Race each wait,
    // counting only actual byte progress towards resetting the idle timer.
    async function wait<T>(operation: () => Promise<T>, until: number): Promise<T> {
        const remaining = until - performance.now()
        if (remaining <= 0) throw EXPIRED
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
            const result = await Promise.race([
                operation(),
                new Promise<never>((_, reject) => {
                    timer = setTimeout(() => reject(EXPIRED), Math.ceil(remaining))
                }),
            ])
            if (performance.now() >= until) throw EXPIRED
            return result
        } finally {
            clearTimeout(timer)
        }
    }

    function releaseTicket(ticket: ProbeTicket, abort: boolean): void {
        if (ticket.released) return
        ticket.released = true
        if (abort) {
            ticket.controller.abort()
            if (ticket.reader) {
                try { void ticket.reader.cancel().catch(() => {}) } catch { /* already released */ }
            } else if (ticket.response?.body) {
                try { void ticket.response.body.cancel().catch(() => {}) } catch { /* already released */ }
            }
        }
        try { ticket.reader?.releaseLock() } catch { /* already released */ }
    }

    // One candidate source: fetch with redirect: 'manual', validate the response,
    // then race to the first body chunk — headers alone can be fast while the
    // body starves, so the first byte is what actually selects the winner.
    function launchProbe(source: { url: URL, httpsRedirects: boolean }, firstByteDeadline: number): ProbeTicket {
        const ticket: ProbeTicket = { controller: new AbortController(), promise: null!, released: false }
        ticket.promise = (async (): Promise<Winner> => {
            let target = source.url
            for (let redirects = 0; ; redirects++) {
                if (redirects > MAX_PROBE_REDIRECTS) throw new ProbeFailure('Too many OTA redirects')
                try {
                    const response = await wait(() => fetch(target.href, {
                        redirect: 'manual', signal: ticket.controller.signal,
                        headers: { Range: `bytes=${offset}-`, 'Accept-Encoding': 'identity' },
                    }), Math.min(deadline, firstByteDeadline))
                    if (response.url) {
                        // Same-origin for strict sources; HTTPS-only for opt-in release CDNs.
                        if (source.httpsRedirects) httpsUrl(response.url)
                        else httpsUrl(response.url, target)
                    }
                    const { status, headers, body } = response
                    if ([301, 302, 303, 307, 308].includes(status)) {
                        const location = headers.get('location')
                        if (!location) throw new InvalidDownload('Invalid OTA redirect')
                        target = source.httpsRedirects ? httpsUrl(location) : httpsUrl(location, target)
                        continue
                    }
                    if (status !== 200 && status !== 206) {
                        if (status === 408 || status === 429 || status >= 500) throw new ProbeFailure(`OTA HTTP ${status}`)
                        throw new InvalidDownload(`OTA HTTP ${status}`)
                    }
                    const { start, limit } = bounds(response, offset, size)
                    if (!body) throw new InvalidDownload('Missing OTA body')
                    ticket.response = response
                    const reader = body.getReader() as OtaReader
                    ticket.reader = reader
                    const first = await wait(() => reader.read(), Math.min(deadline, firstByteDeadline))
                    if (first.done) throw new ProbeFailure('OTA download truncated or incomplete')
                    return { ticket, reader, first, start, limit }
                } catch (error) {
                    if (error instanceof InvalidDownload || error instanceof ProbeFailure) throw error
                    if (totalBudgetSpent()) throw new InvalidDownload('OTA total timeout')
                    throw new ProbeFailure(error === EXPIRED ? 'OTA idle timeout' : 'OTA network error')
                }
            }
        })()
        return ticket
    }

    // Race the launched probes: the first source to produce a validated first
    // chunk wins; the losers are aborted immediately. Hard validation errors
    // (TLS scheme, redirect policy, Range/length/encoding headers) fail the
    // whole download rather than being retried against the signed digest.
    function settle(tickets: ProbeTicket[]): Promise<Winner> {
        if (tickets.length === 1) return tickets[0].promise
        return new Promise<Winner>((resolve, reject) => {
            let remaining = tickets.length
            let settled = false
            let soft: unknown
            for (const ticket of tickets) {
                ticket.promise.then(won => {
                    if (settled) return
                    settled = true
                    for (const other of tickets) if (other !== ticket) releaseTicket(other, true)
                    resolve(won)
                }, error => {
                    if (settled) return
                    if (error instanceof InvalidDownload) {
                        settled = true
                        reject(error)
                        return
                    }
                    if (soft === undefined) soft = error
                    if (--remaining === 0) {
                        settled = true
                        reject(soft)
                    }
                })
            }
        })
    }

    // A bad origin can serve a fast first byte and then stall on *every* Range.
    // Merely rotating the array loses that race repeatedly. Sit it out for one
    // attempt, then allow it back if the alternatives also failed.
    let cooling: typeof sources[number] | undefined
    for (let attempt = 0; attempt < MAX_REQUESTS; attempt++) {
        if (totalBudgetSpent()) break
        const firstByteDeadline = performance.now() + firstByteTimeoutMs
        const attemptStart = performance.now()
        let idleDeadline = performance.now() + idleTimeoutMs
        const count = Math.min(concurrency, sources.length)
        const candidates: Array<{ url: URL, httpsRedirects: boolean }> = []
        for (let i = 0; i < sources.length && candidates.length < count; i++) {
            const source = sources[(rotation + i) % sources.length]
            if (sources.length === 1 || source !== cooling) candidates.push(source)
        }
        cooling = undefined
        // Rotate by one so a source that just stalled or trickled no longer
        // leads the next probe race; the preferred (static mirror) source leads
        // the first attempt and wins ties.
        rotation = (rotation + 1) % sources.length

        const tickets = candidates.map(source => launchProbe(source, firstByteDeadline))
        let winner: Winner | undefined
        let done = false
        try {
            winner = await settle(tickets)
            const { reader, first, start, limit } = winner
            offset = start
            let chunk: OtaChunk = first
            while (true) {
                if (chunk.done) {
                    done = true
                    break
                }
                if (chunk.value.byteLength) {
                    if (chunk.value.byteLength > limit - offset) throw new InvalidDownload('OTA body too large')
                    bytes.set(chunk.value, offset)
                    offset += chunk.value.byteLength
                    idleDeadline = performance.now() + idleTimeoutMs
                }
                if (minBytesPerSecond !== undefined) {
                    const elapsedMs = performance.now() - attemptStart
                    if (elapsedMs >= lowSpeedWindowMs && (offset - start) * 1000 < minBytesPerSecond * elapsedMs) {
                        failure = 'OTA source too slow'
                        break
                    }
                }
                chunk = await wait(() => reader.read(), Math.min(deadline, idleDeadline))
            }
            if (done) {
                if (offset < size) {
                    failure = 'OTA download truncated or incomplete'
                    continue
                }
                const digest = createHash('sha256').update(bytes).digest('hex')
                if (totalBudgetSpent()) throw new InvalidDownload('OTA total timeout')
                if (digest !== sha256.toLowerCase()) throw new InvalidDownload('OTA SHA256 mismatch')
                return bytes
            }
            // Low-throughput rotation without a clean EOF: the buffer is not
            // evidence of a bounded response, so distrust a full prefix.
            if (offset === size) offset = 0
        } catch (error) {
            if (error instanceof InvalidDownload) throw error
            if (totalBudgetSpent()) throw new InvalidDownload('OTA total timeout')
            failure = error instanceof ProbeFailure ? error.message
                : error === EXPIRED ? 'OTA idle timeout' : 'OTA network error'
            // The total budget outranks any in-flight classification: a stalled
            // fetch that wakes late must report the deadline, not a transport
            // word, or a caller would retry something already over time.
            if (totalBudgetSpent()) failure = 'OTA total timeout'
            // Without EOF, even a full buffer is not evidence of a bounded response.
            if (offset === size) offset = 0
        } finally {
            if (winner && (!done || offset < size)) cooling = candidates[tickets.indexOf(winner.ticket)]
            for (const ticket of tickets) releaseTicket(ticket, ticket !== winner?.ticket || !done)
        }
    }
    throw new InvalidDownload(failure)
}
