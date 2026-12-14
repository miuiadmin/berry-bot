import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { TELEMETRY_KINDS } from '@berry/protocol/telemetry'
import { resetSendPipelines, useSendMessage } from './useSendMessage'
import { listSends, resetSendOutbox } from '@/lib/sendOutbox'
import type { ApiClient } from '@/api/client'
import { resetTurnLatencyForTests } from '@/chat/turnLatency'

vi.mock('@/lib/message-window-store', () => ({
    appendOptimisticMessage: vi.fn(),
    getMessageWindowState: vi.fn(() => ({ messages: [] })),
    updateMessageStatus: vi.fn(),
    removeOptimisticMessage: vi.fn(),
    subscribeMessageWindow: vi.fn(() => () => {}),
}))

vi.mock('@/hooks/usePlatform', () => ({
    usePlatform: () => ({
        haptic: { notification: vi.fn() },
    }),
}))

vi.mock('@/lib/messages', () => ({
    makeClientSideId: vi.fn(() => 'local-id-1'),
}))

vi.mock('@/lib/telemetryClient', () => ({
    telemetryClient: { capture: vi.fn(), setTrigger: vi.fn() },
    bindTelemetryClient: vi.fn(),
}))

import { telemetryClient } from '@/lib/telemetryClient'

const captureMock = vi.mocked(telemetryClient.capture)
const setTriggerMock = vi.mocked(telemetryClient.setTrigger)

function createWrapper() {
    const queryClient = new QueryClient({
        defaultOptions: { mutations: { retry: false } },
    })
    return function Wrapper({ children }: { children: ReactNode }) {
        return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    }
}

function deferred<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((res, rej) => {
        resolve = res
        reject = rej
    })
    return { promise, resolve, reject }
}

function stallEvents(): Array<Record<string, unknown>> {
    return captureMock.mock.calls.filter((call) => call[1] === 'send_stall').map((call) => call[2])
}

function expectSchemaValid(data: unknown): void {
    const parsed = TELEMETRY_KINDS.send_stall!.data.safeParse(data)
    if (!parsed.success) {
        throw new Error(`schema violation: ${JSON.stringify(parsed.error.issues)}`)
    }
}

beforeEach(() => {
    resetTurnLatencyForTests()
    // Each session's sends are kept outside the hook (see SendPipeline): a test's unfinished send must not hold the wire for the next one.
    resetSendPipelines()
    resetSendOutbox()
    captureMock.mockClear()
    setTriggerMock.mockClear()
})

afterEach(() => {
    vi.useRealTimers()
})

describe('a request the watchdog stopped', () => {
    type Row = { id: string; localId: string; createdAt: number; invokedAt: number | null; status: string; originalText?: string }
    /** What the tests let the hook see of its message window, and who is watching it. */
    async function windowOfTheHook() {
        const { getMessageWindowState, subscribeMessageWindow } = await import('@/lib/message-window-store')
        const rows: Row[] = []
        const listeners = new Set<() => void>()
        vi.mocked(getMessageWindowState).mockImplementation(() => ({ messages: rows }) as never)
        vi.mocked(subscribeMessageWindow).mockImplementation((_sessionId: string, listener: () => void) => {
            listeners.add(listener)
            return () => { listeners.delete(listener) }
        })
        return {
            rows,
            /** The window tells its readers that a row changed, as it does when the hub's echo reaches the page. */
            changed: () => { for (const listener of [...listeners]) listener() },
        }
    }

    /** An api whose POST is never answered: it goes on until its request is stopped here, and fails then as a stopped fetch does. */
    function stalledApi() {
        const requests: AbortSignal[] = []
        const sendMessage = vi.fn((_sessionId: string, _text: string, _localId: string, _a: unknown, _scheduledAt: unknown, _deliveryMode: unknown, options?: { signal?: AbortSignal }) =>
            new Promise<void>((_resolve, reject) => {
                const signal = options!.signal!
                requests.push(signal)
                signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')), { once: true })
            }))
        return { requests, api: { sendMessage } as unknown as ApiClient }
    }

    afterEach(async () => {
        const { getMessageWindowState, subscribeMessageWindow } = await import('@/lib/message-window-store')
        vi.mocked(getMessageWindowState).mockImplementation(() => ({ messages: [] }) as never)
        vi.mocked(subscribeMessageWindow).mockImplementation(() => () => {})
    })

    it('is reported as a late error: the request ended without an answer, and the row is left as not sent', async () => {
        vi.useFakeTimers()
        const window = await windowOfTheHook()
        const { requests, api } = stalledApi()
        const { result } = renderHook(() => useSendMessage(api, 'session-A', { isActive: true }), { wrapper: createWrapper() })

        await act(async () => { await result.current.sendMessage('wedged send') })
        window.rows.push({ id: 'local-id-1', localId: 'local-id-1', createdAt: 1, invokedAt: null, status: 'sending', originalText: 'wedged send' })
        await act(async () => { await vi.advanceTimersByTimeAsync(10_100); await vi.advanceTimersByTimeAsync(0) })

        expect(requests[0]!.aborted).toBe(true)
        expect(stallEvents().map((event) => event.outcome)).toEqual(['timeout-marked', 'late-error'])
        expectSchemaValid(stallEvents()[1])
        // The row is the user's to retry, and is brought back as not sent by a reload.
        expect(listSends('session-A')).toEqual([expect.objectContaining({ failed: '', input: expect.objectContaining({ localId: 'local-id-1' }) })])
    })

    it('and as a late success once the hub echoes its row: the request had landed after all', async () => {
        vi.useFakeTimers()
        const window = await windowOfTheHook()
        const { api } = stalledApi()
        const { result } = renderHook(() => useSendMessage(api, 'session-A', { isActive: true }), { wrapper: createWrapper() })

        await act(async () => { await result.current.sendMessage('wedged send') })
        window.rows.push({ id: 'local-id-1', localId: 'local-id-1', createdAt: 1, invokedAt: null, status: 'sending', originalText: 'wedged send' })
        await act(async () => { await vi.advanceTimersByTimeAsync(10_100); await vi.advanceTimersByTimeAsync(0) })
        expect(stallEvents().map((event) => event.outcome)).toEqual(['timeout-marked', 'late-error'])

        // The hub did have the request: its echo of the row turns up now, with the page's failed mark on it.
        window.rows[0] = { ...window.rows[0]!, id: 'server-1', status: 'failed' }
        act(() => { window.changed() })

        expect(stallEvents().map((event) => event.outcome)).toEqual(['timeout-marked', 'late-error', 'late-success'])
        expectSchemaValid(stallEvents()[2])
        // Nothing is left to retry: the message is the hub's.
        expect(listSends('session-A')).toEqual([])
    })

    it('while a row that failed for the network\'s own reasons, and is echoed after all, is no stall', async () => {
        const window = await windowOfTheHook()
        const api = { sendMessage: vi.fn(async () => { throw new Error('Failed to fetch') }) } as unknown as ApiClient
        const { result } = renderHook(() => useSendMessage(api, 'session-A', { isActive: true }), { wrapper: createWrapper() })

        await act(async () => { await result.current.sendMessage('lost answer') })
        window.rows.push({ id: 'local-id-1', localId: 'local-id-1', createdAt: 1, invokedAt: null, status: 'failed', originalText: 'lost answer' })
        window.rows[0] = { ...window.rows[0]!, id: 'server-1' }
        act(() => { window.changed() })

        expect(listSends('session-A')).toEqual([])
        expect(stallEvents()).toHaveLength(0)
    })
})

