import {
    MACHINE_CAPABILITIES,
    RPC_METHODS,
    resolveEffectiveProfile,
    type AgentModelConfigFlavor,
    type AgentModelConfigMachineStatus,
    type ApplyAgentModelConfigRequest,
    type ApplyAgentModelConfigResponse,
    type HubAgentModelConfig,
    type MachineAgentModelConfigFlavorReport,
    type MachineAgentModelConfigReport,
    type MachineModelConfigSyncState,
    type PreviewAgentModelConfigMachine,
    type PreviewAgentModelConfigResponse,
    type UpdateAgentModelConfigRequest,
} from '@berry/protocol'
import type { AgentModelFlavorApplyResult } from '@berry/protocol/agentModelConfig'
import { normalizeAgentModelConfigInput, type StoredAgentModelConfig } from '../config/agentModelConfig'
import type { Machine } from './machineCache'
import { waitBlocks, waitFor, type Wait } from '@berry/protocol/wait'

const FLAVORS: readonly AgentModelConfigFlavor[] = ['claude', 'dsh']
const DEFAULT_BACKOFF_SCHEDULE_MS = [5_000, 15_000, 45_000, 120_000] as const
const DEFAULT_BACKOFF_CAP_MS = 300_000

export class AgentModelConfigNotConfiguredError extends Error {
    constructor() {
        super('Agent model configuration has not been saved on this hub yet')
        this.name = 'AgentModelConfigNotConfiguredError'
    }
}

/**
 * A model catalog was used on this hub: the per-machine configuration is kept
 * for the record and is neither saved to machines nor applied on one. Only
 * the hub owner can bring it back, by hand.
 */
export class AgentModelConfigRetiredError extends Error {
    readonly code = 'model-catalog-in-use'
    constructor() {
        super('A model catalog is in charge on this hub: the per-machine configuration is kept but not saved to, nor applied on, any machine')
        this.name = 'AgentModelConfigRetiredError'
    }
}

type MachineSyncRecord = {
    lastReport: MachineAgentModelConfigReport | null
    lastSyncAt: number | null
    lastError: string | null
    failureCount: number
    /** When the next attempt may run (a `Wait`), or null when nothing is pending. */
    nextRetryWait: Wait | null
    seenRpcRegister: boolean
    inFlight: Promise<ApplyAgentModelConfigResponse | null> | null
}

export type AgentModelConfigCoordinatorDeps = {
    /** The stored configuration, as `readAgentModelConfig` reads it (`steppedAside` once a model catalog was used). */
    readConfig: () => Promise<StoredAgentModelConfig | null>
    listMachines: () => Machine[]
    getMachine: (machineId: string) => Machine | undefined
    applyToMachine: (
        machineId: string,
        request: ApplyAgentModelConfigRequest
    ) => Promise<ApplyAgentModelConfigResponse>
    /** Called after a runner took a configuration (never for a dry run). */
    onApplied?: (machineId: string, response: ApplyAgentModelConfigResponse) => void
    /**
     * True while the hub's model catalog is in charge of what sessions run on; the per-machine files are then left alone.
     * May answer with a promise: it is waited for before anything is decided.
     */
    catalogActive?: () => boolean | Promise<boolean>
    now?: () => number
    backoffScheduleMs?: readonly number[]
    backoffCapMs?: number
}

function clampError(message: string): string {
    return message.length > 500 ? message.slice(0, 500) : message
}

function firstFlavorError(
    flavors: Partial<Record<AgentModelConfigFlavor, { state: string; error?: string }>>
): string | null {
    for (const entry of Object.values(flavors)) {
        if (entry?.error) return entry.error
    }
    return null
}

