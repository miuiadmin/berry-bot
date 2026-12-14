import { act, renderHook } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { PropsWithChildren } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import type { ApiClient } from '@/api/client'
import type { SessionSummary } from '@/types/api'
import * as warmCache from '@/lib/warmSessionCache'
import * as offline from '@/lib/offlineCache'
import { useEagerSessionPrefetch } from './useEagerSessionPrefetch'

function row(id: string, active = false): SessionSummary {
    return { id, active } as unknown as SessionSummary
}

function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (error: unknown) => void
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
    return { promise, resolve, reject }
}

const previewPage = (id: string) => ({
    messages: [{ id, content: { role: 'user', content: { type: 'text', text: 'hi' } } }],
    page: { direction: 'latest', limit: 20, epoch: 3, hasMore: true, nextBeforeSeq: 7, nextBeforeAt: 900,
        nextAfterSeq: null, nextAfterAt: null, snapshotHeadSeq: 12, snapshotHeadAt: 1500, reset: false }
})

type PreviewItem =
    | { sessionId: string; status: 'changed'; next: string; data: ReturnType<typeof previewPage> }
    | { sessionId: string; status: 'hit'; next: string }
    | { sessionId: string; status: 'unavailable' | 'deferred' }

let queryClient: QueryClient

function setup(api: ApiClient, sessions: SessionSummary[], options: { baseline?: boolean } = {}) {
    const wrapper = ({ children }: PropsWithChildren) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    return renderHook(
        ({ list }: { list: SessionSummary[] }) => useEagerSessionPrefetch(api, list, true, options.baseline ?? false, true),
        { wrapper, initialProps: { list: sessions } }
    )
}

