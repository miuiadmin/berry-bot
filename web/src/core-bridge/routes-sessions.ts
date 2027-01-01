/**
 * W1.6 legacy session-creation, machine discovery and session-setting routes.
 *
 *   - `POST /api/machines/:id/spawn` → `POST /api/v1/sessions` (the old New
 *     Session page creates the session row; the runner starts it on the first
 *     prompt) and returns the legacy `SpawnResponse {type:'success',sessionId}`.
 *   - `GET /api/machines/:id/spawn/:requestId` → in-memory receipt from a
 *     spawn issued by this facade, else a terminal `{type:'error'}`.
 *   - `GET /api/machines/:id/agent-availability` → runner `capabilities.agents`
 *     (falls back to the creatable flavor list when a machine row has none).
 *   - `POST /api/machines/:id/paths/exists` → optimistic `exists: true` map.
 *   - `POST /api/machines/:id/list-directory` → safe empty listing (no runner
 *     directory RPC on the Rust hub).
 *   - `GET /api/(machines|sessions)/:id/:flavor-(models|reasoning-effort-options|model-variants)`
 *     → hub `GET /api/v1/models?agent=<flavor>` adapted to the legacy per-flavor
 *     picker shapes (empty success for flavors the catalog does not cover).
 *     For the model catalog's agents (Claude Code, dsh) the machine or the
 *     session is passed along, so each row says whether it can be used there
 *     (`available`, `unavailableReason`), which gateway it is on, and whether
 *     the session runs on it now.
 *   - Session model / effort / permission-mode / collaboration-mode / plan
 *     approve setters: mapped where the hub supports them, safe no-ops where
 *     it has no field (never 501 on a session-open path). The model pick
 *     goes to the hub's `POST /sessions/:id/model` with the effort beside it;
 *     a model this machine cannot use is refused by the hub, and the refusal
 *     (`model_unavailable`, `reasonCode`) reaches the page as it came.
 */

import { CREATABLE_AGENT_FLAVORS, effortIntensityRank } from '@berry/protocol'
import { isCoreBridgeError, isRecord } from './index'
import {
    badRequest,
    bridgeHttpError,
    coreRequest,
    notFound,
    parseBodyObject
} from './routes-helpers'
import type { CoreFacade, HandlerResult, RouteContext, RouteDef } from './routes-helpers'

const ID = '([^/]+)'
const FLAVOR_PATTERN = 'agy|berry|claude|codex|copilot|cursor|dsh|gemini|grok|hermes|kimi|opencode|pi|zcode'

/** requestId → sessionId receipts for this facade instance (page lifetime only). */
const spawnReceipts = new WeakMap<CoreFacade, Map<string, string>>()

function receiptsFor(facade: CoreFacade): Map<string, string> {
    let map = spawnReceipts.get(facade)
    if (!map) {
        map = new Map<string, string>()
        spawnReceipts.set(facade, map)
    }
    return map
}

const SESSION_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/

function attrString(raw: unknown): string | null {
    return typeof raw === 'string' ? raw : null
}

function modelIdFrom(raw: unknown): string | null {
    if (typeof raw === 'string') {
        const trimmed = raw.trim()
        return trimmed && trimmed !== 'auto' ? trimmed : null
    }
    if (isRecord(raw)) {
        const nested = raw.modelId ?? raw.model ?? raw.value
        if (typeof nested === 'string') {
            const trimmed = nested.trim()
            return trimmed && trimmed !== 'auto' ? trimmed : null
        }
    }
    return null
}

