import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiClient, PREFETCHED_PAGE_TTL_MS } from './client'
import {
    RECONCILE_MAX_IDS,
    RECONCILE_MIN_LABELLED_ROWS,
    isReconcileManifestQuery,
    markReconcilePage,
    reconcileManifestQuery,
    resetReconcilePageForTests,
    rowsToFetch
} from './reconcilePage'
import type { MessagesResponse } from '@/types/api'

function row(id: string, text: string, rowHash?: string) {
    return { id, seq: 1, localId: null, content: { role: 'user', content: { type: 'text', text } }, createdAt: 1000, ...(rowHash ? { rowHash } : {}) }
}

function page(overrides: Partial<MessagesResponse['page']> = {}): MessagesResponse['page'] {
    return {
        direction: 'latest',
        limit: 200,
        epoch: 3,
        reset: false,
        nextBeforeSeq: 7,
        nextBeforeAt: 900,
        nextAfterSeq: null,
        nextAfterAt: null,
        snapshotHeadSeq: 12,
        snapshotHeadAt: 1500,
        hasMore: true,
        ...overrides
    }
}

function body(messages: unknown[], pageOverride: Partial<MessagesResponse['page']> = {}): MessagesResponse {
    return { messages: messages as MessagesResponse['messages'], page: page(pageOverride) }
}

const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 })

function queryOf(url: string): URLSearchParams {
    return new URL(url, 'https://hub.example').searchParams
}

/** A window holding the given rows plus enough labelled filler to be worth a manifest. */
function window(rows: Array<[string, string | undefined]>): Map<string, string | undefined> {
    return new Map([
        ...Array.from({ length: RECONCILE_MIN_LABELLED_ROWS }, (_, i) => [`filler-${i}`, `f${`${i}`.padStart(11, '0')}`] as [string, string]),
        ...rows
    ])
}

