import { describe, expect, it } from 'vitest'
import type { AttachedJob } from '@berry/protocol'
import {
    ATTACHED_JOB_STALE_MS,
    attachedJobFraction,
    formatAttachedJobElapsed,
    formatAttachedJobProgress,
    formatCompactElapsed,
    isAttachedJobLive,
    isAttachedJobStale,
    sessionJobState,
} from './attachedJob'

function job(overrides: Partial<AttachedJob> = {}): AttachedJob {
    return {
        key: 'beets',
        label: 'beets import',
        status: 'running',
        heartbeatAt: 1_000,
        startedAt: 1_000,
        updatedAt: 1_000,
        ...overrides
    }
}

describe('attachedJob helpers', () => {
    it('formats compact elapsed without inventing ETA', () => {
        expect(formatCompactElapsed(0)).toBe('0s')
        expect(formatCompactElapsed(45_000)).toBe('45s')
        expect(formatCompactElapsed(5 * 60_000)).toBe('5m')
        expect(formatCompactElapsed(3 * 60 * 60_000 + 12 * 60_000)).toBe('3h 12m')
        expect(formatCompactElapsed(3 * 60 * 60_000)).toBe('3h')
        expect(formatCompactElapsed(2 * 24 * 60 * 60_000 + 4 * 60 * 60_000)).toBe('2d 4h')
        expect(formatCompactElapsed(2 * 24 * 60 * 60_000)).toBe('2d')
        expect(formatCompactElapsed(-1)).toBe('0s')
    })

    it('formats remaining count with elapsed', () => {
        const now = 1_000 + 2 * 60 * 60_000
        expect(formatAttachedJobProgress(
            job({ remaining: 120, unit: 'tracks', heartbeatAt: now - 60_000 }),
            now
        )).toBe('120 tracks left · 2h')
    })

    it('formats done/total with derived percent and elapsed', () => {
        const now = 1_000 + 45 * 60_000
        expect(formatAttachedJobProgress(
            job({ done: 800, total: 900, unit: 'tracks', heartbeatAt: now - 60_000 }),
            now
        )).toBe('89% · 800/900 tracks · 45m')
    })

    it('falls back to running + elapsed when only heartbeat', () => {
        const now = 1_000 + 90_000
        expect(formatAttachedJobProgress(job({ heartbeatAt: now - 30_000 }), now)).toBe('running · 1m')
        expect(formatAttachedJobElapsed(job(), now)).toBe('1m')
    })

    it('computes fraction from remaining+total', () => {
        expect(attachedJobFraction(job({ remaining: 100, total: 1000 }))).toBe(0.9)
    })

    it('prefers remaining over stale done when both are present', () => {
        // PATCH that only updates remaining preserves an older done — bar must match label.
        expect(attachedJobFraction(job({ remaining: 100, total: 1000, done: 200 }))).toBe(0.9)
    })

    it('marks stale after heartbeat window', () => {
        const now = 1_000 + ATTACHED_JOB_STALE_MS + 1
        expect(isAttachedJobStale(job({ heartbeatAt: 1_000 }), now)).toBe(true)
        expect(isAttachedJobStale(job({ heartbeatAt: now - 60_000 }), now)).toBe(false)
    })

    it('treats only a running row with a fresh heartbeat as live work', () => {
        const now = 1_000 + ATTACHED_JOB_STALE_MS + 1
        expect(isAttachedJobLive(job({ heartbeatAt: now - 60_000 }), now)).toBe(true)
        expect(isAttachedJobLive(job({ heartbeatAt: 1_000 }), now)).toBe(false)
        expect(isAttachedJobLive(job({ heartbeatAt: now - 60_000, status: 'completed' }), now)).toBe(false)
        expect(isAttachedJobLive(job({ heartbeatAt: now - 60_000, status: 'failed' }), now)).toBe(false)
        expect(isAttachedJobLive(null, now)).toBe(false)
        expect(isAttachedJobLive(undefined, now)).toBe(false)
    })

    it('reads a reporting sibling as live even when the projected primary row is old', () => {
        // The list projection carries the newest heartbeat across running jobs.
        const now = 1_000 + ATTACHED_JOB_STALE_MS + 1
        expect(isAttachedJobLive(job({ heartbeatAt: 1_000, latestRunningHeartbeatAt: now }), now)).toBe(true)
        expect(isAttachedJobLive(job({ heartbeatAt: 1_000, latestRunningHeartbeatAt: 1_000 }), now)).toBe(false)
    })

    it('appends no-heartbeat age when stale so frozen counts are obvious', () => {
        const heartbeatAt = 1_000
        const now = heartbeatAt + ATTACHED_JOB_STALE_MS + 60 * 60_000
        expect(
            formatAttachedJobProgress(
                job({ done: 3700, total: 4441, heartbeatAt, startedAt: heartbeatAt }),
                now
            )
        ).toBe('83% · 3700/4441 · 1h 15m · no heartbeat · 1h 15m')
    })

    // The list asks the hub for the verdict (`?jobStates=true`); these are the
    // only two things the browser may do with it: read it, and age it against
    // the hub's clock. Re-deriving it from a heartbeat is the bug the switch
    // exists to delete (2026-12-11 audit, A).
    describe('sessionJobState', () => {
        const heartbeatAt = 1_000

        it('prefers the hub verdict over the row it came with', () => {
            // Raw row says "reporting one minute ago", so a local computation
            // would call this live; the hub says the supervisor is gone.
            const now = heartbeatAt + 60_000
            expect(sessionJobState({
                attachedJob: job({ heartbeatAt }),
                attachedJobState: 'stale',
                attachedJobLiveUntil: null
            }, now)).toBe('stale')
            // …and the other direction: the hub says live, so no local reading
            // of an old heartbeat and a skewed laptop clock may override it.
            expect(sessionJobState({
                attachedJob: job({ heartbeatAt }),
                attachedJobState: 'live',
                attachedJobLiveUntil: heartbeatAt + ATTACHED_JOB_STALE_MS
            }, now)).toBe('live')
        })

        it('ages a live verdict to stale at the deadline the hub sent', () => {
            const liveUntil = heartbeatAt + ATTACHED_JOB_STALE_MS
            const row = {
                attachedJob: job({ heartbeatAt }),
                attachedJobState: 'live' as const,
                attachedJobLiveUntil: liveUntil
            }
            // Exactly at the deadline is still a report — the window is
            // `now - heartbeatAt > 15min`, the hub's own boundary.
            expect(sessionJobState(row, liveUntil)).toBe('live')
            expect(sessionJobState(row, liveUntil + 1)).toBe('stale')
        })

        it('never un-flips a stale or absent verdict', () => {
            const now = heartbeatAt + 30 * 24 * 60 * 60_000
            expect(sessionJobState({ attachedJob: job({ heartbeatAt }), attachedJobState: 'stale', attachedJobLiveUntil: null }, now)).toBe('stale')
            expect(sessionJobState({ attachedJob: null, attachedJobState: 'none', attachedJobLiveUntil: null }, now)).toBe('none')
        })

        it('answers from the shared predicate when the row carries no verdict', () => {
            // Rows patched by SSE after the read, rows restored from an older
            // hub's offline cache, and hubs older than the switch: the same
            // predicate the hub computed with, called here instead.
            const fresh = heartbeatAt + 60_000
            expect(sessionJobState({ attachedJob: job({ heartbeatAt }) }, fresh)).toBe('live')
            expect(sessionJobState({ attachedJob: job({ heartbeatAt }) }, heartbeatAt + ATTACHED_JOB_STALE_MS + 1)).toBe('stale')
            expect(sessionJobState({ attachedJob: null }, fresh)).toBe('none')
        })
    })
})