function handleSpawn(ctx: RouteContext): Promise<HandlerResult> {
    const machineId = ctx.params[0]!
    const body = parseBodyObject(ctx.req)
    const directory = typeof body.directory === 'string' ? body.directory.trim() : ''
    if (!directory) throw badRequest('invalid_request', 'directory must be a non-empty string')

    const agent = typeof body.agent === 'string' && body.agent.trim() ? body.agent.trim() : undefined
    const model = modelIdFrom(body.model)
    const requestId = typeof body.requestId === 'string' ? body.requestId.trim() : ''
    const sessionId = requestId && SESSION_ID_PATTERN.test(requestId) ? requestId : undefined
    const namespace = ctx.facade.namespaceForToken(ctx.token)

    const metadata: Record<string, unknown> = {}
    if (agent) metadata.flavor = agent
    if (typeof body.effort === 'string' && body.effort.trim()) metadata.effort = body.effort.trim()
    if (typeof body.modelReasoningEffort === 'string' && body.modelReasoningEffort.trim()) {
        metadata.modelReasoningEffort = body.modelReasoningEffort.trim()
    }
    if (typeof body.permissionMode === 'string' && body.permissionMode.trim()) metadata.permissionMode = body.permissionMode.trim()
    if (typeof body.sessionType === 'string' && body.sessionType.trim()) metadata.sessionType = body.sessionType.trim()
    if (typeof body.worktreeName === 'string' && body.worktreeName.trim()) metadata.worktreeName = body.worktreeName.trim()
    if (typeof body.serviceTier === 'string' && body.serviceTier.trim()) metadata.serviceTier = body.serviceTier.trim()
    if (body.yolo === true) metadata.yolo = true

    const payload: Record<string, unknown> = {
        machineId,
        cwd: directory
    }
    if (namespace) payload.namespace = namespace
    if (agent) payload.agent = agent
    if (model) payload.model = model
    if (sessionId) payload.sessionId = sessionId
    if (Object.keys(metadata).length > 0) payload.metadata = metadata

    return (async () => {
        try {
            // Berry 2.1 (`RC-M7`): create a real sibling Git worktree on the
            // machine before spawning a worktree session (Cursor manages its
            // own ~/.cursor/worktrees natively).
            if (body.sessionType === 'worktree' && agent !== 'cursor') {
                const wtRaw = await coreRequest(ctx, 'POST', `/api/v1/machines/${encodeURIComponent(machineId)}/worktree`, {
                    body: {
                        directory,
                        ...(typeof body.worktreeName === 'string' && body.worktreeName.trim()
                            ? { name: body.worktreeName.trim() }
                            : {})
                    }
                })
                if (isRecord(wtRaw) && typeof wtRaw.worktreePath === 'string' && wtRaw.worktreePath) {
                    payload.cwd = wtRaw.worktreePath
                    metadata.worktree = {
                        basePath: typeof wtRaw.basePath === 'string' && wtRaw.basePath ? wtRaw.basePath : directory,
                        branch: typeof wtRaw.branch === 'string' ? wtRaw.branch : undefined,
                        name: typeof body.worktreeName === 'string' && body.worktreeName.trim()
                            ? body.worktreeName.trim()
                            : (typeof wtRaw.branch === 'string' ? wtRaw.branch : undefined),
                        worktreePath: wtRaw.worktreePath,
                        createdAt: Date.now()
                    }
                    payload.metadata = metadata
                }
            }
            const raw = await coreRequest(ctx, 'POST', '/api/v1/sessions', { body: payload })
            const sessionRaw = isRecord(raw) && isRecord(raw.session) ? raw.session : raw
            const bridge = ctx.facade.ensureBridge(ctx.token)
            const dto = bridge.rememberSessionDto(sessionRaw)
            const createdId = dto?.id ?? attrString(isRecord(sessionRaw) ? sessionRaw.id : null)
            if (!createdId) {
                throw bridgeHttpError(502, 'invalid_create_response', 'Hub did not return a session id')
            }
            if (requestId) receiptsFor(ctx.facade).set(requestId, createdId)
            return { status: 200, body: { type: 'success', sessionId: createdId } }
        } catch (error) {
            if (isCoreBridgeError(error) && error.status === 401) throw error
            if (isCoreBridgeError(error) && error.status >= 400) {
                return {
                    status: 200,
                    body: {
                        type: 'error',
                        message: error.hubMessage ?? error.message,
                        code: error.code || 'spawn_failed'
                    }
                }
            }
            throw error
        }
    })()
}

