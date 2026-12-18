import { createHash } from 'node:crypto'
import type { DshResumeBinding } from '@berry/protocol/rpcMethods'
import type { Machine, Session } from '@berry/protocol/types'
import { RecoveryStore, type RecoveryCause, type RecoveryItem, type RecoveryRow, type RecoveryTarget } from '../store/recoveryStore'
import { deadlinePassed, waitBlocks, waitFor, type Wait } from '@berry/protocol/wait'

/** How often the recovery coordinator looks for a due item. */
const RECOVERY_TICK_MS = 1000

type Sources = {
    session(id: string): Session | undefined
    machine(id: string): Machine | undefined
    authorized(namespace: string, machineId: string, sessionId: string): boolean
    nativeId(session: Session): string | undefined
    probe(row: RecoveryRow, expected?: DshResumeBinding): Promise<boolean | 'native_ready'>
    resumeBlocked?(sessionId: string): boolean
    resumeIdle?(row: RecoveryRow): Promise<boolean>
    busy(session: Session): boolean
    now?: () => number
}

// attempts survives Core restarts (including 0.2.2 rows). Keep the initial ramp,
// probe circuit and one-shot exit path unchanged. Only repeated verify results
// stretch beyond 30s: double every four attempts, with jitter and a 15min cap.
function retryDelay(row: RecoveryRow, reason: string): number {
    const repeat = row.action === 'verify' && row.reason === reason && reason !== 'probe_unconfirmed'
    const jitter = 1 + Math.random() * 0.2
    if (repeat && row.attempts >= 10) {
        const step = Math.min(5, Math.floor((row.attempts - 6) / 4))
        return Math.min(900_000, Math.round(30_000 * 2 ** step * jitter))
    }
    return Math.min(30_000, Math.round(1000 * 2 ** Math.min(5, row.attempts - 1) * jitter))
}

// Never infer exit from a missing inventory entry. Today's runners can vouch for
// live wrappers and answer Ping, not fence a second spawn or attest task results.
export class RecoveryCoordinator {
    private readonly now: () => number
    private key(namespace: string, machineId: string): string {
        return `${namespace}\u0000${machineId}`
    }

    private readonly inventory = new Map<string, { namespace: string; at: number; ids: Set<string> }>()
    private readonly inFlight = new Set<string>()
    private timer?: ReturnType<typeof setInterval>
    private stopped = false
    /** Consecutive failed rounds: each one lengthens the pause between ticks (the circuit). */
    private failures = 0
    /** A pause after repeated failures — a `Wait`, so "until when" has one answer. */
    private pauseWait: Wait | null = null

    constructor(readonly store: RecoveryStore, private readonly sources: Sources) {
        this.now = sources.now ?? Date.now
    }

    start(): void {
        if (this.timer) return
        this.timer = setInterval(() => this.schedule(), RECOVERY_TICK_MS)
        this.timer.unref?.()
        this.schedule()
    }

    stop(): void {
        if (this.stopped) return
        this.stopped = true
        clearInterval(this.timer)
        this.inventory.clear()
    }

    private schedule(): void {
        void this.tick().catch(error => console.warn('[recovery] reconciliation deferred', error))
    }

    /** Recovery bookkeeping is never worth a hub path for: a store that will not answer is logged and waited out. */
    private guard(action: () => void): void {
        try {
            action()
        } catch (error) {
            console.warn('[recovery] store unavailable', error instanceof Error ? error.message : String(error))
        }
    }

    /** A source that will not answer is the coordinator's problem, not a hub path's. */
    private machineOf(machineId: string): Machine | undefined {
        try {
            return this.sources.machine(machineId)
        } catch {
            return undefined
        }
    }

    private snapshot(s: Session): RecoveryTarget | null {
        const m = s.metadata
        if (!m?.machineId || m.lifecycleState === 'archived') return null
        let native: string | undefined
        try {
            native = this.sources.nativeId(s)
        } catch {
            native = undefined
        }
        let busy: boolean
        try {
            busy = this.sources.busy(s)
        } catch {
            // Unreadable is unconfirmed: the item is kept, and the verifier decides.
            busy = true
        }
        // The identity names the very process the item was recorded of — pid and all — so a
        // different one answering a ping later is not silently taken for it.
        const identity = createHash('sha256').update(JSON.stringify([
            s.createdAt, m.machineId, m.flavor, m.path, native, m.startedBy, m.hostStartMarker, m.hostPid
        ])).digest('hex')
        const blocker = m.startedBy !== 'runner' || s.agentState?.controlledByUser || m.capabilities?.concurrentClients
            ? 'ownership_unverified' : !native ? 'native_target_missing'
            : !m.hostStartMarker ? 'process_identity_missing'
            : Object.keys(s.agentState?.requests ?? {}).length ? 'approval_unverified'
            : s.thinking || s.derivedToolWork || s.backgroundTaskCount || busy ? 'run_unconfirmed' : null
        return {
            namespace: s.namespace, machineId: m.machineId, sessionId: s.id, identity, blocker,
            originalRun: s.activeTurnStartedAt ?? null,
            runnerStartedAt: this.machineOf(m.machineId)?.runnerState?.startedAt ?? null
        }
    }

