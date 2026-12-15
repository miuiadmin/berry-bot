/**
 * Which sessions a restart would open again, and why the rest are left alone
 * (2026-12-10, "restart all sessions").
 *
 * A decision table, not an action: the hub asks this module what it would do
 * and does it elsewhere. The list the user reads and the endpoint that acts on
 * it are then the same verdict, which is the one thing this shape buys — a list
 * that promises a restart the endpoint later refuses is what the same-predicate
 * rule in `syncEngine.dshProcessMayBeEndedNow` exists to prevent.
 *
 * Nothing here reads the clock, the store, or a random source: `now` comes in
 * with the options, so the same input yields the same plan and a test can pin a
 * moment. `syncEngine` builds these views and calls this, so the types are
 * declared here rather than imported from it — the import would be a cycle.
 */

/** Why a session a restart would otherwise open is left as it is. */
export type RestartSkipReason =
    | 'not_running'
    | 'archived'
    | 'not_dsh'
    | 'not_runner_started'
    | 'pty'
    | 'shared_process'
    | 'no_resume_target'
    | 'busy_turn'
    | 'agent_request_pending'
    | 'derived_tool_work'
    | 'session_job_running'
    | 'history_action_in_flight'
    | 'archived_fork_pending'
    | 'opencode_rewind_pending'
    | 'stop_in_flight'
    | 'machine_offline'
    | 'runner_not_on_installed_build'
    | 'runner_build_changed'
    | 'permission_needed'
    | 'over_cap'
    /**
     * A row of a run that was never started: the run was cancelled or ran out
     * of time while the session was still queued. Carried on a run's result,
     * never on a plan's decision — a plan is made before anything is waited for.
     */
    | 'run_cancelled'
    | 'run_timed_out'
    /** Refused because the same session was restarted a moment ago: a run says so as a skip, not as a failure. */
    | 'restart_too_soon'

/**
 * A session as the plan reads it: the fields the gates look at, nothing else.
 * A field the hub does not know is left undefined, which every gate reads as
 * "not this one" — the same meaning an absent metadata key has in the cache.
 */
export interface SessionView {
    id: string
    /** Machine whose runner owns the session's process. */
    machineId?: string | null
    flavor?: string | null
    /** The CLI socket is reachable; an inactive row is a ghost, not a process. */
    active?: boolean
    /** Last time the session said anything; orders candidates on one machine. */
    activeAt?: number
    lifecycleState?: string | null
    /** Who started the process: a runner can open it again, a terminal cannot. */
    startedBy?: 'runner' | 'terminal' | null
    /** A wrapper that takes the hub's launch plan counts as runner-started. */
    modelCatalogLaunch?: boolean
    startingMode?: string | null
    /** More than one client is attached to the same CLI socket. */
    concurrentClients?: boolean
    thinking?: boolean
    /** `agentState.requests`: permission / input prompts waiting on the operator. */
    pendingRequestCount?: number
    /** Work the agent's tools left running under the session (`Session.derivedToolWork`). */
    derivedToolWork?: boolean
    /** Build the session's process booted from (metadata `startedCliMtimeMs`). */
    startedCliMtimeMs?: number | null
}

/** A machine as the plan reads it. */
export interface MachineView {
    id: string
    active?: boolean
    runnerState?: { status: string } | null
    /** Build the machine's runner itself started from (`startedCliMtimeMs`) — the build a restart opens now. */
    startedCliMtimeMs?: number | null
    /**
     * The build the runner had when a plan was made. Not a gate here: nothing in
     * a single plan can be newer than itself. A run re-reads the machine before
     * each session and skips one that changed (see `RestartCandidate.buildAtStart`).
     */
    buildAtStart?: number | null
    /** Build installed on the machine now (`installedCliMtimeMs`). */
    installedCliMtimeMs?: number | null
}

export interface RestartCandidate {
    sessionId: string
    machineId: string
    flavor: string
    startedCliMtimeMs?: number
    activeAt?: number
    /** The build the machine's runner was of when this was planned: a run re-reads it and skips a machine that changed. */
    buildAtStart?: number
}

/** What a queued session was in the middle of, for a caller that ends it itself first. */
export type RestartBusyBy = 'thinking' | 'requests' | 'derived_tool_work' | 'session_job'

