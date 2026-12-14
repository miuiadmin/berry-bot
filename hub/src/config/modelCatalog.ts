import { createHash, randomBytes } from 'node:crypto'
import type { DshModelEntry } from '@berry/protocol/agentModelConfig'
import {
    DSH_DEFAULT_PROTOCOL,
    DshProtocolSchema,
    MODEL_CATALOG_READ_VERSION,
    ModelCatalogSchema,
    findInlineSecret,
    gatewayUrl,
    isLoopbackGatewayUrl,
    normalizeGatewayUrl as normalizeAddress,
    stripClaude1mSuffix,
    type CollectModelSetupResponse,
    type CollectModelSetupV2Response,
    type CollectModelSetupV3Response,
    type DshProtocol,
    type ModelCatalog,
    type ModelCatalogAgent,
    type ModelCatalogAgentStatus,
    type ModelCatalogMachine,
    type ModelCatalogModel,
    type ModelCatalogGroupView,
    type ModelCatalogSource,
    dshRouteAddress,
} from '@berry/protocol/modelCatalog'
import { getSettingsFile, readSettingsOrThrow, readSettingsOrThrowCached, updateSettings, type Settings } from './settings'

/**
 * The model catalog on disk: `modelCatalog` in the hub's settings file — the
 * gateways, their models, and what each machine uses. No key is in it: a key
 * stays on the machine that owns it. Nothing here logs; callers pass ids
 * around. `takeStoredKeysOutOfCatalog` is what a file written by an earlier
 * version needs, once.
 */

export function newSourceId(): string {
    return `src_${randomBytes(4).toString('hex')}`
}

export function newCatalogModelId(): string {
    return `m_${randomBytes(4).toString('hex')}`
}

export function readModelCatalogFromSettings(settings: Settings): ModelCatalog | null {
    const state = readModelCatalogStateFromSettings(settings)
    return state.kind === 'ok' ? state.catalog : null
}

/** What the settings file holds of the catalog: nothing, one this version can read, or one it cannot (with where it does not fit the contract). */
export type StoredCatalogState =
    | { kind: 'none' }
    | { kind: 'ok'; catalog: ModelCatalog; settled: boolean }
    | { kind: 'unreadable'; raw: unknown; paths: string[] }

export function readModelCatalogStateFromSettings(settings: Settings): StoredCatalogState {
    if (settings.modelCatalog === undefined) return { kind: 'none' }
    const parsed = ModelCatalogSchema.safeParse(settings.modelCatalog)
    // As this version reads it, whatever version wrote it: see `canonicalize`.
    if (!parsed.success) return { kind: 'unreadable', raw: settings.modelCatalog, paths: parsed.error.issues.map((issue) => issue.path.join('.')) }
    const catalog = canonicalize(parsed.data, { afterRead: false })
    // `settled`: reading put something right (spellings of one address merged, a loopback gateway split), so the file
    // says something else than what is served until it is written back.
    return { kind: 'ok', catalog, settled: JSON.stringify(catalog) === JSON.stringify(parsed.data) }
}

export async function readModelCatalogState(dataDir: string): Promise<StoredCatalogState> {
    const settings = await readSettingsOrThrowCached(getSettingsFile(dataDir))
    return readModelCatalogStateFromSettings(settings)
}

/** A catalog was set aside as unreadable and the owner has not acknowledged it yet: nothing is written in its place. */
export function unreadableCatalogPending(settings: Settings): boolean {
    return Array.isArray(settings.modelCatalogUnreadable) && settings.modelCatalogUnreadable.length > 0 && settings.modelCatalogUnreadableSeen !== true
}

export async function readModelCatalogUnreadable(dataDir: string): Promise<boolean> {
    const settings = await readSettingsOrThrowCached(getSettingsFile(dataDir))
    return unreadableCatalogPending(settings)
}

/**
 * Move a catalog this version cannot read out of the way, whole, under
 * `modelCatalogUnreadable` (never over an earlier one), and mark that the
 * owner has not yet acknowledged it.
 */
export async function setUnreadableCatalogAside(dataDir: string, raw: unknown, now: () => number = Date.now): Promise<void> {
    await updateSettings<null>(getSettingsFile(dataDir), (current) => {
        const settings: Settings = { ...current, modelCatalogUnreadable: [...(current.modelCatalogUnreadable ?? []), { at: now(), catalog: raw }] }
        delete settings.modelCatalog
        delete settings.modelCatalogUnreadableSeen
        return { settings, result: null, write: true }
    })
}

/** The owner saw that a catalog could not be read: the hub may write a new one. The set-aside copy stays. */
export async function acknowledgeUnreadableCatalog(dataDir: string): Promise<void> {
    await updateSettings<null>(getSettingsFile(dataDir), (current) => {
        if (current.modelCatalogUnreadableSeen === true) return { settings: current, result: null, write: false }
        return { settings: { ...current, modelCatalogUnreadableSeen: true }, result: null, write: true }
    })
}

/**
 * Take the keys out of a catalog an earlier version of the hub stored — it
 * kept a key per agent on every gateway — and rewrite the file without them.
 * Meant for the hub's first start after that version: afterwards there is no
 * key left in it to take. Names, models and ticks stay as they were. A
 * machine that used a gateway then is one that holds its key now (its record
 * only named a gateway when the runner had read a key for it). Says how many
 * keys it took out; nothing of a key is kept, logged or returned.
 */
export async function takeStoredKeysOutOfCatalog(dataDir: string): Promise<number> {
    return await updateSettings<number>(getSettingsFile(dataDir), (current) => {
        const catalog: unknown = current.modelCatalog === undefined ? undefined : structuredClone(current.modelCatalog)
        const taken = stripStoredKeys(catalog)
        if (taken === 0) return { settings: current, result: 0, write: false }
        const settings: Settings = { ...current }
        if (catalog === undefined) delete settings.modelCatalog
        else settings.modelCatalog = catalog as Settings['modelCatalog']
        return { settings, result: taken, write: true }
    })
}

function stripStoredKeys(value: unknown): number {
    if (!isRecord(value) || !Array.isArray(value.sources)) return 0
    let taken = 0
    for (const source of value.sources) {
        if (!isRecord(source)) continue
        for (const agent of ['claude', 'dsh'] as const) {
            const part = source[agent]
            if (!isRecord(part)) continue
            if ('apiKey' in part) taken += 1
            delete part.apiKey
            delete part.keyEdited
        }
    }
    // Records of a shape that was never released: the machine's whole route table.
    if (isRecord(value.machines)) {
        for (const machine of Object.values(value.machines)) {
            if (isRecord(machine) && isRecord(machine.dsh)) {
                delete machine.dsh.ownPiAi
                delete machine.dsh.routeSources
            }
        }
    }
    return taken
}

/**
 * Whether a model catalog was used on this hub: one is in the settings file
 * (readable by this version or not), or one was and the owner switched it
 * off (the marker, or the switch a version before this one left without
 * it), or one was set aside as unreadable. Once true it stays true: the hub
 * never clears it.
 */
export function catalogWasUsed(settings: Settings): boolean {
    // A catalog is in the settings file whether this version can read it or not: one it cannot read, and could not
    // even set aside, is a hub that had a catalog all the same — the older configuration stays off.
    return settings.modelCatalogUsed === true || settings.modelCatalogDisabled === true || settings.modelCatalog !== undefined
        || (settings.modelCatalogUnreadable?.length ?? 0) > 0
}

/** Cached read for hot paths (every spawn and every model list). The cache is refreshed on write. */
export async function readModelCatalog(dataDir: string): Promise<ModelCatalog | null> {
    const settings = await readSettingsOrThrowCached(getSettingsFile(dataDir))
    return readModelCatalogFromSettings(settings)
}

/** Whether the owner switched the catalog off. */
export async function readModelCatalogDisabled(dataDir: string): Promise<boolean> {
    const settings = await readSettingsOrThrowCached(getSettingsFile(dataDir))
    return settings.modelCatalogDisabled === true
}

/**
 * Switch the catalog off for good: the catalog is removed and the fact is
 * remembered, so a runner that registers later does not bring it back.
 */
export async function disableModelCatalog(dataDir: string): Promise<void> {
    await updateSettings<null>(getSettingsFile(dataDir), (current) => {
        if (current.modelCatalog === undefined && current.modelCatalogDisabled === true) {
            return { settings: current, result: null, write: false }
        }
        const settings: Settings = { ...current, modelCatalogDisabled: true, modelCatalogUsed: true }
        delete settings.modelCatalog
        return { settings, result: null, write: true }
    })
}

/** What the hub's start says of taking the stored keys out. */
export interface CatalogMigrationLog {
    taken(count: number): void
    warn(message: string): void
    error(message: string): void
}

const MIGRATION_ATTEMPTS = 2

/**
 * What the hub's start does with a catalog an earlier version stored: the keys
 * are taken out before anything reads the catalog. A failure is tried once
 * more; when it stays, it is said at error level — by the step that failed
 * (`read`: the settings file could not be read; `rewrite`: it could not be
 * written back), by the attempt, with the error's own message and nothing of
 * the file — and `false` is answered, so the caller does not serve the catalog.
 */
