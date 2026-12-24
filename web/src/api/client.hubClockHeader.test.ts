import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiClient, type ApiRequestInit } from './client'
import { HUB_CLOCK_HEADER } from '@/lib/hubClock'

/**
 * The hub's clock on the wire: `X-Berry-Server-Time`.
 *
 * `GET /sessions`, `GET /bootstrap` and both content-search shapes are answers
 * to *conditional* requests, and a `304` has no body — so `serverTime`, the field
 * the payload carries for the same purpose, is missing on exactly the answers a
 * polling client gets most often. The hub therefore emits the clock as a header
 * on the `200` **and** the `304`, and this wrapper is the one place every answer
 * is read (`web/src/api/client.ts`, `request`).
 *
 * Three properties are load-bearing and each has a test below:
 * 1. a `304`'s header is adopted — otherwise the page keeps ageing the hub's job
 *    verdicts from the last full body it saw, and a `live` meter whose deadline
 *    has passed keeps reading `live` for as long as the hub keeps answering `304`;
 * 2. a header from an older in-flight read is dropped — the sample is ordered by
 *    request start, so a late answer cannot move the hub's clock *back*;
 * 3. an answer without a readable header is not a sample at all — never `0`,
 *    never the device's clock pretending to be the hub's.
 */
describe('the hub clock in X-Berry-Server-Time', () => {
    /** An instant far from the mocked wall clock, so the device clock cannot pass for the hub's. */
    const HUB_NOW = 1_700_000_000_000

    let originalFetch: typeof globalThis.fetch
    let fetchMock: ReturnType<typeof vi.fn>
    let monotonic: number
    let wall: number

    beforeEach(() => {
        originalFetch = globalThis.fetch
        fetchMock = vi.fn()
        globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch
        // The sample pairs the hub's instant with the device's *monotonic* reading. Both are
        // pinned so `HubClock.now()` answers with a number this test can name.
        monotonic = 1_000
        wall = 5_000
        vi.spyOn(performance, 'now').mockImplementation(() => monotonic)
        vi.spyOn(Date, 'now').mockImplementation(() => wall)
    })

    afterEach(() => {
        globalThis.fetch = originalFetch
        vi.restoreAllMocks()
    })

    function answer(status: number, body?: unknown, headers: Record<string, string> = {}): Response {
        return new Response(body === undefined ? null : JSON.stringify(body), { status, headers })
    }

    function clockHeader(epoch: number): Record<string, string> {
        return { [HUB_CLOCK_HEADER]: String(epoch) }
    }

    /** `request` is the private single fetch wrapper; tests reach it by name (as `client.reconcile.test.ts` does). */
    function requestOf(api: ApiClient) {
        const surface = api as unknown as { request: <T>(path: string, init?: ApiRequestInit) => Promise<T> }
        return <T>(path: string, init?: ApiRequestInit): Promise<T> => surface.request<T>(path, init)
    }

    it('takes the clock a 304 carries, which is the only clock a bodyless answer has', async () => {
        const api = new ApiClient('')
        // What the caller already holds: the body of the `200` this `304` says is still current.
        const cached = { sessions: [], serverTime: HUB_NOW - 600_000 }
        fetchMock.mockResolvedValueOnce(answer(304, undefined, clockHeader(HUB_NOW)))

        const returned = await requestOf(api)<typeof cached>('/api/sessions?jobStates=true', {
            headers: { 'If-None-Match': 'W/"list-1"' },
            onNotModified: () => cached
        })

        // A `304` is the answer the caller asked for, not a failure: no throw, and the bytes it holds are its own.
        expect(returned).toBe(cached)
        const sent = new Headers(fetchMock.mock.calls[0]?.[1]?.headers as HeadersInit)
        expect(sent.get('if-none-match')).toBe('W/"list-1"')

        // The sample is this answer's own clock — not the wall clock, and not the stale `serverTime` in the cached body.
        expect(api.hubClock.now()).toBe(HUB_NOW)
        // …and it ages on measured time, from the instant the answer was read.
        monotonic += 2_000
        expect(api.hubClock.now()).toBe(HUB_NOW + 2_000)
    })

    it('answers a 304 without a cached copy by giving the caller nothing, never an error', async () => {
        const api = new ApiClient('')
        fetchMock.mockResolvedValueOnce(answer(304, undefined, clockHeader(HUB_NOW)))

        await expect(requestOf(api)('/api/sessions', { headers: { 'If-None-Match': 'W/"list-1"' } }))
            .resolves.toBeUndefined()
        // The clock still arrives with it: the answer carried one and the page is not asked to parse a body to keep it.
        expect(api.hubClock.now()).toBe(HUB_NOW)
    })

    it('drops a header that belongs to an older in-flight read', async () => {
        const api = new ApiClient('')
        const pending: Array<(value: Response) => void> = []
        fetchMock.mockImplementation(() => new Promise<Response>(resolve => { pending.push(resolve) }))

        // Two reads overlap: `older` started first, `newer` second, and the hub answers the newer one first.
        const older = api.getSessions()
        const newer = api.getSessions()
        expect(pending).toHaveLength(2)

        pending[1]?.(answer(200, { sessions: [], serverTime: HUB_NOW + 5_000 }, clockHeader(HUB_NOW + 5_000)))
        await newer
        expect(api.hubClock.now()).toBe(HUB_NOW + 5_000)

        // The slow answer lands with an instant the hub has already moved past. Sampling it would put the page's
        // clock 5 seconds into the past — a verdict that expired in that window would read `live` again.
        pending[0]?.(answer(200, { sessions: [], serverTime: HUB_NOW }, clockHeader(HUB_NOW)))
        await older
        expect(api.hubClock.now()).toBe(HUB_NOW + 5_000)
    })

    it('takes no sample from an answer whose header is missing or unreadable', async () => {
        const api = new ApiClient('')
        // No header, and no `serverTime` in the body: nothing on this answer says what time it is on the hub.
        fetchMock.mockResolvedValueOnce(answer(200, { sessions: [] }))
        await api.getSessions()
        expect(api.hubClock.now()).toBe(wall)

        for (const unreadable of ['', '   ', 'soon', '1e3', '-1', '0', '1.5', 'NaN']) {
            fetchMock.mockResolvedValueOnce(answer(200, { sessions: [] }, { [HUB_CLOCK_HEADER]: unreadable }))
            await api.getSessions()
            // The device's wall clock — the documented fallback — and never a sample of `0` or a broken instant.
            expect(api.hubClock.now()).toBe(wall)
        }
    })

    it('prefers the header to the body, and still reads the body from a hub that sends no header', async () => {
        const api = new ApiClient('')
        // Both clocks on one answer: the header is the one the `304` will also carry, so it is the one kept.
        fetchMock.mockResolvedValueOnce(
            answer(200, { sessions: [], serverTime: HUB_NOW - 60_000 }, clockHeader(HUB_NOW))
        )
        await api.getSessions()
        expect(api.hubClock.now()).toBe(HUB_NOW)

        // A hub older than the header answers the clock in the body only — that read is why `HubClock` has a fallback.
        const legacy = new ApiClient('')
        fetchMock.mockResolvedValueOnce(answer(200, { sessions: [], serverTime: HUB_NOW }))
        await legacy.getSessions()
        expect(legacy.hubClock.now()).toBe(HUB_NOW)
    })
})
