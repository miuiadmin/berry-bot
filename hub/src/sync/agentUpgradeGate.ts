import type { UpgradeRunnerRequest, UpgradeRunnerResponse } from '@berry/protocol'
import { waitExpired, waitUntil, type Wait } from '@berry/protocol/wait'
import type { RunnerState } from '@berry/protocol/schemas'

export type UpgradeOutcome =
    | { type: 'success'; result: UpgradeRunnerResponse }
    | { type: 'error'; message: string; code: 'machine_not_found' | 'machine_offline' | 'upgrade_unsupported' | 'upgrade_failed' | 'unknown_outcome' }

type Entry = {
    pid: number
    start: number
    target?: string
    force: boolean
    /** How long a lost receipt blocks: `UNKNOWN_GATE_TTL_MS`, then the next caller re-reads live evidence. */
    wait: Wait
    operation: Promise<UpgradeOutcome>
    dispatched: boolean
    settled: boolean
}

/** One install per authenticated machine generation, shared by fleet automation,
 * Web and mobile. The RPC request completing is NOT a handoff receipt. */
/**
 * How long a lost post-dispatch receipt keeps blocking. A lost receipt is a fact about one moment, not a life sentence:
 * without an end, a single unknown outcome refused every later request for the life of the process, and the only way out
 * was to restart the Core (2026-12-17 retrospective, category A). After this, the entry is dropped and the next request
 * re-reads live evidence (the runner's own `upgrade` phase) before doing anything.
 */
export const UNKNOWN_GATE_TTL_MS = 15 * 60_000

export class AgentUpgradeGate {
    // The entry's wait is a `Wait` (source, deadline, expiry action) rather than a bare timestamp, so "why is this
    // blocking?" and "until when?" are answered by the same object (`shared/src/wait.ts`).
    private readonly entries = new Map<string, Entry>()

    run(namespace: string, id: string, state: RunnerState, current: string | undefined,
        request: UpgradeRunnerRequest, start: (dispatching: (target: string) => void) => Promise<UpgradeOutcome>): Promise<UpgradeOutcome> {
        const key = JSON.stringify([namespace, id])
        const target = request.version?.replace(/^v/, '')
        const {pid, startedAt, upgrade} = state
        const conflict = (message: string): Promise<UpgradeOutcome> => Promise.resolve({type:'error',code:'upgrade_failed',message})
        if (!pid || !startedAt) return conflict('Agent identity is not ready; verify the running process')
        const prior = this.entries.get(key)
        if (prior && waitExpired(prior.wait, Date.now())) this.entries.delete(key)
        const held = this.entries.get(key)
        if (held && held.pid === pid && held.start === startedAt) {
            if ((target && target !== held.target) || held.force !== Boolean(request.force)) {
                return conflict('Another Agent update is pending; verify its outcome before requesting a different update')
            }
            return held.operation
        }
        if (prior) this.entries.delete(key)
        // After Core restarts, rely on live, process-bound evidence. A matching
        // version on disk is not permission to reinstall over the rollback copy.
        if (upgrade?.pid === pid && state.status === 'running' && upgrade.phase !== 'failed') {
            if (upgrade.targetVersion && current && ['waiting_idle','switching','manual'].includes(upgrade.phase)
                && (!target || target === upgrade.targetVersion)) {
                return Promise.resolve({type:'success',result:{status:'upgraded',phase:'pending',currentVersion:current,
                    targetVersion:upgrade.targetVersion, handoffTriggered:upgrade.phase==='switching',
                    message:'Agent installed; waiting for process handoff'}})
            }
            if (upgrade.phase === 'unknown' || Date.now() - upgrade.updatedAt < 240_000) {
                return conflict('Agent update pending; verify the running version before retrying')
            }
        }
        // Reserve before any await. A different generation can replace the slot
        // while the old reply is on the wire; cleanup is fenced by object identity.
        const entry: Entry = { pid,start:startedAt,target,force:Boolean(request.force),wait:waitUntil('upgrade-gate', Date.now() + UNKNOWN_GATE_TTL_MS, 'retry'),dispatched:false,settled:false,
            operation: Promise.resolve().then(() => start(version => {
                entry.target = version
                entry.dispatched = true
            })).then(outcome => {
                entry.settled = true
                if (outcome.type === 'success' && outcome.result.status === 'upgraded') return outcome
                // A lost post-dispatch receipt stays unknown. An explicit failure or
                // failed read-only discovery is safe to retry at the caller's option.
                if (outcome.type === 'error' && entry.dispatched && outcome.code === 'unknown_outcome') return outcome
                if (this.entries.get(key) === entry) this.entries.delete(key)
                return outcome
            }) }
        this.entries.set(key,entry)
        return entry.operation
    }

    registered(namespace: string, id: string, state: RunnerState | null): void {
        const key = JSON.stringify([namespace,id])
        const entry = this.entries.get(key)
        if (entry?.settled && state?.pid && state.startedAt && (state.pid !== entry.pid || state.startedAt !== entry.start)) {
            this.entries.delete(key)
        }
    }
}

export const UNKNOWN_INSTALL = 'Agent install receipt unknown; check the device before retrying'
