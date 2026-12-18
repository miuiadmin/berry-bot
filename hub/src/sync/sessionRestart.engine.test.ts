import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { ATTACHED_JOB_STALE_MS, MACHINE_CAPABILITIES } from '@berry/protocol'
import type { Session } from '@berry/protocol/types'
import { RpcRegistry } from '../socket/rpcRegistry'
import { Store } from '../store'
import type { Machine } from './machineCache'
import type { RpcGateway } from './rpcGateway'
import {
    SyncEngine,
    RESTART_RUNS_KEPT,
    STALE_JOB_SETTLE_TICKS,
    type RestartRun,
    type RestartSessionOutcome
} from './syncEngine'

/**
 * "Restart all sessions" at the hub's engine: one session's process ended and the session opened again in a process of
 * the build its machine's runner starts now, the same for a batch of them, and what is owed a session whose restart a
 * hub process did not live to finish.
 *
 * Everything the runner would do is a stub: the machine is a row, its runner a set of replaced calls. `hostPid` and
 * `startedCliMtimeMs` are written the way a new CLI writes them — into the store, from where the engine reads them —
 * because that is what tells a process that came from the one that was ended.
 */

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** Build the machine's runner started from, installed on it now: the process a restart is to be of. */
const BUILD = 200
/** The build the sessions of most of these tests run in: the one before it. */
const OLD_BUILD = 100

type Internals = {
    rpcGateway: RpcGateway
    sessionCache: { refreshSession(sessionId: string): unknown }
    machineCache: { getMachine(machineId: string): Machine }
    inFlightDshRecycles: Map<string, Promise<boolean>>
    dshProcessesReplaced: Map<string, string>
    dshRecycleAttempts: Map<string, number>
    dshRecycleRetryAt: Map<string, { source: string; deadlineAt: number; onExpiry: string }>
    lastRestartAt: Map<string, number>
    restartInFlight: Map<string, Promise<RestartSessionOutcome>>
    restartRunByNamespace: Map<string, string>
    endedProcesses: Map<string, { hostPid?: number; hostStartMarker?: string; at: number }>
    endsInFlight: Set<string>
    resumeEndedSession(session: Session, before: { hostPid?: number; hostStartMarker?: string }, opts?: { confirmProcess?: boolean; refuseArchived?: boolean }): Promise<boolean>
    waitForNewProcess(sessionId: string, before: { hostPid?: number; hostStartMarker?: string }, timeoutMs: number): Promise<boolean>
    cameAfterEndedProcess(session: Session, before: { hostPid?: number; hostStartMarker?: string }): boolean
    endProcessForReopen(session: Session, opts: { requireIdle: boolean; requireOldBuild: boolean; markReplaced: boolean; backoff: boolean }): Promise<{ ended: boolean; reason?: string }>
    reopenEarlierDshProcess(session: Session): Promise<boolean>
    resumeInterruptedRestarts(): Promise<void>
    settleRestartResult(run: RestartRun, result: unknown, outcome: RestartSessionOutcome): void
    forgetRestartStateOfGoneSessions(): void
    /** Cleanup from a path that runs whether or not the sweep does (see `forgetRestartStateFromTick`). */
    forgetRestartStateFromTick(): void
    /** The runs a page no longer asks about, dropped for their age and count (`pruneRestartRuns`). */
    pruneRestartRuns(now: number): void
    /** One pass over the sessions, per caller that asks the macOS permission question of many of them (R2-04). */
    permissionWitnessIndex(): Map<string, Map<string, number>>
    /** Whether an OpenCode rewind is unresolved — read from the cache, not from a row per session (R2-03). */
    openCodeRewindPending(sessionId: string): boolean
    sweepIdleDshRecycleFromTick(): void
    planRestartOf(namespace: string, opts: { includeBusy?: boolean }): { decisions: Array<{ sessionId: string; status: string; reason?: string }> }
    restartRunActive: Map<string, number>
    restartRuns: Map<string, RestartRun>
    restartTombstones: Map<string, RestartRun>
    /** The minute sweep of job meters whose supervisor is gone (see `sweepStaleAttachedJobsFromTick`). */
    sweepStaleAttachedJobsFromTick(): void
    staleJobSettleTick: number
    /** How long the idle sweep has seen each session with nothing going on (`sweepIdleDshRecycleOnce`). */
    dshIdleSince: Map<string, number>
    sweepIdleDshRecycleOnce(now: number): Promise<boolean>
    stops: { stopping: Map<string, unknown>; requests: Map<string, unknown> }
    recovery: {
        cancel(id: string, reason: string): void
        stopFenced(namespace: string, sessionId: string): boolean
    }
    resolveLocalResumeTarget(sessionId: string, namespace: string, opts?: { persist?: boolean }): { type: string }
    stopped: boolean
}

function make() {
    const store = new Store(':memory:')
    const io = {
        of: () => ({ to: () => ({ emit() {} }), adapter: { rooms: new Map() }, sockets: new Map() }),
        emit() {},
    }
    const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
    engine.stop()
    const internals = engine as unknown as Internals

    const addMachine = (machineId: string, options: { capabilities?: string[] } = {}): void => {
        store.machines.getOrCreateMachine(machineId, {
            host: `${machineId}.local`,
            platform: 'darwin',
            happyCliVersion: '0.36.7',
            displayName: machineId,
            workspaceRoots: ['/tmp'],
            capabilities: [...(options.capabilities ?? [MACHINE_CAPABILITIES.StableProcessIdentity])],
        }, { status: 'running' }, 'default')
        engine.handleMachineAlive({ machineId, time: Date.now() })
        // Written to the row, not onto the cached view: a refresh of the machine (the end of a restart does one) reads
        // the row again, and a build that only lived in the object would be gone by the time a run compares it.
        const machine = internals.machineCache.getMachine(machineId)
        if (machine?.metadata) {
            store.machines.updateMachineMetadata(
                machineId,
                { ...machine.metadata, startedCliMtimeMs: BUILD, installedCliMtimeMs: BUILD },
                machine.metadataVersion,
                'default'
            )
            ;(internals.machineCache as unknown as { refreshMachine(id: string): unknown }).refreshMachine(machineId)
        }
    }
    addMachine('m-work')
    addMachine('m-gone')
    // A machine that is not there to be asked: its sessions are not ones a restart can reach.
    const gone = internals.machineCache.getMachine('m-gone')!
    ;(gone as { active: boolean }).active = false

    // The runner ending a process, and what the hub asks afterwards: the targets it was asked about, in order.
    const stopped: string[] = []
    internals.rpcGateway.stopRunnerSession = (async (_machineId: string, target: string) => {
        stopped.push(target)
        return 'stopped' as const
    }) as never
    const spawns: Array<{ sessionId?: string; resumeSessionId?: string }> = []
    /** What the spawn of a session does: by default a new process that writes itself into the row. */
    let onSpawn: (params: { sessionId?: string; resumeSessionId?: string }) => Promise<unknown> | unknown = () => ({ type: 'success', sessionId: 'spawned' })
    ;(internals.rpcGateway as unknown as { rpcCall: (method: string, params: unknown) => Promise<unknown> }).rpcCall = (async (method: string, params: unknown) => {
        if (method !== 'm-work:spawn-happy-session') return { type: 'error', message: `not stubbed: ${method}` }
        const spawn = params as { sessionId?: string; resumeSessionId?: string }
        spawns.push(spawn)
        return await onSpawn(spawn)
    }) as never
    engine.forceStopWaits.settleMs = 5
    engine.forceStopWaits.socketLeaveMs = 5
    engine.restartConfig.pollMs = 10
    engine.restartConfig.processCameMs = 400
    ;(engine as unknown as { waitForSessionActive: (sessionId: string) => Promise<boolean> }).waitForSessionActive = async () => true

    /** A dsh session of m-work, active, its process on record as `hostPid` and of `build`. */
    const dshSession = (
        key: string,
        options: {
            hostPid: number
            build?: number
            machineId?: string
            startedBy?: 'runner' | 'terminal'
            modelCatalogLaunch?: boolean
            /** A process that took the machine's own routes: what counts as a witness of the macOS permission (see `permissionWitnessIndex`). */
            modelCatalogRoutes?: boolean
            startingMode?: string
            concurrentClients?: boolean
            flavor?: string
        } = { hostPid: 4242 }
    ): Session => {
        const created = engine.getOrCreateSession(key, {
            path: '/tmp/project',
            host: 'm-work.local',
            flavor: options.flavor ?? 'dsh',
            machineId: options.machineId ?? 'm-work',
            startedBy: options.startedBy ?? 'runner',
            startedCliMtimeMs: options.build ?? OLD_BUILD,
            capabilities: {
                modelCatalogLaunch: options.modelCatalogLaunch !== false,
                modelRelay: true,
                ...(options.modelCatalogRoutes === true ? { modelCatalogRoutes: true } : {}),
                ...(options.concurrentClients === true ? { concurrentClients: true } : {}),
            },
        }, {
            requests: {},
            completedRequests: {},
            ...(options.startingMode === undefined ? {} : { startingMode: options.startingMode }),
        }, 'default')
        const row = engine.getSession(created.id)!
        store.sessions.updateSessionMetadata(row.id, {
            ...row.metadata!,
            dshSessionId: `dsh-native-${key}`,
            hostPid: options.hostPid,
            hostStartMarker: `marker-${key}`,
        }, row.metadataVersion, 'default')
        internals.sessionCache.refreshSession(row.id)
        ;(engine.getSession(row.id) as { active: boolean }).active = true
        return engine.getSession(row.id)!
    }

    /** The CLI of a process that came writing itself into the row: what a real one does on its way up. */
    const processCame = (sessionId: string, hostPid: number, build: number = BUILD): void => {
        const row = engine.getSession(sessionId)!
        store.sessions.updateSessionMetadata(sessionId, {
            ...row.metadata!,
            hostPid,
            hostStartMarker: `marker-new-${hostPid}`,
            startedCliMtimeMs: build,
        }, row.metadataVersion, 'default')
        internals.sessionCache.refreshSession(sessionId)
        ;(engine.getSession(sessionId) as { active: boolean }).active = true
    }

    return { store, engine, internals, stopped, spawns, setSpawn: (spawn: typeof onSpawn) => { onSpawn = spawn }, dshSession, processCame, addMachine }
}

