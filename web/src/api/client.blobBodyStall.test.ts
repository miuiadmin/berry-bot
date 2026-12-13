import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiClient, READ_REQUEST_TIMEOUT_MS } from './client'
import { EndpointPool } from '@/lib/endpointPool'

/**
 * The two blob readers tell the endpoint pool of a 5xx only once its body is read, because whether it is the hub's
 * own answer is in the body. What that must keep: a failed request is told once — also when the body never arrives
 * (the wait runs out while it is read), and when the body breaks off; everything that is not a 5xx is told as it
 * arrives, and its body is not read for the pool: a 4xx is answered at once, not after the read wait. An attachment
 * preview on a line that stalls would else wait out the whole read timeout for a 404 the hub has already sent.
 *
 * (Written by a reviewer who had not seen the fix, as the guard the fix's own tests lacked.)
 */

describe('ApiClient blob readers: a 5xx whose body does not arrive is told to the pool once', () => {
    afterEach(() => {
        vi.restoreAllMocks()
        vi.useRealTimers()
    })

    const readers: Array<[string, (api: ApiClient) => Promise<unknown>]> = [
        ['a generated image', (api) => api.getGeneratedImageBlob('session-1', 'img-1')],
        ['an attachment preview', (api) => api.fetchMessageAttachmentPreviewBlob('session-1', 'msg-1', 'att-1')],
    ]

    function poolOver(fetchSpy: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>): EndpointPool {
        return new EndpointPool({
            logicalHubOrigin: 'https://primary.hub.test',
            fallbackOrigins: ['https://backup.hub.test'],
            failoverThreshold: 3,
            fetchImpl: fetchSpy as unknown as typeof fetch
        })
    }

    function settled<T>(promise: Promise<T>): Promise<{ status: 'fulfilled' | 'rejected'; value?: T; reason?: unknown }> {
        return promise.then(
            (value) => ({ status: 'fulfilled' as const, value }),
            (reason: unknown) => ({ status: 'rejected' as const, reason }),
        )
    }

    // The status line came; the body is held on the line until the page gives the request up.
    const statusWithoutBody = (status: number) => vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
        const signal = init?.signal
        return new Response(new ReadableStream<Uint8Array>({
            start(controller) {
                signal?.addEventListener('abort', () => controller.error(signal.reason), { once: true })
            },
        }), { status, statusText: 'Service Unavailable' })
    })

    it.each(readers)('%s: 5xx, the body never comes — one failure for the pool, the page stays, and the caller gets ApiTimeoutError', async (_reader, read) => {
        vi.useFakeTimers()
        const fetchSpy = statusWithoutBody(503)
        const pool = poolOver(fetchSpy)
        try {
            const api = new ApiClient('test-token', { baseUrl: 'https://primary.hub.test', endpointPool: pool })
            const outcome = settled(read(api))
            await vi.advanceTimersByTimeAsync(READ_REQUEST_TIMEOUT_MS)
            expect(await outcome).toMatchObject({ status: 'rejected', reason: { name: 'ApiTimeoutError', timedOut: true } })
            for (let i = 0; i < 6; i++) await Promise.resolve()
            // Once: not zero (the 5xx was no longer told on arrival), not twice (told from the body and again as the error thrown for it).
            expect(pool.getConsecutiveFailures()).toBe(1)
            expect(pool.getActiveOrigin()).toBe('https://primary.hub.test')
            expect(fetchSpy.mock.calls.some(([input]) => String(input).startsWith('https://backup.hub.test'))).toBe(false)
        } finally {
            pool.dispose()
        }
    })

    it.each(readers)('%s: 5xx, the body breaks off — one failure for the pool, and the caller gets the reader’s ApiError(503)', async (_reader, read) => {
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new TextEncoder().encode('{"err'))
                controller.error(new TypeError('network error'))
            },
        }), { status: 503, statusText: 'Service Unavailable' }))
        const pool = poolOver(fetchSpy)
        try {
            const api = new ApiClient('test-token', { baseUrl: 'https://primary.hub.test', endpointPool: pool })
            const outcome = await read(api).then(() => 'fulfilled', (reason: unknown) => reason)
            expect(outcome).toMatchObject({ name: 'ApiError', status: 503 })
            for (let i = 0; i < 6; i++) await Promise.resolve()
            expect(pool.getConsecutiveFailures()).toBe(1)
            expect(pool.getActiveOrigin()).toBe('https://primary.hub.test')
        } finally {
            pool.dispose()
        }
    })

    it('an attachment preview the hub answers 404 is answered at once — its body is not read for the pool — and is no failure of the entry', async () => {
        vi.useFakeTimers()
        const fetchSpy = statusWithoutBody(404)
        const pool = poolOver(fetchSpy)
        try {
            const api = new ApiClient('test-token', { baseUrl: 'https://primary.hub.test', endpointPool: pool })
            // No timer is advanced: the answer must not wait for a body that does not come.
            const outcome = await api.fetchMessageAttachmentPreviewBlob('session-1', 'msg-1', 'att-1').then(() => 'fulfilled', (reason: unknown) => reason)
            expect(outcome).toMatchObject({ name: 'ApiError', status: 404, message: 'Failed to fetch attachment preview (404)' })
            for (let i = 0; i < 6; i++) await Promise.resolve()
            expect(pool.getConsecutiveFailures()).toBe(0)
        } finally {
            pool.dispose()
        }
    })
})
