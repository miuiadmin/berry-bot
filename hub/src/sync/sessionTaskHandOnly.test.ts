import { describe, expect, it } from 'bun:test'
import { Store } from '../store'
import { SESSION_TASK_HAND_ONLY_PAUSE_AFTER, SessionTaskRunner, taskErrorCodeFor } from './sessionTaskRunner'
import type { WakeableSession } from './sessionWakeGate'

/**
 * A loop task whose session was stopped by its owner used to announce "the session cannot be resumed right now;
 * retrying" — every interval, for as long as the stop stood, although no wake opens a stopped session and only a hand
 * does. Two things are pinned here: the reason names the stop, and the loop stops pretending after a short streak (a
 * paused task with a reason a person can act on).
 */
const MINUTE = 60_000
const T0 = 1_700_000_000_000

function makeHarness(options: { stopped?: boolean; archived?: boolean } = {}) {
    const store = new Store(':memory:')
    const sessionId = store.sessions.getOrCreateSession('hand-only-session', { path: '/tmp', flavor: 'dsh' }, null, 'default').id
    const session: WakeableSession = {
        id: sessionId,
        namespace: 'default',
        active: false,
        archived: options.archived === true,
        stopped: options.stopped === true,
    }
    let clock = T0
    const task = store.sessionTasks.create({
        sessionId,
        kind: 'repeat',
        items: ['ping'],
        intervalMs: 10 * MINUTE,
        maxRuns: null,
        startAt: T0,
        nextRunAt: T0,
        now: clock,
    })
    const runner = new SessionTaskRunner({
        store,
        getSession: () => session,
        // The gate refuses a stopped or archived session without spending a resume; `deferred` is what is left.
        wake: async () => ({ type: 'deferred' as const }),
        sendMessage: async () => {},
        cancelMessage: async () => {},
        onTasksChanged: () => {},
        now: () => clock,
        log: () => {},
    } as never)
    return {
        runner, store, sessionId,
        task: () => store.sessionTasks.getById(task.id)!,
        advance: (ms: number) => { clock += ms },
    }
}

describe('a task whose session only a hand can open', () => {
    it('names an owner stop instead of calling it a retry in progress', () => {
        expect(taskErrorCodeFor('user_stopped')).toBe('session_stopped')
        // A transient resume failure is still a retry, and still says so.
        expect(taskErrorCodeFor('resume_unavailable')).toBe('session_unavailable')
        expect(taskErrorCodeFor('resume_failed')).toBe('session_unavailable')
    })

    it('pauses itself with the reason instead of announcing a retry forever', async () => {
        const h = makeHarness({ stopped: true })
        expect(SESSION_TASK_HAND_ONLY_PAUSE_AFTER).toBeGreaterThan(1)
        for (let tick = 0; tick < SESSION_TASK_HAND_ONLY_PAUSE_AFTER; tick += 1) {
            await h.runner.tick()
            h.advance(10 * MINUTE)
        }
        expect(h.task()).toMatchObject({ state: 'paused', nextRunAt: null, lastError: 'session_stopped', runCount: 0 })
        // Paused: the loop picks it up no more, so the same notice cannot be re-issued.
        await h.runner.tick()
        expect(h.task()).toMatchObject({ state: 'paused', lastError: 'session_stopped', runCount: 0 })
    })

    it('keeps an archived session’s own reason, and stays active before the streak is reached', async () => {
        const h = makeHarness({ archived: true })
        await h.runner.tick()
        expect(h.task()).toMatchObject({ state: 'active', lastError: 'session_archived' })
        h.advance(10 * MINUTE)
        await h.runner.tick()
        expect(h.task()).toMatchObject({ state: 'active', lastError: 'session_archived' })
        h.advance(10 * MINUTE)
        await h.runner.tick()
        expect(h.task()).toMatchObject({ state: 'paused', lastError: 'session_archived' })
    })
})
