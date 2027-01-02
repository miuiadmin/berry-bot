/**
 * Native `/api/v1` adapters for session creation, machine discovery and the
 * session's own settings (W2-03/W3-02), moved out of
 * `core-bridge/routes-sessions.ts`. The shapes stay the page's legacy
 * envelopes; hub refusals keep their status/code through `ApiError`.
 */

import { CREATABLE_AGENT_FLAVORS, effortIntensityRank } from '@berry/protocol'
import type { AgentAvailabilityResponse, SpawnResponse } from '@/types/api'
import { activeBridge } from '@/core-bridge/facade'
import {
    coreNativeError,
    coreNativeErrorCode,
    coreNativeErrorMessage,
    coreNativeErrorStatus,
    isRecord,
    type CoreNativeTransport
} from './coreNative'

const enc = encodeURIComponent
type Row = Record<string, unknown>

const SESSION_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/

/** requestId → sessionId receipts for this client instance (page lifetime only). */
const spawnReceipts = new WeakMap<object, Map<string, string>>()

function receiptsFor(t: CoreNativeTransport): Map<string, string> {
    let map = spawnReceipts.get(t.owner)
    if (!map) {
        map = new Map<string, string>()
        spawnReceipts.set(t.owner, map)
    }
    return map
}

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

export interface NativeSpawnBody extends Row {
    directory?: unknown
    agent?: unknown
    model?: unknown
    requestId?: unknown
    effort?: unknown
    modelReasoningEffort?: unknown
    permissionMode?: unknown
    sessionType?: unknown
    worktreeName?: unknown
    serviceTier?: unknown
    yolo?: unknown
}

export async function nativeSpawnSession(
    t: CoreNativeTransport,
    machineId: string,
    body: NativeSpawnBody,
    options: { signal?: AbortSignal } = {}
): Promise<SpawnResponse> {
    const directory = typeof body.directory === 'string' ? body.directory.trim() : ''
    if (!directory) throw coreNativeError(400, 'invalid_request', 'directory must be a non-empty string')

    const agent = typeof body.agent === 'string' && body.agent.trim() ? body.agent.trim() : undefined
    const model = modelIdFrom(body.model)
    const requestId = typeof body.requestId === 'string' ? body.requestId.trim() : ''
    const sessionId = requestId && SESSION_ID_PATTERN.test(requestId) ? requestId : undefined
    const namespace = t.namespace()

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

    try {
        if (body.sessionType === 'worktree' && agent !== 'cursor') {
            const wtRaw = await t.request('POST', `/api/v1/machines/${enc(machineId)}/worktree`, {
                body: {
                    directory,
                    ...(typeof body.worktreeName === 'string' && body.worktreeName.trim()
                        ? { name: body.worktreeName.trim() }
                        : {})
                },
                signal: options.signal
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
                    createdAt: t.now()
                }
                payload.metadata = metadata
            }
        }
        const raw = await t.request('POST', '/api/v1/sessions', {
            body: payload,
            signal: options.signal,
            timeoutMs: 90_000
        })
        const sessionRaw = isRecord(raw) && isRecord(raw.session) ? raw.session : raw
        const bridge = activeBridge()
        const dto = bridge ? bridge.rememberSessionDto(sessionRaw) : null
        const createdId = dto?.id ?? attrString(isRecord(sessionRaw) ? sessionRaw.id : null)
        if (!createdId) {
            throw coreNativeError(502, 'invalid_create_response', 'Hub did not return a session id')
        }
        if (requestId) receiptsFor(t).set(requestId, createdId)
        return { type: 'success', sessionId: createdId }
    } catch (error) {
        if (coreNativeErrorStatus(error) === 401) throw error
        if (coreNativeErrorStatus(error) >= 400) {
            return {
                type: 'error',
                message: coreNativeErrorMessage(error, 'Session creation failed'),
                code: (coreNativeErrorCode(error) || 'spawn_failed') as Extract<SpawnResponse, { type: 'error' }>['code']
            }
        }
        throw error
    }
}

export function nativeGetSpawnReceipt(t: CoreNativeTransport, requestId: string): SpawnResponse {
    const sessionId = receiptsFor(t).get(requestId)
    if (sessionId) return { type: 'success', sessionId }
    return {
        type: 'error',
        message: 'No session creation receipt is available in core mode; check the session list.',
        code: 'spawn_receipt_unavailable' as never
    }
}