export async function takeStoredKeysOutOfCatalogOnStart(dataDir: string, log: CatalogMigrationLog): Promise<boolean> {
    for (let attempt = 1; attempt <= MIGRATION_ATTEMPTS; attempt += 1) {
        let step: 'read' | 'rewrite' = 'read'
        try {
            await readSettingsOrThrow(getSettingsFile(dataDir))
            step = 'rewrite'
            const taken = await takeStoredKeysOutOfCatalog(dataDir)
            if (taken > 0) log.taken(taken)
            return true
        } catch (error) {
            const line = `[MODEL CATALOG] could not take the stored keys out of the catalog (step: ${step}, attempt ${attempt} of ${MIGRATION_ATTEMPTS}): ${error instanceof Error ? error.message : String(error)}`
            if (attempt < MIGRATION_ATTEMPTS) log.warn(line)
            else log.error(`${line}; the model catalog is not served until this is fixed and the hub is restarted`)
        }
    }
    return false
}

function stableStringify(value: unknown): string {
    return JSON.stringify(value, (_key, inner) => {
        if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
            const record = inner as Record<string, unknown>
            return Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]]))
        }
        return inner
    })
}

/** A catalog without the stamps nobody switches on: the revision, when a machine was last read, from which answer, and how its files stood then. */
function body(catalog: ModelCatalog | null): unknown {
    if (!catalog) return null
    return {
        sources: catalog.sources,
        models: catalog.models,
        machines: Object.fromEntries(Object.entries(catalog.machines).map(([machineId, machine]) => [machineId, { ...machine, collectedAt: 0, readWith: undefined, setupFingerprint: undefined, lastReadError: undefined }])),
    }
}

/** Same gateways, models and per-machine records: the pickers and the launch plans would not differ. */
function sameBody(a: ModelCatalog | null, b: ModelCatalog | null): boolean {
    return stableStringify(body(a)) === stableStringify(body(b))
}

export interface ModelCatalogMutation<T> {
    catalog: ModelCatalog | null
    result: T
    /** The owner asked for this read on the page: it switches a switched-off catalog back on. */
    switchedOnByOwner?: boolean
}

/**
 * Read, change and write the catalog under the settings lock. `mutate` gets
 * the stored catalog (`null` before the first machine was read) and returns
 * the next one, or `null` to leave it as it is. The revision moves only when
 * the content changed, so a re-read that finds everything as before does not
 * make every picker refetch.
 */
export async function updateModelCatalog<T>(
    dataDir: string,
    mutate: (current: ModelCatalog | null) => ModelCatalogMutation<T> | null,
    now: () => number = Date.now
): Promise<{ catalog: ModelCatalog | null; result: T | null; changed: boolean; refused?: 'unreadable' }> {
    type Outcome = { catalog: ModelCatalog | null; result: T | null; changed: boolean; refused?: 'unreadable' }
    return await updateSettings<Outcome>(getSettingsFile(dataDir), (currentSettings) => {
        // A catalog that could not be read was set aside: nothing is written in its place before the owner acknowledges that.
        if (unreadableCatalogPending(currentSettings)) {
            return { settings: currentSettings, result: { catalog: null, result: null, changed: false, refused: 'unreadable' as const }, write: false }
        }
        const current = readModelCatalogFromSettings(currentSettings)
        const mutation = mutate(current)
        // Switched off by the owner: nothing but the owner's own read (from the page) may bring the catalog back.
        if (mutation && currentSettings.modelCatalogDisabled === true && mutation.switchedOnByOwner !== true) {
            return { settings: currentSettings, result: { catalog: current, result: mutation.result, changed: false }, write: false }
        }
        if (!mutation) {
            return { settings: currentSettings, result: { catalog: current, result: null, changed: false }, write: false }
        }
        const same = sameBody(current, mutation.catalog)
        const settings: Settings = { ...currentSettings }
        const switchedOn = mutation.switchedOnByOwner === true && currentSettings.modelCatalogDisabled === true
        if (switchedOn) delete settings.modelCatalogDisabled
        if (mutation.catalog) {
            settings.modelCatalog = same
                ? { ...mutation.catalog, revision: current!.revision, updatedAt: current!.updatedAt }
                : { ...mutation.catalog, revision: (current?.revision ?? 0) + 1, updatedAt: now() }
            // A catalog exists from now on: the older per-machine configuration stepped aside for good.
            settings.modelCatalogUsed = true
        } else {
            delete settings.modelCatalog
        }
        const next = settings.modelCatalog ?? null
        // Reading a machine again and finding everything as before only moves its "read at" stamp: written, revision kept.
        const needsWrite = switchedOn || !same || stableStringify(current) !== stableStringify(next)
        return { settings, result: { catalog: next, result: mutation.result, changed: !same }, write: needsWrite }
    })
}

// ---------------------------------------------------------------------------
// Reading a machine into the catalog
// ---------------------------------------------------------------------------

/** Gateways everyone knows, named the way people do. Anything else keeps its host name. */
const KNOWN_GATEWAY_NAMES: ReadonlyArray<[RegExp, string]> = [
    [/^api\.deepseek\.com$/i, 'DeepSeek'],
    [/^api\.anthropic\.com$/i, 'Anthropic'],
    [/^api\.openai\.com$/i, 'OpenAI'],
    [/^generativelanguage\.googleapis\.com$/i, 'Gemini'],
    [/^open\.bigmodel\.cn$/i, '智谱'],
    [/^dashscope\.aliyuncs\.com$/i, '通义'],
]

export function normalizeGatewayUrl(baseUrl: string): string {
    return normalizeAddress(baseUrl)
}

/** A gateway's address as the machine wrote it, trimmed and without a trailing slash: what is stored, and what a launch plan names. Merging is by `normalizeGatewayUrl`. */
function addressAsWritten(baseUrl: string): string {
    return baseUrl.trim().replace(/\/+$/, '')
}

/** A name no other gateway has: the one given, else with ` (2)`, ` (3)`… appended. */
function uniqueName(catalog: ModelCatalog, base: string): string {
    const taken = new Set(catalog.sources.map((source) => source.name))
    const head = base.trim().slice(0, 64) || 'Gateway'
    if (!taken.has(head)) return head
    for (let n = 2; ; n += 1) {
        const suffix = ` (${n})`
        const candidate = `${head.slice(0, 64 - suffix.length)}${suffix}`
        if (!taken.has(candidate)) return candidate
    }
}

/** The name a machine gave one of its dsh routes, made unique among the gateways. */
function routeName(catalog: ModelCatalog, displayName: string): string {
    return uniqueName(catalog, displayName)
}

/**
 * What a route the machine did not name is called.
 *
 * dsh's `llm-pi-ai` route configuration has no display name of its own, so a
 * route is usually named by the id the machine's config gave it — `gateway`,
 * `gateway-copy-3`, `route-2`. Those are the machine's internal keys, and
 * showing one as the gateway's name tells the owner nothing (and, when two
 * routes share one, made the same gateway appear twice under two names). A
 * route with no readable name is named by its gateway instead: the host it
 * reaches, which `nameForNewGateway` makes unique like any other name.
 */
function routeNameOrGateway(catalog: ModelCatalog, displayName: string | undefined, baseUrl: string, machineName: string): string {
    const readable = displayName?.trim()
    // A name the machine's config made up (its route id) is not a name: the address says more.
    if (!readable || ROUTE_ID_SHAPED.test(readable)) return nameForNewGateway(catalog, baseUrl, machineName)
    return routeName(catalog, readable)
}

/** A route id rather than a name the owner gave: `gateway`, `gateway-copy-3`, `route-2`, `llm-pi-ai`. */
const ROUTE_ID_SHAPED = /^(?:[a-z][a-z0-9]*(?:[-_][a-z0-9]+){0,3})(?:\s*\(\d+\))?$/i

/** Whether another gateway already has this name. */
export function gatewayNameTaken(catalog: ModelCatalog, name: string, exceptSourceId: string): boolean {
    return catalog.sources.some((source) => source.id !== exceptSourceId && source.name === name)
}

/** How dsh talks to a gateway. A gateway without a protocol is one the fixed route reaches. */
export function dshProtocolOf(source: ModelCatalogSource): DshProtocol {
    return source.dsh?.protocol ?? DSH_DEFAULT_PROTOCOL
}

export { dshRouteAddress }

/** `dshRouteAddress` for a gateway of the catalog. */
export function dshRouteBaseUrl(source: ModelCatalogSource): string {
    return dshRouteAddress(source.baseUrl, dshProtocolOf(source))
}

/** A name for a gateway nobody has named yet: "<machine>'s gateway" while that is unambiguous, then its host name. */
function nameForNewGateway(catalog: ModelCatalog, baseUrl: string, machineName: string): string {
    const hostname = (() => {
        try {
            return new URL(baseUrl).hostname.replace(/^www\./, '')
        } catch {
            return baseUrl
        }
    })()
    const known = KNOWN_GATEWAY_NAMES.find(([pattern]) => pattern.test(hostname))?.[1]
    if (known && !catalog.sources.some((source) => source.name === known)) return known
    const byMachine = `${machineName}的网关`
    if (machineName && !catalog.sources.some((source) => source.name === byMachine)) return byMachine
    // Two machines with one name, or a renamed one: the host name then, made unique like any other.
    return uniqueName(catalog, hostname)
}

/**
 * Whether two gateways are one: the same address.
 *
 * The protocol is not part of a gateway's identity. One gateway (one
 * vendor's endpoint) is commonly spoken to with more than one protocol — a
 * gateway offering both an OpenAI-compatible and an Anthropic-compatible
 * front on the same `/v1` is the ordinary case — and the machine's routes
 * report each of them. Filing those as two gateways listed one endpoint
 * twice, under a name nobody chose (`…-copy-3`), with its models split
 * between the two. Which protocol a session uses is a property of the route
 * it runs on (`dsh.protocol`), not of the gateway.
 */
