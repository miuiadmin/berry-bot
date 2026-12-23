import { describe, expect, it } from 'bun:test'
import { Store } from '../store'
import { advanceGraceFor, SESSION_TASK_ADVANCE_GRACE_MIN_MS, SessionTaskRunner } from './sessionTaskRunner'
import type { WakeableSession } from './sessionWakeGate'

/**
 * The clock's edges. Every wait in the delivery path used to measure time from "the peer showed up", so a process that
 * never came kept a prompt — and the task behind it — alive forever. These pin the three edges that do not need the
 * agent: the advance grace, the cancel budget, and the epoch that settles what a dead process left behind.
 */
const MINUTE = 60_000
const T0 = 1_700_000_000_000

function harness() {
    const store = new Store(':memory:')
    const session = store.sessions.getOrCreateSession('clock-session', { path: '/tmp', flavor: 'dsh', machineId: 'm', hostPid: 1 }, null, 'default')
    const sessionView: WakeableSession = { id: session.id, namespace: 'default', active: true, archived: false }
    let clock = T0
    const task = store.sessionTasks.create({
        sessionId: session.id, kind: 'repeat', items: ['ping'], intervalMs: 10 * MINUTE, maxRuns: null,
        startAt: T0, nextRunAt: T0, now: clock,
    })
    const sent: string[] = []
    const runner = new SessionTaskRunner({
        store,
        getSession: () => sessionView,
        wake: async () => ({ type: 'active' as const }),
        sendMessage: async (id: string, payload: { text: string; localId: string }) => {
            // Dated on the harness clock: these rows are older than the epoch the third case introduces.
            store.messages.addMessage(id, { role: 'user', content: { type: 'text', text: payload.text } }, payload.localId, null, clock)
            sent.push(payload.localId)
        },
        cancelMessage: async () => {},
        onTasksChanged: () => {},
        now: () => clock,
        log: () => {},
    } as never)
    return {
        runner, store, task, sent, sessionId: session.id,
        setClock: (value: number) => { clock = value },
        advance: (ms: number) => { clock += ms },
        taskNow: () => store.sessionTasks.getById(task.id)!,
        runs: () => store.sessionTasks.listRuns(session.id, 20),
    }
}

describe('the delivery clock', () => {
    it('bounds the grace by the interval, so a fast loop is not held longer than a slow one', () => {
        expect(advanceGraceFor(10 * MINUTE)).toBe(SESSION_TASK_ADVANCE_GRACE_MIN_MS)
        expect(advanceGraceFor(60 * MINUTE)).toBe(120 * MINUTE)
    })

    it('releases a prompt nobody accounted for, records it, and lets the loop continue', async () => {
        const h = harness()
        await h.runner.tick()
        const localId = h.sent[0]!
        // The CLI takes the prompt but never confirms, and the row stays unresolved from here on.
        h.store.messages.setMessagesDeliveryState(h.sessionId, [localId], 'indeterminate')

        h.advance(10 * MINUTE)
        await h.runner.tick()
        expect(h.taskNow().pendingLocalId).toBe(localId)

        // Past the grace the clock lets it go: the row keeps a record (`lost`), and the task is free to take its next
        // slot — which it does in the same tick, because the release makes it due again.
        h.advance(SESSION_TASK_ADVANCE_GRACE_MIN_MS)
        await h.runner.tick()
        expect(h.store.messages.getLocalMessageStates(h.sessionId, [localId])[0]?.deliveryState).toBe('lost')
        expect(h.runs().some((run) => run.detail === 'delivery_unresolved')).toBe(true)
        // Released *and* continued: the loop is alive, which is the whole point (the new pending is the next slot).
        expect(h.sent).toHaveLength(2)
        expect(h.taskNow().pendingLocalId).toBe(h.sent[1]!)
    })

    it('settles what a dead process left behind the moment another one is serving the session', async () => {
        const h = harness()
        await h.runner.tick()
        const localId = h.sent[0]!
        h.store.messages.setMessagesDeliveryState(h.sessionId, [localId], 'dispatching')

        // A different process now serves the session (an upgrade, a recycle): the old row is older than it.
        h.store.messages.recordSessionEpoch(h.sessionId, 'default', { pid: 2, startMarker: 'after-upgrade', startedAt: T0 + MINUTE, journaled: false }, T0 + MINUTE)
        expect(h.store.messages.settleAbandonedDeliveries(h.sessionId, T0 + MINUTE, 100)).toEqual([localId])
        expect(h.store.messages.getLocalMessageStates(h.sessionId, [localId])[0]?.deliveryState).toBe('lost')
    })
})
