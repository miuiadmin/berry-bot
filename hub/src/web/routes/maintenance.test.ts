import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { SignJWT } from 'jose'
import type { RestartRun, SyncEngine } from '../../sync/syncEngine'
import { createAuthMiddleware } from '../middleware/auth'
import { SessionRestartRefused } from '../../sync/syncEngine'
import { DEFAULT_RESTART_MAX, type RestartPlan } from '../../sync/restartPlan'
import type { WebAppEnv } from '../middleware/auth'
import { createMaintenanceRoutes } from './maintenance'

function createPlan(overrides?: Partial<RestartPlan>): RestartPlan {
    return {
        candidates: [{ sessionId: 'session-1', machineId: 'machine-1', flavor: 'claude', activeAt: 10 }],
        decisions: [{ sessionId: 'session-1', machineId: 'machine-1', status: 'queued' }],
        counts: { total: 1, queued: 1, skipped: 0, byReason: {}, staleJobs: 0 },
        truncated: false,
        ...overrides
    }
}

function createRun(overrides?: Partial<RestartRun>): RestartRun {
    return {
        runId: 'restart-run-1',
        namespace: 'default',
        state: 'running',
        total: 1,
        done: 0,
        startedAt: 1_780_000_000_000,
        results: [{ sessionId: 'session-1', machineId: 'machine-1', flavor: 'claude', status: 'queued' }],
        ...overrides
    }
}

type StartCall = { namespace: string; opts: Record<string, unknown> }

/**
 * The engine as the two routes read it: a run table that the routes only ever
 * see through its four methods, so "a dry run starts no run" is a fact about
 * the answer, not about the stub's bookkeeping.
 */
const JWT_SECRET = new TextEncoder().encode('test-secret')

/** A hub-upgrade service stand-in: what the routes may ask of it, recorded. */
function createHubUpgradeServiceFake() {
    const started: Array<Record<string, unknown>> = []
    const cancelled: number[] = []
    const fake = {
        inFlight: false,
        start: async (request: Record<string, unknown>) => {
            started.push(request)
            if (request.mode === 'forced') {
                return { type: 'accepted', status: { phase: 'stopping', mode: 'forced', currentVersion: '0.2.10', targetVersion: '0.2.11', startedAt: 1, updatedAt: 1, message: 'Stopping' } }
            }
            return { type: 'accepted', status: { phase: 'waiting_idle', mode: 'idle', currentVersion: '0.2.10', targetVersion: '0.2.11', startedAt: 1, updatedAt: 1, message: 'Waiting' } }
        },
        check: async () => ({ currentVersion: '0.2.10', targetVersion: '0.2.11', message: 'A newer release 0.2.11 is available' }),
        cancel: () => {
            cancelled.push(cancelled.length)
            return true
        },
        status: () => ({ phase: 'idle', mode: 'idle', currentVersion: '0.2.10', targetVersion: null, startedAt: 0, updatedAt: 0, message: 'No upgrade has run' }),
    }
    return { fake, started, cancelled }
}

/** The same table behind the hub's real auth middleware. */
function createAuthedApp(opts?: { hubUpgrade?: unknown }) {
    const run = createRun()
    const engine = {
        currentSessionRestartRun: () => run
    } as unknown as SyncEngine
    const app = new Hono<WebAppEnv>()
    app.use('/api/*', createAuthMiddleware(JWT_SECRET))
    app.route('/api/maintenance', createMaintenanceRoutes(() => engine, opts?.hubUpgrade as never))
    return { app }
}

async function token(): Promise<string> {
    return await new SignJWT({ uid: 1, ns: 'default' })
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuedAt()
        .setExpirationTime('1h')
        .sign(JWT_SECRET)
}

