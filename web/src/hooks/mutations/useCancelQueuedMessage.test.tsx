import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { ApiClient, WRITE_REQUEST_TIMEOUT_MS, type ApiClient as ApiClientType } from '@/api/client'
import type { DecryptedMessage } from '@/types/api'
import { useCancelQueuedMessage } from './useCancelQueuedMessage'

const storeMocks = vi.hoisted(() => ({
    markMessagesIndeterminate: vi.fn(),
    markMessagesDispatching: vi.fn(),
    appendOptimisticMessage: vi.fn(),
    removeOptimisticMessage: vi.fn(),
    markMessagesConsumed: vi.fn(),
    markMessagesRequeued: vi.fn(),
}))

vi.mock('@/lib/message-window-store', () => ({
    getMessageWindowState: () => ({ messages: [] }),
    markMessagesIndeterminate: storeMocks.markMessagesIndeterminate,
    markMessagesDispatching: storeMocks.markMessagesDispatching,
    appendOptimisticMessage: storeMocks.appendOptimisticMessage,
    removeOptimisticMessage: storeMocks.removeOptimisticMessage,
    markMessagesConsumed: storeMocks.markMessagesConsumed,
    markMessagesRequeued: storeMocks.markMessagesRequeued,
}))

vi.mock('@/hooks/usePlatform', () => ({
    usePlatform: () => ({
        haptic: { notification: vi.fn() },
    }),
}))

function createWrapper() {
    const queryClient = new QueryClient({
        defaultOptions: { mutations: { retry: false } },
    })
    return function Wrapper({ children }: { children: ReactNode }) {
        return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    }
}

function makeSnapshot(overrides: Partial<DecryptedMessage> = {}): DecryptedMessage {
    return {
        id: 'server-message-id',
        localId: 'local-1',
        createdAt: 1000,
        seq: 1,
        invokedAt: null,
        status: 'queued',
        content: {
            role: 'user',
            content: { type: 'text', text: 'Queued request' },
        },
        ...overrides,
    } as unknown as DecryptedMessage
}

