import { describe, expect, it, setSystemTime } from 'bun:test'
import { Hono } from 'hono'
import type { Session, SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { HUB_CLOCK_HEADER } from '../listJobState'
import { createBootstrapRoutes } from './bootstrap'
import { createSessionsRoutes } from './sessions'

/**
 * ETag / 304 vs. the job verdict: the two adversary cases, on every surface
 * that seeds a list row.
 *
 * A list answer carries, per row, a verdict (`attachedJobState`) and the
 * hub-clock instant it stops holding (`attachedJobLiveUntil`). Both are a
 * function of *time* as well as of the row, which makes the validator the one
 * thing that can quietly break the contract in either direction:
 *
 * -  304 too eager → a heartbeat that pushed a deadline forward never reaches
 *    the caller: it keeps the old deadline, the meter reads `stale` the moment
 *    that passes, and the job is in fact still alive. This is the failure the
 *    tests below pin first.
 * -  304 too rare → every poll pays a full body, and the switch that was
 *    supposed to make polling cheap makes it expensive.
 *
 * The criterion itself lives in one place (`sessionListEtagSource` in
 * `hub/src/web/listJobState.ts`), so these tests are written once and pointed
 * at all three routes rather than re-derived per route.
 */
const STALE_AFTER = 15 * 60 * 1000

type TestJob = {
    key: string
    label: string
    status: 'running'
    heartbeatAt: number
    startedAt: number
    updatedAt: number
}

type Row = {
    id: string
    attachedJob?: unknown
    attachedJobState?: string
    attachedJobLiveUntil?: number | null
}

function createSession(overrides?: Partial<Session>): Session {
    const base: Session = {
        id: 'session-1',
        namespace: 'default',
        seq: 1,
        createdAt: 1,
        updatedAt: 1,
        active: true,
        activeAt: 1,
        metadata: { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
        metadataVersion: 1,
        agentState: { controlledByUser: false, requests: {}, completedRequests: {} },
        agentStateVersion: 1,
        thinking: false,
        thinkingAt: 1,
        model: 'gpt-5.4',
        modelReasoningEffort: null,
        effort: null,
        serviceTier: null,
        permissionMode: 'default',
        collaborationMode: 'default'
    }
    return { ...base, ...overrides } as Session
}

function build() {
    const now = Date.now()
    const sessions = [
        createSession({ id: 'live', createdAt: 3 }),
        createSession({ id: 'zombie', createdAt: 2 }),
        createSession({ id: 'idle', createdAt: 1 })
    ]
    const jobs = new Map<string, TestJob>([
        ['live', { key: 'beets', label: 'beets import', status: 'running', heartbeatAt: now - 60_000, startedAt: now - 3 * 60 * 60_000, updatedAt: now - 60_000 }],
        ['zombie', { key: 'rip', label: 'rip', status: 'running', heartbeatAt: now - 16 * 60_000, startedAt: now - 3 * 60 * 60_000, updatedAt: now - 16 * 60_000 }]
    ])
    const readPrimaryJobs = (ids: string[]) => new Map(ids.flatMap((id) => {
        const job = jobs.get(id)
        return job ? [[id, job] as const] : []
    }))
    const engine = {
        getSessionsByNamespace: () => sessions,
        getFutureScheduledMessageCounts: (ids: string[]) => new Map(ids.map((id) => [id, 0])),
        getNextScheduledAtBySessionIds: () => new Map<string, number>(),
        getSessionTaskSummaries: () => new Map(),
        getPromptWait: () => undefined,
        allocateAttachedJobVersion: () => 7,
        getPrimaryAttachedJobsBySessionIds: readPrimaryJobs,
        getOnlineMachinesByNamespace: () => [],
        searchSessionContent: () => [{
            sessionId: 'live',
            messageId: 'message-1',
            role: 'user' as const,
            seq: 3,
            createdAt: 123,
            snippet: 'needle',
            truncated: false
        }],
        hasPotentiallyIncompleteSessionContent: () => false
    } as unknown as SyncEngine

    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        c.set('namespace', 'default')
        await next()
    })
    app.route('/api', createSessionsRoutes(() => engine))
    app.route('/api', createBootstrapRoutes(() => engine))

    return { app, jobs, now, sessions }
}

/** Move a live job's heartbeat forward, the way a supervisor's next report does. */
function advanceHeartbeat(jobs: Map<string, TestJob>, id: string, heartbeatAt: number) {
    const job = jobs.get(id)!
    jobs.set(id, { ...job, heartbeatAt, updatedAt: heartbeatAt })
}

const LIST_QUERIES = ['?jobStates=true', '?view=slim&jobStates=true'] as const

