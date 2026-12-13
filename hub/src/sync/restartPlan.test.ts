import { describe, expect, it } from 'bun:test'
import {
    DEFAULT_RESTART_MAX,
    planRestartSessions,
    runBuildChanged,
    type MachineView,
    type RestartPlan,
    type RestartPlanInput,
    type RestartPlanOptions,
    type SessionView,
} from './restartPlan'

const NOW = 1_800_000_000_000
const BUILD = 100

/** A session every gate would let through; each test spoils exactly one thing. */
function session(overrides: Partial<SessionView> = {}): SessionView {
    return {
        id: 's1',
        machineId: 'm1',
        flavor: 'dsh',
        active: true,
        activeAt: NOW - 60_000,
        lifecycleState: 'running',
        startedBy: 'runner',
        startingMode: 'remote',
        concurrentClients: false,
        thinking: false,
        pendingRequestCount: 0,
        derivedToolWork: false,
        startedCliMtimeMs: BUILD,
        ...overrides,
    }
}

function machine(overrides: Partial<MachineView> = {}): MachineView {
    return {
        id: 'm1',
        active: true,
        runnerState: { status: 'running' },
        startedCliMtimeMs: BUILD,
        buildAtStart: null,
        installedCliMtimeMs: BUILD,
        ...overrides,
    }
}

type PlanOverrides = Omit<Partial<RestartPlanInput>, 'opts'> & { opts?: Partial<RestartPlanOptions> }

/** The common case: one restartable session on one healthy machine. */
function plan(overrides: PlanOverrides = {}): RestartPlan {
    const sessions = overrides.sessions ?? [session()]
    return planRestartSessions({
        sessions,
        machines: overrides.machines ?? [machine()],
        runningJobs: overrides.runningJobs ?? new Set<string>(),
        staleJobs: overrides.staleJobs ?? new Set<string>(),
        // Every session in a test can be resumed unless the test says otherwise.
        resumeTargets: overrides.resumeTargets ?? new Set(sessions.map((s) => s.id)),
        stopping: overrides.stopping ?? new Set<string>(),
        historyBusy: overrides.historyBusy ?? new Set<string>(),
        gate: overrides.gate ?? { needsByHandPermission: () => false },
        opts: { now: NOW, mode: 'batch', ...overrides.opts },
    })
}

function only(result: RestartPlan) {
    expect(result.decisions).toHaveLength(1)
    return result.decisions[0]
}

function skipReason(result: RestartPlan) {
    const decision = only(result)
    expect(decision.status).toBe('skipped')
    return decision.reason
}

describe('planRestartSessions — the gates, in order', () => {
    it('queues a session that passes every gate', () => {
        const result = plan()
        expect(only(result)).toEqual({ sessionId: 's1', machineId: 'm1', status: 'queued' })
        // `buildAtStart` is the machine's build when this was planned: a run re-reads it before each session.
        expect(result.candidates).toEqual([
            { sessionId: 's1', machineId: 'm1', flavor: 'dsh', startedCliMtimeMs: BUILD, activeAt: NOW - 60_000, buildAtStart: BUILD },
        ])
        expect(result.truncated).toBe(false)
    })

    it('not_running: an inactive row is a ghost, not a process', () => {
        expect(skipReason(plan({ sessions: [session({ active: false })] }))).toBe('not_running')
    })

    it('archived: a row put away is not opened again', () => {
        expect(skipReason(plan({ sessions: [session({ lifecycleState: 'archived' })] }))).toBe('archived')
    })

    it('not_dsh: only dsh sessions are the restart\'s business', () => {
        expect(skipReason(plan({ sessions: [session({ flavor: 'claude' })] }))).toBe('not_dsh')
        expect(skipReason(plan({ sessions: [session({ flavor: null })] }))).toBe('not_dsh')
    })

    it('not_runner_started: a terminal of the user\'s own is not the runner\'s to reopen', () => {
        expect(skipReason(plan({
            sessions: [session({ startedBy: 'terminal', modelCatalogLaunch: false })],
        }))).toBe('not_runner_started')
        // A wrapper of a CLI that knows launch plans counts as runner-started even
        // when the row does not say who started it.
        expect(only(plan({ sessions: [session({ startedBy: undefined, modelCatalogLaunch: true })] })).status)
            .toBe('queued')
    })

    it('pty: an agent terminal the user is typing in is not replaced under their hands', () => {
        expect(skipReason(plan({ sessions: [session({ startingMode: 'pty' })] }))).toBe('pty')
    })

    it('shared_process: more than one client on one CLI socket', () => {
        expect(skipReason(plan({ sessions: [session({ concurrentClients: true })] }))).toBe('shared_process')
    })

    it('no_resume_target: nothing to open the session again from', () => {
        expect(skipReason(plan({ resumeTargets: new Set<string>() }))).toBe('no_resume_target')
    })

    it('stop_in_flight: a stop is already ending this process', () => {
        expect(skipReason(plan({ stopping: new Set(['s1']) }))).toBe('stop_in_flight')
    })

    it('answers the first gate that applies', () => {
        // Not running AND archived AND busy: the row is not a process at all.
        expect(skipReason(plan({
            sessions: [session({ active: false, lifecycleState: 'archived', thinking: true, flavor: 'claude' })],
        }))).toBe('not_running')
        // Archived outranks the busy group, so a caller reading "busy" never sees it.
        expect(skipReason(plan({
            sessions: [session({ lifecycleState: 'archived', thinking: true, startingMode: 'pty' })],
        }))).toBe('archived')
    })
})