describe('useCancelQueuedMessage', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it.each([
        ['queuedLocalIds', 'markMessagesRequeued'],
        ['dispatchingLocalIds', 'markMessagesDispatching'],
        ['indeterminateLocalIds', 'markMessagesIndeterminate'],
        ['missing', 'markMessagesIndeterminate'],
        ['offline', 'markMessagesIndeterminate'],
    ] as const)('keeps the row after busy and checks %s', async (field, expected) => {
        const api = {
            cancelMessage: vi.fn().mockResolvedValue({ status: 'busy', localId: 'local-1' }),
            getQueuedState: field === 'offline' ? vi.fn().mockRejectedValue(new Error('offline')) : vi.fn().mockResolvedValue({
                invokedLocalMessages: [], queuedLocalIds: [], [field]: ['local-1'],
            }),
        } as unknown as ApiClientType
        const { result } = renderHook(() => useCancelQueuedMessage(api), { wrapper: createWrapper() })
        await act(async () => {
            await result.current.mutateAsync({
                sessionId: 'session-1', messageId: 'server-message-id', localId: 'local-1', snapshot: makeSnapshot(),
            })
        })
        expect(api.getQueuedState).toHaveBeenCalledWith('session-1', ['local-1'])
        expect(storeMocks[expected]).toHaveBeenCalledWith('session-1', ['local-1'])
        expect(storeMocks.removeOptimisticMessage).not.toHaveBeenCalled()
        expect(storeMocks.appendOptimisticMessage).not.toHaveBeenCalled()
    })

    it('upgrades busy to invoked when getQueuedState reports consumed', async () => {
        const api = {
            cancelMessage: vi.fn().mockResolvedValue({ status: 'busy', localId: 'local-1' }),
            getQueuedState: vi.fn().mockResolvedValue({
                invokedLocalMessages: [{ localId: 'local-1', invokedAt: 42 }],
                queuedLocalIds: [],
            }),
        } as unknown as ApiClientType
        const snapshot = makeSnapshot({ deliveryState: 'indeterminate' })

        const { result } = renderHook(() => useCancelQueuedMessage(api), { wrapper: createWrapper() })

        let cancelResult: unknown
        await act(async () => {
            cancelResult = await result.current.mutateAsync({
                sessionId: 'session-1',
                messageId: 'server-message-id',
                localId: 'local-1',
                snapshot,
            })
        })

        expect(cancelResult).toEqual({
            status: 'invoked',
            message: expect.objectContaining({
                id: 'server-message-id',
                localId: 'local-1',
                invokedAt: 42,
            }),
        })
        await waitFor(() => {
            expect(storeMocks.appendOptimisticMessage).toHaveBeenCalledWith('session-1', expect.objectContaining({
                id: 'server-message-id',
                localId: 'local-1',
                status: 'sent',
                invokedAt: 42,
            }))
        })
        expect(storeMocks.appendOptimisticMessage).toHaveBeenCalledTimes(1)
    })

    it('clears uncertainty when getQueuedState reports the row is back in FIFO', async () => {
        const api = {
            cancelMessage: vi.fn().mockResolvedValue({ status: 'busy', localId: 'local-1' }),
            getQueuedState: vi.fn().mockResolvedValue({
                invokedLocalMessages: [],
                queuedLocalIds: ['local-1'],
            }),
        } as unknown as ApiClientType
        const snapshot = makeSnapshot({ deliveryState: 'indeterminate' })

        const { result } = renderHook(() => useCancelQueuedMessage(api), { wrapper: createWrapper() })

        let cancelResult: unknown
        await act(async () => {
            cancelResult = await result.current.mutateAsync({
                sessionId: 'session-1',
                messageId: 'server-message-id',
                localId: 'local-1',
                snapshot,
            })
        })

        expect(cancelResult).toEqual({ status: 'busy', localId: 'local-1' })
        expect(storeMocks.removeOptimisticMessage).not.toHaveBeenCalled()
        expect(storeMocks.markMessagesRequeued).toHaveBeenCalledWith('session-1', ['local-1'])
    })

    it('keeps the row visible, thirty seconds in, when the hub never answers the cancel, and says it stopped waiting', async () => {
        vi.useFakeTimers()
        const originalFetch = globalThis.fetch
        try {
            const line = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
                init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
            }))
            globalThis.fetch = line as unknown as typeof globalThis.fetch
            // The client itself, not a stand-in: the wait for the answer is its own.
            const api = new ApiClient('test-token')
            const { result } = renderHook(() => useCancelQueuedMessage(api), { wrapper: createWrapper() })
            const snapshot = makeSnapshot()
            let outcome: { status: string; reason?: unknown } | undefined
            let cancel!: Promise<void>
            act(() => {
                cancel = result.current.mutateAsync({ sessionId: 'session-1', messageId: 'server-message-id', localId: 'local-1', snapshot })
                    .then(() => { outcome = { status: 'answered' } }, (reason: unknown) => { outcome = { status: 'rejected', reason } })
            })
            await act(async () => { await vi.advanceTimersByTimeAsync(0) })
            // The row stays visible until the hub answers.
            expect(storeMocks.removeOptimisticMessage).not.toHaveBeenCalled()
            expect(storeMocks.appendOptimisticMessage).not.toHaveBeenCalled()
            expect(line.mock.calls[0]?.[0]).toBe('/api/sessions/session-1/messages/server-message-id')
            expect(line.mock.calls[0]?.[1]).toMatchObject({ method: 'DELETE', keepalive: true })

            await act(async () => { await vi.advanceTimersByTimeAsync(WRITE_REQUEST_TIMEOUT_MS - 1) })
            expect(outcome).toBeUndefined()
            expect(storeMocks.appendOptimisticMessage).not.toHaveBeenCalled()

            // A cancel held for longer than the wait (thirty-five seconds on the line) is given up at thirty.
            await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
            await cancel
            expect(outcome).toMatchObject({ status: 'rejected', reason: { name: 'ApiTimeoutError', timedOut: true, method: 'DELETE' } })
            expect(storeMocks.removeOptimisticMessage).not.toHaveBeenCalled()
        } finally {
            globalThis.fetch = originalFetch
            vi.useRealTimers()
        }
    })
})