describe('list ETag / 304', () => {
    it('never answers 304 after a heartbeat pushed a live deadline forward', async () => {
        for (const query of LIST_QUERIES) {
            const { app, jobs, now } = build()
            const first = await app.request(`/api/sessions${query}`)
            expect(first.status).toBe(200)
            const etag = first.headers.get('etag')
            expect(etag).toBeTruthy()
            const firstBody = await first.json() as { sessions: Row[]; serverTime: number }
            const before = firstBody.sessions.find((row) => row.id === 'live')!
            expect(before.attachedJobState).toBe('live')
            expect(before.attachedJobLiveUntil).toBe((now - 60_000) + STALE_AFTER)

            // Same job, same status, same everything — only the heartbeat (and
            // the deadline the hub derives from it) moved.
            advanceHeartbeat(jobs, 'live', now)

            const second = await app.request(`/api/sessions${query}`, {
                headers: { 'If-None-Match': etag! }
            })
            // The whole point: a 304 here would freeze the caller's deadline at
            // the value that has just been superseded.
            expect(second.status).toBe(200)
            expect(second.headers.get('etag')).not.toBe(etag)
            const secondBody = await second.json() as { sessions: Row[]; serverTime: number }
            const after = secondBody.sessions.find((row) => row.id === 'live')!
            expect(after.attachedJobState).toBe('live')
            expect(after.attachedJobLiveUntil).toBe(now + STALE_AFTER)
            expect(after.attachedJobLiveUntil).toBe(before.attachedJobLiveUntil! + 60_000)
            // …and the new deadline is still in the future of the new answer.
            expect(after.attachedJobLiveUntil!).toBeGreaterThan(secondBody.serverTime)
        }
    })

    it('answers 304 when nothing moved, and hands the new hub clock out in a header', async () => {
        const clock = Date.now()
        setSystemTime(new Date(clock))
        try {
            const { app } = build()
            const first = await app.request('/api/sessions?jobStates=true')
            expect(first.status).toBe(200)
            const etag = first.headers.get('etag')!
            expect(first.headers.get(HUB_CLOCK_HEADER)).toBe(String(clock))

            // Nothing about any row moved — only the hub clock did. The clock is
            // deliberately outside the validator, so this must still be a 304…
            setSystemTime(new Date(clock + 30_000))
            const second = await app.request('/api/sessions?jobStates=true', {
                headers: { 'If-None-Match': etag }
            })
            expect(second.status).toBe(304)
            expect(second.headers.get('etag')).toBe(etag)
            expect(second.headers.get('cache-control')).toBe('no-cache')
            expect(await second.text()).toBe('')
            // …but the clock the empty body cannot carry is this answer's, not
            // the one from the last 200: that is what a client ages its verdicts
            // with, and a frozen sample keeps a `live` row reading `live` after
            // the deadline it was given.
            expect(second.headers.get(HUB_CLOCK_HEADER)).toBe(String(clock + 30_000))
        } finally {
            setSystemTime()
        }
    })

    it('answers 200 when the clock alone expires a verdict, with no row byte touched', async () => {
        const clock = Date.now()
        setSystemTime(new Date(clock))
        try {
            const { app } = build()
            const first = await app.request('/api/sessions?view=slim&jobStates=true')
            const etag = first.headers.get('etag')!
            const firstBody = await first.json() as { sessions: Row[] }
            expect(firstBody.sessions.find((row) => row.id === 'live')?.attachedJobState).toBe('live')

            setSystemTime(new Date(clock + STALE_AFTER + 1_000))
            const second = await app.request('/api/sessions?view=slim&jobStates=true', {
                headers: { 'If-None-Match': etag }
            })
            expect(second.status).toBe(200)
            const secondBody = await second.json() as { sessions: Row[] }
            const row = secondBody.sessions.find((entry) => entry.id === 'live')!
            expect(row.attachedJobState).toBe('stale')
            expect(row.attachedJobLiveUntil).toBeNull()
        } finally {
            setSystemTime()
        }
    })

    it('uses the same validator on content-search rows', async () => {
        const { app, jobs, now } = build()
        const first = await app.request('/api/sessions/content-search?query=needle')
        expect(first.status).toBe(200)
        const etag = first.headers.get('etag')!
        expect(etag).toBeTruthy()
        expect(Number(first.headers.get(HUB_CLOCK_HEADER))).toBeGreaterThan(0)

        const second = await app.request('/api/sessions/content-search?query=needle', {
            headers: { 'If-None-Match': etag }
        })
        expect(second.status).toBe(304)

        advanceHeartbeat(jobs, 'live', now)
        const third = await app.request('/api/sessions/content-search?query=needle', {
            headers: { 'If-None-Match': etag }
        })
        expect(third.status).toBe(200)
    })

    it('uses the same validator on the bootstrap seed', async () => {
        for (const query of ['?jobStates=true', '']) {
            const { app, jobs, now } = build()
            const first = await app.request(`/api/bootstrap${query}`)
            expect(first.status).toBe(200)
            const etag = first.headers.get('etag')
            expect(etag).toBeTruthy()
            const firstBody = await first.json() as { sessions: Row[] }
            const before = firstBody.sessions.find((row) => row.id === 'live')

            const unchanged = await app.request(`/api/bootstrap${query}`, {
                headers: { 'If-None-Match': etag! }
            })
            expect(unchanged.status).toBe(304)
            expect(Number(unchanged.headers.get(HUB_CLOCK_HEADER))).toBeGreaterThan(0)

            advanceHeartbeat(jobs, 'live', now)
            const moved = await app.request(`/api/bootstrap${query}`, {
                headers: { 'If-None-Match': etag! }
            })
            expect(moved.status).toBe(200)
            if (before?.attachedJobLiveUntil !== undefined) {
                const movedBody = await moved.json() as { sessions: Row[] }
                expect(movedBody.sessions.find((row) => row.id === 'live')?.attachedJobLiveUntil)
                    .toBe((before.attachedJobLiveUntil ?? 0) + 60_000)
            }
        }
    })

    it('never answers 304 to a POST, even with a matching validator', async () => {
        const { app } = build()
        const first = await app.request('/api/sessions/content-search?query=needle')
        expect(first.headers.get('cache-control')).toBe('no-cache')
        const etag = first.headers.get('etag')!

        const post = await app.request('/api/sessions/content-search', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'If-None-Match': etag },
            body: JSON.stringify({ query: 'needle' })
        })
        expect(post.status).toBe(200)
        const body = await post.json() as { results: unknown[] }
        expect(body.results).toHaveLength(1)
    })
})