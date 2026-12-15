import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { downloadVerifiedOta } from './otaDownload'

const url = 'https://ota.invalid/asset?token=secret'
const data = (text: string) => new TextEncoder().encode(text)
const expected = { size: 6, sha256: createHash('sha256').update('abcdef').digest('hex') }
const partial = (text: string, range: string) => new Response(text, {
    status: 206, headers: { 'Content-Range': range },
})

type Step = Response | (() => Promise<Response>)
function script(...steps: Step[]) {
    const calls: { url: string, range: string | null, signal?: AbortSignal | null }[] = []
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers)
        calls.push({ url: String(input), range: headers.get('range'), signal: init?.signal })
        if (init?.redirect !== 'manual' || headers.get('accept-encoding') !== 'identity') {
            throw new Error('Missing transfer safeguards')
        }
        const step = steps.shift()
        if (!step) throw new Error('Unexpected request')
        return typeof step === 'function' ? step() : step
    }) as typeof globalThis.fetch
    return { fetch, calls }
}

function interrupt(text: string, stall = false) {
    return new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(data(text)) },
        pull() {
            if (stall) return new Promise<void>(() => {})
            throw new Error(`read error ${url}`)
        },
    }, { highWaterMark: 0 }))
}

/** A stream that emits `parts` ([bytes, delayMs]) on real timers, so slow
 *  sources can be simulated reproducibly and their cost measured. */
function streamOf(parts: ReadonlyArray<[Uint8Array, number]>): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
        async start(controller) {
            for (const [chunk, delayMs] of parts) {
                if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs))
                controller.enqueue(chunk)
            }
            controller.close()
        },
    }, { highWaterMark: 0 })
}

type Routed = (context: { range: string | null, index: number }) => Response | Promise<Response>

/** A fetch mock that routes by URL, records Range + AbortSignal like `script`,
 *  and still enforces the manual-redirect / identity-encoding safeguards. */
function routedFetch(routes: Record<string, Routed>) {
    const calls: { url: string, range: string | null, signal?: AbortSignal | null }[] = []
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers)
        const target = String(input)
        calls.push({ url: target, range: headers.get('range'), signal: init?.signal })
        if (init?.redirect !== 'manual' || headers.get('accept-encoding') !== 'identity') {
            throw new Error('Missing transfer safeguards')
        }
        const route = routes[target]
        if (!route) throw new Error(`no route for ${target}`)
        return route({ range: headers.get('range'), index: calls.filter(c => c.url === target).length })
    }) as typeof globalThis.fetch
    return { fetch, calls }
}