describe('restarting a session in a process of the build the runner starts now', () => {
    afterEach(() => {
        delete process.env.BERRY_SESSION_RESTART
    })

    it('ends the process, opens the session again, and answers "restarted" only for the process that came', async () => {
        const { engine, internals, stopped, spawns, dshSession, processCame } = make()
        const session = dshSession('restart-plain', { hostPid: 4242 })
        const said: string[] = []
        const info = spyOn(console, 'info').mockImplementation((line: unknown) => { said.push(String(line)) })
        let spawned = 0
        ;(internals.rpcGateway as unknown as { rpcCall: (method: string, params: unknown) => Promise<unknown> }).rpcCall = (async (method: string, params: unknown) => {
            if (method !== 'm-work:spawn-happy-session') return { type: 'error', message: method }
            spawns.push(params as never)
            spawned += 1
            // The process that comes: another number, and of the build the runner starts now.
            processCame(session.id, 7777)
            return { type: 'success', sessionId: (params as { sessionId?: string }).sessionId ?? 'spawned' }
        }) as never

        const outcome = await engine.restartSessionNow(session.id, 'default')
        info.mockRestore()

        expect(outcome).toMatchObject({ outcome: 'restarted', beforeHostPid: 4242, afterHostPid: 7777 })
        expect(stopped).toEqual([session.id])
        expect(spawned).toBe(1)
        expect(spawns[0]!.resumeSessionId).toBe('dsh-native-restart-plain')
        // The session is running in the process that came, and it is of the build installed now.
        expect(engine.getSession(session.id)?.metadata?.hostPid).toBe(7777)
        expect(engine.getSession(session.id)?.metadata?.startedCliMtimeMs).toBe(BUILD)
        // Nothing is owed it any more.
        expect(engine.getSession(session.id)?.metadata?.restartPendingAt).toBeUndefined()
        // What happened, in the three lines of the recycle it stands on.
        const recycled = said.filter((line) => line.startsWith('[dsh-recycle] session'))
        expect(recycled.map((line) => line.replace(/^\[dsh-recycle\] session \S+: /, '').replace(/ \(\d+ ms\)$/, ''))).toEqual([
            'the runner of m-work is asked to end it',
            'its process is ended',
            'opened again on the installed build',
        ])
        expect(said.some((line) => line.startsWith(`[restart-all] run=restart-now session ${session.id}: restarted`))).toBe(true)
    })

    it('takes the mark of "opened again for this build" back, and owes a wait, when the process is ended and the session does not come back', async () => {
        const { engine, internals, dshSession, setSpawn } = make()
        const session = dshSession('restart-comes-not-back', { hostPid: 4242 })
        // The runner starts nothing (its spawn fails): the session is ended and does not come back.
        setSpawn(() => ({ type: 'error', message: 'spawn failed' }))
        const now = Date.now()

        expect(await internals.reopenEarlierDshProcess(session)).toBe(false)

        // The mark the attempt took is gone — the session is not running at all now, and must be looked at again — and the
        // failure is owed a wait, longer than the last one.
        expect(internals.dshProcessesReplaced.has(session.id)).toBe(false)
        expect(internals.dshRecycleAttempts.get(session.id)).toBe(1)
        // The wait is a `Wait` (source + deadline), so the deadline is what the test reads.
        expect(internals.dshRecycleRetryAt.get(session.id)?.deadlineAt ?? 0).toBeGreaterThan(now)
        expect(engine.getSession(session.id)?.active).toBe(false)
    })

    it('does not take a report of life from the process that was ended for the session coming back', async () => {
        const { engine, internals, spawns, dshSession } = make()
        const session = dshSession('restart-late-alive', { hostPid: 4242 })
        // The process is ended; the last of its connection says the session is alive, naming that same process. It is
        // what a row left running with no process behind it looks like (2026-12-10, live).
        ;(engine.getSession(session.id) as { active: boolean }).active = true
        const before = { hostPid: 4242 }

        // Not taken for a process that came — waited for, and given up on.
        expect(await internals.waitForNewProcess(session.id, before, 150)).toBe(false)
        // And the session is not reported as opened again on the strength of it: the row is closed here, and the session
        // is opened again for real — the process that comes is what is waited for.
        const info = console.info
        console.info = () => undefined
        try {
            expect(await internals.resumeEndedSession(session, before, { confirmProcess: true })).toBe(false)
        } finally {
            console.info = info
        }
        expect(spawns).toHaveLength(1)
    })

    it('joins a recycle already on its way for the session instead of ending its process twice', async () => {
        const { engine, internals, stopped, dshSession } = make()
        const session = dshSession('restart-joined', { hostPid: 4242 })
        let release: ((came: boolean) => void) | undefined
        const onItsWay = new Promise<boolean>((resolve) => { release = resolve })
        internals.inFlightDshRecycles.set(session.id, onItsWay)

        const restart = engine.restartSessionNow(session.id, 'default')
        await delay(20)
        release!(true)
        const outcome = await restart

        expect(outcome.outcome).toBe('restarted')
        // Nothing was asked of the runner: the recycle that was already running is the one that ended the process.
        expect(stopped).toEqual([])
    })

    it('plans a run of the sessions that can be restarted and says why the rest are left alone', async () => {
        const { engine, internals, dshSession, processCame } = make()
        const healthy = dshSession('run-healthy', { hostPid: 4242, build: BUILD })
        const busy = dshSession('run-busy', { hostPid: 4343, build: BUILD })
        ;(engine.getSession(busy.id) as { thinking: boolean }).thinking = true
        const oddMachine = dshSession('run-offline-machine', { hostPid: 4444, build: BUILD, machineId: 'm-gone' })

        const dry = await engine.startSessionRestartRun('default', { dryRun: true })
        const verdict = (sessionId: string) => dry.plan.decisions.find((decision) => decision.sessionId === sessionId)
        expect(dry.plan.candidates.map((candidate) => candidate.sessionId)).toEqual([healthy.id])
        expect(verdict(healthy.id)).toMatchObject({ status: 'queued' })
        expect(verdict(busy.id)).toMatchObject({ status: 'skipped', reason: 'busy_turn' })
        expect(verdict(oddMachine.id)).toMatchObject({ status: 'skipped', reason: 'machine_offline' })
        // A dry run starts nothing.
        expect(engine.currentSessionRestartRun('default')).toBeNull()
        expect(engine.getSession(healthy.id)?.active).toBe(true)

        // The same plan acted on: the one session is restarted, the others are reported as they were decided.
        ;(internals.rpcGateway as unknown as { rpcCall: (method: string, params: unknown) => Promise<unknown> }).rpcCall = (async (method: string, params: unknown) => {
            if (method !== 'm-work:spawn-happy-session') return { type: 'error', message: method }
            processCame(healthy.id, 9001)
            return { type: 'success', sessionId: (params as { sessionId?: string }).sessionId ?? 'spawned' }
        }) as never
        const started = await engine.startSessionRestartRun('default')
        expect(started.status).toBe('running')
        const run = await untilDone(engine, started.runId)
        expect(run.state).toBe('done')
        expect(run.total).toBe(3)
        expect(run.done).toBe(3)
        const result = (sessionId: string) => run.results.find((row) => row.sessionId === sessionId)
        expect(result(healthy.id)).toMatchObject({ status: 'restarted', beforeHostPid: 4242, afterHostPid: 9001 })
        expect(result(busy.id)).toMatchObject({ status: 'skipped', reason: 'busy_turn' })
        expect(result(oddMachine.id)).toMatchObject({ status: 'skipped', reason: 'machine_offline' })
        expect(engine.currentSessionRestartRun('default')).toBeNull()
    })

    it('refuses a second run for the same namespace, and stops a run from starting anything more', async () => {
        const { engine, internals, dshSession } = make()
        const first = dshSession('run-one', { hostPid: 4242, build: BUILD })
        dshSession('run-two', { hostPid: 4343, build: BUILD })
        // The runner takes its time: the run is still going when the second request comes.
        internals.rpcGateway.stopRunnerSession = (async () => {
            await delay(120)
            return 'stopped' as const
        }) as never

        const started = await engine.startSessionRestartRun('default')
        const refused = await engine.startSessionRestartRun('default').catch((error: unknown) => error)
        expect((refused as { code?: string }).code).toBe('run_in_progress')
        expect(engine.cancelSessionRestartRun(started.runId, 'default')).toBe(true)
        // Nothing more is started; what was in flight is not interrupted.
        const run = await untilDone(engine, started.runId)
        expect(run.state).toBe('cancelled')
        expect(run.results.find((row) => row.sessionId === first.id)?.status).not.toBe('queued')
        // A run of another namespace is another matter.
        expect(engine.cancelSessionRestartRun(started.runId, 'elsewhere')).toBe(false)
    })

    it('is switched off by the hub\'s environment, and answers with the code the route maps', async () => {
        const { engine, dshSession } = make()
        const session = dshSession('restart-off', { hostPid: 4242 })
        process.env.BERRY_SESSION_RESTART = 'off'

        const refused = await engine.restartSessionNow(session.id, 'default').catch((error: unknown) => error)
        expect((refused as { code?: string }).code).toBe('restart_disabled')
        const run = await engine.startSessionRestartRun('default').catch((error: unknown) => error)
        expect((run as { code?: string }).code).toBe('restart_disabled')
        // The session is untouched: nothing was asked of its machine.
        expect(engine.getSession(session.id)?.active).toBe(true)
    })

    it('transfers an interrupted restart to durable verification without another abort or spawn', async () => {
        const { engine, store, internals, dshSession } = make()
        const session = dshSession('restart-interrupted', { hostPid: 4242 })
        const row = engine.getSession(session.id)!
        store.sessions.updateSessionMetadata(session.id, {
            ...row.metadata!,
            restartPendingAt: { at: Date.now() - 30_000, runId: 'restart-run', by: 'operator' },
        }, row.metadataVersion, 'default')
        internals.sessionCache.refreshSession(session.id)
        ;(engine.getSession(session.id) as { active: boolean }).active = false
        const calls: string[] = []
        ;(internals.rpcGateway as unknown as { rpcCall: (method: string) => Promise<unknown> }).rpcCall = async method => calls.push(method)
        await internals.resumeInterruptedRestarts()
        expect(calls).toEqual([])
        expect(engine.getSession(session.id)?.active).toBe(false)
        expect(engine.getSession(session.id)?.metadata?.restartPendingAt).toBeUndefined()
        expect(engine.listRecoveryItems('default')).toMatchObject([{ sessionId: session.id, reason: 'interrupted_restart' }])
    })

    it('leaves a session a person stopped alone, until the hand that opens it again', async () => {
        const { engine, internals, stopped, spawns, dshSession, setSpawn, processCame } = make()
        const session = dshSession('stop-fence', { hostPid: 4242 })
        // What the stop path writes before it ends the process (see `stopSession`).
        internals.recovery.cancel(session.id, 'stopped')
        expect(internals.recovery.stopFenced('default', session.id)).toBe(true)

        // The idle sweep's recycle: neither an end of the process nor a spawn.
        expect(await internals.reopenEarlierDshProcess(session)).toBe(false)
        expect(stopped).toEqual([])
        expect(spawns).toEqual([])

        // A restart asked for by hand says why it stands back, and asks nothing of the machine.
        expect(await engine.restartSessionNow(session.id, 'default')).toMatchObject({ outcome: 'skipped', reason: 'user_stopped' })
        expect(stopped).toEqual([])
        expect(spawns).toEqual([])

        // The end report of the process the stop ended does not retire the fence either.
        engine.handleSessionEnd({ sid: session.id, time: Date.now(), reason: 'terminated' })
        expect(internals.recovery.stopFenced('default', session.id)).toBe(true)
        expect(await engine.restartSessionNow(session.id, 'default')).toMatchObject({ outcome: 'skipped', reason: 'user_stopped' })

        // The person opens the session again: the resume answers for that stop, and a restart can have it once more.
        let nextPid = 5150
        setSpawn(() => {
            processCame(session.id, nextPid)
            nextPid += 1110
            return { type: 'success', sessionId: session.id }
        })
        expect((await engine.resumeSession(session.id, 'default')).type).toBe('success')
        expect(internals.recovery.stopFenced('default', session.id)).toBe(false)
        expect(await engine.restartSessionNow(session.id, 'default')).toMatchObject({ outcome: 'restarted', afterHostPid: 6260 })
    })

    it('tells an automatic resume of a stopped session to stand back, and only a hand answers for the stop', async () => {
        const { engine, internals, spawns, dshSession, setSpawn } = make()
        const session = dshSession('stop-fence-automatic', { hostPid: 4242 })
        internals.recovery.cancel(session.id, 'stopped')
        setSpawn(() => {
            throw new Error('an automatic path must not reach the spawn of a session its owner stopped')
        })

        // The background wake's own resume: refused twice over — before it queues, before it executes.
        const refused = await engine.resumeSession(session.id, 'default', { origin: 'automatic' })
        expect(refused).toMatchObject({ type: 'error', code: 'user_stopped' })
        expect(spawns).toEqual([])
        // The refusal left the fence standing: the session is still not one to end, reopen or restart.
        expect(internals.recovery.stopFenced('default', session.id)).toBe(true)
        expect(await engine.restartSessionNow(session.id, 'default')).toMatchObject({ outcome: 'skipped', reason: 'user_stopped' })

        // A hand opening the session again is the one thing the stop was waiting for.
        setSpawn(() => ({ type: 'success', sessionId: session.id }))
        expect((await engine.resumeSession(session.id, 'default')).type).toBe('success')
        expect(internals.recovery.stopFenced('default', session.id)).toBe(false)
    })

    it('does not let an automatic resume that succeeds answer for a stop that landed under it', async () => {
        const { engine, internals, dshSession, setSpawn } = make()
        const session = dshSession('stop-fence-race', { hostPid: 4242 })
        // A wake's resume of an idle session, hanging in the middle of its spawn.
        ;(engine.getSession(session.id) as { active: boolean }).active = false
        let finishSpawn!: (value: unknown) => void
        setSpawn(() => new Promise(resolve => { finishSpawn = resolve }))
        const waking = engine.resumeSession(session.id, 'default', { origin: 'automatic' })
        // The wake's resume reaches its spawn and hangs there.
        await new Promise<void>(resolve => setImmediate(resolve))

        // The owner stops the session while the wake's resume is under way.
        internals.recovery.cancel(session.id, 'stopped')
        finishSpawn({ type: 'success', sessionId: session.id })
        expect((await waking).type).toBe('success')

        // The wake's success did not answer for the stop: the fence is standing, and what it fences holds.
        expect(internals.recovery.stopFenced('default', session.id)).toBe(true)
        expect(await engine.restartSessionNow(session.id, 'default')).toMatchObject({ outcome: 'skipped', reason: 'user_stopped' })

        // A hand does answer for it.
        setSpawn(() => ({ type: 'success', sessionId: session.id }))
        expect((await engine.resumeSession(session.id, 'default')).type).toBe('success')
        expect(internals.recovery.stopFenced('default', session.id)).toBe(false)
    })
})