function sameGateway(a: ModelCatalogSource, b: ModelCatalogSource): boolean {
    if (normalizeGatewayUrl(a.baseUrl) !== normalizeGatewayUrl(b.baseUrl)) return false
    // A gateway on a loopback address is one per machine: two machines, the same address, two gateways.
    if (isLoopbackGatewayUrl(a.baseUrl) && a.machineId !== b.machineId) return false
    // A machine may reach one address through more than one of its own dsh routes, each with its own key — that is
    // not one gateway spoken to twice, it is two the owner configured and picks between. Each route is filed as its own.
    if (a.dshRoute !== undefined || b.dshRoute !== undefined) return a.dshRoute !== undefined && a.dshRoute === b.dshRoute
    return true
}

export interface UpsertSourceOptions {
    machineName: string
    authEnvName?: 'ANTHROPIC_AUTH_TOKEN' | 'ANTHROPIC_API_KEY'
    context1m?: boolean
    /** The model Claude Code's small background work runs on, as the machine has it. */
    fastModel?: string
    /**
     * The gateway this machine's dsh gateway was filed under when the machine
     * was read before. It is kept as long as it still is this gateway (the
     * same address, reached by the same route).
     */
    knownSourceId?: string
    /** dsh: the gateway is reached the way one of the machine's own routes says, not the way the fixed route does. */
    route?: {
        /** The machine's own id for the route: one address may carry several, each its own gateway to the owner. */
        key?: string
        /** The name the machine's route shows. */
        displayName?: string
        /** What the route said besides its address, key and models (for example `reasoning`), kept as it was. */
        extras?: Record<string, unknown>
    }
    /** dsh: the protocol of the route being filed; the fixed route's when absent. */
    protocol?: DshProtocol
    /** The machine being read: a gateway on a loopback address is filed under its own identity (address + machine). */
    machineId?: string
}

/**
 * The catalog source for a gateway, created when this is the first machine
 * seen on it. A gateway is an address: the same address spoken to with
 * another protocol is still that gateway (see `sameGateway`), and the
 * protocol is recorded on it for the route being filed. Which machines hold
 * a key for it is in their records. Throws when the catalog is full and the
 * gateway is not in it yet.
 */
export function upsertSource(
    catalog: ModelCatalog,
    baseUrl: string,
    agent: ModelCatalogAgent,
    options: UpsertSourceOptions
): ModelCatalogSource {
    const normalized = normalizeGatewayUrl(baseUrl)
    const protocol = options.protocol ?? DSH_DEFAULT_PROTOCOL
    // A gateway on a loopback address is told apart by machine as well as by address: two machines, the same address, two gateways.
    const ownMachine = isLoopbackGatewayUrl(normalized)
    // One address may carry several of a machine's routes, each with its own key: each is the owner's own group.
    const routeKey = options.route?.key
    const sameAddress = catalog.sources.filter((candidate) =>
        normalizeGatewayUrl(candidate.baseUrl) === normalized
        && (!ownMachine || candidate.machineId === options.machineId)
        && candidate.dshRoute === routeKey)
    let source: ModelCatalogSource | undefined
    if (options.knownSourceId) {
        const known = catalog.sources.find((candidate) => candidate.id === options.knownSourceId)
        if (known && sameAddress.includes(known)) source = known
    }
    if (!source) {
        // One gateway per address: a row of an earlier build that still carries the same address under
        // another id (a gateway once filed per protocol) is this gateway too, not a second one.
        source = sameAddress[0]
    }
    if (!source) {
        if (catalog.sources.length >= MAX_CATALOG_SOURCES) throw new Error('the catalog holds as many gateways as it can')
        source = {
            id: newSourceId(),
            name: routeNameOrGateway(catalog, options.route?.displayName, normalized, options.machineName),
            // As the machine wrote it (a runner of an earlier build matches its key by this string); merged by the normalized form.
            baseUrl: addressAsWritten(baseUrl),
            ...(ownMachine && options.machineId ? { machineId: options.machineId } : {}),
            ...(routeKey ? { dshRoute: routeKey } : {}),
            discoveredAt: null,
        }
        catalog.sources.push(source)
    }
    if (!source[agent]) {
        if (agent === 'claude') {
            source.claude = {
                authEnvName: options.authEnvName ?? 'ANTHROPIC_AUTH_TOKEN',
                context1m: options.context1m === true,
                ...(options.fastModel ? { fastModel: options.fastModel } : {}),
            }
        } else {
            source.dsh = {}
        }
    }
    if (agent === 'claude' && options.fastModel && source.claude && !source.claude.fastModel) {
        source.claude = { ...source.claude, fastModel: options.fastModel }
    }
    if (source.dsh) {
        const dsh = { ...source.dsh }
        // How the gateway is spoken to is the gateway's, route or no route.
        if (protocol === DSH_DEFAULT_PROTOCOL) delete dsh.protocol
        else dsh.protocol = protocol
        if (options.route) {
            if (options.route.extras && Object.keys(options.route.extras).length > 0) dsh.provider = options.route.extras
            else delete dsh.provider
            const routeName = options.route.displayName?.trim()
            if (routeName) dsh.routeName = routeName
        }
        source.dsh = dsh
    }
    return source
}

export interface UpsertModelOptions {
    shownInPicker: boolean
    origin: ModelCatalogModel['origin']
    claudeModel?: string
    /** dsh: the model as the machine's own route defines it (limits, efforts, compat…), kept as it was. */
    dshModel?: Record<string, unknown>
}

/** The catalog holds at most this many gateways and models; what does not fit is left out, since a list beyond the limits could not be read back. */
export const MAX_CATALOG_SOURCES = 64
export const MAX_CATALOG_MODELS = 4000

/**
 * The catalog row of one gateway model. A model a read finds in use is ticked,
 * so that it appears in the pickers — but the tick is the owner's once they
 * have set it: a read never ticks a model they unticked, and never unticks
 * one they ticked. Null when the catalog is full and the model is not in it yet.
 */
export function upsertModel(
    catalog: ModelCatalog,
    sourceId: string,
    model: string,
    agent: ModelCatalogAgent,
    options: UpsertModelOptions
): ModelCatalogModel | null {
    let row = catalog.models.find((candidate) => candidate.sourceId === sourceId && candidate.model === model)
    if (!row) {
        if (catalog.models.length >= MAX_CATALOG_MODELS) return null
        row = {
            id: newCatalogModelId(),
            sourceId,
            model,
            agents: [agent],
            shownInPicker: options.shownInPicker,
            origin: options.origin,
            ...(options.claudeModel ? { claudeModel: options.claudeModel } : {}),
            ...(options.dshModel ? { dshModel: options.dshModel } : {}),
        }
        catalog.models.push(row)
        return row
    }
    if (!row.agents.includes(agent)) {
        row.agents = [...row.agents, agent].sort()
    }
    if (options.shownInPicker && !row.tickChosen) row.shownInPicker = true
    if (options.claudeModel && !row.claudeModel) row.claudeModel = options.claudeModel
    if (options.dshModel) row.dshModel = options.dshModel
    return row
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
}

const MAX_OWN_ROUTES_BYTES = 512 * 1024

type CatalogOwnRoute = NonNullable<NonNullable<ModelCatalogMachine['dsh']>['ownRoutes']>[number]

interface OwnRoutesOutcome {
    /** Why the machine's routes are left alone, when they are. */
    held?: string
    ownRoutes: CatalogOwnRoute[]
}

/** Whether a route can be a gateway for other machines: the hub knows its protocol, and it names an address. */
function gatewayOfRoute(route: OwnRouteReport): { baseUrl: string; protocol: DshProtocol } | null {
    const protocol = DshProtocolSchema.safeParse(route.api)
    const baseUrl = route.baseUrl ? gatewayUrl.safeParse(route.baseUrl) : null
    if (!protocol.success || !baseUrl?.success) return null
    return { baseUrl: baseUrl.data, protocol: protocol.data }
}

/**
 * Files the dsh routes a machine reported. Every route stays the machine's
 * own, as it is: the catalog keeps of it only what the picker needs — its name
 * and its models. A route whose key the runner read also becomes a gateway the
 * other machines can use through this one — also one that names this machine
 * itself, since it is this machine that would make the call — with the
 * complete definition of each of its models. The
 * runner has already reduced the routes to what may be kept; the hub asks of
 * what arrived that nothing in it is a credential and that it is plain data
 * of a size it can carry. When that does not hold the routes are left alone
 * whole.
 */