describe('preview batch warmup', () => {
    let warmMessages: ReturnType<typeof vi.fn>
    let fetchSessionPreviews: ReturnType<typeof vi.fn>
    let previewBatchAvailable: ReturnType<typeof vi.fn>
    let api: ApiClient
    let disk: ReturnType<typeof vi.spyOn>
    let base: ReturnType<typeof vi.spyOn>
    let seeded: ReturnType<typeof vi.spyOn>
    let stored: MockInstance<typeof warmCache.saveSessionPreview>

    const batchApi = () => {
        previewBatchAvailable = vi.fn(() => true)
        fetchSessionPreviews = vi.fn()
        warmMessages = vi.fn(async () => undefined)
        const transport = {
            warmMessages,
            getSession: vi.fn(async (id: string) => ({ session: { id } })),
            previewBatchAvailable,
            fetchSessionPreviews
        }
        return transport as unknown as ApiClient
    }

    const changed = (sessionId: string, next = `${sessionId}-next`): PreviewItem =>
        ({ sessionId, status: 'changed', next, data: previewPage(sessionId) })

    beforeEach(() => {
        vi.useFakeTimers()
        queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        api = batchApi()
        disk = vi.spyOn(offline, 'getActiveOfflineCacheScope').mockReturnValue('hub:a')
        vi.spyOn(offline, 'isIndexedDbAvailable').mockReturnValue(true)
        base = vi.spyOn(warmCache, 'sessionPreviewBase').mockResolvedValue(undefined)
        seeded = vi.spyOn(warmCache, 'hasWarmSessionPage').mockResolvedValue(false)
        stored = vi.spyOn(warmCache, 'saveSessionPreview').mockResolvedValue(undefined)
        vi.spyOn(warmCache, 'saveWarmSessionPage').mockResolvedValue(undefined)
    })

    afterEach(() => {
        vi.restoreAllMocks()
        vi.useRealTimers()
    })

    it('carries the queued page work in one POST and stores the changed previews', async () => {
        fetchSessionPreviews.mockResolvedValueOnce({
            contract: 1, items: [changed('s1'), changed('s2'), changed('s3')]
        })
        const list = [row('s1'), row('s2'), row('s3')]
        const hook = setup(api, list)
        await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })

        expect(fetchSessionPreviews).toHaveBeenCalledTimes(1)
        expect(fetchSessionPreviews.mock.calls[0]![0]).toEqual([
            { sessionId: 's1' }, { sessionId: 's2' }, { sessionId: 's3' }
        ])
        expect(warmMessages).not.toHaveBeenCalled()
        expect(stored).toHaveBeenCalledTimes(3)
        const saved = stored.mock.calls
        expect(saved.map(call => call[1])).toEqual(['s1', 's2', 's3'])
        expect(saved[0]![3]).toEqual(previewPage('s1'))
        expect(saved[0]![4]).toBe('s1-next')
        expect(saved[0]![2]).toEqual(expect.any(String))
        // The answered batch is this version's warm work: nothing re-asks it.
        await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
        expect(fetchSessionPreviews).toHaveBeenCalledTimes(1)
        hook.unmount()
    })

    it('takes at most eight sessions per batch, and the next batch covers the rest', async () => {
        const pending = deferred<unknown>()
        fetchSessionPreviews.mockReturnValueOnce(pending.promise)
        const list = Array.from({ length: 12 }, (_, i) => row(`s${i}`))
        const hook = setup(api, list, { baseline: true })
        await act(async () => { await vi.advanceTimersByTimeAsync(500) })
        expect(fetchSessionPreviews).toHaveBeenCalledTimes(1)
        expect(fetchSessionPreviews.mock.calls[0]![0]).toHaveLength(8)
        fetchSessionPreviews.mockResolvedValueOnce({ contract: 1, items: [] })
        await act(async () => { pending.resolve({ contract: 1, items: [] }) })
        await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
        expect(fetchSessionPreviews).toHaveBeenCalledTimes(2)
        expect(fetchSessionPreviews.mock.calls[1]![0]).toHaveLength(4)
        hook.unmount()
    })

    it('presents the stored base token, and hit, unavailable and deferred answers store nothing', async () => {
        base.mockImplementation(async (_scope: string, id: string) => (id === 's1' ? 'token-1' : undefined))
        fetchSessionPreviews.mockResolvedValueOnce({
            contract: 1,
            items: [
                { sessionId: 's1', status: 'hit', next: 'token-1' },
                { sessionId: 's2', status: 'unavailable' },
                { sessionId: 's3', status: 'deferred' }
            ]
        })
        const hook = setup(api, [row('s1'), row('s2'), row('s3')])
        await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
        expect(fetchSessionPreviews.mock.calls[0]![0]).toEqual([
            { sessionId: 's1', base: 'token-1' }, { sessionId: 's2' }, { sessionId: 's3' }
        ])
        expect(stored).not.toHaveBeenCalled()
        hook.unmount()
    })

    it('a session the disk already seeded for this version is not asked for again', async () => {
        seeded.mockImplementation(async (_scope: string, id: string) => id === 's1')
        fetchSessionPreviews.mockResolvedValueOnce({ contract: 1, items: [changed('s2')] })
        const hook = setup(api, [row('s1'), row('s2')])
        await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
        expect(fetchSessionPreviews.mock.calls[0]![0]).toEqual([{ sessionId: 's2' }])
        expect(stored).toHaveBeenCalledTimes(1)
        hook.unmount()
    })

    it('keeps the old per-session warm path on a hub without the contract', async () => {
        previewBatchAvailable.mockReturnValue(false)
        const hook = setup(api, [row('s1'), row('s2')])
        await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
        expect(fetchSessionPreviews).not.toHaveBeenCalled()
        expect(warmMessages.mock.calls.map(([id]) => id)).toEqual(['s1', 's2'])
        hook.unmount()
    })

    it('keeps the old warm path when there is no IndexedDB to keep the rows in', async () => {
        vi.spyOn(offline, 'isIndexedDbAvailable').mockReturnValue(false)
        const hook = setup(api, [row('s1')])
        await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
        expect(fetchSessionPreviews).not.toHaveBeenCalled()
        expect(warmMessages).toHaveBeenCalledWith('s1', { limit: 20 }, expect.any(String),
            expect.any(AbortSignal), expect.any(Function))
        hook.unmount()
    })

    it('a disabled contract fails the batch, backs off, and the next round warms per session', async () => {
        fetchSessionPreviews.mockRejectedValueOnce(Object.assign(new Error('HTTP 409'), { status: 409 }))
        previewBatchAvailable.mockReturnValueOnce(true).mockReturnValue(false)
        const list = [row('s1'), row('s2'), row('s3')]
        const hook = setup(api, list)
        await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
        expect(fetchSessionPreviews).toHaveBeenCalledTimes(1)
        expect(fetchSessionPreviews.mock.calls[0]![0]).toHaveLength(3)
        // Inside the first failure's 2s backoff nothing else goes out, even
        // for a fresh plan.
        hook.rerender({ list: [...list] })
        await act(async () => { await vi.advanceTimersByTimeAsync(500) })
        expect(warmMessages).not.toHaveBeenCalled()
        await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
        expect(warmMessages.mock.calls.map(([id]) => id)).toEqual(['s1', 's2', 's3'])
        hook.unmount()
    })

    it('a contract that left between the plan and the dispatch puts the work back', async () => {
        fetchSessionPreviews.mockResolvedValueOnce(null)
        // The client answers null only once its own capability gate is closed.
        previewBatchAvailable.mockReturnValueOnce(true).mockReturnValue(false)
        const hook = setup(api, [row('s1'), row('s2')])
        await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
        expect(fetchSessionPreviews).toHaveBeenCalledTimes(1)
        await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
        expect(warmMessages.mock.calls.map(([id]) => id)).toEqual(['s1', 's2'])
        hook.unmount()
    })

    it('nothing is stored after the disk scope moved under the batch', async () => {
        const pending = deferred<unknown>()
        fetchSessionPreviews.mockReturnValueOnce(pending.promise)
        const hook = setup(api, [row('s1')])
        await act(async () => { await vi.advanceTimersByTimeAsync(500) })
        disk.mockReturnValue('hub:b')
        await act(async () => { pending.resolve({ contract: 1, items: [changed('s1')] }) })
        await act(async () => { await vi.advanceTimersByTimeAsync(500) })
        expect(stored).not.toHaveBeenCalled()
        hook.unmount()
    })

    it('a changed version or an archived row is not overwritten by the batch answer', async () => {
        const pending = deferred<unknown>()
        fetchSessionPreviews.mockReturnValueOnce(pending.promise)
        const list = [row('s1')]
        const hook = setup(api, list)
        await act(async () => { await vi.advanceTimersByTimeAsync(500) })
        hook.rerender({ list: [{ ...row('s1'), contentRevision: 99 } as SessionSummary] })
        await act(async () => { pending.resolve({ contract: 1, items: [changed('s1')] }) })
        await act(async () => { await vi.advanceTimersByTimeAsync(500) })
        expect(stored).not.toHaveBeenCalled()
        hook.unmount()
    })

    it('a hung batch is aborted by the watchdog and backs off', async () => {
        const signals: AbortSignal[] = []
        fetchSessionPreviews.mockImplementationOnce((_items: unknown, options?: { signal?: AbortSignal }) => {
            if (options?.signal) signals.push(options.signal)
            return new Promise((_resolve, reject) => {
                options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true })
            })
        })
        const hook = setup(api, [row('s1'), row('s2')])
        await act(async () => { await vi.advanceTimersByTimeAsync(500) })
        expect(signals).toHaveLength(1)
        await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
        expect(signals[0]!.aborted).toBe(true)
        // Inside the 2s backoff window the second session is not asked for.
        await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
        expect(fetchSessionPreviews).toHaveBeenCalledTimes(1)
        hook.unmount()
    })

    it('no batch leaves while the tab is hidden or the browser is offline', async () => {
        fetchSessionPreviews.mockResolvedValue({ contract: 1, items: [] })
        const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
        const hook = setup(api, [row('s1')])
        await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
        expect(fetchSessionPreviews).not.toHaveBeenCalled()
        hidden.mockReturnValue('visible')
        const offlineLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
        document.dispatchEvent(new Event('visibilitychange'))
        await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
        expect(fetchSessionPreviews).not.toHaveBeenCalled()
        offlineLine.mockRestore()
        window.dispatchEvent(new Event('online'))
        await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
        expect(fetchSessionPreviews).toHaveBeenCalledTimes(1)
        hook.unmount()
    })
})
