import {
    MODEL_CALL_PREFIX,
    ModelLaunchPlanSchema,
    SessionLaunchPlanSchema,
    findInlineSecret,
    type ModelLaunchPlan,
    type SessionLaunchPlan,
} from '@berry/protocol/modelCatalog'
import { normalizeGatewayUrl } from '@/modelRelay/machineKeys'
import { claudeKeyOnThisMachine } from './collect'
import { BERRY_HUB_ENTRY_ENV } from './sessionLaunch'
import { getActiveHubBaseUrl } from '@/api/hubEntryManager'

/**
 * What the hub sends a session, as the session's own wrapper process takes it.
 *
 * The hub's plan (`ModelLaunchPlan`) carries no key, and nothing has to be
 * added to it here except for one case: Claude Code on a gateway this machine
 * holds the key for — that key is this machine's own and is read where Claude
 * Code keeps it. Every other gateway is reached through the hub's entry, with
 * the session's token where its key would be (`framed`: the answer comes in
 * frames). dsh's own gateways are reached through dsh's own routes, whose keys
 * dsh reads itself; a catalog route is never one of them. On a machine whose
 * own routes another tool wrote, mounting a route of the catalog means writing
 * that row back with the machine's own routes in it too: the plan names them
 * (`ownRoutes`), and they go into the wrapper's plan as the machine has them.
 *
 * The result exists in the wrapper's memory only and is written nowhere.
 */

/** The hub's entry for one gateway and agent: a session's calls go there, followed by the gateway's own path. */
export function entryFor(hubEntry: string, agent: 'claude' | 'dsh', sourceId: string): string {
    return `${hubEntry.replace(/\/+$/, '')}${MODEL_CALL_PREFIX}${agent}/${sourceId}`
}

/** Claude Code's key on this machine, when the wrapper was given none to look for itself. */
export interface ClaudeKeyOnThisMachine {
    baseUrl: string
    authEnvName: 'ANTHROPIC_AUTH_TOKEN' | 'ANTHROPIC_API_KEY'
    value: string
}

/** The hub asks for a session this machine cannot start as asked. The message names no secret. */
export class LaunchNotResolvableError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'LaunchNotResolvableError'
    }
}

function fromModelPlan(plan: ModelLaunchPlan, hubEntry: string, claudeKey: ClaudeKeyOnThisMachine | null): SessionLaunchPlan {
    const out: Record<string, unknown> = { catalogRevision: plan.catalogRevision }
    if (plan.claude) {
        const env: Record<string, string> = { ...plan.claude.env }
        // The hub blanks the auth variable the gateway is not used with; the other one is where the key goes.
        const authEnvName = env.ANTHROPIC_AUTH_TOKEN === '' ? 'ANTHROPIC_API_KEY' : 'ANTHROPIC_AUTH_TOKEN'
        if (plan.claude.keyHere) {
            const key = claudeKey && normalizeGatewayUrl(claudeKey.baseUrl) === normalizeGatewayUrl(plan.claude.baseUrl) ? claudeKey : null
            if (!key) throw new LaunchNotResolvableError('This machine holds no key for the gateway Claude Code is to use')
            env.ANTHROPIC_BASE_URL = plan.claude.baseUrl
            env[key.authEnvName] = key.value
            out.claude = { sourceId: plan.claude.sourceId, env }
        } else {
            if (!plan.relay?.sources.includes(plan.claude.sourceId)) throw new LaunchNotResolvableError('The hub named no way to the gateway Claude Code is to use')
            env.ANTHROPIC_BASE_URL = entryFor(hubEntry, 'claude', plan.claude.sourceId)
            env[authEnvName] = plan.relay.token
            out.claude = { sourceId: plan.claude.sourceId, env, framed: true }
        }
    }
    if (plan.dsh) {
        const routes = plan.dsh.routes.map((route) => {
            const { keyHere, sourceId, ...rest } = route
            if (keyHere) throw new LaunchNotResolvableError(`The gateway "${route.displayName}" is one of this machine's own dsh gateways: it is reached through dsh's own route, not through a route of the catalog`)
            if (!plan.relay?.sources.includes(sourceId)) throw new LaunchNotResolvableError(`The hub named no way to the gateway "${route.displayName}"`)
            return { ...rest, baseUrl: entryFor(hubEntry, 'dsh', sourceId), apiKey: plan.relay.token, framed: true as const }
        })
        // The fixed route as pointed at this session's proxy: every model of it is reached through the hub.
        let fixed: Record<string, unknown> | undefined
        if (plan.dsh.fixed) {
            const relay = plan.relay
            if (!relay || plan.dsh.fixed.models.some((entry) => !relay.sources.includes(entry.sourceId))) throw new LaunchNotResolvableError('The hub named no way to a gateway the fixed route lists')
            fixed = {
                original: plan.dsh.fixed.original,
                models: plan.dsh.fixed.models.map((entry) => ({ sourceId: entry.sourceId, entry: entryFor(hubEntry, 'dsh', entry.sourceId), apiKey: relay.token, model: entry.model })),
            }
        }
        // The machine's own routes beside the catalog's: as the machine has them. A route (or a model of one) that
        // carries a credential written into it is not one the hub may have sent: the plan is not used then.
        let ownRoutes: NonNullable<SessionLaunchPlan['dsh']>['ownRoutes']
        if (plan.dsh.ownRoutes && plan.dsh.ownRoutes.length > 0) {
            ownRoutes = plan.dsh.ownRoutes.map((route) => {
                if (findInlineSecret(route.config) || route.models.some((entry) => findInlineSecret(entry.raw ?? {}))) {
                    throw new LaunchNotResolvableError(`The machine's own dsh route "${route.route}" in the launch plan carries a credential written into it; the plan is not used`)
                }
                return { route: route.route, config: route.config, models: route.models }
            })
        }
        if (plan.dsh.own || routes.length > 0 || fixed || ownRoutes) {
            out.dsh = {
                ...(plan.dsh.own ? { own: plan.dsh.own } : {}),
                ...(fixed ? { fixed } : {}),
                routes,
                ...(ownRoutes ? { ownRoutes } : {}),
            }
        }
    }
    return SessionLaunchPlanSchema.parse(out)
}