export async function nativeGetMachineAgentAvailability(
    t: CoreNativeTransport,
    machineId: string,
    options: { signal?: AbortSignal } = {}
): Promise<AgentAvailabilityResponse> {
    const raw = await t.request('GET', `/api/v1/machines/${enc(machineId)}`, { signal: options.signal })
    const machine = isRecord(raw) && isRecord(raw.machine) ? raw.machine : (isRecord(raw) ? raw : null)
    if (!machine) throw coreNativeError(404, 'machine_not_found', `machine ${machineId} not found`)
    const capabilities = isRecord(machine.capabilities) ? machine.capabilities : null
    const advertised = capabilities && Array.isArray(capabilities.agents)
        ? capabilities.agents.filter((agent): agent is string => typeof agent === 'string' && agent.length > 0)
        : []
    const agents = advertised.length > 0 ? advertised : [...CREATABLE_AGENT_FLAVORS]
    return {
        agents: agents.map((agent) => ({ agent, available: true }))
    } as unknown as AgentAvailabilityResponse
}

function modelEfforts(model: Row): string[] {
    if (!Array.isArray(model.reasoningEffortOptions)) return []
    return model.reasoningEffortOptions
        .filter((value): value is string => typeof value === 'string' && value.length > 0)
        .map((value, index) => ({ value, index, rank: effortIntensityRank(value) }))
        .sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.index - b.index))
        .map((entry) => entry.value)
}

function modelName(model: Row, id: string): string {
    return typeof model.name === 'string' && model.name.length > 0 ? model.name : id
}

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

function catalogAccess(model: Row): Row {
    const available = typeof model.available === 'boolean' ? model.available : true
    return {
        available,
        ...(typeof model.sourceId === 'string' && model.sourceId ? { sourceId: model.sourceId } : {}),
        ...(typeof model.sourceName === 'string' && model.sourceName ? { sourceName: model.sourceName } : {}),
        ...(typeof model.sourceRuntime === 'string' && model.sourceRuntime ? { sourceRuntime: model.sourceRuntime } : {}),
        ...(typeof model.sourceProtocol === 'string' && model.sourceProtocol ? { sourceProtocol: model.sourceProtocol } : {}),
        ...(available ? {} : { unavailableReason: typeof model.unavailableReason === 'string' ? model.unavailableReason : 'unavailable' }),
        ...(model.isCurrent === true ? { isCurrent: true } : {})
    }
}

function projectClaudeModels(models: Row[], updatedAt?: number): Row {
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
        availableModels
    }
}

function projectCodexModels(models: Row[]): Row {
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

function projectModelList(
    flavor: string,
    models: Row[],
    updatedAt?: number,
    extras: Row = {}
): Row {
    const valid = models.filter((model) => typeof model.id === 'string' && model.id.length > 0 && model.deprecated !== true)
    switch (flavor) {
        case 'claude':
            return projectClaudeModels(valid, updatedAt)
        case 'codex':
            return projectCodexModels(valid)
        case 'dsh': {
            const availableModels: Row[] = valid.map((model) => {
                const id = model.id as string
                const efforts = modelEfforts(model)
                return {
                    modelId: id,
                    name: modelName(model, id),
                    ...catalogAccess(model),
                    ...(efforts.length > 0 ? { reasoningEfforts: efforts.map((value) => ({ value })) } : {})
                }
            })
            const current = availableModels.find((model) => model.isCurrent === true)
            return {
                success: true,
                ...(updatedAt !== undefined ? { catalogRevision: updatedAt } : {}),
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
                    ...(typeof model.sourceRuntime === 'string' && model.sourceRuntime ? { sourceRuntime: model.sourceRuntime } : {}),
                    ...(typeof model.sourceProtocol === 'string' && model.sourceProtocol ? { sourceProtocol: model.sourceProtocol } : {}),
                    reasoning: efforts.length > 0
                }
            })
            return { success: true, availableModels, currentModelId: null }
        }
        default: {
            const availableModels = valid.map((model) => {
                const id = model.id as string
                return { modelId: id, name: modelName(model, id) }
            })
            return { success: true, availableModels, currentModelId: null }
        }
    }
}