function mergeOwnRoutes(
    catalog: ModelCatalog,
    machineName: string,
    routes: OwnRouteReport[] | undefined,
    known: CatalogOwnRoute[] | undefined,
    machineId: string
): OwnRoutesOutcome {
    if (!routes) return { ownRoutes: [], held: 'cannot be repeated (the runner said nothing about them)' }
    if (JSON.stringify(routes).length > MAX_OWN_ROUTES_BYTES) return { ownRoutes: [], held: 'are too large to carry' }
    const secret = findInlineSecret(routes)
    if (secret) return { ownRoutes: [], held: `carry a credential written into them (${secret})` }

    const knownSource = new Map((known ?? []).map((route) => [route.routeId, route.sourceId] as const))
    const ownRoutes: CatalogOwnRoute[] = []
    for (const route of routes) {
        // A route whose name is too long for a record stays the machine's own, like one with no readable key.
        if (route.routeId.length === 0 || route.routeId.length > 128) continue
        const displayName = route.displayName.trim().slice(0, 128) || route.routeId
        const definitions: Record<string, Record<string, unknown>> = {}
        const models: DshModelEntry[] = []
        for (const model of route.models) {
            if (!isRecord(model) || typeof model.id !== 'string') continue
            const id = model.id.trim()
            if (!id || id.length > 256) continue
            definitions[id] = model
            models.push({ id, ...(typeof model.name === 'string' && model.name.trim() ? { name: model.name.trim().slice(0, 256) } : {}) })
        }
        let sourceId: string | undefined
        const gateway = route.hasKey ? gatewayOfRoute(route) : null
        const previousId = knownSource.get(route.routeId)
        if (gateway && (catalog.sources.length < MAX_CATALOG_SOURCES || catalog.sources.some((source) => source.id === previousId))) {
            const source = upsertSource(catalog, gateway.baseUrl, 'dsh', {
                machineName,
                machineId,
                protocol: gateway.protocol,
                ...(previousId ? { knownSourceId: previousId } : {}),
                route: { key: route.routeId, displayName, extras: route.provider },
            })
            for (const [id, definition] of Object.entries(definitions)) {
                upsertModel(catalog, source.id, id, 'dsh', { shownInPicker: true, origin: 'machine', dshModel: definition })
            }
            sourceId = source.id
        }
        // What a runner that can repeat the row told whole stays with the route: it is what a launch plan writes back.
        if (route.config !== undefined && !isRecord(route.config)) return { ownRoutes: [], held: 'carry a route definition that is not plain data' }
        ownRoutes.push({ routeId: route.routeId, displayName, models, ...(sourceId ? { sourceId } : {}), ...(route.config !== undefined ? { config: route.config } : {}) })
    }
    return { ownRoutes }
}

const CLAUDE_ALIAS_VALUES: ReadonlySet<string> = new Set(['default', 'auto', 'opus', 'sonnet', 'haiku', 'fable', 'opusplan'])
const CLAUDE_SEAT_KEYS = [
    'ANTHROPIC_MODEL',
    'CLAUDE_CODE_SUBAGENT_MODEL',
    'ANTHROPIC_DEFAULT_OPUS_MODEL',
    'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_DEFAULT_HAIKU_MODEL',
    'ANTHROPIC_DEFAULT_FABLE_MODEL',
] as const

/** The gateway models a machine's Claude Code is set to, without Claude Code's `[1m]` marker. */
export function claudeModelsInUse(seats: Record<string, string>): string[] {
    const out: string[] = []
    for (const key of CLAUDE_SEAT_KEYS) {
        const value = seats[key]
        if (!value || CLAUDE_ALIAS_VALUES.has(value)) continue
        const gatewayModel = stripClaude1mSuffix(value)
        if (gatewayModel && !out.includes(gatewayModel)) out.push(gatewayModel)
    }
    return out
}

/** Whether the machine's Claude Code models carry the `[1m]` marker (they all do, or none). */
function inferContext1m(seats: Record<string, string>): boolean {
    let marked = 0
    let plain = 0
    for (const key of CLAUDE_SEAT_KEYS) {
        const value = seats[key]
        if (!value || CLAUDE_ALIAS_VALUES.has(value)) continue
        if (/\[1m\]$/i.test(value)) marked += 1
        else plain += 1
    }
    return marked > 0 && plain === 0
}

/** What a runner said about its machine, whichever shape it answered in. */
export interface MachineReport {
    claude?: {
        status: ModelCatalogAgentStatus
        note?: string
        baseUrl?: string
        authEnvName?: 'ANTHROPIC_AUTH_TOKEN' | 'ANTHROPIC_API_KEY'
        /** The runner read a key for that address on its machine. */
        hasKey: boolean
        seats: Record<string, string>
    }
    dsh?: {
        status: ModelCatalogAgentStatus
        note?: string
        baseUrl: string | null
        /** The runner read the key of the fixed route. */
        hasKey: boolean
        defaultModelId: string | null
        models: DshModelEntry[]
        ownLlmConfig?: Record<string, unknown>
        /** The machine's own `llm-pi-ai` routes; absent when the runner said nothing about them. */
        routes?: OwnRouteReport[]
    }
}

/** One of the machine's own dsh routes as the hub may hear of it: no key value. */
export interface OwnRouteReport {
    routeId: string
    displayName: string
    /** The protocol of the route; one the catalog does not know leaves the route the machine's own. */
    api: string
    baseUrl?: string
    /** What the route said besides its address, key and models, as it was. */
    provider?: Record<string, unknown>
    /** The route's model definitions as it has them. */
    models: Record<string, unknown>[]
    hasKey: boolean
    machineLocal: boolean
    /**
     * The route's definition as the machine has it, everything included — the name of the variable its
     * key lives in too, which is not a key. Only a runner that can write the catalog's routes beside the
     * machine's own tells it (the read of shape 3): it is what the hub repeats in a launch plan then.
     */
    config?: Record<string, unknown>
}

/** Fields of a `llm-pi-ai` provider that are not repeated in the reduced picture of a route: its address and the name of the variable its key lives in. */
const ROUTE_FIELDS_KEPT_APART = new Set(['displayName', 'api', 'baseURL', 'apiKeyEnv', 'apiKey', 'models'])

/**
 * The routes of a runner of the earlier shape, which still sent its routes as
 * the whole row plus, per route, the value of its key: reduced here to what
 * the current shape sends. The key values are dropped on the spot.
 */
function ownRoutesOfRow(piAi: { providers: Record<string, unknown>; keys: Record<string, { apiKey: string | null; machineLocal: boolean }> }): OwnRouteReport[] {
    const out: OwnRouteReport[] = []
    for (const [routeId, raw] of Object.entries(piAi.providers).slice(0, 64)) {
        if (!isRecord(raw)) continue
        const key = piAi.keys[routeId]
        const provider: Record<string, unknown> = {}
        for (const [name, value] of Object.entries(raw)) {
            if (!ROUTE_FIELDS_KEPT_APART.has(name)) provider[name] = value
        }
        out.push({
            routeId,
            displayName: typeof raw.displayName === 'string' ? raw.displayName.slice(0, 64) : '',
            api: typeof raw.api === 'string' ? raw.api : '',
            ...(typeof raw.baseURL === 'string' ? { baseUrl: raw.baseURL } : {}),
            ...(Object.keys(provider).length > 0 ? { provider } : {}),
            models: (Array.isArray(raw.models) ? raw.models : []).filter(isRecord),
            hasKey: Boolean(key?.apiKey),
            machineLocal: key?.machineLocal === true,
        })
    }
    return out
}

/** One of the machine's own dsh routes as a runner that can repeat the row tells it (the read of shape 3): its definition whole, and whether its key was read. */
type WholeOwnRoute = NonNullable<CollectModelSetupV3Response['dsh']>['routes'] extends readonly (infer Route)[] ? Route : never

const isWholeOwnRoute = (route: OwnRouteReport | WholeOwnRoute): route is WholeOwnRoute => isRecord(route.config) && !('api' in route)

/**
 * A route told whole (the read of shape 3) as the reduced picture the catalog
 * works with: its protocol, address, the rest of what it said, and its model
 * definitions — read out of its definition — beside that definition itself.
 */
function ownRouteOfWhole(route: { routeId: string; displayName: string; config: Record<string, unknown>; hasKey: boolean; machineLocal: boolean }): OwnRouteReport {
    // A credential written into the definition stays in `config`, where the catalog's own check finds it.
    const { displayName: _name, api, baseURL, apiKeyEnv: _keyName, models, ...provider } = route.config
    return {
        routeId: route.routeId,
        displayName: route.displayName,
        api: typeof api === 'string' ? api : '',
        ...(typeof baseURL === 'string' ? { baseUrl: baseURL } : {}),
        ...(Object.keys(provider).length > 0 ? { provider } : {}),
        models: (Array.isArray(models) ? models : []).filter(isRecord),
        hasKey: route.hasKey,
        machineLocal: route.machineLocal,
        config: route.config,
    }
}

/**
 * A runner's answer as one picture. A runner of the earlier shape (it still
 * sends key values) is read the same way: of a key only the fact that there is
 * one is kept — the value is dropped here and goes no further.
 */
export function machineReportOf(answer: CollectModelSetupResponse | CollectModelSetupV2Response | CollectModelSetupV3Response): MachineReport {
    const report: MachineReport = {}
    if (answer.claude) {
        const claude = answer.claude
        const entry: NonNullable<MachineReport['claude']> = {
            status: claude.status,
            hasKey: 'hasKey' in claude ? claude.hasKey : Boolean(claude.apiKey),
            seats: claude.seats,
        }
        if (claude.note) entry.note = claude.note
        if (claude.baseUrl) entry.baseUrl = claude.baseUrl
        if (claude.authEnvName) entry.authEnvName = claude.authEnvName
        report.claude = entry
    }
    if (answer.dsh) {
        const dsh = answer.dsh
        const entry: NonNullable<MachineReport['dsh']> = {
            status: dsh.status,
            baseUrl: dsh.baseUrl,
            hasKey: 'hasKey' in dsh ? dsh.hasKey : Boolean(dsh.apiKey),
            defaultModelId: dsh.defaultModelId,
            models: dsh.models,
        }
        if (dsh.note) entry.note = dsh.note
        if (dsh.ownLlmConfig) entry.ownLlmConfig = dsh.ownLlmConfig
        if ('piAi' in dsh && dsh.piAi) entry.routes = ownRoutesOfRow(dsh.piAi)
        else if ('routes' in dsh && dsh.routes) {
            // A route told whole (the read of shape 3) is read out of its definition; the reduced one is taken as it is.
            entry.routes = (dsh.routes as readonly (OwnRouteReport | WholeOwnRoute)[]).map((route) => (isWholeOwnRoute(route) ? ownRouteOfWhole(route) : route))
        }
        report.dsh = entry
    }
    return report
}