function createApp(opts?: {
    hubUpgrade?: unknown
    onlineMessagePruner?: unknown
    namespace?: string
    plan?: RestartPlan
    runs?: RestartRun[]
    /** Runs the hub has dropped from its table but still remembers the end of (`RestartRun` by id). */
    tombstones?: RestartRun[]
    startSessionRestartRun?: (namespace: string, startOpts: Record<string, unknown>) => Promise<{ runId: string; plan: RestartPlan; status: 'queued' | 'running' }>
}) {
    const plan = opts?.plan ?? createPlan()
    const runs = new Map((opts?.runs ?? []).map((run) => [run.runId, run] as const))
    const tombstones = new Map((opts?.tombstones ?? []).map((run) => [run.runId, run] as const))
    const startCalls: StartCall[] = []
    const cancelCalls: string[] = []
    const engine = {
        startSessionRestartRun: async (namespace: string, startOpts: Record<string, unknown>) => {
            startCalls.push({ namespace, opts: startOpts })
            if (opts?.startSessionRestartRun) return await opts.startSessionRestartRun(namespace, startOpts)
            if (startOpts.dryRun === true) return { runId: 'restart-dry', plan, status: 'queued' as const }
            const run = createRun({ total: plan.counts.total })
            runs.set(run.runId, run)
            return { runId: run.runId, plan, status: 'running' as const }
        },
        currentSessionRestartRun: (namespace: string) => {
            for (const run of runs.values()) {
                if (run.namespace === namespace && run.state === 'running') return run
            }
            return null
        },
        getSessionRestartRun: (runId: string, namespace: string) => {
            const run = runs.get(runId)
            return run && run.namespace === namespace ? run : null
        },
        getExpiredSessionRestartRun: (runId: string, namespace: string) => {
            const run = tombstones.get(runId)
            return run && run.namespace === namespace ? run : null
        },
        cancelSessionRestartRun: (runId: string, namespace: string) => {
            cancelCalls.push(runId)
            const run = runs.get(runId)
            if (!run || run.namespace !== namespace || run.state !== 'running') return false
            run.state = 'cancelled'
            return true
        }
    } as unknown as SyncEngine

    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        c.set('namespace', opts?.namespace ?? 'default')
        await next()
    })
    app.route('/api/maintenance', createMaintenanceRoutes(() => engine, opts?.hubUpgrade as never, opts?.onlineMessagePruner as never))
    return { app, runs, tombstones, startCalls, cancelCalls }
}

function cancel(app: Hono<WebAppEnv>, runId: string) {
    return app.request(`/api/maintenance/sessions/restart-all/${runId}/cancel`, { method: 'POST' })
}

function startAll(app: Hono<WebAppEnv>, body?: unknown) {
    return app.request('/api/maintenance/sessions/restart-all', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
    })
}