function handleSpawnReceipt(ctx: RouteContext): HandlerResult {
    const requestId = ctx.params[1]!
    const sessionId = receiptsFor(ctx.facade).get(requestId)
    if (sessionId) return { body: { type: 'success', sessionId } }
    return {
        body: {
            type: 'error',
            message: 'No session creation receipt is available in core mode; check the session list.',
            code: 'spawn_receipt_unavailable'
        }
    }
}

async function handleAgentAvailability(ctx: RouteContext): Promise<HandlerResult> {
    const machineId = ctx.params[0]!
    const raw = await coreRequest(ctx, 'GET', `/api/v1/machines/${encodeURIComponent(machineId)}`)
    const machine = isRecord(raw) && isRecord(raw.machine) ? raw.machine : (isRecord(raw) ? raw : null)
    if (!machine) throw notFound('machine_not_found', `machine ${machineId} not found`)
    const capabilities = isRecord(machine.capabilities) ? machine.capabilities : null
    const advertised = capabilities && Array.isArray(capabilities.agents)
        ? capabilities.agents.filter((agent): agent is string => typeof agent === 'string' && agent.length > 0)
        : []
    const agents = advertised.length > 0 ? advertised : [...CREATABLE_AGENT_FLAVORS]
    return {
        body: {
            agents: agents.map((agent) => ({ agent, available: true }))
        }
    }
}

function handlePathsExists(ctx: RouteContext): HandlerResult {
    const body = parseBodyObject(ctx.req)
    const paths = Array.isArray(body.paths)
        ? body.paths.filter((path): path is string => typeof path === 'string' && path.length > 0)
        : []
    const exists: Record<string, boolean> = {}
    for (const path of paths) exists[path] = true
    return { body: { exists } }
}

function handleMachineListDirectory(): HandlerResult {
    return { body: { success: true, entries: [] } }
}

const EFFORT_INTENSITY_RANK: Record<string, number> = {
    off: 0,
    none: 0,
    disabled: 0,
    minimal: 1,
    min: 1,
    low: 2,
    medium: 3,
    med: 3,
    normal: 3,
    high: 4,
    xhigh: 5,
    extra_high: 5,
    'extra-high': 5,
    max: 6,
    maximum: 6,
    ultra: 7
}

function modelEfforts(model: Record<string, unknown>): string[] {
    if (!Array.isArray(model.reasoningEffortOptions)) return []
    return model.reasoningEffortOptions
        .filter((value): value is string => typeof value === 'string' && value.length > 0)
        .map((value, index) => ({
            value,
            index,
            rank: EFFORT_INTENSITY_RANK[value.trim().toLowerCase()] ?? 100
        }))
        .sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.index - b.index))
        .map((entry) => entry.value)
}

function modelName(model: Record<string, unknown>, id: string): string {
    return typeof model.name === 'string' && model.name.length > 0 ? model.name : id
}

/** The agents the hub's model catalog answers for. */
const CATALOG_AGENTS = new Set([
    'claude',
    'dsh',
    'codex',
    'cursor',
    'opencode',
    'pi',
    'berry',
    'hermes',
    'zcode'
])

/**
 * What a row of the hub's model catalog says about a model for the machine or
 * session the list was asked for: whether it can be used there (and why not),
 * its gateway, and whether the session runs on it now.
 */
function catalogAccess(model: Record<string, unknown>): Record<string, unknown> {
    const available = typeof model.available === 'boolean' ? model.available : true
    return {
        available,
        ...(typeof model.sourceId === 'string' && model.sourceId ? { sourceId: model.sourceId } : {}),
        ...(typeof model.sourceName === 'string' && model.sourceName ? { sourceName: model.sourceName } : {}),
        ...(typeof model.runtimeName === 'string' && model.runtimeName ? { runtimeName: model.runtimeName } : {}),
        ...(typeof model.protocol === 'string' && model.protocol ? { protocol: model.protocol } : {}),
        ...(available ? {} : { unavailableReason: typeof model.unavailableReason === 'string' ? model.unavailableReason : 'unavailable' }),
        ...(model.isCurrent === true ? { isCurrent: true } : {})
    }
}

