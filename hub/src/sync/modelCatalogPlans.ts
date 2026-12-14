import {
    CLAUDE_LAUNCH_BLANK_ENV_KEYS,
    DSH_DEFAULT_PROTOCOL,
    DSH_OWN_ROUTE,
    MODEL_LAUNCH_LIMITS,
    catalogKeyEnvName,
    catalogRouteName,
    claudeCatalogValue,
    claudeModelString,
    dshModelValue,
    normalizeClaude1mSuffix,
    parseClaudeCatalogValue,
    parseDshModelValue,
    sourceIdOfCatalogRoute,
    stripClaude1mSuffix,
    type ModelCatalog,
    type ModelCatalogAgent,
    type ModelCatalogModel,
    type DshProtocol,
    type ModelCatalogSource,
    type ModelLaunchPlan,
    type ProbeModelSourceResult,
} from '@berry/protocol/modelCatalog'
import type { ClaudeModelSummary, DshModelSummary } from '@berry/protocol/apiTypes'
import type { DshModelEntry } from '@berry/protocol/agentModelConfig'
import { canonicalGatewayId, dshRouteAddress, dshRouteBaseUrl, keyHoldersOf, pickPlanModels } from '../config/modelCatalog'

/**
 * Pure decisions about the model catalog: which gateways a machine can use,
 * what a session on it is started with, and what its pickers list. Nothing
 * here reads or writes; the hub's stores are passed in. No key passes through
 * here: a launch plan names a gateway and says whether this machine holds its
 * key; the runner has the key, and for any other gateway the hub's entry does.
 */

export type CatalogAgent = ModelCatalogAgent

/** What the last probe from one machine said about one gateway, per agent. */
export interface GatewayProbe {
    claude: ProbeModelSourceResult
    dsh: ProbeModelSourceResult
    checkedAt: number
}

export type ReachabilityLookup = (machineId: string, sourceId: string) => GatewayProbe | undefined

/**
 * Whether a machine can make a call just now for a gateway whose key it
 * holds: a gateway whose key is on another machine can be used only while
 * such a machine can. `cannotServe`, when given, says of a machine that
 * cannot that it is connected but its runner is of a build that cannot make
 * calls for other machines — then the gateway is out of reach because that
 * machine needs an update, not because it is away.
 */
export type OnlineLookup = ((machineId: string) => boolean) & { cannotServe?: (machineId: string) => boolean }

export interface GatewayAccess {
    available: boolean
    /**
     * Why not, as a short code the page puts into words: `machine-offline` (no machine that holds the
     * gateway's key is connected), `machine-old-runner` (a machine that holds it is connected, but its
     * runner is of a build that cannot make the call), `no-key`, `not-mounted`. Absent when available.
     */
    reasonCode?: string
}

const CLAUDE_ALIASES: ReadonlySet<string> = new Set(['default', 'auto', 'opus', 'sonnet', 'haiku', 'fable', 'opusplan'])

/**
 * The candidates a plan keeps within what one plan may carry (the contract's
 * `MODEL_LAUNCH_LIMITS`): the catalog holds more than any of those, and a plan
 * past one is refused whole by the runner. Under the limit the list is the
 * catalog's, as it is — nothing is moved, exactly what the hub handed out
 * before the limits existed; only a list past its limit is picked through
 * `pickPlanModels` (the session's own, then the owner's ticked, then the rest).
 */
function withinPlanLimit<T>(candidates: readonly T[], isCurrent: (candidate: T) => boolean, isTicked: (candidate: T) => boolean, limit: number): T[] {
    return candidates.length <= limit ? [...candidates] : pickPlanModels(candidates, isCurrent, isTicked, limit)
}

/**
 * Whether a spawn or a pick named a model of the catalog: Claude's
 * `src_…:model`, a route of the catalog, or — on a machine whose fixed
 * route the catalog points at the session's proxy — a model under that
 * route. Such a model was picked for where it is; a name Claude Code or
 * dsh knows on the machine was not. The catalog's value is never handed
 * to an agent as a model name without the plan that puts it on its
 * gateway.
 */
export function namesACatalogModel(model: string | undefined, plan: Pick<CatalogPlan, 'launch'> | null): boolean {
    if (model === undefined) return false
    if (parseClaudeCatalogValue(model)) return true
    const route = parseDshModelValue(model)?.route
    if (route === undefined) return false
    return Boolean(sourceIdOfCatalogRoute(route)) || (route === DSH_OWN_ROUTE && Boolean(plan?.launch?.dsh?.fixed))
}

/** The model a stored value names, without its gateway or route and without Claude's `[1m]`: what two values name the same model by. */
function modelNamedBy(value: string): string | undefined {
    return parseClaudeCatalogValue(value)?.model ?? parseDshModelValue(value)?.modelId ?? (CLAUDE_ALIASES.has(value) ? undefined : value)
}

/** Whether two stored model values (a catalog value, a dsh route value, or a bare name) name the same model. */
export function namesTheSameModel(one: string, other: string): boolean {
    const a = modelNamedBy(one)
    const b = modelNamedBy(other)
    return a !== undefined && b !== undefined && stripClaude1mSuffix(a) === stripClaude1mSuffix(b)
}

/** Whether a model row is one the owner ticked and the gateway then stopped listing (`missing`, when the catalog says so). */
function isMissing(row: ModelCatalogModel): boolean {
    return (row as { missing?: unknown }).missing === true
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
}
const ALIAS_SEAT_KEYS: ReadonlyArray<[string, string]> = [
    ['opus', 'ANTHROPIC_DEFAULT_OPUS_MODEL'],
    ['sonnet', 'ANTHROPIC_DEFAULT_SONNET_MODEL'],
    ['haiku', 'ANTHROPIC_DEFAULT_HAIKU_MODEL'],
    ['fable', 'ANTHROPIC_DEFAULT_FABLE_MODEL'],
]

/** True when the hub answers for this machine's agent from the catalog: it was read, and what it uses is something the catalog can hand out. */
export function isActiveFor(catalog: ModelCatalog | null, machineId: string, agent: CatalogAgent): boolean {
    const status = catalog?.machines[machineId]?.[agent]?.status
    // `routes`: dsh routes of the machine's own that another tool wrote. The hub answers for that machine
    // too, but only its fixed route is its to fill (see `buildModelLaunchPlan`); that row is never touched.
    return status === 'managed' || status === 'routes' || status === 'unconfigured'
}

/** The catalog gateway behind the machine's fixed dsh route (its own `llm-deepseek`), on a machine whose dsh the catalog manages. */
function ownSourceId(catalog: ModelCatalog, machineId: string, agent: CatalogAgent): string | undefined {
    const machineAgent = catalog.machines[machineId]?.[agent]
    return machineAgent?.status === 'managed' ? machineAgent.ownSourceId : undefined
}

/** The gateways this machine holds a key for, for the agent: what it was read with. */
function heldHere(catalog: ModelCatalog, machineId: string, agent: CatalogAgent): ReadonlySet<string> {
    const machine = catalog.machines[machineId]
    const ids = new Set<string>()
    if (agent === 'claude') {
        if (machine?.claude?.ownSourceId) ids.add(machine.claude.ownSourceId)
        return ids
    }
    if (machine?.dsh?.ownSourceId) ids.add(machine.dsh.ownSourceId)
    for (const route of machine?.dsh?.ownRoutes ?? []) {
        if (route.sourceId) ids.add(route.sourceId)
    }
    return ids
}

/**
 * Whether a machine can use a gateway for an agent. A gateway it holds a key
 * for itself always works (it is what the machine already runs on). Any other
 * gateway is reached through the hub, from a machine that holds its key: one
 * of those has to be connected. A gateway on another machine's loopback
 * address is one of those: the machine that reported it makes the call.
 */
export function accessTo(
    catalog: ModelCatalog,
    machineId: string,
    sourceId: string,
    agent: CatalogAgent,
    online: OnlineLookup
): GatewayAccess {
    // An id the catalog merged away is the gateway that stayed, for this agent.
    sourceId = canonicalGatewayId(catalog, sourceId, agent)
    const source = catalog.sources.find((candidate) => candidate.id === sourceId)
    if (!source || !source[agent]) return { available: false, reasonCode: 'no-key' }
    if (heldHere(catalog, machineId, agent).has(sourceId)) return { available: true }
    const holders = keyHoldersOf(catalog, sourceId, agent)
    if (holders.length === 0) return { available: false, reasonCode: 'no-key' }
    if (!holders.some((holder) => online(holder))) {
        const reasonCode = holders.some((holder) => online.cannotServe?.(holder)) ? 'machine-old-runner' : 'machine-offline'
        return { available: false, reasonCode }
    }
    return { available: true }
}

/** The gateways that can be used for the agent, the machine's own ones first. */
export function orderedSources(catalog: ModelCatalog, machineId: string, agent: CatalogAgent): ModelCatalogSource[] {
    const own = heldHere(catalog, machineId, agent)
    return catalog.sources
        .filter((source) => Boolean(source[agent]))
        .sort((a, b) => Number(own.has(b.id)) - Number(own.has(a.id)))
}

function modelsOf(catalog: ModelCatalog, sourceId: string, agent: CatalogAgent): ModelCatalogModel[] {
    return catalog.models.filter((model) => model.sourceId === sourceId && model.agents.includes(agent))
}

