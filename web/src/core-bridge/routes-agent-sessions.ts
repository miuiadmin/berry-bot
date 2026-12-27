/**
 * The sessions the agents keep on a machine, for the page's "take one into
 * Berry" dialogs: listed first, then one or more taken in. The machine's
 * runner reads what each agent recorded (`hub.local`), the hub owns the
 * taking in (`/api/v1/machines/{id}/agent-sessions`, `…/import`), and this
 * module only speaks the page's per-agent shapes around that.
 *
 * A session taken in is the hub's own from then on: on that machine, in the
 * directory it worked in, under its own title, with what was said in it as
 * its messages, and resuming the agent's session on the next prompt. One a
 * session already runs on is listed with `berrySessionId`, and asking for it
 * again changes nothing.
 *
 * Claude, dsh, Codex and Pi are read; OpenCode's and Cursor's stores are not
 * yet, and the machine says so — the page shows that for the agent.
 */

import { isCoreBridgeError, isRecord } from './index'
import { coreRequest, parseBodyObject } from './routes-helpers'
import type { HandlerResult, RouteContext, RouteDef } from './routes-helpers'

const enc = encodeURIComponent

type Row = Record<string, unknown>

/** The agents the page lists local sessions for, and the result key each reads the agent's id from. */
const FLAVORS = ['claude', 'dsh', 'codex', 'pi', 'opencode', 'cursor'] as const
type Flavor = (typeof FLAVORS)[number]

const idKey = (agent: string): string => `${agent}SessionId`

function text(value: unknown): string {
    return typeof value === 'string' ? value : ''
}

function message(error: unknown): string {
    if (isCoreBridgeError(error)) return error.hubMessage ?? error.message
    return error instanceof Error ? error.message : String(error)
}

/** A lost login is still a failed request; everything else is the page's answer to give. */
function rethrowLogin(error: unknown): void {
    if (isCoreBridgeError(error) && error.status === 401) throw error
}

/**
 * The machine to read: the one asked for, when it is online; else the first
 * online one. `null` when none is, or the one asked for is not.
 */
async function pickMachine(ctx: RouteContext, requested: string | null | undefined): Promise<string | null> {
    const raw = await coreRequest(ctx, 'GET', '/api/v1/machines')
    const machines = isRecord(raw) && Array.isArray(raw.machines) ? raw.machines.filter(isRecord) : []
    const online = machines.filter((machine) => machine.onlineState === 'online' && typeof machine.id === 'string')
    if (requested) {
        return online.some((machine) => machine.id === requested) ? requested : null
    }
    const first = online[0]
    return first && typeof first.id === 'string' ? first.id : null
}

/** A hub session as the page lists it. */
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

async function listLocal(ctx: RouteContext, agent: Flavor): Promise<HandlerResult> {
    let machineId: string | null
    try {
        machineId = await pickMachine(ctx, ctx.query.get('machineId'))
    } catch (error) {
        rethrowLogin(error)
        machineId = null
    }
    if (!machineId) {
        return { body: { success: false, error: 'No machine is online', sessions: [] } }
    }
    const query: Record<string, string> = { agent }
    const cwd = ctx.query.get('cwd')?.trim()
    if (cwd) query.cwd = cwd
    try {
        const raw = await coreRequest(ctx, 'GET', `/api/v1/machines/${enc(machineId)}/agent-sessions`, {
            query,
            // A machine listing hundreds of sessions reads the head of each.
            timeoutMs: 30_000
        })
        const sessions = isRecord(raw) && Array.isArray(raw.sessions) ? raw.sessions.map(listed) : []
        return { body: { success: true, sessions, machineId } }
    } catch (error) {
        rethrowLogin(error)
        return { body: { success: false, error: message(error), sessions: [], machineId } }
    }
}

/** What one taking-in came to, in the page's shape for the agent. */
function resulted(agent: Flavor, raw: unknown): Row {
    const result = isRecord(raw) ? raw : {}
    const out: Row = { [idKey(agent)]: text(result.nativeSessionId) }
    if (typeof result.berrySessionId === 'string' && result.berrySessionId) out.berrySessionId = result.berrySessionId
    if (typeof result.action === 'string') out.action = result.action
    if (typeof result.appended === 'number' && Number.isFinite(result.appended)) out.appended = result.appended
    if (isRecord(result.error)) out.error = { code: text(result.error.code), message: text(result.error.message) }
    return out
}