/**
 * Read a machine into the catalog. What the machine itself uses, and has a key
 * for on the machine, is filed under a gateway of the catalog with the machine
 * as that gateway's key holder; its models are ticked (they are what the
 * machine runs on). A machine whose own dsh routes the hub cannot keep is left
 * alone: its dsh is `legacy` then, as before the catalog.
 */
export function mergeCollectedSetup(
    current: ModelCatalog | null,
    machineId: string,
    machineName: string,
    report: MachineReport,
    now: number,
    /** How the machine's setup files stood when it was read, and what shape of runner answer it was read from. */
    stamps: { setupFingerprint?: string; readWith?: number } = {}
): ModelCatalog {
    const catalog: ModelCatalog = current
        ? { ...current, sources: current.sources.map((source) => ({ ...source })), models: current.models.map((model) => ({ ...model })), machines: { ...current.machines } }
        : { revision: 1, updatedAt: now, sources: [], models: [], machines: {} }
    const previous = catalog.machines[machineId]
    const machine: { name: string; collectedAt: number; setupFingerprint?: string; readWith?: number } = { name: machineName || previous?.name || machineId, collectedAt: now }
    const notes: string[] = []
    // A gateway the catalog has no room for: said in the note, and the machine keeps using it as it does.
    const file = (baseUrl: string, agent: ModelCatalogAgent, options: UpsertSourceOptions): ModelCatalogSource | null => {
        try {
            return upsertSource(catalog, baseUrl, agent, { ...options, machineId })
        } catch (error) {
            notes.push(error instanceof Error ? error.message : String(error))
            return null
        }
    }

    if (report.claude) {
        const claude = report.claude
        const entry: NonNullable<ModelCatalogMachine['claude']> = { status: claude.status, seats: claude.seats }
        if (claude.note) entry.note = claude.note
        if (claude.status === 'managed' && claude.baseUrl && claude.hasKey && claude.authEnvName) {
            const context1m = inferContext1m(claude.seats)
            const haikuSeat = claude.seats.ANTHROPIC_DEFAULT_HAIKU_MODEL
            const fastModel = haikuSeat && !CLAUDE_ALIAS_VALUES.has(haikuSeat) ? stripClaude1mSuffix(haikuSeat) : undefined
            const source = file(claude.baseUrl, 'claude', {
                machineName: machine.name,
                authEnvName: claude.authEnvName,
                context1m,
                ...(fastModel ? { fastModel } : {}),
            })
            if (source) {
                for (const gatewayModel of claudeModelsInUse(claude.seats)) {
                    upsertModel(catalog, source.id, gatewayModel, 'claude', { shownInPicker: true, origin: 'machine' })
                }
                entry.ownSourceId = source.id
            }
        }
        if (notes.length > 0) entry.note = notes.join('; ').slice(0, 256)
        Object.assign(machine, { claude: entry })
    }

    if (report.dsh) {
        const dsh = report.dsh
        const entry: NonNullable<ModelCatalogMachine['dsh']> = { status: dsh.status, defaultModelId: dsh.defaultModelId }
        notes.length = 0
        let note = dsh.note

        // The machine's own dsh routes. When the hub cannot keep what the runner said of them, the machine is one whose dsh it leaves alone.
        const ownRoutes = dsh.status === 'routes' ? mergeOwnRoutes(catalog, machine.name, dsh.routes, previous?.dsh?.ownRoutes, machineId) : undefined
        if (ownRoutes?.held) {
            entry.status = 'legacy'
            // The note has a length the record can hold; the path in it is cut, never the words around it.
            note = `DSH routes of this machine ${ownRoutes.held.slice(0, 180)}; leaving DSH unmanaged`.slice(0, 256)
        } else {
            if (ownRoutes) entry.ownRoutes = ownRoutes.ownRoutes
            // The gateway of the fixed route, when the machine reaches one and the runner read its key.
            if ((dsh.status === 'managed' || dsh.status === 'routes') && dsh.baseUrl && dsh.hasKey) {
                const source = file(dsh.baseUrl, 'dsh', { machineName: machine.name, ...(previous?.dsh?.ownSourceId ? { knownSourceId: previous.dsh.ownSourceId } : {}) })
                if (source) {
                    for (const model of dsh.models) {
                        upsertModel(catalog, source.id, model.id, 'dsh', { shownInPicker: model.id === dsh.defaultModelId, origin: 'machine' })
                    }
                    if (dsh.defaultModelId && !dsh.models.some((model) => model.id === dsh.defaultModelId)) {
                        upsertModel(catalog, source.id, dsh.defaultModelId, 'dsh', { shownInPicker: true, origin: 'machine' })
                    }
                    entry.ownSourceId = source.id
                }
            }
            // What dsh was told about the machine's own fixed route: repeated whole when the
            // catalog adds models to that route, since a patch replaces its config — and, on a machine
            // whose own routes another tool wrote, what that route is built from and put back to.
            if ((dsh.status === 'managed' || dsh.status === 'routes') && dsh.ownLlmConfig) entry.ownLlmConfig = dsh.ownLlmConfig
            if (dsh.status === 'managed' || dsh.status === 'routes') entry.ownModels = dsh.models
            if (notes.length > 0) note = [note, ...notes].filter(Boolean).join('; ').slice(0, 256)
        }
        // A machine whose dsh the hub leaves alone (it cannot repeat what the machine has) keeps the gateways it was
        // last read with: its keys did not go anywhere, and the other machines reach them through it as before.
        if (entry.status === 'legacy') {
            if (previous?.dsh?.ownRoutes) entry.ownRoutes = previous.dsh.ownRoutes
            if (previous?.dsh?.ownSourceId) entry.ownSourceId = previous.dsh.ownSourceId
        }
        if (note) entry.note = note
        Object.assign(machine, { dsh: entry })
    }

    // How the machine's files stood: as its runner just said, else as last known (no heartbeat carried one since the hub started).
    machine.setupFingerprint = stamps.setupFingerprint ?? previous?.setupFingerprint
    machine.readWith = stamps.readWith ?? MODEL_CATALOG_READ_VERSION
    catalog.machines = { ...catalog.machines, [machineId]: machine as ModelCatalog['machines'][string] }
    // A gateway the machine reached before and no longer does — it moved to another address — is the one in its place now, for this machine.
    linkMovedGateways(catalog, previous, machineId)
    unshowModelsNobodyUses(catalog)
    // What the machines hold now is the list: a gateway this read found nobody holding any more is not kept (see `settle`).
    return canonicalize(catalog, { afterRead: true })
}

/**
 * A machine that reached a gateway the last time it was read and reaches
 * another one now — the same one at another address, or the one put in its
 * place — left nobody holding the key of the first (for that agent): the
 * gateway in its place now takes over its id, as the gateway that stayed
 * takes over the one merged into it. Its models and ticks go there (see
 * `settle`), and what named the old gateway — sessions, tokens — means the
 * new one. Nothing is linked when another machine still holds the old one:
 * it is its own still.
 */
function linkMovedGateways(catalog: ModelCatalog, previous: ModelCatalog['machines'][string] | undefined, machineId: string): void {
    if (!previous) return
    const machine = catalog.machines[machineId]
    if (!machine) return
    const link = (agent: ModelCatalogAgent, was: string | undefined, now: string | undefined): void => {
        if (!was || !now || was === now) return
        const old = catalog.sources.find((source) => source.id === was)
        const next = catalog.sources.find((source) => source.id === now)
        // The old gateway has a side for the agent, and nobody holds its key any more; the new one has a side for it too.
        if (!old || !next || old[agent] === undefined || next[agent] === undefined || keyHoldersOf(catalog, was, agent).length > 0) return
        addFormerIds(next, agent, [was, ...formerIdsOf(old, agent)])
    }
    link('claude', previous.claude?.ownSourceId, machine.claude?.ownSourceId)
    link('dsh', previous.dsh?.ownSourceId, machine.dsh?.ownSourceId)
    for (const route of previous.dsh?.ownRoutes ?? []) {
        const again = machine.dsh?.ownRoutes?.find((candidate) => candidate.routeId === route.routeId)
        link('dsh', route.sourceId, again?.sourceId)
    }
}

/** The models a launch plan may carry where the contract caps a list: the current one first, then the ticked ones, then the rest — each group in the order given, none twice, at most `limit`. */
export function pickPlanModels<T>(candidates: readonly T[], isCurrent: (candidate: T) => boolean, isTicked: (candidate: T) => boolean, limit: number): T[] {
    const current = candidates.filter(isCurrent)
    const ticked = candidates.filter((candidate) => !isCurrent(candidate) && isTicked(candidate))
    const rest = candidates.filter((candidate) => !isCurrent(candidate) && !isTicked(candidate))
    return [...current, ...ticked, ...rest].slice(0, Math.max(0, limit))
}

