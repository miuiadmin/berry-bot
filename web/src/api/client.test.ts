import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthProxyRedirectError } from './authProxy'
import {
    ApiClient,
    ApiError,
    ApiTimeoutError,
    GENERATED_IMAGE_TIMEOUT_MS,
    READ_REQUEST_TIMEOUT_MS,
    SLEEP_WAKE_CLEANUP_THRESHOLD_MS,
    WRITE_REQUEST_TIMEOUT_MS,
    apiErrorMessage
} from './client'

/**
 * A fetch that answers only once its signal aborts, with that abort's reason: a request the line holds.
 * As fetch does, a signal aborted before the request is made rejects it at once.
 */
function hangingFetch(): ReturnType<typeof vi.fn> {
    const rejectOnAbort = (init: RequestInit, reject: (reason?: unknown) => void) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
    }
    return vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
        if (init.signal?.aborted) {
            reject(init.signal.reason)
            return
        }
        rejectOnAbort(init, reject)
    }))
}

/** What became of a promise, once it settles, without the test failing on the rejection itself. */
function settled<T>(promise: Promise<T>): Promise<{ status: 'fulfilled' | 'rejected' | 'pending'; value?: T; reason?: unknown }> {
    return promise.then(
        (value) => ({ status: 'fulfilled' as const, value }),
        (reason: unknown) => ({ status: 'rejected' as const, reason }),
    )
}

