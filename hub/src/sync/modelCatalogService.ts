import { z } from 'zod'
import { MACHINE_CAPABILITIES, type AgentFlavor } from '@berry/protocol'
import {
    MODEL_CATALOG_READ_VERSION,
    MODEL_RELAY_AUDIT_DAYS,
    ModelLaunchPlanSchema,
    catalogRouteName,
    claudeCatalogValue,
    claudeModelString,
    dshModelValue,
    parseClaudeCatalogValue,
    parseDshModelValue,
    sourceIdOfCatalogRoute,
    type AddModelCatalogModelRequest,
    type CollectModelSetupRequest,
    type CollectModelSetupResponse,
    type CollectModelSetupV2Response,
    type CollectModelSetupV3Response,
    type ModelCallAuditResponse,
    type ModelLaunchPlan,
    type ModelCatalog,
    type ModelCatalogAgent,
    type ModelCatalogMachineStatus,
    type ModelCatalogModel,
    type ModelCatalogSource,
    type ModelCatalogStatusResponse,
    type ProbeModelSourcesRequest,
    type ProbeModelSourcesResponse,
    type SetModelCatalogModelsShownRequest,
    type UpdateModelCatalogModelRequest,
    type UpdateModelCatalogSourceRequest,
} from '@berry/protocol/modelCatalog'
import type { ClaudeModelsResponse, DshModelsResponse } from '@berry/protocol/apiTypes'
import {
    acknowledgeUnreadableCatalog,
    canonicalGatewayId,
    disableModelCatalog,
    machineGroups,
    machineReportOf,
    machinesHoldingOf,
    machinesUsingModel,
    mergeCollectedSetup,
    mergeProbedModels,
    readModelCatalogDisabled,
    readModelCatalogFromSettings,
    readModelCatalogUnreadable,
    readdressSource,
    gatewayNameTaken,
    normalizeGatewayUrl,
    readModelCatalogState,
    removeMachine,
    removeModel,
    removeSource,
    setUnreadableCatalogAside,
    updateModelCatalog,
    upsertModel,
    type ModelCatalogMutation,
} from '../config/modelCatalog'
import type { Settings } from '../config/settings'
import type { ModelRelayService } from '../relay/modelRelay'
import type { RpcRegisterEvent } from '../socket/handlers/cli'
import type { Machine } from './machineCache'
import { ModelReachabilityCache } from './modelReachability'
import {
    buildModelLaunchPlan,
    claudePickerRows,
    dshPickerRows,
    isActiveFor,
    type CatalogPlan,
    type CurrentModel,
    type OnlineLookup,
} from './modelCatalogPlans'

/**
 * One model list for every machine.
 *
 * When a runner that can be read connects, the hub reads which gateways and
 * models that machine uses and holds keys for, and folds them into the
 * catalog, then tries, from that machine, the gateways it holds a key for.
 * From then on the hub answers that machine's model pickers itself, and every
 * session it starts (or switches) carries a launch plan: the gateways and the
 * models the session's agent process needs. Runners that cannot be read are
 * left exactly as they were.
 *
 * No key passes through here. A launch plan names a gateway and says whether
 * the machine holds its key; for a gateway it does not, the hub's relay gives
 * the session a token (the machine that holds the key makes the call). Log
 * lines name machines, sources and revisions, nothing else.
 *
 * A machine is read again when its runner says the files that hold its setup
 * changed (another tool rewrote them), so that the list follows what that
 * machine runs on.
 */

const RECOLLECT_AFTER_MS = 7 * 24 * 60 * 60 * 1000
const REPROBE_EVERY_MS = 10 * 60 * 1000
/** An online machine is read again this often, whatever its runner said of its files: the list follows what the machine has, even when a change went unseen. */
const RECOLLECT_EVERY_MS = 10 * 60 * 1000
/** Another tool rewrote a machine's setup files: the machine is read again at most this often. */
const RECOLLECT_AT_MOST_EVERY_MS = 60 * 1000
/** A read that keeps failing for the same change is tried this many times, then left alone until the files change again. */
const RECOLLECT_ATTEMPTS = 3
const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/

export interface ModelCatalogServiceDeps {
    dataDir: () => string | null
    collect: (machineId: string, request: CollectModelSetupRequest) => Promise<CollectModelSetupResponse | CollectModelSetupV2Response | CollectModelSetupV3Response>
    probe: (machineId: string, request: ProbeModelSourcesRequest) => Promise<ProbeModelSourcesResponse>
    listMachines: () => Machine[]
    getMachine: (machineId: string) => Machine | undefined
    getSession: (sessionId: string) => { active?: boolean; metadata?: { modelSourceId?: string; capabilities?: { modelRelay?: boolean; modelCatalogRoutes?: boolean } | null } | null } | undefined
    /** The catalog changed on disk, so what the pickers show changed with it. */
    onCatalogChanged: (change: { catalog: ModelCatalog | null }) => void
    /** Calls between runners: gives a session its token for the gateways whose key is on another machine. Absent in a hub without the relay. */
    relay?: ModelRelayService | null
    now?: () => number
    /**
     * Whether a launch plan fits the contract, as the hub checks every plan before it hands it out. Default: the
     * contract's own schema. Given so that what happens to a plan that does not fit can be told apart from the plans.
     */
    launchPlanParses?: (launch: ModelLaunchPlan) => boolean
}

export interface SpawnPlanContext {
    machineId: string
    agent: AgentFlavor
    model?: string | null
    /** The hub's id of the session being started or resumed. */
    sessionId?: string
    /** `switch` when the model was picked just now (see `CatalogPlanInput.purpose`). */
    purpose?: 'spawn' | 'switch'
    /** With `switch`: the model the session is on now, as stored (see `CatalogPlanInput.wasModel`). */
    wasModel?: string | null
    /**
     * The plan is for a process the machine's runner is about to start: one of an
     * earlier build is ended first (the hub does that for a dsh session of a machine
     * whose own routes it writes back beside the catalog's, see
     * `wantsNewDshProcess`). What the running process could take is then not asked.
     */
    freshProcess?: boolean
}

type CatalogMutation = (current: ModelCatalog | null) => ModelCatalogMutation<null> | null

/**
 * A model was picked that cannot be used where the session runs: the gateway
 * is out of reach from the machine, its key was refused, or the session's
 * agent process was started before the catalog existed and cannot be moved.
 */
export class ModelUnavailableError extends Error {
    readonly reasonCode: string
    constructor(unavailable: { model: string; reasonCode: string }, place = 'on this machine') {
        super(`This model cannot be used ${place} (${unavailable.reasonCode})`)
        this.name = 'ModelUnavailableError'
        this.reasonCode = unavailable.reasonCode
    }
}

/**
 * A change the page asked for that the catalog refuses, with a short code the
 * page can know it by (`gateway-in-use`, `gateway-exists`, `name-taken`,
 * `model-in-use`, `catalog-broken`, `catalog-unreadable`, …) and the status
 * it is answered with. `extra` is put into the answer next to `error` and
 * `code` (for example the machines that hold a gateway's key).
 */
export class ModelCatalogError extends Error {
    constructor(
        readonly code: string,
        message: string,
        readonly status: number = 409,
        readonly extra?: Record<string, unknown>
    ) {
        super(message)
        this.name = 'ModelCatalogError'
    }
}

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 200)

/** Whether a call to a machine failed because nobody there has registered the handler for it (what the hub's RPC layer says as `RPC handler not registered`). */
function handlerNotRegistered(error: unknown): boolean {
    const said = error as { name?: unknown; code?: unknown } | null
    return said?.name === 'RpcTargetMissingError' && said?.code === 'handler-not-registered'
}

/** Why a machine could not be read, as a short code the page puts into words. */
function readErrorCode(error: unknown): string {
    if (error instanceof z.ZodError) return 'bad-answer'
    const name = (error as { name?: unknown } | null)?.name
    if (name === 'RpcTimeoutError') return 'timeout'
    if (name === 'RpcTargetMissingError') return 'runner-not-connected'
    return 'runner-error'
}

