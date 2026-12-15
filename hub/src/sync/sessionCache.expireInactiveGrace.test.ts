import { describe, expect, it } from 'bun:test'
import type { SyncEvent } from '@berry/protocol/types'
import { Store } from '../store'
import type { EventPublisher } from './eventPublisher'
import { SessionCache } from './sessionCache'

function createPublisher(events: SyncEvent[]): EventPublisher {
    return {
        emit: (event: SyncEvent) => {
            events.push(event)
        }
    } as unknown as EventPublisher
}

const baseTime = 1_780_000_000_000

function withMockedClock(run: () => void): void {
    const originalDateNow = Date.now
    Date.now = () => baseTime
    try {
        run()
    } finally {
        Date.now = originalDateNow
    }
}

function createActiveSession(cache: SessionCache, id: string, thinking: boolean): string {
    const session = cache.getOrCreateSession(
        id,
        { path: '/tmp/project', host: 'localhost', flavor: 'claude' },
        null,
        'default'
    )
    cache.handleSessionAlive({
        sid: session.id,
        time: baseTime,
        thinking
    })
    return session.id
}

describe('expireInactive thinking grace', () => {
    it('requires fresh explicit idle after the prompt from the same process, never grace expiry', () => {
        withMockedClock(() => {
            const cache = new SessionCache(new Store(':memory:'), createPublisher([]))
            const session = cache.getOrCreateSession('idle-evidence', {
                path: '/tmp/project', host: 'localhost', flavor: 'claude', machineId: 'machine', hostPid: 123, hostStartMarker: 'marker'
            }, null, 'default')
            const sid = session.id
            const confirmed = () => cache.hasConfirmedIdleAfter(sid, baseTime)
            cache.handleSessionAlive({ sid, time: baseTime, thinking: false })
            expect(confirmed()).toBe(false)
            cache.markMessageQueued(sid, baseTime)
            Date.now = () => baseTime + 10_000
            cache.handleSessionAlive({ sid, time: Date.now(), thinking: false })
            Date.now = () => baseTime + 16_000
            cache.expireInactive(Date.now())
            expect(confirmed()).toBe(false)
            cache.handleSessionAlive({ sid, time: Date.now() })
            expect(confirmed()).toBe(false)
            cache.handleSessionAlive({ sid, time: Date.now(), thinking: false })
            expect(confirmed()).toBe(true)
            const meta = cache.getSession(sid)!.metadata!
            meta.hostStartMarker = 'replacement'
            expect(confirmed()).toBe(false)
            cache.handleSessionAlive({ sid, time: Date.now(), thinking: false })
            meta.hostPid = 456
            expect(confirmed()).toBe(false)
            cache.handleSessionAlive({ sid, time: Date.now(), thinking: false })
            expect(confirmed()).toBe(true)
            Date.now = () => baseTime + 62_000
            expect(confirmed()).toBe(false)
            cache.handleSessionAlive({ sid, time: Date.now(), thinking: false })
            cache.markMessageQueued(sid)
            expect(confirmed()).toBe(false)
        })
    })

    it('keeps a thinking session active past the plain keepalive timeout', () => {
        withMockedClock(() => {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))
            const sessionId = createActiveSession(cache, 'session-thinking-grace-hold', true)
            events.length = 0

            const expired = cache.expireInactive(baseTime + 60_000)

            expect(expired).toEqual([])
            expect(cache.getSession(sessionId)?.active).toBe(true)
            expect(cache.getSession(sessionId)?.thinking).toBe(true)
            expect(events).toEqual([])
        })
    })

    it('expires a thinking session once the extended grace elapses', () => {
        withMockedClock(() => {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))
            const sessionId = createActiveSession(cache, 'session-thinking-grace-expire', true)
            events.length = 0

            const expired = cache.expireInactive(baseTime + 300_001)

            expect(expired).toEqual([sessionId])
            expect(cache.getSession(sessionId)?.active).toBe(false)
            expect(cache.getSession(sessionId)?.thinking).toBe(false)
            expect(events).toContainEqual(expect.objectContaining({ type: 'session-updated',
                data: expect.objectContaining({ active: false, thinking: false, activeTurnStartedAt: null }) }))
            expect(cache.getSession(sessionId)?.activeTurnStartedAt).toBeNull()
        })
    })

    it('still expires an idle session on the plain keepalive timeout', () => {
        withMockedClock(() => {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))
            const sessionId = createActiveSession(cache, 'session-idle-timeout', false)

            expect(cache.expireInactive(baseTime + 44_999)).toEqual([])
            expect(cache.expireInactive(baseTime + 45_001)).toEqual([sessionId])
            expect(cache.getSession(sessionId)?.active).toBe(false)
        })
    })

    it('falls back to the plain timeout once a session stops thinking', () => {
        withMockedClock(() => {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))
            const sessionId = createActiveSession(cache, 'session-thinking-then-idle', true)

            cache.handleSessionAlive({
                sid: sessionId,
                time: baseTime + 120_000,
                thinking: false
            })

            expect(cache.expireInactive(baseTime + 165_001)).toEqual([sessionId])
            expect(cache.getSession(sessionId)?.active).toBe(false)
        })
    })

    it('flips unconfirmed queued thinking back to false once the 15s grace elapses, then expires on the 45s idle timeout', () => {
        withMockedClock(() => {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))
            const sessionId = createActiveSession(cache, 'session-queued-zombie', false)
            cache.markMessageQueued(sessionId, baseTime)
            events.length = 0

            // Still inside the 15s queued-prompt grace.
            expect(cache.expireInactive(baseTime + 14_999)).toEqual([])
            expect(cache.getSession(sessionId)?.thinking).toBe(true)
            expect(events).toEqual([])

            // Grace elapses with no keepalive confirming thinking=true: flip back to idle.
            expect(cache.expireInactive(baseTime + 15_000)).toEqual([])
            expect(cache.getSession(sessionId)?.active).toBe(true)
            expect(cache.getSession(sessionId)?.thinking).toBe(false)
            expect(cache.getSession(sessionId)?.activeTurnStartedAt).toBeNull()
            expect(cache.getQueuedThinkingGraceDeadline(sessionId)).toBeNull()
            expect(events).toEqual([
                expect.objectContaining({
                    type: 'session-updated',
                    sessionId,
                    data: expect.objectContaining({ thinking: false, activeTurnStartedAt: null })
                })
            ])
            const turns = store.turns.list('default', 0, baseTime + 60_000)
            expect(turns).toHaveLength(1)
            expect(turns[0]).toMatchObject({ trigger: 'hub_prompt', endReason: 'expired', endedAt: baseTime + 15_000 })

            // Now idle, so the session expires on the 45s keepalive timeout instead of 300s.
            events.length = 0
            expect(cache.expireInactive(baseTime + 45_001)).toEqual([sessionId])
            expect(cache.getSession(sessionId)?.active).toBe(false)
            expect(cache.getSession(sessionId)?.thinking).toBe(false)
        })
    })

    it('expires in the same pass when unconfirmed queued grace outlives the 45s idle timeout', () => {
        const originalDateNow = Date.now
        Date.now = () => baseTime
        try {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))
            const sessionId = createActiveSession(cache, 'session-queued-past-45s', false)

            // Prompt arrives 35s after the last keepalive (CLI died quietly in the meantime).
            Date.now = () => baseTime + 35_000
            cache.markMessageQueued(sessionId, baseTime + 35_000)
            events.length = 0

            // At T+50s the 15s grace expires and activeAt is already >45s stale:
            // expire in one shot with one session-updated event and a valid turn end time.
            Date.now = () => baseTime + 50_000
            expect(cache.expireInactive(baseTime + 50_000)).toEqual([sessionId])
            expect(cache.getSession(sessionId)?.active).toBe(false)
            expect(cache.getSession(sessionId)?.thinking).toBe(false)
            const updates = events.filter((event) => event.type === 'session-updated')
            expect(updates).toHaveLength(1)
            expect(updates[0]).toMatchObject({
                sessionId,
                data: expect.objectContaining({ active: false, thinking: false, activeTurnStartedAt: null })
            })
            const turns = store.turns.list('default', 0, baseTime + 60_000)
            expect(turns).toHaveLength(1)
            expect(turns[0]).toMatchObject({ trigger: 'hub_prompt', endReason: 'expired', endedAt: baseTime + 50_000 })
        } finally {
            Date.now = originalDateNow
        }
    })

    it('keeps the 5-minute thinking grace once the CLI confirms thinking=true before going quiet', () => {
        const originalDateNow = Date.now
        Date.now = () => baseTime
        try {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))
            const sessionId = createActiveSession(cache, 'session-queued-confirmed', false)
            cache.markMessageQueued(sessionId, baseTime)

            Date.now = () => baseTime + 2_000
            cache.handleSessionAlive({ sid: sessionId, time: baseTime + 2_000, thinking: true })
            events.length = 0

            expect(cache.expireInactive(baseTime + 20_000)).toEqual([])
            expect(cache.expireInactive(baseTime + 60_000)).toEqual([])
            expect(cache.getSession(sessionId)?.active).toBe(true)
            expect(cache.getSession(sessionId)?.thinking).toBe(true)
            expect(events).toEqual([])
        } finally {
            Date.now = originalDateNow
        }
    })

    it('keeps the 5-minute thinking grace when a follow-up prompt is queued on an already-thinking session', () => {
        const originalDateNow = Date.now
        Date.now = () => baseTime
        try {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))
            const sessionId = createActiveSession(cache, 'session-already-thinking-queued', true)

            Date.now = () => baseTime + 5_000
            cache.markMessageQueued(sessionId, baseTime + 5_000)
            events.length = 0

            // Grace elapses at T+20s, but the agent was already genuinely thinking before the follow-up.
            expect(cache.expireInactive(baseTime + 25_000)).toEqual([])
            expect(cache.expireInactive(baseTime + 60_000)).toEqual([])
            expect(cache.getSession(sessionId)?.active).toBe(true)
            expect(cache.getSession(sessionId)?.thinking).toBe(true)
            expect(cache.getQueuedThinkingGraceDeadline(sessionId)).toBeNull()
            expect(events).toEqual([])
        } finally {
            Date.now = originalDateNow
        }
    })

    it('clears thinking when an already-thinking session reports idle during queued grace and then goes silent', () => {
        const originalDateNow = Date.now
        Date.now = () => baseTime
        try {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))
            const sessionId = createActiveSession(cache, 'session-thinking-idle-in-grace', true)

            Date.now = () => baseTime + 5_000
            cache.markMessageQueued(sessionId, baseTime + 5_000)

            // Agent finishes turn 1 and reports idle while still inside the 15s grace (until T+20s).
            Date.now = () => baseTime + 8_000
            cache.handleSessionAlive({ sid: sessionId, time: baseTime + 8_000, thinking: false })
            expect(cache.getSession(sessionId)?.thinking).toBe(true)
            events.length = 0

            // CLI then dies: once the grace ends at T+20s, thinking clears and 45s idle expiry applies.
            expect(cache.expireInactive(baseTime + 20_000)).toEqual([])
            expect(cache.getSession(sessionId)?.thinking).toBe(false)
            expect(cache.getSession(sessionId)?.active).toBe(true)
            expect(cache.expireInactive(baseTime + 53_001)).toEqual([sessionId])
            expect(cache.getSession(sessionId)?.active).toBe(false)
        } finally {
            Date.now = originalDateNow
        }
    })

    it('drops unconfirmed queued thinking while the runner still vouches for the process', () => {
        withMockedClock(() => {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))
            const sessionId = createActiveSession(cache, 'session-queued-runner-vouch', false)
            cache.noteRunnerDeclaredSessions('machine-1', [sessionId], baseTime)
            cache.markMessageQueued(sessionId, baseTime)
            events.length = 0

            expect(cache.expireInactive(baseTime + 15_000)).toEqual([])
            expect(cache.getSession(sessionId)?.active).toBe(true)
            expect(cache.getSession(sessionId)?.thinking).toBe(false)
            expect(events).toEqual([
                expect.objectContaining({
                    type: 'session-updated',
                    sessionId,
                    data: expect.objectContaining({ thinking: false, activeTurnStartedAt: null })
                })
            ])
        })
    })
})
