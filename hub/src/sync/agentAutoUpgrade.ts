import { isNewerVersion } from './agentReleaseVersion'
import { APP_VERSION } from '@berry/protocol/buildInfo'
import { waitExpired, waitUntil, type Wait } from '@berry/protocol/wait'
import { canUpgradeRunnerOverWire } from '@berry/protocol/runnerCapabilities'
import { AttendedUpgradeReporter, type AttendedUpgradeMachine, attendedUpgradeNotice } from './attendedUpgrade'
import type { SyncEngine } from './syncEngine'

/** A hub that just started is still taking registrations; the first pass waits this long. */
const AUTO_UPGRADE_FIRST_PASS_MS = 30_000

/**
 * The fleet's convergence, without a person on each host.
 *
 * A device reports the build it runs; the release it *should* run lives on this side of the wire, so a host that is
 * behind cannot know it is behind. Waiting for someone to open the machines page (or, worse, for an operator to spawn a
 * session on that host and type `runner upgrade`) is how a fleet ends up half-upgraded — and half-upgraded is where
 * protocol mismatches come from.
 *
 * This loop closes that: every pass, a device that is online, advertises `upgrade-runner` and reports an older version
 * than this hub's is upgraded through the same signed-OTA path a manual upgrade takes
 * (`SyncEngine.upgradeMachineRunner` → runner's own verify/swap/hand-off). Nothing is forced: a device that refuses,
 * fails verification or is mid-hand-off is left as it is and retried with a widening pause, and the switch
 * (`agentAutoUpgrade`) turns the whole thing off.
 */
export const AUTO_UPGRADE_INTERVAL_MS = 5 * 60_000
/** After a failed attempt, the same device and version waits this long before the next try. */
/**
 * How long an accepted install is believed before the loop re-reads the device's version. Long enough for a hand-off on
 * a busy machine, short enough that "accepted, never landed" is noticed inside one coffee break instead of never.
 */
export const AUTO_UPGRADE_VERIFY_MS = 15 * 60_000

export const AUTO_UPGRADE_RETRY_MS = 30 * 60_000
/** Attempts per device and version before the loop leaves it to a person (each logged). */
export const AUTO_UPGRADE_MAX_ATTEMPTS = 3

export { isNewerVersion } from './agentReleaseVersion'

/** What the loop remembers about one device and one build: how many tries, and the wait that follows them. */
export type AutoUpgradeRecord = {
    version: string
    attempts: number
    wait: Wait
    /** How the last attempt ended: accepted by the device, refused with a code, or unknown (a lost reply). */
    lastOutcome?: 'accepted' | 'refused' | 'unknown'
    lastCode?: string
}

export type AutoUpgradeMachine = {
    id: string
    namespace: string
    active?: boolean
    metadata?: {
        happyCliVersion?: string
        /** What the runner advertised; `unknown` here only because a stored row is validated elsewhere. */
        capabilities?: unknown
    } | null
}

export type AutoUpgradeDecision =
    | { act: true; machineId: string; namespace: string; from: string | undefined; to: string }
    | { act: false; reason: 'offline' | 'up-to-date' | 'unsupported' | 'cooling-down' | 'exhausted' }

/**
 * What one pass would do for one device. Pure: the clock and the record come in, so the loop and its tests agree on
 * every verdict, and nothing here talks to a device.
 */
export function autoUpgradeDecision(
    machine: AutoUpgradeMachine,
    now: number,
    record: AutoUpgradeRecord | undefined,
    target: string = APP_VERSION,
): AutoUpgradeDecision {
    const from = machine.metadata?.happyCliVersion
    if (machine.active !== true) return { act: false, reason: 'offline' }
    // Older Agents cannot be upgraded over the wire at all; they take one attended `runner upgrade` (named by
    // `attendedUpgradeNotice`, never silently skipped — see `hub/src/sync/attendedUpgrade.ts`).
    const advertised = machine.metadata?.capabilities
    if (!canUpgradeRunnerOverWire(Array.isArray(advertised) ? advertised.map(String) : null)) {
        return { act: false, reason: 'unsupported' }
    }
    if (!isNewerVersion(target, from)) return { act: false, reason: 'up-to-date' }
    if (record && record.version === target) {
        if (record.attempts >= AUTO_UPGRADE_MAX_ATTEMPTS) return { act: false, reason: 'exhausted' }
        if (!waitExpired(record.wait, now)) return { act: false, reason: 'cooling-down' }
    }
    return { act: true, machineId: machine.id, namespace: machine.namespace, from, to: target }
}