/** The page's import body as the hub's: only what the hub reads, blank left out; and the machine the page asked for. */
function importBody(
    agent: Flavor,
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

/** Take sessions in; the page's answers per session, or the one failure of the whole ask. */
async function takeIn(
    ctx: RouteContext,
    agent: Flavor,
    asked: { hub: Record<string, unknown>; machineId: string | null } | null
): Promise<HandlerResult> {
    const empty: Row[] = []
    if (!asked) return { body: { success: false, results: empty, error: 'No session was chosen' } }
    let machineId: string | null
    try {
        machineId = await pickMachine(ctx, asked.machineId)
    } catch (error) {
        rethrowLogin(error)
        machineId = null
    }
    if (!machineId) {
        return { body: { success: false, results: empty, error: 'No machine is online' } }
    }
    try {
        const raw = await coreRequest(ctx, 'POST', `/api/v1/machines/${enc(machineId)}/agent-sessions/import`, {
            // Each session's whole log is read on the machine before it is taken in.
            body: asked.hub,
            timeoutMs: 120_000
        })
        const results = isRecord(raw) && Array.isArray(raw.results) ? raw.results.map((one) => resulted(agent, one)) : empty
        return { body: { success: results.some((one) => !one.error), results, machineId } }
    } catch (error) {
        rethrowLogin(error)
        return { body: { success: false, results: empty, error: message(error), machineId } }
    }
}

const capitalize = (agent: string): string => agent.charAt(0).toUpperCase() + agent.slice(1)

const flavorRoutes: RouteDef[] = FLAVORS.flatMap((agent): RouteDef[] => [
    {
        method: 'GET',
        pattern: new RegExp(`^/api/${agent}/sessions$`),
        name: `get${capitalize(agent)}Sessions`,
        handler: (ctx) => listLocal(ctx, agent)
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/${agent}/import-sessions$`),
        name: `import${capitalize(agent)}Sessions`,
        handler: (ctx) => takeIn(ctx, agent, importBody(agent, parseBodyObject(ctx.req), undefined))
    }
])

export const agentSessionRoutes: RouteDef[] = [
    ...flavorRoutes,
    // Codex's page takes sessions in through its desktop-app route; the
    // taking-in is the hub's, and its answer is shaped as that route's.
    {
        method: 'POST',
        pattern: /^\/api\/codex\/sync-session$/,
        name: 'syncCodexSession',
        handler: async (ctx) => {
            const body = parseBodyObject(ctx.req)
            const answer = await takeIn(ctx, 'codex', importBody('codex', body, body.yolo === true ? 'yolo' : undefined))
            if (!answer) return { body: { success: false, error: 'No session was chosen' } }
            const result = answer.body as Row
            const results = Array.isArray(result.results) ? (result.results as Row[]) : []
            const taken = results.filter((one) => typeof one.berrySessionId === 'string' && !one.error)
            if (result.success !== true || taken.length === 0) {
                const failure = results.find((one) => isRecord(one.error))
                const detail = failure && isRecord(failure.error) ? text(failure.error.message) : text(result.error)
                return {
                    body: {
                        success: false,
                        error: detail || 'The sessions could not be taken in',
                        ...(typeof result.machineId === 'string' ? { machineId: result.machineId } : {})
                    }
                }
            }
            return {
                body: {
                    success: true,
                    syncedCount: taken.length,
                    sessionIds: taken.map((one) => text(one[idKey('codex')])),
                    berrySessionIds: taken.map((one) => text(one.berrySessionId)),
                    ...(typeof result.machineId === 'string' ? { machineId: result.machineId } : {})
                }
            }
        }
    },
    {
        method: 'GET',
        pattern: /^\/api\/codex\/status$/,
        name: 'getCodexDesktopStatus',
        // The Codex desktop app is not part of the Rust stack; its transcript is taken in all the same.
        handler: async () => ({ body: { success: true, codexDesktopRunning: false, codexClientAvailable: false } })
    },
    {
        method: 'POST',
        pattern: /^\/api\/codex\/restart-desktop$/,
        name: 'restartCodexDesktop',
        handler: async () => ({ body: { success: false, error: 'The Codex desktop app is not part of the Rust stack' } })
    },
    {
        method: 'POST',
        pattern: /^\/api\/codex\/archive-session$/,
        name: 'archiveCodexSession',
        handler: async (ctx) => {
            const body = parseBodyObject(ctx.req)
            return {
                body: {
                    success: false,
                    error: 'A Codex transcript is not archived on the machine by the Rust stack',
                    ...(typeof body.machineId === 'string' ? { machineId: body.machineId } : {})
                }
            }
        }
    },
    {
        method: 'POST',
        pattern: /^\/api\/codex\/duplicate-sessions$/,
        name: 'getCodexDuplicateSessions',
        // The hub takes a session in once: there are no duplicates to find.
        handler: async () => ({ body: { success: true, duplicates: [] } })
    },
    {
        method: 'POST',
        pattern: /^\/api\/codex\/merge-duplicate-sessions$/,
        name: 'mergeCodexDuplicateSessions',
        handler: async () => ({ body: { success: true, merged: [], mergedCount: 0 } })
    }
]