/**
 * The `session_jobs` row a session keeps after its restart: a meter written
 * `running` by a supervisor that is gone (no heartbeat inside
 * `ATTACHED_JOB_STALE_MS`). Carried on the decision of a queued session when the
 * caller handed the plan the rows themselves, because clearing that one meter is
 * the operator's decision and needs the three fields the clear endpoint names
 * (`POST /sessions/:id/jobs/:key/clear-stale` takes `runId`, `startedAt` and
 * `heartbeatAt`, and refuses a row that changed since they were read).
 *
 * 2026-12-11 audit, I-4: a page that said "N sessions keep a meter that says
 * running" had no way to offer the one action that fixes each of them.
 */
export interface StaleJobMeter {
    /** `session_jobs.key` of the row — the last segment of the clear's path. */
    jobKey: string
    /**
     * The run generation the row belongs to. Optional because a row written
     * without one has none; the clear then names none either, and a row that has
     * one is only cleared by a caller that names it (a reused key is not a
     * reason to delete another run's meter).
     */
    runId?: string
    startedAt: number
    heartbeatAt: number
}

export interface RestartDecision {
    sessionId: string
    machineId: string
    status: 'queued' | 'skipped'
    reason?: RestartSkipReason
    busyBy?: RestartBusyBy
    /**
     * A `session_jobs` row of this session says `running` while its supervisor
     * stopped reporting: nothing is under way, so it does not hold the restart
     * back — but the meter is not something a restart clears either, and a
     * session queued here is one whose row will still say `running` afterwards
     * (2026-12-11 audit, I-4).
     *
     * Not a `busyBy` and not a skip reason: `RestartBusyBy` is the group a
     * restart releases, and a zombie row is neither released nor in the way.
     */
    jobStale?: true
    /**
     * The row itself, when the caller gave the plan the rows and not only their
     * session ids: the key and the generation an operator needs to clear this one
     * meter (`StaleJobMeter`). Present exactly when `jobStale` is — a session with
     * no stale row carries neither.
     */
    staleJob?: StaleJobMeter
}

export interface RestartPlan {
    /** The first `max` queued sessions, in the order they would be opened. */
    candidates: RestartCandidate[]
    /** Every session the plan looked at, in the same order, queued or skipped. */
    decisions: RestartDecision[]
    counts: {
        total: number
        queued: number
        skipped: number
        byReason: Record<string, number>
        /**
         * Of `queued`, how many carry a `running` job row whose supervisor is
         * gone (`jobStale`). Said as its own count because there is no reason
         * to file it under: the session is restarted, and the meter still says
         * `running` after it — a page that promised a clean sheet would be
         * wrong about exactly these. Which rows they are, and what clearing one
         * needs, is on the decisions (`staleJob`).
         */
        staleJobs: number
    }
    /** Some queued session fell past `max`; `decisions` still carries it, as `over_cap`. */
    truncated: boolean
}

/**
 * History work a restart would cut: a fork/rewind/branch RPC in flight, an
 * archived source whose replacement has not come up, an OpenCode rewind still
 * waiting to be applied. Kept as three sets so the plan can say which one it
 * was — the three need different waiting, and one shared set would report all
 * three as the same reason.
 */
export interface HistoryBusyView {
    actions?: ReadonlySet<string>
    archivedFork?: ReadonlySet<string>
    rewind?: ReadonlySet<string>
}

export interface RestartPlanOptions {
    now: number
    /** `single` is a machine the user named; `batch` is the hub-wide sweep. */
    mode: 'single' | 'batch'
    /** Queue cap; sessions past it are still decided, as `over_cap`. Defaults to 200. */
    max?: number
    /**
     * Let the group a turn's end releases through — `thinking` and `requests`,
     * which one Abort ends. For the single-session endpoint and the confirmation
     * box, which end the turn themselves before asking. Work that outlives the
     * Abort (`derived_tool_work`, a background `session_job`) is not released:
     * `busyBy` stays on the decision so the caller can say what it had to end.
     *
     * The single-session endpoint has one more word the plan does not: `force`
     * (`POST /sessions/:id/restart`, `syncEngine.restartSessionNow`), the
     * caller's double-confirmed release of the whole busy group for that one
     * session. It is deliberately not a mode here — a batch has no one to
     * confirm each session's cut — so a plan never forces, and the list keeps
     * saying what a batch would leave alone.
     */
    includeBusy?: boolean
    /** Only these machines. A session elsewhere yields no decision at all. */
    requestedMachineIds?: ReadonlySet<string>
}