function rowForClaudeModel(catalog: ModelCatalog, source: ModelCatalogSource, claudeModel: string): ModelCatalogModel | undefined {
    const bare = stripClaude1mSuffix(claudeModel)
    return modelsOf(catalog, source.id, 'claude').find((model) => claudeModelString(source, model) === claudeModel)
        ?? modelsOf(catalog, source.id, 'claude').find((model) => model.model === bare || model.claudeModel === bare)
}

function shownName(claudeModel: string): string {
    return stripClaude1mSuffix(claudeModel)
}

/** The row a gateway starts a session on: the one already picked when it exists, else the first shown, else the first. */
function defaultRow(catalog: ModelCatalog, source: ModelCatalogSource, agent: CatalogAgent, prefer?: string | null): ModelCatalogModel | undefined {
    const rows = modelsOf(catalog, source.id, agent)
    if (prefer) {
        const bare = stripClaude1mSuffix(prefer)
        const preferred = agent === 'claude'
            ? rows.find((model) => claudeModelString(source, model) === prefer)
            : rows.find((model) => model.model === prefer)
        if (preferred) return preferred
        const byName = rows.find((model) => model.model === bare)
        if (byName) return byName
    }
    return rows.find((model) => model.shownInPicker) ?? rows[0]
}

function defaultSource(catalog: ModelCatalog, machineId: string, agent: CatalogAgent, online: OnlineLookup): ModelCatalogSource | undefined {
    return orderedSources(catalog, machineId, agent)
        .find((source) => accessTo(catalog, machineId, source.id, agent, online).available)
}

// ---------------------------------------------------------------------------
// Launch plans
// ---------------------------------------------------------------------------

export interface CatalogPlanInput {
    catalog: ModelCatalog
    machineId: string
    agent: CatalogAgent
    /** The session's model as stored: a catalog value (`src_…:model`, or dsh's `["route","model"]`), an alias, or a bare model id. */
    model?: string | null
    /** The gateway the session last ran on. */
    modelSourceId?: string | null
    online: OnlineLookup
    /**
     * `switch` when the owner picked the model just now: a model this machine
     * cannot use is then refused. `spawn` (the default) when a session is being
     * started on the model it already has: that model is replaced by one that
     * can be used, and the plan says so.
     */
    purpose?: 'spawn' | 'switch'
    /**
     * With `switch`: the model the session is on now, as stored. A dsh
     * session's process names the provider of that model when it resumes
     * the session, so the route it names — when it is one of the catalog's,
     * under a name the catalog no longer gives — stays mounted beside the
     * model picked.
     */
    wasModel?: string | null
    /**
     * False when the session's agent process was started by a build that
     * cannot be given the pointed fixed route (a wrapper of an earlier
     * build): the route is then the machine's own for this session, and
     * nothing is planned that needs it pointed. Only a live session is
     * known to be one or the other; a session being started always can.
     */
    canRelay?: boolean
    /**
     * The session's process can be given the machine's own dsh routes written
     * back beside the catalog's — on a machine whose own routes another tool
     * wrote, that is what puts every model of the catalog into its sessions
     * (see `buildModelLaunchPlan`). False for a process of an earlier build,
     * which would refuse such a plan whole.
     */
    canMountBeside?: boolean
}

export interface CatalogPlan {
    /** What the runner starts the session with. No key in it: a gateway that is not on this machine is reached through the hub's entry. */
    launch?: ModelLaunchPlan
    /**
     * The gateways the plan reaches through the hub's entry. The service gives
     * the session a token for exactly these and puts it into `launch.relay`.
     */
    relay?: { sources: string[] }
    /** The model string the runner gets (native to the agent). Undefined = keep what the caller has. */
    model?: string | null
    /** The gateway the session will run on; null when it is not one of the catalog's. */
    sourceId: string | null
    /** The asked-for model cannot be used on this machine (the pick was explicit). */
    unavailable?: { model: string; reasonCode: string }
    /** The asked-for model could not be used and another was chosen instead (no explicit pick to refuse); `reasonCode` says why the first was out of reach. */
    fallback?: { from: string; to: string; reasonCode?: string }
    /** The model is on the gateway the machine itself uses for this agent, so an agent process started before the catalog can run it as it is. */
    ownGateway: boolean
    /**
     * The session's model is kept, but it is on a gateway out of reach from
     * this machine just now (a model of the fixed route, which still lists
     * it): a session that already has the model keeps it and may find the
     * machine back; a new one is not started on it.
     */
    targetUnavailable?: { model: string; reasonCode: string }
}

interface ClaudeTarget {
    source: ModelCatalogSource
    row: ModelCatalogModel | null
    claudeModel: string
}

function claudeTarget(source: ModelCatalogSource, row: ModelCatalogModel | null, claudeModel: string): ClaudeTarget {
    return { source, row, claudeModel }
}

function resolveClaudeTarget(
    catalog: ModelCatalog,
    machineId: string,
    model: string | null | undefined,
    modelSourceId: string | null | undefined,
    online: OnlineLookup,
    purpose: 'spawn' | 'switch' = 'spawn'
): { target: ClaudeTarget | null; unavailable?: { model: string; reasonCode: string }; fallback?: string; fallbackReason?: string } {
    const machine = catalog.machines[machineId]
    const ownId = ownSourceId(catalog, machineId, 'claude')
    /** A model of the catalog that no gateway this machine can use just now has: why the gateway that has it is out of reach. */
    const outOfReachReason = (claudeModel: string): string | undefined => {
        const bare = stripClaude1mSuffix(claudeModel)
        for (const source of catalog.sources) {
            if (!source.claude || !modelsOf(catalog, source.id, 'claude').some((model) => model.model === bare || model.claudeModel === bare)) continue
            const access = accessTo(catalog, machineId, source.id, 'claude', online)
            if (!access.available) return access.reasonCode ?? 'unreachable'
        }
        return undefined
    }
    const usable = (sourceId: string | undefined): ModelCatalogSource | undefined => {
        const source = sourceId === undefined ? undefined : catalog.sources.find((candidate) => candidate.id === canonicalGatewayId(catalog, sourceId, 'claude'))
        return source && accessTo(catalog, machineId, source.id, 'claude', online).available ? source : undefined
    }
    const gatewayDefault = (source: ModelCatalogSource): ClaudeTarget => {
        if (source.id === ownId && machine?.claude) {
            const seat = machine.claude.seats.ANTHROPIC_MODEL
            const row = (seat && !CLAUDE_ALIASES.has(seat) ? rowForClaudeModel(catalog, source, seat) : undefined) ?? defaultRow(catalog, source, 'claude')
            return claudeTarget(source, row ?? null, row ? claudeModelString(source, row) : (seat && !CLAUDE_ALIASES.has(seat) ? seat : ''))
        }
        const row = defaultRow(catalog, source, 'claude')
        return claudeTarget(source, row ?? null, row ? claudeModelString(source, row) : '')
    }

    let askedSourceId: string | undefined
    let askedModel: string | undefined
    let askedAlias: string | undefined
    if (typeof model === 'string' && model.trim().length > 0) {
        const parsed = parseClaudeCatalogValue(model)
        if (parsed) {
            askedSourceId = canonicalGatewayId(catalog, parsed.sourceId, 'claude')
            askedModel = parsed.model
        } else if (CLAUDE_ALIASES.has(model)) {
            askedAlias = model
        } else {
            askedModel = model
        }
    }

    // An explicit pick names the gateway: refuse it when this machine cannot use that gateway.
    if (askedSourceId) {
        const source = usable(askedSourceId)
        if (!source) {
            const access = accessTo(catalog, machineId, askedSourceId, 'claude', online)
            return {
                target: null,
                unavailable: { model: askedModel ?? '', reasonCode: access.available ? 'no-key' : (access.reasonCode ?? 'unreachable') },
            }
        }
        const row = askedModel ? rowForClaudeModel(catalog, source, askedModel) : undefined
        const claudeModel = row ? claudeModelString(source, row) : (askedModel ?? '')
        if (!claudeModel) return { target: gatewayDefault(source) }
        return { target: claudeTarget(source, row ?? null, claudeModel) }
    }

    const lastSourceId = modelSourceId ? canonicalGatewayId(catalog, modelSourceId, 'claude') : undefined
    // The session's gateway is in the catalog, but cannot be used from this machine just now.
    const away = Boolean(lastSourceId) && catalog.sources.some((source) => source.id === lastSourceId) && !usable(lastSourceId)
    const lastSource = away ? undefined : usable(lastSourceId)
    const awayReason = (): string => (lastSourceId ? accessTo(catalog, machineId, lastSourceId, 'claude', online).reasonCode : undefined) ?? 'unreachable'

    // A bare model id: the gateway that has it, the session's own first.
    if (askedModel) {
        const preferred = lastSource?.id ?? ownId
        let ordered = orderedSources(catalog, machineId, 'claude').sort((a, b) => (a.id === preferred ? -1 : 0) - (b.id === preferred ? -1 : 0))
        // The session was on a gateway that is out of reach: the same model is looked for on this machine's own
        // gateway only — never on a third one — and the session is started on something else when even that has it not.
        if (away) ordered = ordered.filter((source) => source.id === ownId)
        for (const source of ordered) {
            if (!accessTo(catalog, machineId, source.id, 'claude', online).available) continue
            const row = rowForClaudeModel(catalog, source, askedModel)
            if (row) return { target: claudeTarget(source, row, claudeModelString(source, row)), ...(away ? { fallbackReason: awayReason() } : {}) }
        }
        // A model of the catalog that no gateway this machine can use just now has is not handed over as a bare
        // name: Claude Code would ask this machine's own gateway for a model that gateway does not have. The
        // session starts on what that gateway starts on, and the plan says so.
        const reason = away ? awayReason() : outOfReachReason(askedModel)
        if (reason) {
            // Picked just now: refused, as any other model this machine cannot use is (dsh's routes are). Only a session that already has the model is started on something else.
            if (purpose === 'switch') return { target: null, unavailable: { model: askedModel, reasonCode: reason } }
            const source = usable(ownId) ?? defaultSource(catalog, machineId, 'claude', online)
            if (!source) return { target: null }
            return { target: gatewayDefault(source), fallbackReason: reason }
        }
        // Known to Claude Code on this machine but not in the catalog: hand it over as it is.
        const own = usable(ownId)
        if (own) return { target: claudeTarget(own, null, askedModel) }
        const source = defaultSource(catalog, machineId, 'claude', online)
        if (!source) return { target: null }
        const target = gatewayDefault(source)
        return { target, fallback: target.claudeModel }
    }

    // "Default", an alias, or nothing said: the session's gateway, else the machine's own.
    const source = lastSource ?? defaultSource(catalog, machineId, 'claude', online)
    if (!source) return { target: null }
    if (askedAlias && askedAlias !== 'default' && askedAlias !== 'auto' && source.id === ownId && machine?.claude) {
        const seatKey = ALIAS_SEAT_KEYS.find(([alias]) => alias === askedAlias)?.[1]
        const seat = seatKey ? machine.claude.seats[seatKey] : undefined
        const row = seat ? rowForClaudeModel(catalog, source, seat) : undefined
        if (row) return { target: claudeTarget(source, row, claudeModelString(source, row)) }
        if (seat && !CLAUDE_ALIASES.has(seat)) return { target: claudeTarget(source, null, seat) }
    }
    const target = gatewayDefault(source)
    if (askedAlias && target.claudeModel) return { target, fallback: target.claudeModel }
    return { target }
}