const unreadableRefused = (): ModelCatalogError => new ModelCatalogError(
    'catalog-unreadable',
    'A catalog that could not be read was set aside, and nothing is written in its place until this is acknowledged on the page',
    409,
)

/** The one machine a row of the hub's list is — its namespace, host and home directory — or null when the row does not say. */
function identityOf(machine: Machine): string | null {
    const metadata = machine.metadata as { host?: unknown; homeDir?: unknown } | undefined
    const host = typeof metadata?.host === 'string' ? metadata.host.trim() : ''
    const homeDir = typeof metadata?.homeDir === 'string' ? metadata.homeDir.trim() : ''
    return host && homeDir ? `${machine.namespace}|${host}|${homeDir}` : null
}

function machineName(machine: Machine): string {
    const metadata = machine.metadata as { displayName?: unknown; host?: unknown } | undefined
    if (typeof metadata?.displayName === 'string' && metadata.displayName.trim()) return metadata.displayName.trim()
    if (typeof metadata?.host === 'string' && metadata.host.trim()) return metadata.host.trim()
    return machine.id
}

/** A copy of the catalog whose sources and models can be changed in place. */
function copyOf(catalog: ModelCatalog): ModelCatalog {
    return {
        ...catalog,
        sources: catalog.sources.map((source) => ({
            ...source,
            ...(source.claude ? { claude: { ...source.claude } } : {}),
            ...(source.dsh ? { dsh: { ...source.dsh } } : {}),
        })),
        models: catalog.models.map((model) => ({ ...model })),
        machines: { ...catalog.machines },
    }
}

/** The first shown model of a gateway: what a probe names when the gateway lists nothing. */
function probeModelOf(catalog: ModelCatalog, sourceId: string): string | undefined {
    const source = catalog.sources.find((candidate) => candidate.id === sourceId)
    const rows = catalog.models.filter((model) => model.sourceId === sourceId)
    const model: ModelCatalogModel | undefined = rows.find((row) => row.shownInPicker) ?? rows[0]
    if (!model) return undefined
    return source?.claude && model.agents.includes('claude') ? claudeModelString(source, model) : model.model
}

export class ModelCatalogService {
    private deps: ModelCatalogServiceDeps
    /** `undefined` until first read; `null` when no catalog exists. */
    private catalog: ModelCatalog | null | undefined
    /** The first read, while it is under way. */
    private loading: Promise<ModelCatalog | null> | null = null
    /** Why the catalog is not served at all (`null` while it is). */
    private broken: NonNullable<ModelCatalogStatusResponse['broken']> | null = null
    /** A stored catalog could not be read and was set aside; nothing is written before the owner acknowledges that. */
    private unreadablePending = false
    /** The last read of a machine that did not succeed: in memory until the machine has a record to keep it. */
    private readonly lastReadErrors = new Map<string, { at: number; code: string }>()
    /** The name the hub last listed a machine under: what is shown for it once the hub no longer does (until the hub restarts). */
    private readonly hubNames = new Map<string, string>()
    private readonly reachability = new ModelReachabilityCache()
    private readonly inFlight = new Set<string>()
    private readonly probedAt = new Map<string, number>()
    /**
     * Machines whose gateways could not be tried because their runner had not
     * registered the handler for the probe yet (it does when it connects;
     * right after a hub's start the runners are not all back). Not a result —
     * the gateways are tried again as soon as the runner registers it.
     */
    private readonly probeAwaitingHandler = new Set<string>()
    /** The fingerprint of a machine's setup files as its runner last reported it. */
    private readonly latestFingerprint = new Map<string, string>()
    private readonly recollectAt = new Map<string, number>()
    private readonly recollectFailures = new Map<string, { fingerprint: string; count: number }>()
    /**
     * One follow-up per machine at a time, in the order the heartbeats arrived. Without it two heartbeats carrying
     * different fingerprints both read a record that has no standing fingerprint yet and both stamp it as the
     * standing one: the change is taken for the baseline and no read happens, which is the one thing this path
     * exists to notice. Two heartbeats apart the ordering does not matter; the same instant is what did.
     */
    private readonly following = new Map<string, Promise<void>>()
    /**
     * A fingerprint that arrived while it could not be compared — the machine had no record yet, or a read of it was
     * under way. Kept, not dropped: the next fingerprint to arrive may be the change itself, and stamping it as the
     * standing one is exactly how a change gets lost (the read that follows says "nothing to compare with").
     */
    private readonly deferredFingerprint = new Map<string, string>()
    private readonly now: () => number

    constructor(deps: ModelCatalogServiceDeps) {
        this.deps = deps
        this.now = deps.now ?? Date.now
        // Read once now, so that `present` is right from the first heartbeat on.
        void this.load().catch(() => undefined)
    }

    /** Whether a catalog exists. Synchronous: the older per-machine configuration steps aside while the catalog is in charge. Right from the first connection on, since the hub's start waits for `ensureLoaded`. */
    get present(): boolean {
        return this.catalog !== undefined && this.catalog !== null
    }

    /**
     * The catalog once it was read from the settings file (`null` when there is
     * none). The hub's start awaits this before it takes any connection, so no
     * socket, runner or page can be answered before the catalog is known — and
     * so the relay has the gateways before a runner's relay socket can open.
     * Asked again, it answers with what was read.
     */
    ensureLoaded(): Promise<ModelCatalog | null> {
        return this.broken ? Promise.resolve(null) : (this.loading ?? Promise.resolve(this.catalog ?? null))
    }

    /**
     * The hub's start could not take the keys an earlier version stored out
     * of the settings file: nothing of the catalog is read, changed, planned or
     * relayed until that is fixed and the hub restarted. The settings page is
     * told why (`broken` in the status); the catalog's changes answer 503.
     */
    markBroken(reason: NonNullable<ModelCatalogStatusResponse['broken']>): void {
        this.broken = reason
        this.catalog = null
        this.unreadablePending = false
        this.deps.relay?.setCatalog(null)
    }

    private assertServable(): void {
        if (this.broken) throw new ModelCatalogError('catalog-broken', `The model catalog is not served on this hub: ${this.broken}`, 503)
    }

    private warn(message: string): void {
        console.warn(`[MODEL CATALOG] ${message}`)
    }

    private async load(): Promise<ModelCatalog | null> {
        if (this.broken) return null
        if (this.catalog !== undefined) return this.catalog
        if (!this.loading) {
            this.loading = (async () => {
                const dataDir = this.deps.dataDir()
                let read: ModelCatalog | null = null
                if (dataDir) {
                    const state = await readModelCatalogState(dataDir)
                    // Marked broken while this read was under way (the hub's start could not take the stored keys out):
                    // the catalog is not touched. One that cannot be read is not set aside either — it may be the very
                    // one that still holds the keys, and the migration, when it is tried again, only looks at the catalog itself.
                    if (this.broken) read = null
                    else if (state.kind === 'ok') {
                        read = state.catalog
                        // What reading put right (spellings of one address merged, a gateway folded into the one that took it
                        // over) is written back once, so that the file says what is served.
                        if (!state.settled) await this.settleStored(dataDir)
                    }
                    else if (state.kind === 'unreadable') {
                        // Said with where it does not fit the contract, never with what is in it; set aside whole.
                        console.error(`[MODEL CATALOG] the stored catalog cannot be read (it does not fit the contract at ${state.paths.slice(0, 5).join(', ')}); it is set aside under "modelCatalogUnreadable", and nothing is written in its place until this is acknowledged on the page`)
                        try {
                            await setUnreadableCatalogAside(dataDir, state.raw, this.now)
                            this.unreadablePending = true
                        } catch (error) {
                            // Not set aside, and not "there is no catalog" either: the old one is still where it was, and the
                            // next write would go over it. The catalog is broken until the hub is restarted with its settings
                            // writable again (the start then sets it aside).
                            console.error(`[MODEL CATALOG] the stored catalog cannot be read, and could not be set aside (${describe(error)}): the catalog is not served, and nothing is written over the old one, until the hub is restarted with its settings writable again`)
                            this.markBroken('unreadable-not-set-aside')
                        }
                    }
                }
                this.catalog = this.broken ? null : read
                this.deps.relay?.setCatalog(this.catalog)
                return this.catalog
            })().finally(() => { this.loading = null })
        }
        return await this.loading
    }