describe('ApiClient error mapping', () => {
    let originalFetch: typeof globalThis.fetch
    let fetchMock: ReturnType<typeof vi.fn>

    beforeEach(() => {
        originalFetch = globalThis.fetch
        fetchMock = vi.fn()
        globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch
    })

    it.each([400, 401, 403])('propagates an aborted HTTP %s body instead of treating it as rejected credentials', async status => {
        const controller = new AbortController()
        const body = new ReadableStream({ start(stream) {
            controller.signal.addEventListener('abort', () => stream.error(controller.signal.reason), { once: true })
        } })
        fetchMock.mockResolvedValueOnce(new Response(body, { status }))
        const pending = new ApiClient('').authenticate({ accessToken: 'fixture' }, { signal: controller.signal })
        controller.abort()
        await expect(pending).rejects.toHaveProperty('name', 'AbortError')
    })

    it.each([404, 408, 429, 503])('retains HTTP %s when a transient auth response body is interrupted', async status => {
        const body = new ReadableStream({ start(stream) { stream.error(new TypeError('connection lost')) } })
        fetchMock.mockResolvedValueOnce(new Response(body, { status }))
        await expect(new ApiClient('').authenticate({ accessToken: 'fixture' })).rejects.toMatchObject({ status })
    })

    it('apiErrorMessage unwraps the hub error string and falls back cleanly', () => {
        const body = '{"success":false,"error":"No online machine available for Pi history import"}'
        const error = new ApiError(`HTTP 503 Service Unavailable: ${body}`, 503, 'No online machine available for Pi history import', body)
        expect(apiErrorMessage(error, 'Failed to load local sessions')).toBe('No online machine available for Pi history import')
        // No parseable body: the raw envelope must not leak; use the fallback.
        expect(apiErrorMessage(new ApiError('HTTP 400 Bad Request: not json', 400), 'fallback')).toBe('fallback')
        // Plain Errors keep their message; non-Errors use the fallback.
        expect(apiErrorMessage(new Error('boom'), 'fallback')).toBe('boom')
        expect(apiErrorMessage(undefined, 'fallback')).toBe('fallback')
    })

    it('passes an optional maxBytes bound to session file reads', async () => {
        fetchMock.mockResolvedValueOnce(
            new Response(JSON.stringify({ success: true, content: '' }), { status: 200 })
        )

        const api = new ApiClient('test-token')
        await api.readSessionFile('session-1', 'images/page.png', 10 * 1024 * 1024)

        expect(String(fetchMock.mock.calls[0]?.[0])).toContain('path=images%2Fpage.png')
        expect(String(fetchMock.mock.calls[0]?.[0])).toContain('maxBytes=10485760')
    })

    afterEach(() => {
        globalThis.fetch = originalFetch
    })

    it('passes cancellation through to session file search', async () => {
        const controller = new AbortController()
        fetchMock.mockImplementationOnce((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
            init.signal!.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
        }))
        const api = new ApiClient('test-token')
        const request = api.searchSessionFiles('session /', 'some path', 50, controller.signal)
        const rejected = expect(request).rejects.toMatchObject({ name: 'AbortError' })
        expect(fetchMock.mock.calls[0][0]).toBe('/api/sessions/session%20%2F/files?query=some+path&limit=50')
        const sentWith = fetchMock.mock.calls[0][1].signal as AbortSignal
        expect(sentWith.aborted).toBe(false)
        controller.abort()
        await rejected
        expect(sentWith.aborted).toBe(true)
    })

    it('passes cancellation through to a send, and sends nothing of the kind otherwise', async () => {
        const controller = new AbortController()
        fetchMock.mockImplementationOnce((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
            init.signal!.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
        }))
        const api = new ApiClient('test-token')
        const request = api.sendMessage('session-1', 'never mind', 'local-1', undefined, null, 'queue', { signal: controller.signal })
        const rejected = expect(request).rejects.toMatchObject({ name: 'AbortError' })
        expect(String(fetchMock.mock.calls[0][0])).toBe('/api/sessions/session-1/messages')
        const sentWith = fetchMock.mock.calls[0][1].signal as AbortSignal
        expect(sentWith.aborted).toBe(false)
        controller.abort()
        await rejected
        // The request went out with a signal of its own as well (its wait for an answer, see below),
        // and the caller's cancel reaches it all the same.
        expect(sentWith.aborted).toBe(true)
    })

    it('times out a request that changes something when the hub does not answer, and says that it gave up waiting', async () => {
        vi.useFakeTimers()
        try {
            const line = hangingFetch()
            globalThis.fetch = line as unknown as typeof globalThis.fetch
            const api = new ApiClient('test-token')
            const outcome = settled(api.cancelMessage('session-1', 'message-1'))
            await vi.advanceTimersByTimeAsync(WRITE_REQUEST_TIMEOUT_MS - 1)
            expect(await Promise.race([outcome, Promise.resolve({ status: 'pending' as const })])).toEqual({ status: 'pending' })
            expect((line.mock.calls[0][1].signal as AbortSignal).aborted).toBe(false)

            await vi.advanceTimersByTimeAsync(1)
            expect(await outcome).toMatchObject({
                status: 'rejected',
                reason: { name: 'ApiTimeoutError', timedOut: true, method: 'DELETE', timeoutMs: WRITE_REQUEST_TIMEOUT_MS },
            })
            expect((line.mock.calls[0][1].signal as AbortSignal).aborted).toBe(true)
        } finally {
            vi.useRealTimers()
        }
    })

    it('keeps the caller\'s cancel a cancel on a request that changes something, and stops the wait once it does', async () => {
        vi.useFakeTimers()
        try {
            const line = hangingFetch()
            globalThis.fetch = line as unknown as typeof globalThis.fetch
            const controller = new AbortController()
            const api = new ApiClient('test-token')
            const outcome = settled(api.sendMessage('session-1', 'never mind', 'local-1', undefined, null, 'queue', { signal: controller.signal }))

            controller.abort()
            expect(await outcome).toMatchObject({ status: 'rejected', reason: { name: 'AbortError' } })
            // The wait is over with the request: it does not go on to call the cancel a timeout.
            await vi.advanceTimersByTimeAsync(WRITE_REQUEST_TIMEOUT_MS * 2)
            expect((line.mock.calls[0][1].signal as AbortSignal).reason).toHaveProperty('name', 'AbortError')
        } finally {
            vi.useRealTimers()
        }
    })

    it('does not send a request whose caller had already cancelled it', async () => {
        const controller = new AbortController()
        controller.abort()
        const line = hangingFetch()
        globalThis.fetch = line as unknown as typeof globalThis.fetch
        const api = new ApiClient('test-token')
        // The signal is aborted before the request is made, and no `abort` event follows for it.
        await expect(api.sendMessage('session-1', 'never mind', 'local-1', undefined, null, 'queue', { signal: controller.signal }))
            .rejects.toMatchObject({ name: 'AbortError' })
    })

    it('times out a standard GET read after READ_REQUEST_TIMEOUT_MS while allowing explicit null exemption', async () => {
        vi.useFakeTimers()
        try {
            const line = hangingFetch()
            globalThis.fetch = line as unknown as typeof globalThis.fetch
            const api = new ApiClient('test-token')
            const readOutcome = settled(api.getSession('session-1'))
            const exportOutcome = settled(api.getSessionExport('session-1'))

            await vi.advanceTimersByTimeAsync(READ_REQUEST_TIMEOUT_MS - 1)
            expect(await Promise.race([readOutcome, Promise.resolve({ status: 'pending' as const })])).toEqual({ status: 'pending' })

            await vi.advanceTimersByTimeAsync(1)
            expect(await readOutcome).toMatchObject({
                status: 'rejected',
                reason: { name: 'ApiTimeoutError', timedOut: true, method: 'GET', timeoutMs: READ_REQUEST_TIMEOUT_MS },
            })
            expect((line.mock.calls[0][1].signal as AbortSignal).aborted).toBe(true)

            // Large export explicitly opts out with `timeoutMs: null` and stays pending.
            await vi.advanceTimersByTimeAsync(WRITE_REQUEST_TIMEOUT_MS * 2)
            expect(await Promise.race([exportOutcome, Promise.resolve({ status: 'pending' as const })])).toEqual({ status: 'pending' })
            expect(line.mock.calls[1][1].signal).toBeUndefined()
        } finally {
            vi.useRealTimers()
        }
    })

    it('cleans up overdue read requests on visibilitychange -> visible after a long sleep', async () => {
        const line = hangingFetch()
        globalThis.fetch = line as unknown as typeof globalThis.fetch
        let fakeNow = 1_000_000
        const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow)
        const setVisibility = (state: DocumentVisibilityState) => {
            Object.defineProperty(document, 'visibilityState', { configurable: true, value: state })
            document.dispatchEvent(new Event('visibilitychange'))
        }
        try {
            setVisibility('visible')
            const api = new ApiClient('test-token')
            const outcome = settled(api.getSession('session-sleep'))

            // Simulate OS sleep freezing timers while wall clock advances past READ_REQUEST_TIMEOUT_MS.
            setVisibility('hidden')
            fakeNow += Math.max(SLEEP_WAKE_CLEANUP_THRESHOLD_MS, READ_REQUEST_TIMEOUT_MS) + 5_000
            setVisibility('visible')

            expect(await outcome).toMatchObject({
                status: 'rejected',
                reason: { name: 'ApiTimeoutError', timedOut: true, method: 'GET', timeoutMs: READ_REQUEST_TIMEOUT_MS },
            })
        } finally {
            setVisibility('visible')
            nowSpy.mockRestore()
        }
    })

    it('applies 30s write timeout to bridgeModelError and migrateCursorSessionToAcp', async () => {
        vi.useFakeTimers()
        try {
            const line = hangingFetch()
            globalThis.fetch = line as unknown as typeof globalThis.fetch
            const api = new ApiClient('test-token')

            const bridge = settled(api.bridgeModelError('session-1', 'evt-1'))
            const migrate = settled(api.migrateCursorSessionToAcp('session-1'))

            await vi.advanceTimersByTimeAsync(WRITE_REQUEST_TIMEOUT_MS)
            expect(await bridge).toMatchObject({
                status: 'rejected',
                reason: { name: 'ApiTimeoutError', method: 'POST', timeoutMs: WRITE_REQUEST_TIMEOUT_MS },
            })
            expect(await migrate).toMatchObject({
                status: 'rejected',
                reason: { name: 'ApiTimeoutError', method: 'POST', timeoutMs: WRITE_REQUEST_TIMEOUT_MS },
            })
        } finally {
            vi.useRealTimers()
        }
    })

    it('applies 25s read timeout, signal, and 401 refresh to attachment preview & scratchlist blobs', async () => {
        const onUnauthorized = vi.fn().mockResolvedValue('fresh-token')
        fetchMock
            .mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }))
            .mockResolvedValueOnce(new Response('img-bytes', { status: 200 }))
            .mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }))
            .mockResolvedValueOnce(new Response('scratch-bytes', { status: 200 }))

        const api = new ApiClient('stale-token', { onUnauthorized })
        const preview = await api.fetchMessageAttachmentPreviewBlob('session-1', 'msg-1', 'att-1')
        expect(preview.size).toBe(9)
        const scratch = await api.fetchScratchlistAttachmentBlob('session-1', 'att-2')
        expect(scratch.size).toBe(13)
        expect(onUnauthorized).toHaveBeenCalledTimes(2)
        expect(new Headers(fetchMock.mock.calls[1]?.[1]?.headers).get('authorization')).toBe('Bearer fresh-token')
        expect(new Headers(fetchMock.mock.calls[3]?.[1]?.headers).get('authorization')).toBe('Bearer fresh-token')

        vi.useFakeTimers()
        try {
            const line = hangingFetch()
            globalThis.fetch = line as unknown as typeof globalThis.fetch
            const timedOutPreview = settled(api.fetchMessageAttachmentPreviewBlob('session-1', 'msg-1', 'att-1'))
            const timedOutScratch = settled(api.fetchScratchlistAttachmentBlob('session-1', 'att-2'))
            await vi.advanceTimersByTimeAsync(READ_REQUEST_TIMEOUT_MS)
            expect(await timedOutPreview).toMatchObject({
                status: 'rejected',
                reason: { name: 'ApiTimeoutError', method: 'GET', timeoutMs: READ_REQUEST_TIMEOUT_MS },
            })
            expect(await timedOutScratch).toMatchObject({
                status: 'rejected',
                reason: { name: 'ApiTimeoutError', method: 'GET', timeoutMs: READ_REQUEST_TIMEOUT_MS },
            })
        } finally {
            vi.useRealTimers()
        }
    })

    it('forwards keepalive: true to onUnauthorized and authenticate for keepalive requests', async () => {
        const onUnauthorized = vi.fn().mockResolvedValue('fresh-keepalive-token')
        fetchMock
            .mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }))
            .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }))
            .mockResolvedValueOnce(new Response(JSON.stringify({ token: 't2', user: { id: 'u1' } }), { status: 200 }))

        const api = new ApiClient('stale-token', { onUnauthorized })
        await api.setVisibility({ subscriptionId: 'sub-1', visibility: 'hidden' })
        expect(onUnauthorized).toHaveBeenCalledWith({ keepalive: true })

        await api.authenticate({ accessToken: 'fixture' }, { keepalive: true })
        expect(fetchMock.mock.calls[2]?.[1]?.keepalive).toBe(true)
    })

    it('waits for as long as it takes for what the caller says may take longer', async () => {
        vi.useFakeTimers()
        try {
            const line = hangingFetch()
            globalThis.fetch = line as unknown as typeof globalThis.fetch
            const api = new ApiClient('test-token')
            const chunk = new Uint8Array([1, 2, 3])
            const upload = settled(api.uploadFileChunk('session-1', 'upload-1', 0, chunk))
            const stop = settled(api.forceStopSession('session-1', { kill: true }))

            await vi.advanceTimersByTimeAsync(WRITE_REQUEST_TIMEOUT_MS * 2)
            expect(await Promise.race([upload, Promise.resolve({ status: 'pending' as const })])).toEqual({ status: 'pending' })
            expect(await Promise.race([stop, Promise.resolve({ status: 'pending' as const })])).toEqual({ status: 'pending' })
        } finally {
            vi.useRealTimers()
        }
    })

    it('times out a request whose headers came and whose body did not', async () => {
        vi.useFakeTimers()
        try {
            const controller = new AbortController()
            const body = new ReadableStream({
                start(stream) {
                    controller.signal.addEventListener('abort', () => stream.error(controller.signal.reason), { once: true })
                },
            })
            const line = vi.fn((_url: string, init: RequestInit) => {
                init.signal?.addEventListener('abort', () => controller.abort(), { once: true })
                return Promise.resolve(new Response(body, { status: 200 }))
            })
            globalThis.fetch = line as unknown as typeof globalThis.fetch
            const api = new ApiClient('test-token')
            const outcome = settled(api.renameSession('session-1', 'Renamed'))

            await vi.advanceTimersByTimeAsync(WRITE_REQUEST_TIMEOUT_MS + 1)
            expect(await outcome).toMatchObject({ status: 'rejected', reason: { name: 'ApiTimeoutError', method: 'PATCH' } })
        } finally {
            vi.useRealTimers()
        }
    })

    it('ends the wait once the answer came, so a later moment is not a timeout', async () => {
        vi.useFakeTimers()
        try {
            const line = hangingFetch()
            line.mockImplementationOnce((_url: string, init: RequestInit) => {
                init.signal?.addEventListener('abort', () => { throw new Error('the request was aborted after it was answered') }, { once: true })
                return Promise.resolve(new Response(JSON.stringify({ status: 'cancelled' }), { status: 200 }))
            })
            globalThis.fetch = line as unknown as typeof globalThis.fetch
            const api = new ApiClient('test-token')
            await expect(api.cancelMessage('session-1', 'message-1')).resolves.toEqual({ status: 'cancelled' })

            await vi.advanceTimersByTimeAsync(WRITE_REQUEST_TIMEOUT_MS * 2)
            expect((line.mock.calls[0][1].signal as AbortSignal).aborted).toBe(false)
        } finally {
            vi.useRealTimers()
        }
    })

    it('stops the first attempt\'s wait before refreshing credentials after a 401, so the retry keeps its own error', async () => {
        vi.useFakeTimers()
        try {
            fetchMock
                .mockImplementationOnce(() => new Promise<Response>((resolve) => {
                    setTimeout(() => resolve(new Response('Unauthorized', { status: 401 })), WRITE_REQUEST_TIMEOUT_MS - 5_000)
                }))
                .mockImplementationOnce(() => new Promise<Response>((resolve) => {
                    setTimeout(() => resolve(new Response(JSON.stringify({ error: 'Not found' }), { status: 404 })), 6_000)
                }))
            const api = new ApiClient('stale-token', {
                onUnauthorized: () => new Promise<string>((resolve) => setTimeout(() => resolve('fresh-token'), 2_000)),
            })
            const outcome = settled(api.cancelMessage('session-1', 'message-1'))
            await vi.advanceTimersByTimeAsync(WRITE_REQUEST_TIMEOUT_MS + 5_000)
            expect(await outcome).toMatchObject({
                status: 'rejected',
                reason: expect.objectContaining({ name: 'ApiError', status: 404 }),
            })
        } finally {
            vi.useRealTimers()
        }
    })

    it('returns the hub\'s answer to a send, which says when the message was not taken in', async () => {
        const api = new ApiClient('test-token')
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, cancelledBeforeArrival: true }), { status: 200 }))
        expect(await api.sendMessage('session-1', 'cancelled before it arrived', 'local-1')).toEqual({ ok: true, cancelledBeforeArrival: true })

        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }))
        expect(await api.sendMessage('session-1', 'taken in', 'local-2')).toEqual({ ok: true })
    })

    it('prefers the stable `code` field over the human-readable `error` message in ApiError.code', async () => {
        // Match the shape /sessions/:id/reopen actually returns on a 503.
        fetchMock.mockResolvedValueOnce(
            new Response(
                JSON.stringify({ error: 'No machine online', code: 'no_machine_online' }),
                { status: 503, statusText: 'Service Unavailable' }
            )
        )

        const api = new ApiClient('test-token')
        try {
            await api.reopenSession('session-X')
            expect.unreachable('expected reopenSession to throw')
        } catch (error) {
            expect(error).toBeInstanceOf(ApiError)
            const apiError = error as ApiError
            expect(apiError.status).toBe(503)
            // The stable taxonomy must survive into ApiError.code so callers can
            // branch on `no_machine_online` rather than parsing the message text.
            expect(apiError.code).toBe('no_machine_online')
            expect(apiError.body).toContain('no_machine_online')
        }
    })

    it('falls back to `parsed.error` when `code` is absent (legacy route shape)', async () => {
        fetchMock.mockResolvedValueOnce(
            new Response(
                JSON.stringify({ error: 'something broke' }),
                { status: 500, statusText: 'Internal Server Error' }
            )
        )

        const api = new ApiClient('test-token')
        try {
            await api.reopenSession('session-Y')
            expect.unreachable('expected reopenSession to throw')
        } catch (error) {
            expect(error).toBeInstanceOf(ApiError)
            expect((error as ApiError).code).toBe('something broke')
        }
    })

    it('preserves the structured ambiguous-boundary code for Rewind fallbacks', async () => {
        fetchMock.mockResolvedValueOnce(
            new Response(
                JSON.stringify({
                    error: 'Rewind is unavailable for this Codex history',
                    code: 'ambiguous_native_boundary_fork_safe',
                    hydrateFailed: false
                }),
                { status: 409, statusText: 'Conflict' }
            )
        )

        const api = new ApiClient('test-token')
        await expect(api.rewindConversation('session-1', 'local-1')).rejects.toMatchObject({
            status: 409,
            code: 'ambiguous_native_boundary_fork_safe'
        })
    })

    it('passes the 422 missing-metadata body through unchanged so the UI can show the missing fields', async () => {
        fetchMock.mockResolvedValueOnce(
            new Response(
                JSON.stringify({
                    error: 'Cursor session id is missing from metadata; reopen requires the original cursor chat id',
                    missing: ['cursorSessionId']
                }),
                { status: 422, statusText: 'Unprocessable Entity' }
            )
        )

        const api = new ApiClient('test-token')
        try {
            await api.reopenSession('session-Z')
            expect.unreachable('expected reopenSession to throw')
        } catch (error) {
            expect(error).toBeInstanceOf(ApiError)
            const apiError = error as ApiError
            expect(apiError.status).toBe(422)
            expect(apiError.body).toContain('cursorSessionId')
        }
    })

    it('returns export warnings and sends explicit confirmation for large exports', async () => {
        const warning = {
            type: 'warning',
            count: 20_001,
            limit: 20_000,
            estimatedBytes: 12_345_678
        }
        const payload = {
            schemaVersion: 2,
            exportedAt: 1_762_000_000_000,
            session: { id: 'session-1' },
            messages: [],
            scratchlist: []
        }
        fetchMock
            .mockResolvedValueOnce(new Response(JSON.stringify(warning), { status: 200 }))
            .mockResolvedValueOnce(new Response(JSON.stringify(payload), { status: 200 }))

        const api = new ApiClient('test-token')
        await expect(api.getSessionExport('session-1')).resolves.toEqual(warning)
        await expect(api.getSessionExport('session-1', { force: true })).resolves.toEqual(payload)

        expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/sessions/session-1/export')
        expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/sessions/session-1/export?force=true')
    })

    it('loads the Cursor chat store status for the selected session', async () => {
        fetchMock.mockResolvedValueOnce(
            new Response(JSON.stringify({ onDisk: false, store: null }), { status: 200 })
        )

        const api = new ApiClient('test-token')
        await expect(api.getCursorChatStoreStatus('session cursor')).resolves.toEqual({
            onDisk: false,
            store: null
        })
        expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/sessions/session%20cursor/cursor-chat-store')
    })

    it('generates a title and saves the summary through separate session endpoints', async () => {
        fetchMock
            .mockResolvedValueOnce(new Response(JSON.stringify({ title: 'Generated title' }), { status: 200 }))
            .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }))

        const api = new ApiClient('test-token')
        await expect(api.suggestSessionTitle('session /?#')).resolves.toEqual({ title: 'Generated title' })
        await api.updateSessionSummary('session /?#', 'Generated title')

        expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/sessions/session%20%2F%3F%23/title-suggestion')
        expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: 'POST' })
        expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/sessions/session%20%2F%3F%23/summary')
        expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
            method: 'PATCH',
            body: JSON.stringify({ text: 'Generated title' })
        })
    })

    it('reads the Hub title suggestion capability', async () => {
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
            status: 'ok',
            protocolVersion: 1,
            capabilities: { titleSuggestion: true }
        }), { status: 200 }))

        const api = new ApiClient('test-token')
        await expect(api.getHealth()).resolves.toEqual({
            status: 'ok',
            protocolVersion: 1,
            capabilities: { titleSuggestion: true }
        })
        expect(fetchMock.mock.calls[0]?.[0]).toBe('/health')
    })

    it('loads the batch scratchlist session status', async () => {
        fetchMock.mockResolvedValueOnce(
            new Response(JSON.stringify({ sessionIds: ['session-a', 'session-c'] }), { status: 200 })
        )

        const api = new ApiClient('test-token')
        await expect(api.getScratchlistSessionIds()).resolves.toEqual(['session-a', 'session-c'])
        expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/sessions/scratchlist-status')
    })

    it('lists a session\'s attached jobs and clears one by key through the session-scoped job routes', async () => {
        const job = {
            key: 'import', label: 'Import', status: 'running', heartbeatAt: 1, startedAt: 1, updatedAt: 1
        }
        fetchMock.mockResolvedValueOnce(
            new Response(JSON.stringify({ jobs: [job], primary: job }), { status: 200 })
        )

        const api = new ApiClient('test-token')
        await expect(api.listSessionJobs('session 1')).resolves.toEqual({ jobs: [job], primary: job })
        expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/sessions/session%201/jobs')

        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }))
        await expect(api.deleteSessionJob('session 1', 'import')).resolves.toEqual({ ok: true })
        expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/sessions/session%201/jobs/import')
        expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({ method: 'DELETE' })
    })

    it('asks the machine to re-probe agy only when the caller forces a refresh', async () => {
        fetchMock.mockImplementation(() => Promise.resolve(
            new Response(JSON.stringify({ success: true, availableModels: [] }), { status: 200 })
        ))

        const api = new ApiClient('test-token')
        await api.getMachineAgyModels('machine-1')
        await api.getMachineAgyModels('machine-1', { refresh: true })

        expect(fetchMock.mock.calls[0][0]).toContain('/api/machines/machine-1/agy-models')
        expect(fetchMock.mock.calls[0][0]).not.toContain('refresh')
        expect(fetchMock.mock.calls[1][0]).toContain('/api/machines/machine-1/agy-models?refresh=true')
    })

    it('sends chunked upload init, raw binary chunk, finalize, and abort requests', async () => {
        fetchMock
            .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, uploadId: 'u-1', chunkSize: 4 }), { status: 200 }))
            .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, receivedBytes: 4 }), { status: 200 }))
            .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, path: '/tmp/clip.mp4' }), { status: 200 }))
            .mockResolvedValueOnce(new Response(JSON.stringify({ success: true }), { status: 200 }))

        const api = new ApiClient('test-token')
        await expect(api.initChunkedUpload('session /?#', {
            filename: 'clip.mp4',
            size: 4,
            mimeType: 'video/mp4'
        })).resolves.toMatchObject({ success: true, uploadId: 'u-1' })

        const blob = new Blob([new Uint8Array([1, 2, 3, 4])])
        await expect(api.uploadFileChunk('session /?#', 'u / 1', 0, blob)).resolves.toEqual({
            success: true,
            receivedBytes: 4
        })
        await expect(api.finalizeChunkedUpload('session /?#', 'u / 1')).resolves.toEqual({
            success: true,
            path: '/tmp/clip.mp4'
        })
        await expect(api.abortChunkedUpload('session /?#', 'u / 1')).resolves.toEqual({ success: true })

        expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/sessions/session%20%2F%3F%23/uploads')
        expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: 'POST' })

        expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/sessions/session%20%2F%3F%23/uploads/u%20%2F%201/chunk?index=0')
        const chunkInit = fetchMock.mock.calls[1]?.[1]
        expect(chunkInit?.method).toBe('POST')
        expect(chunkInit?.body).toBe(blob)
        expect((chunkInit?.headers as Headers).get('content-type')).toBe('application/octet-stream')

        expect(fetchMock.mock.calls[2]?.[0]).toBe('/api/sessions/session%20%2F%3F%23/uploads/u%20%2F%201/finalize')
        expect(fetchMock.mock.calls[3]?.[0]).toBe('/api/sessions/session%20%2F%3F%23/uploads/u%20%2F%201/abort')
    })

    it('lists and imports Pi sessions through the selected machine', async () => {
        fetchMock
            .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, sessions: [], machineId: 'machine-1' }), { status: 200 }))
            .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, results: [], machineId: 'machine-1' }), { status: 200 }))
        const api = new ApiClient('test-token')

        await api.getPiSessions('/tmp/project', 'machine-1')
        await api.importPiSessions({ sessionIds: ['pi-1'], cwd: '/tmp/project', machineId: 'machine-1' })

        expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/pi/sessions?cwd=%2Ftmp%2Fproject&machineId=machine-1')
        expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/pi/import-sessions')
        expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
            method: 'POST',
            body: JSON.stringify({ sessionIds: ['pi-1'], cwd: '/tmp/project', machineId: 'machine-1' })
        })
    })

    it('loads the authoritative queued state for encoded session IDs', async () => {
        fetchMock.mockResolvedValueOnce(
            new Response(JSON.stringify({
                queuedLocalIds: ['local-2'],
                invokedLocalMessages: [{ localId: 'local-3', invokedAt: 1_000 }]
            }), { status: 200 })
        )

        const api = new ApiClient('test-token')
        await expect(api.getQueuedState('session /?#', ['local-1', 'local-2'])).resolves.toEqual({
            queuedLocalIds: ['local-2'],
            invokedLocalMessages: [{ localId: 'local-3', invokedAt: 1_000 }]
        })

        const [url, init] = fetchMock.mock.calls[0] ?? []
        expect(url).toBe('/api/sessions/session%20%2F%3F%23/messages/queued-state')
        expect(init).toMatchObject({
            method: 'POST',
            body: JSON.stringify({ localIds: ['local-1', 'local-2'] })
        })
        expect(new Headers(init?.headers).get('content-type')).toBe('application/json')
    })

    it('forwards the selected delivery mode when sending a message', async () => {
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 200 }))

        const api = new ApiClient('test-token')
        await api.sendMessage('session /?#', 'steer this', 'local-1', undefined, null, 'steer')

        const [url, init] = fetchMock.mock.calls[0] ?? []
        expect(url).toBe('/api/sessions/session%20%2F%3F%23/messages')
        expect(init).toMatchObject({
            method: 'POST',
            body: JSON.stringify({
                text: 'steer this',
                localId: 'local-1',
                deliveryMode: 'steer',
            })
        })
    })

    it('posts a steer for a queued message', async () => {
        fetchMock.mockResolvedValueOnce(
            new Response(JSON.stringify({ status: 'steered', localId: 'local-1' }), { status: 200 })
        )

        const api = new ApiClient('test-token')
        await expect(api.steerMessage('session /?#', 'msg-1')).resolves.toEqual({
            status: 'steered',
            localId: 'local-1',
        })

        const [url, init] = fetchMock.mock.calls[0] ?? []
        expect(url).toBe('/api/sessions/session%20%2F%3F%23/messages/msg-1/steer')
        expect(init).toMatchObject({ method: 'POST' })
    })

    it('runs a task now and reads its run history through the task routes', async () => {
        const task = { id: 'task-1', sessionId: 'session-1' }
        fetchMock.mockResolvedValueOnce(
            new Response(JSON.stringify({ task }), { status: 200 })
        )
        const runs = [{ id: 'run-1', sessionId: 'session-1', taskId: 'task-1' }]
        fetchMock.mockResolvedValueOnce(
            new Response(JSON.stringify({ runs }), { status: 200 })
        )

        const api = new ApiClient('test-token')
        await expect(api.runSessionTask('session /1', 'task /1')).resolves.toEqual({ task })
        await expect(api.listSessionTaskRuns('session /1', 20)).resolves.toEqual({ runs })

        const [runUrl, runInit] = fetchMock.mock.calls[0] ?? []
        expect(runUrl).toBe('/api/sessions/session%20%2F1/tasks/task%20%2F1/run')
        expect(runInit).toMatchObject({ method: 'POST' })
        const [historyUrl] = fetchMock.mock.calls[1] ?? []
        expect(historyUrl).toBe('/api/sessions/session%20%2F1/tasks/history?limit=20')
    })

    it('returns what became of a deleted task\'s pending prompt', async () => {
        fetchMock.mockResolvedValueOnce(
            new Response(JSON.stringify({ ok: true, prompt: 'unconfirmed' }), { status: 200 })
        )

        const api = new ApiClient('test-token')
        await expect(api.deleteSessionTask('session-1', 'task-1')).resolves.toEqual({ ok: true, prompt: 'unconfirmed' })

        const [url, init] = fetchMock.mock.calls[0] ?? []
        expect(url).toBe('/api/sessions/session-1/tasks/task-1')
        expect(init).toMatchObject({ method: 'DELETE' })
    })

    it('requests usage buckets in the viewer IANA time zone', async () => {
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 200 }))

        const api = new ApiClient('test-token')
        await api.getUsageSummary('7d', 'America/New_York')

        expect(fetchMock.mock.calls[0]?.[0]).toBe(
            '/api/usage/summary?range=7d&timeZone=America%2FNew_York'
        )
    })

    it('reads one machine\'s recent model calls from the hub, with the machine id encoded and nothing else sent', async () => {
        const record = {
            retainedDays: 7,
            calls: [
                { at: 1_700_000_000_000, sessionId: 'session-1', caller: 'home mac', provider: 'work-mac', gateway: 'src_work001', model: 'qwen4-max', end: 'ok', reason: null, bytesIn: 2048, bytesOut: 40_960, ms: 8_200 },
            ],
        }
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(record), { status: 200 }))

        const api = new ApiClient('test-token')
        await expect(api.getModelCatalogCalls('home mac')).resolves.toEqual(record)

        // A read, not a change: nothing but the query, and the id is encoded as a query value.
        const [url, init] = fetchMock.mock.calls[0] ?? []
        expect(url).toBe('/api/model-catalog/calls?machineId=home%20mac')
        expect(init?.method ?? 'GET').toBe('GET')
        expect(init?.body).toBeUndefined()
    })

    it('lets fetch set the multipart boundary for transcription uploads', async () => {
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ text: 'hello' }), { status: 200 }))

        const api = new ApiClient('test-token')
        const file = new File(['audio'], 'speech.webm', { type: 'audio/webm' })
        await api.transcribeVoice({ file, provider: 'openai', mode: 'standard' })

        const [, init] = fetchMock.mock.calls[0] ?? []
        expect(init?.body).toBeInstanceOf(FormData)
        expect(new Headers(init?.headers).has('content-type')).toBe(false)
    })

    it('preserves an unavailable voice backend response', async () => {
        fetchMock.mockResolvedValueOnce(
            new Response(JSON.stringify({ backend: null, backends: [] }), { status: 200 })
        )

        const api = new ApiClient('test-token')
        await expect(api.fetchVoiceBackend()).resolves.toEqual({ backend: null, backends: [] })
        expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/voice/backend')
    })

    it('reads and updates masked transcription credentials', async () => {
        const status = {
            openai: { configured: true, source: 'settings', hint: '••••cret', editable: true },
            elevenlabs: { configured: false, source: 'none', hint: null, editable: true },
            deepgram: { configured: false, source: 'none', hint: null, editable: true },
            groq: { configured: false, source: 'none', hint: null, editable: true },
            openaiCompatible: {
                configured: false,
                source: 'none',
                baseUrl: null,
                model: null,
                baseUrlEditable: true,
                modelEditable: true,
                apiKey: { configured: false, source: 'none', hint: null, editable: true },
            },
            voiceBackends: {
                elevenlabs: { configured: false, source: 'none', hint: null, editable: true },
                geminiLive: { configured: false, source: 'none', hint: null, editable: true },
                qwenRealtime: { configured: false, source: 'none', hint: null, editable: true },
            },
        }
        fetchMock
            .mockResolvedValueOnce(new Response(JSON.stringify(status), { status: 200 }))
            .mockResolvedValueOnce(new Response(JSON.stringify(status), { status: 200 }))

        const api = new ApiClient('test-token')
        await expect(api.fetchTranscriptionCredentials()).resolves.toEqual(status)
        expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/voice/transcription/credentials')

        await expect(api.updateTranscriptionCredentials({ openai: 'sk-test' })).resolves.toEqual(status)
        const [, init] = fetchMock.mock.calls[1] ?? []
        expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/voice/transcription/credentials')
        expect(init?.method).toBe('PUT')
        expect(init?.body).toBe(JSON.stringify({ openai: 'sk-test' }))
    })

    it('sends what the page has read with keepalive, as it is told when the page goes away', async () => {
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ readState: { readRevision: 7, version: 1, manualUnread: false } }), { status: 200 }))

        const api = new ApiClient('test-token')
        await api.updateSessionReadState('session-1', { type: 'read', readRevision: 7, expectedVersion: 0 })

        const [url, init] = fetchMock.mock.calls[0] ?? []
        expect(url).toBe('/api/sessions/session-1/read-state')
        expect(init).toMatchObject({ method: 'PUT', keepalive: true })
    })

    it('sends visibility updates with keepalive so hidden transitions survive page suspension', async () => {
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }))

        const api = new ApiClient('test-token')
        await api.setVisibility({ subscriptionId: 'sub-1', visibility: 'hidden' })

        const [url, init] = fetchMock.mock.calls[0] ?? []
        expect(url).toBe('/api/visibility')
        expect(init).toMatchObject({
            method: 'POST',
            keepalive: true,
            body: JSON.stringify({ subscriptionId: 'sub-1', visibility: 'hidden' }),
        })
    })
})