describe('planRestartSessions — the busy group', () => {
    it('busy_turn: a turn in progress', () => {
        const result = plan({ sessions: [session({ thinking: true })] })
        expect(only(result)).toEqual({
            sessionId: 's1', machineId: 'm1', status: 'skipped', reason: 'busy_turn',
        })
    })

    it('agent_request_pending: a permission or input prompt is waiting on the operator', () => {
        const result = plan({ sessions: [session({ pendingRequestCount: 2 })] })
        expect(only(result)).toEqual({
            sessionId: 's1', machineId: 'm1', status: 'skipped', reason: 'agent_request_pending',
        })
    })

    it('derived_tool_work: the agent\'s tools left work running under the session', () => {
        expect(skipReason(plan({ sessions: [session({ derivedToolWork: true })] }))).toBe('derived_tool_work')
    })

    it('session_job_running: a background job of the session\'s own is running', () => {
        const result = plan({ runningJobs: new Set(['s1']) })
        expect(only(result)).toEqual({
            sessionId: 's1', machineId: 'm1', status: 'skipped', reason: 'session_job_running',
        })
    })

    it('reports the busiest thing in the order the endpoint would end it', () => {
        // thinking outranks a request, a request outranks a job: the endpoint aborts
        // the turn first and the rest follows.
        const result = plan({
            sessions: [session({ thinking: true, pendingRequestCount: 1, derivedToolWork: true })],
            runningJobs: new Set(['s1']),
            opts: { includeBusy: true },
        })
        expect(only(result).busyBy).toBe('thinking')
    })

    it('includeBusy releases the turn and a waiting request, and nothing that outlives the Abort', () => {
        // One Abort ends a turn; it does not end a background job of the session's own, nor the work an agent's tools
        // left running. Queueing those for the run and skipping them there (which is what the endpoint did) cut the
        // work and restarted nothing (2026-12-11 audit).
        const result = plan({
            sessions: [
                session({ id: 'turn', thinking: true, activeAt: NOW - 3000 }),
                session({ id: 'job', activeAt: NOW - 2000, derivedToolWork: false }),
                session({ id: 'work', activeAt: NOW - 1000, derivedToolWork: true }),
            ],
            runningJobs: new Set(['job']),
            opts: { includeBusy: true },
        })
        expect(result.decisions.map((d) => [d.sessionId, d.status, d.reason])).toEqual([
            ['turn', 'queued', undefined],
            ['job', 'skipped', 'session_job_running'],
            ['work', 'skipped', 'derived_tool_work'],
        ])
        expect(result.candidates.map((c) => c.sessionId)).toEqual(['turn'])
    })

    it('includeBusy lets the busy group through and nothing else', () => {
        const result = plan({
            sessions: [
                session({ id: 's1', thinking: true, activeAt: NOW - 2000 }),
                session({ id: 's2', pendingRequestCount: 1, activeAt: NOW - 1000 }),
                session({ id: 's3', startingMode: 'pty', activeAt: NOW }),
                session({ id: 's4', lifecycleState: 'archived', activeAt: NOW + 1000 }),
            ],
            opts: { includeBusy: true },
        })
        expect(result.decisions.map((d) => [d.sessionId, d.status, d.reason, d.busyBy])).toEqual([
            ['s1', 'queued', undefined, 'thinking'],
            ['s2', 'queued', undefined, 'requests'],
            ['s3', 'skipped', 'pty', undefined],
            ['s4', 'skipped', 'archived', undefined],
        ])
        expect(result.counts).toEqual({
            total: 4, queued: 2, skipped: 2, byReason: { pty: 1, archived: 1 }, staleJobs: 0,
        })
    })
})

