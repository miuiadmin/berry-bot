import { expect, it, vi } from 'vitest'
import { HUB_CLOCK_HEADER, HubClock, parseHubClockHeader } from './hubClock'
import { isAttachedJobStale } from './attachedJob'

/**
 * The header name is a literal on both sides of the wire — the hub's
 * `HUB_CLOCK_HEADER` (`hub/src/web/listJobState.ts`) and this one — because
 * `web` does not depend on `hub/src`. Pinned here so a rename cannot land on
 * one side only: this string is what the browser's CORS check lets through
 * (`exposeHeaders`) and what every client reads.
 */
it('reads the header the hub sends, by name', () => {
    expect(HUB_CLOCK_HEADER).toBe('X-Berry-Server-Time')
})

it('takes a whole number of epoch milliseconds and nothing else', () => {
    expect(parseHubClockHeader('1765584000000')).toBe(1_765_584_000_000)
    expect(parseHubClockHeader(' 1765584000000 ')).toBe(1_765_584_000_000)
    // Absent, empty, not a number, not an integer, not a millisecond count: no sample rather than a wrong one.
    for (const unreadable of [null, undefined, '', '   ', 'soon', 'NaN', 'Infinity', '1e3', '0x10', '1.5', '-1', '0']) {
        expect(parseHubClockHeader(unreadable)).toBeUndefined()
    }
    // Beyond `Number.isSafeInteger` the value is no longer a millisecond count this page can add to.
    expect(parseHubClockHeader('9007199254740993')).toBeUndefined()
})

it.each([-1, 1])('ages a job against its Hub when client time is offset by %i hour', direction => {
    const hub = new HubClock()
    const monotonic = vi.spyOn(performance, 'now').mockReturnValue(100)
    const wall = vi.spyOn(Date, 'now').mockReturnValue(10_000 + direction * 3_600_000)
    try {
        hub.observe(10_000)
        expect(isAttachedJobStale({ heartbeatAt: 10_000 }, hub.now())).toBe(false)
        monotonic.mockReturnValue(100 + 16 * 60_000)
        expect(isAttachedJobStale({ heartbeatAt: 10_000 }, hub.now())).toBe(true)
    } finally { wall.mockRestore(); monotonic.mockRestore() }
})

it('accepts a backward Hub correction but rejects the response to an older in-flight request', () => {
    const hub = new HubClock()
    const perf = vi.spyOn(performance, 'now').mockReturnValue(1)
    try {
        hub.observe(4_000_000)
        const olderRequest = hub.beginSample()
        hub.observe(1000)
        hub.observe(4_000_100, olderRequest)
        expect(hub.now()).toBe(1000)
        expect(isAttachedJobStale({ heartbeatAt: 1000 }, hub.now())).toBe(false)
    } finally { perf.mockRestore() }
})