/**
 * The models Claude Code is started with: the model, and every seat Claude
 * Code names (Opus, Sonnet, Haiku, Fable) on that model — the small-work seat
 * on the gateway's fast model when one is set. Claude Code offers no other way
 * to name a model. No address and no key: the runner adds both, from the
 * machine's own key or from the session's token for the hub's entry.
 */
export function claudeLaunchModels(source: ModelCatalogSource, claudeModel: string): Record<string, string> {
    const claude = source.claude
    if (!claude) return {}
    const normalizedModel = normalizeClaude1mSuffix(claudeModel)
    const withSuffix = (gatewayModel: string): string => (claude.context1m ? `${gatewayModel}[1m]` : gatewayModel)
    const fast = claude.fastModel ? withSuffix(stripClaude1mSuffix(claude.fastModel)) : normalizedModel
    const oppositeAuthEnv = claude.authEnvName === 'ANTHROPIC_AUTH_TOKEN' ? 'ANTHROPIC_API_KEY' : 'ANTHROPIC_AUTH_TOKEN'
    const env: Record<string, string> = {
        // Blank the opposite auth var and cloud protocol selectors so keys in ~/.claude/settings.json cannot leak across gateways.
        [oppositeAuthEnv]: '',
        ANTHROPIC_MODEL: normalizedModel,
        CLAUDE_CODE_SUBAGENT_MODEL: normalizedModel,
    }
    for (const blankKey of CLAUDE_LAUNCH_BLANK_ENV_KEYS) {
        env[blankKey] = ''
    }
    for (const [family, model] of [['OPUS', normalizedModel], ['SONNET', normalizedModel], ['FABLE', normalizedModel], ['HAIKU', fast]] as const) {
        if (!model) continue
        env[`ANTHROPIC_DEFAULT_${family}_MODEL`] = model
        env[`ANTHROPIC_DEFAULT_${family}_MODEL_NAME`] = shownName(model)
    }
    return env
}

function dshRouteEntries(catalog: ModelCatalog, source: ModelCatalogSource): DshModelEntry[] {
    return modelsOf(catalog, source.id, 'dsh').map((model) => ({ id: model.model, ...(model.name ? { name: model.name } : {}) }))
}

type CatalogDshLaunch = NonNullable<ModelLaunchPlan['dsh']>
type CatalogDshRoute = CatalogDshLaunch['routes'][number]
type CatalogFixedRoute = NonNullable<CatalogDshLaunch['fixed']>

/** What a catalog model is called in a picker: the name the owner gave it, else the one its definition on a machine's route has, else its id. */
function dshModelLabel(model: ModelCatalogModel): string {
    if (model.name) return model.name
    const defined = model.dshModel?.name
    return typeof defined === 'string' && defined.trim() ? defined : model.model
}

/**
 * A gateway as a route of the catalog: spoken to with its protocol, with what
 * the route that filed it said besides, and each model as that route defined
 * it. No key: `keyHere` says whether this machine holds one.
 */
/**
 * What a model the gateway lists but nobody defined takes as reasoning
 * levels, where the route asks a level of every model on it (its provider
 * sets one): what a model of the same family on that gateway — the id up to
 * its last hyphen — was declared to take, when that includes the level. dsh's
 * provider refuses a model asked for a level it was not declared to take
 * ("does not support reasoning effort"), at the request. A model of no family
 * there, or one whose family does not take the level, is left as it is.
 */
function reasoningOfFamily(catalog: ModelCatalog, source: ModelCatalogSource, modelId: string): Record<string, unknown> | undefined {
    const level = source.dsh?.provider?.reasoning
    if (typeof level !== 'string' || level === '') return undefined
    const family = modelId.slice(0, modelId.lastIndexOf('-') + 1)
    if (!family) return undefined
    for (const row of modelsOf(catalog, source.id, 'dsh')) {
        if (row.model === modelId || !row.model.startsWith(family)) continue
        const efforts = isRecord(row.dshModel) ? row.dshModel.reasoningEfforts : undefined
        if (isRecord(efforts) && Object.values(efforts).some((wire) => wire === level)) return efforts
    }
    return undefined
}

function catalogRoute(catalog: ModelCatalog, source: ModelCatalogSource, machineId: string, current?: string, routeName?: string): CatalogDshRoute {
    const dsh = source.dsh
    const rows = modelsOf(catalog, source.id, 'dsh')
    // Within what a plan may carry: the session's model, then the ticked ones, then the rest.
    const kept = new Set(withinPlanLimit(rows, (row) => row.model === current, (row) => row.shownInPicker, MODEL_LAUNCH_LIMITS.routeModels).map((row) => row.model))
    const rawModels: Record<string, unknown> = {}
    for (const row of rows) {
        if (!kept.has(row.model)) continue
        if (row.dshModel) rawModels[row.model] = row.dshModel
        else {
            // A model nobody defined, on a route that asks a reasoning level of every model: written as its family on this gateway is.
            const efforts = reasoningOfFamily(catalog, source, row.model)
            if (efforts) rawModels[row.model] = { id: row.model, ...(row.name ? { name: row.name } : {}), reasoningEfforts: efforts }
        }
    }
    return {
        // Named after its gateway, or — a session that names the gateway by an id it had — after that name.
        route: routeName ?? catalogRouteName(source.id),
        displayName: source.name,
        sourceId: source.id,
        baseUrl: dshRouteBaseUrl(source),
        apiKeyEnv: catalogKeyEnvName(source.id),
        models: dshRouteEntries(catalog, source).filter((model) => kept.has(model.id)),
        ...(dsh?.protocol && dsh.protocol !== DSH_DEFAULT_PROTOCOL ? { api: dsh.protocol } : {}),
        ...(dsh?.provider && Object.keys(dsh.provider).length > 0 ? { provider: dsh.provider } : {}),
        ...(Object.keys(rawModels).length > 0 ? { rawModels } : {}),
        keyHere: heldHere(catalog, machineId, 'dsh').has(source.id),
    }
}

/**
 * What the contract lets a model of a plan say of itself (`DshModelEntrySchema`).
 * The catalog keeps a model's definition as the route that filed it gave it,
 * and a machine's own as the machine told dsh — neither is checked against
 * these — while a plan with a value past one is refused whole. So a plan
 * leaves such a value out: no bound is better than one the runner will not
 * take.
 */
const MODEL_BOUNDS = { name: 256, contextWindow: 100_000_000, maxTokens: 10_000_000 } as const
const boundWithin = (value: unknown, cap: number): number | undefined =>
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= cap ? value : undefined
const nameWithin = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim() && value.trim().length <= MODEL_BOUNDS.name ? value : undefined

/** A model's definition as a plan may carry it. */
function planModelEntry(entry: DshModelEntry): DshModelEntry {
    const name = nameWithin(entry.name)
    const contextWindow = boundWithin(entry.contextWindow, MODEL_BOUNDS.contextWindow)
    const maxTokens = boundWithin(entry.maxTokens, MODEL_BOUNDS.maxTokens)
    return {
        id: entry.id,
        ...(name ? { name } : {}),
        ...(contextWindow ? { contextWindow } : {}),
        ...(maxTokens ? { maxTokens } : {}),
    }
}