describe('planRestartSessions — history work', () => {
    it('history_action_in_flight: a fork, rewind or branch RPC is under way', () => {
        expect(skipReason(plan({ historyBusy: { actions: new Set(['s1']) } }))).toBe('history_action_in_flight')
    })

    it('archived_fork_pending: the source is archived and its replacement has not come up', () => {
        expect(skipReason(plan({ historyBusy: { archivedFork: new Set(['s1']) } }))).toBe('archived_fork_pending')
    })

    it('opencode_rewind_pending: a rewind still has to be applied to the transcript', () => {
        expect(skipReason(plan({ historyBusy: { rewind: new Set(['s1']) } }))).toBe('opencode_rewind_pending')
    })

    it('a bare set says only that something is pending', () => {
        expect(skipReason(plan({ historyBusy: new Set(['s1']) }))).toBe('history_action_in_flight')
        expect(only(plan({ historyBusy: new Set(['other']) })).status).toBe('queued')
    })
})

describe('planRestartSessions — the machine', () => {
    it('machine_offline: no machine row for the session', () => {
        expect(skipReason(plan({ machines: [] }))).toBe('machine_offline')
        expect(skipReason(plan({ sessions: [session({ machineId: null })] }))).toBe('machine_offline')
    })

    it('machine_offline: the machine is not active', () => {
        expect(skipReason(plan({ machines: [machine({ active: false })] }))).toBe('machine_offline')
    })

    it('machine_offline: the runner is not running', () => {
        expect(skipReason(plan({ machines: [machine({ runnerState: { status: 'shutting-down' } })] })))
            .toBe('machine_offline')
        expect(skipReason(plan({ machines: [machine({ runnerState: null })] }))).toBe('machine_offline')
    })
})

describe('planRestartSessions — builds', () => {
    it('runner_not_on_installed_build: a batch waits for the supervisor to restart that runner', () => {
        const machines = [machine({ startedCliMtimeMs: BUILD, installedCliMtimeMs: BUILD + 1 })]
        expect(skipReason(plan({ machines }))).toBe('runner_not_on_installed_build')
    })

    it('a named machine is opened anyway: the user asked for the machine it runs now', () => {
        const machines = [machine({ startedCliMtimeMs: BUILD, installedCliMtimeMs: BUILD + 1 })]
        expect(only(plan({ machines, opts: { mode: 'single' } })).status).toBe('queued')
    })

    it('a session of an earlier build than its runner is the case a restart is for: it is queued, not skipped', () => {
        // The whole point of the button: after a runner upgrade every session still on the old build is opened again.
        expect(only(plan({ sessions: [session({ startedCliMtimeMs: BUILD - 1 })] })).status).toBe('queued')
        // A session that cannot say its build is one of a wrapper from before the field: also of an earlier build.
        expect(only(plan({ sessions: [session({ startedCliMtimeMs: undefined })] })).status).toBe('queued')
    })

    it('carries the build it planned on, so that a run can tell a machine that changed under it', () => {
        // The gate is not in the table: nothing in one plan can be newer than itself, and comparing a *session's* build
        // with the machine's made the plan skip exactly the sessions a restart is for (2026-12-11 audit). What the plan
        // does carry is the machine's build at this moment; `executeRestartRun` reads it again before each session and
        // answers `runner_build_changed` for one that moved.
        const result = plan({ sessions: [session({ startedCliMtimeMs: BUILD - 1 })] })
        expect(only(result).status).toBe('queued')
        expect(result.candidates[0]?.buildAtStart).toBe(BUILD)
        // A machine that says nothing of its build leaves the run nothing to compare: no field, no skip.
        const silent = plan({ machines: [machine({ startedCliMtimeMs: null, installedCliMtimeMs: null })] })
        expect(silent.candidates[0]?.buildAtStart).toBeUndefined()
    })
})