export async function nativeGetFlavorModels(
    t: CoreNativeTransport,
    scope: 'machine' | 'session',
    id: string,
    flavor: string,
    section: 'models' | 'efforts' | 'variants',
    options: { signal?: AbortSignal } = {}
): Promise<unknown> {
    if (section === 'variants') {
        return { success: true, variants: {} }
    }
    if (section === 'efforts') {
        return { success: true, options: [], currentValue: null, currentModelId: null, targetModelId: null }
    }
    const query: Record<string, string> = { agent: flavor }
    if (CATALOG_AGENTS.has(flavor)) {
        query[scope === 'session' ? 'session' : 'machine'] = id
    }
    const raw = await t.request('GET', '/api/v1/models', { query, signal: options.signal })
    const models = isRecord(raw) && Array.isArray(raw.models) ? raw.models.filter(isRecord) : []
    const updatedAt = isRecord(raw) && typeof raw.updatedAt === 'number' ? raw.updatedAt : undefined
    const extras = isRecord(raw) ? { currentEffortId: raw.currentEffortId } : {}
    return projectModelList(flavor, models, updatedAt, extras)
}

/** How long a model switch may take (the page waits as long). */
const MODEL_SWITCH_TIMEOUT_MS = 40_000

function modelPick(raw: unknown): unknown {
    if (raw === undefined) return undefined
    if (raw === null) return null
    if (typeof raw === 'string') {
        const trimmed = raw.trim()
        return trimmed && trimmed !== 'auto' ? trimmed : undefined
    }
    return raw
}

async function setSessionModelRequest(
    t: CoreNativeTransport,
    sessionId: string,
    request: Row,
    options: { signal?: AbortSignal } = {}
): Promise<{ ok: true }> {
    const raw = await t.request('POST', `/api/v1/sessions/${enc(sessionId)}/model`, {
        body: request,
        signal: options.signal,
        timeoutMs: MODEL_SWITCH_TIMEOUT_MS
    })
    const bridge = activeBridge()
    if (bridge && isRecord(raw) && isRecord(raw.session)) bridge.rememberSessionDto(raw.session)
    return { ok: true }
}

export async function nativeSetSessionModel(
    t: CoreNativeTransport,
    sessionId: string,
    body: Row,
    options: { signal?: AbortSignal } = {}
): Promise<{ ok: true }> {
    const request: Row = {}
    const model = modelPick(body.model)
    if (model !== undefined) request.model = model
    if (body.effort !== undefined) request.effort = typeof body.effort === 'string' && body.effort.trim() ? body.effort.trim() : null
    if (Object.keys(request).length === 0) return { ok: true }
    return await setSessionModelRequest(t, sessionId, request, options)
}

export async function nativeSetSessionModelReasoningEffort(
    t: CoreNativeTransport,
    sessionId: string,
    body: Row,
    options: { signal?: AbortSignal } = {}
): Promise<{ ok: true }> {
    const raw = body.modelReasoningEffort ?? body.effort
    const effort = typeof raw === 'string' && raw.trim() ? raw.trim() : null
    return await setSessionModelRequest(t, sessionId, { effort }, options)
}

export async function nativeSetSessionServiceTier(): Promise<{ ok: true }> {
    return { ok: true }
}

export async function nativeSetSessionPermissionMode(
    t: CoreNativeTransport,
    sessionId: string,
    body: Row,
    options: { signal?: AbortSignal } = {}
): Promise<{ ok: true }> {
    const mode = typeof body.mode === 'string' ? body.mode.trim() : ''
    if (mode) {
        await t.request('POST', `/api/v1/sessions/${enc(sessionId)}/mode`, {
            body: { permissionMode: mode },
            signal: options.signal
        })
    }
    return { ok: true }
}

export async function nativeSetSessionCollaborationMode(
    t: CoreNativeTransport,
    sessionId: string,
    body: Row,
    options: { signal?: AbortSignal } = {}
): Promise<{ ok: true }> {
    const mode = typeof body.mode === 'string' ? body.mode.trim() : ''
    if (mode) {
        await t.request('POST', `/api/v1/sessions/${enc(sessionId)}/mode`, {
            body: { interactionMode: mode },
            signal: options.signal
        })
    }
    return { ok: true }
}

export async function nativeSetSessionCopilotAgentMode(): Promise<{ ok: true }> {
    return { ok: true }
}

export async function nativeImplementCodexPlan(
    t: CoreNativeTransport,
    sessionId: string,
    body: Row,
    options: { signal?: AbortSignal } = {}
): Promise<{ ok: true }> {
    const planId = typeof body.planId === 'string' ? body.planId.trim() : ''
    if (!planId) throw coreNativeError(400, 'invalid_request', 'planId is required')
    await t.request('POST', `/api/v1/sessions/${enc(sessionId)}/plan/approve`, {
        body: { planId, decision: 'approve' },
        signal: options.signal,
        timeoutMs: null
    })
    return { ok: true }
}