describe('maintenance routes', () => {
    it('answers 401 to a request with no token', async () => {
        const { app } = createAuthedApp()
        const posted = await startAll(app, {})
        expect(posted.status).toBe(401)
        const read = await app.request('/api/maintenance/sessions/restart-all')
        expect(read.status).toBe(401)
    })

    it('answers a token holder', async () => {
        const { app } = createAuthedApp()
        const token = await new SignJWT({ uid: 1, ns: 'default' })
            .setProtectedHeader({ alg: 'HS256' })
            .setIssuedAt()
            .setExpirationTime('1h')
            .sign(JWT_SECRET)
        const response = await app.request('/api/maintenance/sessions/restart-all', {
            headers: { authorization: `Bearer ${token}` }
        })
        expect(response.status).toBe(200)
    })

    describe('POST /sessions/restart-all', () => {
        it('answers 202 with the run and the plan it will carry out', async () => {
            const { app, startCalls } = createApp()
            const response = await startAll(app, { machineIds: ['machine-1'], includeBusy: true })

            expect(response.status).toBe(202)
            expect(await response.json()).toEqual({
                runId: 'restart-run-1',
                status: 'running',
                plan: createPlan(),
                counts: createPlan().counts
            })
            expect(startCalls).toEqual([{ namespace: 'default', opts: { machineIds: ['machine-1'], includeBusy: true, dryRun: false } }])
            expect(response.headers.get('Cache-Control')).toBe('no-store')
        })

        it('answers the plan as 200 for a dry run, and starts no run', async () => {
            const { app, runs, startCalls } = createApp()
            const response = await startAll(app, { dryRun: true })

            expect(response.status).toBe(200)
            const body = await response.json() as { plan: RestartPlan; counts: RestartPlan['counts'] }
            expect(body.plan).toEqual(createPlan())
            expect(body.counts).toEqual(createPlan().counts)
            expect('runId' in body).toBe(false)
            expect(runs.size).toBe(0)
            const current = await app.request('/api/maintenance/sessions/restart-all')
            expect(await current.json()).toEqual({ current: null })
            expect(startCalls[0]?.opts.dryRun).toBe(true)
        })

        it('answers 409 with the run already going when one is', async () => {
            const running = createRun()
            const { app } = createApp({
                runs: [running],
                startSessionRestartRun: async () => {
                    throw new SessionRestartRefused('run_in_progress', 'a restart of 1 session(s) is already running for default (restart-run-1)')
                }
            })
            const response = await startAll(app, {})
            expect(response.status).toBe(409)
            expect(await response.json()).toMatchObject({ code: 'run_in_progress', runId: 'restart-run-1' })
        })

        it('answers 503 when restarting is switched off on this hub', async () => {
            const { app } = createApp({
                startSessionRestartRun: async () => {
                    throw new SessionRestartRefused('restart_disabled', 'switched off')
                }
            })
            const response = await startAll(app, {})
            expect(response.status).toBe(503)
            expect(await response.json()).toMatchObject({ code: 'restart_disabled' })
        })

        it('answers 400 for a key it does not know', async () => {
            const { app, startCalls } = createApp()
            const unknown = await startAll(app, { includeBusy: true, force: true })
            expect(unknown.status).toBe(400)
            const wrongType = await startAll(app, { machineIds: 'machine-1' })
            expect(wrongType.status).toBe(400)
            expect(startCalls).toEqual([])
        })

        it('is the owner\'s alone', async () => {
            const { app, startCalls } = createApp({ namespace: 'team-a' })
            const response = await startAll(app, {})
            expect(response.status).toBe(403)
            expect(await response.json()).toMatchObject({ code: 'namespace_forbidden' })
            expect(startCalls).toEqual([])
        })

        it('answers 413 for a body too large to be a list of sessions', async () => {
            // The parse and the schema run on the hub's one thread while every session's stream waits behind them: the
            // array was unbounded up to nginx's 100 MB (2026-12-11 audit).
            const { app, startCalls } = createApp()
            const huge = JSON.stringify({ sessionIds: ['a'.repeat(200)] })
            const response = await app.request('/api/maintenance/sessions/restart-all', {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'content-length': String(huge.length + 10_000_000) },
                body: huge
            })
            expect(response.status).toBe(413)
            expect(await response.json()).toMatchObject({ code: 'body_too_large' })
            expect(startCalls).toEqual([])
        })

        it('answers 400 for more sessions than one run may queue', async () => {
            const { app, startCalls } = createApp()
            const sessionIds = Array.from({ length: DEFAULT_RESTART_MAX + 1 }, (_, index) => `session-${index}`)
            const response = await startAll(app, { sessionIds })
            expect(response.status).toBe(400)
            expect(startCalls).toEqual([])
        })
    })

    describe('the runs of the moment', () => {
        it('answers the run that is going, and nothing when none is', async () => {
            const running = createRun()
            const { app } = createApp({ runs: [running] })
            const response = await app.request('/api/maintenance/sessions/restart-all')
            expect(response.status).toBe(200)
            expect(await response.json()).toEqual({ current: running })
            expect(response.headers.get('Cache-Control')).toBe('no-store')

            const idle = createApp()
            expect(await (await idle.app.request('/api/maintenance/sessions/restart-all')).json()).toEqual({ current: null })
        })

        it('answers one run by id, and 404 for one it does not know', async () => {
            const finished = createRun({ runId: 'restart-run-2', state: 'done', done: 1, finishedAt: 1_780_000_000_100 })
            const { app } = createApp({ runs: [finished] })
            const response = await app.request('/api/maintenance/sessions/restart-all/restart-run-2')
            expect(response.status).toBe(200)
            expect(await response.json()).toEqual(finished)
            expect(response.headers.get('Cache-Control')).toBe('no-store')

            const missing = await app.request('/api/maintenance/sessions/restart-all/restart-nope')
            expect(missing.status).toBe(404)
            expect(await missing.json()).toMatchObject({ code: 'run_not_found' })
        })

        it('reads no run of another namespace', async () => {
            const { app } = createApp({ runs: [createRun({ namespace: 'team-a' })] })
            const response = await app.request('/api/maintenance/sessions/restart-all/restart-run-1')
            expect(response.status).toBe(404)
            expect(await response.json()).toMatchObject({ code: 'run_not_found' })
        })

        it('answers 410 with the run it remembers the end of, rather than 404 for a run that ended', async () => {
            // A run is dropped for its age and count. `404` cannot be told apart from "this id never existed": the page
            // retried for half a minute and then said it could not see a run that had been over for an hour, with none
            // of the per-session results it was promised (2026-12-11 audit, R2-01).
            const expired = createRun({ runId: 'restart-expired', state: 'done', done: 1, finishedAt: 1_780_000_000_100 })
            const { app } = createApp({ tombstones: [expired] })

            const response = await app.request('/api/maintenance/sessions/restart-all/restart-expired')

            expect(response.status).toBe(410)
            expect(await response.json()).toEqual({
                error: 'Run has ended; this is what came of it',
                code: 'run_expired',
                run: expired,
            })
            expect(response.headers.get('Cache-Control')).toBe('no-store')
        })

        it('reads no tombstone of another namespace', async () => {
            const { app } = createApp({ tombstones: [createRun({ runId: 'restart-expired', namespace: 'team-a' })] })
            const response = await app.request('/api/maintenance/sessions/restart-all/restart-expired')
            expect(response.status).toBe(404)
            expect(await response.json()).toMatchObject({ code: 'run_not_found' })
        })

        it('is the owner\'s alone', async () => {
            const { app } = createApp({ namespace: 'team-a', runs: [createRun({ namespace: 'team-a' })] })
            const response = await app.request('/api/maintenance/sessions/restart-all')
            expect(response.status).toBe(403)
            expect(await response.json()).toMatchObject({ code: 'namespace_forbidden' })
        })
    })

    describe('POST /sessions/restart-all/:runId/cancel', () => {
        it('stops a run that is going and says it is on its way', async () => {
            const running = createRun()
            const { app, cancelCalls } = createApp({ runs: [running] })
            const response = await cancel(app, 'restart-run-1')
            expect(response.status).toBe(200)
            expect(await response.json()).toEqual({ cancelling: true })
            expect(response.headers.get('Cache-Control')).toBe('no-store')
            expect(cancelCalls).toEqual(['restart-run-1'])
            expect(running.state).toBe('cancelled')
        })

        it('answers 404 for a run it does not know', async () => {
            const { app } = createApp()
            const response = await cancel(app, 'restart-nope')
            expect(response.status).toBe(404)
            expect(await response.json()).toMatchObject({ code: 'run_not_found' })
        })

        it('answers 409 for a run that is not running any more', async () => {
            const { app } = createApp({ runs: [createRun({ state: 'done', done: 1 })] })
            const response = await cancel(app, 'restart-run-1')
            expect(response.status).toBe(409)
            expect(await response.json()).toMatchObject({ code: 'run_not_running' })
        })

        it('answers 409 for a run this hub has dropped, not 404: it ended, there is nothing to stop', async () => {
            const { app, cancelCalls } = createApp({ tombstones: [createRun({ runId: 'restart-expired', state: 'done', done: 1 })] })
            const response = await cancel(app, 'restart-expired')
            expect(response.status).toBe(409)
            expect(await response.json()).toMatchObject({ code: 'run_not_running' })
            // Nothing was asked to stop: there is no run of that id any more.
            expect(cancelCalls).toEqual([])
        })

        it('is the owner\'s alone', async () => {
            const { app } = createApp({ namespace: 'team-a', runs: [createRun({ namespace: 'team-a' })] })
            const response = await cancel(app, 'restart-run-1')
            expect(response.status).toBe(403)
        })
    })
})