describe('a restart that would go wrong is not taken', () => {
    afterEach(() => {
        delete process.env.BERRY_SESSION_RESTART
    })

    it('leaves a session alone on a machine whose new processes would wait for a permission given by hand', async () => {
        // The plan said `permission_needed` for these and the endpoint acted anyway: on an ad-hoc signed machine every
        // new build is a new code identity, and the process that comes hangs on a dialog nobody answers with the rest of
        // the machine's file access queued behind it (2026-12-11 audit, the v29.223 incident).
        const { engine, stopped, dshSession, addMachine } = make()
        addMachine('m-adhoc', { capabilities: [] })
        const session = dshSession('restart-adhoc', { hostPid: 4242, machineId: 'm-adhoc' })

        const outcome = await engine.restartSessionNow(session.id, 'default')

        expect(outcome).toMatchObject({ outcome: 'skipped', reason: 'permission_needed' })
        // Nothing was asked of the runner: its process is still there.
        expect(stopped).toEqual([])
        expect(engine.getSession(session.id)?.metadata?.hostPid).toBe(4242)
    })

    it('does not end a process the runner would not open again, whichever route asks', async () => {
        // The plan's table says `not_runner_started`, `shared_process` and `pty`; `restartBlockedBy` did not, and the
        // single-session route never went through the plan — so a terminal's own process, a wrapper several sessions
        // share and a pty were ended by a session restart (2026-12-11 audit, P0).
        const { engine, stopped, dshSession, setSpawn } = make()
        setSpawn(() => ({ type: 'success', sessionId: 'spawned' }))
        const terminal = dshSession('restart-terminal', { hostPid: 1111, modelCatalogLaunch: false, startedBy: 'terminal' })
        const shared = dshSession('restart-shared', { hostPid: 2222, concurrentClients: true })
        const pty = dshSession('restart-pty', { hostPid: 3333, startingMode: 'pty' })
        const claude = dshSession('restart-claude', { hostPid: 4444, flavor: 'claude' })

        const outcomes = await Promise.all([
            engine.restartSessionNow(terminal.id, 'default'),
            engine.restartSessionNow(shared.id, 'default'),
            engine.restartSessionNow(pty.id, 'default'),
            engine.restartSessionNow(claude.id, 'default'),
        ])

        expect(outcomes.map((outcome) => outcome.outcome)).toEqual(['skipped', 'skipped', 'skipped', 'skipped'])
        expect(outcomes.map((outcome) => outcome.reason)).toEqual([
            'not_runner_started', 'shared_process', 'pty', 'not_dsh',
        ])
        expect(stopped).toEqual([])
    })

    it('takes a background job as a reason not to restart, and does not abort the turn it would not end', async () => {
        // `includeBusy` released the whole busy group in the plan, then the endpoint aborted the turn and skipped the
        // session anyway — the work cut and nothing restarted (2026-12-11 audit).
        const { engine, internals, stopped, dshSession, store } = make()
        const session = dshSession('restart-job', { hostPid: 4242 })
        ;(engine.getSession(session.id) as { thinking: boolean }).thinking = true
        store.sessionJobs.upsert(session.id, 'build', { label: 'build', status: 'running' })
        const aborts: string[] = []
        internals.rpcGateway.abortSession = (async (sessionId: string) => {
            aborts.push(sessionId)
            return { ok: true }
        }) as never

        const outcome = await engine.restartSessionNow(session.id, 'default', { includeBusy: true })

        // The plan's own word for it: the job is what holds the session, not "something of its own" (2026-12-11 audit,
        // R-05 — the page has a sentence per gate).
        expect(outcome).toMatchObject({ outcome: 'skipped', reason: 'session_job_running' })
        expect(aborts).toEqual([])
        expect(stopped).toEqual([])
    })

    it('restarts a session whose job row is running but whose supervisor stopped reporting', async () => {
        // A zombie `running` row (heartbeat stopped, its supervisor gone) held the session against every restart and
        // the sweep forever, while the UI read staleness and showed it idle (2026-12-11 audit).
        const { engine, store, processCame, dshSession, setSpawn } = make()
        const session = dshSession('restart-zombie-job', { hostPid: 4242 })
        // The row's own heartbeat is an hour old: its supervisor is gone.
        store.sessionJobs.upsert(session.id, 'gone', { label: 'gone', status: 'running' }, Date.now() - 60 * 60_000)
        setSpawn(() => {
            processCame(session.id, 7001)
            return { type: 'success', sessionId: session.id }
        })

        const outcome = await engine.restartSessionNow(session.id, 'default')

        expect(outcome.outcome).toBe('restarted')
        expect(engine.getSession(session.id)?.metadata?.hostPid).toBe(7001)
    })

    it("does not write the background sweep's backoff when a restart a person asked for fails", async () => {
        // One transient failure locked the owner out of the session for five minutes with a reason neither the route
        // nor the dialog knew (`retry_pending`) (2026-12-11 audit).
        const { engine, internals, dshSession, setSpawn } = make()
        const session = dshSession('restart-fails', { hostPid: 4242 })
        setSpawn(() => ({ type: 'error', message: 'spawn failed' }))
        engine.restartConfig.minIntervalMs = 0

        const first = await engine.restartSessionNow(session.id, 'default')
        expect(first).toMatchObject({ outcome: 'failed', code: 'session_not_resumed' })
        expect(internals.dshRecycleRetryAt.has(session.id)).toBe(false)
        expect(internals.dshRecycleAttempts.has(session.id)).toBe(false)

        // And the next attempt is not refused: it is made, and fails on its own merits.
        const second = await engine.restartSessionNow(session.id, 'default').catch((error: unknown) => error)
        expect((second as { code?: string }).code).not.toBe('restart_too_soon')
        expect(second).toMatchObject({ outcome: 'failed' })
    })

    it('does not open a session again that was archived while its process was ended', async () => {
        // The archive route accepts a row that is inactive with a lifecycle state still running — exactly what the
        // end of a restart leaves — and `resumeSession` clears an archive mark itself before spawning. An archived
        // session came back alive and went on spending tokens (2026-12-11 audit).
        const { engine, internals, spawns, store, dshSession } = make()
        const session = dshSession('restart-archived-window', { hostPid: 4242 })
        internals.rpcGateway.stopRunnerSession = (async () => {
            const row = engine.getSession(session.id)!
            store.sessions.updateSessionMetadata(session.id, { ...row.metadata!, lifecycleState: 'archived' }, row.metadataVersion, 'default')
            internals.sessionCache.refreshSession(session.id)
            return 'stopped' as const
        }) as never

        const outcome = await engine.restartSessionNow(session.id, 'default')

        expect(outcome.outcome).not.toBe('restarted')
        expect(spawns).toEqual([])
    })

    it('ends one process once, whichever path asks for it at the same moment', async () => {
        // Both the sweep and a restart could pass the gates and then both ask the runner: the gate was checked before
        // an await and the lock taken after it (2026-12-11 audit).
        const { engine, internals, dshSession } = make()
        const session = dshSession('restart-one-end', { hostPid: 4242 })
        let asked = 0
        internals.rpcGateway.stopRunnerSession = (async () => {
            asked += 1
            await delay(60)
            return 'stopped' as const
        }) as never
        const live = engine.getSession(session.id)!

        const [first, second] = await Promise.all([
            internals.endProcessForReopen(live, { requireIdle: false, requireOldBuild: false, markReplaced: false, backoff: false }),
            internals.endProcessForReopen(live, { requireIdle: false, requireOldBuild: false, markReplaced: false, backoff: false }),
        ])

        expect(first.ended).toBe(true)
        expect(second).toEqual({ ended: false, reason: 'end_in_flight' })
        expect(asked).toBe(1)
    })

    it('joins a restart already in flight for the same session instead of starting a second one', async () => {
        // Two paths read `lastRestartAt`, both found it empty, both passed the gates and both ended the process — the
        // second one ending the process the first had just opened (2026-12-11 audit).
        const { engine, stopped, processCame, dshSession } = make()
        const session = dshSession('restart-joined-restart', { hostPid: 4242 })
        let spawned = 0
        // A spawn that takes a moment: the second request lands while the first is still in the teardown.
        ;(engine as unknown as { rpcGateway: { rpcCall: (method: string, params: unknown) => Promise<unknown> } }).rpcGateway.rpcCall = (async (method: string) => {
            if (method !== 'm-work:spawn-happy-session') return { type: 'error', message: method }
            spawned += 1
            await delay(30)
            processCame(session.id, 8888)
            return { type: 'success', sessionId: session.id }
        }) as never

        const [first, second] = await Promise.all([
            engine.restartSessionNow(session.id, 'default'),
            engine.restartSessionNow(session.id, 'default'),
        ])

        expect(first.outcome).toBe('restarted')
        expect(second.outcome).toBe('restarted')
        expect(spawned).toBe(1)
        expect(stopped).toEqual([session.id])
    })

    it('does not end a process it could not mark as owed', async () => {
        // A mark that silently did not land is a session that goes down with the hub between the end and the reopen
        // and is never opened again (2026-12-11 audit).
        const { engine, stopped, store, dshSession } = make()
        const session = dshSession('restart-mark-lost', { hostPid: 4242 })
        const original = store.sessions.updateSessionMetadata.bind(store.sessions)
        let calls = 0
        store.sessions.updateSessionMetadata = ((...args: Parameters<typeof original>) => {
            calls += 1
            return { result: 'version-mismatch' } as ReturnType<typeof original>
        }) as typeof store.sessions.updateSessionMetadata

        const outcome = await engine.restartSessionNow(session.id, 'default')
        store.sessions.updateSessionMetadata = original

        expect(calls).toBeGreaterThan(1)
        expect(outcome).toMatchObject({ outcome: 'failed', code: 'mark_not_written' })
        expect(stopped).toEqual([])
        expect(engine.getSession(session.id)?.metadata?.hostPid).toBe(4242)
    })

    it('takes a process of the build installed on the machine for the one that came', async () => {
        // The runner has the build on disk but has not been restarted into it: the process it starts writes the
        // installed build, and comparing that with the runner's own said "did not come back" for a restart that
        // worked (2026-12-11 audit).
        const { engine, internals, dshSession, processCame } = make()
        const session = dshSession('restart-installed-build', { hostPid: 4242 })
        const machine = internals.machineCache.getMachine('m-work')!
        machine.metadata!.installedCliMtimeMs = BUILD + 1
        processCame(session.id, 5555, BUILD + 1)

        const live = engine.getSession(session.id)!
        expect(internals.cameAfterEndedProcess(live, { hostPid: 4242 })).toBe(true)
    })

    it('does not take a row that names no process for a process that came', async () => {
        // Neither side names a process: there is nothing to compare, and a row left running by a dead process is not
        // evidence that one came (v29.223 incident, 2026-12-11 audit).
        const { engine, internals, store, dshSession } = make()
        const session = dshSession('restart-no-evidence', { hostPid: 4242 })
        const row = engine.getSession(session.id)!
        const { hostPid: _pid, hostStartMarker: _marker, startedCliMtimeMs: _build, ...rest } = row.metadata!
        store.sessions.updateSessionMetadata(session.id, rest, row.metadataVersion, 'default')
        internals.sessionCache.refreshSession(session.id)
        ;(engine.getSession(session.id) as { active: boolean }).active = true

        const live = engine.getSession(session.id)!
        expect(internals.cameAfterEndedProcess(live, {})).toBe(false)
        expect(await internals.waitForNewProcess(session.id, {}, 120)).toBe(false)
    })

    it('leaves a session alone when the process it ended reports its end after the one that came', async () => {
        // The ended CLI's last session-end lands seconds after the new process is up: taking it for the session's end
        // withdrew the new process's relay token and put its row away, so the next message found a dead session
        // (2026-12-11 audit).
        const { engine, processCame, dshSession, setSpawn } = make()
        const session = dshSession('restart-late-end', { hostPid: 4242 })
        setSpawn(() => {
            processCame(session.id, 9009)
            return { type: 'success', sessionId: session.id }
        })
        expect((await engine.restartSessionNow(session.id, 'default')).outcome).toBe('restarted')

        engine.handleSessionEnd({ sid: session.id, time: Date.now() })

        // The session the restart opened is still the session: its row names the process that came.
        expect(engine.getSession(session.id)?.active).toBe(true)
        expect(engine.getSession(session.id)?.metadata?.hostPid).toBe(9009)

        // The next end report is the session's own — and one echo is all there is.
        engine.handleSessionEnd({ sid: session.id, time: Date.now() })
        expect(engine.getSession(session.id)?.active).toBe(false)
    })

    it('takes the mark off a session a hub start can no longer restart', async () => {
        // The recovery returned early on a gate and left `restartPendingAt` on the row: this hub never looks again,
        // the client keeps reading it, and the next hub start opens a healthy session once more (2026-12-11 audit).
        const { engine, internals, store, dshSession } = make()
        const session = dshSession('restart-recovery-archived', { hostPid: 4242 })
        const row = engine.getSession(session.id)!
        store.sessions.updateSessionMetadata(session.id, {
            ...row.metadata!,
            lifecycleState: 'archived',
            restartPendingAt: { at: Date.now() - 30_000, runId: 'restart-run', by: 'hub' },
        }, row.metadataVersion, 'default')
        internals.sessionCache.refreshSession(session.id)
        ;(engine.getSession(session.id) as { active: boolean }).active = false
        engine.restartConfig.startedAt = Date.now() - 120_000

        await internals.resumeInterruptedRestarts()

        expect(engine.getSession(session.id)?.metadata?.restartPendingAt).toBeUndefined()
    })

    it('settles every row of a run that ran out of time, so that none is left "waiting"', async () => {
        // A cancelled or timed out run left its unstarted candidates at `queued` for good: `done < total`, the client
        // showed "waiting" in a run it had already reported as over, and "retry the failed N" neither retried nor
        // explained them (2026-12-11 audit).
        const { engine, internals, stopped, dshSession } = make()
        for (let index = 0; index < 5; index += 1) {
            dshSession(`restart-timeout-${index}`, { hostPid: 5000 + index })
        }
        engine.restartConfig.perMachine = 1
        engine.restartConfig.global = 1
        engine.restartConfig.perSessionBudgetMs = 1
        engine.restartConfig.runHeadroomMs = 1
        internals.rpcGateway.stopRunnerSession = (async () => {
            await delay(80)
            return 'stopped' as const
        }) as never

        const started = await engine.startSessionRestartRun('default')
        // The run is taken while its one restart is in flight, even though it will never start another.
        const refused = await engine.startSessionRestartRun('default').catch((error: unknown) => error)
        expect((refused as { code?: string }).code).toBe('run_in_progress')

        const run = await untilFinished(engine, started.runId)
        expect(run.state).toBe('timed_out')
        expect(run.done).toBe(run.total)
        expect(run.results.every((row) => row.status !== 'queued' && row.status !== 'ending' && row.status !== 'resuming')).toBe(true)
        const leftOver = run.results.filter((row) => row.status === 'skipped')
        expect(leftOver.every((row) => row.reason === 'run_timed_out')).toBe(true)
        expect(leftOver).toHaveLength(4)
        // Nothing of it is left in the namespace: a new run may start.
        const next = await engine.startSessionRestartRun('default', { dryRun: true })
        expect(next.runId).toStartWith('restart-')
    })

    it('does not count an outcome that has no row in the run', () => {
        const { engine, internals } = make()
        const run: RestartRun = {
            runId: 'restart-no-row',
            namespace: 'default',
            state: 'running',
            total: 1,
            done: 0,
            startedAt: 1,
            results: [],
        }
        internals.settleRestartResult(run, undefined, { outcome: 'failed', ms: 1 })
        expect(run.done).toBe(0)
        void engine
    })

    it('forgets the restart state of sessions that are gone', () => {
        const { internals } = make()
        internals.lastRestartAt.set('gone-session', 1)
        internals.dshRecycleAttempts.set('gone-session', 1)
        internals.dshRecycleRetryAt.set('gone-session', { source: 'test', deadlineAt: 1, onExpiry: 'retry' })
        internals.dshProcessesReplaced.set('gone-session', '100')
        internals.endedProcesses.set('gone-session', { hostPid: 1, at: 1 })

        internals.forgetRestartStateOfGoneSessions()

        expect(internals.lastRestartAt.has('gone-session')).toBe(false)
        expect(internals.dshRecycleAttempts.has('gone-session')).toBe(false)
        expect(internals.dshRecycleRetryAt.has('gone-session')).toBe(false)
        expect(internals.dshProcessesReplaced.has('gone-session')).toBe(false)
        expect(internals.endedProcesses.has('gone-session')).toBe(false)
    })
})