export type AutoUpgradeOutcome = 'upgraded' | 'up-to-date' | 'failed' | 'skipped'

export type AgentAutoUpgradeLoopOptions = {
    /** Whether the switch is on; read every pass so a change takes effect without a restart. */
    enabled: () => Promise<boolean>
    /** The machines this hub serves, all namespaces. */
    machines: () => AutoUpgradeMachine[]
    upgrade: (machineId: string, namespace: string) => Promise<{ type: 'success' | 'error'; code?: string; message?: string }>
    now?: () => number
    log?: (message: string) => void
    target?: string
}

export class AgentAutoUpgradeLoop {
    private readonly attempts = new Map<string, AutoUpgradeRecord>()
    private readonly attended = new AttendedUpgradeReporter()
    private timer: ReturnType<typeof setTimeout> | null = null
    private stopped = false
    private checking = false

    constructor(private readonly options: AgentAutoUpgradeLoopOptions) {}

    private readonly now = () => this.options.now?.() ?? Date.now()
    private readonly log = (message: string) => (this.options.log ?? console.log)(message)

    start(): void {
        if (this.timer !== null || this.stopped) return
        const tick = async () => {
            this.timer = null
            try { await this.pass() } catch { this.log('[AUTO-UPGRADE] settings or inventory unavailable; pass deferred') }
            if (!this.stopped) this.timer = setTimeout(() => void tick(), AUTO_UPGRADE_INTERVAL_MS)
        }
        // A first pass after a moment: a hub that just started is still taking registrations.
        this.timer = setTimeout(() => void tick(), AUTO_UPGRADE_FIRST_PASS_MS)
    }

    stop(): void {
        this.stopped = true
        if (this.timer !== null) clearTimeout(this.timer)
        this.timer = null
    }

    /** One convergence pass. Exported through the instance so a test (or an operator) can run it on demand. */
    async pass(): Promise<AutoUpgradeOutcome[]> {
        if (this.stopped || this.checking) return []
        this.checking = true
        try { return await this.reconcile() } finally { this.checking = false }
    }

