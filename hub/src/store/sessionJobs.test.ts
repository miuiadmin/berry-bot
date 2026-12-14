import { describe, expect, it } from 'bun:test'
import { ATTACHED_JOB_STALE_MS } from '@berry/protocol'
import { Store } from './index'

/**
 * The meters of jobs whose supervisor is gone (2026-12-11 audit, I-1).
 *
 * `berry-bot job run` writes the terminal status itself, and it is spawned under the
 * agent's shell: when the session's process is ended the supervisor goes with it
 * and the row keeps `running` for the rest of the hub's run. What is under test
 * here is the write that ends it — the CAS that leaves a supervisor which is in
 * fact still there alone, and the two fields that decide whether the settlement
 * wakes a session or not.
 */

const NOW = 1_800_000_000_000
const STALE = NOW - ATTACHED_JOB_STALE_MS - 60_000

function withStore(run: (store: Store) => void): void {
    const store = new Store(':memory:')
    try {
        run(store)
    } finally {
        store.close()
    }
}

function session(store: Store, name: string): string {
    return store.sessions.getOrCreateSession(name, { path: '/tmp' }, null, 'default').id
}

describe('settling a job meter whose supervisor is gone', () => {
    it('writes `failed` with the wait off, and leaves the run generation alone', () => {
        withStore((store) => {
            const id = session(store, 'settle-one')
            store.sessionJobs.upsert(id, 'r11s', {
                label: 'R11s VM',
                status: 'running',
                runId: 'run-generation',
                wakeOnTerminal: true,
                wakePrompt: 'the job finished'
            }, STALE)
            const before = store.sessionJobs.get(id, 'r11s')!
            expect(before.status).toBe('running')

            const result = store.sessionJobs.settle(id, 'r11s', before.heartbeatAt, NOW)

            expect(result.outcome).toBe('settled')
            const after = store.sessionJobs.get(id, 'r11s')!
            expect(after.status).toBe('failed')
            // A terminal row with the opt-in set is one `claimSessionJobTerminalWake` would deliver: a wake for a job
            // that ended hours ago, resuming the session a restart is in the middle of ending (I-5).
            expect(after.wakeOnTerminal).toBe(false)
            expect(store.sessionJobs.listPendingTerminalWakes()).toEqual([])
            // The generation stays: a supervisor that is in fact alive takes its row back with its next heartbeat, and
            // its late terminal PATCH still matches `run_id`.
            expect(after.runId).toBe('run-generation')
            expect(after.detail).toContain('its supervisor stopped reporting')
            expect(after.updatedAt).toBe(NOW)
        })
    })

    it('does nothing to a row that reported since the caller looked', () => {
        withStore((store) => {
            const id = session(store, 'settle-raced')
            store.sessionJobs.upsert(id, 'job', { label: 'Job', status: 'running' }, STALE)
            const read = store.sessionJobs.get(id, 'job')!
            // The supervisor answers while the hub is deciding, as a live one does every five minutes.
            store.sessionJobs.patch(id, 'job', {}, NOW - 1_000)

            expect(store.sessionJobs.settle(id, 'job', read.heartbeatAt, NOW).outcome).toBe('not-running')
            expect(store.sessionJobs.get(id, 'job')!.status).toBe('running')
        })
    })

    it('reports a row that is gone rather than pretending it settled one', () => {
        withStore((store) => {
            const id = session(store, 'settle-gone')
            store.sessionJobs.upsert(id, 'job', { label: 'Job', status: 'running' }, STALE)
            const read = store.sessionJobs.get(id, 'job')!
            // On the harness clock, where this row is stale and may go; `delete` asks the
            // liveness question now, so a test that removes a row has to say when it is.
            store.sessionJobs.delete(id, 'job', undefined, { now: NOW })

            expect(store.sessionJobs.settle(id, 'job', read.heartbeatAt, NOW).outcome).toBe('not-found')
        })
    })

    it('takes the stale rows of one session, and only those', () => {
        withStore((store) => {
            const id = session(store, 'settle-session')
            const other = session(store, 'settle-other')
            store.sessionJobs.upsert(id, 'zombie', { label: 'Zombie', status: 'running' }, STALE)
            store.sessionJobs.upsert(id, 'live', { label: 'Live', status: 'running' }, NOW - 1_000)
            store.sessionJobs.upsert(id, 'done', { label: 'Done', status: 'completed' }, STALE)
            store.sessionJobs.upsert(other, 'zombie', { label: 'Zombie', status: 'running' }, STALE)

            const settled = store.sessionJobs.settleStaleOfSession(id, NOW)

            expect(settled.map((job) => job.key)).toEqual(['zombie'])
            expect(store.sessionJobs.get(id, 'live')!.status).toBe('running')
            expect(store.sessionJobs.get(id, 'done')!.status).toBe('completed')
            // The sweep is per session: another session's meter is its own end's business.
            expect(store.sessionJobs.get(other, 'zombie')!.status).toBe('running')
        })
    })

    it('takes every stale row of the table, for the session that never ends', () => {
        withStore((store) => {
            const one = session(store, 'sweep-one')
            const two = session(store, 'sweep-two')
            store.sessionJobs.upsert(one, 'a', { label: 'A', status: 'running' }, STALE)
            store.sessionJobs.upsert(two, 'b', { label: 'B', status: 'running' }, STALE)
            store.sessionJobs.upsert(two, 'c', { label: 'C', status: 'running' }, NOW - 1_000)

            const settled = store.sessionJobs.settleAllStale(NOW)

            expect(settled.map((job) => `${job.sessionId}:${job.key}`).sort())
                .toEqual([`${one}:a`, `${two}:b`].sort())
            expect(store.sessionJobs.get(two, 'c')!.status).toBe('running')
        })
    })

    it('is not a reason to leave the session alone once it is settled', () => {
        withStore((store) => {
            const id = session(store, 'settle-live-primary')
            store.sessionJobs.upsert(id, 'zombie', { label: 'Zombie', status: 'running' }, STALE)
            // The list, the plan and the idle sweep read this one: a zombie row is not in it.
            expect(store.sessionJobs.getPrimaryLiveRunning(id, NOW)).toBeNull()

            store.sessionJobs.settleStaleOfSession(id, NOW)

            // Settled, it is not `running` any more either — the row is a receipt, not a meter that never moves.
            expect(store.sessionJobs.getPrimaryRunning(id)).toBeNull()
            expect(store.sessionJobs.list(id)[0]!.status).toBe('failed')
        })
    })
})

