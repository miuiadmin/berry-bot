import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiClient } from './client'
import { markReconcilePage, resetReconcilePageForTests } from './reconcilePage'
import type { MessagesResponse } from '@/types/api'

function row(id: string, text: string, rowHash?: string) {
    return { id, seq: 1, localId: null, content: { role: 'user', content: { type: 'text', text } }, createdAt: 1000, ...(rowHash ? { rowHash } : {}) }
}

function page(overrides: Partial<MessagesResponse['page']> = {}): MessagesResponse['page'] {
    return {
        direction: 'before',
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

function rangeBody(messages: unknown[], pageOverride: Partial<MessagesResponse['page']> = {}): MessagesResponse {
    return { messages: messages as MessagesResponse['messages'], page: page(pageOverride) }
}

const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 })
const a = row('a', 'a', 'aaaaaaaaaaaa')
const b = row('b', 'b', 'bbbbbbbbbbbb')

function rangeResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        contract: 1, sessionId: 's', projection: 'messages.v1', kind: 'before',
        data: rangeBody([a, b]),
        ...overrides
    }
}

const aroundResponse = {
    contract: 1, sessionId: 's', projection: 'messages.v1', kind: 'around',
    data: {
        targetMessageId: 'm1',
        messages: [row('a', 'a'), row('m1', 'm1')],
        page: { epoch: 3, hasMore: true, nextBeforeSeq: 7, nextBeforeAt: 900, snapshotHeadSeq: 12, snapshotHeadAt: 1500 }
    }
}

const contextUrl = '/api/sessions/s/messages/m1/context'
const query = '/api/sessions/s/timeline/query'
const beforeGet = '/api/sessions/s/messages?beforeAt=900&beforeSeq=7&limit=200'
const afterGet = '/api/sessions/s/messages?afterAt=1000&afterSeq=1&limit=200'