describe('runBuildChanged', () => {
    it('is true only for a candidate that planned on a build the runner no longer runs', () => {
        expect(runBuildChanged({ buildAtStart: 200 }, 201)).toBe(true)
        expect(runBuildChanged({ buildAtStart: 200 }, 200)).toBe(false)
        // A machine that could not say its build when the plan was made: there is nothing to compare with.
        expect(runBuildChanged({}, 201)).toBe(false)
        // A runner that cannot say its build now: a missing answer does not stop the run.
        expect(runBuildChanged({ buildAtStart: 200 }, undefined)).toBe(false)
    })
})

describe('planRestartSessions — permission', () => {
    it('permission_needed: a process here can hang on a dialog nobody answers', () => {
        const asked: string[] = []
        const result = plan({
            gate: { needsByHandPermission: (id) => { asked.push(id); return true } },
        })
        expect(skipReason(result)).toBe('permission_needed')
        expect(asked).toEqual(['s1'])
    })

    it('does not ask the gate about a session it has already skipped', () => {
        const asked: string[] = []
        plan({
            sessions: [session({ active: false })],
            gate: { needsByHandPermission: (id) => { asked.push(id); return true } },
        })
        expect(asked).toEqual([])
    })
})

describe('planRestartSessions — order', () => {
    it('orders by machine, then by the longest idle, then by id', () => {
        const result = plan({
            sessions: [
                session({ id: 'm2-late', machineId: 'm2', activeAt: NOW - 1 }),
                session({ id: 'm1-now', activeAt: NOW - 1 }),
                session({ id: 'm1-old', activeAt: NOW - 5000 }),
                session({ id: 'm1-none', activeAt: undefined }),
                session({ id: 'm1-tie-b', activeAt: NOW - 5000 }),
                session({ id: 'm1-tie-a', activeAt: NOW - 5000 }),
            ],
            machines: [machine(), machine({ id: 'm2' })],
        })
        expect(result.decisions.map((d) => d.sessionId)).toEqual([
            'm1-none', 'm1-old', 'm1-tie-a', 'm1-tie-b', 'm1-now', 'm2-late',
        ])
        // The same order, queued or skipped alike.
        expect(result.candidates.map((c) => c.sessionId)).toEqual([
            'm1-none', 'm1-old', 'm1-tie-a', 'm1-tie-b', 'm1-now', 'm2-late',
        ])
    })

    it('reads a future activeAt as now, so one plan keeps the next one\'s order', () => {
        const result = plan({
            sessions: [
                session({ id: 'future', activeAt: NOW + 10_000 }),
                session({ id: 'now', activeAt: NOW }),
                session({ id: 'past', activeAt: NOW - 10_000 }),
            ],
        })
        // Clamped to NOW, "future" ties with "now" and the id decides: unclamped it
        // would sort last, and a client an hour ahead would reorder the whole plan.
        expect(result.decisions.map((d) => d.sessionId)).toEqual(['past', 'future', 'now'])
    })

    it('leaves the caller\'s arrays alone', () => {
        const sessions = [session({ id: 'b' }), session({ id: 'a' })]
        const plan = () => planRestartSessions({
            sessions,
            machines: [machine()],
            runningJobs: new Set<string>(),
            staleJobs: new Set<string>(),
            resumeTargets: new Set(['a', 'b']),
            stopping: new Set<string>(),
            historyBusy: new Set<string>(),
            gate: { needsByHandPermission: () => false },
            opts: { now: NOW, mode: 'batch' },
        })
        plan()
        expect(sessions.map((s) => s.id)).toEqual(['b', 'a'])
    })
})