function responseToReport(response: ApplyAgentModelConfigResponse): MachineAgentModelConfigReport {
    const flavors: Partial<Record<AgentModelConfigFlavor, MachineAgentModelConfigFlavorReport>> = {}
    for (const [flavor, result] of Object.entries(response.flavors) as Array<[
        AgentModelConfigFlavor,
        ApplyAgentModelConfigResponse['flavors'][AgentModelConfigFlavor]
    ]>) {
        if (!result) continue
        flavors[flavor] = {
            state: result.state,
            ...(result.driftedKeys?.length ? { driftedKeys: result.driftedKeys } : {}),
            ...(result.envConflicts?.length ? { envConflicts: result.envConflicts } : {}),
            ...(result.credentialChanged !== undefined ? { credentialChanged: result.credentialChanged } : {}),
            ...(result.error ? { error: clampError(result.error) } : {}),
            ...(result.note ? { note: clampError(result.note) } : {}),
        }
    }
    return {
        revision: response.revision,
        appliedAt: response.appliedAt,
        flavors,
    }
}

function hasUnsupportedFlavor(report: MachineAgentModelConfigReport | null): boolean {
    return FLAVORS.some((flavor) => report?.flavors?.[flavor]?.state === 'unsupported')
}

function machineHasCapability(machine: Machine | undefined, record: MachineSyncRecord | undefined): boolean {
    if (machine?.metadata?.capabilities?.includes(MACHINE_CAPABILITIES.AgentModelConfig)) {
        return true
    }
    return record?.seenRpcRegister === true
}

function machineLabel(machine: Machine): string {
    return machine.metadata?.displayName?.trim()
        || machine.metadata?.host?.trim()
        || machine.id
}

function summarizeFlavorStates(
    flavors: Partial<Record<AgentModelConfigFlavor, MachineAgentModelConfigFlavorReport>>
): 'synced' | 'drifted' | 'conflict' | 'unsupported' | 'error' {
    let hasDrifted = false
    let hasUnsupported = false
    let hasConflict = false
    for (const entry of Object.values(flavors)) {
        if (!entry) continue
        if (entry.state === 'error') return 'error'
        if (entry.state === 'drifted') hasDrifted = true
        if (entry.state === 'unsupported') hasUnsupported = true
        if (entry.state === 'conflict') hasConflict = true
    }
    if (hasDrifted) return 'drifted'
    if (hasUnsupported) return 'unsupported'
    if (hasConflict) return 'conflict'
    return 'synced'
}

export class AgentModelConfigCoordinator {
    private readonly records = new Map<string, MachineSyncRecord>()
    private readonly now: () => number
    private readonly backoffScheduleMs: readonly number[]
    private readonly backoffCapMs: number
    private saveTail: Promise<void> = Promise.resolve()

    constructor(private readonly deps: AgentModelConfigCoordinatorDeps) {
        this.now = deps.now ?? Date.now
        this.backoffScheduleMs = deps.backoffScheduleMs ?? DEFAULT_BACKOFF_SCHEDULE_MS
        this.backoffCapMs = deps.backoffCapMs ?? DEFAULT_BACKOFF_CAP_MS
    }

    private getOrCreateRecord(machineId: string): MachineSyncRecord {
        let record = this.records.get(machineId)
        if (!record) {
            record = {
                lastReport: null,
                lastSyncAt: null,
                lastError: null,
                failureCount: 0,
                nextRetryWait: null,
                seenRpcRegister: false,
                inFlight: null,
            }
            this.records.set(machineId, record)
        }
        return record
    }

    private computeBackoffMs(failureCount: number): number {
        const idx = Math.max(0, Math.min(failureCount - 1, this.backoffScheduleMs.length - 1))
        const base = this.backoffScheduleMs[idx] ?? this.backoffCapMs
        return Math.min(base, this.backoffCapMs)
    }

    private withSaveLock<T>(fn: () => Promise<T>): Promise<T> {
        const run = this.saveTail.then(fn, fn)
        this.saveTail = run.then(() => undefined, () => undefined)
        return run
    }

