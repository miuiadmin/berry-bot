import { createElement, type ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiClient, type ApiRequestInit } from './client'
import { HUB_CLOCK_HEADER } from '@/lib/hubClock'
import { queryKeys } from '@/lib/query-keys'
import { useSessions } from '@/hooks/queries/useSessions'
import type { SessionsResponse, SessionSummary } from '@/types/api'

/**
 * Conditional reads: the web pentest of the hub's `304`.
 *
 * `GET /api/sessions?jobStates=true` (and `/api/bootstrap`) answer `ETag` +
 * `X-Berry-Server-Time`, and a `304` to a matching `If-None-Match` carries no
 * body at all. That is worth having: the session list is the one read the page
 * polls every 5–15 s, and the hub skips serializing the whole projection when
 * the validator still matches (`hub/src/web/routes/sessions.ts`,
 * `sessionListEtagSource`).
 *
 * Four properties are load-bearing, and each has a test below:
 * 1. what goes out is the `ETag` of *this identity's* last answer on that exact
 *    path — never one another identity (jwt, or the `ns` claim in it) earned;
 * 2. a `304` is an answer, not a failure: it returns the previous body and
 *    throws nothing;
 * 3. the bytes a `304` is answered with are the ones the page holds *now*. SSE
 *    patches rows between polls, and the hub's validator cannot describe them —
 *    answering from the snapshot minted at the last `200` would put back a row
 *    SSE has already removed;
 * 4. the clock on the `304` header beats the `serverTime` inside the cached
 *    body. The header is this answer's clock; the cached body's field is the
 *    one from whenever that body was minted, and letting it win would freeze
 *    every `attachedJobLiveUntil` deadline on the page.
 */