describe('downloadVerifiedOta', () => {
    it('resumes after a read failure, a short EOF and a second interruption', async () => {
        const mock = script(interrupt('ab'), partial('c', 'bytes 2-5/6'),
            async () => { throw new Error(url) }, partial('de', 'bytes 3-4/6'), partial('f', 'bytes 5-5/6'))
        expect(await downloadVerifiedOta(url, expected, mock)).toEqual(data('abcdef'))
        expect(mock.calls.map(c => c.range)).toEqual(['bytes=0-', 'bytes=2-', 'bytes=3-', 'bytes=3-', 'bytes=5-'])
    })

    it('discards stale bytes when the server ignores Range', async () => {
        const mock = script(new Response('xx'), new Response('abcdef', { headers: { 'Content-Length': '6' } }))
        expect(await downloadVerifiedOta(url, { ...expected, sha256: expected.sha256.toUpperCase() }, mock))
            .toEqual(data('abcdef'))
        expect(mock.calls[1].range).toBe('bytes=2-')
    })

    it('keeps Range across transient responses and a relative redirect', async () => {
        const mock = script(new Response('abc'), new Response('secret', { status: 503 }),
            new Response(null, { status: 307, headers: { Location: './next' } }), partial('def', 'bytes 3-5/6'))
        expect(await downloadVerifiedOta(url, expected, mock)).toEqual(data('abcdef'))
        expect(mock.calls[3]).toMatchObject({ range: 'bytes=3-', url: 'https://ota.invalid/next' })
    })

    it.each(['http://ota.invalid', 'https://user:secret@ota.invalid', 'secret'])('rejects unsafe URL %s', async value => {
        const mock = script()
        await expect(downloadVerifiedOta(value, expected, mock)).rejects.toThrow(/HTTPS|URL/)
        expect(mock.calls).toHaveLength(0)
    })

    it.each(['//else.invalid/secret', 'http://ota.invalid', 'https://ota.invalid:1234'])('blocks redirect to %s', async location => {
        const mock = script(new Response(null, { status: 302, headers: { location } }))
        await expect(downloadVerifiedOta(url, expected, mock)).rejects.toThrow('same-origin HTTPS')
        expect(mock.calls).toHaveLength(1)
    })

    it.each(['bytes 0-5/6', 'bytes 2-5/7', 'bytes 2-6/6', 'bytes 2-1/6', 'bytes 2-5/*', 'garbage', ''])('rejects bad range %s', async range => {
        const mock = script(new Response('ab'), partial('cdef', range))
        await expect(downloadVerifiedOta(url, expected, mock)).rejects.toThrow('Content-Range')
        expect(mock.calls).toHaveLength(2)
    })

    it.each([
        [new Response('abcdefg'), 'too large'],
        [partial('abcdef', 'bytes 0-4/6'), 'too large'],
        [new Response('abcdef', { headers: { 'Content-Length': '7' } }), 'Content-Length'],
        [new Response('abcdef', { headers: { 'Content-Length': '4' } }), 'Content-Length'],
        [new Response('abcdef', { headers: { 'Content-Encoding': 'gzip' } }), 'encoding'],
        [new Response('abcdef', { headers: { 'Content-Range': 'bytes 0-5/6' } }), 'Content-Range'],
        [new Response('abcdeg'), 'SHA256'],
        [new Response(null), 'body'],
        [new Response('secret', { status: 416, statusText: 'secret' }), 'HTTP 416'],
    ] as const)('rejects malformed or corrupt transfers %#', async (response, message) => {
        const mock = script(response)
        await expect(downloadVerifiedOta(url, expected, mock)).rejects.toThrow(message)
        expect(mock.calls).toHaveLength(1)
    })

    it('validates metadata before allocation or network access', async () => {
        const mock = script()
        for (const size of [0, -1, NaN, 0.5, 2 ** 31]) {
            await expect(downloadVerifiedOta(url, { ...expected, size }, mock)).rejects.toThrow('size')
        }
        await expect(downloadVerifiedOta(url, { ...expected, sha256: 'secret' }, mock)).rejects.toThrow('SHA256')
        await expect(downloadVerifiedOta(url, expected, { ...mock, timeoutMs: Infinity })).rejects.toThrow('timeout')
        expect(mock.calls).toHaveLength(0)
    })

    it('aborts a stalled reader and resumes without waiting for cancellation', async () => {
        const mock = script(interrupt('ab', true), partial('cdef', 'bytes 2-5/6'))
        expect(await downloadVerifiedOta(url, expected, { ...mock, idleTimeoutMs: 40 })).toEqual(data('abcdef'))
        expect(mock.calls[0].signal?.aborted).toBe(true)
        expect(mock.calls[1].range).toBe('bytes=2-')
    })

    it('enforces a total deadline even when fetch ignores abort', async () => {
        const mock = script(() => new Promise<Response>(() => {}))
        await expect(downloadVerifiedOta(url, expected, { ...mock, timeoutMs: 30 })).rejects.toThrow('total timeout')
        expect(mock.calls).toHaveLength(1)
        expect(mock.calls[0].signal?.aborted).toBe(true)
    })

    it('bounds retries and hides transport errors containing signed URLs', async () => {
        const mock = script(...Array.from({ length: 10 }, () => async () => { throw new Error(url) }))
        await expect(downloadVerifiedOta(url, expected, mock)).rejects.toThrow(/^OTA network error$/)
        expect(mock.calls).toHaveLength(6)
    })

    it('requires a clean EOF even if all bytes arrived before disconnection', async () => {
        const mock = script(interrupt('abcdef'), new Response('abcdef'))
        expect(await downloadVerifiedOta(url, expected, mock)).toEqual(data('abcdef'))
        expect(mock.calls.map(c => c.range)).toEqual(['bytes=0-', 'bytes=0-'])
    })

    it('rejects a 206 without Content-Range', async () => {
        const mock = script(new Response('abcdef', { status: 206 }))
        await expect(downloadVerifiedOta(url, expected, mock)).rejects.toThrow('Content-Range')
    })

    it('never returns bytes from exhausted truncated transfers', async () => {
        const mock = script(...Array.from({ length: 6 }, () => new Response('abc')))
        await expect(downloadVerifiedOta(url, expected, mock)).rejects.toThrow('truncated')
    })

    it('rejects a bad low-speed or concurrency option before any request', async () => {
        const mock = script()
        await expect(downloadVerifiedOta(url, expected, { ...mock, minBytesPerSecond: 0 })).rejects.toThrow('speed')
        await expect(downloadVerifiedOta(url, expected, { ...mock, minBytesPerSecond: 1.5 })).rejects.toThrow('speed')
        await expect(downloadVerifiedOta(url, expected, { ...mock, concurrency: 0 })).rejects.toThrow('concurrency')
        await expect(downloadVerifiedOta(url, expected, { ...mock, concurrency: 9 })).rejects.toThrow('concurrency')
        await expect(downloadVerifiedOta(url, expected, { ...mock, firstByteTimeoutMs: Infinity })).rejects.toThrow('timeout')
        await expect(downloadVerifiedOta([], expected, mock)).rejects.toThrow('source')
        expect(mock.calls).toHaveLength(0)
    })
})