    /**
     * Called when an authenticated machine socket registers an RPC method.
     * Triggers an immediate push when the runner advertises ApplyAgentModelConfig
     * and the hub has a newer (or unacknowledged) configuration.
     */
    handleRpcRegister(event: { machineId: string; method: string; namespace: string }): void {
        if (event.namespace !== 'default') return
        if (event.method !== RPC_METHODS.ApplyAgentModelConfig) return

        const record = this.getOrCreateRecord(event.machineId)
        record.seenRpcRegister = true
        // Reconnect / fresh runner registration resets backoff so recovery is immediate.
        record.nextRetryWait = null
        // A flavor the machine could not support may be supportable now (the
        // launch settings changed with the restart), so ask again on every connect.
        const askAgain = hasUnsupportedFlavor(record.lastReport)

        void this.maybeAutoPush(event.machineId, 'rpc-register', askAgain)
    }

    /**
     * Called on every `machine-alive` heartbeat. Records the runner's applied
     * revision/flavor status and reconciles if the runner is behind the hub.
     * Never auto-pushes when the runner is already at the current revision
     * (including when a flavor is reported as `drifted`).
     */
    handleMachineAlive(
        machineId: string,
        namespace: string,
        report?: MachineAgentModelConfigReport
    ): void {
        if (namespace !== 'default') return

        const record = this.getOrCreateRecord(machineId)
        if (report) {
            // A runner that cannot support a flavor applies nothing for it and so
            // has nothing to say about it later. What the last push learned
            // ("unsupported", and why) stays on record until the next push answers.
            const flavors: Partial<Record<AgentModelConfigFlavor, MachineAgentModelConfigFlavorReport>> = { ...report.flavors }
            const before = record.lastReport?.flavors
            for (const flavor of FLAVORS) {
                const earlier = before?.[flavor]
                if (!report.flavors[flavor] && earlier?.state === 'unsupported') {
                    flavors[flavor] = earlier
                }
            }
            record.lastReport = { ...report, flavors }
            if (report.appliedAt !== undefined) {
                record.lastSyncAt = report.appliedAt
            }
        }

        void this.maybeAutoPush(machineId, 'heartbeat')
    }

    private async maybeAutoPush(
        machineId: string,
        trigger: 'rpc-register' | 'heartbeat',
        evenIfInSync = false
    ): Promise<void> {
        let config: StoredAgentModelConfig | null
        try {
            config = await this.deps.readConfig()
        } catch {
            return
        }
        // The configuration says itself whether it stepped aside (read from the settings file, with the configuration).
        if (!config || config.steppedAside) return
        if (await this.deps.catalogActive?.()) return

        const machine = this.deps.getMachine(machineId)
        if (!machine || machine.namespace !== 'default') return

        const record = this.getOrCreateRecord(machineId)
        if (trigger === 'heartbeat' && (!machine.active || !machineHasCapability(machine, record))) {
            return
        }

        const reportedRevision = record.lastReport?.revision ?? null
        if (reportedRevision !== null && reportedRevision >= config.revision && !evenIfInSync) {
            // Runner is already at (or ahead of) hub revision. If healthy, clear
            // any stale transient push error. Never overwrite drift automatically.
            if (summarizeFlavorStates(record.lastReport?.flavors ?? {}) !== 'error') {
                record.lastError = null
                record.failureCount = 0
                record.nextRetryWait = null
            }
            return
        }

        if (record.inFlight) return
        if (trigger === 'heartbeat' && waitBlocks(record.nextRetryWait, this.now())) {
            return
        }

        await this.pushToMachine(machineId, config, { force: false, throwOnError: false })
    }

