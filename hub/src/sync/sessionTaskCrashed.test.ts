import { describe, expect, it } from 'bun:test'
import { Store } from '../store'
import type { StoredSessionTask } from '../store/sessionTasks'
import {
    SESSION_TASK_ADVANCE_GRACE_MIN_MS,
    SESSION_TASK_CRASHED_PROMPT_REASK_MS,
    SESSION_TASK_HAND_ONLY_PAUSE_AFTER,
    SessionTaskRunner
} from './sessionTaskRunner'
import type { WakeableSession } from './sessionWakeGate'

/**
 * A prompt queued for a session whose process crashed used to wait for good. The session is archived — which nothing
 * wakes — and the row is `queued`, the one state the clock never closes because it is deliverable; the task skipped a
 * slot every interval with no deadline in sight. On 2026-12-25 three loop tasks sat like that for up to six hours.
 *
 * What is pinned here: the prompt gets the grace every unaccounted prompt gets, the wait says when it runs out, and
 * past it the hub asks to have the prompt taken back — once, then at the pace it asks a CLI about a cancelled prompt.
 * A session its owner archived is left alone: that wait is the owner's choice, and the hand that opens it again finds
 * the prompt.
 */
const MINUTE = 60_000
const T0 = 1_700_000_000_000

function makeHarness(options: { askSettles?: boolean } = { askSettles: true }) {
    const store = new Store(':memory:')
    const sessionId = store.sessions.getOrCreateSession('crashed-session', { path: '/tmp', flavor: 'dsh' }, null, 'default').id
    const session: WakeableSession = { id: sessionId, namespace: 'default', active: true, archived: false }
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
    const abandoned: Array<{ taskId: string; localId: string | null }> = []
    /** How often the clients were told the task changed: a wait that is written down again on every tick would say so on every tick. */
    let changes = 0
    const runner = new SessionTaskRunner({
        store,
        getSession: () => session,
        // The gate refuses an archived session without spending a resume.
        wake: async () => ({
            type: 'refused' as const,
            failure: { code: 'session_archived', message: 'The session process crashed; the session is archived until it is reopened' }
        }),
        sendMessage: async (id: string, payload: { text: string; localId: string }) => {
            store.messages.addMessage(id, { role: 'user', content: { type: 'text', text: payload.text } }, payload.localId, null, clock)
        },
        cancelMessage: async () => {},
        // What the engine does with the ask, as a pause does with a prompt: the row goes, and the prompt is not counted.
        abandonPrompt: async (current: StoredSessionTask) => {
            abandoned.push({ taskId: current.id, localId: current.pendingLocalId })
            if (options.askSettles) {
                store.messages.deleteQueuedMessageById(current.sessionId, current.pendingLocalId as string)
                store.sessionTasks.unsentPending(current.id, current.pendingLocalId as string, clock)
            }
        },
        onTasksChanged: () => { changes += 1 },
        now: () => clock,
        log: () => {},
    } as never)
    return {
        runner, store, sessionId, task, abandoned,
        changes: () => changes,
        taskNow: () => store.sessionTasks.getById(task.id)!,
        rowState: (localId: string) => store.messages.lookupQueuedMessage(sessionId, localId).status,
        advance: (ms: number) => { clock += ms },
        crash: () => { session.active = false; session.archived = true; session.crashed = true },
        archive: () => { session.active = false; session.archived = true },
        reopen: () => { session.active = true; session.archived = false; session.crashed = false },
    }
}

