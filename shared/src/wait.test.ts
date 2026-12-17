import { describe, expect, it } from 'bun:test'
import { describeWait, waitExpired, waitRemainingMs, waitUntil } from './wait'

/**
 * A wait is three answers: what it waits for, when it ends, and what happens then. The type carries all three; this pins
 * the one thing a number alone cannot express — that there is no such thing as a wait with no deadline.
 */
describe('a wait', () => {
    it('refuses to exist without a deadline', () => {
        expect(() => waitUntil('auto-upgrade', Number.POSITIVE_INFINITY, 'retry')).toThrow(/no deadline/)
        expect(() => waitUntil('auto-upgrade', Number.NaN, 'retry')).toThrow(/no deadline/)
    })

    it('expires exactly at its deadline, not before', () => {
        const wait = waitUntil('upgrade-gate', 1_000, 'retry')
        expect(waitExpired(wait, 999)).toBe(false)
        expect(waitExpired(wait, 1_000)).toBe(true)
        expect(waitRemainingMs(wait, 400)).toBe(600)
        expect(waitRemainingMs(wait, 5_000)).toBe(0)
    })

    it('says what it is waiting for, in words a log can carry', () => {
        expect(describeWait(waitUntil('auto-upgrade:verify', 900_000, 'retry'), 0)).toBe('auto-upgrade:verify wait ends in 15m (retry)')
    })
})