    private readonly checkpoints = new Map<string, string>()

    restore(): void {
        this.store.restoreCheckpoints(this.now())
    }

    checkpoint(session: Session): void {
        if (!session.active) return
        const target = this.snapshot(session)
        if (!target) return
        const key = this.key(target.namespace, target.sessionId)
        const signature = JSON.stringify(target)
        if (this.checkpoints.get(key) === signature) return
        this.guard(() => {
            this.store.checkpoint(target)
            // This entry point only runs on a session heartbeat, not a machine inventory.
            if (target.blocker === null && !this.resumeBlocked(session.id)) this.store.observeIdle(target, this.now())
            this.checkpoints.set(key, signature)
        })
    }

    forget(session: Session): void {
        this.checkpoints.delete(this.key(session.namespace, session.id))
        this.guard(() => this.store.forgetCheckpoint(session.namespace, session.id))
    }

    record(sessions: Session[], cause: RecoveryCause, version?: string): string[] {
        const targets = sessions.map(s => this.snapshot(s)).filter((t): t is RecoveryTarget => t !== null)
        for (const target of targets) {
            if (target.blocker === 'run_unconfirmed') this.checkpoints.delete(this.key(target.namespace, target.sessionId))
        }
        if (cause === 'upgrade' || cause === 'runner_restart') {
            // Unlike a lost connection, planned maintenance can still be stopped before the RPC.
            for (const key of this.waitingStops.keys()) this.flushStop(key)
            return this.store.record(targets, cause, this.now(), version?.replace(/^v(?=\d)/, ''))
        }
        this.guard(() => this.store.record(targets, cause, this.now(), version))
        return []
    }

    noteUpgradeReply(plans: string[], unchanged: boolean, target?: string): void {
        if (!plans.length || (!unchanged && !target)) return
        this.store.noteUpgradeReply(plans, unchanged, target?.replace(/^v(?=\d)/, ''), this.now())
    }

    private context(s: Session): string | null {
        const m = s.metadata
        if (m?.flavor !== 'dsh' || !m.dshSessionId || !m.path || m.startingMode === 'pty') return null
        return createHash('sha256').update(JSON.stringify([s.namespace, s.id, s.createdAt, m.machineId, m.flavor,
            m.path, m.dshSessionId, m.startedBy])).digest('hex')
    }

    /** Called only for an authenticated, witnessed unexpected exit with exact PID + start marker. */
    recordExit(s: Session): void {
        const target = this.snapshot(s)
        const context = this.context(s)
        if (!target) return
        if (!context || !s.metadata?.hostPid || target.blocker || target.originalRun !== null || !s.active) {
            this.store.record([target], 'disconnect', this.now())
            return
        }
        this.store.exit(target, context, this.now())
    }

    // SQLite busy is not evidence that a person withdrew a stop. Preserve that veto in
    // this process until the same durable stop can be read back, before any probe or resume.
    private readonly waitingStops = new Map<string, { target: RecoveryTarget; reason: string; at: number }>()

    private flushStop(key: string): void {
        const pending = this.waitingStops.get(key)
        if (!pending) return
        this.store.stop(pending.target, pending.reason, pending.at)
        this.waitingStops.delete(key)
    }

