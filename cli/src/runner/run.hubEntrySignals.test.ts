import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    HUB_ENTRY_SIGNAL_BATCH_INTERVAL_MS,
    HUB_ENTRY_SIGNAL_BATCH_SIZE,
    dispatchStaggeredHubEntrySignals,
} from './run'

describe('dispatchStaggeredHubEntrySignals (R3-06)', () => {
    beforeEach(() => {
        vi.useFakeTimers()
    })

    afterEach(() => {
        vi.clearAllTimers()
        vi.useRealTimers()
    })

    it('sends SIGUSR2 in staggered batches of 4 PIDs spaced 250ms apart', () => {
        expect(HUB_ENTRY_SIGNAL_BATCH_SIZE).toBe(4)
        expect(HUB_ENTRY_SIGNAL_BATCH_INTERVAL_MS).toBe(250)

        const sent: Array<{ pid: number; signal: NodeJS.Signals; at: number }> = []
        const start = Date.now()
        const pids = [101, 102, 103, 104, 105, 106, 107, 108, 109, 110]

        const cancel = dispatchStaggeredHubEntrySignals(pids, {
            sendSignal: (pid, signal) => {
                sent.push({ pid, signal, at: Date.now() - start })
            },
        })

        // Batch 0 (4 PIDs) dispatched immediately at t=0
        expect(sent).toEqual([
            { pid: 101, signal: 'SIGUSR2', at: 0 },
            { pid: 102, signal: 'SIGUSR2', at: 0 },
            { pid: 103, signal: 'SIGUSR2', at: 0 },
            { pid: 104, signal: 'SIGUSR2', at: 0 },
        ])

        // Nothing yet before 250ms
        vi.advanceTimersByTime(249)
        expect(sent).toHaveLength(4)

        // Batch 1 (4 PIDs) at t=250ms
        vi.advanceTimersByTime(1)
        expect(sent.slice(4)).toEqual([
            { pid: 105, signal: 'SIGUSR2', at: 250 },
            { pid: 106, signal: 'SIGUSR2', at: 250 },
            { pid: 107, signal: 'SIGUSR2', at: 250 },
            { pid: 108, signal: 'SIGUSR2', at: 250 },
        ])

        // Batch 2 (remaining 2 PIDs) at t=500ms
        vi.advanceTimersByTime(250)
        expect(sent.slice(8)).toEqual([
            { pid: 109, signal: 'SIGUSR2', at: 500 },
            { pid: 110, signal: 'SIGUSR2', at: 500 },
        ])

        cancel()
    })

    it('skips bootstrap-window PIDs, isolates per-PID errors, and cancels pending batches when superseded', () => {
        const sent: number[] = []
        const errors: number[] = []
        const pids = [1, 2, 3, 4, 5, 6, 7, 8]

        const cancel = dispatchStaggeredHubEntrySignals(pids, {
            shouldSkip: (pid) => pid === 2,
            sendSignal: (pid) => {
                if (pid === 3) throw new Error('ESRCH')
                sent.push(pid)
            },
            onError: (pid) => {
                errors.push(pid)
            },
        })

        // Batch 0 ran: 1 & 4 succeeded, 2 skipped, 3 caught error
        expect(sent).toEqual([1, 4])
        expect(errors).toEqual([3])

        // Cancel before batch 1 fires (e.g. a newer hub-entry switch or shutdown)
        cancel()
        vi.advanceTimersByTime(1_000)
        expect(sent).toEqual([1, 4])
    })
})
