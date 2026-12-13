import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
    NETWORK_RTT_WINDOW_SIZE,
    SLOW_P75_RTT_MS,
    getNetworkProfile,
    getSlidingP75RttMs,
    recordNetworkRttSample,
    resetNetworkProfileForTests,
    useNetworkProfile
} from './networkProfile'

type MockConnection = {
    effectiveType?: string
    saveData?: boolean
    addEventListener: (type: 'change', cb: () => void) => void
    removeEventListener: (type: 'change', cb: () => void) => void
    dispatchChange: () => void
}

function createMockConnection(initial: { effectiveType?: string; saveData?: boolean } = {}): MockConnection {
    const listeners = new Set<() => void>()
    return {
        effectiveType: initial.effectiveType,
        saveData: initial.saveData,
        addEventListener(_type, cb) {
            listeners.add(cb)
        },
        removeEventListener(_type, cb) {
            listeners.delete(cb)
        },
        dispatchChange() {
            for (const cb of [...listeners]) cb()
        }
    }
}

describe('networkProfile (R3-14)', () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(navigator, 'connection')

    function setConnection(conn: MockConnection | undefined): void {
        Object.defineProperty(navigator, 'connection', {
            value: conn,
            configurable: true,
            writable: true
        })
    }

    beforeEach(() => {
        resetNetworkProfileForTests()
        setConnection(undefined)
    })

    afterEach(() => {
        resetNetworkProfileForTests()
        if (originalDescriptor) {
            Object.defineProperty(navigator, 'connection', originalDescriptor)
        } else {
            Reflect.deleteProperty(navigator as unknown as Record<string, unknown>, 'connection')
        }
    })

    it('defaults to fast when navigator.connection is absent and RTT samples are insufficient', () => {
        expect(getNetworkProfile()).toBe('fast')
        expect(getSlidingP75RttMs()).toBeNull()
        recordNetworkRttSample(900)
        recordNetworkRttSample(900)
        // Below MIN_SAMPLES (3), does not downgrade yet.
        expect(getSlidingP75RttMs()).toBeNull()
        expect(getNetworkProfile()).toBe('fast')
    })

    it('prioritizes saveData as save-data and classifies slow-2g/2g/3g as slow', () => {
        const conn = createMockConnection({ effectiveType: '4g', saveData: true })
        setConnection(conn)
        expect(getNetworkProfile()).toBe('save-data')

        conn.saveData = false
        conn.effectiveType = '3g'
        expect(getNetworkProfile()).toBe('slow')

        conn.effectiveType = '2g'
        expect(getNetworkProfile()).toBe('slow')

        conn.effectiveType = 'slow-2g'
        expect(getNetworkProfile()).toBe('slow')

        conn.effectiveType = '4g'
        expect(getNetworkProfile()).toBe('fast')
    })

    it('downgrades to slow when sliding p75 RTT reaches threshold and recovers when latency drops', () => {
        recordNetworkRttSample(120)
        recordNetworkRttSample(180)
        recordNetworkRttSample(200)
        expect(getSlidingP75RttMs()).toBe(200)
        expect(getNetworkProfile()).toBe('fast')

        // Push high-latency samples to drive p75 >= SLOW_P75_RTT_MS.
        for (let i = 0; i < 6; i += 1) {
            recordNetworkRttSample(SLOW_P75_RTT_MS + 150)
        }
        expect(getSlidingP75RttMs()).toBeGreaterThanOrEqual(SLOW_P75_RTT_MS)
        expect(getNetworkProfile()).toBe('slow')

        // Flush sliding window with fast samples -> recovers to fast.
        for (let i = 0; i < NETWORK_RTT_WINDOW_SIZE; i += 1) {
            recordNetworkRttSample(80)
        }
        expect(getSlidingP75RttMs()).toBe(80)
        expect(getNetworkProfile()).toBe('fast')
    })

    it('ignores invalid RTT samples (NaN, negative, Infinity)', () => {
        recordNetworkRttSample(Number.NaN)
        recordNetworkRttSample(-50)
        recordNetworkRttSample(Number.POSITIVE_INFINITY)
        expect(getSlidingP75RttMs()).toBeNull()
        expect(getNetworkProfile()).toBe('fast')
    })

    it('updates useNetworkProfile() reactively on navigator.connection change and RTT samples', () => {
        const conn = createMockConnection({ effectiveType: '4g', saveData: false })
        setConnection(conn)

        const { result } = renderHook(() => useNetworkProfile())
        expect(result.current).toBe('fast')

        act(() => {
            conn.saveData = true
            conn.dispatchChange()
        })
        expect(result.current).toBe('save-data')

        act(() => {
            conn.saveData = false
            conn.dispatchChange()
        })
        expect(result.current).toBe('fast')

        act(() => {
            recordNetworkRttSample(800)
            recordNetworkRttSample(850)
            recordNetworkRttSample(900)
        })
        expect(result.current).toBe('slow')
    })
})