describe('ApiClient session content search', () => {
    it('uses the opt-in content-search endpoint with encoded query, limit, and session scope', async () => {
        const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
            new Response(JSON.stringify({ results: [] }), { status: 200 })
        )
        try {
            const api = new ApiClient('test-token')
            await api.searchSessionContent(' cache search ', 12, undefined, ['session /?#', 'session /?#', 'other'])
            const request = fetchMock.mock.calls[0]?.[0]
            const init = fetchMock.mock.calls[0]?.[1]
            expect(String(request)).toBe('/api/sessions/content-search')
            expect(init?.method).toBe('POST')
            expect(init?.body).toBe(JSON.stringify({
                query: 'cache search',
                limit: 12,
                sessionIds: ['session /?#', 'other']
            }))
        } finally {
            fetchMock.mockRestore()
        }
    })

    it('chunks oversized session scopes and merges results before applying the limit', async () => {
        const requests: string[][] = []
        const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
            const body = JSON.parse(String(init?.body)) as { sessionIds: string[] }
            requests.push(body.sessionIds)
            const resultSessionId = body.sessionIds.at(-1) ?? ''
            const index = Number(resultSessionId.match(/session-(\d+)/)?.[1] ?? 0)
            return new Response(JSON.stringify({
                results: [{
                    session: { id: resultSessionId, updatedAt: index },
                    match: { messageId: `message-${index}`, role: 'user', seq: index, createdAt: index, snippet: `hit-${index}`, truncated: false }
                }],
                hasPotentiallyIncompleteResults: body.sessionIds.some(id => id.startsWith('session-0-'))
            }), { status: 200 })
        })

        try {
            const sessionIds = Array.from({ length: 7_000 }, (_, index) =>
                `session-${index}-${'x'.repeat(32)}`
            )
            const api = new ApiClient('test-token')
            const response = await api.searchSessionContent('cache', 2, undefined, sessionIds)

            expect(requests.length).toBeGreaterThan(1)
            expect(requests.flat()).toHaveLength(sessionIds.length)
            expect(Math.max(...requests.map(chunk => new TextEncoder().encode(JSON.stringify(chunk)).byteLength)))
                .toBeLessThan(192 * 1024)
            const expectedTopIds = requests
                .map(chunk => Number(chunk.at(-1)?.match(/session-(\d+)/)?.[1] ?? 0))
                .sort((a, b) => b - a)
                .slice(0, 2)
            expect(response.results.map(result => result.match.messageId)).toEqual([
                ...expectedTopIds.map(index => `message-${index}`)
            ])
            expect(response.hasPotentiallyIncompleteResults).toBe(true)
        } finally {
            fetchMock.mockRestore()
        }
    })

    it('requests an encoded message context endpoint', async () => {
        const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
            new Response(JSON.stringify(null), { status: 200 })
        )
        try {
            const api = new ApiClient('test-token')
            await expect(api.getMessageContext('session /?#', 'message /?#')).resolves.toBeNull()
            expect(fetchMock.mock.calls[0]?.[0]).toBe(
                '/api/sessions/session%20%2F%3F%23/messages/message%20%2F%3F%23/context'
            )
        } finally {
            fetchMock.mockRestore()
        }
    })

    it('loads all matching messages for an opened session', async () => {
        const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
            new Response(JSON.stringify({ matches: [], total: 0 }), { status: 200 })
        )
        try {
            const api = new ApiClient('test-token')
            await api.searchSessionContentMatches('session /?#', ' cache search ', 42)
            const request = fetchMock.mock.calls[0]?.[0]
            expect(String(request)).toContain(
                '/api/sessions/session%20%2F%3F%23/content-search?query=cache+search&limit=42'
            )
        } finally {
            fetchMock.mockRestore()
        }
    })
})