function projectClaudeModels(
    models: Array<Record<string, unknown>>,
    updatedAt?: number,
    extras: Record<string, unknown> = {}
): Record<string, unknown> {
    const availableModels = []
    for (const model of models) {
        if (model.deprecated === true) continue
        const id = attrString(model.id)
        if (!id) continue
        const efforts = modelEfforts(model)
        availableModels.push({
            value: id,
            displayName: modelName(model, id),
            ...catalogAccess(model),
            ...(efforts.length > 0 ? { effortLevels: efforts } : {})
        })
    }
    return {
        success: true,
        ...(updatedAt !== undefined ? { catalogRevision: updatedAt } : {}),
        ...(Array.isArray(extras.channels) && extras.channels.length > 0 ? { channels: extras.channels } : {}),
        ...(typeof extras.currentChannelId === 'string' && extras.currentChannelId ? { currentChannelId: extras.currentChannelId } : {}),
        availableModels
    }
}

function projectCodexModels(
    models: Array<Record<string, unknown>>,
    extras: Record<string, unknown> = {}
): Record<string, unknown> {
    const rows = []
    for (const model of models) {
        const id = attrString(model.id)
        if (!id || model.deprecated === true) continue
        const efforts = modelEfforts(model)
        rows.push({
            id,
            displayName: modelName(model, id),
            isDefault: rows.length === 0,
            defaultReasoningEffort: typeof model.defaultReasoningEffort === 'string'
                ? model.defaultReasoningEffort
                : (efforts.includes('medium') ? 'medium' : (efforts[0] ?? null)),
            ...(efforts.length > 0 ? { supportedReasoningEfforts: efforts } : {})
        })
    }
    return {
        success: true,
        ...(Array.isArray(extras.channels) && extras.channels.length > 0 ? { channels: extras.channels } : {}),
        ...(typeof extras.currentChannelId === 'string' && extras.currentChannelId ? { currentChannelId: extras.currentChannelId } : {}),
        models: rows
    }
}

function projectModelList(
    flavor: string,
    models: Array<Record<string, unknown>>,
    updatedAt?: number,
    extras: Record<string, unknown> = {}
): Record<string, unknown> {
    const valid = models.filter((model) => typeof model.id === 'string' && model.id.length > 0 && model.deprecated !== true)
    switch (flavor) {
        case 'claude':
            return projectClaudeModels(valid, updatedAt, extras)
        case 'codex':
            return projectCodexModels(valid, extras)
        case 'dsh': {
            const availableModels: Array<Record<string, unknown>> = valid.map((model) => {
                const id = model.id as string
                const efforts = modelEfforts(model)
                return {
                    modelId: id,
                    name: modelName(model, id),
                    ...catalogAccess(model),
                    ...(efforts.length > 0 ? { reasoningEfforts: efforts.map((value) => ({ value })) } : {})
                }
            })
            // The session's model opens the picker on itself, with its efforts.
            const current = availableModels.find((model) => model.isCurrent === true)
            return {
                success: true,
                ...(updatedAt !== undefined ? { catalogRevision: updatedAt } : {}),
                ...(Array.isArray(extras.channels) && extras.channels.length > 0 ? { channels: extras.channels } : {}),
                ...(typeof extras.currentChannelId === 'string' && extras.currentChannelId ? { currentChannelId: extras.currentChannelId } : {}),
                availableModels,
                currentModelId: current ? current.modelId : null,
                effortOptions: current && Array.isArray(current.reasoningEfforts) ? current.reasoningEfforts : [],
                currentEffortId: typeof extras.currentEffortId === 'string' && extras.currentEffortId ? extras.currentEffortId : null
            }
        }
        case 'opencode':
        case 'cursor': {
            const availableModels = valid.map((model) => {
                const id = model.id as string
                return { modelId: id, name: modelName(model, id) }
            })
            return {
                success: true,
                availableModels,
                cliModelSkus: [],
                currentModelId: null,
                ...(flavor === 'cursor' ? { parameterized: false } : {})
            }
        }
        case 'grok': {
            const availableModels = valid.map((model) => {
                const id = model.id as string
                const efforts = modelEfforts(model)
                return {
                    modelId: id,
                    name: modelName(model, id),
                    ...(efforts.length > 0 ? { reasoningEfforts: efforts.map((value) => ({ value })) } : {})
                }
            })
            return { success: true, availableModels, currentModelId: null }
        }
        case 'kimi': {
            const availableModels = valid.map((model) => {
                const id = model.id as string
                return {
                    modelId: id,
                    name: modelName(model, id),
                    ...(typeof model.provider === 'string' && model.provider ? { provider: model.provider } : {})
                }
            })
            return { success: true, availableModels, currentModelId: null }
        }
        case 'pi': {
            const availableModels = valid.map((model) => {
                const id = model.id as string
                const efforts = modelEfforts(model)
                return {
                    provider: typeof model.provider === 'string' && model.provider ? model.provider : 'catalog',
                    modelId: id,
                    name: modelName(model, id),
                    ...(typeof model.contextWindow === 'number' ? { contextWindow: model.contextWindow } : {}),
                    reasoning: efforts.length > 0
                }
            })
            return { success: true, availableModels, currentModelId: null }
        }
        default: {
            // copilot / agy / hermes / zcode / berry / gemini: shared opaque id shape.
            const availableModels = valid.map((model) => {
                const id = model.id as string
                return { modelId: id, name: modelName(model, id) }
            })
            return { success: true, availableModels, currentModelId: null }
        }
    }
}