describe('hub upgrade routes', () => {
    it('answers a check with the target the signed manifest names', async () => {
        const { fake } = createHubUpgradeServiceFake()
        const { app } = createApp({ hubUpgrade: fake })
        const response = await app.request('/api/maintenance/hub-upgrade', {
            method: 'POST',
            headers: { authorization: `Bearer ${await token()}`, 'content-type': 'application/json' },
            body: JSON.stringify({ check: true }),
        })
        expect(response.status).toBe(200)
        const body = await response.json() as { currentVersion: string; targetVersion: string }
        expect(body).toMatchObject({ currentVersion: '0.2.10', targetVersion: '0.2.11' })
    })

    it('accepts a forced upgrade and reports its stopping phase', async () => {
        const { fake, started } = createHubUpgradeServiceFake()
        const { app } = createApp({ hubUpgrade: fake })
        const response = await app.request('/api/maintenance/hub-upgrade', {
            method: 'POST',
            headers: { authorization: `Bearer ${await token()}`, 'content-type': 'application/json' },
            body: JSON.stringify({ mode: 'forced' }),
        })
        expect(response.status).toBe(202)
        const body = await response.json() as { phase: string }
        expect(body.phase).toBe('stopping')
        expect(started[0]).toEqual({ mode: 'forced' })
    })

    it('refuses an invalid mode rather than guessing one', async () => {
        const { fake, started } = createHubUpgradeServiceFake()
        const { app } = createApp({ hubUpgrade: fake })
        const response = await app.request('/api/maintenance/hub-upgrade', {
            method: 'POST',
            headers: { authorization: `Bearer ${await token()}`, 'content-type': 'application/json' },
            body: JSON.stringify({ mode: 'whenever' }),
        })
        expect(response.status).toBe(400)
        expect(started).toHaveLength(0)
    })

    it('says 503 when the deployment carries no upgrade service', async () => {
        const { app } = createApp()
        const response = await app.request('/api/maintenance/hub-upgrade', {
            method: 'POST',
            headers: { authorization: `Bearer ${await token()}`, 'content-type': 'application/json' },
            body: JSON.stringify({ mode: 'idle' }),
        })
        expect(response.status).toBe(503)
    })

    it('cancels a waiting idle upgrade through its own endpoint', async () => {
        const { fake, cancelled } = createHubUpgradeServiceFake()
        const { app } = createApp({ hubUpgrade: fake })
        const response = await app.request('/api/maintenance/hub-upgrade/cancel', {
            method: 'POST',
            headers: { authorization: `Bearer ${await token()}` },
        })
        expect(response.status).toBe(200)
        expect(cancelled).toHaveLength(1)
    })
})

