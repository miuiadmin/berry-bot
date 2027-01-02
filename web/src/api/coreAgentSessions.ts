/**
 * Native `/api/v1` adapters for the "take an agent's local session into Berry"
 * dialogs (W2-03/W3-02), moved out of `core-bridge/routes-agent-sessions.ts`.
 * The machine's runner reads what each agent recorded; the hub owns the
 * taking in (`/api/v1/machines/{id}/agent-sessions`, `…/import`); only the
 * page's per-agent shapes live here.
 */

import {
    coreNativeErrorMessage,
    coreNativeErrorStatus,
    isRecord,
    type CoreNativeTransport
} from './coreNative'

const enc = encodeURIComponent
type Row = Record<string, unknown>

const idKey = (agent: string): string => `${agent}SessionId`

function text(value: unknown): string {
    return typeof value === 'string' ? value : ''
}

async function pickMachine(t: CoreNativeTransport, requested: string | null | undefined): Promise<string | null> {
    let raw: unknown
    try {
        raw = await t.request('GET', '/api/v1/machines')
    } catch (error) {
        if (coreNativeErrorStatus(error) === 401) throw error
        return null
    }
    const machines = isRecord(raw) && Array.isArray(raw.machines) ? raw.machines.filter(isRecord) : []
    const online = machines.filter((machine) => machine.onlineState === 'online' && typeof machine.id === 'string')
    if (requested) return online.some((machine) => machine.id === requested) ? requested : null
    const first = online[0]
    return first && typeof first.id === 'string' ? first.id : null
}

function listed(raw: unknown): Row {
    const session = isRecord(raw) ? raw : {}
    const out: Row = {
        id: text(session.nativeSessionId),
        title: text(session.title) || '(untitled)',
        lastUserMessage: typeof session.lastUserMessage === 'string' ? session.lastUserMessage : null,
        cwd: typeof session.cwd === 'string' ? session.cwd : null,
        file: text(session.file),
        modifiedAt: typeof session.modifiedAt === 'number' && Number.isFinite(session.modifiedAt) ? session.modifiedAt : 0
    }
    if (typeof session.messageCount === 'number' && Number.isFinite(session.messageCount)) {
        out.messageCount = session.messageCount
    }
    if (typeof session.berrySessionId === 'string' && session.berrySessionId) {
        out.berrySessionId = session.berrySessionId
    }
    return out
}

export async function nativeListAgentSessions(
    t: CoreNativeTransport,
    agent: string,
    query: { cwd?: string | null; machineId?: string | null }
): Promise<Row> {
    let machineId: string | null
    try {
        machineId = await pickMachine(t, query.machineId?.trim() || null)
    } catch (error) {
        if (coreNativeErrorStatus(error) === 401) throw error
        machineId = null
    }
    if (!machineId) return { success: false, error: 'No machine is online', sessions: [] }
    const hubQuery: Record<string, string> = { agent }
    const cwd = query.cwd?.trim()
    if (cwd) hubQuery.cwd = cwd
    try {
        const raw = await t.request('GET', `/api/v1/machines/${enc(machineId)}/agent-sessions`, {
            query: hubQuery,
            timeoutMs: 30_000
        })
        const sessions = isRecord(raw) && Array.isArray(raw.sessions) ? raw.sessions.map(listed) : []
        return { success: true, sessions, machineId }
    } catch (error) {
        if (coreNativeErrorStatus(error) === 401) throw error
        return { success: false, error: coreNativeErrorMessage(error), sessions: [], machineId }
    }
}

function resulted(agent: string, raw: unknown): Row {
    const result = isRecord(raw) ? raw : {}
    const out: Row = { [idKey(agent)]: text(result.nativeSessionId) }
    if (typeof result.berrySessionId === 'string' && result.berrySessionId) out.berrySessionId = result.berrySessionId
    if (typeof result.action === 'string') out.action = result.action
    if (typeof result.appended === 'number' && Number.isFinite(result.appended)) out.appended = result.appended
    if (isRecord(result.error)) out.error = { code: text(result.error.code), message: text(result.error.message) }
    return out
}