describe('ApiClient Kimi session model discovery', () => {
    let originalFetch: typeof globalThis.fetch
    let fetchMock: ReturnType<typeof vi.fn>

    beforeEach(() => {
        originalFetch = globalThis.fetch
        fetchMock = vi.fn()
        globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch
    })

    afterEach(() => {
        globalThis.fetch = originalFetch
    })

    it('requests the running session instead of the machine kimi-models endpoint', async () => {
        const catalog = {
            success: true,
            availableModels: [
                { modelId: 'GLM-5.3-flash', name: 'thehive / GLM-5.3-flash', provider: 'thehive' }
            ],
            currentModelId: 'GLM-5.3-flash'
        }
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(catalog), { status: 200 }))

        const api = new ApiClient('test-token')
        await expect(api.getSessionKimiModels('session/1')).resolves.toEqual(catalog)
        expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/sessions/session%2F1/kimi-models')
    })
})

describe('ApiClient auth proxy redirect', () => {
    let originalFetch: typeof globalThis.fetch
    let fetchMock: ReturnType<typeof vi.fn>

    beforeEach(() => {
        originalFetch = globalThis.fetch
        fetchMock = vi.fn()
        globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch
    })

    afterEach(() => {
        globalThis.fetch = originalFetch
    })

    const opaqueRedirect = () => ({ type: 'opaqueredirect', status: 0, ok: false }) as Response

    // Every hub call site must classify an auth-proxy redirect instead of
    // surfacing the browser's opaque `Failed to fetch`.
    const callSites: Array<{ name: string; run: (api: ApiClient) => Promise<unknown> }> = [
        { name: 'authenticate', run: (api) => api.authenticate({ accessToken: 'token' }) },
        { name: 'bind', run: (api) => api.bind({ initData: 'init', accessToken: 'token' }) },
        { name: 'getSessions', run: (api) => api.getSessions() },
        {
            name: 'getGeneratedImageBlob',
            run: (api) => api.getGeneratedImageBlob('session-1', 'image-1')
        },
        { name: 'migrateCursorSessionToAcp', run: (api) => api.migrateCursorSessionToAcp('session-1') },
        { name: 'bridgeModelError', run: (api) => api.bridgeModelError('session-1', 'evt-1') },
        {
            name: 'fetchScratchlistAttachmentBlob',
            run: (api) => api.fetchScratchlistAttachmentBlob('session-1', 'attachment-1')
        },
        {
            name: 'fetchMessageAttachmentPreviewBlob',
            run: (api) => api.fetchMessageAttachmentPreviewBlob('session-1', 'message-1', 'attachment-1')
        }
    ]

    it('fetchMessageAttachmentPreviewBlob requests the on-demand preview route and returns the image bytes', async () => {
        fetchMock.mockResolvedValueOnce(new Response('jpeg-bytes', { status: 200, headers: { 'Content-Type': 'image/jpeg' } }))
        const controller = new AbortController()

        const api = new ApiClient('test-token', { baseUrl: 'https://hub.example' })
        const blob = await api.fetchMessageAttachmentPreviewBlob('session-1', 'message-1', 'attachment-1', controller.signal)

        expect(blob.size).toBe('jpeg-bytes'.length)
        expect(fetchMock.mock.calls[0][0]).toBe(
            'https://hub.example/api/sessions/session-1/messages/message-1/attachments/attachment-1/preview'
        )
        expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: 'manual', signal: controller.signal })
    })

    it.each(callSites)('$name rejects with AuthProxyRedirectError', async ({ run }) => {
        fetchMock
            .mockResolvedValueOnce(opaqueRedirect())
            .mockRejectedValueOnce(new TypeError('Failed to fetch'))

        const api = new ApiClient('test-token', { baseUrl: 'https://hub.example' })
        await expect(run(api)).rejects.toBeInstanceOf(AuthProxyRedirectError)
    })

    it('getGeneratedImageBlob rejects with AuthProxyRedirectError on the 304 cache re-read', async () => {
        fetchMock
            .mockResolvedValueOnce({ type: 'basic', status: 304, ok: false } as Response)
            .mockResolvedValueOnce(opaqueRedirect())
            .mockRejectedValueOnce(new TypeError('Failed to fetch'))

        const api = new ApiClient('test-token', { baseUrl: 'https://hub.example' })
        await expect(api.getGeneratedImageBlob('session-1', 'image-1')).rejects.toBeInstanceOf(AuthProxyRedirectError)
        expect(fetchMock.mock.calls[1][1]).toMatchObject({ cache: 'force-cache', redirect: 'manual' })
    })

    it('getGeneratedImageBlob times out after GENERATED_IMAGE_TIMEOUT_MS with ApiTimeoutError', async () => {
        vi.useFakeTimers()
        try {
            expect(GENERATED_IMAGE_TIMEOUT_MS).toBe(25_000)
            const hang = hangingFetch()
            vi.stubGlobal('fetch', hang)

            const api = new ApiClient('test-token', { baseUrl: 'https://hub.example' })
            const outcome = settled(api.getGeneratedImageBlob('session-1', 'image-1'))

            await vi.advanceTimersByTimeAsync(GENERATED_IMAGE_TIMEOUT_MS - 1)
            expect(hang.mock.calls[0]?.[1]?.signal?.aborted).toBe(false)

            await vi.advanceTimersByTimeAsync(1)
            const result = await outcome
            expect(result.status).toBe('rejected')
            expect(result.reason).toBeInstanceOf(ApiTimeoutError)
            expect((result.reason as ApiTimeoutError).timeoutMs).toBe(GENERATED_IMAGE_TIMEOUT_MS)
            expect((result.reason as ApiTimeoutError).method).toBe('GET')
        } finally {
            vi.useRealTimers()
        }
    })

    it('getGeneratedImageBlob merges caller signal and propagates caller abort without turning it into ApiTimeoutError', async () => {
        vi.useFakeTimers()
        try {
            const hang = hangingFetch()
            vi.stubGlobal('fetch', hang)

            const api = new ApiClient('test-token', { baseUrl: 'https://hub.example' })
            const controller = new AbortController()
            const outcome = settled(api.getGeneratedImageBlob('session-1', 'image-1', { signal: controller.signal }))

            await vi.advanceTimersByTimeAsync(5_000)
            const cancelReason = new DOMException('left viewport', 'AbortError')
            controller.abort(cancelReason)

            const result = await outcome
            expect(result.status).toBe('rejected')
            expect(result.reason).toBe(cancelReason)
            expect(result.reason).not.toBeInstanceOf(ApiTimeoutError)
        } finally {
            vi.useRealTimers()
        }
    })

    it('getGeneratedImageBlob surfaces 504 and 503 as ApiError with status and parsed error code', async () => {
        fetchMock.mockResolvedValueOnce(
            new Response(JSON.stringify({ error: 'Agent timed out', code: 'rpc_timeout' }), { status: 504 })
        )
        const api = new ApiClient('test-token', { baseUrl: 'https://hub.example' })

        let caught: unknown
        try {
            await api.getGeneratedImageBlob('session-1', 'image-1')
        } catch (err) {
            caught = err
        }
        expect(caught).toBeInstanceOf(ApiError)
        expect((caught as ApiError).status).toBe(504)
        expect((caught as ApiError).code).toBe('rpc_timeout')
    })

    // An auth gateway can answer a POST with an HTML sign-in page at status
    // 200. Treating that as a successful enqueue latches the banner into
    // "Bridging…" forever while no CLI request was ever made.
    it('bridgeModelError rejects a 200 HTML response instead of reporting ok', async () => {
        fetchMock.mockResolvedValueOnce(
            new Response('<!doctype html><title>Sign in</title>', {
                status: 200,
                headers: { 'content-type': 'text/html' }
            })
        )

        const api = new ApiClient('test-token', { baseUrl: 'https://hub.example' })
        await expect(api.bridgeModelError('session-1', 'evt-1')).rejects.toBeInstanceOf(ApiError)
    })

    it('bridgeModelError returns the hub refusal outcome on 409', async () => {
        fetchMock.mockResolvedValueOnce(
            new Response(JSON.stringify({ ok: false, reason: 'not_bridgeable' }), { status: 409 })
        )

        const api = new ApiClient('test-token', { baseUrl: 'https://hub.example' })
        await expect(api.bridgeModelError('session-1', 'evt-1'))
            .resolves.toEqual({ ok: false, reason: 'not_bridgeable' })
    })

    it('bridgeModelError reports success only for the hub ok envelope', async () => {
        fetchMock.mockResolvedValueOnce(
            new Response(JSON.stringify({ ok: true }), { status: 200 })
        )

        const api = new ApiClient('test-token', { baseUrl: 'https://hub.example' })
        await expect(api.bridgeModelError('session-1', 'evt-1'))
            .resolves.toEqual({ ok: true, reason: undefined })
    })
})