/** A run is over when it says so, and its rows are settled with it. */
async function untilFinished(engine: SyncEngine, runId: string): Promise<RestartRun> {
    const started = Date.now()
    for (;;) {
        const run = engine.getSessionRestartRun(runId, 'default')
        if (run && run.finishedAt !== undefined) return run
        if (Date.now() - started > 10_000) throw new Error('the run did not end')
        await delay(10)
    }
}

/** A run is delivered by the engine's own promise: its end is when no run is running for the namespace any more. */
async function untilDone(engine: SyncEngine, runId: string): Promise<RestartRun> {
    const started = Date.now()
    for (;;) {
        const run = engine.getSessionRestartRun(runId, 'default')
        if (run && run.state !== 'running') return run
        if (Date.now() - started > 10_000) throw new Error('the run did not end')
        await delay(10)
    }
}

/**
 * The gaps five clearances of v29.241 left open, one test each: the work a
 * session's tools left running, a recycle undoing an archive, a run that ran out
 * of time holding its slot, cancelling one of those, a run hook that throws, the
 * messages read for sessions nothing would ever queue, and the per-session state
 * of sessions that are gone.
 */
describe('what the restart paths must not do', () => {
    afterEach(() => {
        delete process.env.BERRY_SESSION_RESTART
        delete process.env.BERRY_DSH_IDLE_RECYCLE
    })

    it('leaves a session whose tools left work running alone, and says which work it was', async () => {
        // The plan read `derived_tool_work` as a gate and skipped the session; the action side read the same session as
        // idle and ended the process, cutting the work the agent's tools were doing (2026-12-11 audit, R-05).
        const { engine, internals, stopped, spawns, dshSession } = make()
        const session = dshSession('restart-derived-work', { hostPid: 4242 })
        ;(engine.getSession(session.id) as { derivedToolWork?: boolean }).derivedToolWork = true

        const outcome = await engine.restartSessionNow(session.id, 'default')

        // The plan's own word for it, not one broad `busy`: the page has a sentence per gate.
        expect(outcome).toMatchObject({ outcome: 'skipped', reason: 'derived_tool_work' })
        expect(stopped).toEqual([])
        expect(spawns).toEqual([])
        // `includeBusy` ends a turn; it does not end the work an agent's tools left behind, and the plan says so.
        const withBusy = await engine.restartSessionNow(session.id, 'default', { includeBusy: true })
        expect(withBusy).toMatchObject({ outcome: 'skipped', reason: 'derived_tool_work' })
        expect(stopped).toEqual([])

        // The list and the action are one verdict: the plan gives the same session the same reason.
        const dry = await engine.startSessionRestartRun('default', { dryRun: true })
        expect(dry.plan.decisions.find((decision) => decision.sessionId === session.id))
            .toMatchObject({ status: 'skipped', reason: 'derived_tool_work' })
        expect(internals.endsInFlight.size).toBe(0)
    })

    it('does not open a session again that was archived between the end and the resume, on the recycle path too', async () => {
        // `resumeSession` clears an archive mark before it spawns, and the archive route accepts the inactive row the
        // end of a recycle leaves behind: the restart path re-checked the archive and the three recycle paths — sweep,
        // message, pick — did not, so the session came back alive and went on spending tokens (2026-12-11 audit, R1).
        const { engine, internals, spawns, store, dshSession } = make()
        const session = dshSession('recycle-archived-window', { hostPid: 4242 })
        internals.rpcGateway.stopRunnerSession = (async () => {
            const row = engine.getSession(session.id)!
            store.sessions.updateSessionMetadata(session.id, { ...row.metadata!, lifecycleState: 'archived' }, row.metadataVersion, 'default')
            internals.sessionCache.refreshSession(session.id)
            return 'stopped' as const
        }) as never

        expect(await internals.reopenEarlierDshProcess(session)).toBe(false)
        expect(spawns).toEqual([])
    })

    it('does not let a second run in while a run that ran out of time still has restarts in flight', async () => {
        // The timeout gave the namespace slot up while three restarts were still ending and opening processes, so the
        // next run ended the processes the first one had just opened (2026-12-11 audit, R-08).
        const { engine, internals, dshSession } = make()
        dshSession('timeout-one', { hostPid: 4242, build: BUILD })
        dshSession('timeout-two', { hostPid: 4343, build: BUILD })
        // A run whose whole budget is shorter than one restart: it runs out of time with both in flight.
        engine.restartConfig.perSessionBudgetMs = 20
        engine.restartConfig.runHeadroomMs = 0
        internals.rpcGateway.stopRunnerSession = (async () => {
            await delay(200)
            return 'stopped' as const
        }) as never

        const started = await engine.startSessionRestartRun('default')
        await delay(60)
        const timedOut = engine.getSessionRestartRun(started.runId, 'default')!
        expect(timedOut.state).toBe('timed_out')
        expect(internals.restartRunActive.get(started.runId)).toBe(2)
        // The slot is the run's until its last restart is done: a second run would end what this one is opening.
        const refused = await engine.startSessionRestartRun('default').catch((error: unknown) => error)
        expect((refused as { code?: string }).code).toBe('run_in_progress')

        // Once nothing of it is in flight the slot goes, and the next run is taken.
        await untilFinished(engine, started.runId)
        dshSession('timeout-three', { hostPid: 4444, build: BUILD })
        const next = await engine.startSessionRestartRun('default')
        expect(next.status).toBe('running')
        await untilFinished(engine, next.runId)
    }, 20_000)

    it('stops a run that has already run out of time, rather than answering that it is not running', async () => {
        // The commit message said a timed-out run could be cancelled and the endpoint answered 409 `run_not_running`
        // (2026-12-11 audit, R-12): the page had nothing to say about it, and an operator who wanted the receipt to
        // read "stopped" rather than "ran out of time" had no way to say so.
        const { engine, internals, dshSession } = make()
        dshSession('late-one', { hostPid: 4242, build: BUILD })
        dshSession('late-two', { hostPid: 4343, build: BUILD })
        engine.restartConfig.perSessionBudgetMs = 20
        engine.restartConfig.runHeadroomMs = 0
        internals.rpcGateway.stopRunnerSession = (async () => {
            await delay(120)
            return 'stopped' as const
        }) as never

        const started = await engine.startSessionRestartRun('default')
        await delay(60)
        expect(engine.getSessionRestartRun(started.runId, 'default')?.state).toBe('timed_out')

        expect(engine.cancelSessionRestartRun(started.runId, 'default')).toBe(true)
        expect(engine.getSessionRestartRun(started.runId, 'default')?.state).toBe('cancelled')
        // A run that ended on its own is still nothing to stop.
        await untilFinished(engine, started.runId)
        expect(engine.cancelSessionRestartRun(started.runId, 'default')).toBe(false)
    }, 20_000)

    it('goes on when the run hook throws, instead of dropping the session it was about to start', async () => {
        // `beforeCandidate` runs between taking a session out of the queue and counting it in flight: a throw there
        // left one candidate unaccounted for and the run waiting on a promise nobody rejected (2026-12-11 audit, R-18).
        const { engine, internals, dshSession, processCame } = make()
        const session = dshSession('hook-throws', { hostPid: 4242, build: BUILD })
        engine.restartConfig.beforeCandidate = () => {
            throw new Error('the hook threw')
        }
        ;(internals.rpcGateway as unknown as { rpcCall: (method: string, params: unknown) => Promise<unknown> }).rpcCall = (async (method: string, params: unknown) => {
            if (method !== 'm-work:spawn-happy-session') return { type: 'error', message: method }
            processCame(session.id, 8800)
            return { type: 'success', sessionId: (params as { sessionId?: string }).sessionId ?? 'spawned' }
        }) as never
        const warnings: string[] = []
        const warn = spyOn(console, 'warn').mockImplementation((line: unknown) => { warnings.push(String(line)) })
        try {
            const started = await engine.startSessionRestartRun('default')
            const run = await untilFinished(engine, started.runId)
            expect(run.results.find((row) => row.sessionId === session.id)).toMatchObject({ status: 'restarted' })
            expect(run.done).toBe(run.total)
            expect(warnings.some((line) => line.includes('the run\'s own hook threw'))).toBe(true)
        } finally {
            warn.mockRestore()
        }
    })

    it('asks for a resume target only of the sessions a restart could queue', async () => {
        // The plan asked every session of the namespace — including old claude/codex rows that are `not_dsh` before the
        // gate is ever reached — and each answer read up to two hundred messages on the hub's own thread, for a verdict
        // nothing used (2026-12-11 audit, R-19).
        const { engine, internals, dshSession } = make()
        const dsh = dshSession('resume-target-dsh', { hostPid: 4242 })
        const claude = dshSession('resume-target-claude', { hostPid: 4343, flavor: 'claude' })
        const asked: string[] = []
        const original = internals.resolveLocalResumeTarget.bind(engine)
        internals.resolveLocalResumeTarget = ((sessionId: string, namespace: string, opts?: { persist?: boolean }) => {
            asked.push(sessionId)
            return original(sessionId, namespace, opts)
        }) as never

        const dry = await engine.startSessionRestartRun('default', { dryRun: true })

        expect(asked).toEqual([dsh.id])
        // The claude row is still reported, with the reason it is not restarted in place.
        expect(dry.plan.decisions.find((decision) => decision.sessionId === claude.id))
            .toMatchObject({ status: 'skipped', reason: 'not_dsh' })
    })

    it('counts a stop that was asked for but not yet under way as a stop in flight, in the plan as on the action side', async () => {
        // The plan read `stops.stopping` only; the action side (`restartBlockedBy`, `dshProcessMayBeEndedNow`) reads
        // `requests` as well — so a session with a stop on its way was listed as queued and skipped by the run
        // (2026-12-11 audit, C9).
        const { engine, internals, dshSession } = make()
        const session = dshSession('stop-requested', { hostPid: 4242, build: BUILD })
        internals.stops.requests.set(session.id, Promise.resolve())

        const dry = await engine.startSessionRestartRun('default', { dryRun: true })
        expect(dry.plan.decisions.find((decision) => decision.sessionId === session.id))
            .toMatchObject({ status: 'skipped', reason: 'stop_in_flight' })
        expect(dry.plan.counts.queued).toBe(0)
    })

    it('forgets the per-session state of sessions that are gone even when the sweep of idle sessions is switched off', () => {
        // The only caller was inside the sweep, and `BERRY_DSH_IDLE_RECYCLE=off` returns before it: a hub run that way
        // kept an entry for every session it ever restarted, and a stale `endedProcesses` entry judges the next end of
        // a row with nothing to compare against (2026-12-11 audit, R-14).
        const { engine, internals } = make()
        internals.lastRestartAt.set('gone-session', 1)
        internals.dshRecycleAttempts.set('gone-session', 1)
        internals.dshRecycleRetryAt.set('gone-session', { source: 'test', deadlineAt: 1, onExpiry: 'retry' })
        internals.dshProcessesReplaced.set('gone-session', '100')
        internals.endedProcesses.set('gone-session', { hostPid: 1, at: 1 })

        process.env.BERRY_DSH_IDLE_RECYCLE = 'off'
        // The fixture stops its engine; the tick is what is under test here.
        internals.stopped = false
        internals.sweepIdleDshRecycleFromTick()

        expect(internals.lastRestartAt.has('gone-session')).toBe(false)
        expect(internals.dshRecycleAttempts.has('gone-session')).toBe(false)
        expect(internals.dshRecycleRetryAt.has('gone-session')).toBe(false)
        expect(internals.dshProcessesReplaced.has('gone-session')).toBe(false)
        expect(internals.endedProcesses.has('gone-session')).toBe(false)

        // And on the path a page reaches without waiting for any tick: the plan of a restart.
        const session = internals as unknown as { sessionCache: { getSessions(): Array<{ id: string }> } }
        void session
        internals.lastRestartAt.set('gone-session', 1)
        internals.planRestartOf('default', {})
        expect(internals.lastRestartAt.has('gone-session')).toBe(false)
    })
})