describe('ApiClient gap-recovery reconcile', () => {
    let originalFetch: typeof globalThis.fetch
    let fetchMock: ReturnType<typeof vi.fn>
    const urls = () => fetchMock.mock.calls.map((call) => String(call[0]))

    beforeEach(() => {
        originalFetch = globalThis.fetch
        fetchMock = vi.fn()
        globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch
        resetReconcilePageForTests()
    })

    afterEach(() => {
        globalThis.fetch = originalFetch
        resetReconcilePageForTests()
    })

    describe('negotiated timeline tail', () => {
        const a = row('a', 'a', 'aaaaaaaaaaaa')
        const b = row('b', 'b', 'bbbbbbbbbbbb')
        const manifest = [{ id: 'a', hash: 'aaaaaaaaaaaa' }]
        const known = new Map([['a', 'aaaaaaaaaaaa']])
        const bootstrap = { clientCapabilities: { timelineRead: 1 } }
        const replace = {
            contract: 1, sessionId: 's', projection: 'messages.v1', result: 'replace', next: 'one',
            ...body([a], { rowHashes: manifest })
        }
        const unchanged = { ...replace, result: 'unchanged', base: 'one', next: 'two', messages: [] }
        const query = '/api/sessions/s/timeline/query'
        const whole = '/api/sessions/s/messages?limit=200&withRowHashes=1'
        const request = (index: number) => JSON.parse(fetchMock.mock.calls[index][1].body)
        const reconcile = (api: ApiClient, rows = known, seenEpoch = 3, id = 's') => {
            markReconcilePage(id, { epoch: 3, rows, seenEpoch })
            return api.getMessages(id, { limit: 200 })
        }
        async function enabled(api = new ApiClient('token')) {
            fetchMock.mockResolvedValueOnce(json(bootstrap))
            await api.getBootstrap()
            return api
        }
        async function seeded(api = new ApiClient('token')) {
            await enabled(api)
            fetchMock.mockResolvedValueOnce(json(replace))
            expect(await reconcile(api, new Map())).toEqual(body([a]))
            return api
        }

        it('negotiates without changing bootstrap, skips manifest, and translates all four results', async () => {
            const api = await seeded()
            api.prefetchReconcileManifest('s', 3)
            expect(urls()).toEqual(['/api/bootstrap?jobStates=true', query])
            expect(fetchMock.mock.calls[1][1].method).toBe('POST')
            expect(request(1)).toEqual({ contract: 1, intent: { kind: 'tail', limit: 200 }, projection: 'messages.v1' })
            const patch = { ...unchanged, result: 'patch', base: 'two', next: 'three', ...body([b], {
                rowHashes: [...manifest, { id: 'b', hash: 'bbbbbbbbbbbb' }]
            }) }
            fetchMock.mockResolvedValueOnce(json({ ...unchanged, stamp: 'a'.repeat(32) }))
                .mockResolvedValueOnce(json(patch))
                .mockResolvedValueOnce(json({ ...replace, result: 'reset', base: 'three', next: 'four',
                    page: { ...replace.page, epoch: 4, reset: true } }))
                .mockResolvedValueOnce(json({ ...unchanged, base: 'four', page: { ...replace.page, epoch: 4 } }))
            expect(await reconcile(api)).toEqual(body([], { rowHashes: manifest }))
            expect(await reconcile(api)).toEqual({ page: patch.page, messages: [b] })
            expect(await reconcile(api)).toEqual(body([a], { epoch: 4, reset: true }))
            await reconcile(api)
            expect([2, 3, 4, 5].map(i => request(i).base)).toEqual(['one', 'two', 'three', 'four'])
        })

        it.each([
            ['stamp', { ...unchanged, stamp: 'A'.repeat(32) }],
            ['contract', { ...unchanged, contract: 2 }],
            ['session', { ...unchanged, sessionId: 'other' }],
            ['projection', { ...unchanged, projection: 'messages.preview.v1' }],
            ['limit', { ...unchanged, page: { ...replace.page, limit: 20 } }],
            ['base', { ...unchanged, base: 'other' }],
            ['next', { ...unchanged, next: '' }],
            ['uncovered', { ...unchanged, page: page({ rowHashes: [{ id: 'b', hash: 'bbbbbbbbbbbb' }] }) }],
            ['bad patch', { ...unchanged, result: 'patch', messages: [{ ...a, rowHash: 'bad' }] }],
            ['partial replace', { ...unchanged, result: 'replace' }],
            ['partial reset', { ...unchanged, result: 'reset', page: { ...replace.page, reset: true } }]
        ])('takes exactly one fresh GET for invalid %s and forgets the base', async (_, invalid) => {
            const api = await seeded()
            fetchMock.mockResolvedValueOnce(json(body([]))).mockResolvedValueOnce(json(invalid))
                .mockResolvedValueOnce(json(body([b]))).mockResolvedValueOnce(json(replace))
            api.prefetchMessages('s', { limit: 200 })
            expect(await reconcile(api)).toEqual(body([b]))
            await reconcile(api)
            expect(urls().slice(2)).toEqual([whole, query, whole, query])
            expect(request(5)).not.toHaveProperty('base')
        })

        const pair = [...manifest, { id: 'b', hash: 'bbbbbbbbbbbb' }]
        const newer = [{ id: 'a', hash: 'ffffffffffff' }, pair[1]!]
        it.each([
            ['unchanged', 3, [...pair].reverse()],
            ['unchanged', 3, manifest],
            ['unchanged', 3, newer],
            ['unchanged', 4, pair],
            ['patch', 4, pair],
            ['patch', 3, newer],
            ['patch', 3, [...pair, { id: 'c', hash: 'cccccccccccc' }]]
        ] as const)('rejects %s inconsistent with prior even if locally covered: epoch %i %j', async (result, epoch, rows) => {
            const api = await enabled()
            fetchMock.mockResolvedValueOnce(json({ ...replace, ...body([a, b], { rowHashes: pair }) }))
                .mockResolvedValueOnce(json({ ...unchanged, result, page: page({ epoch, rowHashes: [...rows] }) }))
                .mockResolvedValueOnce(json(body([b])))
            await reconcile(api)
            const local = new Map(rows.map(({ id, hash }) => [id, hash]))
            expect(await reconcile(api, local)).toEqual(body([b]))
            expect(urls().slice(1)).toEqual([query, query, whole])
        })

        it('advances the ordered baseline after a validated patch independently of the returned page', async () => {
            const api = await seeded()
            fetchMock.mockResolvedValueOnce(json({ ...unchanged, result: 'patch', ...body([b], { rowHashes: pair }) }))
                .mockResolvedValueOnce(json({ ...unchanged, base: 'two', next: 'three', page: page({ rowHashes: pair }) }))
            const patched = await reconcile(api)
            patched.page.rowHashes?.reverse()
            const local = new Map(pair.map(({ id, hash }) => [id, hash]))
            expect(await reconcile(api, local)).toEqual(body([], { rowHashes: pair }))
            expect(urls().slice(1)).toEqual([query, query, query])
        })

        it('checks the current window rather than assuming cached rows, and rejects old epochs', async () => {
            const api = await seeded()
            for (const [rows, epoch] of [[new Map<string, string>(), 3], [known, 4]] as const) {
                fetchMock.mockResolvedValueOnce(json(epoch === 3 ? unchanged : replace))
                    .mockResolvedValueOnce(json(body([b], { epoch })))
                expect(await reconcile(api, rows, epoch)).toEqual(body([b], { epoch }))
            }
            expect(urls().slice(2)).toEqual([query, whole, query, whole])
        })

        it('does not share tokens across sessions or after expiry', async () => {
            const api = await seeded()
            fetchMock.mockResolvedValueOnce(json({ ...replace, sessionId: 'x/y' })).mockResolvedValueOnce(json(replace))
            await reconcile(api, known, 3, 'x/y')
            expect(urls()[2]).toBe('/api/sessions/x%2Fy/timeline/query')
            expect(request(2)).not.toHaveProperty('base')
            const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_000)
            try {
                await reconcile(api)
                expect(request(3)).not.toHaveProperty('base')
            } finally { clock.mockRestore() }
        })

        it('binds negotiation to client, credential and transport; revokes on omitted capability', async () => {
            let token = 'token'
            let origin = 'https://one.test'
            const api = await seeded(new ApiClient(token, { getToken: () => token, getTransportOrigin: () => origin }))
            const legacy = async (client: ApiClient) => {
                fetchMock.mockResolvedValueOnce(json(body([])))
                await reconcile(client)
                expect(urls().at(-1)).toContain(whole)
            }
            await legacy(new ApiClient(token))
            token = 'other'
            await legacy(api)
            await enabled(api)
            origin = 'https://two.test'
            await legacy(api)
            await enabled(api)
            fetchMock.mockResolvedValueOnce(json({}))
            await api.getBootstrap()
            await legacy(api)
            await legacy(await enabled(new ApiClient('')))
        })

        it('prevents an older query from overwriting a newer base', async () => {
            const api = await seeded()
            let finish!: (response: Response) => void
            fetchMock.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve }))
                .mockResolvedValueOnce(json(unchanged))
                .mockResolvedValueOnce(json({ ...unchanged, base: 'two', next: 'three' }))
            const old = reconcile(api)
            await reconcile(api)
            finish(json({ ...unchanged, next: 'stale' }))
            await expect(old).rejects.toThrow('superseded')
            await reconcile(api)
            expect(request(4).base).toBe('two')
        })

        it('ignores a late bootstrap that predates a newer missing capability', async () => {
            const api = new ApiClient('token')
            let finish!: (response: Response) => void
            fetchMock.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve }))
                .mockResolvedValueOnce(json({})).mockResolvedValueOnce(json(body([])))
            const old = api.getBootstrap()
            await api.getBootstrap()
            finish(json(bootstrap))
            await old
            await reconcile(api)
            expect(urls().slice(2)).toEqual([whole])
        })

        it('does not replay a timeline base on a 401 credential rotation', async () => {
            const api = await seeded(new ApiClient('token', { onUnauthorized: async () => 'rotated' }))
            fetchMock.mockResolvedValueOnce(new Response('{}', { status: 401 }))
            await expect(reconcile(api)).rejects.toThrow('scope changed')
            expect(urls().slice(2)).toEqual([query])
            fetchMock.mockResolvedValueOnce(json(body([])))
            await reconcile(api)
            expect(urls().at(-1)).toBe(whole)
        })

        it('expires a pending read-only POST after OS sleep without issuing a second request', async () => {
            const api = await seeded()
            const visibility = vi.spyOn(document, 'visibilityState', 'get')
            const time = vi.spyOn(Date, 'now')
            try {
                const start = Date.now()
                fetchMock.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
                    init.signal.addEventListener('abort', () => reject(init.signal.reason))
                }))
                const pending = reconcile(api)
                visibility.mockReturnValue('hidden')
                document.dispatchEvent(new Event('visibilitychange'))
                time.mockReturnValue(start + 600_000)
                visibility.mockReturnValue('visible')
                document.dispatchEvent(new Event('visibilitychange'))
                await expect(pending).rejects.toMatchObject({ timedOut: true })
                expect(urls().slice(2)).toEqual([query])
            } finally {
                time.mockRestore()
                visibility.mockRestore()
            }
        })

        it('does not retry a failed fallback after a non-JSON reply', async () => {
            const api = await seeded()
            fetchMock.mockResolvedValueOnce(new Response('not JSON')).mockRejectedValueOnce(new Error('failed GET'))
            await expect(reconcile(api)).rejects.toThrow('failed GET')
            expect(urls().slice(2)).toEqual([query, whole])
        })

        it('does not treat a human error message as capability withdrawal', async () => {
            const api = await seeded()
            fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'timeline_unavailable' }), { status: 409 }))
                .mockResolvedValueOnce(json(unchanged))
            await expect(reconcile(api)).rejects.toMatchObject({ status: 409 })
            await reconcile(api)
            expect(urls().slice(2)).toEqual([query, query])
        })

        it('only disables the feature for explicit timeline_unavailable', async () => {
            const api = await seeded()
            fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ code: 'timeline_unavailable' }), { status: 409 }))
                .mockResolvedValueOnce(json(body([b]))).mockResolvedValueOnce(json(body([])))
            expect(await reconcile(api)).toEqual(body([b]))
            await reconcile(api)
            expect(urls().slice(2)).toEqual([query, whole, whole])
        })

        it.each([401, 403, 404, 409, 500, 0])('does not downgrade HTTP/transport failure %i', async status => {
            const api = await seeded()
            if (status) fetchMock.mockResolvedValueOnce(new Response('{}', { status }))
            else fetchMock.mockRejectedValueOnce(new TypeError('network'))
            await expect(reconcile(api)).rejects.toThrow()
            expect(urls().slice(2)).toEqual([query])
        })
    })

    it('a full latest page is a plain request unless the window store marked it', async () => {
        fetchMock.mockResolvedValueOnce(json(body([row('a', 'a', 'aaaaaaaaaaaa')])))
        const api = new ApiClient('test-token')
        await api.getMessages('session-1', { limit: 200 })
        expect(urls()).toEqual(['/api/sessions/session-1/messages?limit=200&withRowHashes=1'])
    })

    it('asks for the manifest and fetches nothing when the window holds every row as served', async () => {
        const list = [
            { id: 'a', hash: 'aaaaaaaaaaaa' },
            { id: 'b', hash: 'bbbbbbbbbbbb' }
        ]
        fetchMock.mockResolvedValueOnce(json(body([], { rowHashes: list })))
        const api = new ApiClient('test-token')
        markReconcilePage('session-1', { epoch: 3, rows: window([['a', 'aaaaaaaaaaaa'], ['b', 'bbbbbbbbbbbb'], ['old', 'cccccccccccc']]) })

        const response = await api.getMessages('session-1', { limit: 200 })

        expect(urls()).toEqual(['/api/sessions/session-1/messages?limit=200&knownEpoch=3&withRowHashes=1&rowHashes=1&manifestAnyEpoch=1'])
        expect(response.messages).toEqual([])
        // The page is the whole page's; the list rides along on it.
        expect(response.page).toEqual(page({ rowHashes: list }))
    })

    it('fetches only the rows the window lacks or holds with another fingerprint', async () => {
        const fresh = row('b', 'b changed', 'ffffffffffff')
        const added = row('c', 'c', 'cccccccccccc')
        const list = [
            { id: 'a', hash: 'aaaaaaaaaaaa' },
            { id: 'b', hash: 'ffffffffffff' },
            { id: 'c', hash: 'cccccccccccc' }
        ]
        fetchMock
            .mockResolvedValueOnce(json(body([], { rowHashes: list })))
            .mockResolvedValueOnce(json(body([fresh, added])))
        const api = new ApiClient('test-token')
        // `b` was served with another fingerprint, `c` is not held, and a row
        // that never got a fingerprint counts as not held as served.
        markReconcilePage('session-1', {
            epoch: 3,
            rows: window([['a', 'aaaaaaaaaaaa'], ['b', 'bbbbbbbbbbbb'], ['unlabelled', undefined]])
        })

        const response = await api.getMessages('session-1', { limit: 200 })

        expect(urls()).toEqual([
            '/api/sessions/session-1/messages?limit=200&knownEpoch=3&withRowHashes=1&rowHashes=1&manifestAnyEpoch=1',
            '/api/sessions/session-1/messages?limit=200&knownEpoch=3&withRowHashes=1&ids=b,c'
        ])
        expect(response.messages).toEqual([fresh, added])
        expect(response.page).toEqual(page({ rowHashes: list }))
    })

    it('returns the page itself when the hub answers with it', async () => {
        const whole = [row('a', 'a', 'aaaaaaaaaaaa')]
        // An older hub ignores the manifest…
        fetchMock.mockResolvedValueOnce(json(body(whole)))
        const api = new ApiClient('test-token')
        markReconcilePage('session-1', { epoch: 3, rows: window([['a', 'aaaaaaaaaaaa']]) })
        expect(await api.getMessages('session-1', { limit: 200 })).toEqual(body(whole))

        // …and the hub answers with the page once the epoch has moved on.
        fetchMock.mockResolvedValueOnce(json(body(whole, { epoch: 4 })))
        markReconcilePage('session-1', { epoch: 3, rows: window([['a', 'aaaaaaaaaaaa']]) })
        expect(await api.getMessages('session-1', { limit: 200 })).toEqual(body(whole, { epoch: 4 }))
        expect(urls()).toHaveLength(2)
    })

    it.each([
        ['missing', [row('a', 'a', 'aaaaaaaaaaaa')]],
        ['extra', [row('a', 'a', 'aaaaaaaaaaaa'), row('b', 'b', 'bbbbbbbbbbbb'), row('c', 'c', 'cccccccccccc')]],
        ['unexpected id', [row('a', 'a', 'aaaaaaaaaaaa'), row('c', 'c', 'cccccccccccc')]],
        ['duplicate', [row('a', 'a', 'aaaaaaaaaaaa'), row('a', 'a', 'aaaaaaaaaaaa')]],
        ['missing hash', [row('a', 'a', 'aaaaaaaaaaaa'), row('b', 'b')]],
        ['wrong hash', [row('a', 'a', 'aaaaaaaaaaaa'), row('b', 'b', 'cccccccccccc')]]
    ] as const)('bypasses prefetch for a single fresh page on same-epoch %s rows', async (_, rows) => {
        const api = new ApiClient('test-token')
        const whole = body([row('fresh', 'fresh')])
        const list = [{ id: 'a', hash: 'aaaaaaaaaaaa' }, { id: 'b', hash: 'bbbbbbbbbbbb' }, { id: 'c', hash: 'cccccccccccc' }]
        fetchMock.mockResolvedValueOnce(json(body([])))
            .mockResolvedValueOnce(json(body([], { rowHashes: list })))
            .mockResolvedValueOnce(json(body([...rows])))
            .mockResolvedValueOnce(json(whole))
        api.prefetchMessages('session-1', { limit: 200 })
        markReconcilePage('session-1', { epoch: 3, rows: window([['c', 'cccccccccccc']]) })
        expect(await api.getMessages('session-1', { limit: 200 })).toEqual(whole)
        expect(urls()).toHaveLength(4)
        expect(urls()[2]).toContain('ids=a,b')
        expect(urls()[3]).toBe('/api/sessions/session-1/messages?limit=200&withRowHashes=1')
    })

    it('returns the page itself when the epoch moves on between the manifest and the rows', async () => {
        const whole = [row('a', 'a', 'aaaaaaaaaaaa')]
        fetchMock
            .mockResolvedValueOnce(json(body([], { rowHashes: [{ id: 'a', hash: '000000000000' }] })))
            .mockResolvedValueOnce(json(body(whole, { epoch: 4 })))
        const api = new ApiClient('test-token')
        markReconcilePage('session-1', { epoch: 3, rows: window([['a', 'aaaaaaaaaaaa']]) })

        expect(await api.getMessages('session-1', { limit: 200 })).toEqual(body(whole, { epoch: 4 }))
    })

    it('the mark is one shot and only ever narrows a full latest page of its own session', async () => {
        fetchMock.mockImplementation(() => Promise.resolve(json(body([]))))
        const api = new ApiClient('test-token')
        const mark = { epoch: 3, rows: window([]) }

        // Another session's request drops it…
        markReconcilePage('session-1', mark)
        await api.getMessages('session-2', { limit: 200 })
        expect(queryOf(urls()[0]).has('rowHashes')).toBe(false)
        await api.getMessages('session-1', { limit: 200 })
        expect(queryOf(urls()[1]).has('rowHashes')).toBe(false)

        // …and so does a page of another shape, so it cannot wait for a replacement page.
        markReconcilePage('session-1', mark)
        await api.getMessages('session-1', { limit: 20 })
        await api.getMessages('session-1', { beforeAt: 900, beforeSeq: 7, limit: 200 })
        expect(urls().slice(2).some((url) => queryOf(url).has('rowHashes'))).toBe(false)
    })

    it('a failed manifest fails the reconcile like any failed request', async () => {
        fetchMock.mockResolvedValueOnce(new Response('nope', { status: 500 }))
        const api = new ApiClient('test-token')
        markReconcilePage('session-1', { epoch: 3, rows: window([]) })
        await expect(api.getMessages('session-1', { limit: 200 })).rejects.toThrow()
    })

    it(`asks for the page itself when the window holds few labelled rows`, async () => {
        // A cold open (its first page only), or a window saved before the hub
        // labelled pages: the page differs in most of its rows, so the manifest
        // would only be a request on top of the page.
        fetchMock.mockImplementation(() => Promise.resolve(json(body([]))))
        const api = new ApiClient('test-token')
        const barely = new Map(Array.from({ length: RECONCILE_MIN_LABELLED_ROWS - 1 }, (_, i) => [`held-${i}`, `${i}`]))
        markReconcilePage('session-1', { epoch: 3, rows: barely })
        await api.getMessages('session-1', { limit: 200 })
        expect(urls()).toEqual(['/api/sessions/session-1/messages?limit=200&withRowHashes=1'])
    })

    it(`lists up to ${RECONCILE_MAX_IDS} differing rows, and beyond that asks for the plain page`, async () => {
        const api = new ApiClient('test-token')
        const listed = Array.from({ length: RECONCILE_MAX_IDS }, (_, i) => `row-${i}`)
        fetchMock
            .mockResolvedValueOnce(json(body([], { rowHashes: listed.map((id, i) => ({ id, hash: `${i}` })) })))
            .mockResolvedValueOnce(json(body(listed.map((id, i) => row(id, id, `${i}`)))))
        markReconcilePage('session-1', { epoch: 3, rows: window([]) })
        await api.getMessages('session-1', { limit: 200 })
        const ids = queryOf(urls()[1]).getAll('ids')
        expect(ids).toHaveLength(1)
        expect(ids[0].split(',')).toEqual(listed)

        // One more differing row than that: the whole page, with no id list at all.
        fetchMock.mockReset()
        fetchMock.mockResolvedValueOnce(json(body([], {
            rowHashes: [...listed, 'row-overflow'].map((id, i) => ({ id, hash: `${i}` }))
        })))
        fetchMock.mockImplementation(() => Promise.resolve(json(body([]))))
        markReconcilePage('session-1', { epoch: 3, rows: window([]) })
        await api.getMessages('session-1', { limit: 200 })
        expect(urls()).toEqual([
            '/api/sessions/session-1/messages?limit=200&knownEpoch=3&withRowHashes=1&rowHashes=1&manifestAnyEpoch=1',
            '/api/sessions/session-1/messages?limit=200&withRowHashes=1'
        ])
    })
})

