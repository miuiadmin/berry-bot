import type { ProbeModelSourceResult, ProbeModelSourcesResponse } from '@berry/protocol/modelCatalog'
import type { GatewayProbe } from './modelCatalogPlans'

/**
 * What the last probe from each machine said about each gateway, per agent.
 * Kept in memory only: it is re-read from the machine when it connects, every
 * ten minutes while it is up, and whenever the owner asks. A machine that
 * went away is forgotten, so a machine id that comes back is probed anew.
 */

const FORGET_AFTER_OFFLINE_MS = 10 * 60 * 1000

export class ModelReachabilityCache {
    private readonly byMachine = new Map<string, Map<string, GatewayProbe>>()
    private readonly offlineSince = new Map<string, number>()

    get(machineId: string, sourceId: string): GatewayProbe | undefined {
        return this.byMachine.get(machineId)?.get(sourceId)
    }

    record(machineId: string, results: ProbeModelSourcesResponse['results'], now: number = Date.now()): void {
        let sources = this.byMachine.get(machineId)
        if (!sources) {
            sources = new Map()
            this.byMachine.set(machineId, sources)
        }
        for (const result of results) {
            sources.set(result.id, { claude: result.claude, dsh: result.dsh, checkedAt: now })
        }
        this.offlineSince.delete(machineId)
    }

    /** Called on every heartbeat: a machine that has been away for a while has stale answers. */
    notePresence(machineId: string, online: boolean, now: number = Date.now()): void {
        if (online) {
            this.offlineSince.delete(machineId)
            return
        }
        if (!this.offlineSince.has(machineId)) this.offlineSince.set(machineId, now)
        if (now - (this.offlineSince.get(machineId) ?? now) >= FORGET_AFTER_OFFLINE_MS) {
            this.byMachine.delete(machineId)
            this.offlineSince.delete(machineId)
        }
    }

    forget(machineId: string): void {
        this.byMachine.delete(machineId)
        this.offlineSince.delete(machineId)
    }

    forgetAll(): void {
        this.byMachine.clear()
        this.offlineSince.clear()
    }

    lastProbed(machineId: string): number | undefined {
        let latest: number | undefined
        for (const probe of this.byMachine.get(machineId)?.values() ?? []) {
            latest = Math.max(latest ?? 0, probe.checkedAt)
        }
        return latest
    }

    /** The rows the settings page shows for one machine. */
    view(machineId: string, sourceIds: readonly string[]): Record<string, GatewayProbe> {
        const out: Record<string, GatewayProbe> = {}
        const sources = this.byMachine.get(machineId)
        for (const sourceId of sourceIds) {
            const probe = sources?.get(sourceId)
            if (probe) out[sourceId] = probe
        }
        return out
    }
}

export type { ProbeModelSourceResult }