    cancel(id: string, reason: string, sessionSnapshot?: Session): void {
        let session: Session | undefined = sessionSnapshot
        if (!session) {
            try {
                session = this.sources.session(id)
            } catch (error) {
                console.warn('[recovery] session source unavailable', error instanceof Error ? error.message : String(error))
                return
            }
        }
        if (!session) return
        this.forget(session)
        // A stop can precede the very first disconnect. Persist that intent too;
        // a delayed heartbeat must not create a new plan after the stop.
        // Turn aborts (`aborted`) only cancel any active recovery plan and never fence the session itself.
        if (reason === 'stopped' || reason === 'archived' || reason === 'deleted') {
            const target: RecoveryTarget = this.snapshot(session) ?? {
                namespace: session.namespace,
                sessionId: session.id,
                machineId: session.metadata?.machineId ?? '',
                identity: session.metadata?.machineId ?? session.id,
                runnerStartedAt: 0,
                originalRun: null,
                blocker: null,
            }
            const key = this.key(session.namespace, id)
            this.waitingStops.set(key, { target, reason, at: this.now() })
            return this.guard(() => this.flushStop(key))
        }
        // An end report that follows a person's stop does not retire the stop: the process the
        // stop ended reports its own end, and that report is not a hand opening the session again.
        if (this.stopFenced(session.namespace, id)) return
        this.guard(() => this.store.cancel(session.namespace, id, reason, this.now()))
    }

    /** null indicates an unavailable snapshot, never an empty or successful inventory. */
    list(namespace: string, machineId?: string): RecoveryItem[] | null {
        for (const { target } of this.waitingStops.values()) {
            if (target.namespace === namespace && (!machineId || target.machineId === machineId)) return null
        }
        try {
            return this.store.list(namespace, machineId)
        } catch (error) {
            console.warn('[recovery] store unavailable', error instanceof Error ? error.message : String(error))
            return null
        }
    }

    /**
     * The manual-stop fence, for the paths that would end, reopen or resume a
     * session on their own. Read failure counts as fenced: a stop a person asked
     * for outranks an automatic recycle, and the fence reads again once the
     * store answers (the sweep asks every round).
     */
    stopFenced(namespace: string, sessionId: string): boolean {
        return this.stopFenceVersion(namespace, sessionId) !== undefined
    }

    stopFenceVersion(namespace: string, sessionId: string): number | undefined {
        try {
            this.flushStop(this.key(namespace, sessionId))
            return this.store.stopVersion(namespace, sessionId)
        } catch (error) {
            console.warn('[recovery] store unavailable', error instanceof Error ? error.message : String(error))
            return -1
        }
    }

    /** Retires the fence a resume answered for — only that version of it (a newer stop keeps its own). */
    reopen(namespace: string, sessionId: string, version: number): void {
        this.guard(() => this.store.reopen(namespace, sessionId, version))
    }

    /** Retires a stale `archived` stop fence once the session is demonstrably live and unarchived. */
    retireStaleArchivedFence(namespace: string, sessionId: string): boolean {
        return this.retireFenceForHumanAction(namespace, sessionId, { includeStopped: false })
    }

    /** Retires a stale `archived` or `stopped` fence when a human hand acts on a live or task-scheduled session. */
    retireFenceForHumanAction(namespace: string, sessionId: string, opts: { includeStopped?: boolean } = {}): boolean {
        try {
            const key = this.key(namespace, sessionId)
            const pending = this.waitingStops.get(key)
            let clearedPending = false
            if (pending && (pending.reason === 'archived' || (opts.includeStopped && pending.reason === 'stopped'))) {
                this.waitingStops.delete(key)
                this.store.clearPendingStop(namespace, sessionId)
                clearedPending = true
            } else {
                this.flushStop(key)
            }
            const reopened = opts.includeStopped
                ? this.store.reopenStoppedOrArchived(namespace, sessionId)
                : this.store.reopenArchived(namespace, sessionId)
            return reopened || clearedPending
        } catch (error) {
            console.warn('[recovery] store unavailable', error instanceof Error ? error.message : String(error))
            return false
        }
    }

    retireAbortedFences(): Array<{ namespace: string; sessionId: string }> {
        try {
            for (const [key, pending] of this.waitingStops) {
                if (pending.reason === 'aborted') this.waitingStops.delete(key)
            }
            return this.store.retireAbortedFences()
        } catch (error) {
            console.warn('[recovery] store unavailable', error instanceof Error ? error.message : String(error))
            return []
        }
    }

    registered(namespace: string, machineId: string): void {
        // Registration invalidates the old inventory but supplies no evidence.
        // Wake once the first actual inventory arrives, not on both signals.
        this.inventory.delete(this.key(namespace, machineId))
    }

    heartbeat(machine: Machine, ids: string[] | undefined, reconnected: boolean): void {
        const key = this.key(machine.namespace, machine.id)
        const prior = this.inventory.get(key)
        if (ids) this.inventory.set(key, { namespace: machine.namespace, at: this.now(), ids: new Set(ids) })
        else this.inventory.delete(key)
        if (ids && machine.active && machine.runnerState?.status !== 'shutting-down' && (reconnected || !prior)) {
            this.guard(() => this.store.wake(machine.namespace, machine.id, this.now()))
            this.schedule()
        }
    }