describe('conditional reads', () => {
    /** Far from the mocked wall clock, so the device clock cannot pass for the hub's. */
    const HUB_NOW = 1_700_000_000_000
    const LIST_PATH = '/api/sessions?view=slim&jobStates=true'

    let originalFetch: typeof globalThis.fetch
    let fetchMock: ReturnType<typeof vi.fn>
    let monotonic: number
    let wall: number

    beforeEach(() => {
        originalFetch = globalThis.fetch
        fetchMock = vi.fn()
        globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch
        monotonic = 1_000
        wall = 5_000
        vi.spyOn(performance, 'now').mockImplementation(() => monotonic)
        vi.spyOn(Date, 'now').mockImplementation(() => wall)
    })

    afterEach(() => {
        cleanup()
        globalThis.fetch = originalFetch
        vi.restoreAllMocks()
    })

    function answer(status: number, body?: unknown, headers: Record<string, string> = {}): Response {
        return new Response(body === undefined ? null : JSON.stringify(body), { status, headers })
    }

    function clockHeader(epoch: number): Record<string, string> {
        return { [HUB_CLOCK_HEADER]: String(epoch) }
    }

    /** A token shaped like the hub's: the `ns` claim is the tenant half of the identity. */
    function jwt(ns: string, id: string): string {
        const payload = globalThis
            .btoa(JSON.stringify({ ns, id }))
            .replace(/=+$/, '')
            .replace(/\+/g, '-')
            .replace(/\//g, '_')
        return `header.${payload}.signature`
    }

    /** `request` is the private single fetch wrapper; tests reach it by name (as `client.hubClockHeader.test.ts` does). */
    function requestOf(api: ApiClient) {
        const surface = api as unknown as {
            request: <T>(path: string, init?: ApiRequestInit) => Promise<T>
        }
        return <T>(path: string, init?: ApiRequestInit): Promise<T> => surface.request<T>(path, init)
    }

    function sentHeaders(call: number): Headers {
        const init = fetchMock.mock.calls[call]?.[1] as { headers?: HeadersInit } | undefined
        return new Headers(init?.headers)
    }

    const rows = (ids: string[]): SessionsResponse => ({
        sessions: ids.map((id) => ({ id })) as unknown as SessionSummary[]
    })

    describe('what goes out, and what comes back', () => {
        it('sends this identity\'s last ETag, and answers the 304 with the bytes the caller already holds', async () => {
            const api = new ApiClient('')
            const first = rows(['a', 'b'])
            fetchMock.mockResolvedValueOnce(answer(200, first, { ETag: 'W/"list-1"', ...clockHeader(HUB_NOW) }))

            const read = requestOf(api)
            const loaded = await read<SessionsResponse>(LIST_PATH, { onNotModified: () => undefined })
            expect(loaded).toEqual(first)
            // Nothing was known before this answer, so nothing was asked.
            expect(sentHeaders(0).get('if-none-match')).toBeNull()

            // The page holds those rows; the hub says they are still current.
            const held = rows(['a', 'b'])
            fetchMock.mockResolvedValueOnce(answer(304, undefined, { ETag: 'W/"list-1"', ...clockHeader(HUB_NOW) }))
            const second = await read<SessionsResponse>(LIST_PATH, { onNotModified: () => held })

            // The validator is the one this client was given, not a guess.
            expect(sentHeaders(1).get('if-none-match')).toBe('W/"list-1"')
            // A 304 resolves — it is the answer the caller asked for, and it carries the caller's own rows.
            expect(second).toBe(held)
        })

        it('answers a 304 from the remembered body when the caller no longer holds one', async () => {
            const api = new ApiClient('')
            const remembered = rows(['a', 'b'])
            fetchMock.mockResolvedValueOnce(answer(200, remembered, { ETag: 'W/"list-1"' }))
            const read = requestOf(api)
            await read<SessionsResponse>(LIST_PATH, { onNotModified: () => undefined })

            // The cache was cleared under the request: the caller has nothing to produce, so the bytes this
            // client saw are the only honest answer — better than dropping every row on the floor.
            fetchMock.mockResolvedValueOnce(answer(304, undefined, { ETag: 'W/"list-1"' }))
            await expect(read<SessionsResponse>(LIST_PATH, { onNotModified: () => undefined }))
                .resolves.toEqual(remembered)
        })

        it('gives a caller that said nothing about a 304 a plain unconditional read', async () => {
            const api = new ApiClient('')
            const first = rows(['a'])
            fetchMock.mockResolvedValueOnce(answer(200, first, { ETag: 'W/"list-1"' }))
            // A caller that cannot produce bytes on a 304 (`GET /api/sessions/:id` and friends are ETag'd too)
            // must never be handed one: their read would come back `undefined` and break at the call site.
            await api.getSessions()
            expect(sentHeaders(0).get('if-none-match')).toBeNull()

            fetchMock.mockResolvedValueOnce(answer(200, first, { ETag: 'W/"list-1"' }))
            await api.getSessions()
            expect(sentHeaders(1).get('if-none-match')).toBeNull()
        })

        it('forgets the validator when an answer carries none', async () => {
            const api = new ApiClient('')
            fetchMock.mockResolvedValueOnce(answer(200, rows(['a']), { ETag: 'W/"list-1"' }))
            const read = requestOf(api)
            await read<SessionsResponse>(LIST_PATH, { onNotModified: () => undefined })

            // A hub (or a proxy) that stopped sending validators must not leave the old one in place: the next
            // conditional read would present a validator nothing vouches for.
            fetchMock.mockResolvedValueOnce(answer(200, rows(['a', 'b'])))
            await read<SessionsResponse>(LIST_PATH, { onNotModified: () => undefined })

            fetchMock.mockResolvedValueOnce(answer(200, rows(['a', 'b'])))
            await read<SessionsResponse>(LIST_PATH, { onNotModified: () => undefined })
            expect(sentHeaders(2).get('if-none-match')).toBeNull()
        })
    })

    describe('the validator belongs to an identity', () => {
        it('drops it when the jwt changes, even for the same tenant', async () => {
            let token = jwt('acme', 'session-1')
            const api = new ApiClient(token, { getToken: () => token })
            const read = requestOf(api)

            fetchMock.mockResolvedValueOnce(answer(200, rows(['a']), { ETag: 'W/"acme-1"' }))
            await read<SessionsResponse>(LIST_PATH, { onNotModified: () => undefined })

            // A refresh that rotates the token is a different identity: A's validator must not be presented as B.
            token = jwt('acme', 'session-2')
            fetchMock.mockResolvedValueOnce(answer(200, rows(['a']), { ETag: 'W/"acme-2"' }))
            await read<SessionsResponse>(LIST_PATH, { onNotModified: () => undefined })
            expect(sentHeaders(1).get('if-none-match')).toBeNull()

            // …and what the old identity held is gone, not merely skipped: going back to it re-reads in full.
            token = jwt('acme', 'session-1')
            fetchMock.mockResolvedValueOnce(answer(200, rows(['a']), { ETag: 'W/"acme-1"' }))
            await read<SessionsResponse>(LIST_PATH, { onNotModified: () => undefined })
            expect(sentHeaders(2).get('if-none-match')).toBeNull()
        })

        it('drops it when the namespace in the jwt changes', async () => {
            let token = jwt('acme', 'session-1')
            const api = new ApiClient(token, { getToken: () => token })
            const read = requestOf(api)

            fetchMock.mockResolvedValueOnce(answer(200, rows(['a']), { ETag: 'W/"acme-1"' }))
            await read<SessionsResponse>(LIST_PATH, { onNotModified: () => undefined })

            // Same hub, same browser, a different tenant: the rows behind that validator are not this caller's.
            token = jwt('beta', 'session-1')
            fetchMock.mockResolvedValueOnce(answer(200, rows(['z']), { ETag: 'W/"beta-1"' }))
            await read<SessionsResponse>(LIST_PATH, { onNotModified: () => undefined })
            expect(sentHeaders(1).get('if-none-match')).toBeNull()

            // The entry earned as `beta` is presented only as `beta`.
            fetchMock.mockResolvedValueOnce(answer(304, undefined, { ETag: 'W/"beta-1"' }))
            await expect(read<SessionsResponse>(LIST_PATH, { onNotModified: () => rows(['z']) }))
                .resolves.toEqual(rows(['z']))
            expect(sentHeaders(2).get('if-none-match')).toBe('W/"beta-1"')
        })

        it('does not answer a 304 that a request started under another identity', async () => {
            let token = jwt('acme', 'session-1')
            const api = new ApiClient(token, { getToken: () => token })
            const read = requestOf(api)

            fetchMock.mockResolvedValueOnce(answer(200, rows(['a']), { ETag: 'W/"acme-1"' }))
            await read<SessionsResponse>(LIST_PATH, { onNotModified: () => undefined })

            // A poll goes out as `acme`, and while it is in flight the page refreshes its token.
            const pending: Array<(value: Response) => void> = []
            fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { pending.push(resolve) }))
            const inFlight = read<SessionsResponse>(LIST_PATH, { onNotModified: () => undefined })

            token = jwt('beta', 'session-1')
            fetchMock.mockResolvedValueOnce(answer(200, rows(['z']), { ETag: 'W/"beta-1"' }))
            await read<SessionsResponse>(LIST_PATH, { onNotModified: () => undefined })

            // The `acme` answer lands late, and the caller has no bytes of its own left. The remembered body is
            // now `beta`'s: handing it over would show one tenant's rows to another, so there is nothing honest
            // to answer with — and `undefined` is what the caller gets.
            pending[0]?.(answer(304, undefined, { ETag: 'W/"acme-1"' }))
            await expect(inFlight).resolves.toBeUndefined()
        })
    })

    describe('the clock a 304 carries', () => {
        it('wins over the serverTime in the cached body', async () => {
            const api = new ApiClient('')
            const read = requestOf(api)
            fetchMock.mockResolvedValueOnce(
                answer(200, { sessions: [], serverTime: HUB_NOW - 900_000 }, { ETag: 'W/"list-1"' })
            )
            await read<SessionsResponse>(LIST_PATH, { onNotModified: () => undefined })

            // The body the caller holds was minted 15 minutes ago; the 304 carries the hub's clock *now*. The
            // header is the answer's own instant — sampling the cached field instead (same reservation order, so
            // `HubClock.observe` would take it) would move the page's hub clock fifteen minutes into the past and
            // freeze every `attachedJobLiveUntil` measured on it.
            const stale = { sessions: [], serverTime: HUB_NOW - 900_000 } as SessionsResponse
            fetchMock.mockResolvedValueOnce(answer(304, undefined, { ETag: 'W/"list-1"', ...clockHeader(HUB_NOW) }))
            await read<SessionsResponse>(LIST_PATH, { onNotModified: () => stale })

            expect(api.hubClock.now()).toBe(HUB_NOW)
            monotonic += 3_000
            // …and it ages from that instant, on measured time.
            expect(api.hubClock.now()).toBe(HUB_NOW + 3_000)
        })
    })

    describe('after SSE has patched the rows', () => {
        it('answers the next 304 with the patched rows, not the ones the validator was minted on', async () => {
            const api = new ApiClient('')
            const read = requestOf(api)
            const minted = rows(['a', 'b'])
            fetchMock.mockResolvedValueOnce(answer(200, minted, { ETag: 'W/"list-1"' }))
            await read<SessionsResponse>(LIST_PATH, { onNotModified: () => undefined })

            // SSE archived `b`: the page holds `a` alone, while the hub's projection (and therefore its
            // validator) still describes both rows as unchanged.
            const patched = rows(['a'])
            fetchMock.mockResolvedValueOnce(answer(304, undefined, { ETag: 'W/"list-1"' }))
            await expect(read<SessionsResponse>(LIST_PATH, { onNotModified: () => patched }))
                .resolves.toBe(patched)

            // The remembered body follows the patched bytes: a later 304 that has to fall back must not reach
            // past them to the rows this client saw before the patch.
            fetchMock.mockResolvedValueOnce(answer(304, undefined, { ETag: 'W/"list-1"' }))
            await expect(read<SessionsResponse>(LIST_PATH, { onNotModified: () => undefined }))
                .resolves.toEqual(patched)
        })

        it('keeps the list the page has when the poll behind the patch comes back 304 (useSessions)', async () => {
            const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
            const api = new ApiClient('token')
            const first = { sessions: [row('a'), row('b')] }
            const etag = 'W/"list-1"'
            fetchMock.mockResolvedValueOnce(answer(200, first, { ETag: etag, ...clockHeader(HUB_NOW) }))

            const wrapper = ({ children }: { children: ReactNode }) =>
                createElement(QueryClientProvider, { client }, children)
            const { result } = renderHook(() => useSessions(api, { enabled: false }), { wrapper })

            await act(async () => {
                await result.current.refetch()
            })
            expect(client.getQueryData<SessionsResponse>(queryKeys.sessions)?.sessions.map((s) => s.id)).toEqual(['a', 'b'])
            expect(sentHeaders(0).get('if-none-match')).toBeNull()

            // SSE removes `b` between polls — the classic case where the validator and the page disagree.
            await act(async () => {
                client.setQueryData<SessionsResponse>(queryKeys.sessions, (prev) =>
                    prev ? { ...prev, sessions: prev.sessions.filter((s) => s.id !== 'b') } : prev
                )
            })
            expect(client.getQueryData<SessionsResponse>(queryKeys.sessions)?.sessions.map((s) => s.id)).toEqual(['a'])

            fetchMock.mockResolvedValueOnce(answer(304, undefined, { ETag: etag, ...clockHeader(HUB_NOW) }))
            await act(async () => {
                await result.current.refetch()
            })

            // The poll did go out conditional…
            expect(sentHeaders(1).get('if-none-match')).toBe(etag)
            // …and the 304 put nothing back: `b` stays removed, and the query stays loaded (no error state).
            expect(client.getQueryData<SessionsResponse>(queryKeys.sessions)?.sessions.map((s) => s.id)).toEqual(['a'])
            expect(result.current.sessions.map((s) => s.id)).toEqual(['a'])
            expect(result.current.error).toBeNull()
        })
    })
})

function row(id: string): SessionSummary {
    return {
        id, createdAt: 1, lastUserMessageAt: 1, updatedAt: 1,
        active: false, thinking: false, activeAt: 0, metadata: null,
        metadataVersion: 0, agentStateVersion: 0, todosUpdatedAt: 0,
        todoProgress: null, pendingRequestsCount: 0, pendingRequestKinds: [], pendingRequests: [],
        backgroundTaskCount: 0, futureScheduledMessageCount: 0, nextScheduledAt: null,
        activeTaskCount: 0, nextTaskRunAt: null,
        attachedJob: null, attachedJobUpdatedAt: 0,
        model: null, effort: null
    }
}
