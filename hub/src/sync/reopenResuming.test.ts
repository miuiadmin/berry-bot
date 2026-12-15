import { describe, expect, it, mock } from 'bun:test'

/**
 * A reopen asked while the session's own reopen is still in flight answers at once (`resuming`) instead of
 * waiting on the same promise again. That await is what made a second click — or a retry after the first
 * request died on the way — hang for as long as the first, and left a session looking unrecoverable while
 * the hub was still opening it (the access log of the 2026-12-15 incident: two `reopen` requests from the
 * client, both `499` because the page gave up).
 */
import { SyncEngine } from './syncEngine'

describe('reopen asked twice', () => {
    it('answers the second ask immediately and names the in-flight reopen', async () => {
        const engine = Object.create(SyncEngine.prototype) as SyncEngine
        const pending = Promise.resolve({ type: 'success' as const, sessionId: 's1', resumed: true })
        ;(engine as unknown as { reopenTails: Map<string, Promise<unknown>> }).reopenTails = new Map([['s1', pending]])
        ;(engine as unknown as { resumeTails: Map<string, Promise<unknown>> }).resumeTails = new Map()
        ;(engine as unknown as { historyActionsInFlight: Set<string> }).historyActionsInFlight = new Set()
        ;(engine as unknown as { isPtySession: () => boolean }).isPtySession = () => false
        ;(engine as unknown as { archivedForkPending: () => boolean }).archivedForkPending = () => false

        const answer = await engine.reopenSession('s1', 'ns')
        expect(answer).toEqual({ type: 'success', sessionId: 's1', resumed: false, resuming: true })
    })

    it('answers a pending resume the same way rather than awaiting it', async () => {
        const engine = Object.create(SyncEngine.prototype) as SyncEngine
        ;(engine as unknown as { reopenTails: Map<string, Promise<unknown>> }).reopenTails = new Map()
        ;(engine as unknown as { resumeTails: Map<string, Promise<unknown>> }).resumeTails = new Map([['s1', Promise.resolve({ type: 'success', sessionId: 's1', resumed: true })]])
        ;(engine as unknown as { historyActionsInFlight: Set<string> }).historyActionsInFlight = new Set()
        ;(engine as unknown as { isPtySession: () => boolean }).isPtySession = () => false
        ;(engine as unknown as { archivedForkPending: () => boolean }).archivedForkPending = () => false

        const answer = await engine.reopenSession('s1', 'ns')
        expect(answer).toEqual({ type: 'success', sessionId: 's1', resumed: false, resuming: true })
    })
})