    /** Writes the file as this version reads it, changing nothing of it: the stored catalog becomes what is served. */
    private async settleStored(dataDir: string): Promise<void> {
        try {
            await updateModelCatalog<null>(dataDir, (current) => (current ? { catalog: readModelCatalogFromSettings({ modelCatalog: current } as Settings), result: null } : null), this.now)
        } catch (error) {
            this.warn(`the stored catalog could not be written back as it reads now: ${describe(error)}`)
        }
    }

    /**
     * Whether the owner switched the catalog off. It stays off until a machine
     * is read from the page. Read from the settings file (cached, refreshed on
     * every write) rather than kept here, so it can never disagree with what
     * a restart of the hub would find.
     */
    private async isSwitchedOff(): Promise<boolean> {
        const dataDir = this.deps.dataDir()
        return dataDir ? await readModelCatalogDisabled(dataDir) : false
    }

    /**
     * A catalog that could not be read was set aside and the owner has not
     * acknowledged it. Kept in memory while the hub runs, and read from the
     * settings file otherwise — so a hub that restarts still knows, and still
     * writes nothing in its place.
     */
    private async isUnreadable(): Promise<boolean> {
        if (this.unreadablePending) return true
        const dataDir = this.deps.dataDir()
        if (!dataDir) return false
        try {
            return await readModelCatalogUnreadable(dataDir)
        } catch {
            return false
        }
    }

    private async commit(mutate: CatalogMutation): Promise<ModelCatalog | null> {
        const dataDir = this.deps.dataDir()
        if (!dataDir) return await this.load()
        const outcome = await updateModelCatalog<null>(dataDir, mutate, this.now)
        if (outcome.refused) throw unreadableRefused()
        this.catalog = outcome.catalog
        this.deps.relay?.setCatalog(outcome.catalog)
        if (outcome.changed) this.deps.onCatalogChanged({ catalog: outcome.catalog })
        return outcome.catalog
    }

    /**
     * The runner of the hub's own namespace holds its machine's keys itself, tells of them without
     * their values, and starts sessions from a launch plan that carries none. A runner of an
     * earlier build is not read (its answer would hold keys) and its sessions start as they did
     * before the catalog.
     */
    private capable(machine: Machine | undefined): machine is Machine {
        return machine?.namespace === 'default' && machine.metadata?.capabilities?.includes(MACHINE_CAPABILITIES.ModelRelay) === true
    }

    /**
     * The machine's runner tells each of its machine's own dsh routes whole,
     * and starts a dsh session with the catalog's routes written back beside
     * them: on a machine whose own routes another tool wrote, every model of
     * the catalog can be offered to its sessions. A runner of an earlier build
     * cannot (a patch replaces that row whole); such a machine's sessions are
     * offered what lies on its own routes, as before.
     */
    private besideCapable(machine: Machine | undefined): boolean {
        return machine?.namespace === 'default' && machine.metadata?.capabilities?.includes(MACHINE_CAPABILITIES.ModelCatalogBesideOwnRoutes) === true
    }

    /**
     * Whether a plan for a session on this machine may write the machine's own
     * dsh routes back beside the catalog's. A session that is running has a
     * process of one build or the other, and one of an earlier build would
     * refuse such a plan whole: its own word is taken. A session being started
     * (or opened again) gets a process of its machine's runner.
     */
    /**
     * Whether a dsh session of this machine that runs in a process of an earlier
     * build needs that process replaced to be offered every model of the catalog:
     * the machine's own dsh routes another tool wrote (only there is a process of
     * an earlier build short of models — it cannot be given them beside the
     * catalog's routes), and its runner writes them back beside the catalog's, so a
     * process it starts is not short. Read from the catalog as it stands.
     */
    async wantsNewDshProcess(machineId: string): Promise<boolean> {
        const catalog = await this.load()
        const dsh = catalog?.machines[machineId]?.dsh
        if (!catalog || dsh?.status !== 'routes') return false
        if (!this.besideCapable(this.deps.getMachine(machineId))) return false
        // Read before its runner could tell its routes whole: the plan for the next process could not carry them
        // beside the catalog's either, so that process is kept until the machine is read again (as a registering
        // runner makes it).
        return (dsh.ownRoutes ?? []).every((route) => route.config !== undefined)
    }

    private canMountBeside(machineId: string, sessionId: string | undefined): boolean {
        const machine = this.deps.getMachine(machineId)
        if (!this.besideCapable(machine)) return false
        const session = sessionId ? this.deps.getSession(sessionId) : undefined
        return session?.active === true ? session.metadata?.capabilities?.modelCatalogRoutes === true : true
    }

    private isActive(catalog: ModelCatalog, machineId: string, agent: ModelCatalogAgent): boolean {
        return this.capable(this.deps.getMachine(machineId)) && isActiveFor(catalog, machineId, agent)
    }

    /** The gateways a machine holds a key for, as it was read: the one Claude Code uses, and those its dsh routes were filed under. */
    holdsOf(catalog: ModelCatalog, machineId: string): { claude: string | null; dsh: string[] } {
        const machine = catalog.machines[machineId]
        return {
            claude: machine?.claude?.ownSourceId ?? null,
            dsh: [...new Set([machine?.dsh?.ownSourceId, ...(machine?.dsh?.ownRoutes ?? []).map((route) => route.sourceId)].filter((id): id is string => Boolean(id)))],
        }
    }

    /** The relay, once the hub has one; the catalog it knows of is handed to it right away. */
    setRelay(relay: ModelRelayService): void {
        this.deps = { ...this.deps, relay }
        void this.load().then((catalog) => relay.setCatalog(catalog)).catch(() => undefined)
    }

    /** The hub's record of the calls that went through its entry — and, with it, what the entry only counted (refused for want of a token, rate-limited), which is no machine's. */
    async calls(machineId?: string): Promise<ModelCallAuditResponse> {
        const relay = this.deps.relay
        if (!relay) return { retainedDays: MODEL_RELAY_AUDIT_DAYS, calls: [] }
        const catalog = await this.load()
        // A machine the catalog knows but the hub does not list any more is still one to show calls of.
        const known = relay.recentCalls(200, machineId && !catalog?.machines[machineId] ? undefined : machineId)
        return {
            retainedDays: MODEL_RELAY_AUDIT_DAYS,
            calls: machineId ? known.filter((row) => row.caller === machineId || row.provider === machineId) : known,
            ...(relay.refusedWithoutToken ? { refusedWithoutToken: relay.refusedWithoutToken() } : {}),
            ...(relay.rateLimited ? { rateLimited: relay.rateLimited() } : {}),
        }
    }

    // -----------------------------------------------------------------------
    // Reading machines
    // -----------------------------------------------------------------------

    handleRpcRegister(event: RpcRegisterEvent): void {
        if (this.broken || event.namespace !== 'default') return
        // The machine can be asked about its gateways now: what could not be tried before is tried at once.
        if (event.method === 'probe-model-sources' && this.probeAwaitingHandler.delete(event.machineId)) {
            void this.probeMachine(event.machineId, true).catch(() => undefined)
            return
        }
        if (event.method !== 'collect-model-setup') return
        void this.ensureCollected(event.machineId).catch(() => undefined)
    }