describe('a prompt waiting on a session whose process crashed', () => {
    it('gets the grace, with the end of the wait said; past it, it is taken back and the task is paused with the reason', async () => {
        const h = makeHarness()
        await h.runner.tick()
        const localId = h.taskNow().pendingLocalId!
        expect(h.rowState(localId)).toBe('queued')

        h.crash()
        h.advance(10 * MINUTE)
        await h.runner.tick()
        // Within the grace nothing is let go: a hand that reopens the session now finds the prompt, and the loop goes on.
        expect(h.abandoned).toEqual([])
        expect(h.taskNow().pendingLocalId).toBe(localId)
        // The wait has an end now, where before it had none.
        expect(h.taskNow()).toMatchObject({ state: 'active', lastError: 'session_archived', waitingReason: 'prompt_not_taken' })
        expect(h.taskNow().deadlineAt).toBe(h.taskNow().pendingSince! + SESSION_TASK_ADVANCE_GRACE_MIN_MS)

        // Said once. A later tick finds it written down and says nothing: the wait does not flap.
        const said = h.changes()
        await h.runner.tick()
        await h.runner.tick()
        expect(h.changes()).toBe(said)

        h.advance(SESSION_TASK_ADVANCE_GRACE_MIN_MS)
        await h.runner.tick()
        expect(h.abandoned).toEqual([{ taskId: h.task.id, localId }])
        // Taken back as a pause takes a prompt: its row is gone and it is not counted.
        expect(h.rowState(localId)).toBe('absent')
        expect(h.taskNow()).toMatchObject({ pendingLocalId: null, runCount: 0, waitingReason: null, deadlineAt: null })

        // The session is still one only a hand can open. The slot that passed while the prompt waited was skipped, so
        // the task meets that at its next one: after the usual streak it is paused with the reason — which is what a
        // person sees, instead of a loop skipping slots in the dark.
        h.advance(10 * MINUTE)
        for (let tick = 0; tick < SESSION_TASK_HAND_ONLY_PAUSE_AFTER; tick += 1) {
            await h.runner.tick()
            h.advance(5_000)
        }
        expect(h.taskNow()).toMatchObject({ state: 'paused', nextRunAt: null, lastError: 'session_archived' })
    })

    it('asks again only as often as the hub asks a CLI about a cancelled prompt, while the prompt is still there', async () => {
        const h = makeHarness({ askSettles: false })
        await h.runner.tick()
        const localId = h.taskNow().pendingLocalId!
        h.crash()
        h.advance(10 * MINUTE + SESSION_TASK_ADVANCE_GRACE_MIN_MS)
        await h.runner.tick()
        await h.runner.tick()
        expect(h.abandoned).toEqual([{ taskId: h.task.id, localId }])

        h.advance(SESSION_TASK_CRASHED_PROMPT_REASK_MS - 1)
        await h.runner.tick()
        expect(h.abandoned).toHaveLength(1)

        h.advance(1)
        await h.runner.tick()
        expect(h.abandoned).toHaveLength(2)
        // Nothing was let go on the hub's own word: the prompt is the task's until the ask settles it.
        expect(h.taskNow().pendingLocalId).toBe(localId)
    })

    it('is left to the hand that reopens a session its owner archived, with no deadline announced', async () => {
        const h = makeHarness()
        await h.runner.tick()
        const localId = h.taskNow().pendingLocalId!

        h.archive()
        h.advance(10 * MINUTE + SESSION_TASK_ADVANCE_GRACE_MIN_MS + MINUTE)
        await h.runner.tick()
        expect(h.abandoned).toEqual([])
        expect(h.taskNow().pendingLocalId).toBe(localId)
        expect(h.rowState(localId)).toBe('queued')
        expect(h.taskNow().deadlineAt).toBeNull()
    })

    it('is delivered as if nothing happened when the session is reopened within the grace', async () => {
        const h = makeHarness()
        await h.runner.tick()
        const localId = h.taskNow().pendingLocalId!

        h.crash()
        h.advance(10 * MINUTE)
        await h.runner.tick()

        // Reopened by a hand: the session runs again, and the agent takes the prompt that waited.
        h.reopen()
        h.advance(10 * MINUTE)
        h.store.messages.markMessagesInvoked(h.sessionId, [localId], h.taskNow().pendingSince! + 20 * MINUTE)
        await h.runner.tick()
        expect(h.abandoned).toEqual([])
        expect(h.taskNow()).toMatchObject({ pendingLocalId: null, runCount: 1, state: 'active', lastError: null })
    })
})
