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
})