describe('planRestartSessions — the cap', () => {
    it('keeps the first max in candidates and reports the rest as over_cap', () => {
        // Longest idle first: a is the oldest, c the newest.
        const sessions = ['c', 'b', 'a'].map((id, index) => session({ id, activeAt: NOW - index }))
        const result = plan({ sessions, opts: { max: 2 } })
        expect(result.candidates.map((c) => c.sessionId)).toEqual(['a', 'b'])
        expect(result.decisions.map((d) => [d.sessionId, d.status, d.reason])).toEqual([
            ['a', 'queued', undefined],
            ['b', 'queued', undefined],
            ['c', 'skipped', 'over_cap'],
        ])
        expect(result.truncated).toBe(true)
        expect(result.counts).toEqual({
            total: 3, queued: 2, skipped: 1, byReason: { over_cap: 1 }, staleJobs: 0,
        })
    })

    it('counts add up to the rows handed in, skips included', () => {
        const sessions = [
            session({ id: 's1', activeAt: NOW - 4 }),
            session({ id: 's2', lifecycleState: 'archived', activeAt: NOW - 3 }),
            session({ id: 's3', thinking: true, activeAt: NOW - 2 }),
            session({ id: 's4', activeAt: NOW - 1 }),
        ]
        const result = plan({ sessions, opts: { max: 1 } })
        expect(result.counts.total).toBe(4)
        expect(result.counts.queued + result.counts.skipped).toBe(result.counts.total)
        expect(result.counts.queued).toBe(result.candidates.length)
        const byReasonTotal = Object.values(result.counts.byReason).reduce((sum, n) => sum + n, 0)
        expect(byReasonTotal).toBe(result.counts.skipped)
        expect(result.counts.byReason).toEqual({ archived: 1, busy_turn: 1, over_cap: 1 })
        expect(result.truncated).toBe(true)
    })

    it('caps at 200 by default', () => {
        const sessions = Array.from({ length: DEFAULT_RESTART_MAX + 5 }, (_, index) => session({
            id: `s${String(index).padStart(3, '0')}`,
            activeAt: NOW - index,
        }))
        const result = plan({ sessions })
        expect(DEFAULT_RESTART_MAX).toBe(200)
        expect(result.candidates).toHaveLength(DEFAULT_RESTART_MAX)
        expect(result.decisions).toHaveLength(DEFAULT_RESTART_MAX + 5)
        expect(result.counts.byReason).toEqual({ over_cap: 5 })
        expect(result.truncated).toBe(true)
    })

    it('is not truncated when everything fits', () => {
        const result = plan({ sessions: [session({ id: 'a' }), session({ id: 'b' })], opts: { max: 2 } })
        expect(result.truncated).toBe(false)
        expect(result.counts.byReason).toEqual({})
    })
})

describe('planRestartSessions — requested machines', () => {
    it('says nothing at all about a machine it was not asked about', () => {
        const result = plan({
            sessions: [session({ id: 'a' }), session({ id: 'b', machineId: 'm2' })],
            machines: [machine(), machine({ id: 'm2' })],
            opts: { mode: 'single', requestedMachineIds: new Set(['m1']) },
        })
        expect(result.decisions.map((d) => d.sessionId)).toEqual(['a'])
        expect(result.counts.total).toBe(1)
    })
})

describe('planRestartSessions — determinism', () => {
    it('same input, same plan', () => {
        const sessions = [
            session({ id: 's1' }),
            session({ id: 's2', thinking: true }),
            session({ id: 's3', machineId: 'm2', lifecycleState: 'archived' }),
        ]
        const machines = [machine(), machine({ id: 'm2', active: false })]
        const build = () => planRestartSessions({
            sessions,
            machines,
            runningJobs: new Set(['s1']),
            staleJobs: new Set<string>(),
            resumeTargets: new Set(['s1', 's2']),
            stopping: new Set(['s2']),
            historyBusy: { actions: new Set(['s3']) },
            gate: { needsByHandPermission: () => false },
            opts: { now: NOW, mode: 'batch', max: 1 },
        })
        expect(build()).toEqual(build())
        // Nothing here reads a clock or a random source: a whole plan is the input.
        expect(JSON.stringify(build())).toBe(JSON.stringify(build()))
    })
})