export interface RestartPlanInput {
    sessions: ReadonlyArray<SessionView>
    machines: ReadonlyArray<MachineView>
    /**
     * Sessions with a *live* `session_jobs` row running (heartbeat inside
     * `ATTACHED_JOB_STALE_MS`): a restart would kill it. A zombie `running` row
     * is not one — see `getPrimaryLiveRunningBySessionIds`.
     */
    runningJobs: ReadonlySet<string>
    /**
     * Sessions whose `session_jobs` row says `running` while its heartbeat has
     * stopped (`getPrimaryRunningJobsBySessionIds` minus `runningJobs`): not work
     * a restart would cut, but not nothing either — the meter outlives the
     * restart (2026-12-11 audit, I-4). A plain set of ids says only *that* there
     * is such a row; a map of the rows themselves says which one, so the
     * decision can carry what clearing it takes (`StaleJobMeter`).
     */
    staleJobs: ReadonlySet<string> | ReadonlyMap<string, StaleJobMeter>
    /** Sessions a runner can open again from their transcript. */
    resumeTargets: ReadonlySet<string>
    /** Sessions a stop is under way for ("being ended", not "ended"). */
    stopping: ReadonlySet<string>
    historyBusy: ReadonlySet<string> | HistoryBusyView
    gate: { needsByHandPermission(sessionId: string): boolean }
    opts: RestartPlanOptions
}

export const DEFAULT_RESTART_MAX = 200

const BUSY_REASON: Record<RestartBusyBy, RestartSkipReason> = {
    thinking: 'busy_turn',
    requests: 'agent_request_pending',
    derived_tool_work: 'derived_tool_work',
    session_job: 'session_job_running',
}

interface PlanContext {
    machines: ReadonlyMap<string, MachineView>
    runningJobs: ReadonlySet<string>
    staleJobs: ReadonlySet<string> | ReadonlyMap<string, StaleJobMeter>
    resumeTargets: ReadonlySet<string>
    stopping: ReadonlySet<string>
    historyBusy: ReadonlySet<string> | HistoryBusyView
    gate: RestartPlanInput['gate']
    opts: RestartPlanOptions
}

function numberOrNull(value: number | null | undefined): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * A session's stale meter, as the caller handed it in: a plain set says only that
 * there is one, a map also says which row it is. A `Map` has `has` as well, so
 * `isSessionSet` cannot tell the two apart — `get` can, since a `Set` has none.
 */
function staleJobOf(
    staleJobs: ReadonlySet<string> | ReadonlyMap<string, StaleJobMeter>,
    sessionId: string
): { stale: boolean; meter?: StaleJobMeter } {
    const meters = staleJobs as ReadonlyMap<string, StaleJobMeter>
    if (typeof meters.get === 'function') {
        const meter = meters.get(sessionId)
        return meter === undefined ? { stale: false } : { stale: true, meter }
    }
    return { stale: (staleJobs as ReadonlySet<string>).has(sessionId) }
}

function isSessionSet(
    value: ReadonlySet<string> | HistoryBusyView
): value is ReadonlySet<string> {
    return typeof (value as ReadonlySet<string>).has === 'function'
}

function historyBusyReason(
    historyBusy: ReadonlySet<string> | HistoryBusyView,
    sessionId: string
): RestartSkipReason | null {
    // A bare set says only that something is pending: report the broadest of the
    // three it can stand for, since the plan must not claim which one.
    if (isSessionSet(historyBusy)) {
        return historyBusy.has(sessionId) ? 'history_action_in_flight' : null
    }
    if (historyBusy.actions?.has(sessionId) === true) return 'history_action_in_flight'
    if (historyBusy.archivedFork?.has(sessionId) === true) return 'archived_fork_pending'
    if (historyBusy.rewind?.has(sessionId) === true) return 'opencode_rewind_pending'
    return null
}

/**
 * The busy group a restart releases when the caller takes the interruption. It
 * is the group the endpoint can actually end: one Abort ends a turn, and a
 * request is answered by the turn's end. A background job of the session's own
 * and work its tools left running outlive the Abort — the case a restart would
 * cut in half — so `includeBusy` does not release those, and the plan says so
 * instead of queueing a session the run then skips (2026-12-11 audit).
 */