    private async reconcile(): Promise<AutoUpgradeOutcome[]> {
        if (!(await this.options.enabled())) return []
        const outcomes: AutoUpgradeOutcome[] = []
        for (const machine of this.options.machines()) {
            if (this.stopped) break
            const key = JSON.stringify([machine.namespace, machine.id])
            const record = this.attempts.get(key)
            const decision = autoUpgradeDecision(machine, this.now(), record, this.options.target)
            if (!decision.act) {
                // Named, not silently skipped: a device that needs one attended `runner upgrade` used to be invisible here,
                // and an install accepted but never registered used to end as "exhausted" with nothing said. Both are the
                // same gap — a fact the loop knows and nobody could read (2026-12-17 retrospective, categories A and E).
                if (decision.reason === 'unsupported' || decision.reason === 'exhausted') {
                    const notice = attendedUpgradeNotice(machine as unknown as AttendedUpgradeMachine, this.options.target)
                    if (notice) {
                        const line = this.attended.take(notice)
                        if (line) {
                            this.log(line)
                            outcomes.push('skipped')
                        }
                    } else if (decision.reason === 'exhausted' && record && waitExpired(record.wait, this.now())) {
                        this.log(record.lastOutcome === 'refused'
                            ? `[AUTO-UPGRADE] ${machine.id} refused ${record.version} ${record.attempts} time(s) (last: ${record.lastCode ?? 'error'}); re-checking the device and trying again`
                            : `[AUTO-UPGRADE] ${machine.id} accepted ${record.version} and never reported it; `
                                + 'the install did not land — re-checking the device and trying again')
                        // Say it once, then give the device a fresh budget: "exhausted" is a fact about the attempts, not a
                        // verdict about the device. A build that never landed must not become permanent because the
                        // counter ran out (2026-12-17 retrospective, category A).
                        this.attempts.delete(key)
                        outcomes.push('failed')
                    }
                }
                continue
            }
            // A lost response is not a refusal. Stop asking for this build during
            // this Core lifetime; an operator can reconcile it. Never log an RPC payload.
            const result = await this.options.upgrade(decision.machineId, decision.namespace)
                .catch(() => ({type:'error' as const, code:'unknown_outcome'}))
            // "Accepted" is not "installed": the only evidence this loop can act on is the device registering the new
            // build (`happyCliVersion`), which is what `autoUpgradeDecision` reads on the next pass. So a success pauses
            // the build for a bounded window and then re-reads; the old `nextAt: Infinity` meant a build that never
            // landed was never asked about again for the life of the Core (2026-12-17 retrospective, category A).
            if (result.type === 'success') {
                this.attempts.set(key, {
                    version: decision.to,
                    attempts: AUTO_UPGRADE_MAX_ATTEMPTS,
                    wait: waitUntil('auto-upgrade:verify', this.now() + AUTO_UPGRADE_VERIFY_MS, 'retry'),
                    lastOutcome: 'accepted',
                })
                this.log(`[AUTO-UPGRADE] ${machine.metadata?.happyCliVersion ?? '?'} → ${decision.to} accepted by ${decision.machineId}; re-reading in ${Math.round(AUTO_UPGRADE_VERIFY_MS / 60_000)}m`)
                outcomes.push('upgraded')
                continue
            }
            const attempts = result.code === 'unknown_outcome' ? AUTO_UPGRADE_MAX_ATTEMPTS
                : (record?.version === decision.to ? record.attempts : 0) + 1
            this.attempts.set(key, {
                version: decision.to,
                attempts,
                wait: waitUntil('auto-upgrade:retry', this.now() + AUTO_UPGRADE_RETRY_MS, attempts >= AUTO_UPGRADE_MAX_ATTEMPTS ? 'attention' : 'retry'),
                lastOutcome: result.code === 'unknown_outcome' ? 'unknown' : 'refused',
                lastCode: result.code ?? 'error',
            })
            // The message says why (a runner's install error, a 404 manifest, a gate conflict); without it a refusal
            // was a bare code nobody could act on (2026-12-22 review).
            const why = 'message' in result && typeof result.message === 'string' && result.message.length > 0
                ? `: ${result.message.replace(/\s+/g, ' ').slice(0, 240)}`
                : ''
            this.log(`[AUTO-UPGRADE] ${decision.machineId} refused ${decision.to} (${result.code ?? 'error'}${why}); attempt ${attempts}/${AUTO_UPGRADE_MAX_ATTEMPTS}, next in ${Math.round(AUTO_UPGRADE_RETRY_MS / 60_000)}m`)
            outcomes.push(attempts >= AUTO_UPGRADE_MAX_ATTEMPTS ? 'skipped' : 'failed')
        }
        return outcomes
    }
}

/** The loop wired to a running engine. */
export function createAgentAutoUpgradeLoop(engine: SyncEngine, readEnabled: () => Promise<boolean>): AgentAutoUpgradeLoop {
    return new AgentAutoUpgradeLoop({
        enabled: readEnabled,
        machines: () => (engine as unknown as { machineCache: { getMachines(): AutoUpgradeMachine[] } }).machineCache.getMachines(),
        upgrade: async (machineId, namespace) => {
            const result = await engine.upgradeMachineRunner(machineId, namespace, {version: APP_VERSION})
            return result.type === 'success'
                ? { type: 'success' as const }
                : { type: 'error' as const, code: result.code, message: result.message }
        },
    })
}
