import { describe, expect, it } from 'bun:test'
import { Store } from '../store'
import { SessionWakeGate, type SessionWakeResumeResult } from './sessionWakeGate'
import { SyncEngine } from './syncEngine'

/**
 * A session whose queued prompt is still waiting, that has left the hub's session cache (inactive for a while), must
 * still be woken: `wakeableSession` used to read the cache only and answer `session_not_found` for ever — a session
 * task's prompt sat 8 hours with nothing picking it up (2026-12-22).
 */
function harness() {
    const store = new Store(':memory:')
    const row = store.sessions.getOrCreateSession('waiting', { path: '/tmp', flavor: 'dsh' }, null, 'default')
    store.messages.addMessage(row.id, { role: 'user', content: { type: 'text', text: 'still waiting' } }, 'berry-task:t:1')
    const session = {
        id: row.id,
        namespace: 'default',
        active: false,
        metadata: { path: '/tmp', flavor: 'dsh', lifecycleState: 'running' }
    }
    const engine = Object.create(SyncEngine.prototype) as SyncEngine
    const internals = engine as unknown as Record<string, unknown>
    internals.store = store
    internals.sessionCache = {
        // Not in the cache; only the store row exists.
        getSession: () => undefined,
        refreshSession: () => ({ ...session, active: (store.sessions.getSession(row.id)?.active ?? false) }),
        getSessions: () => [],
        expireInactive: () => [],
        reconcileKeepaliveIdle: () => undefined
    }
    internals.machineCache = { expireInactive: () => undefined }
    internals.historyActionsInFlight = new Set<string>()
    internals.reportedScheduledMessages = new Set<string>()
    internals.endsInFlight = new Set<string>()
    internals.archiveRequests = new Set<string>()
    internals.openCodeRewindPending = () => false
    internals.reconcileOpenCodeClears = async () => undefined
    internals.reconcileDerivedToolWork = () => undefined
    internals.restartsInFlight = () => 0
    const resumed: string[] = []
    const outcome: { result: SessionWakeResumeResult } = { result: { type: 'error', code: 'no_machine_online', message: 'No machine online' } }
    internals.wakeGate = new SessionWakeGate({
        getSession: (id: string) => (engine as unknown as { wakeableSession(s: string): unknown }).wakeableSession(id) as never,
        resumeSession: async (id: string) => {
            resumed.push(id)
            return outcome.result
        },
        baseBackoffMs: 0
    })
    return { store, row, engine, internals, resumed }
}

describe('SyncEngine wakes a session with a waiting prompt that is no longer in the session cache', () => {
    it('resolves the session from the store instead of answering session_not_found', async () => {
        const h = harness()
        h.internals.messageService = {
            sessionsWithWaitingQueuedMessages: () => [h.row.id]
        }
        // The tick's waiting-wake step with a message service that reports the session.
        ;(h.engine as unknown as { wakeSessionsWithWaitingQueuedMessages(held: Set<string>): void })
            .wakeSessionsWithWaitingQueuedMessages(new Set())
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(h.resumed).toEqual([h.row.id])
        h.store.close()
    })
})