describe('db-prune maintenance routes', () => {
    function createFakePruner() {
        let running = false
        let runId: string | null = null
        let cancelled = false
        const status = () => ({
            enabled: true,
            running,
            runId,
            intervalMs: 3_600_000,
            policy: {
                activeKeepMessages: 2000,
                archivedKeepMessages: 500,
                eventsRetentionHours: 72,
                incrementalVacuumPages: 200,
                batchSize: 25,
                yieldMs: 250,
                protectPinned: true
            },
            dbSizeBytes: 1_048_576,
            freelistPages: 4,
            autoVacuum: 2,
            lastRunAt: null,
            lastError: null,
            lastStats: null
        })
        return {
            getStatus: status,
            dryRun: (overrides: Record<string, unknown>) => ({
                dryRun: true as const,
                policy: { ...status().policy, ...overrides },
                dbSizeBytes: 1_048_576,
                freelistPages: 4,
                totalPrunableMessages: 120,
                sessions: [{
                    sessionId: 's-1',
                    title: 'Old Session',
                    flavor: 'dsh',
                    active: false,
                    archived: true,
                    pinnedHistory: false,
                    totalMessages: 620,
                    prunableMessages: 620,
                    pruneCount: 120,
                    cutBeforeSeq: 121
                }]
            }),
            startManualRun: () => {
                if (running) return { started: false as const, runId }
                running = true
                runId = 'db-prune-run-1'
                return { started: true as const, runId, status: status() }
            },
            cancelRun: () => {
                if (!running) return false
                cancelled = true
                running = false
                runId = null
                return true
            },
            isCancelled: () => cancelled
        }
    }

    it('returns status, dry-run plan, 202 start, 409 singleflight, cancel, and enforces owner namespace', async () => {
        const fakePruner = createFakePruner()
        const { app } = createApp({ onlineMessagePruner: fakePruner })

        const getRes = await app.request('/api/maintenance/db-prune')
        expect(getRes.status).toBe(200)
        expect(await getRes.json()).toMatchObject({ enabled: true, running: false, dbSizeBytes: 1_048_576 })

        const dryRes = await app.request('/api/maintenance/db-prune', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ dryRun: true, archivedKeepMessages: 400 })
        })
        expect(dryRes.status).toBe(200)
        expect(await dryRes.json()).toMatchObject({ dryRun: true, totalPrunableMessages: 120 })

        const startRes = await app.request('/api/maintenance/db-prune', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ dryRun: false })
        })
        expect(startRes.status).toBe(202)
        expect(await startRes.json()).toMatchObject({ started: true, runId: 'db-prune-run-1' })

        const conflictRes = await app.request('/api/maintenance/db-prune', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({})
        })
        expect(conflictRes.status).toBe(409)

        const cancelRes = await app.request('/api/maintenance/db-prune/cancel', { method: 'POST' })
        expect(cancelRes.status).toBe(200)
        expect(fakePruner.isCancelled()).toBe(true)

        const foreign = createApp({ namespace: 'team-b', onlineMessagePruner: fakePruner }).app
        expect((await foreign.request('/api/maintenance/db-prune')).status).toBe(403)
        expect((await foreign.request('/api/maintenance/db-prune', { method: 'POST', body: '{}' })).status).toBe(403)
    })
})