describe('rowsToFetch', () => {
    const mark = { epoch: 1, rows: new Map<string, string | undefined>([['a', 'aaaaaaaaaaaa'], ['unlabelled', undefined]]) }

    it('lists rows that are not held, held without a fingerprint, or held with another one', () => {
        expect(rowsToFetch(mark, [
            { id: 'a', hash: 'aaaaaaaaaaaa' },
            { id: 'unlabelled', hash: '111111111111' },
            { id: 'missing', hash: '222222222222' },
            { id: 'stale', hash: '333333333333' }
        ].filter(({ id }) => id !== 'stale'))).toEqual(['unlabelled', 'missing'])
    })

    it('is empty for an empty manifest', () => {
        expect(rowsToFetch(mark, [])).toEqual([])
    })
})

describe('ApiClient first-page prefetch', () => {
    let originalFetch: typeof globalThis.fetch
    let fetchMock: ReturnType<typeof vi.fn>
    const urls = () => fetchMock.mock.calls.map((call) => String(call[0]))

    beforeEach(() => {
        originalFetch = globalThis.fetch
        fetchMock = vi.fn()
        globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch
        resetReconcilePageForTests()
    })

    afterEach(() => {
        globalThis.fetch = originalFetch
        vi.restoreAllMocks()
        resetReconcilePageForTests()
    })

    it('starts the first page on the tap and hands it to the session page', async () => {
        const first = body([row('a', 'a', 'aaaaaaaaaaaa')], { limit: 20 })
        let resolve: (response: Response) => void = () => {}
        fetchMock.mockReturnValueOnce(new Promise<Response>((done) => { resolve = done }))
        const api = new ApiClient('test-token')

        api.prefetchMessages('session-1', { limit: 20 })
        expect(urls()).toEqual(['/api/sessions/session-1/messages?limit=20&minConversation=1&withRowHashes=1'])

        // The page is still in flight when the session page asks for it.
        const asked = api.getMessages('session-1', { limit: 20 })
        expect(urls()).toHaveLength(1)
        resolve(json(first))
        expect(await asked).toEqual(first)
    })

    it('a consumed page that failed fails for the caller', async () => {
        fetchMock.mockResolvedValueOnce(new Response('nope', { status: 503 }))
        const api = new ApiClient('test-token')
        api.prefetchMessages('session-1', { limit: 20 })
        await expect(api.getMessages('session-1', { limit: 20 })).rejects.toThrow()
    })

    it('keeps the page for its session when another shape is asked for first', async () => {
        fetchMock.mockImplementation(() => Promise.resolve(json(body([]))))
        const api = new ApiClient('test-token')
        api.prefetchMessages('session-1', { limit: 20 })
        await api.getMessages('session-1', { limit: 200 })
        expect(urls()).toHaveLength(2)
        // A session opened right after another one is asked for a catch-up
        // page first; its first page is still the one started on the tap.
        await api.getMessages('session-1', { limit: 20 })
        expect(urls()).toHaveLength(2)
        // Taken once: the next first page is a new request.
        await api.getMessages('session-1', { limit: 20 })
        expect(urls()).toHaveLength(3)
        expect(urls()[2]).toBe(urls()[0])
    })

    it('drops pages nobody asked for after a while', async () => {
        fetchMock.mockImplementation(() => Promise.resolve(json(body([]))))
        let now = 1_000_000
        vi.spyOn(Date, 'now').mockImplementation(() => now)
        const api = new ApiClient('test-token')
        const stash = () => (api as unknown as { prefetchedPages: Map<string, unknown> }).prefetchedPages

        api.prefetchMessages('old', { limit: 20 })
        now += PREFETCHED_PAGE_TTL_MS + 1
        api.prefetchMessages('fresh', { limit: 20 })
        expect([...stash().keys()]).toHaveLength(1)
        expect([...stash().keys()][0]).toMatch(/^fresh\?limit=20&minConversation=1&withRowHashes=1$/)

        // An expired page is never handed out.
        now += PREFETCHED_PAGE_TTL_MS + 1
        await api.getMessages('fresh', { limit: 20 })
        expect(urls()).toHaveLength(3)
        expect(stash().size).toBe(0)
    })

    it('prefetches the latest page only', async () => {
        fetchMock.mockImplementation(() => Promise.resolve(json(body([]))))
        const api = new ApiClient('test-token')
        api.prefetchMessages('session-1', { beforeAt: 900, beforeSeq: 7, limit: 200 })
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it('aborts an unconsumed prefetched page when a newer tap overwrites it or it expires', () => {
        const signals: Array<AbortSignal | undefined> = []
        fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
            signals.push(init?.signal ?? undefined)
            return new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true })
            })
        })
        let now = 1_000_000
        vi.spyOn(Date, 'now').mockImplementation(() => now)
        const api = new ApiClient('test-token')

        // A second tap for the same session overwrites the unconsumed manifest and first page:
        // the earlier requests cannot be consumed any more and must be cut.
        api.prefetchReconcileManifest('session-1', 3)
        api.prefetchReconcileManifest('session-1', 3)
        expect(signals).toHaveLength(2)
        expect(signals[0]?.aborted).toBe(true)
        expect(signals[1]?.aborted).toBe(false)

        // Once the second prefetch outlives its TTL without being taken, dropping it cuts its fetch too.
        now += PREFETCHED_PAGE_TTL_MS + 1
        api.prefetchMessages('session-2', { limit: 20 })
        expect(signals[1]?.aborted).toBe(true)
        expect(signals[2]?.aborted).toBe(false)
    })
})