    /**
     * On every heartbeat: forget machines that went away, try the gateways
     * again from the ones that are up when their last answer is ten minutes
     * old or a gateway has been added since, and read a machine again whose
     * setup files changed since it was read.
     */
    handleMachineAlive(machineId: string, online: boolean, setupFingerprint?: string): void {
        if (this.broken) return
        this.reachability.notePresence(machineId, online, this.now())
        if (online) {
            // A machine back that was forgotten is a machine new to the hub again.
            void this.unforgetMachine(machineId)
            // And one that is the same machine as a row that is away: that row is a ghost (it registered again under another id).
            void this.forgetGhosts()
        }
        if (online && setupFingerprint && FINGERPRINT_PATTERN.test(setupFingerprint)) {
            this.latestFingerprint.set(machineId, setupFingerprint)
            void this.followSetupChange(machineId, setupFingerprint).catch(() => undefined)
        }
        if (!online) return
        void this.readIfStale(machineId).catch(() => undefined)
        void this.probeMachine(machineId).catch(() => undefined)
    }

    /**
     * Reads an online machine again when its last read is a while ago, whatever its runner said of its files: the list
     * is what the machine has now, even after a change that left no trace the runner looks for. Not while the owner
     * has the catalog switched off, and not a machine that was never read (that is `ensureCollected`'s to do).
     */
    private async readIfStale(machineId: string): Promise<void> {
        if (this.inFlight.has(`collect:${machineId}`) || !this.capable(this.deps.getMachine(machineId))) return
        const record = (await this.load())?.machines[machineId]
        if (!record || this.now() - record.collectedAt < RECOLLECT_EVERY_MS) return
        if (await this.isSwitchedOff()) return
        await this.collectMachine(machineId)
    }

    /**
     * Machines the hub lists that are away while the same machine is online under another id (its runner
     * registered again: the row of before is a ghost), and machines the owner forgot while they were away.
     * Neither is listed, and a ghost's record goes.
     */
    private superseded(): Set<string> {
        const all = this.deps.listMachines()
        const online = new Set(all.filter((machine) => machine.active).map(identityOf).filter((id): id is string => id !== null))
        return new Set(all.filter((machine) => !machine.active && identityOf(machine) !== null && online.has(identityOf(machine)!)).map((machine) => machine.id))
    }

    /** The records of ghosts are taken out of the catalog (their gateways are held by the machine that is really there). */
    private async forgetGhosts(): Promise<void> {
        const ghosts = this.superseded()
        if (ghosts.size === 0) return
        await this.commit((current) => {
            if (!current || ![...ghosts].some((id) => current.machines[id])) return null
            const next = copyOf(current)
            for (const id of ghosts) removeMachine(next, id)
            return { catalog: next, result: null }
        }).catch(() => undefined)
    }

    /** A machine the owner forgot is back: remembered again from now on. */
    private async unforgetMachine(machineId: string): Promise<void> {
        await this.commit((current) => {
            if (!current?.forgotten?.includes(machineId)) return null
            const forgotten = current.forgotten.filter((id) => id !== machineId)
            const next = copyOf(current)
            if (forgotten.length === 0) delete next.forgotten
            else next.forgotten = forgotten
            return { catalog: next, result: null }
        }).catch(() => undefined)
    }

    /**
     * The runner says the files that hold the machine's setup do not stand as
     * they did when it was read. The machine is read again, at most once a
     * minute; a read that keeps failing for the same change is given up on
     * until the files change again. Nothing happens while the owner has the
     * list switched off.
     */
    private followSetupChange(machineId: string, fingerprint: string): Promise<void> {
        const previous = this.following.get(machineId) ?? Promise.resolve()
        const next = previous
            .then(() => this.followSetupChangeNow(machineId, fingerprint))
            .catch(() => undefined)
            .finally(() => {
                if (this.following.get(machineId) === next) this.following.delete(machineId)
            })
        this.following.set(machineId, next)
        return next
    }

    /** The work of one follow-up, run in the machine's own queue (see `following`). */
    private async followSetupChangeNow(machineId: string, fingerprint: string): Promise<void> {
        const record = (await this.load())?.machines[machineId]
        // Nothing to compare with *yet*: the machine has no record (its first read is still under way) or that read is
        // in flight. Held instead of dropped — see `deferredFingerprint`, and `resumeFingerprint` calls this again.
        if (!record || record.readWith !== MODEL_CATALOG_READ_VERSION || this.inFlight.has(`collect:${machineId}`)) {
            this.deferredFingerprint.set(machineId, fingerprint)
            return
        }
        if (record.setupFingerprint === fingerprint) return
        if (record.setupFingerprint === undefined) {
            // Nothing to compare with (the read came before the first heartbeat that carried one): this is taken as the standing.
            await this.stampFingerprint(machineId, fingerprint)
            return
        }
        // A read of this machine is under way: whether it saw the change is known when it is written. Not an attempt.
        if (this.inFlight.has(`collect:${machineId}`)) return
        if (await this.isSwitchedOff()) return
        const failures = this.recollectFailures.get(machineId)
        if (failures?.fingerprint === fingerprint && failures.count >= RECOLLECT_ATTEMPTS) return
        const last = this.recollectAt.get(machineId)
        const now = this.now()
        if (last !== undefined && now - last < RECOLLECT_AT_MOST_EVERY_MS) return
        this.recollectAt.set(machineId, now)
        // Counted as it is asked for, so that a read still under way cannot be asked for twice.
        this.recollectFailures.set(machineId, { fingerprint, count: failures?.fingerprint === fingerprint ? failures.count + 1 : 1 })
        const read = await this.collectMachine(machineId)
        if (read && (await this.load())?.machines[machineId]?.setupFingerprint === fingerprint) this.recollectFailures.delete(machineId)
    }

    /** A read of this machine just finished: compare the fingerprint that arrived during it, if any. */
    private resumeFingerprint(machineId: string): void {
        const fingerprint = this.deferredFingerprint.get(machineId)
        if (fingerprint === undefined) return
        this.deferredFingerprint.delete(machineId)
        void this.followSetupChange(machineId, fingerprint)
    }

    private async stampFingerprint(machineId: string, fingerprint: string): Promise<void> {
        await this.commit((current) => {
            const machine = current?.machines[machineId]
            if (!current || !machine || machine.setupFingerprint === fingerprint) return null
            return { catalog: { ...current, machines: { ...current.machines, [machineId]: { ...machine, setupFingerprint: fingerprint } } }, result: null }
        })
    }

    /** A gateway the machine has not been asked about yet (added after it was last probed, or while it was away). */
    private hasUnprobedSources(catalog: ModelCatalog, machineId: string): boolean {
        const holds = this.holdsOf(catalog, machineId)
        return catalog.sources.some((source) =>
            !this.reachability.get(machineId, source.id)
            && ((source.claude && holds.claude === source.id) || (source.dsh && holds.dsh.includes(source.id))))
    }

    /**
     * Read a machine the first time it is seen (and once a week after that),
     * then try the gateways from it. Not while the owner has the catalog
     * switched off: a runner that restarts does not bring it back. A machine
     * read by an earlier version (its answer said less, or said it with keys
     * in it) is read again when a runner of this one registers.
     */
    async ensureCollected(machineId: string): Promise<void> {
        if (!this.capable(this.deps.getMachine(machineId))) return
        if (await this.isSwitchedOff()) return
        const catalog = await this.load()
        const record = catalog?.machines[machineId]
        if (record && this.now() - record.collectedAt < RECOLLECT_AFTER_MS) {
            const fromOlderAnswer = record.readWith !== MODEL_CATALOG_READ_VERSION
            // A machine whose own dsh routes another tool wrote, read before its runner could tell them whole: read again, so that
            // the catalog's routes can be written beside them (what was read is kept until then).
            const withoutDefinitions = record.dsh?.status === 'routes' && this.besideCapable(this.deps.getMachine(machineId))
                && (record.dsh.ownRoutes ?? []).some((route) => route.config === undefined)
            if (!fromOlderAnswer && !withoutDefinitions) {
                await this.probeMachine(machineId)
                return
            }
        }
        await this.collectMachine(machineId)
    }