describe('ApiClient message paging: a short latest page asks the hub for context', () => {
    let originalFetch: typeof globalThis.fetch
    let fetchMock: ReturnType<typeof vi.fn>
    const emptyPage = () => new Response(
        JSON.stringify({ success: true, data: { messages: [], page: { hasMore: false } } }),
        { status: 200 }
    )
    const urlOf = (call: number) => String(fetchMock.mock.calls[call]?.[0])

    beforeEach(() => {
        originalFetch = globalThis.fetch
        fetchMock = vi.fn().mockImplementation(() => Promise.resolve(emptyPage()))
        globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch
    })

    afterEach(() => {
        globalThis.fetch = originalFetch
    })

    it('asks the hub to widen a short latest page when it holds no conversation row', async () => {
        const api = new ApiClient('test-token')
        await api.getMessages('session-1', { limit: 20 })

        // A tail of pure tool activity renders as one collapsed card; the hub then
        // answers with the full page, sparing a second, serial context request.
        expect(urlOf(0)).toBe('/api/sessions/session-1/messages?limit=20&minConversation=1&withRowHashes=1')
    })

    it('leaves full pages, cursor pages and unbounded requests alone', async () => {
        const api = new ApiClient('test-token')
        await api.getMessages('session-1', { limit: 200 })
        await api.getMessages('session-1', { beforeAt: 10, beforeSeq: 10, limit: 200 })
        await api.getMessages('session-1', { afterAt: 5, afterSeq: 5, epoch: 1, limit: 200 })
        await api.getMessages('session-1', { afterAt: 5, afterSeq: 5, untilAt: 9, untilSeq: 9, limit: 20 })
        await api.getMessages('session-1', {})

        // (Tail pages also ask for row fingerprints — `withRowHashes` — which is
        // the reconcile's concern, covered in client.reconcile.test.ts.)
        expect(urlOf(0)).toBe('/api/sessions/session-1/messages?limit=200&withRowHashes=1')
        expect(urlOf(1)).toBe('/api/sessions/session-1/messages?beforeAt=10&beforeSeq=10&limit=200')
        expect(urlOf(2)).toBe('/api/sessions/session-1/messages?afterAt=5&afterSeq=5&epoch=1&limit=200&withRowHashes=1')
        expect(urlOf(3)).toBe('/api/sessions/session-1/messages?afterAt=5&afterSeq=5&untilAt=9&untilSeq=9&limit=20&withRowHashes=1')
        expect(urlOf(4)).toBe('/api/sessions/session-1/messages')
    })

    it('honours an explicit threshold', async () => {
        const api = new ApiClient('test-token')
        await api.getMessages('session-1', { limit: 200, minConversation: 4 })

        expect(urlOf(0)).toBe('/api/sessions/session-1/messages?limit=200&minConversation=4&withRowHashes=1')
    })
})