describe('planRestartSessions — the meter a queued session keeps', () => {
    it('says only that there is one when the caller gave ids', () => {
        const decision = only(plan({ staleJobs: new Set(['s1']) }))
        expect(decision.status).toBe('queued')
        expect(decision.jobStale).toBe(true)
        // Nothing to name, so nothing is named: the old shape, byte for byte.
        expect(decision.staleJob).toBeUndefined()
    })

    it('carries the row itself when the caller gave the rows: what clearing it takes', () => {
        // The confirmation box offers "clear this meter" per row, and the clear endpoint names exactly these
        // three (`POST /sessions/:id/jobs/:key/clear-stale`). A count of 1 was all the page had (2026-12-11 audit, I-4).
        const result = plan({
            staleJobs: new Map([['s1', { jobKey: 'r11s-hub', runId: 'run-7', startedAt: 1_000, heartbeatAt: 2_000 }]]),
        })
        const decision = only(result)
        expect(decision).toMatchObject({
            status: 'queued',
            jobStale: true,
            staleJob: { jobKey: 'r11s-hub', runId: 'run-7', startedAt: 1_000, heartbeatAt: 2_000 },
        })
        expect(result.counts.staleJobs).toBe(1)
    })

    it('leaves a row without a run generation without one, and a clean session with neither field', () => {
        const result = plan({
            sessions: [session({ id: 's1' }), session({ id: 's2', activeAt: NOW - 30_000 })],
            staleJobs: new Map([['s1', { jobKey: 'adhoc', startedAt: 1_000, heartbeatAt: 2_000 }]]),
        })
        const withMeter = result.decisions.find((decision) => decision.sessionId === 's1')
        const clean = result.decisions.find((decision) => decision.sessionId === 's2')
        expect(withMeter).toMatchObject({ status: 'queued', staleJob: { jobKey: 'adhoc' } })
        expect(withMeter?.staleJob).not.toHaveProperty('runId')
        expect(clean).toMatchObject({ status: 'queued' })
        expect(clean).not.toHaveProperty('jobStale')
        expect(clean).not.toHaveProperty('staleJob')
    })

    it('says nothing about a meter on a session it leaves alone', () => {
        // The row is the plan's note on a queued session, not a second reason to hold it back: a skipped session's
        // verdict is its reason alone.
        const decision = only(plan({
            sessions: [session({ id: 's1', thinking: true })],
            staleJobs: new Map([['s1', { jobKey: 'zombie', startedAt: 1_000, heartbeatAt: 2_000 }]]),
        }))
        expect(decision).toMatchObject({ status: 'skipped', reason: 'busy_turn' })
        expect(decision).not.toHaveProperty('jobStale')
        expect(decision).not.toHaveProperty('staleJob')
    })
})

/**
 * What a plan costs, counted rather than timed.
 *
 * The hub plans every session it holds on its one thread: the plan itself, then the confirmation box, then the run
 * that reads its own plan again. A gate that rebuilds something per session turns that into O(n²) — the shape the
 * permission index had before it was hoisted once per plan (2026-12-11 audit, R2-04) — and no wall-clock assertion
 * catches it on a machine whose load nobody controls. So the instruments here are the questions the plan asks: a set
 * that counts `has`, a map that counts `get`, and a gate that counts its own calls. What is pinned is the shape of the
 * growth (ten times the sessions is ten times the questions, not a hundred) and a hard per-session ceiling, never a
 * duration.
 */
function countedSet(ids: string[] = []) {
    const values = new Set(ids)
    let asked = 0
    const set = {
        get size() { return values.size },
        has(value: string) {
            asked += 1
            return values.has(value)
        },
        keys: () => values.keys(),
        values: () => values.values(),
        entries: () => values.entries(),
        forEach: (callback: (value: string, key: string, source: Set<string>) => void) => values.forEach(callback),
        [Symbol.iterator]: () => values[Symbol.iterator](),
    }
    return { set: set as unknown as ReadonlySet<string>, asked: () => asked }
}