describe('the job meters of a session whose supervisor is gone', () => {
    afterEach(() => {
        delete process.env.BERRY_SESSION_RESTART
        delete process.env.BERRY_DSH_IDLE_RECYCLE
    })

    /** `berry-bot job run`'s last write, long enough ago that nothing is reporting for it any more. */
    const staleHeartbeat = () => Date.now() - ATTACHED_JOB_STALE_MS - 60_000

    it('settles the meter of a session that just ended, and says which job it was', () => {
        // `berry-bot job run` is spawned under the agent's shell: the session's process is ended, the supervisor goes with
        // it, and its terminal PATCH is never sent. The row said `running` for the rest of the hub's run — the meter
        // never moved, the session could not be deleted and the idle sweep was held back by it
        // (2026-12-11 audit, I-1: the production row was 62.8 hours old).
        const { engine, store, dshSession } = make()
        const session = dshSession('ended-with-job', { hostPid: 4242 })
        store.sessionJobs.upsert(session.id, 'r11s-hub', {
            label: 'R11s VM 控制 hub HTTP:8080',
            status: 'running',
            wakeOnTerminal: true,
            wakePrompt: 'the job finished'
        }, staleHeartbeat())
        const said: string[] = []
        const info = spyOn(console, 'info').mockImplementation((line: unknown) => { said.push(String(line)) })
        try {
            engine.handleSessionEnd({ sid: session.id, time: Date.now() })
        } finally {
            info.mockRestore()
        }

        expect(store.sessionJobs.get(session.id, 'r11s-hub')).toMatchObject({ status: 'failed' })
        // Not through `patchSessionJob`: a terminal row with the opt-in set is one a wake would resume, inside the
        // `end → resume` window of the very restart that is ending the session (2026-12-11 audit, I-5).
        expect(store.sessionJobs.listPendingTerminalWakes()).toEqual([])
        expect(store.sessionJobs.get(session.id, 'r11s-hub')!.wakeOnTerminal).toBe(false)
        expect(said.some((line) => line.includes('[session-job] session') && line.includes('job r11s-hub settled as failed'))).toBe(true)
    })

    it('leaves a job that is still reporting alone, even though its session ended', () => {
        // A supervisor that outlived the session's process is still there: its row is the receipt of work that has not
        // finished, and the only thing that may end it is its own terminal PATCH (or, fifteen minutes after it stops,
        // the minute sweep).
        const { engine, store, dshSession } = make()
        const session = dshSession('ended-with-live-job', { hostPid: 4242 })
        store.sessionJobs.upsert(session.id, 'live', { label: 'Live', status: 'running' }, Date.now() - 1_000)

        engine.handleSessionEnd({ sid: session.id, time: Date.now() })

        expect(store.sessionJobs.get(session.id, 'live')!.status).toBe('running')
    })

    it('settles a meter of a session that never ends, once a minute on the inactivity tick', () => {
        // The end of a session is not the only way a supervisor goes: a machine that slept, a hub that was down while
        // the process exited. Such a session stays `active` for ever, and only a sweep of the table itself reaches it.
        const { engine, internals, store, dshSession } = make()
        const session = dshSession('never-ends', { hostPid: 4242 })
        store.sessionJobs.upsert(session.id, 'zombie', { label: 'Zombie', status: 'running' }, staleHeartbeat())

        internals.staleJobSettleTick = 0
        for (let tick = 0; tick < STALE_JOB_SETTLE_TICKS - 1; tick += 1) internals.sweepStaleAttachedJobsFromTick()
        expect(store.sessionJobs.get(session.id, 'zombie')!.status).toBe('running')

        internals.sweepStaleAttachedJobsFromTick()
        expect(store.sessionJobs.get(session.id, 'zombie')!.status).toBe('failed')
        expect(engine.getPrimaryAttachedJob(session.id)).toBeNull()
    })

    it('tells the plan which queued sessions keep a meter that says running', async () => {
        // A zombie row is not a reason to leave the session alone, but it is not nothing either: the session is
        // restarted and its meter still says `running` afterwards. A decision that read `{status: 'queued'}` and
        // nothing else was byte for byte what a clean session looked like, so the page could not say it
        // (2026-12-11 audit, I-4).
        const { engine, store, dshSession } = make()
        const zombie = dshSession('plan-zombie-job', { hostPid: 4242 })
        const clean = dshSession('plan-clean-job', { hostPid: 4343 })
        store.sessionJobs.upsert(zombie.id, 'r11s-hub', { label: 'R11s VM', status: 'running' }, staleHeartbeat())

        const dry = await engine.startSessionRestartRun('default', { dryRun: true })

        // Still queued — a zombie row does not hold a restart back (v29.245) — and said so.
        expect(dry.plan.decisions.find((decision) => decision.sessionId === zombie.id))
            .toMatchObject({ status: 'queued', jobStale: true })
        expect(dry.plan.decisions.find((decision) => decision.sessionId === clean.id))
            .not.toHaveProperty('jobStale')
        expect(dry.plan.counts.staleJobs).toBe(1)
        expect(dry.plan.counts.queued).toBe(2)
        // Not a skip reason: the counts still add up to the rows the caller handed in.
        expect(dry.plan.counts.skipped).toBe(0)
    })

    it('says which row the meter is, so the page can offer to clear that one', async () => {
        // The page had the count and nothing else: "1 session keeps a meter that says running" with no way to act on
        // it. The confirmation box offers one clear per row, and the clear endpoint names the row's key and the run it
        // belongs to, plus the started/heartbeat it was read at — a newer run's row is not the one it clears
        // (2026-12-11 audit, I-4).
        const { engine, store, dshSession } = make()
        const zombie = dshSession('plan-named-meter', { hostPid: 4242 })
        const heartbeatAt = staleHeartbeat()
        const startedAt = heartbeatAt - 60_000
        store.sessionJobs.upsert(zombie.id, 'r11s-hub', { label: 'R11s VM', status: 'running' }, heartbeatAt)

        const dry = await engine.startSessionRestartRun('default', { dryRun: true })

        const decision = dry.plan.decisions.find((row) => row.sessionId === zombie.id)!
        expect(decision).toMatchObject({
            status: 'queued',
            jobStale: true,
            staleJob: {
                jobKey: 'r11s-hub',
                // The run the write above belongs to: what the clear names so a reused key is not another run's meter.
                runId: store.sessionJobs.get(zombie.id, 'r11s-hub')!.runId,
                startedAt: store.sessionJobs.get(zombie.id, 'r11s-hub')!.startedAt,
                heartbeatAt,
            },
        })
        expect(typeof decision.staleJob!.startedAt).toBe('number')
        expect(store.sessionJobs.get(zombie.id, 'r11s-hub')!.startedAt).toBeGreaterThanOrEqual(startedAt - 1_000)
    })

    it('deletes a session held by a zombie meter, and still refuses one with a job that is reporting', async () => {
        // `sessionCache.deleteSession` read the raw `status = 'running'` of the row: a supervisor that died left the
        // row saying so, and the session could not be deleted for as long as it took the settle sweep to reach it
        // (2026-12-11 audit, I-8). The live read is the one the plan and the UI make.
        const { engine, store, internals, dshSession } = make()
        const zombie = dshSession('delete-zombie-meter', { hostPid: 4242 })
        const live = dshSession('delete-live-meter', { hostPid: 4343 })
        store.sessionJobs.upsert(zombie.id, 'stale-one', { label: 'Stale', status: 'running' }, staleHeartbeat())
        store.sessionJobs.upsert(live.id, 'live-one', { label: 'Live', status: 'running' }, Date.now() - 1_000)
        for (const session of [zombie, live]) {
            ;(engine.getSession(session.id) as { active: boolean }).active = false
            internals.sessionCache.refreshSession(session.id)
        }

        await engine.deleteSession(zombie.id)
        expect(store.sessions.getSession(zombie.id)).toBeNull()

        // The job that is still there is still a reason to keep the row: its supervisor PATCHes it.
        await expect(engine.deleteSession(live.id)).rejects.toThrow('while an attached job is running')
        expect(store.sessions.getSession(live.id)).not.toBeNull()
    })

    it('counts a session whose meter says running but reports nothing as idle, so the sweep can reach it', async () => {
        // The sweep kept its own account of "how long has this session had nothing going on" from the raw `running`
        // rows, while the candidate filter under it read the same session through `getPrimaryLiveRunning` and found it
        // idle: the two halves disagreed, the idle clock was reset on every round, and the session stayed on an old
        // build until someone restarted it by hand (2026-12-11 audit, I-3 — d1136dbe was the one such session).
        const { engine, internals, store, dshSession } = make()
        const zombie = dshSession('sweep-zombie-job', { hostPid: 4242 })
        const live = dshSession('sweep-live-job', { hostPid: 4343 })
        store.sessionJobs.upsert(zombie.id, 'r11s-hub', { label: 'R11s VM', status: 'running' }, staleHeartbeat())
        store.sessionJobs.upsert(live.id, 'busy', { label: 'Busy', status: 'running' }, Date.now() - 1_000)

        const now = Date.now()
        await internals.sweepIdleDshRecycleOnce(now)

        // Seen with nothing going on: the sweep may pick it up once it has been idle long enough.
        expect(internals.dshIdleSince.get(zombie.id)).toBe(now)
        // …and a session with real work is not.
        expect(internals.dshIdleSince.has(live.id)).toBe(false)
        void engine
    })

    it('does not count a live job as a stale meter', async () => {
        const { engine, store, dshSession } = make()
        const session = dshSession('plan-live-job', { hostPid: 4242 })
        store.sessionJobs.upsert(session.id, 'live', { label: 'Live', status: 'running' }, Date.now() - 1_000)

        const dry = await engine.startSessionRestartRun('default', { dryRun: true })

        // A live job is work a restart would cut: the plan leaves the session alone and has nothing stale to report.
        expect(dry.plan.decisions.find((decision) => decision.sessionId === session.id))
            .toMatchObject({ status: 'skipped', reason: 'session_job_running' })
        expect(dry.plan.counts.staleJobs).toBe(0)
    })
})