describe('ApiClient timeline range contract', () => {
    let originalFetch: typeof globalThis.fetch
    let fetchMock: ReturnType<typeof vi.fn>
    const urls = () => fetchMock.mock.calls.map((call) => String(call[0]))
    const request = (index: number) => JSON.parse(fetchMock.mock.calls[index]![1]!.body as string)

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

    async function enabled(capabilities: Record<string, number>, api = new ApiClient('token')) {
        fetchMock.mockResolvedValueOnce(json({ clientCapabilities: capabilities }))
        await api.getBootstrap()
        fetchMock.mockClear()
        return api
    }

    it.each(['preview', 'check'])('discards a pending %s answer after identity rotation', async kind => {
        let token = 'first'
        const api = await enabled({ previewBatch: 1, changeCheck: 1 }, new ApiClient(token, { getToken: () => token }))
        const body = { contract: 1, items: [{ sessionId: 's', status: 'unavailable' }] }
        fetchMock.mockImplementationOnce(async () => {
            token = 'second'
            return json(body)
        })
        const input = [{ sessionId: 's', base: 'one' }]
        await expect(kind === 'preview' ? api.fetchSessionPreviews(input) : api.checkSessions(input))
            .rejects.toThrow('scope changed')
        expect(urls()).toHaveLength(1)
    })

    it('rejects repeated local ids even when one has no wire baseline', async () => {
        const api = await enabled({ changeCheck: 1 })
        await expect(api.checkSessions([{ sessionId: 's', base: 'one' }, { sessionId: 's' }])).rejects.toThrow('distinct')
        expect(urls()).toEqual([])
    })

    it('negotiates each capability on its own, at exactly the advertised number', async () => {
        const api = await enabled({ timelineRange: 1, previewBatch: 1, changeCheck: 1 })
        expect(api.timelineRangeAvailable()).toBe(true)
        expect(api.previewBatchAvailable()).toBe(true)
        expect(api.changeCheckAvailable()).toBe(true)
        const off = await enabled({ timelineRead: 1 })
        expect(off.timelineRangeAvailable()).toBe(false)
        expect(off.previewBatchAvailable()).toBe(false)
        expect(off.changeCheckAvailable()).toBe(false)
        const future = await enabled({ timelineRange: 2, previewBatch: 2, changeCheck: 0 })
        expect(future.timelineRangeAvailable()).toBe(false)
        expect(future.previewBatchAvailable()).toBe(false)
        expect(future.changeCheckAvailable()).toBe(false)
        // A hub that advertises the batch contracts but not timelineRead still speaks them.
        const batchOnly = await enabled({ previewBatch: 1 })
        expect(batchOnly.previewBatchAvailable()).toBe(true)
        expect(batchOnly.timelineRangeAvailable()).toBe(false)
    })

    it('sends a before page as one POST and returns its data', async () => {
        const api = await enabled({ timelineRange: 1 })
        fetchMock.mockResolvedValueOnce(json(rangeResponse()))
        expect(await api.getMessages('s', { beforeAt: 900, beforeSeq: 7, limit: 200 })).toEqual(rangeBody([a, b]))
        expect(urls()).toEqual([query])
        expect(fetchMock.mock.calls[0]![1]!.method).toBe('POST')
        expect(request(0)).toEqual({
            contract: 1, projection: 'messages.v1',
            intent: { kind: 'before', cursor: { at: 900, seq: 7 }, limit: 200 }
        })
    })

    it('sends an after page with its until and epoch, and a preview projection when asked', async () => {
        const api = await enabled({ timelineRange: 1 })
        fetchMock.mockResolvedValueOnce(json(rangeResponse({
            kind: 'after',
            projection: 'messages.preview.v1',
            data: rangeBody([a], { direction: 'after', nextBeforeSeq: null, nextBeforeAt: null, nextAfterSeq: 9, nextAfterAt: 1600, limit: 50 })
        })))
        expect(await api.getMessages('s', {
            afterAt: 1000, afterSeq: 1, untilAt: 1500, untilSeq: 12, epoch: 3, limit: 50, previewMode: true
        })).toEqual(rangeBody([a], { direction: 'after', nextBeforeSeq: null, nextBeforeAt: null, nextAfterSeq: 9, nextAfterAt: 1600, limit: 50 }))
        expect(request(0)).toEqual({
            contract: 1, projection: 'messages.preview.v1',
            intent: {
                kind: 'after', cursor: { at: 1000, seq: 1 }, limit: 50,
                until: { at: 1500, seq: 12 }, epoch: 3
            }
        })
    })

    it('an after reset verdict keeps the latest-shaped page the store expects', async () => {
        const api = await enabled({ timelineRange: 1 })
        fetchMock.mockResolvedValueOnce(json(rangeResponse({
            kind: 'after',
            data: rangeBody([a], { direction: 'latest', reset: true, limit: 200 })
        })))
        const response = await api.getMessages('s', { afterAt: 1000, afterSeq: 1, limit: 200 })
        expect(response.page.direction).toBe('latest')
        expect(response.page.reset).toBe(true)
        expect(urls()).toEqual([query])
    })

    it.each([
        ['contract', rangeResponse({ contract: 2 })],
        ['session', rangeResponse({ sessionId: 'other' })],
        ['projection', rangeResponse({ projection: 'messages.preview.v1' })],
        ['kind', rangeResponse({ kind: 'after', data: rangeBody([a], { direction: 'after', nextBeforeSeq: null, nextBeforeAt: null, nextAfterSeq: 9, nextAfterAt: 1600 }) })],
        ['limit', rangeResponse({ data: rangeBody([a], { limit: 20 }) })],
        ['direction', rangeResponse({ data: rangeBody([a], { direction: 'latest', nextBeforeSeq: null, nextBeforeAt: null }) })],
        ['missing page field', rangeResponse({ data: { messages: [a], page: { epoch: 3 } } })],
        ['garbage', { hello: 'world' }]
    ])('takes exactly one fresh GET for an invalid %s answer and keeps the capability', async (_, invalid) => {
        const api = await enabled({ timelineRange: 1 })
        fetchMock.mockResolvedValueOnce(json(invalid)).mockResolvedValueOnce(json(rangeBody([b])))
        expect(await api.getMessages('s', { beforeAt: 900, beforeSeq: 7, limit: 200 })).toEqual(rangeBody([b]))
        expect(urls()).toEqual([query, beforeGet])
        // Invalid answers cost one GET, never the contract: the next page still POSTs.
        fetchMock.mockResolvedValueOnce(json(rangeResponse()))
        await api.getMessages('s', { beforeAt: 900, beforeSeq: 7, limit: 200 })
        expect(urls()[2]).toBe(query)
    })

    it('falls back once for a non-JSON answer and keeps the capability', async () => {
        const api = await enabled({ timelineRange: 1 })
        fetchMock.mockResolvedValueOnce(new Response('not JSON')).mockResolvedValueOnce(json(rangeBody([b])))
        expect(await api.getMessages('s', { beforeAt: 900, beforeSeq: 7, limit: 200 })).toEqual(rangeBody([b]))
        expect(urls()).toEqual([query, beforeGet])
    })

    it('only the explicit 409 code disables the contract; the GET fallback runs once', async () => {
        const api = await enabled({ timelineRange: 1 })
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ code: 'timeline_unavailable' }), { status: 409 }))
            .mockResolvedValueOnce(json(rangeBody([b])))
            .mockResolvedValueOnce(json(rangeBody([b])))
        expect(await api.getMessages('s', { beforeAt: 900, beforeSeq: 7, limit: 200 })).toEqual(rangeBody([b]))
        expect(await api.getMessages('s', { beforeAt: 900, beforeSeq: 7, limit: 200 })).toEqual(rangeBody([b]))
        expect(urls()).toEqual([query, beforeGet, beforeGet])
    })

    it('does not treat a human error message as capability withdrawal', async () => {
        const api = await enabled({ timelineRange: 1 })
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'timeline_unavailable' }), { status: 409 }))
        await expect(api.getMessages('s', { beforeAt: 900, beforeSeq: 7, limit: 200 })).rejects.toMatchObject({ status: 409 })
        expect(urls()).toEqual([query])
    })

    it.each([401, 403, 404, 500, 0])('does not downgrade HTTP/transport failure %i', async status => {
        const api = await enabled({ timelineRange: 1 })
        if (status) fetchMock.mockResolvedValueOnce(new Response('{}', { status }))
        else fetchMock.mockRejectedValueOnce(new TypeError('network'))
        await expect(api.getMessages('s', { beforeAt: 900, beforeSeq: 7, limit: 200 })).rejects.toThrow()
        expect(urls()).toEqual([query])
    })

    it('does not re-send a superseded range request under rotated credentials', async () => {
        const api = await enabled({ timelineRange: 1 },
            new ApiClient('token', { onUnauthorized: async () => 'rotated', getToken: () => 'token' }))
        fetchMock.mockResolvedValueOnce(new Response('{}', { status: 401 }))
        await expect(api.getMessages('s', { beforeAt: 900, beforeSeq: 7, limit: 200 })).rejects.toThrow('scope changed')
        expect(urls()).toEqual([query])
    })

    it('an old answer must not hand its fallback GET to a newer identity', async () => {
        const token = { current: 'token' }
        const api = await enabled({ timelineRange: 1 },
            new ApiClient('token', { getToken: () => token.current }))
        let answer!: (response: Response) => void
        fetchMock.mockReturnValueOnce(new Promise<Response>(resolve => { answer = resolve }))
        const asked = api.getMessages('s', { beforeAt: 900, beforeSeq: 7, limit: 200 })
        token.current = 'rotated'
        answer(json(rangeResponse({ sessionId: 'other' })))
        await expect(asked).rejects.toThrow('scope changed')
        expect(urls()).toEqual([query])
    })

    it('an old failure does not revoke a newer grant', async () => {
        const api = await enabled({ timelineRange: 1 })
        let answer!: (response: Response) => void
        fetchMock.mockReturnValueOnce(new Promise<Response>(resolve => { answer = resolve }))
        const asked = api.getMessages('s', { beforeAt: 900, beforeSeq: 7, limit: 200 })
        fetchMock.mockResolvedValueOnce(json({ clientCapabilities: { timelineRange: 1 } }))
        await api.getBootstrap()
        answer(new Response(JSON.stringify({ code: 'timeline_unavailable' }), { status: 409 }))
        fetchMock.mockResolvedValueOnce(json(rangeBody([b])))
        await expect(asked).resolves.toEqual(rangeBody([b]))
        fetchMock.mockResolvedValueOnce(json(rangeResponse()))
        await api.getMessages('s', { beforeAt: 900, beforeSeq: 7, limit: 200 })
        // The newer grant survived the older request's disabled verdict.
        expect(urls().at(-1)).toBe(query)
    })

    it('a latest page and a page the contract cannot express stay on the GET', async () => {
        const api = await enabled({ timelineRange: 1 })
        fetchMock.mockResolvedValueOnce(json(rangeBody([]))).mockResolvedValueOnce(json(rangeBody([])))
        await api.getMessages('s', { limit: 200 })
        await api.getMessages('s', { beforeAt: 900, beforeSeq: 7 })
        expect(urls()).toEqual([
            '/api/sessions/s/messages?limit=200&withRowHashes=1',
            '/api/sessions/s/messages?beforeAt=900&beforeSeq=7'
        ])
    })

    it('an un-negotiated hub answers the GET it always answered', async () => {
        const api = await enabled({ timelineRead: 1 })
        fetchMock.mockResolvedValueOnce(json(rangeBody([b])))
        expect(await api.getMessages('s', { beforeAt: 900, beforeSeq: 7, limit: 200 })).toEqual(rangeBody([b]))
        expect(urls()).toEqual([beforeGet])
    })

    describe('around', () => {
        it('sends the context window as one POST, in the messages.v1 projection only', async () => {
            const api = await enabled({ timelineRange: 1 })
            fetchMock.mockResolvedValueOnce(json(aroundResponse))
            expect(await api.getMessageContext('s', 'm1')).toEqual(aroundResponse.data)
            expect(urls()).toEqual([query])
            expect(request(0)).toEqual({ contract: 1, projection: 'messages.v1', intent: { kind: 'around', messageId: 'm1' } })
        })

        it('a null data answer is the GET route\'s null, not a failure', async () => {
            const api = await enabled({ timelineRange: 1 })
            fetchMock.mockResolvedValueOnce(json({ ...aroundResponse, data: null }))
            expect(await api.getMessageContext('s', 'm1')).toBeNull()
            expect(urls()).toEqual([query])
        })

        it('an invalid answer takes exactly one fresh GET, and the contract stays', async () => {
            const api = await enabled({ timelineRange: 1 })
            fetchMock.mockResolvedValueOnce(json({ ...aroundResponse, kind: 'before' }))
                .mockResolvedValueOnce(json(aroundResponse.data))
            expect(await api.getMessageContext('s', 'm1')).toEqual(aroundResponse.data)
            expect(urls()).toEqual([query, contextUrl])
            fetchMock.mockResolvedValueOnce(json(aroundResponse))
            await api.getMessageContext('s', 'm1')
            expect(urls()[2]).toBe(query)
        })

        it('the disabled verdict falls back once and revokes', async () => {
            const api = await enabled({ timelineRange: 1 })
            fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ code: 'timeline_unavailable' }), { status: 409 }))
                .mockResolvedValueOnce(json(aroundResponse.data))
                .mockResolvedValueOnce(json(aroundResponse.data))
            expect(await api.getMessageContext('s', 'm1')).toEqual(aroundResponse.data)
            expect(await api.getMessageContext('s', 'm1')).toEqual(aroundResponse.data)
            expect(urls()).toEqual([query, contextUrl, contextUrl])
        })

        it('an un-negotiated hub answers the context GET it always answered', async () => {
            const api = new ApiClient('token')
            fetchMock.mockResolvedValueOnce(json(aroundResponse.data))
            expect(await api.getMessageContext('s', 'm1')).toEqual(aroundResponse.data)
            expect(urls()).toEqual([contextUrl])
        })
    })
})