type FixedRouteModelReport = { sourceId: string; models: readonly DshModelEntry[]; reachable: boolean }

/** Prefer limits a reachable owner reports for this source and model, without changing names or offline fallbacks. */
function fixedRouteModel(row: ModelCatalogModel, reports: readonly FixedRouteModelReport[]): DshModelEntry {
    const previous = reports.find((report) => report.sourceId === row.sourceId)?.models.find((entry) => entry.id === row.model)
    const defined = row.dshModel
    let contextWindow = boundWithin(defined?.contextWindow, MODEL_BOUNDS.contextWindow)
    let maxTokens = boundWithin(defined?.maxTokens, MODEL_BOUNDS.maxTokens)
    for (const report of reports) {
        if (contextWindow !== undefined && maxTokens !== undefined) break
        if (!report.reachable || report.sourceId !== row.sourceId) continue
        const own = report.models.find((entry) => entry.id === row.model)
        if (!own) continue
        contextWindow ??= boundWithin(own.contextWindow, MODEL_BOUNDS.contextWindow)
        maxTokens ??= boundWithin(own.maxTokens, MODEL_BOUNDS.maxTokens)
    }
    return planModelEntry({
        id: row.model,
        name: row.name ?? nameWithin(previous?.name) ?? nameWithin(defined?.name),
        contextWindow: contextWindow ?? boundWithin(previous?.contextWindow, MODEL_BOUNDS.contextWindow),
        maxTokens: maxTokens ?? boundWithin(previous?.maxTokens, MODEL_BOUNDS.maxTokens),
    })
}

/**
 * The fixed route of a machine whose own dsh routes another tool wrote, as
 * the hub has it point at the session's proxy — the route as the machine
 * lists it itself: first the gateway behind that route (the machine's own,
 * what its dsh starts on), then every model of every other gateway the
 * machine reaches through the hub and that speaks the fixed route's own
 * protocol (the Anthropic one). The machine's own routes are not under it:
 * dsh reaches each of them by its own row. A model id two gateways share is
 * listed once, from the first of them.
 * `undefined` when there is nothing to put under the route, or when the
 * machine's own fixed route is not known (it is what the route is built from
 * and put back to): the route then stays the machine's own.
 */
function fixedRoute(catalog: ModelCatalog, machineId: string, online: OnlineLookup, current?: { sourceId: string | null; modelId: string | null }): CatalogFixedRoute | undefined {
    const machine = catalog.machines[machineId]?.dsh
    if (machine?.status !== 'routes' || !machine.ownLlmConfig) return undefined
    const own = heldHere(catalog, machineId, 'dsh')
    const ownRoutes = new Set((machine.ownRoutes ?? []).map((route) => route.sourceId).filter((id): id is string => Boolean(id)))
    const reports = Object.entries(catalog.machines).flatMap(([id, { dsh }]): FixedRouteModelReport[] =>
        dsh?.ownSourceId
            ? [{ sourceId: dsh.ownSourceId, models: dsh.ownModels ?? [], reachable: online(id) }]
            : [],
    )
    const candidates: Array<{ sourceId: string; row: ModelCatalogModel }> = []
    for (const source of orderedSources(catalog, machineId, 'dsh')) {
        if (!source.dsh || ownRoutes.has(source.id)) continue
        // What the machine holds a key for is under the route only when it is the gateway behind the route itself.
        if (source.id !== machine.ownSourceId && (own.has(source.id) || dshProtocol(source) !== DSH_DEFAULT_PROTOCOL)) continue
        for (const row of modelsOf(catalog, source.id, 'dsh')) candidates.push({ sourceId: source.id, row })
    }
    // A model id two gateways share is listed once: from the first of them that shows it, else from the first of them
    // (a model the owner does not see on the machine's own gateway does not stand in for one they do see elsewhere).
    const models: CatalogFixedRoute['models'] = []
    const listed = new Set<string>()
    for (const pass of [true, false]) {
        for (const { sourceId, row } of candidates) {
            if (listed.has(row.model) || row.shownInPicker !== pass) continue
            listed.add(row.model)
            models.push({ sourceId, model: fixedRouteModel(row, reports) })
        }
    }
    const kept = withinPlanLimit(
        models,
        (entry) => current?.modelId === entry.model.id && (current.sourceId === null || current.sourceId === entry.sourceId),
        (entry) => Boolean(catalogRowOf(catalog, entry)?.shownInPicker),
        MODEL_LAUNCH_LIMITS.fixedModels,
    )
    return kept.length > 0 ? { models: kept, original: machine.ownLlmConfig } : undefined
}

/** The catalog row of a model the fixed route lists. */
function catalogRowOf(catalog: ModelCatalog, entry: CatalogFixedRoute['models'][number]): ModelCatalogModel | undefined {
    return catalog.models.find((row) => row.sourceId === entry.sourceId && row.model === entry.model.id)
}

/**
 * What a session starts on when the fixed route is pointed and no model was
 * chosen: the model the machine's own dsh starts on, when the route lists it
 * and it can be used just now — the same model as on the machine itself;
 * else the first ticked model of a gateway that can be used just now, else
 * the first ticked one, else the first of all.
 */
function firstFixedModel(catalog: ModelCatalog, machineId: string, fixed: CatalogFixedRoute, online: OnlineLookup): CatalogFixedRoute['models'][number] {
    const usable = (entry: CatalogFixedRoute['models'][number]): boolean => accessTo(catalog, machineId, entry.sourceId, 'dsh', online).available
    const ownDefault = catalog.machines[machineId]?.dsh?.defaultModelId
    return (ownDefault ? fixed.models.find((entry) => entry.model.id === ownDefault && usable(entry)) : undefined)
        ?? fixed.models.find((entry) => catalogRowOf(catalog, entry)?.shownInPicker && usable(entry))
        ?? fixed.models.find((entry) => catalogRowOf(catalog, entry)?.shownInPicker)
        ?? fixed.models[0]!
}

function dshProtocol(source: ModelCatalogSource): DshProtocol {
    return source.dsh?.protocol ?? DSH_DEFAULT_PROTOCOL
}

/**
 * What the machine's own dsh route lists: every model the catalog holds for
 * its gateway, each with what the machine's own configuration says about it.
 */
function dshOwnRoute(catalog: ModelCatalog, machineId: string, current?: string): CatalogDshLaunch['own'] {
    const ownId = ownSourceId(catalog, machineId, 'dsh')
    const machine = catalog.machines[machineId]?.dsh
    if (!ownId || !machine?.ownLlmConfig) return undefined
    const own = new Map((machine.ownModels ?? []).map((entry) => [entry.id, entry]))
    const rows = modelsOf(catalog, ownId, 'dsh')
    return {
        config: machine.ownLlmConfig,
        models: withinPlanLimit(rows, (model) => model.model === current, (model) => model.shownInPicker, MODEL_LAUNCH_LIMITS.routeModels)
            .map((model) => planModelEntry(own.get(model.model) ?? { id: model.model, ...(model.name ? { name: model.name } : {}) })),
    }
}

function dshDefaultRowForUnconfiguredMachine(
    catalog: ModelCatalog,
    machineId: string,
    online: OnlineLookup
): { source: ModelCatalogSource; row: ModelCatalogModel } | undefined {
    for (const source of orderedSources(catalog, machineId, 'dsh')) {
        if (!accessTo(catalog, machineId, source.id, 'dsh', online).available) continue
        const row = defaultRow(catalog, source, 'dsh')
        if (row) return { source, row }
    }
    return undefined
}

/**
 * What a session on this machine starts with, and the model string the
 * runner gets for it. No launch plan means: nothing changes for this session.
 * The plan carries no key: a gateway this machine holds a key for is marked
 * `keyHere`, and every other one is named in `relay` — the service then gives
 * the session a token for exactly those.
 */