/**
 * What one press of the button costs the hub's one thread. Three reads that were per session and are one per caller:
 * the macOS permission index (R2-04), the rewind phase a row was read for (R2-03), and the runs a page no longer asks
 * about (R2-05).
 */
describe('what a run, a sweep round and a rewind question read', () => {
    afterEach(() => {
        delete process.env.BERRY_SESSION_RESTART
        delete process.env.BERRY_DSH_IDLE_RECYCLE
    })

    it('builds the permission index once for a run of many sessions', async () => {
        // The plan built the index once and then handed every restart to `restartBlockedBy`, which asks the same
        // question with no index and walked every session of the hub for it — twice per restart, so one run was
        // O(restarts × sessions), with the event loop held for the length of it (2026-12-11 audit, R2-04).
        const { engine, internals, addMachine, dshSession, processCame } = make()
        // A machine whose every build is a new code identity: the gate is the index itself, not the machine's word.
        addMachine('m-adhoc', { capabilities: [] })
        // Two processes of the installed build that came up with the machine's own routes: they answered the dialog.
        dshSession('witness-one', { hostPid: 6101, build: BUILD, machineId: 'm-adhoc', modelCatalogRoutes: true })
        dshSession('witness-two', { hostPid: 6102, build: BUILD, machineId: 'm-adhoc', modelCatalogRoutes: true })
        const first = dshSession('adhoc-first', { hostPid: 6201, machineId: 'm-adhoc' })
        dshSession('adhoc-second', { hostPid: 6202, machineId: 'm-adhoc' })
        let pid = 7000
        ;(internals.rpcGateway as unknown as { rpcCall: (method: string, params: unknown) => Promise<unknown> }).rpcCall = (async (method: string, params: unknown) => {
            if (method !== 'm-adhoc:spawn-happy-session') return { type: 'error', message: method }
            const sessionId = (params as { sessionId?: string }).sessionId
            if (sessionId !== undefined) processCame(sessionId, pid++)
            return { type: 'success', sessionId: sessionId ?? 'spawned' }
        }) as never
        const built = spyOn(internals, 'permissionWitnessIndex')

        const started = await engine.startSessionRestartRun('default')
        const run = await untilDone(engine, started.runId)

        // Four sessions restarted, and one pass over the sessions for all of them.
        expect(run.total).toBe(4)
        expect(run.results.filter((row) => row.status === 'restarted')).toHaveLength(4)
        expect(engine.getSession(first.id)?.metadata?.hostPid).toBeGreaterThan(6201)
        expect(built).toHaveBeenCalledTimes(1)
        built.mockRestore()
    })

    it('builds the permission index once per sweep round, however many sessions the round looks at', async () => {
        const { internals, addMachine, dshSession } = make()
        addMachine('m-adhoc', { capabilities: [] })
        // Older builds on a machine with no witness: every candidate is refused by the permission gate, and each one
        // asks the index to be told so.
        const sessions = [0, 1, 2].map((index) => dshSession(`sweep-adhoc-${index}`, { hostPid: 6300 + index, machineId: 'm-adhoc' }))
        // Seen with nothing going on for long enough, by what the sweep remembers of the sessions it has watched.
        const now = Date.now() + 300_000
        for (const session of sessions) internals.dshIdleSince.set(session.id, now - 200_000)
        const built = spyOn(internals, 'permissionWitnessIndex')

        await internals.sweepIdleDshRecycleOnce(now)

        expect(built).toHaveBeenCalledTimes(1)
        // Nothing was opened again: the machine would have to be answered by hand first.
        expect(internals.inFlightDshRecycles.size).toBe(0)
        built.mockRestore()
    })

    it('asks the cache whether an OpenCode rewind is pending, not the row', () => {
        // The inactivity tick asks it of every session it holds back, the plan of every candidate, the sweep again: a
        // `SELECT *` of the row per question, on the hub's one thread (2026-12-11 audit, R2-03).
        const { engine, store, internals, dshSession } = make()
        const session = dshSession('rewind-cached', { hostPid: 4242 })
        const row = engine.getSession(session.id)!
        // A whole operation, the shape `MetadataSchema` keeps: a partial one parses to nothing and the session's cached
        // metadata is then null (which is the fallback's own case, not this one).
        store.sessions.updateSessionMetadata(session.id, {
            ...row.metadata!,
            opencodeRewind: {
                operationId: 'rewind-cached', nativeSessionId: 'native', workerId: 'worker', workerPid: 1,
                workerStartMarker: 'marker', requestedLocalId: 'turn', nativeMessageId: 'native-turn',
                cutoffSeq: 1, sourceEpoch: 0, sourceMaxSeq: 1, reservationVersion: 1,
                sourceTranscriptHash: 'a'.repeat(64), phase: 'reserved',
            },
        }, row.metadataVersion, 'default')
        internals.sessionCache.refreshSession(session.id)
        let reads = 0
        const original = store.sessions.getSession.bind(store.sessions)
        const rows = spyOn(store.sessions, 'getSession').mockImplementation((sessionId: string) => {
            reads += 1
            return original(sessionId)
        })

        try {
            // Still the answer the history actions are held back by — from the metadata the hub already holds.
            expect(internals.openCodeRewindPending(session.id)).toBe(true)
        } finally {
            rows.mockRestore()
        }
        expect(reads).toBe(0)
    })
})