    private async pushToMachine(
        machineId: string,
        config: HubAgentModelConfig,
        options: { force: boolean; throwOnError: boolean }
    ): Promise<ApplyAgentModelConfigResponse | null> {
        const record = this.getOrCreateRecord(machineId)
        if (record.inFlight) {
            if (!options.force) {
                return await record.inFlight
            }
            await record.inFlight.catch(() => null)
        }

        const request: ApplyAgentModelConfigRequest = {
            revision: config.revision,
            profile: resolveEffectiveProfile(config, machineId),
            ...(options.force ? { force: true } : {}),
        }

        const run = (async (): Promise<ApplyAgentModelConfigResponse | null> => {
            try {
                const response = await this.deps.applyToMachine(machineId, request)
                if (response.ok) {
                    this.deps.onApplied?.(machineId, response)
                }
                const report = responseToReport(response)
                record.lastReport = report
                record.lastSyncAt = response.appliedAt || this.now()
                if (response.ok) {
                    record.lastError = null
                    record.failureCount = 0
                    record.nextRetryWait = null
                } else {
                    const errMsg = response.error
                        ?? firstFlavorError(response.flavors)
                        ?? 'Runner failed to apply model configuration'
                    record.lastError = clampError(errMsg)
                    record.failureCount += 1
                    record.nextRetryWait = waitFor('model-config:retry', this.computeBackoffMs(record.failureCount), this.now(), 'retry')
                }
                return response
            } catch (error) {
                const message = error instanceof Error ? error.message : 'Failed to push model configuration'
                record.lastError = clampError(message)
                record.failureCount += 1
                record.nextRetryWait = waitFor('model-config:retry', this.computeBackoffMs(record.failureCount), this.now(), 'retry')
                if (options.throwOnError) {
                    throw error
                }
                return null
            }
        })()

        // Track inFlight without causing unhandled rejections when throwOnError=true.
        const tracked = run.catch(() => null)
        record.inFlight = tracked
        try {
            return await run
        } finally {
            if (record.inFlight === tracked) {
                record.inFlight = null
            }
        }
    }

    /** Saving and applying by hand are refused while the catalog is in charge, and once one was used. */
    private async refuseWhileCatalogInCharge(): Promise<void> {
        const config = await this.deps.readConfig()
        if (config?.steppedAside || await this.deps.catalogActive?.()) throw new AgentModelConfigRetiredError()
    }

    /**
     * Save a new configuration under the coordinator lock and fan out to all
     * online capable machines in parallel. Nothing is saved while a model
     * catalog is in charge, or was used: the two ways of one hub.
     */
    async saveAndFanOut(
        saveFn: () => Promise<HubAgentModelConfig>
    ): Promise<{ config: HubAgentModelConfig; machines: AgentModelConfigMachineStatus[] }> {
        return await this.withSaveLock(async () => {
            await this.refuseWhileCatalogInCharge()
            const config = await saveFn()

            // Fresh revision resets backoff state across all machines.
            for (const record of this.records.values()) {
                record.failureCount = 0
                record.nextRetryWait = null
                record.lastError = null
            }

            const machines = this.deps.listMachines()
            const targets = machines.filter((machine) =>
                machine.active && machineHasCapability(machine, this.records.get(machine.id))
            )

            await Promise.allSettled(
                targets.map((machine) =>
                    this.pushToMachine(machine.id, config, { force: false, throwOnError: false })
                )
            )

            return {
                config,
                machines: this.buildStatuses(this.deps.listMachines(), config),
            }
        })
    }

    /**
     * Explicitly re-apply the current hub config to one machine (operator click).
     * Bypasses drift suppression and backoff; throws RPC errors to the route.
     */
    async reapplyMachine(machineId: string): Promise<{
        machine: AgentModelConfigMachineStatus
        applyResult: ApplyAgentModelConfigResponse
    }> {
        await this.refuseWhileCatalogInCharge()
        const config = await this.deps.readConfig()
        if (!config) {
            throw new AgentModelConfigNotConfiguredError()
        }
        const applyResult = await this.pushToMachine(machineId, config, {
            force: true,
            throwOnError: true,
        })
        if (!applyResult) {
            throw new Error('Failed to apply model configuration')
        }
        const machine = this.deps.getMachine(machineId)
        const status = machine
            ? this.buildMachineStatus(machine, config)
            : {
                machineId,
                name: machineId,
                online: false,
                capable: true,
                state: 'offline' as const,
                appliedRevision: applyResult.revision,
                targetRevision: config.revision,
                lastSyncAt: applyResult.appliedAt,
                lastError: applyResult.error ?? null,
                flavors: responseToReport(applyResult).flavors,
            }
        return { machine: status, applyResult }
    }