    /**
     * Read which gateways and models a machine uses and holds keys for now, and fold them
     * into the catalog. Asked for by the owner (`byOwner`, the page's "read
     * again"), this is also what switches a switched-off catalog back on.
     */
    async collectMachine(machineId: string, options: { byOwner?: boolean } = {}): Promise<boolean> {
        const refused = (code: string): ModelCatalogError => new ModelCatalogError(
            code,
            `The gateways and models of machine ${machineId} could not be read (${code})`,
            409,
            { lastReadError: { at: this.now(), code } },
        )
        if (this.broken || await this.isUnreadable()) {
            // Asked for from the page: said. Otherwise simply nothing — the runner is not asked.
            if (options.byOwner) {
                if (this.broken) this.assertServable()
                throw unreadableRefused()
            }
            return false
        }
        const key = `collect:${machineId}`
        const machine = this.deps.getMachine(machineId)
        if (this.inFlight.has(key) || !this.capable(machine)) {
            if (options.byOwner) throw refused(this.inFlight.has(key) ? 'busy' : 'not-capable')
            return false
        }
        this.inFlight.add(key)
        const switchedOn = options.byOwner === true && (await this.isSwitchedOff())
        // Taken before the machine is asked, so that a change during the read is still noticed by the next heartbeat.
        const fingerprint = this.latestFingerprint.get(machineId)
        let read = false
        try {
            // Asked for the shape of answer that carries no key value; only a runner that can give it is read at all. Of one that can
            // write the catalog's routes beside the machine's own, each of the machine's own dsh routes is asked for whole.
            const report = machineReportOf(await this.deps.collect(machineId, { shape: this.besideCapable(machine) ? 3 : 2 }))
            const name = machineName(machine)
            await this.commit((current) => ({ catalog: mergeCollectedSetup(current, machineId, name, report, this.now(), { ...(fingerprint ? { setupFingerprint: fingerprint } : {}), readWith: MODEL_CATALOG_READ_VERSION }), result: null, ...(switchedOn ? { switchedOnByOwner: true } : {}) }))
            read = true
            // Read: an earlier failure is no longer "the last read".
            this.lastReadErrors.delete(machineId)
        } catch (error) {
            // Refused because a catalog that could not be read waits for the owner: not a failure of the runner's.
            if (error instanceof ModelCatalogError && error.code === 'catalog-unreadable') throw error
            const code = readErrorCode(error)
            this.warn(`could not read the gateways and models of machine ${machineId}: ${describe(error)}`)
            await this.noteReadError(machineId, code)
            if (options.byOwner) throw refused(code)
        } finally {
            // The reading is over; the probing below can take a while, and a change that comes meanwhile is not to wait for it.
            this.inFlight.delete(key)
            // ...and a fingerprint that arrived while the read was under way is compared now, against what it wrote.
            this.resumeFingerprint(machineId)
        }
        // Switched back on by this read: the other machines that are up are read again too, so the list is whole at once.
        if (switchedOn) {
            for (const machine of this.deps.listMachines()) {
                if (machine.id !== machineId && machine.active === true && this.capable(machine)) {
                    void this.ensureCollected(machine.id).catch(() => undefined)
                }
            }
        }
        await this.probeMachine(machineId, true)
        // This machine may have brought a gateway the others have not tried yet.
        await this.reprobeAll(machineId)
        return read
    }

    /** Remember a read that did not succeed: for the page, and on the machine's record when it has one (so the hub's restart keeps it). */
    private async noteReadError(machineId: string, code: string): Promise<void> {
        const failure = { at: this.now(), code }
        this.lastReadErrors.set(machineId, failure)
        await this.commit((current) => {
            const record = current?.machines[machineId]
            if (!current || !record) return null
            return { catalog: { ...current, machines: { ...current.machines, [machineId]: { ...record, lastReadError: failure } } }, result: null }
        }).catch(() => undefined)
    }

    /**
     * Try, from one machine, the gateways it holds a key for — with that key, which
     * stays on the machine — and read the models each lists. Nothing is asked
     * about the other gateways: they are reached through the machines that hold
     * their keys. Says why nothing was tried, with a short code — `handlers-not-registered`
     * when the machine has no handler for the probe yet, which is not a result:
     * the gateways are tried again as soon as it has.
     */
    async probeMachine(machineId: string, force = false): Promise<{ ok: true } | { ok: false; code: string }> {
        if (this.broken) return { ok: false, code: 'catalog-broken' }
        const key = `probe:${machineId}`
        if (this.inFlight.has(key)) return { ok: false, code: 'busy' }
        const machine = this.deps.getMachine(machineId)
        const catalog = await this.load()
        if (!this.capable(machine)) return { ok: false, code: 'not-capable' }
        if (!catalog || !catalog.machines[machineId]) return { ok: false, code: 'not-collected' }
        const holds = this.holdsOf(catalog, machineId)
        const last = this.probedAt.get(machineId)
        if (!force && last !== undefined && this.now() - last < REPROBE_EVERY_MS && !this.hasUnprobedSources(catalog, machineId)) return { ok: false, code: 'not-due' }
        const request: ProbeModelSourcesRequest = {
            sources: catalog.sources
                // Asked about the gateways it holds a key for — never about a loopback gateway of another machine: it is on that machine's own address, reachable only from there.
                .filter((source) => source.machineId !== undefined && source.machineId !== machineId ? false : (source.claude && holds.claude === source.id) || (source.dsh && holds.dsh.includes(source.id)))
                .map((source) => ({
                    id: source.id,
                    baseUrl: source.baseUrl,
                    // How the gateway is asked follows from how dsh reaches it.
                    ...(source.dsh?.protocol ? { protocol: source.dsh.protocol } : {}),
                    ...(probeModelOf(catalog, source.id) ? { probeModel: probeModelOf(catalog, source.id) } : {}),
                })),
        }
        if (request.sources.length === 0) return { ok: false, code: 'nothing-to-probe' }
        this.inFlight.add(key)
        try {
            const response = await this.deps.probe(machineId, request)
            this.probeAwaitingHandler.delete(machineId)
            this.reachability.record(machineId, response.results, this.now())
            this.probedAt.set(machineId, this.now())
            await this.commit((current) => {
                if (!current) return null
                let next = current
                // The latest list each machine got from a gateway: what no holder's list has any more is dropped.
                const listedBy = (machineId: string, sourceId: string, agent: ModelCatalogAgent): string[] | undefined => {
                    const probe = this.reachability.get(machineId, sourceId)?.[agent]
                    return probe?.state === 'reachable' && probe.listedModelIds?.length ? probe.listedModelIds : undefined
                }
                for (const result of response.results) {
                    if (result.claude.state === 'reachable' && result.claude.listedModelIds?.length) {
                        next = mergeProbedModels(next, result.id, 'claude', result.claude.listedModelIds, this.now(), (machineId) => listedBy(machineId, result.id, 'claude')).catalog
                    }
                    if (result.dsh.state === 'reachable' && result.dsh.listedModelIds?.length) {
                        next = mergeProbedModels(next, result.id, 'dsh', result.dsh.listedModelIds, this.now(), (machineId) => listedBy(machineId, result.id, 'dsh')).catalog
                    }
                }
                return { catalog: next, result: null }
            })
            return { ok: true }
        } catch (error) {
            // Nobody on the machine answers the probe yet (its runner registers the handler when it connects; after a
            // hub's start not every runner is back): not a result and not the runner's failure. Tried again once it registers it.
            if (handlerNotRegistered(error)) {
                if (!this.probeAwaitingHandler.has(machineId)) {
                    this.probeAwaitingHandler.add(machineId)
                    // Not a warning: the runner of a machine that is not back yet is to be expected after a start.
                    console.log(`[MODEL CATALOG] the gateways of machine ${machineId} cannot be tried yet: its runner is not back (no handler registered for probe-model-sources); they are tried again as soon as it is`)
                }
                return { ok: false, code: 'handlers-not-registered' }
            }
            this.warn(`could not try the gateways from machine ${machineId}: ${describe(error)}`)
            return { ok: false, code: 'probe-failed' }
        } finally {
            this.inFlight.delete(key)
        }
    }