describe('downloadVerifiedOta multi-source racing', () => {
    const slow = 'https://slow.invalid/asset'
    const fast = 'https://fast.invalid/asset'
    const slowFirstByteMs = 900

    it('finishes at the fast source pace instead of waiting for a slow first byte', async () => {
        const raced = routedFetch({
            [slow]: () => new Response(streamOf([[data('abcdef'), slowFirstByteMs]])),
            [fast]: () => new Response(streamOf([[data('abcdef'), 0]])),
        })
        const racedStart = performance.now()
        expect(await downloadVerifiedOta([slow, fast], expected, { ...raced, idleTimeoutMs: 5_000, timeoutMs: 15_000 }))
            .toEqual(data('abcdef'))
        const racedMs = performance.now() - racedStart

        // Counterfactual: the same slow source alone must sit through its own
        // first-byte delay, which is what the raced download avoids.
        const alone = routedFetch({ [slow]: () => new Response(streamOf([[data('abcdef'), slowFirstByteMs]])) })
        const aloneStart = performance.now()
        expect(await downloadVerifiedOta(slow, expected, { ...alone, idleTimeoutMs: 5_000, timeoutMs: 15_000 }))
            .toEqual(data('abcdef'))
        const aloneMs = performance.now() - aloneStart

        // Quantified win: the race saves essentially the whole first-byte wait.
        expect(racedMs).toBeLessThan(aloneMs - 250)
        expect(raced.calls.map(c => c.url).sort()).toEqual([fast, slow])
        expect(raced.calls.find(c => c.url === slow)?.signal?.aborted).toBe(true)
    })

    it('prefers the first source when both answer immediately', async () => {
        const mirror = 'https://mirror.invalid/asset'
        const spare = 'https://spare.invalid/asset'
        const { fetch, calls } = routedFetch({
            [mirror]: () => partial('abcdef', 'bytes 0-5/6'),
            [spare]: () => partial('abcdef', 'bytes 0-5/6'),
        })
        expect(await downloadVerifiedOta([mirror, spare], expected, { fetch })).toEqual(data('abcdef'))
        expect(calls.find(c => c.url === spare)?.signal?.aborted).toBe(true)
        expect(calls.find(c => c.url === mirror)?.signal?.aborted).toBeFalsy()
    })

    it('switches away from a stalled source mid-stream and resumes by Range on the sibling', async () => {
        const stalled = 'https://stalled.invalid/asset'
        const { fetch, calls } = routedFetch({
            [stalled]: () => interrupt('abc', true),
            [fast]: ({ range }) => range === 'bytes=3-' ? partial('def', 'bytes 3-5/6') : interrupt('abc', true),
        })
        const started = performance.now()
        expect(await downloadVerifiedOta([stalled, fast], expected, { fetch, idleTimeoutMs: 150, timeoutMs: 2_000 }))
            .toEqual(data('abcdef'))
        const elapsed = performance.now() - started
        // The sibling served the remainder from the shared offset, not from zero.
        expect(calls.find(c => c.url === fast && c.range === 'bytes=3-')).toBeTruthy()
        // One idle window + probe overhead, bounded far below the deadline.
        expect(elapsed).toBeLessThan(1_000)

        // Counterfactual: the stalled source alone exhausts all six attempts and fails.
        const alone = routedFetch({ [stalled]: () => interrupt('abc', true) })
        await expect(downloadVerifiedOta(stalled, expected, { ...alone, idleTimeoutMs: 150, timeoutMs: 2_000 }))
            .rejects.toThrow(/idle timeout/)
        expect(alone.calls).toHaveLength(6)
    })

    it('sits a consistently fast-first-byte but stuck origin out of the next race', async () => {
        const stuck = 'https://fast-start.invalid/file'
        const { fetch, calls } = routedFetch({
            [stuck]: () => interrupt('abc', true),
            [fast]: async ({ range }) => {
                await new Promise(resolve => setTimeout(resolve, 35))
                return range === 'bytes=3-' ? partial('def', 'bytes 3-5/6') : interrupt('abc', true)
            },
        })
        expect(await downloadVerifiedOta([stuck, fast], expected, {fetch, idleTimeoutMs: 150, timeoutMs: 2000})).toEqual(data('abcdef'))
        expect(calls.filter(c => c.url === stuck)).toHaveLength(1)
    })

    it('abandons a low-throughput source instead of trickling to the deadline', async () => {
        const trickle = 'https://trickle.invalid/asset'
        const { fetch, calls } = routedFetch({
            [trickle]: () => new Response(streamOf([
                [data('a'), 0], [data('b'), 120], [data('c'), 120],
                [data('d'), 120], [data('e'), 120], [data('f'), 120],
            ])),
            [fast]: ({ range }) => range === 'bytes=3-' ? partial('def', 'bytes 3-5/6') : new Response(streamOf([[data('abcdef'), 0]])),
        })
        const started = performance.now()
        expect(await downloadVerifiedOta([trickle, fast], expected, {
            fetch, idleTimeoutMs: 5_000, timeoutMs: 15_000, minBytesPerSecond: 20, lowSpeedWindowMs: 150,
        })).toEqual(data('abcdef'))
        const elapsed = performance.now() - started
        // Trickling to completion would need >= 5 * 120ms after the first byte;
        // the low-speed rotation hands the remaining Range to the sibling instead.
        expect(elapsed).toBeLessThan(450)
        expect(calls.find(c => c.url === fast && c.range === 'bytes=3-')).toBeTruthy()
    })

    it('rotates to untouched sources after a failed attempt with bounded concurrency', async () => {
        const s1 = 'https://s1.invalid/asset'
        const s2 = 'https://s2.invalid/asset'
        const s3 = 'https://s3.invalid/asset'
        const { fetch, calls } = routedFetch({
            [s1]: () => { throw new Error('net') },
            [s2]: () => { throw new Error('net') },
            [s3]: () => partial('abcdef', 'bytes 0-5/6'),
        })
        expect(await downloadVerifiedOta([s1, s2, s3], expected, { fetch, concurrency: 2 })).toEqual(data('abcdef'))
        expect(calls.map(c => c.url)).toEqual([s1, s2, s2, s3])

        const failing = routedFetch(Object.fromEntries([s1, s2, s3].map(u => [u, () => { throw new Error('net') }])))
        await expect(downloadVerifiedOta([s1, s2, s3], expected, { ...failing, concurrency: 2, idleTimeoutMs: 50, timeoutMs: 400 }))
            .rejects.toThrow(/OTA network error/)
        // Six attempts, at most two probes in flight at a time.
        expect(failing.calls).toHaveLength(12)
    })

    it('follows cross-origin HTTPS redirects only for sources that opt in', async () => {
        const github = 'https://github.invalid/owner/repo/releases/download/v0.2.2/asset'
        const blob = 'https://objects.githubusercontent.invalid/asset?sig=1'
        const lenient = routedFetch({
            [github]: () => new Response(null, { status: 302, headers: { location: blob } }),
            [blob]: () => partial('abcdef', 'bytes 0-5/6'),
        })
        expect(await downloadVerifiedOta([{ url: github, httpsRedirects: true }], expected, lenient)).toEqual(data('abcdef'))
        expect(lenient.calls.map(c => new URL(c.url).host)).toEqual(['github.invalid', 'objects.githubusercontent.invalid'])

        const strict = routedFetch({
            [github]: () => new Response(null, { status: 302, headers: { location: blob } }),
        })
        await expect(downloadVerifiedOta([{ url: github, httpsRedirects: false }], expected, strict))
            .rejects.toThrow('same-origin HTTPS')
        expect(strict.calls).toHaveLength(1)
    })
})
