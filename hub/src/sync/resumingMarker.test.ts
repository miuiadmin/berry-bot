import { describe, expect, it } from 'bun:test'
import { RESUMING_MARKER_MAX_MS } from './syncEngine'
import { SESSION_LIFECYCLE_RESUMING, isLiveLifecycleState } from '@berry/protocol/sessionLifecycle'
import { MetadataSchema } from '@berry/protocol/schemas'

/**
 * A resume is a fact on the row, not only in the response of the request that started it.
 *
 * 0.2.4 answered `resuming` to the caller; a page that reloaded had no mutation of its own to look at and called the
 * session stopped while the hub was opening it. `metadata.resumingSince` (with the lifecycle value that reads as live)
 * is what every client can see, and the sweep is what keeps it from outliving its attempt.
 */
describe('the resuming marker', () => {
    it('is part of the metadata contract, and reads as a live session', () => {
        // `MetadataSchema` has required fields of its own (a path and a host); the marker is what this pins.
        const base = { path: '/tmp/p', host: 'mac.local' }
        expect(MetadataSchema.parse({ ...base, resumingSince: 1_700_000_000_000 }).resumingSince).toBe(1_700_000_000_000)
        expect(MetadataSchema.parse(base).resumingSince).toBeUndefined()
        expect(isLiveLifecycleState(SESSION_LIFECYCLE_RESUMING)).toBe(true)
        // Archived is still not live: a row being reopened is not a dead row, and a dead row is not reopened by this.
        expect(isLiveLifecycleState('archived')).toBe(false)
    })

    it('gives a sweep a bound, so a marker cannot pin a row forever', () => {
        expect(RESUMING_MARKER_MAX_MS).toBeGreaterThan(0)
        // Longer than a spawn's own budget (30s, 60s for Codex) plus readiness, so the sweep never races a live attempt.
        expect(RESUMING_MARKER_MAX_MS).toBeGreaterThan(2 * 60_000)
    })
})