describe('ApiClient preview batch', () => {
    let originalFetch: typeof globalThis.fetch
    let fetchMock: ReturnType<typeof vi.fn>
    const urls = () => fetchMock.mock.calls.map((call) => String(call[0]))
    const request = (index: number) => JSON.parse(fetchMock.mock.calls[index]![1]!.body as string)
    const url = '/api/sessions/previews'

    const changed = (sessionId: string, next: string, data: unknown = rangeBody([row(sessionId, 'text', `${sessionId}0000000`)], {
        direction: 'latest', limit: 20
    })) => ({ sessionId, status: 'changed', next, data })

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

    async function enabled(api = new ApiClient('token')) {
        fetchMock.mockResolvedValueOnce(json({ clientCapabilities: { previewBatch: 1 } }))
        await api.getBootstrap()
        fetchMock.mockClear()
        return api
    }

    it('is null without items or without the contract', async () => {
        const api = await enabled()
        expect(await api.fetchSessionPreviews([])).toBeNull()
        const plain = new ApiClient('token')
        fetchMock.mockResolvedValueOnce(json({}))
        await plain.getBootstrap()
        expect(await plain.fetchSessionPreviews([{ sessionId: 's' }])).toBeNull()
        expect(urls()).toEqual(['/api/bootstrap?jobStates=true'])
    })

    it('posts the items with their optional bases and a maxBytes budget', async () => {
        const api = await enabled()
        fetchMock.mockResolvedValueOnce(json({
            contract: 1, items: [
                changed('s1', 'one'),
                { sessionId: 's2', status: 'hit', next: 'base-2' },
                { sessionId: 's3', status: 'deferred' }
            ]
        }))
        const response = await api.fetchSessionPreviews(
            [{ sessionId: 's1' }, { sessionId: 's2', base: 'base-2' }, { sessionId: 's3' }],
            { maxBytes: 8192 }
        )
        expect(response?.items.map(({ sessionId, status }) => ({ sessionId, status }))).toEqual([
            { sessionId: 's1', status: 'changed' },
            { sessionId: 's2', status: 'hit' },
            { sessionId: 's3', status: 'deferred' }
        ])
        expect(request(0)).toEqual({
            contract: 1, maxBytes: 8192,
            items: [{ sessionId: 's1' }, { sessionId: 's2', base: 'base-2' }, { sessionId: 's3' }]
        })
    })

    it('only the explicit disabled verdict revokes the feature, and it still throws', async () => {
        const api = await enabled()
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ code: 'timeline_unavailable' }), { status: 409 }))
        await expect(api.fetchSessionPreviews([{ sessionId: 's' }])).rejects.toMatchObject({ status: 409 })
        expect(await api.fetchSessionPreviews([{ sessionId: 's' }])).toBeNull()
        expect(urls()).toEqual([url])
    })

    it('propagates line and answer failures without revoking', async () => {
        const api = await enabled()
        fetchMock.mockRejectedValueOnce(new TypeError('network'))
        await expect(api.fetchSessionPreviews([{ sessionId: 's' }])).rejects.toThrow('network')
        fetchMock.mockResolvedValueOnce(new Response('not JSON'))
        await expect(api.fetchSessionPreviews([{ sessionId: 's' }])).rejects.toThrow()
        expect(api.previewBatchAvailable()).toBe(true)
    })

    it.each([
        ['schema', { contract: 1, items: [{ sessionId: 's', status: 'changed' }] }],
        ['missing item', { contract: 1, items: [changed('other', 'one')] }],
        ['reordered items', { contract: 1, items: [changed('s2', 'one'), changed('s1', 'one')] }],
        ['hit without a presented base', { contract: 1, items: [{ sessionId: 's', status: 'hit', next: 'one' }] }],
        ['hit with another token', { contract: 1, items: [{ sessionId: 's', status: 'hit', next: 'other' }] }]
    ])('rejects an answer whose items do not answer the request: %s', async (_, answer) => {
        const api = await enabled()
        fetchMock.mockResolvedValueOnce(json(answer))
        await expect(api.fetchSessionPreviews([{ sessionId: 's' }, { sessionId: 's2', base: 'one' }])).rejects.toThrow('Invalid preview batch')
    })

    it('refuses a batch it cannot express', async () => {
        const api = await enabled()
        await expect(api.fetchSessionPreviews(
            Array.from({ length: 9 }, (_, i) => ({ sessionId: `s${i}` }))
        )).rejects.toThrow('1..8')
        await expect(api.fetchSessionPreviews([{ sessionId: 's' }, { sessionId: 's' }])).rejects.toThrow('1..8')
        expect(urls()).toEqual([])
    })

    it('does not send the batch under rotated credentials', async () => {
        const api = await enabled(new ApiClient('token', { onUnauthorized: async () => 'rotated', getToken: () => 'token' }))
        fetchMock.mockResolvedValueOnce(new Response('{}', { status: 401 }))
        await expect(api.fetchSessionPreviews([{ sessionId: 's' }])).rejects.toThrow('scope changed')
        expect(urls()).toEqual([url])
    })
})