    /**
     * What saving `input` would do on every machine, asked of the runners
     * themselves (a dry run there writes nothing). Machines that are away or
     * too old are listed as such.
     */
    async preview(input: UpdateAgentModelConfigRequest): Promise<PreviewAgentModelConfigResponse> {
        const current = await this.deps.readConfig()
        const candidate = normalizeAgentModelConfigInput(input)
        const revision = (current?.revision ?? 0) + 1
        const machines = this.deps.listMachines()
        const previewed: PreviewAgentModelConfigMachine[] = await Promise.all(machines.map(async (machine) => {
            const base = {
                machineId: machine.id,
                name: machineLabel(machine),
                online: machine.active === true,
                capable: machineHasCapability(machine, this.records.get(machine.id)),
            }
            if (!base.online) return { ...base, outcome: 'offline' as const, flavors: {} }
            if (!base.capable) return { ...base, outcome: 'needs-upgrade' as const, flavors: {} }
            try {
                const response = await this.deps.applyToMachine(machine.id, {
                    revision,
                    profile: resolveEffectiveProfile(candidate, machine.id),
                    dryRun: true,
                })
                return {
                    ...base,
                    outcome: 'previewed' as const,
                    flavors: (response.flavors ?? {}) as Partial<Record<AgentModelConfigFlavor, AgentModelFlavorApplyResult>>,
                    ...(response.error ? { error: clampError(response.error) } : {}),
                }
            } catch (error) {
                return { ...base, outcome: 'error' as const, flavors: {}, error: clampError(error instanceof Error ? error.message : 'The runner did not answer') }
            }
        }))
        return {
            revision,
            machines: previewed.sort((a, b) => a.name.localeCompare(b.name) || a.machineId.localeCompare(b.machineId)),
        }
    }

    async getStatus(): Promise<{
        config: HubAgentModelConfig | null
        machines: AgentModelConfigMachineStatus[]
    }> {
        const config = await this.deps.readConfig()
        return {
            config,
            machines: this.buildStatuses(this.deps.listMachines(), config),
        }
    }

    buildStatuses(
        machines: Machine[],
        config: HubAgentModelConfig | null
    ): AgentModelConfigMachineStatus[] {
        return machines
            .map((machine) => this.buildMachineStatus(machine, config))
            .sort((a, b) => a.name.localeCompare(b.name) || a.machineId.localeCompare(b.machineId))
    }

    buildMachineStatus(
        machine: Machine,
        config: HubAgentModelConfig | null
    ): AgentModelConfigMachineStatus {
        const record = this.records.get(machine.id)
        const online = machine.active === true
        const capable = machineHasCapability(machine, record)
        const report = record?.lastReport ?? null
        const appliedRevision = report ? report.revision : null
        const targetRevision = config ? config.revision : null
        const flavors = report?.flavors ?? {}

        let state: MachineModelConfigSyncState
        if (!config) {
            state = 'inert'
        } else if (!online) {
            state = 'offline'
        } else if (!capable) {
            state = 'needs-upgrade'
        } else if (record?.inFlight) {
            state = 'pending'
        } else if (appliedRevision === null || appliedRevision < config.revision) {
            state = record?.lastError ? 'error' : 'pending'
        } else {
            state = summarizeFlavorStates(flavors)
        }

        return {
            machineId: machine.id,
            name: machineLabel(machine),
            ...(machine.metadata?.host ? { host: machine.metadata.host } : {}),
            ...(machine.metadata?.platform ? { platform: machine.metadata.platform } : {}),
            online,
            capable,
            state,
            appliedRevision,
            targetRevision,
            lastSyncAt: record?.lastSyncAt ?? null,
            lastError: record?.lastError ?? firstFlavorError(flavors),
            flavors,
        }
    }
}