export function buildModelLaunchPlan(input: CatalogPlanInput): CatalogPlan {
    const { catalog, machineId, agent, online } = input
    if (!isActiveFor(catalog, machineId, agent)) {
        return { sourceId: null, ownGateway: false }
    }

    if (agent === 'claude') {
        const resolved = resolveClaudeTarget(catalog, machineId, input.model, input.modelSourceId, online, input.purpose ?? 'spawn')
        if (resolved.unavailable) {
            return { sourceId: null, ownGateway: false, unavailable: resolved.unavailable }
        }
        const target = resolved.target
        if (!target) return { sourceId: null, ownGateway: false }
        const env = claudeLaunchModels(target.source, target.claudeModel)
        const own = target.source.id === ownSourceId(catalog, machineId, 'claude')
        if (Object.keys(env).length === 0 || !target.claudeModel) return { sourceId: target.source.id, ownGateway: own, model: input.model === null ? null : undefined }
        const plan: CatalogPlan = {
            sourceId: target.source.id,
            ownGateway: own,
            model: target.claudeModel,
            launch: { catalogRevision: catalog.revision, claude: { sourceId: target.source.id, baseUrl: target.source.baseUrl, env, keyHere: own } },
        }
        if (!own) plan.relay = { sources: [target.source.id] }
        if (resolved.fallback || resolved.fallbackReason) {
            plan.fallback = { from: input.model ?? '', to: target.claudeModel, ...(resolved.fallbackReason ? { reasonCode: resolved.fallbackReason } : {}) }
        }
        // "Default" stays default: Claude Code takes the model from the environment block.
        if (input.model === null || input.model === undefined || input.model === '' || input.model === 'default' || input.model === 'auto') plan.model = input.model
        return plan
    }

    // dsh, on a machine whose own routes are the hub's to fill (`managed`):
    // every other usable gateway becomes a route of the same process, so
    // switching to its models needs no restart. The machine's own gateway stays
    // on dsh's fixed route, with the machine's own configuration.
    // dsh, on a machine whose own routes another tool wrote (`routes`): that
    // row is left alone, and the fixed route is pointed at the session's proxy
    // with the gateways reached through the hub under it. A patch replaces the
    // row whole, so the catalog's routes are mounted in it only where the
    // machine's own can be written back beside them (`beside`: the runner told
    // each of them whole, and the session's process takes such a plan) — then
    // every other gateway is a route of the session too, as on a machine the
    // hub fills, and each of the machine's own routes lists what the owner
    // ticked on its gateway besides the models it defines itself. Without it,
    // a route of the catalog is mounted for one session only, and only under
    // the name that session gives it (see `mounted`).
    const machineDsh = catalog.machines[machineId]?.dsh
    const ownId = ownSourceId(catalog, machineId, 'dsh')
    const parsed = typeof input.model === 'string' ? parseDshModelValue(input.model) : null
    const currentModelId = parsed ? sourceIdOfCatalogRoute(parsed.route) || parsed.route === DSH_OWN_ROUTE ? parsed.modelId : undefined : undefined
    /** The gateway a route of the catalog's value names, as the catalog names it now; and the name the value gives it. */
    const catalogRouteOf = (value: string | null | undefined): { source: ModelCatalogSource; routeName: string; modelId: string } | null => {
        const route = typeof value === 'string' ? parseDshModelValue(value) : null
        const named = route ? sourceIdOfCatalogRoute(route.route) : null
        if (!route || !named) return null
        const source = catalog.sources.find((candidate) => candidate.id === canonicalGatewayId(catalog, named, 'dsh'))
        return source?.dsh ? { source, routeName: route.route, modelId: route.modelId } : null
    }
    const sessionRoute = parsed ? catalogRouteOf(input.model) : null
    const own = machineDsh?.status === 'managed' ? dshOwnRoute(catalog, machineId, parsed?.route === DSH_OWN_ROUTE ? parsed.modelId : undefined) : undefined
    const ownGateways = heldHere(catalog, machineId, 'dsh')
    const machineOwnRoutes = machineDsh?.status === 'routes' ? (machineDsh.ownRoutes ?? []) : []
    /**
     * This plan writes the machine's own routes back beside the catalog's: a
     * machine whose own routes another tool wrote, each of them told whole by
     * its runner, for a process that takes such a plan.
     */
    const beside = machineDsh?.status === 'routes' && input.canMountBeside === true && machineOwnRoutes.every((route) => route.config !== undefined)
    let routes: CatalogDshLaunch['routes'] = []
    // The fixed route of a machine whose own routes another tool wrote, as the hub has it pointed at the session's proxy.
    let fixed = input.canRelay === false ? undefined : fixedRoute(catalog, machineId, online,
        parsed?.route === DSH_OWN_ROUTE ? { sourceId: input.modelSourceId ?? null, modelId: parsed.modelId } : undefined)
    if (machineDsh?.status !== 'routes') {
        for (const source of catalog.sources) {
            if (!source.dsh || ownGateways.has(source.id)) continue
            if (!accessTo(catalog, machineId, source.id, 'dsh', online).available) continue
            // The session's own route goes by the name the session gives it: one the gateway had before is kept, as
            // dsh looks the provider of the session's model up by that name to resume the session.
            routes.push(catalogRoute(catalog, source, machineId, currentModelId, source.id === sessionRoute?.source.id ? sessionRoute.routeName : undefined))
        }
        // Only as many routes as a plan may mount: the session's first, then those with a ticked model.
        routes = withinPlanLimit(
            routes,
            (route) => route.route === parsed?.route,
            (route) => modelsOf(catalog, route.sourceId, 'dsh').some((row) => row.shownInPicker && route.models.some((model) => model.id === row.model)),
            MODEL_LAUNCH_LIMITS.routes,
        )
    } else {
        // A session that names a route of the catalog on a machine that mounts none by itself (it was started when the
        // machine did, or under an id a gateway had before) keeps that one, mounted under the name it names: dsh looks
        // the provider of the session's model up by that name when it resumes the session — without it the session
        // would not open. The same for the model a switch leaves. A model that is under the pointed fixed route too
        // goes on there (see (a)); the route stays for the resume.
        const mounted = new Map<string, CatalogDshRoute>()
        for (const value of [input.model, input.wasModel]) {
            const named = catalogRouteOf(value)
            if (!named || mounted.has(named.routeName)) continue
            mounted.set(named.routeName, catalogRoute(catalog, named.source, machineId, named.modelId, named.routeName))
        }
        if (beside) {
            // Every other gateway the machine reaches through the hub that is not one of its own routes and not
            // under the pointed fixed route: a route of the session, as on a machine the hub fills. A gateway
            // the session already has a route for keeps the name the session gives it.
            const sources = new Set([...mounted.values()].map((route) => route.sourceId))
            for (const source of catalog.sources) {
                if (!source.dsh || ownGateways.has(source.id) || sources.has(source.id)) continue
                if (fixed?.models.some((entry) => entry.sourceId === source.id)) continue
                if (!accessTo(catalog, machineId, source.id, 'dsh', online).available) continue
                mounted.set(catalogRouteName(source.id), catalogRoute(catalog, source, machineId, currentModelId))
                sources.add(source.id)
            }
        }
        // Every name a mounted gateway had before, mounted under that name too — on a machine the hub fills as well, where the
        // session's own route is the one that carries the name its dsh session was last on: dsh looks the provider of a
        // session's model up by the name it had when the session last ran on it, and that name may be one the hub's record
        // of the session's model has left already — without it the session would not open ("no adapter registered for provider").
        // session's model up by the name it had when the session last ran on it, and that name may be one the
        // hub's record of the session's model has left already: a pick applied while no process could take it
        // yet (the process of an earlier build is ended and the next one started on the pick) leaves the hub
        // saying the gateway's name of now while the session dsh opens still says the one it ran on — without
        // it the session would not open ("no adapter registered for provider"). After the session's own and
        // the gateways' routes of now, so that a list names each gateway by the name the session gives it.
        for (const route of [...mounted.values()]) {
            const source = catalog.sources.find((candidate) => candidate.id === route.sourceId)
            for (const former of source?.dshFormerIds ?? []) {
                const name = catalogRouteName(former)
                if (mounted.has(name)) continue
                mounted.set(name, catalogRoute(catalog, source!, machineId, currentModelId, name))
            }
        }
        routes = withinPlanLimit(
            [...mounted.values()],
            (route) => route.route === parsed?.route,
            (route) => modelsOf(catalog, route.sourceId, 'dsh').some((row) => row.shownInPicker && route.models.some((model) => model.id === row.model)),
            MODEL_LAUNCH_LIMITS.routes,
        )
    }
    let elsewhere = [...new Set([...routes.filter((route) => !route.keyHere).map((route) => route.sourceId), ...(fixed?.models.map((entry) => entry.sourceId) ?? [])])]
    // The token is for as many gateways as a plan may name: past that, the fixed route keeps the models of the gateways that fit.
    if (elsewhere.length > MODEL_LAUNCH_LIMITS.relaySources && fixed) {
        const fits = new Set(elsewhere.slice(0, MODEL_LAUNCH_LIMITS.relaySources))
        fixed = { ...fixed, models: fixed.models.filter((entry) => fits.has(entry.sourceId)) }
        elsewhere = [...new Set([...routes.filter((route) => !route.keyHere).map((route) => route.sourceId), ...fixed.models.map((entry) => entry.sourceId)])]
    }
    // The machine's own routes, written back beside the catalog's: each as the machine has it, with the models
    // the session lists on it — its own as it defines them, shown as the route lists them until the owner decides
    // about one, then the models of the catalog the owner ticked on the gateway the route was filed under.
    const ownRouteRows: NonNullable<CatalogDshLaunch['ownRoutes']> = []
    if (beside) {
        // The model the session is on: the one a switch leaves, else the one its value names — the model picked now is not on it yet.
        const sessionParsed = typeof (input.purpose === 'switch' ? input.wasModel : input.model) === 'string' ? parseDshModelValue((input.purpose === 'switch' ? input.wasModel : input.model) as string) : null
        const onThisRoute = (routeId: string, modelId: string): boolean => sessionParsed?.route === routeId && sessionParsed.modelId === modelId
        const rowOn = (sourceId: string | undefined, modelId: string) => sourceId
            ? catalog.models.find((row) => row.sourceId === sourceId && row.model === modelId && row.agents.includes('dsh'))
            : undefined
        for (const route of machineOwnRoutes) {
            const { models: defined, ...written } = route.config!
            // As the machine has it, with the address the route's protocol asks for (see `dshRouteAddress`).
            const config = typeof written.baseURL === 'string' ? { ...written, baseURL: dshRouteAddress(written.baseURL, typeof written.api === 'string' ? written.api : undefined) } : written
            const gateway = route.sourceId ? catalog.sources.find((candidate) => candidate.id === route.sourceId) : undefined
            const asDefined = new Map<string, Record<string, unknown>>()
            for (const model of Array.isArray(defined) ? defined : []) {
                if (isRecord(model) && typeof model.id === 'string') asDefined.set(model.id, model)
            }
            const listed: Array<{ model: DshModelEntry; raw?: Record<string, unknown> }> = []
            for (const model of route.models) {
                const row = rowOn(route.sourceId, model.id)
                if (row && !row.shownInPicker && !onThisRoute(route.routeId, model.id)) continue
                // Said of itself what the machine's definition says, within what a plan may say; the definition goes with it, as it is.
                const definition = asDefined.get(model.id)
                listed.push({
                    model: planModelEntry({
                        id: model.id,
                        name: model.name ?? nameWithin(isRecord(definition) ? definition.name : undefined),
                        contextWindow: boundWithin(isRecord(definition) ? definition.contextWindow : undefined, MODEL_BOUNDS.contextWindow),
                        maxTokens: boundWithin(isRecord(definition) ? definition.maxTokens : undefined, MODEL_BOUNDS.maxTokens),
                    }),
                    ...(definition ? { raw: definition } : {}),
                })
            }
            if (route.sourceId) {
                for (const row of modelsOf(catalog, route.sourceId, 'dsh')) {
                    if (route.models.some((model) => model.id === row.model)) continue
                    if (!row.shownInPicker && !onThisRoute(route.routeId, row.model)) continue
                    const definition = isRecord(row.dshModel) ? row.dshModel : undefined
                    const name = nameWithin(row.name)
                    // One the route asks a reasoning level of and nobody defined: as its family on the gateway was declared to take it (see `reasoningOfFamily`).
                    const efforts = definition || !gateway ? undefined : reasoningOfFamily(catalog, gateway, row.model)
                    if (!definition && efforts) {
                        listed.push({
                            model: planModelEntry({ id: row.model, ...(name ? { name } : {}) }),
                            raw: { id: row.model, ...(name ? { name } : {}), reasoningEfforts: efforts },
                        })
                        continue
                    }
                    listed.push({
                        // Called what the owner calls it, else what its definition on the gateway does, else by its id.
                        model: planModelEntry({
                            id: row.model,
                            name: name ?? nameWithin(definition?.name),
                            contextWindow: boundWithin(definition?.contextWindow, MODEL_BOUNDS.contextWindow),
                            maxTokens: boundWithin(definition?.maxTokens, MODEL_BOUNDS.maxTokens),
                        }),
                        ...(definition && definition.id === row.model ? { raw: definition } : {}),
                    })
                }
            }
            ownRouteRows.push({
                route: route.routeId,
                config,
                models: withinPlanLimit(listed, (entry) => onThisRoute(route.routeId, entry.model.id), () => true, MODEL_LAUNCH_LIMITS.routeModels),
            })
        }
    }
    const dshLaunch: CatalogDshLaunch | undefined = own || routes.length > 0 || fixed || ownRouteRows.length > 0
        ? { ...(own ? { own } : {}), ...(fixed ? { fixed } : {}), routes, ...(ownRouteRows.length > 0 ? { ownRoutes: ownRouteRows } : {}) }
        : undefined
    const plan: CatalogPlan = {
        sourceId: null,
        ownGateway: false,
        ...(dshLaunch ? { launch: { catalogRevision: catalog.revision, dsh: dshLaunch } } : {}),
    }
    if (elsewhere.length > 0) plan.relay = { sources: elsewhere }

    // (a) A route of the catalog.
    if (parsed && sourceIdOfCatalogRoute(parsed.route)) {
        // A route is named after its gateway's id; one named after an id the catalog merged away is the route that stayed.
        const sourceId = canonicalGatewayId(catalog, sourceIdOfCatalogRoute(parsed.route) as string, 'dsh')
        const access = accessTo(catalog, machineId, sourceId, 'dsh', online)
        const onFixed = fixed?.models.some((entry) => entry.sourceId === sourceId && entry.model.id === parsed.modelId)
        // The routes the plan mounts for this gateway: on a machine that mounts none by itself, only the session's own.
        const mounted = routes.filter((route) => route.sourceId === sourceId)
        if (mounted.length > 0) {
            plan.sourceId = sourceId
            if (machineDsh?.status === 'routes') {
                if (onFixed && access.available) {
                    // The model is under the pointed fixed route too, where the machine's own routes stay beside it:
                    // the session goes on with the same model, named the way this machine reaches it.
                    plan.model = dshModelValue(DSH_OWN_ROUTE, parsed.modelId)
                } else if (!access.available) {
                    // Its gateway cannot be used just now: the route lists the model still — a session that has it
                    // keeps it, and the plan says so, so that a new one is not started on it; picked now, it is refused.
                    if (input.purpose === 'switch') return { sourceId: null, ownGateway: false, unavailable: { model: parsed.modelId, reasonCode: access.reasonCode ?? 'unreachable' } }
                    plan.targetUnavailable = { model: parsed.modelId, reasonCode: access.reasonCode ?? 'unreachable' }
                } else if (!mounted.some((route) => route.route === parsed.route)) {
                    // The gateway's route is mounted under another name than the value gives (the one the session gives
                    // it): the model goes on under the name the plan mounts it by.
                    const instead = mounted.find((route) => route.models.some((model) => model.id === parsed.modelId))
                    if (instead) {
                        plan.model = dshModelValue(instead.route, parsed.modelId)
                    } else if (input.purpose === 'switch') {
                        // Listed by none of them: refused when picked now, never run something else.
                        return { sourceId: null, ownGateway: false, unavailable: { model: parsed.modelId, reasonCode: 'not-mounted' } }
                    } else {
                        // A session being started goes on one of the route's models instead.
                        const first = fixed ? firstFixedModel(catalog, machineId, fixed, online) : undefined
                        plan.model = first ? dshModelValue(DSH_OWN_ROUTE, first.model.id) : null
                        plan.sourceId = first?.sourceId ?? ownId ?? null
                        plan.fallback = { from: input.model ?? '', to: plan.model ?? '', reasonCode: 'not-mounted' }
                        return plan
                    }
                }
            }
        } else if (input.purpose === 'switch') {
            // Picked just now, and the gateway is not mounted on this machine: refuse the pick, never run something else.
            return { sourceId: null, ownGateway: false, unavailable: { model: parsed.modelId, reasonCode: access.available ? 'not-mounted' : (access.reasonCode ?? 'unreachable') } }
        } else {
            // The gateway is not in the catalog any more (it was read again at another address, or the catalog was
            // switched off and read again): the model is looked for where the gateway went — by its id, on one other
            // mounted route and on no other. Found, the session starts on its own model, under the route as it is now.
            // Gone: not in the catalog, or in it with no machine holding its key any more (the row a gateway read again at another address leaves behind).
            const gone = !catalog.sources.some((source) => source.id === sourceId) || keyHoldersOf(catalog, sourceId, 'dsh').length === 0
            const elsewhere = gone ? routes.filter((route) => route.models.some((model) => model.id === parsed.modelId)) : []
            if (elsewhere.length === 1) {
                plan.model = dshModelValue(elsewhere[0]!.route, parsed.modelId)
                plan.sourceId = elsewhere[0]!.sourceId
            } else {
                // Not mounted on this machine (or not any more), or not to be told from other gateways' models of that id: back to a default.
                plan.sourceId = ownId ?? null
                plan.model = null
                plan.fallback = { from: input.model ?? '', to: plan.model ?? '', reasonCode: accessTo(catalog, machineId, sourceId, 'dsh', online).reasonCode ?? 'not-mounted' }
                plan.ownGateway = Boolean(ownId)
            }
        }
        return plan
    }
    // (b) A model of one of the machine's own dsh routes: dsh runs it as it is.
    //     The gateway it names is the one the route was filed under, when it is one.
    const ownRoute = parsed ? machineOwnRoutes.find((route) => route.routeId === parsed.route) : undefined
    if (parsed && ownRoute) {
        // Where the plan writes the route back, the session lists what the plan says and nothing else: a model the
        // owner unticked is not run when picked now (the list does not offer it).
        const written = ownRouteRows.find((row) => row.route === ownRoute.routeId)
        if (written && !written.models.some((entry) => entry.model.id === parsed.modelId)) {
            if (input.purpose === 'switch') return { sourceId: null, ownGateway: false, unavailable: { model: parsed.modelId, reasonCode: 'not-mounted' } }
            return { ...plan, sourceId: ownId ?? null, ownGateway: false, model: null, fallback: { from: input.model ?? '', to: '', reasonCode: 'not-mounted' } }
        }
        plan.sourceId = ownRoute.sourceId ?? null
        plan.ownGateway = true
        return plan
    }
    // (c) The fixed route.
    if (parsed && parsed.route === DSH_OWN_ROUTE) {
        const hit = fixed?.models.find((entry) => entry.model.id === parsed.modelId)
        if (fixed && hit) {
            // Picked just now while no machine that holds the gateway's key is connected: refused, as any other gateway would be.
            // (A session that already has the model keeps it: the route lists it still, and the machine may come back.)
            const access = accessTo(catalog, machineId, hit.sourceId, 'dsh', online)
            if (!access.available) {
                if (input.purpose === 'switch') {
                    return { sourceId: null, ownGateway: false, unavailable: { model: parsed.modelId, reasonCode: access.reasonCode ?? 'unreachable' } }
                }
                plan.targetUnavailable = { model: parsed.modelId, reasonCode: access.reasonCode ?? 'unreachable' }
            }
            plan.sourceId = hit.sourceId
            return plan
        }
        if (fixed) {
            if (input.purpose === 'switch') return { sourceId: null, ownGateway: false, unavailable: { model: parsed.modelId, reasonCode: 'not-mounted' } }
            // A model of the route as the machine itself has it (its default, say): in a session of
            // the hub's that route leads elsewhere now, so the session starts on one of its models instead.
            const first = firstFixedModel(catalog, machineId, fixed, online)
            plan.model = dshModelValue(DSH_OWN_ROUTE, first.model.id)
            plan.sourceId = first.sourceId
            plan.fallback = { from: input.model ?? '', to: plan.model }
            return plan
        }
        // The fixed route is the machine's own (nothing else is put under it): a model on it is the machine's choice —
        // on a machine whose routes another tool wrote too, when the route's key is on that machine.
        const ownFixed = machineDsh?.status === 'routes' ? machineDsh.ownSourceId : undefined
        if (ownId || ownFixed) {
            plan.sourceId = ownId ?? ownFixed ?? null
            plan.ownGateway = true
            return plan
        }
        // A machine with no dsh setup of its own: dsh's stock model on that route has no key here, so the
        // session starts on the same model on a gateway of the catalog, when one has it.
        if (machineDsh?.status !== 'routes') {
            const route = routes.find((candidate) => candidate.models.some((model) => model.id === parsed.modelId))
            if (route) {
                plan.model = dshModelValue(route.route, parsed.modelId)
                plan.sourceId = route.sourceId
            }
        }
        return plan
    }
    // (d) No model yet.
    //     On a machine whose fixed route was pointed at the proxy: start on one of its models,
    //     since what dsh would start with is a model of the route as the machine itself has it.
    if (!parsed && fixed) {
        const first = firstFixedModel(catalog, machineId, fixed, online)
        plan.model = dshModelValue(DSH_OWN_ROUTE, first.model.id)
        plan.sourceId = first.sourceId
        return plan
    }
    //     On a machine with no dsh setup of its own: start on a gateway of the catalog.
    if (!parsed && !ownId && machineDsh?.status !== 'routes') {
        const fallback = dshDefaultRowForUnconfiguredMachine(catalog, machineId, online)
        if (fallback) {
            plan.model = dshModelValue(catalogRouteName(fallback.source.id), fallback.row.model)
            plan.sourceId = fallback.source.id
        }
    }
    if (ownId && !parsed) plan.sourceId = ownId
    if (ownId && !parsed) plan.ownGateway = true
    return plan
}

