import { APP_VERSION } from '@berry/protocol/buildInfo'
import { canUpgradeRunnerOverWire } from '@berry/protocol/runnerCapabilities'
import { AttendedUpgradeReporter, attendedUpgradeNotice } from './attendedUpgrade'
import type { SyncEngine } from './syncEngine'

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
export const AUTO_UPGRADE_RETRY_MS = 30 * 60_000
/** Attempts per device and version before the loop leaves it to a person (each logged). */
export const AUTO_UPGRADE_MAX_ATTEMPTS = 3

/** Semver ordering for the parts a release tag carries; anything unparsable is older. */
function parseVersion(version: string | undefined): number[] | null {
    if (typeof version !== 'string') return null
    const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim())
    return match ? match.slice(1, 4).map(Number) : null
}

/** True when `candidate` is a strictly newer release than `current` — the only case this loop acts on. */
export function isNewerVersion(candidate: string | undefined, current: string | undefined): boolean {
    const a = parseVersion(candidate)
    const b = parseVersion(current)
    if (!a || !b) return false
    for (let i = 0; i < 3; i += 1) {
        if (a[i]! !== b[i]!) return a[i]! > b[i]!
    }
    return false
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
    record: { version: string; attempts: number; nextAt: number } | undefined,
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
        if (now < record.nextAt) return { act: false, reason: 'cooling-down' }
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
    private readonly attempts = new Map<string, { version: string; attempts: number; nextAt: number }>()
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
        this.timer = setTimeout(() => void tick(), 30_000)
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
            if (!decision.act) continue
            // A lost response is not a refusal. Stop asking for this build during
            // this Core lifetime; an operator can reconcile it. Never log an RPC payload.
            const result = await this.options.upgrade(decision.machineId, decision.namespace)
                .catch(() => ({type:'error' as const, code:'unknown_outcome'}))
            if (result.type === 'success') {
                // Accepted, not yet reported: the device registers its new build when the hand-off lands. Until then it
                // still says the old version, so the pause is what keeps the same upgrade from being asked for twice.
                this.attempts.set(key, { version: decision.to, attempts: AUTO_UPGRADE_MAX_ATTEMPTS, nextAt: Infinity })
                this.log(`[AUTO-UPGRADE] ${machine.metadata?.happyCliVersion ?? '?'} → ${decision.to} accepted by ${decision.machineId}`)
                outcomes.push('upgraded')
                continue
            }
            const attempts = result.code === 'unknown_outcome' ? AUTO_UPGRADE_MAX_ATTEMPTS
                : (record?.version === decision.to ? record.attempts : 0) + 1
            this.attempts.set(key, { version: decision.to, attempts, nextAt: this.now() + AUTO_UPGRADE_RETRY_MS })
            this.log(`[AUTO-UPGRADE] ${decision.machineId} refused ${decision.to} (${result.code ?? 'error'}); attempt ${attempts}/${AUTO_UPGRADE_MAX_ATTEMPTS}, next in ${Math.round(AUTO_UPGRADE_RETRY_MS / 60_000)}m`)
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
