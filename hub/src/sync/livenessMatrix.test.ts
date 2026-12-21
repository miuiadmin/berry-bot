import { describe, expect, it } from 'bun:test'
import { Store } from '../store'
import { SessionTaskRunner, SESSION_TASK_ADVANCE_GRACE_MIN_MS } from './sessionTaskRunner'
import type { SessionWakeResult, WakeableSession } from './sessionWakeGate'
import type { StoredSessionTask } from '../store/sessionTasks'

/**
 * The liveness invariants, over the whole matrix instead of one scenario at a time.
 *
 * The retrospective (docs/DELIVERY_ARCHITECTURE_RETROSPECTIVE.md) counted 14 findings in one class: a wait that only ends
 * when the other side shows up. Every fix pinned one cell — `repeat`, an active session, an indeterminate row — and the
 * next release found the cell beside it (`queue`, an offline session). This walks all of them and asserts the three
 * things the class is about, so a new cell cannot be quietly exempt:
 *
 *   1. a prompt nobody can account for is released within its grace, whatever its kind and whether or not its session runs;
 *   2. a row that is still deliverable (`queued`) is NOT released — waiting on the agent is not a deadlock, and releasing
 *      it would let the same prompt run twice;
 *   3. nothing automatic ever puts a row back into `queued`.
 */
const T0 = 1_700_000_000_000
const MINUTE = 60_000

type Delivery = 'queued' | 'dispatching' | 'indeterminate' | 'unverified' | 'absent' | 'lost'

function harness(active: boolean) {
    const store = new Store(':memory:')
    const sessionId = store.sessions.getOrCreateSession('matrix-session', { path: '/tmp', flavor: 'cursor' }, null, 'default').id
    const session: WakeableSession = { id: sessionId, namespace: 'default', active, archived: false }
    let clock = T0
    const sent: string[] = []
    const runner = new SessionTaskRunner({
        store,
        getSession: () => session,
        wake: async (): Promise<SessionWakeResult> => ({ type: 'active' }),
        sendMessage: async (id, payload, accept) => {
            store.addMessageForCurrentSession(
                id,
                { role: 'user', content: { type: 'text', text: payload.text }, meta: { sentFrom: 'webapp' } },
                payload.localId,
                null,
                accept,
            )
            sent.push(payload.localId)
        },
        cancelMessage: async () => {},
        onTasksChanged: () => {},
        now: () => clock,
        retryDelayMs: 15_000,
    })
    return {
        store, sessionId, session, sent, runner,
        setClock: (value: number) => { clock = value },
        advance: (ms: number) => { clock += ms },
        task: (id: string) => store.sessionTasks.getById(id) as StoredSessionTask,
    }
}

/** Grace for a 10-minute task: `max(30 min, 2 × interval)`. */
const GRACE = SESSION_TASK_ADVANCE_GRACE_MIN_MS
const KINDS = ['repeat', 'queue'] as const
const DELIVERIES: Delivery[] = ['queued', 'dispatching', 'indeterminate', 'unverified', 'absent', 'lost']
const SESSIONS = [true, false] as const

describe('the task liveness matrix', () => {
    for (const kind of KINDS) {
        for (const delivery of DELIVERIES) {
            for (const active of SESSIONS) {
                const label = `${kind} · ${delivery} · session ${active ? 'running' : 'offline'}`
                it(`settles as designed: ${label}`, async () => {
                    const h = harness(active)
                    const task = h.store.sessionTasks.create({
                        sessionId: h.sessionId,
                        kind,
                        items: kind === 'repeat' ? ['ping'] : ['one', 'two'],
                        intervalMs: 10 * MINUTE,
                        maxRuns: null,
                        startAt: T0,
                        nextRunAt: T0,
                        now: T0,
                    })
                    await h.runner.tick()
                    expect(h.sent).toHaveLength(1)
                    const localId = h.sent[0]!
                    // The agent's telemetry put the row where this cell says it is.
                    h.store.messages.setMessagesDeliveryState(h.sessionId, [localId], delivery === 'queued' ? 'queued' : 'indeterminate')
                    if (delivery !== 'queued' && delivery !== 'indeterminate') {
                        h.store.messages.markMessagesVerified(
                            h.sessionId, localId, delivery === 'dispatching' ? 'held' : delivery === 'unverified' ? 'unknown' : delivery,
                            T0,
                        )
                    }

                    // Past the grace the clock must have acted — without a wake, a hand or an answer from the agent.
                    h.setClock(T0 + GRACE + 1)
                    await h.runner.tick()
                    await h.runner.tick()

                    const row = h.store.messages.getLocalMessageStates(h.sessionId, [localId])[0]
                    if (delivery === 'queued') {
                        // Still deliverable: the agent is slow, not dead. Its prompt is still the task's pending one.
                        expect(h.task(task.id).pendingLocalId).toBe(localId)
                        expect(row?.deliveryState ?? 'queued').toBe('queued')
                        return
                    }
                    if (delivery === 'dispatching') {
                        // A dispatch in flight belongs to the process that owns it, not to the clock: the grace does not
                        // close it (that would let the same prompt run twice while it is still being written). Its end is
                        // the epoch — the owner is replaced and the row is settled then (`steerDeliveryLifecycle`).
                        expect(h.task(task.id).pendingLocalId).toBe(localId)
                        expect(row?.deliveryState).toBe('dispatching')
                        return
                    }
                    // 1. the wait ended on its own
                    expect(h.task(task.id).pendingLocalId).not.toBe(localId)
                    // 2. the row is not quietly re-opened for delivery. `lost` stays the clock's record; `absent` is the
                    // one answer that proves the agent never received it, so it is kept as `absent` for the hub's own
                    // bounded re-delivery instead of being closed (2026-12-21 self-healing audit).
                    expect(row?.deliveryState).toBe(delivery === 'absent' ? 'absent' : 'lost')
                    // 3. and the loop moved on: a repeat takes its next slot, a queue its next prompt
                    expect(h.sent.length).toBeGreaterThan(1)
                })
            }
        }
    }
})