describe('ApiClient change check', () => {
    let originalFetch: typeof globalThis.fetch
    let fetchMock: ReturnType<typeof vi.fn>
    const urls = () => fetchMock.mock.calls.map((call) => String(call[0]))
    const request = (index: number) => JSON.parse(fetchMock.mock.calls[index]![1]!.body as string)
    const url = '/api/sync/check'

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

    async function enabled(api = new ApiClient('token')) {
        fetchMock.mockResolvedValueOnce(json({ clientCapabilities: { changeCheck: 1 } }))
        await api.getBootstrap()
        fetchMock.mockClear()
        return api
    }

    it('is null without items or without the contract', async () => {
        const api = await enabled()
        expect(await api.checkSessions([])).toBeNull()
        const plain = new ApiClient('token')
        fetchMock.mockResolvedValueOnce(json({}))
        await plain.getBootstrap()
        expect(await plain.checkSessions([{ sessionId: 's', base: 'x' }])).toBeNull()
        expect(urls()).toEqual(['/api/bootstrap?jobStates=true'])
    })

    it('checks a presented base and keeps the caller\'s order', async () => {
        const api = await enabled()
        fetchMock.mockResolvedValueOnce(json({
            contract: 1, items: [
                { sessionId: 's1', status: 'unchanged' },
                { sessionId: 's2', status: 'reset' }
            ]
        }))
        expect(await api.checkSessions([{ sessionId: 's1', base: 'one' }, { sessionId: 's2', base: 'two' }]))
            .toEqual({ contract: 1, items: [{ sessionId: 's1', status: 'unchanged' }, { sessionId: 's2', status: 'reset' }] })
        expect(request(0)).toEqual({ contract: 1, items: [{ sessionId: 's1', base: 'one' }, { sessionId: 's2', base: 'two' }] })
    })

    it('answers unavailable for an id with no current baseline, without a round trip', async () => {
        const api = await enabled()
        expect(await api.checkSessions([{ sessionId: 's' }])).toEqual({
            contract: 1, items: [{ sessionId: 's', status: 'unavailable' }]
        })
        expect(urls()).toEqual([])
    })

    it('resolves a missing base from the in-memory tail baseline of the timeline read scope', async () => {
        const api = new ApiClient('token')
        fetchMock.mockResolvedValueOnce(json({ clientCapabilities: { timelineRead: 1, changeCheck: 1 } }))
        await api.getBootstrap()
        fetchMock.mockClear()
        // One validated tail query seeds the 200-row full-text baseline.
        fetchMock.mockResolvedValueOnce(json({
            contract: 1, sessionId: 's', projection: 'messages.v1', result: 'replace', next: 'one',
            ...rangeBody([a], { direction: 'latest', rowHashes: [{ id: 'a', hash: 'aaaaaaaaaaaa' }] })
        }))
        markReconcilePage('s', { epoch: 3, rows: new Map() })
        await api.getMessages('s', { limit: 200 })
        fetchMock.mockResolvedValueOnce(json({ contract: 1, items: [{ sessionId: 's', status: 'changed' }] }))
        expect(await api.checkSessions([{ sessionId: 's' }])).toEqual({
            contract: 1, items: [{ sessionId: 's', status: 'changed' }]
        })
        expect(request(1)).toEqual({ contract: 1, items: [{ sessionId: 's', base: 'one' }] })
    })

    it('an expired in-memory baseline is not presented', async () => {
        const api = new ApiClient('token')
        fetchMock.mockResolvedValueOnce(json({ clientCapabilities: { timelineRead: 1, changeCheck: 1 } }))
        await api.getBootstrap()
        fetchMock.mockClear()
        fetchMock.mockResolvedValueOnce(json({
            contract: 1, sessionId: 's', projection: 'messages.v1', result: 'replace', next: 'one',
            ...rangeBody([a], { direction: 'latest', rowHashes: [{ id: 'a', hash: 'aaaaaaaaaaaa' }] })
        }))
        markReconcilePage('s', { epoch: 3, rows: new Map() })
        await api.getMessages('s', { limit: 200 })
        const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_000)
        try {
            expect(await api.checkSessions([{ sessionId: 's' }])).toEqual({
                contract: 1, items: [{ sessionId: 's', status: 'unavailable' }]
            })
        } finally { clock.mockRestore() }
        expect(urls()).toEqual(['/api/sessions/s/timeline/query'])
    })

    it('only the explicit disabled verdict revokes the feature, and it still throws', async () => {
        const api = await enabled()
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ code: 'timeline_unavailable' }), { status: 409 }))
        await expect(api.checkSessions([{ sessionId: 's', base: 'one' }])).rejects.toMatchObject({ status: 409 })
        expect(await api.checkSessions([{ sessionId: 's', base: 'one' }])).toBeNull()
        expect(urls()).toEqual([url])
    })

    it.each([
        ['schema', { contract: 1, items: [{ sessionId: 's' }] }],
        ['missing item', { contract: 1, items: [{ sessionId: 'other', status: 'unchanged' }] }],
        ['reordered items', { contract: 1, items: [{ sessionId: 's2', status: 'unchanged' }, { sessionId: 's1', status: 'unchanged' }] }]
    ])('rejects an answer whose items do not answer the request: %s', async (_, answer) => {
        const api = await enabled()
        fetchMock.mockResolvedValueOnce(json(answer))
        await expect(api.checkSessions([{ sessionId: 's1', base: 'one' }, { sessionId: 's2', base: 'two' }])).rejects.toThrow('Invalid change check')
    })

    it('refuses more sessions than one round trip takes', async () => {
        const api = await enabled()
        await expect(api.checkSessions(
            Array.from({ length: 9 }, (_, i) => ({ sessionId: `s${i}`, base: 'x' }))
        )).rejects.toThrow('1..8')
        expect(urls()).toEqual([])
    })
})
