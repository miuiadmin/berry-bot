import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'

const checkQueuedDelivery = vi.hoisted(() => vi.fn())
vi.mock('@/hooks/mutations/useCancelQueuedMessage', () => ({ checkQueuedDelivery }))

const windowState = vi.hoisted(() => ({
    listeners: new Set<() => void>(),
    messages: [] as Array<Record<string, unknown>>,
}))
vi.mock('@/lib/message-window-store', () => ({
    getMessageWindowState: () => ({ messages: windowState.messages }),
    subscribeMessageWindow: (_sessionId: string, listener: () => void) => {
        windowState.listeners.add(listener)
        return () => windowState.listeners.delete(listener)
    },
}))

import { AUTO_VERIFY_DELAYS_MS, AUTO_VERIFY_MAX_ATTEMPTS, useAutoVerifyDelivery } from './useAutoVerifyDelivery'

const api = {} as ApiClient

beforeEach(() => {
    vi.useFakeTimers()
    checkQueuedDelivery.mockReset().mockResolvedValue({ status: 'unknown' })
    windowState.messages = []
    windowState.listeners.clear()
})

afterEach(() => {
    vi.useRealTimers()
})

function publish(messages: Array<Record<string, unknown>>) {
    windowState.messages = messages
    for (const listener of windowState.listeners) listener()
}

describe('useAutoVerifyDelivery', () => {
    it('asks the hub about an unconfirmed row without anyone pressing the button', async () => {
        windowState.messages = [{ localId: 'a', deliveryState: 'indeterminate' }]
        renderHook(() => useAutoVerifyDelivery(api, 'session-1'))
        await act(async () => { await vi.advanceTimersByTimeAsync(0) })
        expect(checkQueuedDelivery).toHaveBeenCalledTimes(1)
        expect(checkQueuedDelivery).toHaveBeenCalledWith(api, 'session-1', 'a')
    })

    it('leaves a send still in flight on this device alone, and a settled row alone', async () => {
        windowState.messages = [
            { localId: 'pending', deliveryState: 'indeterminate', deliveryPending: true },
            { localId: 'done', deliveryState: 'queued' },
        ]
        renderHook(() => useAutoVerifyDelivery(api, 'session-1'))
        await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
        expect(checkQueuedDelivery).not.toHaveBeenCalled()
    })

    it('does not spend the budget when the check never reached the hub, and re-arms when back online', async () => {
        checkQueuedDelivery.mockResolvedValue({ status: 'unknown', reached: false })
        windowState.messages = [{ localId: 'a', deliveryState: 'indeterminate' }]
        renderHook(() => useAutoVerifyDelivery(api, 'session-1'))
        await act(async () => { await vi.advanceTimersByTimeAsync(0) })
        // Offline for a minute: the first rung repeats, so the four-try budget is never burnt.
        await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
        expect(checkQueuedDelivery.mock.calls.length).toBeGreaterThan(AUTO_VERIFY_MAX_ATTEMPTS)

        // The hub answers now: attempts count again and the ladder ends after the budget.
        checkQueuedDelivery.mockReset().mockResolvedValue({ status: 'unknown', reached: true })
        await act(async () => { window.dispatchEvent(new Event('online')) })
        await act(async () => { await vi.advanceTimersByTimeAsync(0) })
        for (const delay of AUTO_VERIFY_DELAYS_MS) {
            await act(async () => { await vi.advanceTimersByTimeAsync(delay) })
        }
        expect(checkQueuedDelivery).toHaveBeenCalledTimes(AUTO_VERIFY_MAX_ATTEMPTS)
    })

    it('leaves a lost row alone even if it is still marked unconfirmed', async () => {
        windowState.messages = [{ localId: 'a', deliveryState: 'indeterminate', deliveryVerdict: 'lost' }]
        renderHook(() => useAutoVerifyDelivery(api, 'session-1'))
        await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
        expect(checkQueuedDelivery).not.toHaveBeenCalled()
    })

    it('stops after the attempt budget, and stops at once when the row settles', async () => {
        windowState.messages = [{ localId: 'a', deliveryState: 'indeterminate' }]
        const { unmount } = renderHook(() => useAutoVerifyDelivery(api, 'session-1'))
        await act(async () => { await vi.advanceTimersByTimeAsync(0) })
        expect(checkQueuedDelivery).toHaveBeenCalledTimes(1)

        // Settled by the answer: nothing more is asked.
        publish([{ localId: 'a', deliveryState: 'queued' }])
        await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
        expect(checkQueuedDelivery).toHaveBeenCalledTimes(1)
        unmount()

        checkQueuedDelivery.mockClear()
        windowState.messages = [{ localId: 'b', deliveryState: 'indeterminate' }]
        const second = renderHook(() => useAutoVerifyDelivery(api, 'session-1'))
        await act(async () => { await vi.advanceTimersByTimeAsync(0) })
        for (const delay of AUTO_VERIFY_DELAYS_MS) {
            await act(async () => { await vi.advanceTimersByTimeAsync(delay) })
        }
        expect(checkQueuedDelivery.mock.calls.length).toBeLessThanOrEqual(AUTO_VERIFY_MAX_ATTEMPTS)
        expect(checkQueuedDelivery).toHaveBeenCalledTimes(AUTO_VERIFY_MAX_ATTEMPTS)
        second.unmount()
    })
})