    /**
     * Read one gateway's model list again: from the machine named, else from
     * the first one that is up and holds a key for it. The page is answered
     * with why it could not be done (`gateway-not-found`, `no-machine-online`,
     * `probe-failed`, `busy`), not with a success.
     */
    async discover(sourceId: string, machineId?: string): Promise<void> {
        this.assertServable()
        const catalog = await this.load()
        if (!catalog) throw new ModelCatalogError('gateway-not-found', 'This gateway is not in the catalog')
        sourceId = canonicalGatewayId(catalog, sourceId)
        if (!catalog.sources.some((source) => source.id === sourceId)) {
            throw new ModelCatalogError('gateway-not-found', 'This gateway is not in the catalog')
        }
        const holdsKey = (id: string): boolean => {
            const holds = this.holdsOf(catalog, id)
            return holds.claude === sourceId || holds.dsh.includes(sourceId)
        }
        const target = machineId
            ?? this.deps.listMachines().find((machine) => machine.active && this.capable(machine) && holdsKey(machine.id))?.id
            ?? Object.keys(catalog.machines).find((id) => this.deps.getMachine(id)?.active === true && holdsKey(id))
        if (!target) throw new ModelCatalogError('no-machine-online', 'No machine that holds a key for this gateway is connected')
        const probed = await this.probeMachine(target, true)
        if (!probed.ok) throw new ModelCatalogError(probed.code, `The models of this gateway could not be discovered from machine ${target} (${probed.code})`)
    }

    /** The runner's relay socket to the hub is connected just now (said by the relay; `false` without one). */
    private relayConnected(machineId: string): boolean {
        const relay = this.deps.relay as { isConnected?: (machineId: string) => boolean } | null | undefined
        return relay?.isConnected?.(machineId) === true
    }

    /**
     * Try the gateways again from every machine that is up and was read.
     * `skip` names a machine that was just probed (it is in flight or fresh).
     */
    private async reprobeAll(skip?: string): Promise<void> {
        const catalog = await this.load()
        if (!catalog) return
        const targets = this.deps.listMachines().filter((machine) =>
            machine.id !== skip && machine.active && this.capable(machine) && catalog.machines[machine.id]
        )
        await Promise.all(targets.map((machine) => this.probeMachine(machine.id, true)))
    }

    // -----------------------------------------------------------------------
    // Sessions
    // -----------------------------------------------------------------------

    /**
     * The gateway a session names, as the catalog holds it now: an id that was
     * merged into another gateway when the catalog was read is that gateway's
     * (a former id of it). Nothing else is put right here on the hub's own: a
     * session of one machine that names a loopback gateway of another stays on
     * that gateway — it was put there by a pick, or names the one gateway two
     * machines shared before they were told apart — and is reached through
     * that machine; this machine's gateway at the same address is another
     * service, and moving a session to it would change what it runs on.
     */
    private gatewayNamed(catalog: ModelCatalog, sourceId: string | null | undefined, agent?: ModelCatalogAgent): string | null {
        if (!sourceId) return null
        return canonicalGatewayId(catalog, sourceId, agent)
    }

    /** A session's model value with the gateway it names put as the catalog holds it now. */
    private modelNamed(catalog: ModelCatalog, model: string | null | undefined): string | null | undefined {
        if (typeof model !== 'string') return model
        const claude = parseClaudeCatalogValue(model)
        if (claude) {
            const id = this.gatewayNamed(catalog, claude.sourceId, 'claude')
            return id === claude.sourceId ? model : claudeCatalogValue(id!, claude.model)
        }
        const dsh = parseDshModelValue(model)
        const sourceId = dsh ? sourceIdOfCatalogRoute(dsh.route) : null
        if (!dsh || !sourceId) return model
        const id = this.gatewayNamed(catalog, sourceId, 'dsh')
        return id === sourceId ? model : dshModelValue(catalogRouteName(id!), dsh.modelId)
    }