/** The machines that hold a key for a gateway for an agent: those read with the gateway as their own. */
export function keyHoldersOf(catalog: ModelCatalog, sourceId: string, agent: ModelCatalogAgent): string[] {
    const out: string[] = []
    for (const [machineId, machine] of Object.entries(catalog.machines)) {
        if (agent === 'claude') {
            if (machine.claude?.ownSourceId === sourceId) out.push(machineId)
        } else if (machine.dsh?.ownSourceId === sourceId || machine.dsh?.ownRoutes?.some((route) => route.sourceId === sourceId)) {
            out.push(machineId)
        }
    }
    return out
}

/**
 * Take a gateway out of the catalog with the models under it. Whoever asks
 * made sure no machine holds its key (`machinesHoldingOf`). Says how many
 * models went with it.
 */
export function removeSource(catalog: ModelCatalog, sourceId: string): number {
    const before = catalog.models.length
    catalog.sources = catalog.sources.filter((source) => source.id !== sourceId)
    catalog.models = catalog.models.filter((model) => model.sourceId !== sourceId)
    return before - catalog.models.length
}

/** Take one model out of the catalog. */
export function removeModel(catalog: ModelCatalog, modelId: string): void {
    catalog.models = catalog.models.filter((model) => model.id !== modelId)
}

/** Take a machine's record out of the catalog. What was shown only because that machine used it is not shown any more. */
export function removeMachine(catalog: ModelCatalog, machineId: string): void {
    const machines = { ...catalog.machines }
    delete machines[machineId]
    catalog.machines = machines
    unshowModelsNobodyUses(catalog)
}

/** Move a gateway to another address: the gateway it would be one with, when there is one. */
export function readdressSource(catalog: ModelCatalog, sourceId: string, baseUrl: string): { moved: true } | { moved: false; takenBy: string } {
    const source = catalog.sources.find((candidate) => candidate.id === sourceId)
    if (!source) return { moved: true }
    const normalized = normalizeGatewayUrl(baseUrl)
    const other = catalog.sources.find((candidate) => candidate.id !== sourceId && sameGateway(candidate, { ...source, baseUrl: normalized }))
    if (other) return { moved: false, takenBy: other.id }
    source.baseUrl = addressAsWritten(baseUrl)
    // Which machine a gateway is the own one of follows its address, not the address it used to have: the first
    // machine that holds its key (several holders on a loopback address are split into one gateway each when
    // the catalog is read again).
    if (!isLoopbackGatewayUrl(normalized)) delete source.machineId
    else {
        const holders = machinesHoldingOf(catalog, sourceId)
        if (holders.length > 0) source.machineId = holders[0]
        else delete source.machineId
    }
    return { moved: true }
}

/**
 * The gateway an id stands for, as the catalog holds it now: an id that was
 * merged into another gateway on read (a former id of it) is that gateway's;
 * any other id is itself.
 */
export function canonicalGatewayId(catalog: ModelCatalog, id: string, agent?: ModelCatalogAgent): string {
    // A gateway that is its own still — with the side of the agent asked for, when one is.
    const own = catalog.sources.find((source) => source.id === id)
    if (own && (!agent || own[agent] !== undefined)) return id
    // For an agent, a gateway that took over that agent's side of the one named is asked first: the whole of a
    // gateway's former ids may have gone to another gateway for the other agent.
    if (agent) {
        const heir = catalog.sources.find((source) => formerIdsOf(source, agent).includes(id))
        if (heir) return heir.id
    }
    return catalog.sources.find((source) => source.formerIds?.includes(id))?.id ?? id
}

/** Every machine that holds a key for a gateway, for either agent, in the order of the catalog's records. */
export function machinesHoldingOf(catalog: ModelCatalog, sourceId: string): string[] {
    return [...new Set([...keyHoldersOf(catalog, sourceId, 'claude'), ...keyHoldersOf(catalog, sourceId, 'dsh')])]
}

/** The machines that still use a model, as their records say: it would come back at their next read. */
export function machinesUsingModel(catalog: ModelCatalog, row: ModelCatalogModel): string[] {
    const out: string[] = []
    const id = stripClaude1mSuffix(row.model)
    for (const [machineId, machine] of Object.entries(catalog.machines)) {
        const claude = row.agents.includes('claude') && machine.claude?.ownSourceId === row.sourceId && claudeModelsInUse(machine.claude.seats).includes(id)
        const dsh = row.agents.includes('dsh') && machine.dsh && (
            // What the machine's default route starts on counts as used, as a model of that route does.
            (machine.dsh.ownSourceId === row.sourceId && ((machine.dsh.ownModels ?? []).some((entry) => entry.id === row.model) || machine.dsh.defaultModelId === row.model))
            || (machine.dsh.ownRoutes ?? []).some((route) => route.sourceId === row.sourceId && route.models.some((entry) => entry.id === row.model))
        )
        if (claude || dsh) out.push(machineId)
    }
    return out
}

/**
 * Models shown only because a machine used them stop being shown once no
 * machine holds a key for their gateway any more (it moved away, or was
 * forgotten). The owner's ticks are theirs and stay; what they added by hand
 * and what they ticked stays shown.
 */
function unshowModelsNobodyUses(catalog: ModelCatalog): void {
    const holders = new Map(catalog.sources.map((source) => [source.id, machinesHoldingOf(catalog, source.id)]))
    for (const row of catalog.models) {
        if (row.shownInPicker && !row.tickChosen && row.origin === 'machine' && (holders.get(row.sourceId)?.length ?? 0) === 0) row.shownInPicker = false
    }
}

/**
 * Fold a gateway's model list into the catalog. Models nobody uses yet are
 * kept unticked; a model that was already there only gains the agent whose
 * key could see it.
 *
 * With `listedBy` — the latest list each machine holding a key for the
 * gateway got — the models are also pruned: one the gateway was found to
 * list before (`origin: 'discovered'`) that no holder's list has any more is
 * dropped for that agent, unless the owner ticked or unticked it themselves:
 * it stays, `missing`. Nothing is pruned while no holder has a list.
 */
export function mergeProbedModels(
    current: ModelCatalog,
    sourceId: string,
    agent: ModelCatalogAgent,
    listedModelIds: readonly string[],
    now: number,
    listedBy?: (machineId: string) => readonly string[] | undefined
): { catalog: ModelCatalog; added: number } {
    let added = 0
    const catalog: ModelCatalog = { ...current, sources: current.sources.map((source) => ({ ...source })), models: current.models.map((model) => ({ ...model })) }
    for (const model of listedModelIds) {
        const existed = catalog.models.some((row) => row.sourceId === sourceId && row.model === model)
        upsertModel(catalog, sourceId, model, agent, { shownInPicker: false, origin: 'discovered' })
        if (!existed) added += 1
    }
    const source = catalog.sources.find((candidate) => candidate.id === sourceId)
    if (source) source.discoveredAt = now
    if (listedBy) pruneUnlisted(catalog, sourceId, agent, listedBy)
    return { catalog, added }
}

function pruneUnlisted(catalog: ModelCatalog, sourceId: string, agent: ModelCatalogAgent, listedBy: (machineId: string) => readonly string[] | undefined): void {
    const lists = keyHoldersOf(catalog, sourceId, agent).map(listedBy).filter((list): list is readonly string[] => list !== undefined)
    if (lists.length === 0) return
    const kept: ModelCatalogModel[] = []
    for (const row of catalog.models) {
        if (row.sourceId !== sourceId || !row.agents.includes(agent) || row.origin !== 'discovered') {
            kept.push(row)
            continue
        }
        if (lists.some((list) => list.includes(row.model))) {
            if (row.missing) delete row.missing
            kept.push(row)
            continue
        }
        if (row.tickChosen) {
            row.missing = true
            kept.push(row)
            continue
        }
        if (row.agents.length > 1) kept.push({ ...row, agents: row.agents.filter((other) => other !== agent) })
    }
    catalog.models = kept
}

// ---------------------------------------------------------------------------
// A catalog as this version reads it, whatever version wrote it
// ---------------------------------------------------------------------------

/** An id derived from what it stands for, so that reading again finds the same. */
function derivedId(prefix: 'src' | 'm', from: string, by: string): string {
    return `${prefix}_${createHash('sha256').update(`${prefix}|${from}|${by}`).digest('hex').slice(0, 8)}`
}

/** A name the hub gave a gateway itself: a well-known one, "<machine>的网关", or its host name (with or without ` (n)`). */
function isAutoName(source: ModelCatalogSource): boolean {
    const name = source.name
    if (!name || KNOWN_GATEWAY_NAMES.some(([, known]) => known === name) || name.endsWith('的网关')) return true
    let hostname: string
    try {
        hostname = new URL(source.baseUrl).hostname.replace(/^www\./, '')
    } catch {
        return false
    }
    return name === hostname || name.startsWith(`${hostname} (`)
}

const machineNameOf = (catalog: ModelCatalog, machineId: string): string => catalog.machines[machineId]?.name || machineId

/** Whether a machine's record uses a model of a gateway: it runs on it (its seats or its fixed route), or one of its own dsh routes lists it. */
function machineUses(catalog: ModelCatalog, machineId: string, row: ModelCatalogModel): boolean {
    return machinesUsingModel(catalog, row).includes(machineId)
}

function repoint(catalog: ModelCatalog, from: string, to: string): void {
    for (const machine of Object.values(catalog.machines)) {
        if (machine.claude?.ownSourceId === from) machine.claude = { ...machine.claude, ownSourceId: to }
        if (machine.dsh?.ownSourceId === from) machine.dsh = { ...machine.dsh, ownSourceId: to }
        if (machine.dsh?.ownRoutes?.some((route) => route.sourceId === from)) {
            machine.dsh = { ...machine.dsh, ownRoutes: machine.dsh.ownRoutes.map((route) => (route.sourceId === from ? { ...route, sourceId: to } : route)) }
        }
    }
    for (const row of catalog.models) {
        if (row.sourceId === from) row.sourceId = to
    }
}