function releasedByIncludeBusy(busyBy: RestartBusyBy): boolean {
    return busyBy === 'thinking' || busyBy === 'requests'
}

function busyByOf(session: SessionView, runningJobs: ReadonlySet<string>): RestartBusyBy | null {
    if (session.thinking === true) return 'thinking'
    if ((session.pendingRequestCount ?? 0) > 0) return 'requests'
    if (session.derivedToolWork === true) return 'derived_tool_work'
    if (runningJobs.has(session.id)) return 'session_job'
    return null
}

/**
 * The gates, in the order they are asked. The order is the answer to "why not"
 * when more than one applies: the first is the one a caller can act on — a row
 * that is not running at all is not also "busy".
 */
function verdictOf(
    session: SessionView,
    ctx: PlanContext
): { reason?: RestartSkipReason; busyBy?: RestartBusyBy; jobStale?: true; staleJob?: StaleJobMeter } {
    if (session.active !== true) return { reason: 'not_running' }
    if (session.lifecycleState === 'archived') return { reason: 'archived' }
    if (session.flavor !== 'dsh') return { reason: 'not_dsh' }
    // A process the user started from their own terminal is not the runner's to
    // open again; a wrapper of a CLI that knows launch plans was started by one.
    if (session.startedBy !== 'runner' && session.modelCatalogLaunch !== true) return { reason: 'not_runner_started' }
    if (session.startingMode === 'pty') return { reason: 'pty' }
    if (session.concurrentClients === true) return { reason: 'shared_process' }
    if (!ctx.resumeTargets.has(session.id)) return { reason: 'no_resume_target' }
    if (ctx.stopping.has(session.id)) return { reason: 'stop_in_flight' }

    const busyBy = busyByOf(session, ctx.runningJobs)
    if (busyBy !== null && !(ctx.opts.includeBusy === true && releasedByIncludeBusy(busyBy))) {
        return { reason: BUSY_REASON[busyBy], busyBy }
    }

    // History work is not the endpoint's to abort the way a turn is: a fork or a
    // rewind interrupted here leaves a transcript that does not match its intent.
    const historyReason = historyBusyReason(ctx.historyBusy, session.id)
    if (historyReason !== null) return { reason: historyReason }

    const machine = ctx.machines.get(session.machineId ?? '')
    // A runner that is not up cannot open anything, however healthy the row is.
    if (!machine || machine.active !== true || machine.runnerState?.status !== 'running') {
        return { reason: 'machine_offline' }
    }
    const installed = numberOrNull(machine.installedCliMtimeMs)
    const runnerBuild = numberOrNull(machine.startedCliMtimeMs)
    // A batch opens what the runner runs now. A runner that has not taken the
    // build on disk yet would open the same old build again, so the plan leaves
    // those sessions to the sweep once the supervisor has restarted that runner.
    if (ctx.opts.mode === 'batch' && installed !== null && runnerBuild !== null && installed !== runnerBuild) {
        return { reason: 'runner_not_on_installed_build' }
    }
    // macOS asks of each code identity, once, before its first process touches
    // one of the user's folders: a process started on such a machine can hang on
    // a dialog nobody is there to answer, with every other process waiting behind it.
    if (ctx.gate.needsByHandPermission(session.id)) return { reason: 'permission_needed' }

    // Queued — with a meter that will still say `running` after the restart. Said
    // beside the verdict rather than as one, because nothing here would be
    // released by taking the interruption (2026-12-11 audit, I-4). The row itself
    // rides along when the caller gave the rows and not only their ids: clearing
    // that one meter is an operator's decision, and it needs the key and the run.
    const stale = staleJobOf(ctx.staleJobs, session.id)
    const jobStale = stale.stale
        ? { jobStale: true as const, ...(stale.meter === undefined ? {} : { staleJob: stale.meter }) }
        : {}
    return busyBy === null ? jobStale : { busyBy, ...jobStale }
}

function sortActiveAt(session: SessionView, now: number): number {
    const at = numberOrNull(session.activeAt)
    if (at === null) return 0
    // A client's clock can run ahead of the hub's. Clamping keeps this plan in
    // the same order as the next one, and keeps `now` the only clock read here.
    return at > now ? now : at
}