async function handleFlavorDirectory(ctx: RouteContext): Promise<HandlerResult> {
    const kind = ctx.params[0]!
    const id = ctx.params[1]!
    const flavor = ctx.params[2]!
    const section = ctx.params[3]!
    if (section === 'model-variants') {
        return { body: { success: true, variants: {} } }
    }
    if (section === 'reasoning-effort-options') {
        return { body: { success: true, options: [], currentValue: null, currentModelId: null, targetModelId: null } }
    }
    // The catalog's agents are asked about a machine or a session; the rest
    // get the static list.
    const scope = CATALOG_AGENTS.has(flavor) ? (kind === 'sessions' ? { session: id } : { machine: id }) : {}
    const raw = await coreRequest(ctx, 'GET', '/api/v1/models', { query: { agent: flavor, ...scope } })
    const models = isRecord(raw) && Array.isArray(raw.models) ? raw.models.filter(isRecord) : []
    const updatedAt = isRecord(raw) && typeof raw.updatedAt === 'number' ? raw.updatedAt : undefined
    const extras = isRecord(raw)
        ? {
            currentEffortId: raw.currentEffortId,
            channels: raw.channels,
            currentChannelId: raw.currentChannelId,
        }
        : {}
    return { body: projectModelList(flavor, models, updatedAt, extras) }
}

/** How long a model switch may take (the page waits as long). */
const MODEL_SWITCH_TIMEOUT_MS = 40_000

/** The model as the page sent it: a string, a `{provider, modelId}` pair, or null (back to the default). `undefined` keeps what the session has. */
function modelPick(raw: unknown): unknown {
    if (raw === undefined) return undefined
    if (raw === null) return null
    if (typeof raw === 'string') {
        const trimmed = raw.trim()
        // `auto` is the agent's own choice: the session keeps what it has.
        return trimmed && trimmed !== 'auto' ? trimmed : undefined
    }
    return raw
}

/**
 * `POST /api/v1/sessions/:id/model` with what the page sent: a model, an
 * effort, or both. The hub states the session as it is now (and refuses a
 * model this machine cannot use with its reason).
 */
async function setSessionModel(ctx: RouteContext, sessionId: string, request: Record<string, unknown>): Promise<HandlerResult> {
    const raw = await coreRequest(ctx, 'POST', `/api/v1/sessions/${encodeURIComponent(sessionId)}/model`, {
        body: request,
        timeoutMs: MODEL_SWITCH_TIMEOUT_MS
    })
    if (isRecord(raw) && isRecord(raw.session)) ctx.facade.ensureBridge(ctx.token).rememberSessionDto(raw.session)
    return { body: { ok: true } }
}