it('passes an authentication cancellation signal through the auth proxy transport', async () => {
    const controller = new AbortController()
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ token: 'fixture', user: { id: 'u1' } })))
    try {
        await new ApiClient('', { baseUrl: 'https://hub.test' }).authenticate({ accessToken: 'fixture' }, { signal: controller.signal })
        expect(fetch.mock.calls[0]?.[1]?.signal).toBe(controller.signal)
    } finally { fetch.mockRestore() }
})

describe('ApiClient multi-origin transport failover (OPT-26)', () => {
    it('routes requests to activeTransportOrigin after consecutive network failures while keeping logicalHubOrigin and ReadStateScope fixed', async () => {
        const { EndpointPool } = await import('@/lib/endpointPool')
        const jwtPayload = btoa(JSON.stringify({ ns: 'default' }))
        const token = `hdr.${jwtPayload}.sig`

        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
            const url = String(input)
            if (url.startsWith('https://primary.hub.test/')) {
                throw new TypeError('Failed to fetch')
            }
            if (url === 'https://backup.hub.test/health') {
                return new Response(JSON.stringify({ ok: true }), { status: 200 })
            }
            if (url === 'https://backup.hub.test/api/sessions') {
                return new Response(JSON.stringify({ sessions: [] }), { status: 200 })
            }
            return new Response('unexpected', { status: 500 })
        })

        const pool = new EndpointPool({
            logicalHubOrigin: 'https://primary.hub.test',
            fallbackOrigins: ['https://backup.hub.test'],
            failoverThreshold: 3,
            fetchImpl: fetchSpy as unknown as typeof fetch
        })

        try {
            const api = new ApiClient(token, {
                baseUrl: 'https://primary.hub.test',
                endpointPool: pool
            })
            const scopeBefore = api.getReadStateScope()

            for (let i = 0; i < 3; i++) {
                await expect(api.getSessions()).rejects.toThrow(TypeError)
            }
            for (let i = 0; i < 6; i++) await Promise.resolve()

            expect(pool.getActiveOrigin()).toBe('https://backup.hub.test')
            expect(api.getActiveTransportOrigin()).toBe('https://backup.hub.test')
            expect(api.getLogicalHubOrigin()).toBe('https://primary.hub.test')
            // ReadStateScope MUST remain anchored to logicalHubOrigin!
            expect(api.getReadStateScope()).toBe(scopeBefore)

            const sessions = await api.getSessions()
            expect(sessions).toEqual({ sessions: [] })
            expect(fetchSpy).toHaveBeenCalledWith('https://backup.hub.test/api/sessions', expect.anything())
        } finally {
            pool.dispose()
            fetchSpy.mockRestore()
        }
    })

    it('does not trigger failover on business 4xx responses from primary', async () => {
        const { EndpointPool } = await import('@/lib/endpointPool')
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
            new Response(JSON.stringify({ error: 'Not found' }), { status: 404, statusText: 'Not Found' })
        )
        const pool = new EndpointPool({
            logicalHubOrigin: 'https://primary.hub.test',
            fallbackOrigins: ['https://backup.hub.test'],
            failoverThreshold: 2,
            fetchImpl: fetchSpy as unknown as typeof fetch
        })

        try {
            const api = new ApiClient('test-token', {
                baseUrl: 'https://primary.hub.test',
                endpointPool: pool
            })
            for (let i = 0; i < 4; i++) {
                await expect(api.getSessions()).rejects.toThrow(/404/)
            }
            expect(pool.getActiveOrigin()).toBe('https://primary.hub.test')
            expect(pool.getConsecutiveFailures()).toBe(0)
        } finally {
            pool.dispose()
            fetchSpy.mockRestore()
        }
    })
})