/** Machine, then longest-idle first, then id: a stable order over the same rows. */
function compareSessions(a: SessionView, b: SessionView, now: number): number {
    const aMachine = a.machineId ?? ''
    const bMachine = b.machineId ?? ''
    if (aMachine !== bMachine) return aMachine < bMachine ? -1 : 1
    const aAt = sortActiveAt(a, now)
    const bAt = sortActiveAt(b, now)
    if (aAt !== bAt) return aAt - bAt
    if (a.id === b.id) return 0
    return a.id < b.id ? -1 : 1
}

function resolveMax(max: number | undefined): number {
    if (max === undefined || !Number.isFinite(max) || max < 0) return DEFAULT_RESTART_MAX
    return Math.floor(max)
}

export function planRestartSessions(input: RestartPlanInput): RestartPlan {
    const { opts } = input
    const machines = new Map<string, MachineView>()
    for (const machine of input.machines) machines.set(machine.id, machine)
    const ctx: PlanContext = {
        machines,
        runningJobs: input.runningJobs,
        staleJobs: input.staleJobs,
        resumeTargets: input.resumeTargets,
        stopping: input.stopping,
        historyBusy: input.historyBusy,
        gate: input.gate,
        opts,
    }

    const requested = opts.requestedMachineIds
    const sessions = input.sessions
        // A machine the user did not name is out of this request altogether: a
        // decision for it would read as "considered and skipped".
        .filter((session) => requested === undefined || requested.has(session.machineId ?? ''))
        .sort((a, b) => compareSessions(a, b, opts.now))

    const max = resolveMax(opts.max)
    const candidates: RestartCandidate[] = []
    const decisions: RestartDecision[] = []
    const byReason: Record<string, number> = {}
    let queued = 0
    let skipped = 0
    let staleJobs = 0
    let truncated = false

    for (const session of sessions) {
        const verdict = verdictOf(session, ctx)
        const machineId = session.machineId ?? ''

        if (verdict.reason === undefined && queued >= max) {
            // The cap is on what one request may queue, not on what the list
            // says: a session past it is still reported, so the counts add up to
            // the number of rows the caller handed in.
            truncated = true
            skipped += 1
            byReason.over_cap = (byReason.over_cap ?? 0) + 1
            decisions.push({ sessionId: session.id, machineId, status: 'skipped', reason: 'over_cap' })
            continue
        }

        if (verdict.reason !== undefined) {
            skipped += 1
            byReason[verdict.reason] = (byReason[verdict.reason] ?? 0) + 1
            decisions.push({ sessionId: session.id, machineId, status: 'skipped', reason: verdict.reason })
            continue
        }

        queued += 1
        const decision: RestartDecision = { sessionId: session.id, machineId, status: 'queued' }
        if (verdict.busyBy !== undefined) decision.busyBy = verdict.busyBy
        if (verdict.jobStale === true) {
            decision.jobStale = true
            if (verdict.staleJob !== undefined) decision.staleJob = verdict.staleJob
            staleJobs += 1
        }
        decisions.push(decision)

        const candidate: RestartCandidate = { sessionId: session.id, machineId, flavor: session.flavor ?? '' }
        const startedCliMtimeMs = numberOrNull(session.startedCliMtimeMs)
        if (startedCliMtimeMs !== null) candidate.startedCliMtimeMs = startedCliMtimeMs
        const activeAt = numberOrNull(session.activeAt)
        if (activeAt !== null) candidate.activeAt = activeAt
        // The build the machine's runner was of when this was planned: a run
        // re-reads it before each session, and a machine that changed under the
        // run opens what the run did not plan for (`runner_build_changed`).
        const plannedOn = numberOrNull(ctx.machines.get(machineId)?.startedCliMtimeMs)
        if (plannedOn !== null) candidate.buildAtStart = plannedOn
        candidates.push(candidate)
    }

    return {
        candidates,
        decisions,
        counts: { total: decisions.length, queued, skipped, byReason, staleJobs },
        truncated,
    }
}

/**
 * Whether a machine changed build under a run: the run planned on one build and the runner runs another now.
 *
 * A candidate planned without a build (a machine that could not say one) is not compared with anything — there would
 * be nothing to compare against, so the run goes ahead as planned. One with a build is compared with what the runner
 * says now; a difference means the session would come back on a build the run did not plan for.
 */
export function runBuildChanged(candidate: { buildAtStart?: number }, machineBuild: number | null | undefined): boolean {
    return candidate.buildAtStart !== undefined && typeof machineBuild === 'number' && machineBuild !== candidate.buildAtStart
}