// ---------------------------------------------------------------------------
// Picker rows
// ---------------------------------------------------------------------------

export interface CurrentModel {
    model?: string | null
    modelSourceId?: string | null
    /**
     * False for a session whose agent process cannot be given the pointed
     * fixed route (started by a wrapper of an earlier build). On a machine
     * whose own routes another tool wrote, such a session's list is not the
     * catalog's at all: the runner's own answer is used, as it was.
     */
    canRelay?: boolean
    /**
     * Whether the list is for a session whose process can be given the machine's own
     * dsh routes written back beside the catalog's (see `CatalogPlanInput.canMountBeside`).
     */
    canBeside?: boolean
}

function reasonWords(access: GatewayAccess): string | undefined {
    return access.available ? undefined : (access.reasonCode ?? 'unreachable')
}

function withAccess(access: GatewayAccess, row?: ModelCatalogModel): Pick<ClaudeModelSummary, 'available' | 'unavailableReason'> {
    if (row && isMissing(row)) return { available: false, unavailableReason: 'model-missing' }
    return access.available ? { available: true } : { available: false, unavailableReason: reasonWords(access) }
}

/** Claude Code's picker on one machine: "Default", then the ticked models of each gateway it can use, its own gateway first. */
export function claudePickerRows(
    catalog: ModelCatalog,
    machineId: string,
    online: OnlineLookup,
    current?: CurrentModel
): ClaudeModelSummary[] {
    // No session to be current for (the list of a machine, not of a session): no row is marked, and the page
    // marks the row of the session it is opened for itself. A row marked here would stop it from looking.
    const hasCurrent = current !== undefined
    const currentTarget = hasCurrent ? resolveClaudeTarget(catalog, machineId, current?.model, current?.modelSourceId, online).target : undefined
    // A session is on a named model only when one was picked by name; "Default" and the aliases are the machine's own choice.
    const explicit = typeof current?.model === 'string' && current.model.trim() !== '' && !CLAUDE_ALIASES.has(current.model)
    const isCurrent = (sourceId: string, claudeModel: string): boolean =>
        explicit && currentTarget !== null && currentTarget !== undefined && currentTarget.source.id === sourceId && currentTarget.claudeModel === claudeModel

    // "Default" is the model the machine's own gateway starts on.
    const ownId = ownSourceId(catalog, machineId, 'claude')
    const machineDefault = catalog.sources.some((source) => source.id === ownId)
        ? resolveClaudeTarget(catalog, machineId, 'default', undefined, online).target
        : null
    const defaultRow: ClaudeModelSummary = { value: 'default' }
    if (machineDefault?.claudeModel) {
        defaultRow.displayName = shownName(machineDefault.claudeModel)
        defaultRow.isCurrent = hasCurrent && !explicit && currentTarget !== null && currentTarget !== undefined
            && currentTarget.source.id === machineDefault.source.id && currentTarget.claudeModel === machineDefault.claudeModel
    }
    const rows: ClaudeModelSummary[] = [defaultRow]

    for (const source of orderedSources(catalog, machineId, 'claude')) {
        const access = accessTo(catalog, machineId, source.id, 'claude', online)
        const rowOf = (model: ModelCatalogModel): ClaudeModelSummary => {
            const claudeModel = claudeModelString(source, model)
            return {
                value: claudeCatalogValue(source.id, claudeModel),
                displayName: model.name ?? shownName(claudeModel),
                sourceId: source.id,
                sourceName: source.name,
                ...withAccess(access, model),
                ...(isCurrent(source.id, claudeModel) ? { isCurrent: true } : {}),
            }
        }
        let currentListed = false
        for (const model of modelsOf(catalog, source.id, 'claude')) {
            if (!model.shownInPicker) continue
            const row = rowOf(model)
            if (row.isCurrent) currentListed = true
            rows.push(row)
        }
        // The model the session is on stays listed even after it was unticked.
        if (explicit && !currentListed && currentTarget?.row && currentTarget.source.id === source.id) {
            rows.push(rowOf(currentTarget.row))
        }
    }
    return rows
}

