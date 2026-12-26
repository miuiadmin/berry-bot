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
 *   - Session model / effort / permission-mode / collaboration-mode / plan
 *     approve setters: mapped where the hub supports them, safe no-ops where
 *     it has no field (never 501 on a session-open path).
 */

import { CREATABLE_AGENT_FLAVORS } from '@berry/protocol'
import { isCoreBridgeError, isRecord } from './index'
import type { CoreFacade } from './facade'
import {
    badRequest,
    bridgeHttpError,
    coreRequest,
    notFound,
    parseBodyObject
} from './routes-helpers'
import type { HandlerResult, RouteContext, RouteDef } from './routes-helpers'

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

function modelEfforts(model: Record<string, unknown>): string[] {
    if (!Array.isArray(model.reasoningEffortOptions)) return []
    return model.reasoningEffortOptions.filter((value): value is string => typeof value === 'string' && value.length > 0)
}

function modelName(model: Record<string, unknown>, id: string): string {
    return typeof model.name === 'string' && model.name.length > 0 ? model.name : id
}

function projectClaudeModels(models: Array<Record<string, unknown>>, updatedAt?: number): Record<string, unknown> {
    const availableModels = []
    for (const model of models) {
        if (model.deprecated === true) continue
        const id = attrString(model.id)
        if (!id) continue
        const efforts = modelEfforts(model)
        availableModels.push({
            value: id,
            displayName: modelName(model, id),
            available: true,
            ...(efforts.length > 0 ? { effortLevels: efforts } : {})
        })
    }
    return {
        success: true,
        ...(updatedAt !== undefined ? { catalogRevision: updatedAt } : {}),
        availableModels
    }
}

function projectCodexModels(models: Array<Record<string, unknown>>): Record<string, unknown> {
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
    return { success: true, models: rows }
}

function projectModelList(flavor: string, models: Array<Record<string, unknown>>, updatedAt?: number): Record<string, unknown> {
    const valid = models.filter((model) => typeof model.id === 'string' && model.id.length > 0 && model.deprecated !== true)
    switch (flavor) {
        case 'claude':
            return projectClaudeModels(valid, updatedAt)
        case 'codex':
            return projectCodexModels(valid)
        case 'dsh': {
            const availableModels = valid.map((model) => {
                const id = model.id as string
                const efforts = modelEfforts(model)
                return {
                    modelId: id,
                    name: modelName(model, id),
                    available: true,
                    ...(efforts.length > 0 ? { reasoningEfforts: efforts.map((value) => ({ value })) } : {})
                }
            })
            return {
                success: true,
                ...(updatedAt !== undefined ? { catalogRevision: updatedAt } : {}),
                availableModels,
                currentModelId: null,
                effortOptions: [],
                currentEffortId: null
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
    const flavor = ctx.params[1]!
    const section = ctx.params[2]!
    if (section === 'model-variants') {
        return { body: { success: true, variants: {} } }
    }
    if (section === 'reasoning-effort-options') {
        return { body: { success: true, options: [], currentValue: null, currentModelId: null, targetModelId: null } }
    }
    const raw = await coreRequest(ctx, 'GET', '/api/v1/models', { query: { agent: flavor } })
    const models = isRecord(raw) && Array.isArray(raw.models) ? raw.models.filter(isRecord) : []
    const updatedAt = isRecord(raw) && typeof raw.updatedAt === 'number' ? raw.updatedAt : undefined
    return { body: projectModelList(flavor, models, updatedAt) }
}

async function handleSetModel(ctx: RouteContext): Promise<HandlerResult> {
    const sessionId = ctx.params[0]!
    const body = parseBodyObject(ctx.req)
    const model = modelIdFrom(body.model)
    if (model) {
        // The Rust hub persists `model` on the session row; it does not push a
        // live switch to a running runner yet (G-? / P1-5). No error either way.
        try {
            const raw = await coreRequest(ctx, 'PATCH', `/api/v1/sessions/${encodeURIComponent(sessionId)}`, {
                body: { model }
            })
            if (isRecord(raw) && isRecord(raw.session)) ctx.facade.ensureBridge(ctx.token).rememberSessionDto(raw.session)
        } catch (error) {
            if (isCoreBridgeError(error) && error.status === 400) {
                // Model not accepted by hub validation: keep the old UI settled.
                return { body: { ok: true } }
            }
            throw error
        }
    }
    return { body: { ok: true } }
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
        method: 'POST',
        pattern: new RegExp(`^/api/machines/${ID}/paths/exists$`),
        name: 'checkMachinePathsExists',
        handler: handlePathsExists
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/machines/${ID}/list-directory$`),
        name: 'listMachineDirectory',
        handler: handleMachineListDirectory
    },
    {
        method: 'GET',
        pattern: new RegExp(`^/api/(?:machines|sessions)/${ID}/(${FLAVOR_PATTERN})-(models|reasoning-effort-options|model-variants)$`),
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
        handler: async () => ({ body: { ok: true } })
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