    async tick(): Promise<void> {
        if (this.stopped || this.inFlight.size >= 8) return
        if (waitBlocks(this.pauseWait, this.now())) return
        try {
            await this.round()
            this.failures = 0
        } catch (error) {
            // Bounded backoff, not a tight loop against a store that will not answer.
            this.failures += 1
            this.pauseWait = waitFor('recovery:pause', Math.min(60_000, 1000 * 2 ** Math.min(6, this.failures - 1)), this.now(), 'retry')
            console.warn('[recovery] reconciliation deferred', error instanceof Error ? error.message : String(error))
        }
    }

    private async round(): Promise<void> {
        for (const key of this.waitingStops.keys()) this.flushStop(key)
        const checks: Promise<void>[] = []
        for (const row of this.store.due(this.now())) {
            if (this.inFlight.size >= 8) break
            const key = this.key(row.namespace, row.machineId)
            if (this.inFlight.has(key) || !this.store.claim(row, this.now())) continue
            this.inFlight.add(key)
            checks.push(this.check(row).finally(() => this.inFlight.delete(key)))
        }
        await Promise.all(checks)
    }

    private defer(row: RecoveryRow, reason: string, uncertain = false): void {
        const now = this.now()
        // Once reserved, no deadline or number of wrapper replies proves the native outcome.
        const pendingResume = row.action === 'resume_requested'
        // The row carries a stored deadline, not a `Wait`: one spelling for "has it passed" (`deadlinePassed`).
        const attention = deadlinePassed(row.deadlineAt, now) || (reason === 'probe_unconfirmed' && row.attempts >= 8)
        const stillUncertain = uncertain || (row.action === 'verify' && row.status === 'uncertain')
        const status = pendingResume ? 'uncertain' : attention ? 'attention' : stillUncertain ? 'uncertain' : 'waiting'
        if (this.store.report(row, status, reason, now,
            attention ? null : Math.min(row.deadlineAt, now + retryDelay(row, reason))) && attention) {
            console.warn('[recovery] manual review required', row.actionId, reason)
        }
    }

    /** Re-run even after a successful ping: neither a cached row nor a late ack grants access. */
    private ready(row: RecoveryRow): boolean {
        const { machineId, sessionId, namespace } = row
        const s = this.sources.session(sessionId)
        const machine = this.machineOf(machineId)
        if (!s || s.namespace !== namespace || s.metadata?.machineId !== machineId || s.metadata.lifecycleState === 'archived'
            || !machine || machine.namespace !== namespace || !this.sources.authorized(namespace, machineId, sessionId)) {
            this.store.cancel(namespace, sessionId, 'access_or_session_removed', this.now(), row)
            return false
        }
        const inventory = this.inventory.get(this.key(namespace, machineId))
        if (!machine.active || machine.runnerState?.status === 'shutting-down') this.defer(row, 'device_offline')
        else if (!inventory || inventory.namespace !== namespace || inventory.at < row.createdAt || this.now() - inventory.at > 30_000)
            this.defer(row, 'inventory_required')
        else if (row.cause === 'upgrade' || row.cause === 'runner_restart') {
            if (!row.runnerStartedAt || !machine.runnerState?.startedAt || machine.runnerState.startedAt <= row.runnerStartedAt
                || (row.targetBuild && machine.metadata?.happyCliVersion !== row.targetBuild)) {
                this.defer(row, 'handoff_unverified', true)
                return false
            }
            return this.checkSession(row, s, inventory.ids)
        } else return this.checkSession(row, s, inventory.ids)
        return false
    }

    private checkSession(row: RecoveryRow, s: Session, ids: Set<string>): boolean {
        const live = this.snapshot(s)
        if (!live || live.identity !== row.identity) this.defer(row, 'identity_unverified', true)
        // The run the item was recorded of is not the one running now: its outcome is no more
        // verified by this session being alive — the item says so instead of claiming a recovery.
        else if (row.originalRun !== null && (s.activeTurnStartedAt ?? null) !== row.originalRun) this.defer(row, 'run_superseded', true)
        else if (row.blocker || live.blocker) this.defer(row, row.blocker ?? live.blocker!, true)
        else if (!ids.has(s.id) || !s.active || s.activeAt < row.createdAt) this.defer(row, 'process_unconfirmed', true)
        else if (row.cause === 'interrupted_restart') this.defer(row, 'restart_outcome_unknown', true)
        else return true
        return false
    }

