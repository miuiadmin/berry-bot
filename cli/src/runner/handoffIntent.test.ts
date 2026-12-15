import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHandoffIntent, type HandoffIntentOptions } from './handoffIntent'

// The scheduler that keeps one handoff intent while the runner is busy and hands off in
// the quiet window that follows — by event or by a short bounded poll, never by
// interrupting anything, and without taking the spawn-failure backoff for busy.

describe('createHandoffIntent', () => {
    let logs: string[]
    let armed: ReturnType<typeof createHandoffIntent>
    let state: {
        busy: boolean
        cancel: string | null
        backoff: boolean
        onQuiet: string[]
        onArmed: string[]
        cancelled: string[]
    }

    beforeEach(() => {
        logs = []
        state = { busy: true, cancel: null, backoff: false, onQuiet: [], onArmed: [], cancelled: [] }
    })

    afterEach(() => {
        armed?.dispose('test end')
    })

    function make(overrides: Partial<HandoffIntentOptions> = {}): ReturnType<typeof createHandoffIntent> {
        const options: HandoffIntentOptions = {
            isBusy: () => state.busy,
            cancelReason: () => state.cancel,
            isBackoffActive: () => state.backoff,
            onQuiet: (trigger) => { state.onQuiet.push(trigger) },
            onArmed: (trigger) => { state.onArmed.push(trigger) },
            onCancelled: (reason) => { state.cancelled.push(reason) },
            pollIntervalMs: 20,
            log: (message) => { logs.push(message) },
            ...overrides,
        }
        armed = createHandoffIntent(options)
        return armed
    }

    it('keeps the intent while busy and hands off when the quiet window arrives, once', async () => {
        make()
        armed.arm('rpc')

        // Busy: three poll intervals pass, nothing fires.
        await new Promise((resolve) => setTimeout(resolve, 90))
        expect(state.onQuiet).toEqual([])
        expect(armed.armed()).toBe(true)

        // The stream drains.
        state.busy = false
        await vi.waitFor(() => expect(state.onQuiet).toEqual(['rpc']), { timeout: 1_000, interval: 10 })
        expect(armed.armed()).toBe(false)

        // Once is once: further polls do nothing.
        await new Promise((resolve) => setTimeout(resolve, 60))
        expect(state.onQuiet).toEqual(['rpc'])
        expect(logs.some((line) => line.includes('Quiet window found'))).toBe(true)
    })

    it('repeated requests keep ONE intent: the first trigger is the one served, one word when armed', async () => {
        make()
        armed.arm('rpc')
        armed.arm('control')
        armed.arm('heartbeat')
        expect(state.onArmed).toEqual(['rpc'])

        state.busy = false
        await vi.waitFor(() => expect(state.onQuiet).toEqual(['rpc']), { timeout: 1_000, interval: 10 })
        expect(state.onQuiet).toHaveLength(1)
    })

    it('a quiet window is not taken while the spawn-failure backoff is on; it is taken when the backoff ends', async () => {
        make()
        state.backoff = true
        state.busy = false
        armed.arm('rpc')

        await new Promise((resolve) => setTimeout(resolve, 90))
        expect(state.onQuiet).toEqual([])
        expect(logs.filter((line) => line.includes('backoff is still on')).length).toBeLessThanOrEqual(1)

        state.backoff = false
        await vi.waitFor(() => expect(state.onQuiet).toEqual(['rpc']), { timeout: 1_000, interval: 10 })
    })

    it('is cancelled when its reason came, without handing off, and can be armed afresh', async () => {
        make()
        armed.arm('rpc')
        await new Promise((resolve) => setTimeout(resolve, 50))

        state.cancel = 'manual stop'
        state.busy = false
        await vi.waitFor(() => expect(state.cancelled).toEqual(['manual stop']), { timeout: 1_000, interval: 10 })
        expect(armed.armed()).toBe(false)
        expect(logs.some((line) => line.includes('Deferred version handoff cancelled: manual stop'))).toBe(true)

        await new Promise((resolve) => setTimeout(resolve, 60))
        expect(state.onQuiet).toEqual([])

        // A fresh request arms a fresh intent, and that one hands off.
        state.cancel = null
        armed.arm('control')
        expect(state.onArmed).toEqual(['rpc', 'control'])
        await vi.waitFor(() => expect(state.onQuiet).toEqual(['control']), { timeout: 1_000, interval: 10 })
    })

    it('an event (nudge) finds the quiet window without waiting for the poll', async () => {
        make({ pollIntervalMs: 60_000 })
        armed.arm('rpc')
        state.busy = false

        armed.nudge()
        await vi.waitFor(() => expect(state.onQuiet).toEqual(['rpc']), { timeout: 500, interval: 5 })
    })

    it('a nudge while busy does nothing, and a nudge without an intent is nothing at all', async () => {
        make({ pollIntervalMs: 60_000 })
        armed.nudge()
        await new Promise((resolve) => setTimeout(resolve, 50))
        expect(state.onQuiet).toEqual([])
        expect(state.onArmed).toEqual([])

        armed.arm('rpc')
        armed.nudge()
        await new Promise((resolve) => setTimeout(resolve, 50))
        expect(state.onQuiet).toEqual([])
        expect(armed.armed()).toBe(true)

        state.busy = false
        armed.nudge()
        await vi.waitFor(() => expect(state.onQuiet).toEqual(['rpc']), { timeout: 500, interval: 5 })
    })

    it('dispose gives the intent up: nothing fires afterwards, and the timer is gone', async () => {
        make()
        armed.arm('rpc')
        armed.dispose('the runner is shutting down')
        expect(armed.armed()).toBe(false)
        expect(logs.some((line) => line.includes('given up: the runner is shutting down'))).toBe(true)

        state.busy = false
        await new Promise((resolve) => setTimeout(resolve, 90))
        expect(state.onQuiet).toEqual([])
        expect(state.cancelled).toEqual([])
    })
})