describe('a run this hub has dropped but still remembers the end of', () => {
    afterEach(() => {
        delete process.env.BERRY_SESSION_RESTART
    })

    /** A finished run, old enough to be dropped by the next one (`RESTART_RUN_KEEP_MS` before it starts); index 0 is the oldest. */
    function finishedRun(index: number): RestartRun {
        const startedAt = Date.now() - 3_600_000 + index
        return {
            runId: `restart-dropped-${index}`,
            namespace: 'default',
            state: 'done',
            total: 1,
            done: 1,
            startedAt,
            finishedAt: startedAt + 1_000,
            results: [{ sessionId: `session-${index}`, machineId: 'm-work', flavor: 'dsh', status: 'restarted' }],
        }
    }

    it('answers with how it ended instead of 404, so a page still polling it is not sent round again', async () => {
        // A run is dropped for its age and count. A page polling one of those got `404 run_not_found`, which cannot be
        // told apart from "this id never existed": the page retried for half a minute and then said it could not see a
        // run that had ended an hour ago, with none of the per-session results it was promised
        // (2026-12-11 audit, R2-01).
        const { engine, internals } = make()
        const dropped = finishedRun(0)
        internals.restartRuns.set(dropped.runId, dropped)
        for (let index = 1; index < RESTART_RUNS_KEPT + 1; index += 1) {
            const run = finishedRun(index)
            internals.restartRuns.set(run.runId, run)
        }

        const started = await engine.startSessionRestartRun('default')
        await untilFinished(engine, started.runId)

        expect(internals.restartRuns.size).toBeLessThanOrEqual(RESTART_RUNS_KEPT)
        expect(engine.getSessionRestartRun(dropped.runId, 'default')).toBeNull()
        expect(engine.getExpiredSessionRestartRun(dropped.runId, 'default')).toMatchObject({
            runId: dropped.runId,
            state: 'done',
            results: dropped.results,
        })
    })

    it('drops a run page no longer asks about on the five-second tick, not only when the next run starts', () => {
        // A run was dropped for its age and count only inside `startSessionRestartRun`: a hub that runs for days
        // between two presses of the button kept every run of the interval, and a page polling one of them for an hour
        // was answered 404 with no end to it (2026-12-11 audit, R2-05). The tick runs the same prune, beside the rest
        // of what a restart leaves behind (`forgetRestartStateFromTick`).
        const { internals } = make()
        const dropped = finishedRun(0)
        internals.restartRuns.set(dropped.runId, dropped)
        for (let index = 1; index < RESTART_RUNS_KEPT + 1; index += 1) {
            const run = finishedRun(index)
            internals.restartRuns.set(run.runId, run)
        }
        // A run still going is never the one that goes, however old it is.
        const running: RestartRun = { ...finishedRun(0), runId: 'restart-still-going', state: 'running', finishedAt: undefined }
        internals.restartRuns.set(running.runId, running)
        process.env.BERRY_DSH_IDLE_RECYCLE = 'off'
        internals.stopped = false

        internals.sweepIdleDshRecycleFromTick()

        expect(internals.restartRuns.size).toBe(RESTART_RUNS_KEPT)
        expect(internals.restartRuns.has(dropped.runId)).toBe(false)
        expect(internals.restartRuns.has(running.runId)).toBe(true)
        // Dropped from the table, not forgotten: the page asking about it is told how it ended (`410 run_expired`).
        expect(internals.restartTombstones.get(dropped.runId)).toMatchObject({ runId: dropped.runId, state: 'done' })
    })

    it('does not hand a run of another namespace to a caller', async () => {
        const { engine, internals } = make()
        const dropped = { ...finishedRun(0), namespace: 'team-a' }
        internals.restartTombstones.set(dropped.runId, dropped)

        expect(engine.getExpiredSessionRestartRun(dropped.runId, 'default')).toBeNull()
        expect(engine.getExpiredSessionRestartRun(dropped.runId, 'team-a')).toMatchObject({ runId: dropped.runId })
        // A run the hub really has never heard of is still `null` on both reads.
        expect(engine.getSessionRestartRun('restart-never', 'default')).toBeNull()
        expect(engine.getExpiredSessionRestartRun('restart-never', 'default')).toBeNull()
    })
})