/**
 * A loopback gateway that an earlier version filed several machines under
 * is split into one per machine. The first machine keeps the gateway and its
 * models it runs on; each other machine gets one of its own, with the models
 * it runs on. Ids are derived, so a catalog read again splits the same way.
 */
function splitLoopback(catalog: ModelCatalog): void {
    for (const source of [...catalog.sources]) {
        if (!isLoopbackGatewayUrl(source.baseUrl)) continue
        const holders = machinesHoldingOf(catalog, source.id)
        if (source.machineId !== undefined && (holders.length === 0 || holders.every((holder) => holder === source.machineId))) continue
        const [first, ...others] = holders
        if (!first) continue
        const kept: ModelCatalogSource = { ...source, machineId: first }
        Object.assign(source, kept)
        const rows = catalog.models.filter((row) => row.sourceId === source.id)
        for (const row of rows) {
            if (row.shownInPicker && !row.tickChosen && row.origin === 'machine' && !machineUses(catalog, first, row)) row.shownInPicker = false
        }
        for (const other of others) {
            const id = derivedId('src', source.id, other)
            if (catalog.sources.some((candidate) => candidate.id === id)) continue
            const split: ModelCatalogSource = {
                ...structuredClone(kept),
                id,
                name: uniqueName(catalog, isAutoName(source) ? `${machineNameOf(catalog, other)}的网关` : `${source.name} (${machineNameOf(catalog, other)})`),
                machineId: other,
            }
            catalog.sources.push(split)
            for (const row of rows) {
                // Shown on the other machine's gateway when it runs on it — unless the owner decided about the tick.
                const copy: ModelCatalogModel = { ...structuredClone(row), id: derivedId('m', row.id, other), sourceId: id, shownInPicker: row.tickChosen === true ? row.shownInPicker : true }
                if (!machineUses(catalog, other, row)) continue
                catalog.models.push(copy)
            }
        }
        // The other machines' records point at their own gateways now.
        const perMachine = new Map(others.map((other) => [other, derivedId('src', source.id, other)] as const))
        for (const machineId of others) {
            const machine = catalog.machines[machineId]
            const own = perMachine.get(machineId)!
            if (machine?.claude?.ownSourceId === source.id) machine.claude = { ...machine.claude, ownSourceId: own }
            if (machine?.dsh?.ownSourceId === source.id) machine.dsh = { ...machine.dsh, ownSourceId: own }
            if (machine?.dsh?.ownRoutes?.some((route) => route.sourceId === source.id)) {
                machine.dsh = { ...machine.dsh, ownRoutes: machine.dsh.ownRoutes.map((route) => (route.sourceId === source.id ? { ...route, sourceId: own } : route)) }
            }
        }
    }
}

/**
 * Gateways that are one by address (and, for dsh, protocol) are merged: the
 * one more machines hold keeps its id; the ticks are the union; a name the
 * owner gave wins over one the hub made up.
 */
function mergeByAddress(catalog: ModelCatalog): void {
    for (const drop of [...catalog.sources]) {
        if (!catalog.sources.includes(drop)) continue
        const twin = catalog.sources.find((candidate) => candidate !== drop && sameGateway(candidate, drop))
        if (!twin) continue
        // The one more machines hold keeps its id; of two equally held, the one that came first.
        const byHolders = [twin, drop].sort((a, b) => (machinesHoldingOf(catalog, b.id).length - machinesHoldingOf(catalog, a.id).length) || (catalog.sources.indexOf(a) - catalog.sources.indexOf(b)))
        const [keep, gone] = byHolders
        if (gone.claude) keep.claude = { ...gone.claude, ...keep.claude }
        if (gone.dsh) keep.dsh = { ...gone.dsh, ...keep.dsh }
        // What each agent's side of the gateway merged away stood for before is this gateway's now too.
        addFormerIds(keep, 'claude', formerIdsOf(gone, 'claude'))
        addFormerIds(keep, 'dsh', formerIdsOf(gone, 'dsh'))
        if (isAutoName(keep) && !isAutoName(gone)) keep.name = gone.name
        else if (isAutoName(keep) && isAutoName(gone) && !keep.name.endsWith('的网关') && gone.name.endsWith('的网关')) keep.name = gone.name
        if (keep.discoveredAt === null) keep.discoveredAt = gone.discoveredAt
        // Sessions and tokens that name the gateway that was merged away mean the one that remains.
        keep.formerIds = [...new Set([...(keep.formerIds ?? []), gone.id, ...(gone.formerIds ?? [])])]
        if (keep.formerIds.length === 0) delete keep.formerIds
        const goneRows = catalog.models.filter((row) => row.sourceId === gone.id)
        for (const row of goneRows) {
            const into = catalog.models.find((candidate) => candidate !== row && candidate.sourceId === keep.id && candidate.model === row.model)
            if (!into) continue
            const rank = { machine: 0, manual: 1, discovered: 2 }
            Object.assign(into, {
                ...into,
                agents: [...new Set([...into.agents, ...row.agents])].sort(),
                // The owner's tick is theirs: a side they decided about says what is shown (the kept gateway's side, if both did).
                shownInPicker: row.tickChosen === true && into.tickChosen !== true
                    ? row.shownInPicker
                    : (into.tickChosen === true ? into.shownInPicker : (into.shownInPicker || row.shownInPicker)),
                tickChosen: into.tickChosen === true || row.tickChosen === true ? true : (into.tickChosen ?? row.tickChosen),
                origin: rank[into.origin] <= rank[row.origin] ? into.origin : row.origin,
                name: into.name ?? row.name,
                claudeModel: into.claudeModel ?? row.claudeModel,
                dshModel: into.dshModel ?? row.dshModel,
                ...(into.missing || row.missing ? { missing: true } : {}),
            })
            catalog.models.splice(catalog.models.indexOf(row), 1)
        }
        repoint(catalog, gone.id, keep.id)
        catalog.sources.splice(catalog.sources.indexOf(gone), 1)
    }
}

function canonicalize(catalog: ModelCatalog, options: { afterRead: boolean }): ModelCatalog {
    const next: ModelCatalog = {
        ...catalog,
        // The address stays as it was stored (a runner of an earlier build matches its key by it); gateways are merged by its normalized form.
        sources: catalog.sources.map((source) => ({ ...source })),
        models: catalog.models.map((row) => ({ ...row })),
        machines: structuredClone(catalog.machines),
    }
    splitLoopback(next)
    mergeByAddress(next)
    settle(next, options)
    return next
}

// ---------------------------------------------------------------------------
// What the machines hold, and nothing else
// ---------------------------------------------------------------------------

/** The ids a gateway had for an agent: those of the whole gateway, and those of that agent's side. */
function formerIdsOf(source: ModelCatalogSource, agent: ModelCatalogAgent): string[] {
    const own = agent === 'claude' ? source.claudeFormerIds : source.dshFormerIds
    return [...new Set([...(source.formerIds ?? []), ...(own ?? [])])]
}

type FormerIdsKey = 'claudeFormerIds' | 'dshFormerIds'

/** Remembers, on one agent's side of a gateway, the ids that side of other gateways had. */
function addFormerIds(source: ModelCatalogSource, agent: ModelCatalogAgent, ids: readonly string[]): void {
    const key: FormerIdsKey = agent === 'claude' ? 'claudeFormerIds' : 'dshFormerIds'
    const next = [...new Set([...(source[key] ?? []), ...ids])].sort().slice(0, 64)
    if (next.length === 0) delete source[key]
    else source[key] = next
}

/**
 * The gateways that stand in for one, for an agent, with a machine that holds
 * a key for them for that agent: those that say they took its id over (the
 * gateway in a machine's place now that the one it reached before moved; see
 * `linkMovedGateways`), then those at the same address (on a loopback
 * address, the same machine's). In the order of the catalog.
 */
function successorsOf(catalog: ModelCatalog, source: ModelCatalogSource, agent: ModelCatalogAgent): ModelCatalogSource[] {
    const held = (candidate: ModelCatalogSource): boolean => keyHoldersOf(catalog, candidate.id, agent).length > 0
    const heirs = catalog.sources.filter((candidate) => candidate !== source && candidate[agent] !== undefined && formerIdsOf(candidate, agent).includes(source.id) && held(candidate))
    const atAddress = catalog.sources.filter((candidate) =>
        candidate !== source && candidate[agent] !== undefined
        && normalizeGatewayUrl(candidate.baseUrl) === normalizeGatewayUrl(source.baseUrl)
        && !(isLoopbackGatewayUrl(source.baseUrl) && candidate.machineId !== source.machineId)
        && held(candidate))
    return [...heirs, ...atAddress.filter((candidate) => !heirs.includes(candidate))]
}

/** Whether one of the machines' own dsh routes, filed under a gateway, defines a model by this id. */
function routeDefines(catalog: ModelCatalog, sourceId: string, modelId: string): boolean {
    for (const machine of Object.values(catalog.machines)) {
        if ((machine.dsh?.ownRoutes ?? []).some((route) => route.sourceId === sourceId && route.models.some((entry) => entry.id === modelId))) return true
    }
    return false
}

const ORIGIN_RANK = { machine: 0, manual: 1, discovered: 2 } as const