    async planFor(ctx: SpawnPlanContext): Promise<CatalogPlan | null> {
        if (ctx.agent !== 'claude' && ctx.agent !== 'dsh') return null
        const catalog = await this.load()
        if (!catalog || !this.isActive(catalog, ctx.machineId, ctx.agent)) return null
        const session = ctx.sessionId ? this.deps.getSession(ctx.sessionId) : undefined
        // A token belongs to a session: with no session to give it to, only what is on this machine can be used.
        const online = ctx.sessionId ? this.isOnline : (): boolean => false
        // What the session names, as the catalog holds it now (a gateway merged away on read; see `gatewayNamed`).
        const plan = buildModelLaunchPlan({
            catalog,
            machineId: ctx.machineId,
            agent: ctx.agent,
            // The value as stored: the plan finds the gateway it names as the catalog holds it now (see `modelNamed`).
            model: ctx.model ?? null,
            modelSourceId: this.gatewayNamed(catalog, session?.metadata?.modelSourceId ?? null, ctx.agent),
            online,
            purpose: ctx.purpose ?? 'spawn',
            ...(ctx.wasModel !== undefined ? { wasModel: ctx.wasModel } : {}),
            // A live session's process may be one of an earlier build: a model picked for it now is one that process can run —
            // unless that process is ended first and the plan is for the one the runner starts (see `SpawnPlanContext.freshProcess`).
            ...(ctx.purpose === 'switch' && session && ctx.freshProcess !== true ? { canRelay: session.metadata?.capabilities?.modelRelay === true } : {}),
            // The machine's own dsh routes may be written back beside the catalog's: said by the session's process, else by the machine's runner.
            canMountBeside: ctx.freshProcess === true ? this.besideCapable(this.deps.getMachine(ctx.machineId)) : this.canMountBeside(ctx.machineId, ctx.sessionId),
        })
        // A plan the contract would refuse is never handed out: the runner would refuse the whole session
        // ("Invalid session launch plan"). Checked before a session token is asked for.
        const fitsContract = this.deps.launchPlanParses ?? ((launch: ModelLaunchPlan) => ModelLaunchPlanSchema.safeParse(launch).success)
        if (plan.launch && !fitsContract(plan.launch)) {
            const parsed = ModelLaunchPlanSchema.safeParse(plan.launch)
            const why = parsed.success ? 'it did not pass the check the hub was given' : (parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).slice(0, 3).join('; '))
            console.error(`[MODEL CATALOG] the launch plan for a ${ctx.agent} session on machine ${ctx.machineId} does not fit the contract (${why}); it is not handed out and the session starts as without the catalog`)
            return { sourceId: null, ownGateway: false }
        }
        const { relay: needed, ...rest } = plan
        if (!needed || !plan.launch || !ctx.sessionId) return rest
        const relay = this.deps.relay
        if (!relay) return null
        const token = relay.tokenFor({
            sessionId: ctx.sessionId,
            machine: ctx.machineId,
            gateways: needed.sources.map((sourceId) => ({ sourceId, agent: ctx.agent as 'claude' | 'dsh' })),
        })
        return { ...rest, launch: { ...plan.launch, relay: { token, sources: needed.sources } } }
    }

    /**
     * Whether a machine can make a call for a gateway whose key it holds, just
     * now: its runner is connected, and of a build that can make such a call.
     * A runner of an earlier build is connected but cannot (it has no way to
     * be given a session's token), so its gateways are not offered to the
     * other machines until it is updated.
     */
    private isOnline: OnlineLookup = Object.assign(
        (machineId: string): boolean => {
            const machine = this.deps.getMachine(machineId)
            return machine?.active === true && this.capable(machine)
        },
        {
            cannotServe: (machineId: string): boolean => {
                const machine = this.deps.getMachine(machineId)
                return machine?.active === true && !this.capable(machine)
            },
        },
    )

    /** Claude Code's picker on a machine; null when the catalog does not answer for it. */
    async listClaudeModels(machineId: string, current?: CurrentModel): Promise<ClaudeModelsResponse | null> {
        const catalog = await this.load()
        if (!catalog || !this.isActive(catalog, machineId, 'claude')) return null
        return {
            success: true,
            catalogRevision: catalog.revision,
            availableModels: claudePickerRows(catalog, machineId, this.isOnline, this.asTheCatalogNames(catalog, machineId, current)),
        }
    }

    async listDshModels(machineId: string, current?: CurrentModel): Promise<DshModelsResponse | null> {
        const catalog = await this.load()
        if (!catalog || !this.isActive(catalog, machineId, 'dsh')) return null
        // A session on a machine whose own routes another tool wrote, started before its fixed route could be
        // pointed: its process still has the machine's own route, so the runner's list is the true one.
        if (current?.canRelay === false && catalog.machines[machineId]?.dsh?.status === 'routes') return null
        return {
            success: true,
            catalogRevision: catalog.revision,
            availableModels: dshPickerRows(catalog, machineId, this.isOnline, this.asTheCatalogNames(catalog, machineId, current),
                // A session that is running says of its own process; the list of a machine is for sessions it is about to start.
                current?.canBeside ?? this.besideCapable(this.deps.getMachine(machineId))),
        }
    }

    /** A session's current model with the gateway it names put as the catalog holds it now, so its row is the one marked current. */
    private asTheCatalogNames(catalog: ModelCatalog, machineId: string, current?: CurrentModel): CurrentModel | undefined {
        if (!current) return current
        const model = this.modelNamed(catalog, current.model)
        const modelSourceId = this.gatewayNamed(catalog, current.modelSourceId, this.agentOf(current))
        return model === current.model && modelSourceId === (current.modelSourceId ?? null) ? current : { ...current, model, modelSourceId }
    }

    /** The agent a current-model value speaks for: dsh's values are pairs in a string the Claude ones never take. */
    private agentOf(current: CurrentModel): ModelCatalogAgent | undefined {
        return parseDshModelValue(current.model ?? '') ? 'dsh' : parseClaudeCatalogValue(current.model ?? '') ? 'claude' : undefined
    }

    // -----------------------------------------------------------------------
    // The settings page
    // -----------------------------------------------------------------------

    async status(): Promise<ModelCatalogStatusResponse> {
        const catalog = await this.load()
        const machines = new Map<string, Machine | undefined>()
        for (const machine of this.deps.listMachines()) machines.set(machine.id, machine)
        for (const machineId of Object.keys(catalog?.machines ?? {})) {
            if (!machines.has(machineId)) machines.set(machineId, undefined)
        }
        // A ghost's record goes as soon as it is seen; the page then does not list it.
        void this.forgetGhosts().catch(() => undefined)
        const notListed = this.superseded()
        const forgotten = new Set(catalog?.forgotten ?? [])
        const sourceIds = catalog?.sources.map((source) => source.id) ?? []
        const rows: ModelCatalogMachineStatus[] = []
        for (const [machineId, machine] of machines) {
            // The same machine is online under another id, or the owner forgot it while it is away: not listed until it is back.
            if (notListed.has(machineId) || (machine?.active !== true && forgotten.has(machineId))) continue
            const collected = catalog?.machines[machineId]
            const capable = this.capable(machine)
            // The hub no longer lists it: it is gone, not "a runner that needs an upgrade"; its name is the one last read.
            const gone = machine === undefined
            const agentStatus = (agent: ModelCatalogAgent): ModelCatalogMachineStatus['claude'] => {
                const note = collected?.[agent]?.note
                const stored = collected?.[agent]?.status
                const status = gone ? (stored ?? 'not-collected') : (!capable ? 'old-runner' : (stored ?? 'not-collected'))
                return { status, ...(note ? { note } : {}) }
            }
            const hubName = machine ? machineName(machine) : undefined
            if (hubName !== undefined) this.hubNames.set(machineId, hubName)
            rows.push({
                machineId,
                // The hub's name for the machine as it is now; the last one it had once it is gone; else the one it was read under.
                name: hubName ?? this.hubNames.get(machineId) ?? collected?.name ?? machineId,
                online: machine?.active === true,
                capable,
                collectedAt: collected?.collectedAt ?? null,
                lastReadError: collected?.lastReadError ?? this.lastReadErrors.get(machineId) ?? null,
                ...(gone ? { gone: true as const } : {}),
                relayConnected: this.relayConnected(machineId),
                claude: agentStatus('claude'),
                dsh: agentStatus('dsh'),
                reachability: this.reachability.view(machineId, sourceIds),
                holds: catalog ? this.holdsOf(catalog, machineId) : { claude: null, dsh: [] },
                // The groups this machine has, as it lists them itself.
                ...(catalog ? { groups: machineGroups(catalog, machineId) } : {}),
            })
        }
        // Whether the owner switched the catalog off, and whether a catalog waits to be acknowledged, is in the settings file.
        // The page must learn why a broken catalog is not served even when that file cannot be read: best effort then.
        let disabled: boolean | null = null
        let unreadable = this.unreadablePending
        try {
            disabled = await this.isSwitchedOff()
            unreadable = unreadable || await this.isUnreadable()
        } catch (error) {
            if (!this.broken) throw error
        }
        return {
            catalog: catalog
                // A gateway as it is stored: nothing in it is a secret, and no key is shown — there is none to show.
                ? { revision: catalog.revision, updatedAt: catalog.updatedAt, sources: catalog.sources.map((source) => ({ ...source })), models: catalog.models.map((model) => ({ ...model })) }
                : null,
            machines: rows,
            disabled,
            broken: this.broken,
            unreadable,
        }
    }

    /**
     * Forget a machine the hub no longer lists, or one that is away: its record goes, and what was shown only
     * because it used it is not shown any more. A machine the hub still lists is remembered as forgotten, so
     * that it is not listed again until it is back.
     */
    async forgetMachine(machineId: string): Promise<ModelCatalogStatusResponse> {
        this.assertServable()
        let forgot = false
        await this.commit((current) => {
            if (!current) return null
            const listed = this.deps.listMachines().some((machine) => machine.id === machineId)
            if (!current.machines[machineId] && !(listed && !current.forgotten?.includes(machineId))) return null
            forgot = true
            const next = copyOf(current)
            removeMachine(next, machineId)
            if (listed) next.forgotten = [...new Set([...(next.forgotten ?? []), machineId])].slice(-64)
            return { catalog: next, result: null }
        })
        if (forgot) this.logChange(`forgot machine ${machineId}`)
        return await this.status()
    }

    /**
     * Reads every machine the hub lists that is online and can be read — the page's "read again" for all of them: the
     * list is what they have now. The owner's read, as one machine's is: it switches a switched-off catalog back on.
     * A machine that cannot be read is said in the log and left to the next read; the others are read all the same.
     */
    async collectAll(): Promise<ModelCatalogStatusResponse> {
        this.assertServable()
        if (await this.isUnreadable()) throw unreadableRefused()
        let first = true
        for (const machine of this.deps.listMachines()) {
            if (!machine.active || !this.capable(machine)) continue
            try {
                await this.collectMachine(machine.id, first ? { byOwner: true } : {})
            } catch (error) {
                if (error instanceof ModelCatalogError && error.code === 'catalog-unreadable') throw error
                this.warn(`could not read the gateways and models of machine ${machine.id}: ${describe(error)}`)
            }
            first = false
        }
        return await this.status()
    }

    /** The owner saw that the stored catalog could not be read: the set-aside copy stays, and the hub may write a new catalog. */
    async acknowledgeUnreadable(): Promise<ModelCatalogStatusResponse> {
        // Nothing to acknowledge on a broken hub: the catalog was not touched, so nothing was set aside.
        this.assertServable()
        const dataDir = this.deps.dataDir()
        if (dataDir) await acknowledgeUnreadableCatalog(dataDir)
        this.unreadablePending = false
        this.catalog = undefined
        await this.load()
        return await this.status()
    }

    private logChange(what: string): void {
        console.log(`[MODEL CATALOG] the hub owner ${what}`)
    }

    async updateSource(sourceId: string, patch: UpdateModelCatalogSourceRequest): Promise<ModelCatalogStatusResponse> {
        this.assertServable()
        const touchesClaude = patch.fastModel !== undefined || patch.context1m !== undefined
        await this.commit((current) => {
            if (!current) return null
            const next = copyOf(current)
            // Sent under an id that was merged away on read: the gateway it is now, for the lookup, the name check and the move alike.
            sourceId = canonicalGatewayId(next, sourceId)
            const source = next.sources.find((candidate) => candidate.id === sourceId)
            if (!source) throw new Error('Gateway not found')
            if (patch.name && gatewayNameTaken(next, patch.name, sourceId)) {
                throw new ModelCatalogError('name-taken', `Another gateway is named "${patch.name}" already`)
            }
            if (patch.baseUrl !== undefined) {
                const moved = readdressSource(next, sourceId, patch.baseUrl)
                if (!moved.moved) throw new ModelCatalogError('gateway-exists', `Another gateway already has the address ${normalizeGatewayUrl(patch.baseUrl)}`, 409, { sourceId: moved.takenBy })
            }
            // Which machines hold a key is read from the machines; there is no key here to give.
            if (touchesClaude && !source.claude) throw new Error('Claude Code does not use this gateway')
            if (patch.name) source.name = patch.name
            if (source.claude) {
                if (patch.fastModel === null) source.claude = { ...source.claude, fastModel: undefined }
                else if (patch.fastModel) source.claude = { ...source.claude, fastModel: patch.fastModel }
                if (patch.context1m !== undefined) source.claude = { ...source.claude, context1m: patch.context1m }
            }
            return { catalog: next, result: null }
        })
        return await this.status()
    }

    /** Delete a gateway and the models under it. Only one no machine holds a key for: the others say which machines (`gateway-in-use`). */
    async deleteSource(sourceId: string): Promise<ModelCatalogStatusResponse> {
        this.assertServable()
        const deleted: { current: { name: string; models: number } | null } = { current: null }
        await this.commit((current) => {
            if (!current) return null
            const next = copyOf(current)
            sourceId = canonicalGatewayId(next, sourceId)
            const source = next.sources.find((candidate) => candidate.id === sourceId)
            if (!source) throw new Error('Gateway not found')
            const holders = machinesHoldingOf(next, sourceId)
            if (holders.length > 0) {
                throw new ModelCatalogError('gateway-in-use', `This gateway's key is held by ${holders.join(', ')}: have those machines use another address (or forget them) before deleting it`, 409, { machines: holders })
            }
            deleted.current = { name: source.name, models: removeSource(next, sourceId) }
            return { catalog: next, result: null }
        })
        if (deleted.current) this.logChange(`deleted gateway ${sourceId} ("${deleted.current.name}") and its ${deleted.current.models} model(s)`)
        return await this.status()
    }

    /** Delete one model. One a machine still uses would come back at that machine's next read: refused (`model-in-use`), naming the machines. */
    async deleteModel(id: string): Promise<ModelCatalogStatusResponse> {
        this.assertServable()
        const deleted: { current: { model: string; sourceId: string } | null } = { current: null }
        await this.commit((current) => {
            if (!current) return null
            const next = copyOf(current)
            const row = next.models.find((candidate) => candidate.id === id)
            if (!row) throw new Error('Model not found')
            if (row.origin === 'machine') {
                const users = machinesUsingModel(next, row)
                if (users.length > 0) {
                    throw new ModelCatalogError('model-in-use', `This model is still used on ${users.join(', ')} and would come back at their next read: untick it instead`, 409, { machines: users })
                }
            }
            deleted.current = { model: row.model, sourceId: row.sourceId }
            removeModel(next, id)
            return { catalog: next, result: null }
        })
        if (deleted.current) this.logChange(`deleted model ${id} ("${deleted.current.model}" of gateway ${deleted.current.sourceId})`)
        return await this.status()
    }

    async addModel(input: AddModelCatalogModelRequest): Promise<ModelCatalogStatusResponse> {
        this.assertServable()
        let known = false
        await this.commit((current) => {
            if (!current) return null
            const next = copyOf(current)
            const source = next.sources.find((candidate) => candidate.id === input.sourceId)
            if (!source) throw new Error('Gateway not found')
            if (!source.claude && !source.dsh) throw new Error('No machine holds a key for this gateway')
            known = true
            if (source.dsh) upsertModel(next, input.sourceId, input.model, 'dsh', { shownInPicker: true, origin: 'manual' })
            if (source.claude) upsertModel(next, input.sourceId, input.model, 'claude', { shownInPicker: true, origin: 'manual', claudeModel: input.claudeModel })
            // Added by hand: the owner wants this one in the pickers, also when they had unticked it before.
            const row = next.models.find((model) => model.sourceId === input.sourceId && model.model === input.model)
            if (row) {
                row.shownInPicker = true
                row.tickChosen = true
                if (input.name) row.name = input.name
            }
            return { catalog: next, result: null }
        })
        if (!known) throw new Error('No model catalog yet')
        return await this.status()
    }

    async updateModel(id: string, patch: UpdateModelCatalogModelRequest): Promise<ModelCatalogStatusResponse> {
        this.assertServable()
        let known = false
        await this.commit((current) => {
            if (!current) return null
            const next = copyOf(current)
            const model = next.models.find((candidate) => candidate.id === id)
            if (!model) throw new Error('Model not found')
            known = true
            if (patch.name === null) delete model.name
            else if (patch.name) model.name = patch.name
            if (patch.claudeModel === null) delete model.claudeModel
            else if (patch.claudeModel) model.claudeModel = patch.claudeModel
            // The tick is the owner's from the first time they set it.
            if (patch.shownInPicker !== undefined) {
                model.shownInPicker = patch.shownInPicker
                model.tickChosen = true
            }
            return { catalog: next, result: null }
        })
        if (!known) throw new Error('No model catalog yet')
        return await this.status()
    }

    async setShown(input: SetModelCatalogModelsShownRequest): Promise<ModelCatalogStatusResponse> {
        this.assertServable()
        const ids = new Set(input.ids)
        let known = false
        await this.commit((current) => {
            if (!current) return null
            known = true
            // Ticked or unticked by the owner: a later read of a machine leaves it as it is now.
            const models = current.models.map((model) => (ids.has(model.id) ? { ...model, shownInPicker: input.shown, tickChosen: true } : model))
            return { catalog: { ...current, models }, result: null }
        })
        if (!known) throw new Error('No model catalog yet')
        return await this.status()
    }

    /**
     * Switch the whole thing off: the catalog is removed and every machine
     * goes back to what it had. It stays off — the hub remembers, and a runner
     * that registers later does not bring it back — until a machine is read
     * again from the page.
     */
    async disable(): Promise<ModelCatalogStatusResponse> {
        this.assertServable()
        const dataDir = this.deps.dataDir()
        const had = await this.load()
        if (!dataDir) return await this.status()
        await disableModelCatalog(dataDir)
        this.catalog = null
        this.deps.relay?.setCatalog(null)
        const withdrawn = this.deps.relay?.revokeAll() ?? 0
        if (withdrawn > 0) this.warn(`switched off: ${withdrawn} session token(s) withdrawn`)
        this.reachability.forgetAll()
        this.probedAt.clear()
        this.probeAwaitingHandler.clear()
        this.recollectAt.clear()
        this.recollectFailures.clear()
        if (had) this.deps.onCatalogChanged({ catalog: null })
        return await this.status()
    }
}