/** dsh's picker on one machine: the ticked models of each gateway it can use, its own gateway first. */
export function dshPickerRows(
    catalog: ModelCatalog,
    machineId: string,
    online: OnlineLookup,
    current?: CurrentModel,
    canMountBeside: boolean = current?.canBeside === true
): DshModelSummary[] {
    const rows: DshModelSummary[] = []
    const parsed = typeof current?.model === 'string' ? parseDshModelValue(current.model) : null
    const plan = buildModelLaunchPlan({
        catalog,
        machineId,
        agent: 'dsh',
        model: current?.model ?? null,
        modelSourceId: current?.modelSourceId ?? null,
        online,
        canMountBeside,
    })
    // The gateway the session's model is on is the one its stored value names, when it names one — also when that
    // gateway cannot be used just now: the plan would move the session elsewhere when it next starts, but the list
    // shows where the model is (greyed, with the reason), not under the machine's own gateway as if it were usable.
    const namedSourceId = parsed && sourceIdOfCatalogRoute(parsed.route) ? canonicalGatewayId(catalog, sourceIdOfCatalogRoute(parsed.route) as string, 'dsh') : null
    const currentSourceId = namedSourceId ?? plan.sourceId
    const currentModelId = parsed?.modelId
    const machine = catalog.machines[machineId]?.dsh
    // The session's value names a route and a model. Two of a machine's own routes can lead to one gateway and
    // both list a model of one name: the row is the one on the route the value names, not the other.
    const ownRouteIds = new Set((machine?.ownRoutes ?? []).map((route) => route.routeId))
    const namesAnOwnRoute = parsed !== null && ownRouteIds.has(parsed.route)
    const isCurrent = (sourceId: string | null | undefined, modelId: string, routeId?: string): { isCurrent?: true } =>
        sourceId === currentSourceId && modelId === currentModelId && (!namesAnOwnRoute || routeId === parsed.route) ? { isCurrent: true } : {}
    const ownId = ownSourceId(catalog, machineId, 'dsh')

    // A machine whose own dsh routes another tool wrote. That row is left alone: each of its routes
    // with every model the route lists (as it had them before the catalog), then its fixed route as the
    // hub has it point at the session's proxy — the models of the gateways reached through the hub.
    if (machine?.status === 'routes') {
        // The route as the machine lists it first: its own — the gateway behind it, with the models the owner has ticked.
        if (machine.ownSourceId) {
            const ownName = catalog.sources.find((candidate) => candidate.id === machine.ownSourceId)?.name ?? machine.ownSourceId
            for (const model of modelsOf(catalog, machine.ownSourceId, 'dsh')) {
                const current = isCurrent(machine.ownSourceId, model.model, DSH_OWN_ROUTE).isCurrent
                if (!model.shownInPicker && !current) continue
                rows.push({
                    modelId: dshModelValue(DSH_OWN_ROUTE, model.model),
                    name: dshModelLabel(model),
                    sourceId: machine.ownSourceId,
                    sourceName: ownName,
                    available: true,
                    ...(current ? { isCurrent: true } : {}),
                })
            }
        }
        // The fixed route as the hub points it: the ticked models of the gateways reached through the
        // hub (and the one the session is on, even when it was unticked), whether the gateway can be
        // used just now or not — one that cannot is greyed, with the reason.
        // Built with the session's model kept, as the plan is: past the route's limit its row must still be there.
        const fixed = fixedRoute(catalog, machineId, online, parsed?.route === DSH_OWN_ROUTE ? { sourceId: current?.modelSourceId ?? null, modelId: parsed.modelId } : undefined)
        const currentFixed = parsed?.route === DSH_OWN_ROUTE ? fixed?.models.find((entry) => entry.model.id === parsed.modelId) : undefined
        const pushFixedEntries = (): void => {
            for (const entry of fixed?.models ?? []) {
                // The gateway behind the route itself is listed above, as the machine's own.
                if (entry.sourceId === machine.ownSourceId) continue
                if (entry !== currentFixed && !catalogRowOf(catalog, entry)?.shownInPicker) continue
                const row = catalogRowOf(catalog, entry)
                const source = catalog.sources.find((candidate) => candidate.id === entry.sourceId)
                rows.push({
                    modelId: dshModelValue(DSH_OWN_ROUTE, entry.model.id),
                    // Named as the route lists it.
                    name: entry.model.name ?? entry.model.id,
                    sourceId: entry.sourceId,
                    sourceName: source?.dsh?.routeName ?? source?.name ?? entry.sourceId,
                    ...withAccess(accessTo(catalog, machineId, entry.sourceId, 'dsh', online), row ?? undefined),
                    ...isCurrent(entry.sourceId, entry.model.id, DSH_OWN_ROUTE),
                })
            }
        }

        // Where the plan writes the machine's own routes back beside the catalog's, the session has all of them
        // whichever model it is on, and a route of the catalog for every other gateway it reaches through the hub.
        const repeated = plan.launch?.dsh?.ownRoutes
        if (repeated) {
            const machineOwnRoutes = machine.ownRoutes ?? []
            // Each of the machine's own routes, with the models the plan lists on it: its own as it defines them
            // (shown as the route lists them, until the owner decides about one), then the ones the catalog adds.
            for (const written of repeated) {
                // The owner's name for this group: what the machine's route shows, else the gateway's name.
                const ownRoute = machineOwnRoutes.find((route) => route.routeId === written.route)
                const groupName = ownRoute?.displayName || catalog.sources.find((candidate) => candidate.id === ownRoute?.sourceId)?.name || written.route
                for (const { model } of written.models) {
                    rows.push({
                        modelId: dshModelValue(written.route, model.id),
                        name: model.name ?? model.id,
                        ...(ownRoute?.sourceId ? { sourceId: ownRoute.sourceId } : {}),
                        sourceName: groupName,
                        available: true,
                        ...isCurrent(ownRoute?.sourceId, model.id, written.route),
                    })
                }
            }
            // A route of the catalog for every other gateway with dsh models that is not under the pointed
            // fixed route — named as the plan mounts it for this session (a gateway the session names by an id
            // it had keeps that name), else by its route of now: greyed with the reason when it cannot be used.
            const mounted = plan.launch?.dsh?.routes ?? []
            const underFixed = new Set(fixed?.models.map((entry) => entry.sourceId))
            const ownRouteSources = new Set(machineOwnRoutes.map((route) => route.sourceId).filter((id): id is string => Boolean(id)))
            for (const source of orderedSources(catalog, machineId, 'dsh')) {
                if (!source.dsh || ownRouteSources.has(source.id) || underFixed.has(source.id)) continue
                const routeName = mounted.find((route) => route.sourceId === source.id)?.route ?? catalogRouteName(source.id)
                const access = accessTo(catalog, machineId, source.id, 'dsh', online)
                let currentListed = false
                for (const model of modelsOf(catalog, source.id, 'dsh')) {
                    const current = isCurrent(source.id, model.model, routeName).isCurrent
                    if (!model.shownInPicker && !current) continue
                    if (current) currentListed = true
                    rows.push({
                        modelId: dshModelValue(routeName, model.model),
                        name: dshModelLabel(model),
                        sourceId: source.id,
                        sourceName: source.dsh?.routeName ?? source.name,
                        ...withAccess(access, model),
                        ...(current ? { isCurrent: true } : {}),
                    })
                }
                // The model the session is on stays listed even after it was unticked.
                if (!currentListed && currentModelId && currentSourceId === source.id) {
                    rows.push({
                        modelId: dshModelValue(routeName, currentModelId),
                        name: currentModelId,
                        sourceId: source.id,
                        sourceName: source.dsh?.routeName ?? source.name,
                        ...withAccess(access),
                        isCurrent: true,
                    })
                }
            }
        }

        if (repeated) {
            pushFixedEntries()
            return rows
        }

        // A process of an earlier build (or a runner that told less than each route whole): the machine's own
        // routes are in the session only while no route of the catalog is — such a one is mounted in their place.
        // A route of the catalog this session keeps is listed as on a machine the hub fills, in place of the
        // machine's own routes — the process of such a session has that route, and not those.
        const kept = plan.launch?.dsh?.routes ?? []
        for (const route of kept) {
            const source = catalog.sources.find((candidate) => candidate.id === route.sourceId)
            if (!source) continue
            const access = accessTo(catalog, machineId, source.id, 'dsh', online)
            let currentListed = false
            for (const model of modelsOf(catalog, source.id, 'dsh')) {
                const current = isCurrent(source.id, model.model, route.route).isCurrent
                if (!model.shownInPicker && !current) continue
                if (current) currentListed = true
                rows.push({
                    modelId: dshModelValue(route.route, model.model),
                    name: dshModelLabel(model),
                    sourceId: source.id,
                    sourceName: source.dsh?.routeName ?? source.name,
                    ...withAccess(access, model),
                    ...(current ? { isCurrent: true } : {}),
                })
            }
            if (!currentListed && parsed?.route === route.route && currentModelId) {
                rows.push({
                    modelId: dshModelValue(route.route, currentModelId),
                    name: currentModelId,
                    sourceId: source.id,
                    sourceName: source.dsh?.routeName ?? source.name,
                    ...withAccess(access),
                    isCurrent: true,
                })
            }
        }
        for (const route of kept.length > 0 ? [] : machine.ownRoutes ?? []) {
            // The owner's name for this group: what the machine's route shows, else the gateway's name.
            const groupName = route.displayName || catalog.sources.find((candidate) => candidate.id === route.sourceId)?.name || route.routeId
            const push = (modelId: string, name: string): void => {
                rows.push({
                    modelId: dshModelValue(route.routeId, modelId),
                    name,
                    sourceName: groupName,
                    ...(route.sourceId ? { sourceId: route.sourceId } : {}),
                    available: true,
                    ...isCurrent(route.sourceId, modelId, route.routeId),
                })
            }
            let currentListed = false
            for (const model of route.models) {
                // A route's models are shown as the route lists them, until the owner decides about one of them.
                const row = route.sourceId ? catalog.models.find((candidate) => candidate.sourceId === route.sourceId && candidate.model === model.id && candidate.agents.includes('dsh')) : undefined
                const current = isCurrent(route.sourceId, model.id, route.routeId).isCurrent
                if (row && !row.shownInPicker && !current) continue
                if (current) currentListed = true
                push(model.id, model.name ?? model.id)
            }
            // The model the session is on stays listed even when the route no longer lists it.
            if (!currentListed && parsed?.route === route.routeId && currentModelId) push(currentModelId, currentModelId)
        }
        pushFixedEntries()
        return rows
    }

    // Any other machine: the ticked models of each gateway it can use, its own first.
    for (const source of orderedSources(catalog, machineId, 'dsh')) {
        const route = source.id === ownId ? DSH_OWN_ROUTE : catalogRouteName(source.id)
        const access = accessTo(catalog, machineId, source.id, 'dsh', online)
        const rowOf = (modelId: string, name: string, catalogRow?: ModelCatalogModel): DshModelSummary => ({
            modelId: dshModelValue(route, modelId),
            name,
            sourceId: source.id,
            sourceName: source.dsh?.routeName ?? source.name,
            ...withAccess(access, catalogRow),
            ...isCurrent(source.id, modelId),
        })
        let currentListed = false
        for (const model of modelsOf(catalog, source.id, 'dsh')) {
            if (!model.shownInPicker) continue
            const row = rowOf(model.model, dshModelLabel(model), model)
            if (row.isCurrent) currentListed = true
            rows.push(row)
        }
        if (!currentListed && source.id === currentSourceId && currentModelId) {
            rows.push({ ...rowOf(currentModelId, currentModelId), isCurrent: true })
        }
    }
    return rows
}