describe('ApiClient multi-origin transport failover with the hub\'s own 5xx', () => {
    // The settings page asks for the model catalog's status every 5 s. When the hub cannot read its settings to say
    // what state the list is in it answers 503 with its own sentence and `catalog-status-unavailable`: the hub is up,
    // and answered through this origin. Three of those in a row must not read as the origin failing — the pool would
    // move the page to another entry, and back, and re-open both event streams with each move.
    const hubSentence = 'The status of the model catalog could not be read: disk I/O error'
    const ownAnswer = () => new Response(
        JSON.stringify({ error: hubSentence, code: 'catalog-status-unavailable' }),
        { status: 503, statusText: 'Service Unavailable' }
    )
    const backupHealth = () => new Response(JSON.stringify({ ok: true }), { status: 200 })

    async function poolOver(fetchSpy: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) {
        const { EndpointPool } = await import('@/lib/endpointPool')
        return new EndpointPool({
            logicalHubOrigin: 'https://primary.hub.test',
            fallbackOrigins: ['https://backup.hub.test'],
            failoverThreshold: 3,
            fetchImpl: fetchSpy as unknown as typeof fetch
        })
    }

    it('does not count a 503 the hub answers with its own error body toward failover: the origin carried the answer', async () => {
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => (
            String(input) === 'https://backup.hub.test/health' ? backupHealth() : ownAnswer()
        ))
        const pool = await poolOver(fetchSpy)
        try {
            const api = new ApiClient('test-token', { baseUrl: 'https://primary.hub.test', endpointPool: pool })
            for (let i = 0; i < 6; i++) {
                await expect(api.getModelCatalog()).rejects.toThrow(/could not be read/)
            }
            for (let i = 0; i < 6; i++) await Promise.resolve()
            expect(pool.getActiveOrigin()).toBe('https://primary.hub.test')
            expect(pool.getConsecutiveFailures()).toBe(0)
            expect(fetchSpy.mock.calls.some(([input]) => String(input).startsWith('https://backup.hub.test'))).toBe(false)
        } finally {
            pool.dispose()
            fetchSpy.mockRestore()
        }
    })

    it('counts a 503 that no hub answered, an empty body or a proxy\'s page, toward failover, as before', async () => {
        const bodies = ['', '<html><head><title>503 Service Temporarily Unavailable</title></head><body><center><h1>503 Service Temporarily Unavailable</h1></center></body></html>']
        for (const body of bodies) {
            const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => (
                String(input) === 'https://backup.hub.test/health'
                    ? backupHealth()
                    : new Response(body, { status: 503, statusText: 'Service Temporarily Unavailable' })
            ))
            const pool = await poolOver(fetchSpy)
            try {
                const api = new ApiClient('test-token', { baseUrl: 'https://primary.hub.test', endpointPool: pool })
                for (let i = 0; i < 3; i++) {
                    await expect(api.getModelCatalog()).rejects.toThrow(/503/)
                }
                for (let i = 0; i < 6; i++) await Promise.resolve()
                expect(pool.getActiveOrigin(), `body ${JSON.stringify(body.slice(0, 20))}`).toBe('https://backup.hub.test')
            } finally {
                pool.dispose()
                fetchSpy.mockRestore()
            }
        }
    })

    it('forgets the origin\'s earlier failures once the hub answers through it, whatever it says', async () => {
        let attempts = 0
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
            if (String(input) === 'https://backup.hub.test/health') return backupHealth()
            attempts += 1
            // Two the origin did not carry, then the hub's own 503: it answered from then on.
            if (attempts <= 2) throw new TypeError('Failed to fetch')
            return ownAnswer()
        })
        const pool = await poolOver(fetchSpy)
        try {
            const api = new ApiClient('test-token', { baseUrl: 'https://primary.hub.test', endpointPool: pool })
            for (let i = 0; i < 5; i++) {
                await expect(api.getModelCatalog()).rejects.toThrow()
            }
            for (let i = 0; i < 6; i++) await Promise.resolve()
            expect(pool.getConsecutiveFailures()).toBe(0)
            expect(pool.getActiveOrigin()).toBe('https://primary.hub.test')
        } finally {
            pool.dispose()
            fetchSpy.mockRestore()
        }
    })
})