describe('useSendMessage send_stall telemetry', () => {
    it('marks the watchdog timeout at 10s pendingMs', async () => {
        vi.useFakeTimers()
        const request = deferred<void>()
        const api = { sendMessage: () => request.promise } as unknown as ApiClient
        const { result } = renderHook(() => useSendMessage(api, 'session-A'), { wrapper: createWrapper() })

        await act(async () => {
            void result.current.sendMessage('hello')
        })
        await act(async () => { await vi.advanceTimersByTimeAsync(9_900) })
        expect(stallEvents()).toHaveLength(0)
        await act(async () => { await vi.advanceTimersByTimeAsync(200) })

        const events = stallEvents()
        expect(events).toHaveLength(1)
        expect(events[0]).toEqual({ pendingMs: 10_000, outcome: 'timeout-marked' })
        expectSchemaValid(events[0])
    })

    it('reports late-success when the POST settles after the watchdog', async () => {
        vi.useFakeTimers()
        const request = deferred<void>()
        const api = { sendMessage: () => request.promise } as unknown as ApiClient
        const onSuccess = vi.fn()
        const { result } = renderHook(() => useSendMessage(api, 'session-A', { onSuccess }), { wrapper: createWrapper() })

        await act(async () => {
            void result.current.sendMessage('hello')
        })
        await act(async () => { await vi.advanceTimersByTimeAsync(10_100) })
        await act(async () => {
            await request.resolve(undefined)
        })

        // Since the port of the upstream review fix, success also carries the draft revision of the send.
        expect(onSuccess).toHaveBeenCalledWith('session-A', expect.anything())
        const outcomes = stallEvents().map((event) => event.outcome)
        expect(outcomes).toEqual(['timeout-marked', 'late-success'])
        expectSchemaValid(stallEvents()[1])
        // a settled send arms the turn-latency clock (fetch attribution)
        expect(setTriggerMock).toHaveBeenCalledWith('send')
    })

    it('reports late-error when the POST fails after the watchdog', async () => {
        vi.useFakeTimers()
        const request = deferred<void>()
        const api = { sendMessage: () => request.promise } as unknown as ApiClient
        const { result } = renderHook(() => useSendMessage(api, 'session-A'), { wrapper: createWrapper() })

        await act(async () => {
            void result.current.sendMessage('hello')
        })
        await act(async () => { await vi.advanceTimersByTimeAsync(10_100) })
        await act(async () => {
            await request.reject(new Error('gateway died'))
        })
        await act(async () => { await vi.advanceTimersByTimeAsync(0) })

        const outcomes = stallEvents().map((event) => event.outcome)
        expect(outcomes).toEqual(['timeout-marked', 'late-error'])
        expectSchemaValid(stallEvents()[1])
    })

    it('a fast send emits no send_stall and still arms the turn clock', async () => {
        vi.useFakeTimers()
        const api = { sendMessage: async () => undefined } as unknown as ApiClient
        const onSuccess = vi.fn()
        const { result } = renderHook(() => useSendMessage(api, 'session-A', { onSuccess }), { wrapper: createWrapper() })

        await act(async () => {
            void result.current.sendMessage('hello')
        })
        await act(async () => { await Promise.resolve() })
        // Since the port of the upstream review fix, success also carries the draft revision of the send.
        expect(onSuccess).toHaveBeenCalledWith('session-A', expect.anything())
        await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })

        expect(stallEvents()).toHaveLength(0)
        expect(setTriggerMock).toHaveBeenCalledWith('send')
    })
})