describe('ApiClient reconcile list prefetch', () => {
    let originalFetch: typeof globalThis.fetch
    let fetchMock: ReturnType<typeof vi.fn>
    const urls = () => fetchMock.mock.calls.map((call) => String(call[0]))

    beforeEach(() => {
        originalFetch = globalThis.fetch
        fetchMock = vi.fn()
        globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch
        resetReconcilePageForTests()
    })

    afterEach(() => {
        globalThis.fetch = originalFetch
        vi.restoreAllMocks()
        resetReconcilePageForTests()
    })

    const listUrl = (sessionId: string, epoch: number) => `/api/sessions/${sessionId}/messages?limit=200&knownEpoch=${epoch}&withRowHashes=1&rowHashes=1&manifestAnyEpoch=1`
    const pageUrl = (sessionId: string) => `/api/sessions/${sessionId}/messages?limit=200&withRowHashes=1`
    const held = window([['a', 'aaaaaaaaaaaa'], ['b', 'bbbbbbbbbbbb'], ['c', 'cccccccccccc']])

    it('starts the list on the tap, for the window\'s epoch', () => {
        fetchMock.mockImplementation(() => Promise.resolve(json(body([]))))
        const api = new ApiClient('test-token')
        api.prefetchReconcileManifest('session-1', 7)
        expect(urls()).toEqual([listUrl('session-1', 7)])
    })

    const abc = [
        { id: 'a', hash: 'aaaaaaaaaaaa' },
        { id: 'b', hash: 'bbbbbbbbbbbb' },
        { id: 'c', hash: 'cccccccccccc' }
    ]

    it('hands the reconcile the list started on the tap: no request of its own, and no rows when nothing differs', async () => {
        fetchMock.mockResolvedValueOnce(json(body([], { rowHashes: abc })))
        const api = new ApiClient('test-token')
        api.prefetchReconcileManifest('session-1', 3)
        markReconcilePage('session-1', { epoch: 3, rows: held })

        const response = await api.getMessages('session-1', { limit: 200 })

        expect(urls()).toEqual([listUrl('session-1', 3)])
        expect(response.messages).toEqual([])
        // The page is the whole page's; the list rides along on it.
        expect(response.page).toEqual(page({ rowHashes: abc }))
    })

    it('fetches only the rows the prefetched list says differ', async () => {
        const fresh = row('b', 'b changed', 'ffffffffffff')
        const list = [
            { id: 'a', hash: 'aaaaaaaaaaaa' },
            { id: 'b', hash: 'ffffffffffff' },
            { id: 'c', hash: 'cccccccccccc' }
        ]
        fetchMock
            .mockResolvedValueOnce(json(body([], { rowHashes: list })))
            .mockResolvedValueOnce(json(body([fresh])))
        const api = new ApiClient('test-token')
        api.prefetchReconcileManifest('session-1', 3)
        markReconcilePage('session-1', { epoch: 3, rows: held })

        const response = await api.getMessages('session-1', { limit: 200 })

        expect(urls()).toEqual([
            listUrl('session-1', 3),
            '/api/sessions/session-1/messages?limit=200&knownEpoch=3&withRowHashes=1&ids=b'
        ])
        expect(response.messages).toEqual([fresh])
        expect(response.page).toEqual(page({ rowHashes: list }))
    })

    it('answers a moved epoch with the list and only the rows that differ, instead of the page', async () => {
        // The window's rows were read under epoch 3; the first page found the
        // hub on 4; the list asked for on the tap was answered with the list
        // under 4 (manifestAnyEpoch). The rows that differ are asked for
        // under the epoch the list named.
        const fresh = row('b', 'b changed', 'ffffffffffff')
        const list = [
            { id: 'a', hash: 'aaaaaaaaaaaa' },
            { id: 'b', hash: 'ffffffffffff' },
            { id: 'c', hash: 'cccccccccccc' }
        ]
        fetchMock
            .mockResolvedValueOnce(json(body([], { epoch: 4, rowHashes: list })))
            .mockResolvedValueOnce(json(body([fresh], { epoch: 4 })))
        const api = new ApiClient('test-token')
        api.prefetchReconcileManifest('session-1', 3)
        markReconcilePage('session-1', { epoch: 3, rows: held, seenEpoch: 4 })

        const response = await api.getMessages('session-1', { limit: 200 })

        expect(urls()).toEqual([
            listUrl('session-1', 3),
            '/api/sessions/session-1/messages?limit=200&knownEpoch=4&withRowHashes=1&ids=b'
        ])
        expect(response.messages).toEqual([fresh])
        expect(response.page).toEqual(page({ epoch: 4, rowHashes: list }))
    })

    it('asks for nothing beyond the list when a moved epoch left every row the window holds as it was', async () => {
        // A streamed block settled: its snapshot was swept (the window's copy
        // is dropped by the store, which reads the list) and the settled line
        // came with the first page. Nothing is left to fetch.
        const list = [
            { id: 'a', hash: 'aaaaaaaaaaaa' },
            { id: 'b', hash: 'bbbbbbbbbbbb' },
            { id: 'c', hash: 'cccccccccccc' },
            { id: 'settled', hash: '111111111111' }
        ]
        fetchMock
            .mockResolvedValueOnce(json(body([], { epoch: 4, rowHashes: list })))
        const api = new ApiClient('test-token')
        api.prefetchReconcileManifest('session-1', 3)
        // The first page brought `settled` with its fingerprint; `snapshot` has none.
        const withFirstPage = new Map([...held, ['settled', '111111111111'], ['snapshot', undefined]])
        markReconcilePage('session-1', { epoch: 3, rows: withFirstPage, seenEpoch: 4 })

        const response = await api.getMessages('session-1', { limit: 200 })

        expect(urls()).toEqual([listUrl('session-1', 3)])
        expect(response.messages).toEqual([])
        expect(response.page).toEqual(page({ epoch: 4, rowHashes: list }))
    })

    it('takes a list read under a later epoch than the page that found the epoch moved', async () => {
        const list = [{ id: 'a', hash: 'aaaaaaaaaaaa' }, { id: 'b', hash: 'bbbbbbbbbbbb' }, { id: 'c', hash: 'cccccccccccc' }]
        fetchMock.mockResolvedValueOnce(json(body([], { epoch: 5, rowHashes: list })))
        const api = new ApiClient('test-token')
        api.prefetchReconcileManifest('session-1', 3)
        markReconcilePage('session-1', { epoch: 3, rows: held, seenEpoch: 4 })

        const response = await api.getMessages('session-1', { limit: 200 })

        expect(urls()).toEqual([listUrl('session-1', 3)])
        expect(response.page).toEqual(page({ epoch: 5, rowHashes: list }))
    })

    it('asks for the list again when the prefetched one was read before the page that found the epoch moved', async () => {
        // The list left on the tap was read while the hub was still on epoch 3;
        // the first page, read after it, found epoch 4. That list may still
        // name a row the page already lacked: asked for again, and answered
        // under the hub's epoch now.
        const list = [{ id: 'a', hash: 'aaaaaaaaaaaa' }, { id: 'b', hash: 'bbbbbbbbbbbb' }, { id: 'c', hash: 'cccccccccccc' }]
        fetchMock
            .mockResolvedValueOnce(json(body([], { rowHashes: list })))
            .mockResolvedValueOnce(json(body([], { epoch: 4, rowHashes: list })))
        const api = new ApiClient('test-token')
        api.prefetchReconcileManifest('session-1', 3)
        markReconcilePage('session-1', { epoch: 3, rows: held, seenEpoch: 4 })

        const response = await api.getMessages('session-1', { limit: 200 })

        expect(urls()).toEqual([listUrl('session-1', 3), listUrl('session-1', 3)])
        expect(response.page).toEqual(page({ epoch: 4, rowHashes: list }))
    })

    it('asks for the list again when the prefetched one is for an epoch older than the window\'s', async () => {
        // The list left on the tap for epoch 3 and was answered for epoch 3;
        // by the reconcile the window is under epoch 4. One read under a
        // later epoch than the window's is taken as it is.
        const list = [{ id: 'a', hash: 'aaaaaaaaaaaa' }, { id: 'b', hash: 'bbbbbbbbbbbb' }, { id: 'c', hash: 'cccccccccccc' }]
        fetchMock
            .mockResolvedValueOnce(json(body([], { rowHashes: list })))
            .mockResolvedValueOnce(json(body([], { epoch: 4, rowHashes: list })))
        const api = new ApiClient('test-token')
        api.prefetchReconcileManifest('session-1', 3)
        markReconcilePage('session-1', { epoch: 4, rows: held })

        const response = await api.getMessages('session-1', { limit: 200 })

        expect(urls()).toEqual([listUrl('session-1', 3), listUrl('session-1', 4)])
        expect(response.page).toEqual(page({ epoch: 4, rowHashes: list }))

        // A list read under a later epoch than the window's needs no second request.
        fetchMock.mockReset()
        fetchMock.mockResolvedValueOnce(json(body([], { epoch: 5, rowHashes: list })))
        api.prefetchReconcileManifest('session-1', 4)
        markReconcilePage('session-1', { epoch: 4, rows: held })
        const newer = await api.getMessages('session-1', { limit: 200 })
        expect(urls()).toEqual([listUrl('session-1', 4)])
        expect(newer.page).toEqual(page({ epoch: 5, rowHashes: list }))
    })

    it('asks for the list again when the prefetched one failed', async () => {
        fetchMock
            .mockResolvedValueOnce(new Response('nope', { status: 503 }))
            .mockResolvedValueOnce(json(body([], { rowHashes: [{ id: 'a', hash: 'aaaaaaaaaaaa' }] })))
        const api = new ApiClient('test-token')
        api.prefetchReconcileManifest('session-1', 3)
        markReconcilePage('session-1', { epoch: 3, rows: held })

        const response = await api.getMessages('session-1', { limit: 200 })

        expect(urls()).toEqual([listUrl('session-1', 3), listUrl('session-1', 3)])
        expect(response.messages).toEqual([])
    })

    describe('a hub that does not know the any-epoch list', () => {
        const whole = [row('a', 'a', 'aaaaaaaaaaaa'), row('b', 'b changed', 'ffffffffffff')]

        it('returns the page it answered the stale list with, without asking again', async () => {
            // The window's rows were read under epoch 3 and the hub has moved on
            // to 4: the list asked for on the tap came back as the page itself.
            fetchMock.mockResolvedValueOnce(json(body(whole, { epoch: 4 })))
            const api = new ApiClient('test-token')
            api.prefetchReconcileManifest('session-1', 3)
            markReconcilePage('session-1', { epoch: 3, rows: held, seenEpoch: 4 })

            expect(await api.getMessages('session-1', { limit: 200 })).toEqual(body(whole, { epoch: 4 }))
            expect(urls()).toEqual([listUrl('session-1', 3)])
        })

        it('asks for the list itself when the moved-epoch reconcile has no prefetched one: the page is what comes back', async () => {
            fetchMock.mockResolvedValueOnce(json(body(whole, { epoch: 4 })))
            const api = new ApiClient('test-token')
            markReconcilePage('session-1', { epoch: 3, rows: held, seenEpoch: 4 })

            expect(await api.getMessages('session-1', { limit: 200 })).toEqual(body(whole, { epoch: 4 }))
            expect(urls()).toEqual([listUrl('session-1', 3)])
        })

        it('returns the page it answers the list asked for again with', async () => {
            // The prefetched list was read under the old epoch (the hub was
            // still on it); asked for again once the first page found the
            // epoch moved, the page comes back.
            fetchMock
                .mockResolvedValueOnce(json(body([], { rowHashes: [{ id: 'a', hash: 'aaaaaaaaaaaa' }] })))
                .mockResolvedValueOnce(json(body(whole, { epoch: 4 })))
            const api = new ApiClient('test-token')
            api.prefetchReconcileManifest('session-1', 3)
            markReconcilePage('session-1', { epoch: 3, rows: held, seenEpoch: 4 })

            expect(await api.getMessages('session-1', { limit: 200 })).toEqual(body(whole, { epoch: 4 }))
            expect(urls()).toEqual([listUrl('session-1', 3), listUrl('session-1', 3)])
        })
    })

    it('asks for the page itself when more than the listed rows differ under a moved epoch', async () => {
        const listed = Array.from({ length: RECONCILE_MAX_IDS }, (_, i) => `row-${i}`)
        const whole = [row('a', 'a', 'aaaaaaaaaaaa')]
        fetchMock
            .mockResolvedValueOnce(json(body([], { epoch: 4, rowHashes: [...listed, 'row-overflow'].map((id, i) => ({ id, hash: `${i}` })) })))
            .mockResolvedValueOnce(json(body(whole, { epoch: 4 })))
        const api = new ApiClient('test-token')
        api.prefetchReconcileManifest('session-1', 3)
        markReconcilePage('session-1', { epoch: 3, rows: held, seenEpoch: 4 })

        expect(await api.getMessages('session-1', { limit: 200 })).toEqual(body(whole, { epoch: 4 }))
        expect(urls()).toEqual([listUrl('session-1', 3), pageUrl('session-1')])
    })

    it('returns the page when the epoch moves on again between the list and the rows', async () => {
        const list = [{ id: 'a', hash: 'aaaaaaaaaaaa' }, { id: 'b', hash: 'ffffffffffff' }, { id: 'c', hash: 'cccccccccccc' }]
        const whole = [row('a', 'a', 'aaaaaaaaaaaa')]
        fetchMock
            .mockResolvedValueOnce(json(body([], { epoch: 4, rowHashes: list })))
            .mockResolvedValueOnce(json(body(whole, { epoch: 5 })))
        const api = new ApiClient('test-token')
        api.prefetchReconcileManifest('session-1', 3)
        markReconcilePage('session-1', { epoch: 3, rows: held, seenEpoch: 4 })

        expect(await api.getMessages('session-1', { limit: 200 })).toEqual(body(whole, { epoch: 5 }))
        expect(urls()).toEqual([
            listUrl('session-1', 3),
            '/api/sessions/session-1/messages?limit=200&knownEpoch=4&withRowHashes=1&ids=b'
        ])
    })

    it('leaves the first page alone: each prefetched request answers only its own shape', async () => {
        const first = body([row('a', 'a', 'aaaaaaaaaaaa')], { limit: 20 })
        fetchMock.mockImplementation(() => Promise.resolve(json(first)))
        const api = new ApiClient('test-token')
        api.prefetchMessages('session-1', { limit: 20 })
        api.prefetchReconcileManifest('session-1', 3)
        expect(urls()).toEqual([
            '/api/sessions/session-1/messages?limit=20&minConversation=1&withRowHashes=1',
            listUrl('session-1', 3)
        ])
        // The first page's request consumes only the first page.
        await api.getMessages('session-1', { limit: 20 })
        expect(urls()).toHaveLength(2)
        // The reconcile's list waits for the reconcile; a plain full page does not take it.
        await api.getMessages('session-1', { limit: 200 })
        expect(urls()).toHaveLength(3)
        expect(urls()[2]).toBe(pageUrl('session-1'))
    })

    it('the lists of two sessions are each their own', async () => {
        fetchMock.mockImplementation(() => Promise.resolve(json(body([], { rowHashes: [
            { id: 'a', hash: 'aaaaaaaaaaaa' }, { id: 'b', hash: 'bbbbbbbbbbbb' }, { id: 'c', hash: 'cccccccccccc' }
        ] }))))
        const api = new ApiClient('test-token')
        api.prefetchReconcileManifest('session-1', 3)
        api.prefetchReconcileManifest('session-2', 3)
        markReconcilePage('session-1', { epoch: 3, rows: held })
        await api.getMessages('session-1', { limit: 200 })
        // No request for session-1's reconcile beyond the list started on its tap.
        expect(urls()).toHaveLength(2)
        markReconcilePage('session-2', { epoch: 3, rows: held })
        await api.getMessages('session-2', { limit: 200 })
        expect(urls()).toHaveLength(2)
    })
})

