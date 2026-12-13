import { describe, expect, it } from 'vitest'

import { HubClock } from '@/lib/hubClock'
import { sessionJobState, type SessionJobVerdictFields } from '@/lib/attachedJob'

/**
 * A verdict is a *claim*, not a derivation: this client may only say "live" or "stale" when it holds the hub's
 * clock. Before the first answer it holds none — and a heartbeat aged against the device clock is how a live
 * meter became a zombie (device fast) or a dead one kept pulsing (device slow). v29.271 fixed this on iOS and
 * Android; these are the same three answers for web.
 */
const row: SessionJobVerdictFields = {
    attachedJob: { key: 'k', label: 'k', status: 'running', heartbeatAt: 1_000, startedAt: 0, updatedAt: 1 },
}

describe('a verdict without the hub clock', () => {
    it('makes no claim at all — not live, not stale, not none', () => {
        const clock = new HubClock()
        expect(clock.nowOrNull()).toBeUndefined()
        expect(sessionJobState(row, clock.nowOrNull())).toBeNull()
    })

    it('answers one the moment an answer carries the clock', () => {
        const clock = new HubClock()
        clock.observe(1_000 + 60_000)
        expect(sessionJobState(row, clock.nowOrNull())).toBe('live')
        // And it ages on the hub's timeline, not the device's: past the 15 min window it is a record.
        clock.observe(1_000 + 16 * 60_000)
        expect(sessionJobState(row, clock.nowOrNull())).toBe('stale')
    })

    it('says nothing rather than guessing when the hub has not spoken since', () => {
        // `now()` still returns the wall clock for ages; that number is what must NOT reach a claim.
        const clock = new HubClock()
        expect(Number.isFinite(clock.now())).toBe(true)
        expect(sessionJobState(row, undefined)).toBeNull()
        expect(sessionJobState(row, null)).toBeNull()
    })
})