/**
 * Removing a row is not the same act as settling one (2026-12-11 audit, I-A).
 *
 * The client deletes every `running` meter unconditionally before it deletes a
 * session (`clearRunningAttachedJobs` → `DELETE /sessions/:id/jobs/:key`). What
 * that erases is the record of work in progress, and the supervisor cannot tell:
 * it keeps PATCHing a 404 until it dies. So the removal asks the same question
 * the rest of the hub asks — is this meter alive — and refuses a live one unless
 * the caller confirmed the record it is erasing.
 */
describe('removing a job meter without removing live work', () => {
    it('keeps a row whose supervisor is still reporting', () => {
        withStore((store) => {
            const id = session(store, 'delete-live')
            store.sessionJobs.upsert(id, 'beets', { label: 'Beets', status: 'running', runId: 'run-1' }, NOW - 1_000)

            const result = store.sessionJobs.delete(id, 'beets', 'run-1', { now: NOW })

            expect(result.outcome).toBe('live')
            if (result.outcome === 'live') {
                // The caller is answered with the row it would have erased, not with a code.
                expect(result.job.key).toBe('beets')
                expect(result.job.runId).toBe('run-1')
            }
            expect(store.sessionJobs.get(id, 'beets')!.status).toBe('running')
            expect(store.sessionJobs.list(id)).toHaveLength(1)
        })
    })

    it('counts the exact stale boundary as alive, the way the predicate everyone else reads does', () => {
        withStore((store) => {
            const id = session(store, 'delete-boundary')
            // `isAttachedJobStale` is `now - heartbeatAt > ATTACHED_JOB_STALE_MS`, so this one is not stale yet.
            store.sessionJobs.upsert(id, 'edge', { label: 'Edge', status: 'running' }, NOW - ATTACHED_JOB_STALE_MS)

            expect(store.sessionJobs.delete(id, 'edge', undefined, { now: NOW }).outcome).toBe('live')
            expect(store.sessionJobs.get(id, 'edge')).not.toBeNull()
        })
    })

    it('reports a generation mismatch before it ever asks about liveness', () => {
        withStore((store) => {
            const id = session(store, 'delete-mismatch')
            store.sessionJobs.upsert(id, 'job', { label: 'Job', status: 'running', runId: 'run-now' }, NOW - 1_000)

            expect(store.sessionJobs.delete(id, 'job', 'run-old', { now: NOW }).outcome).toBe('run-mismatch')
            expect(store.sessionJobs.get(id, 'job')!.runId).toBe('run-now')
        })
    })

    it('removes a zombie row without a confirmation — a heartbeat that stopped is not work', () => {
        withStore((store) => {
            const id = session(store, 'delete-zombie')
            store.sessionJobs.upsert(id, 'job', { label: 'Job', status: 'running' }, STALE)

            const result = store.sessionJobs.delete(id, 'job', undefined, { now: NOW })

            expect(result.outcome).toBe('deleted')
            if (result.outcome === 'deleted') {
                // The snapshot is what the audit line names: `state=stale` is read from it.
                expect(result.job.status).toBe('running')
                expect(result.job.heartbeatAt).toBe(STALE)
            }
            expect(store.sessionJobs.get(id, 'job')).toBeNull()
        })
    })

    it('removes a live row when the caller named the record it is erasing', () => {
        withStore((store) => {
            const id = session(store, 'delete-confirmed')
            store.sessionJobs.upsert(id, 'job', { label: 'Job', status: 'running', runId: 'run-1' }, NOW - 1_000)

            expect(store.sessionJobs.delete(id, 'job', 'run-1', { now: NOW, allowLive: true }).outcome).toBe('deleted')
            expect(store.sessionJobs.get(id, 'job')).toBeNull()
        })
    })

    it('never asks about a terminal row: it is a receipt, and the heartbeat of one decides nothing', () => {
        withStore((store) => {
            const id = session(store, 'delete-terminal')
            store.sessionJobs.upsert(id, 'done', { label: 'Done', status: 'completed' }, NOW - 1_000)
            store.sessionJobs.upsert(id, 'failed', { label: 'Failed', status: 'failed' }, NOW - 1_000)

            expect(store.sessionJobs.delete(id, 'done', undefined, { now: NOW }).outcome).toBe('deleted')
            expect(store.sessionJobs.delete(id, 'failed', undefined, { now: NOW }).outcome).toBe('deleted')
            expect(store.sessionJobs.list(id)).toEqual([])
        })
    })

    it('says not-found for a row that is gone rather than inventing a live one', () => {
        withStore((store) => {
            const id = session(store, 'delete-gone')
            store.sessionJobs.upsert(id, 'job', { label: 'Job', status: 'running', runId: 'run-1' }, NOW - 1_000)

            // A supervisor that finished its terminal PATCH and then removed its own row.
            expect(store.sessionJobs.delete(id, 'job', 'run-1', { now: NOW, allowLive: true }).outcome).toBe('deleted')
            expect(store.sessionJobs.delete(id, 'job', 'run-1', { now: NOW }).outcome).toBe('not-found')
        })
    })
})