async function handleSetModel(ctx: RouteContext): Promise<HandlerResult> {
    const sessionId = ctx.params[0]!
    const body = parseBodyObject(ctx.req)
    const request: Record<string, unknown> = {}
    const model = modelPick(body.model)
    if (model !== undefined) request.model = model
    if (body.effort !== undefined) request.effort = typeof body.effort === 'string' && body.effort.trim() ? body.effort.trim() : null
    if (Object.keys(request).length === 0) return { body: { ok: true } }
    return setSessionModel(ctx, sessionId, request)
}

/** The effort alone (the page's effort menus): the session keeps its model. */
export async function setSessionEffort(ctx: RouteContext, sessionId: string): Promise<HandlerResult> {
    const body = parseBodyObject(ctx.req)
    const raw = body.modelReasoningEffort ?? body.effort
    const effort = typeof raw === 'string' && raw.trim() ? raw.trim() : null
    return setSessionModel(ctx, sessionId, { effort })
}

async function handleSetPermissionMode(ctx: RouteContext): Promise<HandlerResult> {
    const sessionId = ctx.params[0]!
    const body = parseBodyObject(ctx.req)
    const mode = typeof body.mode === 'string' ? body.mode.trim() : ''
    if (mode) {
        await coreRequest(ctx, 'POST', `/api/v1/sessions/${encodeURIComponent(sessionId)}/mode`, {
            body: { permissionMode: mode }
        })
    }
    return { body: { ok: true } }
}

async function handleSetCollaborationMode(ctx: RouteContext): Promise<HandlerResult> {
    const sessionId = ctx.params[0]!
    const body = parseBodyObject(ctx.req)
    const mode = typeof body.mode === 'string' ? body.mode.trim() : ''
    if (mode) {
        await coreRequest(ctx, 'POST', `/api/v1/sessions/${encodeURIComponent(sessionId)}/mode`, {
            body: { interactionMode: mode }
        })
    }
    return { body: { ok: true } }
}

async function handlePlanImplement(ctx: RouteContext): Promise<HandlerResult> {
    const sessionId = ctx.params[0]!
    const body = parseBodyObject(ctx.req)
    const planId = typeof body.planId === 'string' ? body.planId.trim() : ''
    if (!planId) throw badRequest('invalid_request', 'planId is required')
    await coreRequest(ctx, 'POST', `/api/v1/sessions/${encodeURIComponent(sessionId)}/plan/approve`, {
        body: { planId, decision: 'approve' }
    })
    return { body: { ok: true } }
}

export const sessionRoutes: RouteDef[] = [
    {
        method: 'POST',
        pattern: new RegExp(`^/api/machines/${ID}/spawn$`),
        name: 'spawnSession',
        handler: handleSpawn
    },
    {
        method: 'GET',
        pattern: new RegExp(`^/api/machines/${ID}/spawn/${ID}$`),
        name: 'getSpawnReceipt',
        handler: handleSpawnReceipt
    },
    {
        method: 'GET',
        pattern: new RegExp(`^/api/machines/${ID}/agent-availability$`),
        name: 'getMachineAgentAvailability',
        handler: handleAgentAvailability
    },
    {
        method: 'GET',
        pattern: new RegExp(`^/api/(machines|sessions)/${ID}/(${FLAVOR_PATTERN})-(models|reasoning-effort-options|model-variants)$`),
        name: 'getFlavorModels',
        handler: handleFlavorDirectory
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/model$`),
        name: 'setSessionModel',
        handler: handleSetModel
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/model-reasoning-effort$`),
        name: 'setSessionModelReasoningEffort',
        handler: async (ctx) => setSessionEffort(ctx, ctx.params[0] ?? '')
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/service-tier$`),
        name: 'setSessionServiceTier',
        handler: async () => ({ body: { ok: true } })
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/permission-mode$`),
        name: 'setSessionPermissionMode',
        handler: handleSetPermissionMode
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/collaboration-mode$`),
        name: 'setSessionCollaborationMode',
        handler: handleSetCollaborationMode
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/copilot-agent-mode$`),
        name: 'setSessionCopilotAgentMode',
        handler: async () => ({ body: { ok: true } })
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/sessions/${ID}/codex/plan/implement$`),
        name: 'implementCodexPlan',
        handler: handlePlanImplement
    }
]