/**
 * The plan the hub sent for a session, as the wrapper takes it. A hub of the
 * previous build sends the wrapper's own shape, keys in it; it is passed on as
 * it is, so that such a hub keeps working with this wrapper.
 *
 * @throws LaunchNotResolvableError when the plan cannot be started on this machine as asked.
 */
export async function resolveModelLaunch(
    raw: unknown,
    deps: { hubEntry: string; claudeKey?: () => Promise<ClaudeKeyOnThisMachine | null> }
): Promise<SessionLaunchPlan> {
    const plan = ModelLaunchPlanSchema.safeParse(raw)
    if (!plan.success) {
        const wrapperPlan = SessionLaunchPlanSchema.safeParse(raw)
        if (wrapperPlan.success) return wrapperPlan.data
        throw new Error('Invalid session launch plan')
    }
    // Claude Code's key is looked for only when the plan needs it.
    const claudeKey = plan.data.claude?.keyHere && deps.claudeKey ? await deps.claudeKey() : null
    return fromModelPlan(plan.data, deps.hubEntry, claudeKey)
}

/**
 * What a session's own wrapper process needs to take the hub's plan: the hub
 * entry this wrapper is on, and — when the plan asks for Claude Code on a
 * gateway this machine holds the key for — that key, read from this machine.
 */
export function resolveLaunchForThisWrapper(raw: unknown, env: NodeJS.ProcessEnv = process.env): Promise<SessionLaunchPlan> {
    return resolveModelLaunch(raw, {
        hubEntry: env[BERRY_HUB_ENTRY_ENV] || getActiveHubBaseUrl(),
        claudeKey: () => claudeKeyOnThisMachine({ env }),
    })
}

/** Whether a plan (of either shape) is one at all. */
export function isLaunchPlan(raw: unknown): raw is ModelLaunchPlan | SessionLaunchPlan {
    return ModelLaunchPlanSchema.safeParse(raw).success || SessionLaunchPlanSchema.safeParse(raw).success
}

/**
 * The hub's entries a session may use, in the order the session's proxy tries
 * them: the one its plan's addresses are built on first, then the runner's
 * fallbacks (`BERRY_API_FALLBACK_URLS`). No secret: the runner puts it in the
 * wrapper's environment, the wrapper reads it once when it starts and gives
 * it to its proxy, which goes on to the next entry when one cannot be
 * connected to. (The hub's entry itself, `BERRY_HUB_ENTRY`, stays in the
 * environment: every plan a model switch brings is resolved against it.)
 */
export const BERRY_HUB_ENTRIES_ENV = 'BERRY_HUB_ENTRIES'

/** How many entries are taken from the variable: a machine names a handful. */
export const HUB_ENTRIES_MAX = 16

/**
 * The table the runner handed over in `BERRY_HUB_ENTRIES_ENV`: hub addresses,
 * trimmed, without trailing slashes or repeats. `undefined` when it named
 * none — nothing set, not a list of web addresses, or more than is taken —
 * and the session then has the one entry its plan was built on.
 */
export function hubEntriesFromEnv(env: NodeJS.ProcessEnv = process.env): string[] | undefined {
    const raw = env[BERRY_HUB_ENTRIES_ENV]
    // Read once; not left behind for the wrapper's children.
    delete env[BERRY_HUB_ENTRIES_ENV]
    if (typeof raw !== 'string' || raw.trim().length === 0) return undefined
    let parsed: unknown
    try {
        parsed = JSON.parse(raw)
    } catch {
        return undefined
    }
    if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > HUB_ENTRIES_MAX) return undefined
    const out: string[] = []
    for (const item of parsed) {
        if (typeof item !== 'string') return undefined
        const entry = item.trim().replace(/\/+$/, '')
        try {
            const url = new URL(entry)
            if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
        } catch {
            return undefined
        }
        if (!out.includes(entry)) out.push(entry)
    }
    return out.length > 0 ? out : undefined
}