describe('a forced restart of one session — the caller\'s double-confirmed word', () => {
    afterEach(() => {
        delete process.env.BERRY_SESSION_RESTART
    })

    it('restarts the session a job of its own held, and leaves the job\'s row exactly as it was', async () => {
        // The case an operator most often has: reopening a session that answers "background tasks cannot be paused".
        // `force` is the double-confirmed word for cutting the whole busy group; the restart still goes through the
        // same transaction as any other, and the job's meter is neither settled nor cleared — it says what it said
        // (a supervisor that survives the end of the process keeps reporting; one that does not leaves a stale meter
        // the operator clears by hand, the way the plan's `staleJob` flow already says).
        const { engine, internals, store, stopped, dshSession, setSpawn, processCame } = make()
        const session = dshSession('force-job', { hostPid: 4242 })
        ;(engine.getSession(session.id) as { thinking: boolean }).thinking = true
        const heartbeatAt = Date.now()
        store.sessionJobs.upsert(session.id, 'build', { label: 'build', status: 'running' }, heartbeatAt)
        const aborts: string[] = []
        internals.rpcGateway.abortSession = (async (sessionId: string) => {
            aborts.push(sessionId)
            return { ok: true }
        }) as never
        setSpawn(() => {
            processCame(session.id, 7778)
            return { type: 'success', sessionId: session.id }
        })

        // Not without the word: the job holds the session, and the Abort is not even sent.
        expect(await engine.restartSessionNow(session.id, 'default', { includeBusy: true }))
            .toMatchObject({ outcome: 'skipped', reason: 'session_job_running' })
        expect(aborts).toEqual([])

        // A skip writes no interval: the confirmed ask that follows is not made to wait.
        const outcome = await engine.restartSessionNow(session.id, 'default', { force: true })

        expect(outcome).toMatchObject({
            outcome: 'restarted',
            forced: true,
            releasedBusy: ['thinking', 'session_job'],
            beforeHostPid: 4242,
            afterHostPid: 7778,
        })
        // The Abort went out first — the existing word for taking a turn — and the process was ended once.
        expect(aborts).toEqual([session.id])
        expect(stopped).toEqual([session.id])
        // The job's row: still `running`, with the very heartbeat it had. Nothing settled, nothing cleared, no
        // terminal status invented for a supervisor nobody asked.
        expect(store.sessionJobs.getPrimaryRunning(session.id))
            .toMatchObject({ key: 'build', status: 'running', heartbeatAt })
    })

    it('restarts a session whose tools left work running, when the caller takes it with the force word', async () => {
        const { engine, dshSession, setSpawn, processCame } = make()
        const session = dshSession('force-derived-work', { hostPid: 4242 })
        ;(engine.getSession(session.id) as { derivedToolWork?: boolean }).derivedToolWork = true
        setSpawn(() => {
            processCame(session.id, 7779)
            return { type: 'success', sessionId: session.id }
        })

        expect(await engine.restartSessionNow(session.id, 'default', { includeBusy: true }))
            .toMatchObject({ outcome: 'skipped', reason: 'derived_tool_work' })
        expect(await engine.restartSessionNow(session.id, 'default', { force: true }))
            .toMatchObject({ outcome: 'restarted', forced: true, releasedBusy: ['derived_tool_work'], afterHostPid: 7779 })
    })

    it('still ends no process the hub cannot name as the session\'s own, force or not', async () => {
        // The force word releases busy markers; it is not a way round the identity gates. A terminal's own process,
        // a wrapper several sessions share, a pty and another flavor's session are left as they were (2026-12-11
        // audit, P0 — the gates the plan had and the single-session path did not).
        const { engine, stopped, dshSession, setSpawn } = make()
        setSpawn(() => ({ type: 'success', sessionId: 'spawned' }))
        const terminal = dshSession('force-terminal', { hostPid: 1111, modelCatalogLaunch: false, startedBy: 'terminal' })
        const shared = dshSession('force-shared', { hostPid: 2222, concurrentClients: true })
        const pty = dshSession('force-pty', { hostPid: 3333, startingMode: 'pty' })
        const claude = dshSession('force-claude', { hostPid: 4444, flavor: 'claude' })

        const outcomes = await Promise.all([
            engine.restartSessionNow(terminal.id, 'default', { force: true }),
            engine.restartSessionNow(shared.id, 'default', { force: true }),
            engine.restartSessionNow(pty.id, 'default', { force: true }),
            engine.restartSessionNow(claude.id, 'default', { force: true }),
        ])

        expect(outcomes.every((outcome) => outcome.outcome === 'skipped')).toBe(true)
        expect(outcomes.map((outcome) => outcome.reason)).toEqual([
            'not_runner_started', 'shared_process', 'pty', 'not_dsh',
        ])
        expect(stopped).toEqual([])
    })

    it('leaves a session a person stopped alone, with the force word as without it', async () => {
        // C6, 人工停止优先: the stop the owner asked for is answered by the hand that opens the session again, and
        // a forced restart is not that hand.
        const { engine, internals, stopped, spawns, dshSession } = make()
        const session = dshSession('force-stop-fence', { hostPid: 4242 })
        internals.recovery.cancel(session.id, 'stopped')
        expect(internals.recovery.stopFenced('default', session.id)).toBe(true)

        expect(await engine.restartSessionNow(session.id, 'default', { force: true }))
            .toMatchObject({ outcome: 'skipped', reason: 'user_stopped' })
        expect(stopped).toEqual([])
        expect(spawns).toEqual([])
    })

    it('joins two forced asks into one restart, and keeps the interval after one came off', async () => {
        const { engine, stopped, dshSession, processCame } = make()
        const session = dshSession('force-interval', { hostPid: 4242 })
        let spawned = 0
        ;(engine as unknown as { rpcGateway: { rpcCall: (method: string, params: unknown) => Promise<unknown> } }).rpcGateway.rpcCall = (async (method: string) => {
            if (method !== 'm-work:spawn-happy-session') return { type: 'error', message: method }
            spawned += 1
            await delay(30)
            processCame(session.id, 8889)
            return { type: 'success', sessionId: session.id }
        }) as never

        // Two asks at the same moment: one end, one spawn — the second takes the first's outcome, not a 429.
        const [first, second] = await Promise.all([
            engine.restartSessionNow(session.id, 'default', { force: true }),
            engine.restartSessionNow(session.id, 'default', { force: true }),
        ])
        expect(first.outcome).toBe('restarted')
        expect(second.outcome).toBe('restarted')
        expect(spawned).toBe(1)
        expect(stopped).toEqual([session.id])

        // And the next one waits: the interval between two restarts of one session holds for a forced one too.
        const refused = await engine.restartSessionNow(session.id, 'default', { force: true }).catch((error: unknown) => error)
        expect((refused as { code?: string }).code).toBe('restart_too_soon')
    })

    it('does not answer "restarted" for a process that did not come, with the force word as without it', async () => {
        // The receipt of a forced restart is verified the same way: only a process that came, named by its number
        // or its start marker, is a restart.
        const { engine, dshSession, setSpawn } = make()
        const session = dshSession('force-comes-not-back', { hostPid: 4242 })
        setSpawn(() => ({ type: 'error', message: 'spawn failed' }))

        const outcome = await engine.restartSessionNow(session.id, 'default', { force: true })

        expect(outcome).toMatchObject({ outcome: 'failed', code: 'session_not_resumed', forced: true })
    })

    it('counts a stale job meter neither as work to cut nor as released', async () => {
        // A zombie `running` row never held the session, and a forced restart does not claim to have cut it:
        // `releasedBusy` names nothing. What becomes of the row is what becomes of it on any end of the process —
        // the end-of-process settle writes the meter the supervisor already left (`failed`), the existing behavior
        // of every stop and restart, not something the force word adds (2026-12-11 audit, I-1).
        const { engine, store, dshSession, setSpawn, processCame } = make()
        const session = dshSession('force-zombie-job', { hostPid: 4242 })
        store.sessionJobs.upsert(session.id, 'gone', { label: 'gone', status: 'running' }, Date.now() - 60 * 60_000)
        setSpawn(() => {
            processCame(session.id, 7002)
            return { type: 'success', sessionId: session.id }
        })

        const outcome = await engine.restartSessionNow(session.id, 'default', { force: true })

        expect(outcome).toMatchObject({ outcome: 'restarted' })
        expect(outcome.releasedBusy).toBeUndefined()
        expect(store.sessionJobs.get(session.id, 'gone')?.status).toBe('failed')
    })
})