function importBody(
    agent: string,
    body: Row,
    permissionMode: string | undefined
): { hub: Record<string, unknown>; machineId: string | null } | null {
    const sessionIds = Array.isArray(body.sessionIds)
        ? body.sessionIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0).map((id) => id.trim())
        : []
    if (sessionIds.length === 0) return null
    const model = typeof body.model === 'string' && body.model.trim() && body.model.trim() !== 'auto' ? body.model.trim() : undefined
    const effortRaw = body.modelReasoningEffort ?? body.effort
    const effort = typeof effortRaw === 'string' && effortRaw.trim() ? effortRaw.trim() : undefined
    const mode = permissionMode ?? (typeof body.permissionMode === 'string' && body.permissionMode.trim() ? body.permissionMode.trim() : undefined)
    return {
        hub: {
            agent,
            sessionIds,
            ...(model ? { model } : {}),
            ...(effort ? { reasoningEffort: effort } : {}),
            ...(mode ? { permissionMode: mode } : {})
        },
        machineId: typeof body.machineId === 'string' && body.machineId ? body.machineId : null
    }
}

async function takeIn(
    t: CoreNativeTransport,
    agent: string,
    asked: { hub: Record<string, unknown>; machineId: string | null } | null
): Promise<Row> {
    if (!asked) return { success: false, results: [], error: 'No session was chosen' }
    let machineId: string | null
    try {
        machineId = await pickMachine(t, asked.machineId)
    } catch (error) {
        if (coreNativeErrorStatus(error) === 401) throw error
        machineId = null
    }
    if (!machineId) return { success: false, results: [], error: 'No machine is online' }
    try {
        const raw = await t.request('POST', `/api/v1/machines/${enc(machineId)}/agent-sessions/import`, {
            body: asked.hub,
            timeoutMs: 120_000
        })
        const results = isRecord(raw) && Array.isArray(raw.results) ? raw.results.map((one) => resulted(agent, one)) : []
        return { success: results.some((one) => !one.error), results, machineId }
    } catch (error) {
        if (coreNativeErrorStatus(error) === 401) throw error
        return { success: false, results: [], error: coreNativeErrorMessage(error), machineId }
    }
}

export async function nativeImportAgentSessions(
    t: CoreNativeTransport,
    agent: string,
    body: Row
): Promise<Row> {
    return takeIn(t, agent, importBody(agent, isRecord(body) ? body : {}, undefined))
}

export async function nativeSyncCodexSession(t: CoreNativeTransport, body: Row): Promise<Row> {
    const permissionMode = body.yolo === true ? 'yolo' : undefined
    const answer = await takeIn(t, 'codex', importBody('codex', isRecord(body) ? body : {}, permissionMode))
    const results = Array.isArray(answer.results) ? answer.results as Row[] : []
    const taken = results.filter((one) => typeof one.berrySessionId === 'string' && !one.error)
    if (answer.success !== true || taken.length === 0) {
        const failure = results.find((one) => isRecord(one.error))
        const detail = failure && isRecord(failure.error) ? text(failure.error.message) : text(answer.error)
        return {
            success: false,
            error: detail || 'The sessions could not be taken in',
            ...(typeof answer.machineId === 'string' ? { machineId: answer.machineId } : {})
        }
    }
    return {
        success: true,
        syncedCount: taken.length,
        sessionIds: taken.map((one) => text(one[idKey('codex')])),
        berrySessionIds: taken.map((one) => text(one.berrySessionId)),
        ...(typeof answer.machineId === 'string' ? { machineId: answer.machineId } : {})
    }
}

export async function nativeCodexDesktopStatus(): Promise<Row> {
    return { success: true, codexDesktopRunning: false, codexClientAvailable: false }
}

export async function nativeRestartCodexDesktop(): Promise<Row> {
    return { success: false, error: 'The Codex desktop app is not part of the Rust stack' }
}

export async function nativeArchiveCodexSession(body: Row): Promise<Row> {
    return {
        success: false,
        error: 'A Codex transcript is not archived on the machine by the Rust stack',
        ...(typeof body.machineId === 'string' ? { machineId: body.machineId } : {})
    }
}

export async function nativeCodexDuplicateSessions(): Promise<Row> {
    return { success: true, duplicates: [] }
}

export async function nativeMergeCodexDuplicateSessions(): Promise<Row> {
    return { success: true, merged: [], mergedCount: 0 }
}