    private resumeBlocked(sessionId: string): boolean {
        try {
            return this.sources.resumeBlocked?.(sessionId) ?? false
        } catch {
            return true
        }
    }

    private async checkExit(row: RecoveryRow): Promise<void> {
        const { machineId, sessionId, namespace } = row
        const session = this.sources.session(sessionId)
        const machine = this.machineOf(machineId)
        if (!session || session.namespace !== namespace || session.metadata?.lifecycleState === 'archived'
            || !this.sources.authorized(namespace, machineId, sessionId)) {
            this.store.cancel(namespace, sessionId, 'access_or_session_removed', this.now(), row)
            return
        }
        const inventory = this.inventory.get(this.key(namespace, machineId))
        const live = this.snapshot(session)
        if (!machine?.active || machine.namespace !== namespace || machine.runnerState?.status !== 'running') return this.defer(row, 'device_offline')
        if (!inventory || inventory.at < row.createdAt || this.now() - inventory.at > 30_000) return this.defer(row, 'inventory_required')
        if (!live || !row.evidenceRef || row.evidenceRef !== this.context(session) || !session.metadata?.hostPid) return this.defer(row, 'identity_unverified', true)
        if (row.blocker || live.blocker || live.originalRun !== null || row.originalRun !== null) return this.defer(row, 'run_unconfirmed', true)
        // This check and the durable reservation must share one synchronous turn.
        // A busy queue or competing resume must not consume the one-shot lease.
        if (this.resumeBlocked(sessionId)) return this.defer(row, 'run_unconfirmed', true)
        if (row.action === 'verified_exit') {
            if (session.active || inventory.ids.has(sessionId) || live.identity !== row.identity || !this.sources.resumeIdle
                || row.cause !== 'disconnect' || row.runnerStartedAt !== machine.runnerState.startedAt) return this.defer(row, 'process_unconfirmed', true)
            if (!this.store.reserveResume(row, this.now())) return this.defer(row, 'restart_outcome_unknown', true)
            const started = await this.sources.resumeIdle(row).catch(() => false)
            if (!this.stopped) this.store.report(row, 'uncertain', started ? 'inventory_required' : 'restart_outcome_unknown', this.now(), this.now() + 2000)
            return
        }
        if (!session.active || !inventory.ids.has(sessionId) || live.identity === row.identity || session.activeAt < row.createdAt) return this.defer(row, 'process_unconfirmed', true)
        const { hostPid, hostStartMarker, dshSessionId } = session.metadata
        if (!hostStartMarker || !dshSessionId) return this.defer(row, 'identity_unverified', true)
        const proof = await this.sources.probe(row, { hostPid, hostStartMarker, dshSessionId }).catch(() => false)
        if (this.stopped) return
        const current = this.sources.session(sessionId)
        const after = current && this.snapshot(current)
        const runner = this.machineOf(machineId)
        const latest = this.inventory.get(this.key(namespace, machineId))
        if (proof !== 'native_ready' || !current?.active || current.activeAt < row.createdAt
            || !this.sources.authorized(namespace, machineId, sessionId) || this.stopFenced(namespace, sessionId)
            || !runner?.active || runner.namespace !== namespace || runner.runnerState?.status !== 'running'
            || runner.runnerState.startedAt !== live.runnerStartedAt || !latest?.ids.has(sessionId)
            || latest.at < row.createdAt || this.now() - latest.at > 30_000
            || this.context(current) !== row.evidenceRef || after?.identity !== live.identity
            || after.blocker || after.originalRun !== null || this.resumeBlocked(sessionId)) {
            return this.defer(row, 'probe_unconfirmed', true)
        }
        this.store.report(row, 'recovered', 'live_session_verified', this.now(), null)
    }

    private async check(row: RecoveryRow): Promise<void> {
        if (row.action === 'verified_exit' || row.action === 'resume_requested') return this.checkExit(row)
        if (!this.ready(row)) return
        if (!this.store.report(row, 'verifying', 'session_ping', this.now(), this.now() + 10_000)) return
        const confirmed = await this.sources.probe(row).catch(() => false)
        if (this.stopped || !this.ready(row)) return
        if (!confirmed) return this.defer(row, 'probe_unconfirmed', true)
        // This verifies only the original idle session, not execution of any message.
        this.store.report(row, 'recovered', 'live_session_verified', this.now(), null)
    }
}