/**
 * Puts a model row under the gateway that stands in for its own. The row that
 * is there for that model keeps its definition and takes what the other row
 * decided (the owner's tick above all); a model the gateway did not have gets
 * a row of its own, under an id derived from both, so that reading again
 * finds the same.
 */
function carryRow(catalog: ModelCatalog, row: ModelCatalogModel, agent: ModelCatalogAgent, into: ModelCatalogSource): void {
    const existing = catalog.models.find((candidate) => candidate.sourceId === into.id && candidate.model === row.model && candidate.agents.includes(agent))
    if (!existing) {
        if (catalog.models.length >= MAX_CATALOG_MODELS) return
        const derived = derivedId('m', row.id, into.id)
        catalog.models.push({
            ...structuredClone(row),
            id: catalog.models.some((candidate) => candidate.id === derived) ? newCatalogModelId() : derived,
            sourceId: into.id,
            agents: [agent],
        })
        return
    }
    existing.agents = [...new Set([...existing.agents, agent])].sort()
    // The owner's tick is theirs: a side they decided about says what is shown.
    existing.shownInPicker = row.tickChosen === true && existing.tickChosen !== true
        ? row.shownInPicker
        : (existing.tickChosen === true ? existing.shownInPicker : (existing.shownInPicker || row.shownInPicker))
    if (existing.tickChosen === true || row.tickChosen === true) existing.tickChosen = true
    else existing.tickChosen = existing.tickChosen ?? row.tickChosen
    if (existing.tickChosen === undefined) delete existing.tickChosen
    if (ORIGIN_RANK[row.origin] < ORIGIN_RANK[existing.origin]) existing.origin = row.origin
    existing.name = existing.name ?? row.name
    existing.claudeModel = existing.claudeModel ?? row.claudeModel
    existing.dshModel = existing.dshModel ?? row.dshModel
    if (existing.missing || row.missing) existing.missing = true
}

/**
 * The list is what the machines hold, and nothing else. A gateway's side no
 * machine holds a key for any more — a machine's route filed under another id
 * after a change of how gateways are told apart, a gateway a machine moved
 * away from — is not a group of its own: its models go to the gateways at the
 * same address that do hold one for that agent (each to the route that
 * defines it), carrying the owner's ticks, and sessions that name the old id
 * mean the gateway that took them. A gateway nobody holds a key for, for any
 * agent, is gone. A model a machine ran on and no longer does is gone too,
 * unless the owner decided about its tick: what is read is what is listed.
 *
 * A gateway at an address nothing else holds is kept while no machine was
 * read (`afterRead: false`, a catalog as it was stored): a machine may hold
 * its key again at its next read, and the owner's ticks on it are worth
 * waiting for. Once a machine was read (`afterRead: true`) it is gone: what
 * was read is all there is.
 *
 * Reading again finds everything as it left it: the rows it moves get ids
 * derived from what they are.
 */
function settle(catalog: ModelCatalog, options: { afterRead: boolean }): void {
    /** Per gateway that gave up a side: which gateway took it, and the ids that mean the taker now. */
    const tookOver = new Map<string, Map<ModelCatalogSource, Set<string>>>()
    const remember = (gone: string, heir: ModelCatalogSource | undefined, ids: readonly string[]): void => {
        if (!heir || ids.length === 0) return
        const heirs = tookOver.get(gone) ?? new Map()
        heirs.set(heir, new Set([...(heirs.get(heir) ?? []), ...ids]))
        tookOver.set(gone, heirs)
    }
    for (const source of [...catalog.sources]) {
        for (const agent of ['claude', 'dsh'] as const) {
            const rows = catalog.models.filter((row) => row.sourceId === source.id && row.agents.includes(agent))
            if (source[agent] !== undefined && keyHoldersOf(catalog, source.id, agent).length > 0) continue
            const successors = successorsOf(catalog, source, agent)
            // Nothing at this address stands in for it, and no machine was read since it was stored: kept until one is.
            if (successors.length === 0 && !options.afterRead) continue
            // The gateway the owner knows as the same one (the route shows the same name, or the gateway has it): the rest goes there too.
            const primary = successors.find((candidate) =>
                (agent === 'dsh' && source.dsh?.routeName !== undefined && candidate.dsh?.routeName === source.dsh.routeName) || candidate.name === source.name)
                ?? successors[0]
            for (const row of rows) {
                // Nothing but a listing — found on the gateway, shown by nobody, decided about by nobody: the gateway that stands in lists its own.
                if (!row.shownInPicker && row.tickChosen !== true && row.origin !== 'machine') continue
                const targets = !primary ? [] : agent === 'dsh'
                    ? [...new Set([...successors.filter((candidate) => routeDefines(catalog, candidate.id, row.model)), primary])]
                    : [primary]
                for (const target of targets) carryRow(catalog, row, agent, target)
            }
            // What that side had under it is no longer under this gateway.
            for (const row of rows) {
                if (row.agents.length > 1) row.agents = row.agents.filter((other) => other !== agent)
            }
            catalog.models = catalog.models.filter((row) => !(row.sourceId === source.id && row.agents.includes(agent)))
            if (source[agent] !== undefined) {
                const ids = [...formerIdsOf(source, agent), source.id]
                if (primary) addFormerIds(primary, agent, ids)
                remember(source.id, primary, ids)
                delete source[agent]
            }
        }
    }
    for (const source of [...catalog.sources]) {
        if (source.claude !== undefined || source.dsh !== undefined) continue
        const heirs = [...(tookOver.get(source.id)?.entries() ?? [])]
        // Every side of it went to one other gateway: that gateway is what its ids mean, for every agent alike.
        if (heirs.length === 1 && heirs[0]![0] !== source) {
            const [heir, ids] = heirs[0]!
            heir.formerIds = [...new Set([...(heir.formerIds ?? []), ...ids])].sort().slice(0, 64)
        }
        tookOver.delete(source.id)
        catalog.models = catalog.models.filter((row) => row.sourceId !== source.id)
        catalog.sources.splice(catalog.sources.indexOf(source), 1)
    }
    // A name that was made unique against a gateway that is gone is the plain name again, when nothing else has it.
    for (const source of catalog.sources) {
        const plain = /^(.*) \(\d+\)$/.exec(source.name)?.[1]
        if (plain && !catalog.sources.some((other) => other !== source && other.name === plain)) source.name = plain
    }
    // What a machine ran on and no longer does is not in the list either, unless the owner decided about its tick.
    // Said by a read of a machine, which is where "no longer" is known.
    if (options.afterRead) {
        for (const row of [...catalog.models]) {
            if (row.origin === 'machine' && row.tickChosen !== true && machinesUsingModel(catalog, row).length === 0) {
                catalog.models.splice(catalog.models.indexOf(row), 1)
            }
        }
        unshowModelsNobodyUses(catalog)
    }
}

/** The groups a machine has, as it lists them itself (see `ModelCatalogGroupView`); undefined for a machine the catalog has no record of. */
export function machineGroups(catalog: ModelCatalog, machineId: string): ModelCatalogGroupView[] | undefined {
    const machine = catalog.machines[machineId]
    if (!machine) return undefined
    const groups: ModelCatalogGroupView[] = []
    const agentsOf = new Map<string, Set<ModelCatalogAgent>>()
    /** The group of a gateway the machine uses, as it is listed for this machine already, else a new one at the end. */
    const groupOf = (sourceId: string): ModelCatalogGroupView | undefined => {
        let group = groups.find((candidate) => candidate.sourceId === sourceId)
        if (group) return group
        const source = catalog.sources.find((candidate) => candidate.id === sourceId)
        if (!source) return undefined
        group = { sourceId, name: source.name, agents: [], models: 0 }
        groups.push(group)
        agentsOf.set(sourceId, new Set())
        return group
    }
    const withAgent = (sourceId: string | undefined, agent: ModelCatalogAgent): ModelCatalogGroupView | undefined => {
        const group = sourceId ? groupOf(sourceId) : undefined
        if (group && sourceId) agentsOf.get(sourceId)!.add(agent)
        return group
    }
    // Claude Code: the machine's gateway.
    withAgent(machine.claude?.ownSourceId, 'claude')
    // dsh: the gateway behind its default route, then each of its own routes in its order.
    const fixed = withAgent(machine.dsh?.ownSourceId, 'dsh')
    if (fixed) fixed.dsh = { ...fixed.dsh, fixed: true }
    for (const route of machine.dsh?.ownRoutes ?? []) {
        const group = withAgent(route.sourceId, 'dsh')
        if (group) {
            // A route of the machine's own is named as the machine names it.
            group.name = route.displayName || group.name
            group.dsh = { ...group.dsh, routes: [...new Set([...(group.dsh?.routes ?? []), route.routeId])].slice(0, 8) }
            continue
        }
        groups.push({
            name: route.displayName || route.routeId,
            agents: ['dsh'],
            dsh: { routes: [route.routeId] },
            routeModels: route.models.map((entry) => ({ id: entry.id, ...(entry.name ? { name: entry.name } : {}) })),
            models: route.models.length,
        })
    }
    for (const group of groups) {
        if (!group.sourceId) continue
        const agents = agentsOf.get(group.sourceId) ?? new Set()
        group.agents = (['claude', 'dsh'] as const).filter((agent) => agents.has(agent))
        group.models = catalog.models.filter((row) => row.sourceId === group.sourceId && row.agents.some((agent) => agents.has(agent))).length
    }
    return groups
}