describe('ApiClient counts each failed request to the endpoint pool once', () => {
    // The pool moves the page to another entry after `failoverThreshold` (3) failures in a row. A failed answer used to be
    // told to it twice — once with its status, and once more as the error thrown for it — so two requests read as three: the
    // entry changed on the second, and both event streams were re-opened before a third request could have shown otherwise.
    const pageBodied = () => new Response(
        '<html><body><h1>503 Service Temporarily Unavailable</h1></body></html>',
        { status: 503, statusText: 'Service Temporarily Unavailable' }
    )
    // Every reader that notes an answer with its status inside its own try: a JSON request, a generated image, an attachment blob.
    const readers: Array<[string, (api: ApiClient) => Promise<unknown>]> = [
        ['a JSON request', (api) => api.getModelCatalog()],
        ['a generated image', (api) => api.getGeneratedImageBlob('session-1', 'img-1')],
        ['an attachment blob', (api) => api.fetchMessageAttachmentPreviewBlob('session-1', 'msg-1', 'att-1')],
    ]

    async function poolOver(fetchSpy: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) {
        const { EndpointPool } = await import('@/lib/endpointPool')
        return new EndpointPool({
            logicalHubOrigin: 'https://primary.hub.test',
            fallbackOrigins: ['https://backup.hub.test'],
            failoverThreshold: 3,
            fetchImpl: fetchSpy as unknown as typeof fetch
        })
    }

    it.each(readers)('counts two failed answers in a row as two for %s and leaves the page where it is, and moves it on the third', async (_reader, read) => {
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => (
            String(input) === 'https://backup.hub.test/health'
                ? new Response(JSON.stringify({ ok: true }), { status: 200 })
                : pageBodied()
        ))
        const pool = await poolOver(fetchSpy)
        try {
            const api = new ApiClient('test-token', { baseUrl: 'https://primary.hub.test', endpointPool: pool })
            for (let i = 1; i <= 2; i++) {
                await expect(read(api)).rejects.toThrow(/503/)
            }
            for (let i = 0; i < 6; i++) await Promise.resolve()
            expect(pool.getActiveOrigin()).toBe('https://primary.hub.test')
            expect(pool.getConsecutiveFailures()).toBe(2)
            expect(fetchSpy.mock.calls.some(([input]) => String(input).startsWith('https://backup.hub.test'))).toBe(false)

            await expect(read(api)).rejects.toThrow(/503/)
            for (let i = 0; i < 6; i++) await Promise.resolve()
            expect(pool.getActiveOrigin()).toBe('https://backup.hub.test')
        } finally {
            pool.dispose()
            fetchSpy.mockRestore()
        }
    })

    it('still counts, once, an answer whose status came and whose body did not', async () => {
        vi.useFakeTimers()
        try {
            const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
                const signal = init?.signal
                // The status came; the body is held on the line until the page gives the request up.
                return new Response(new ReadableStream<Uint8Array>({
                    start(controller) {
                        signal?.addEventListener('abort', () => controller.error(signal.reason), { once: true })
                    },
                }), { status: 200 })
            })
            const pool = await poolOver(fetchSpy)
            try {
                const api = new ApiClient('test-token', { baseUrl: 'https://primary.hub.test', endpointPool: pool })
                const outcome = settled(api.getModelCatalog())
                await vi.advanceTimersByTimeAsync(READ_REQUEST_TIMEOUT_MS)
                expect(await outcome).toMatchObject({ status: 'rejected', reason: { name: 'ApiTimeoutError', timedOut: true } })
                for (let i = 0; i < 6; i++) await Promise.resolve()
                expect(pool.getConsecutiveFailures()).toBe(1)
                expect(pool.getActiveOrigin()).toBe('https://primary.hub.test')
            } finally {
                pool.dispose()
                fetchSpy.mockRestore()
            }
        } finally {
            vi.useRealTimers()
        }
    })
})

describe('R3-12 previewMode & getMessage API client support', () => {
    it('appends previewMode=1 only when previewMode is true and fetches full message via GET /api/sessions/:id/messages/:messageId', async () => {
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
            const url = String(input)
            if (url.includes('/messages/msg-42')) {
                return new Response(JSON.stringify({
                    message: {
                        id: 'msg-42',
                        seq: 42,
                        localId: null,
                        content: { role: 'agent', content: { type: 'text', text: 'full content' } },
                        createdAt: 1_000
                    }
                }), { status: 200, headers: { 'content-type': 'application/json' } })
            }
            return new Response(JSON.stringify({
                messages: [],
                page: {
                    limit: 20,
                    hasMore: false,
                    nextBeforeSeq: null,
                    nextBeforeAt: null,
                    nextAfterSeq: null,
                    nextAfterAt: null,
                    epoch: 1
                }
            }), { status: 200, headers: { 'content-type': 'application/json' } })
        })
        try {
            const api = new ApiClient('test-token', { baseUrl: 'https://primary.hub.test' })
            await api.getMessages('sess-1', { limit: 20, previewMode: true })
            await api.getMessages('sess-1', { limit: 20 })
            const full = await api.getMessage('sess-1', 'msg-42')

            const urls = fetchSpy.mock.calls.map(([input]) => String(input))
            expect(urls[0]).toContain('previewMode=1')
            expect(urls[1]).not.toContain('previewMode=')
            expect(urls[2]).toBe('https://primary.hub.test/api/sessions/sess-1/messages/msg-42')
            expect(full.message.id).toBe('msg-42')
        } finally {
            fetchSpy.mockRestore()
        }
    })
})

describe('ApiClient read-state scope', () => {
    it('names an opaque token (the hub CLI token is 64 hex characters, no JWT) by a fingerprint', () => {
        // Reading `ns` off such a token threw, so the scope was null and every fold the web list saved was dropped.
        const token = '0123456789abcdef'.repeat(4)
        const api = new ApiClient(token)
        const scope = api.getReadStateScope()
        expect(scope).not.toBeNull()
        expect(scope).toContain(token.length.toString())
        // The token itself never becomes part of a storage key.
        expect(scope).not.toContain(token)
        // Stable for the same account and hub…
        expect(api.getReadStateScope()).toBe(scope)
        // …and apart from another token on the same hub.
        expect(new ApiClient('fedcba9876543210'.repeat(4)).getReadStateScope()).not.toBe(scope)
    })

    it('keeps a web JWT scope in its namespace, as it always was', () => {
        const segment = btoa(JSON.stringify({ uid: 1, ns: 'mine' })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
        const api = new ApiClient(`header.${segment}.signature`)
        expect(JSON.parse(api.getReadStateScope()!)).toEqual([window.location.origin, 'mine'])
        const noNamespace = btoa(JSON.stringify({ uid: 1 })).replace(/=+$/, '')
        expect(JSON.parse(new ApiClient(`header.${noNamespace}.signature`).getReadStateScope()!)).toEqual([window.location.origin, 'default'])
    })

    it('has no scope without a token', () => {
        expect(new ApiClient('').getReadStateScope()).toBeNull()
    })
})