/** The same, for `staleJobs` handed in as rows: the plan reads those with `get`. */
function countedMap(entries: Array<[string, { jobKey: string; runId?: string; startedAt: number; heartbeatAt: number }]>) {
    const values = new Map(entries)
    let asked = 0
    const map = {
        get size() { return values.size },
        get(key: string) {
            asked += 1
            return values.get(key)
        },
        has: (key: string) => values.has(key),
        keys: () => values.keys(),
        values: () => values.values(),
        entries: () => values.entries(),
        forEach: (callback: (value: unknown, key: string, source: Map<string, unknown>) => void) => values.forEach(callback),
        [Symbol.iterator]: () => values[Symbol.iterator](),
    }
    return { map: map as unknown as ReadonlyMap<string, { jobKey: string; runId?: string; startedAt: number; heartbeatAt: number }>, asked: () => asked }
}

/** One plan over `size` plain sessions on one healthy machine, with every question counted. */
function measuredPlan(size: number) {
    const ids = Array.from({ length: size }, (_, index) => `s${String(index).padStart(4, '0')}`)
    const sessions = ids.map((id, index) => session({ id, activeAt: NOW - index }))
    const runningJobs = countedSet()
    const staleJobs = countedSet()
    const resumeTargets = countedSet(ids)
    const stopping = countedSet()
    const historyBusy = countedSet()
    const asked: string[] = []
    const result = planRestartSessions({
        sessions,
        machines: [machine()],
        runningJobs: runningJobs.set,
        staleJobs: staleJobs.set,
        resumeTargets: resumeTargets.set,
        stopping: stopping.set,
        historyBusy: historyBusy.set,
        gate: {
            needsByHandPermission: (sessionId) => {
                asked.push(sessionId)
                return false
            },
        },
        // The cap is a different gate's business and is counted elsewhere: here every
        // session is planned, so the cost is the whole list's.
        opts: { now: NOW, mode: 'batch', max: size },
    })
    const questions = runningJobs.asked() + staleJobs.asked() + resumeTargets.asked() + stopping.asked() + historyBusy.asked()
    return { result, asked, questions, gateCalls: asked.length }
}

describe('planRestartSessions — what a plan costs', () => {
    it('asks the gate once per session and never twice about the same one', () => {
        const large = measuredPlan(500)
        expect(large.result.decisions).toHaveLength(500)
        expect(large.result.counts.byReason).toEqual({})
        // A session asked about twice is what O(n²) looks like from the outside.
        expect(new Set(large.asked).size).toBe(large.asked.length)
        expect(large.gateCalls).toBe(500)
        expect(large.result.counts.queued).toBe(large.result.candidates.length)
        expect(large.result.candidates).toHaveLength(500)
    })

    it('grows with the sessions, not with their square', () => {
        const small = measuredPlan(50)
        const large = measuredPlan(500)
        // Ten times the sessions, at most ten times the questions: a gate rebuilt per
        // session would make this a hundred. The bound is a ratio, so the machine's speed
        // is not part of the answer.
        expect(large.questions).toBeLessThanOrEqual(small.questions * 10)
        expect(large.gateCalls).toBeLessThanOrEqual(small.gateCalls * 10)
        // And a ceiling on what one session may cost, so a gate added per session is
        // visible even when the ratio still looks linear.
        expect(large.questions / large.gateCalls).toBeLessThanOrEqual(6)
        expect(small.questions / small.gateCalls).toBe(large.questions / large.gateCalls)
    })

    it('reads the meter rows once per session, however many carry one', () => {
        const size = 400
        const ids = Array.from({ length: size }, (_, index) => `s${String(index).padStart(4, '0')}`)
        // Half of them keep a zombie row: the map is read for their sake, and read once.
        const meters = countedMap(ids.slice(0, size / 2).map((id) => [id, { jobKey: 'zombie', startedAt: 1_000, heartbeatAt: 2_000 }]))
        const result = planRestartSessions({
            sessions: ids.map((id, index) => session({ id, activeAt: NOW - index })),
            machines: [machine()],
            runningJobs: new Set<string>(),
            staleJobs: meters.map,
            resumeTargets: new Set(ids),
            stopping: new Set<string>(),
            historyBusy: new Set<string>(),
            gate: { needsByHandPermission: () => false },
            opts: { now: NOW, mode: 'batch', max: size },
        })
        expect(result.counts.staleJobs).toBe(size / 2)
        expect(meters.asked()).toBeLessThanOrEqual(size)
        expect(result.decisions.filter((decision) => decision.staleJob !== undefined)).toHaveLength(size / 2)
    })
})