describe('reconcile list queries', () => {
    it('is the fingerprint list of the newest page for one epoch', () => {
        expect(reconcileManifestQuery(12)).toBe('limit=200&knownEpoch=12&withRowHashes=1&rowHashes=1&manifestAnyEpoch=1')
        expect(isReconcileManifestQuery(reconcileManifestQuery(12))).toBe(true)
    })

    it('tells the list from the first page, the plain page, and the row request', () => {
        expect(isReconcileManifestQuery('limit=20&minConversation=1&withRowHashes=1')).toBe(false)
        expect(isReconcileManifestQuery('limit=200&withRowHashes=1')).toBe(false)
        expect(isReconcileManifestQuery('limit=200&knownEpoch=12&withRowHashes=1&ids=a,b')).toBe(false)
        expect(isReconcileManifestQuery('limit=200&knownEpoch=12&withRowHashes=1')).toBe(false)
    })
})

describe('ApiClient pages prefetched on the tap', () => {
    let originalFetch: typeof globalThis.fetch
    /** fetch that never answers, and is cut by its signal. */
    const signals: AbortSignal[] = []
    beforeEach(() => {
        originalFetch = globalThis.fetch
        signals.length = 0
        globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
            signals.push(init!.signal!)
            return new Promise<Response>((_resolve, reject) => {
                init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason))
            })
        }) as unknown as typeof globalThis.fetch
        resetReconcilePageForTests()
    })

    afterEach(() => {
        globalThis.fetch = originalFetch
        resetReconcilePageForTests()
    })

    // Chrome lets one request for an address through at a time and keeps the next one waiting behind it. A first
    // page prefetched on the tap that never comes would hold every later ask for that page, so a sync that gives
    // up waiting cuts the request itself.
    it('cuts the prefetched request when the sync that took the page gives up on it', async () => {
        const api = new ApiClient('test-token')
        api.prefetchMessages('session-1', { limit: 20 })
        const sync = new AbortController()
        const taken = api.getMessages('session-1', { limit: 20 }, sync.signal)

        // One request on the wire: the page asked for is the one prefetched.
        expect(signals).toHaveLength(1)
        sync.abort(new Error('gave up'))
        await expect(taken).rejects.toThrow('gave up')
        expect(signals[0]!.aborted).toBe(true)
    })

    it('leaves the prefetched request alone for a sync that goes on waiting', async () => {
        globalThis.fetch = (() => Promise.resolve(json(body([row('a', 'a')])))) as unknown as typeof globalThis.fetch
        const api = new ApiClient('test-token')
        api.prefetchMessages('session-1', { limit: 20 })
        const response = await api.getMessages('session-1', { limit: 20 }, new AbortController().signal)
        expect(response.messages.map((message) => message.id)).toEqual(['a'])
    })
})
