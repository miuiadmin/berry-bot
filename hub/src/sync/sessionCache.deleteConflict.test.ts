import { describe, expect, it } from 'bun:test'
import { ATTACHED_JOB_STALE_MS } from '@berry/protocol'
import type { SyncEvent } from '@berry/protocol/types'
import { Store } from '../store'
import type { EventPublisher } from './eventPublisher'
import { SessionCache } from './sessionCache'
import { SessionDeleteConflict, SESSION_DELETE_CONFLICT_MESSAGES } from './sessionDeleteConflict'

function createPublisher(events: SyncEvent[]): EventPublisher {
    return {
        emit: (event: SyncEvent) => {
            events.push(event)
        }
    } as unknown as EventPublisher
}

function makeCache(): { store: Store; cache: SessionCache } {
    const store = new Store(':memory:')
    return { store, cache: new SessionCache(store, createPublisher([])) }
}

function stopReporting(cache: SessionCache, store: Store, sessionId: string): void {
    store.sessions.setSessionActive(sessionId, false, Date.now(), 'default')
    cache.refreshSession(sessionId)
}

async function deleteConflict(cache: SessionCache, sessionId: string): Promise<SessionDeleteConflict> {
    try {
        await cache.deleteSession(sessionId)
    } catch (error) {
        expect(error).toBeInstanceOf(SessionDeleteConflict)
        return error as SessionDeleteConflict
    }
    throw new Error('deleteSession resolved; expected a SessionDeleteConflict')
}

/**
 * The route answers a lifecycle refusal with the `code` the clients classify by
 * (web `parseErrorCode`, iOS `machineCode`, Android `parseErrorCode`). That code
 * has to come off the error, not off its sentence — `'active'` as a substring of
 * the attached-job sentence is exactly the confusion that made the DELETE route's
 * catch answer a 409 without a code (2026-12-12 audit).
 */
describe('sessionCache.deleteSession: the conflict it throws carries its code', () => {
    it('throws session_active for a session that is still running', async () => {
        const { store, cache } = makeCache()
        const session = cache.getOrCreateSession(
            'delete-conflict-active',
            { path: '/tmp/project', host: 'localhost', flavor: 'claude' },
            null,
            'default'
        )
        cache.handleSessionAlive({ sid: session.id, time: Date.now(), thinking: false })

        const error = await deleteConflict(cache, session.id)
        expect(error.code).toBe('session_active')
        expect(error.message).toBe(SESSION_DELETE_CONFLICT_MESSAGES.session_active)
        expect(store.sessions.getSession(session.id)).not.toBeNull()
        store.close()
    })

    it('throws attached_job_running for an inactive session whose job still reports', async () => {
        const { store, cache } = makeCache()
        const session = cache.getOrCreateSession(
            'delete-conflict-job',
            { path: '/tmp/project', host: 'localhost', flavor: 'claude' },
            null,
            'default'
        )
        stopReporting(cache, store, session.id)
        store.sessionJobs.upsert(session.id, 'beets', { label: 'beets import', status: 'running' })

        const error = await deleteConflict(cache, session.id)
        expect(error.code).toBe('attached_job_running')
        expect(error.message).toBe(SESSION_DELETE_CONFLICT_MESSAGES.attached_job_running)
        expect(store.sessions.getSession(session.id)).not.toBeNull()
        store.close()
    })

    it('still deletes over a zombie meter: a heartbeat past the window is a record, not work', async () => {
        const { store, cache } = makeCache()
        const session = cache.getOrCreateSession(
            'delete-conflict-zombie',
            { path: '/tmp/project', host: 'localhost', flavor: 'claude' },
            null,
            'default'
        )
        stopReporting(cache, store, session.id)
        store.sessionJobs.upsert(
            session.id,
            'beets',
            { label: 'beets import', status: 'running' },
            Date.now() - ATTACHED_JOB_STALE_MS - 60_000
        )

        await cache.deleteSession(session.id)
        expect(store.sessions.getSession(session.id)).toBeNull()
        store.close()
    })
})
