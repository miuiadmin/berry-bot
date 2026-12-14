import { markWithdrawal } from '../unifiedUsage'
import { enrolled } from '../apiRollout'
import { RPC_TARGET_MISSING_ERROR_CODE } from '@berry/protocol/rpcMethods'
import type { Context, Hono } from 'hono'
import { RpcTargetMissingError, RpcTimeoutError } from '../../sync/rpcGateway'
import type { Session, SyncEngine } from '../../sync/syncEngine'
import { agentDirectoryEnabled, projectAgentDirectory } from '../agentDirectory'
import type { WebAppEnv } from '../middleware/auth'
import { jsonWithWeakEtag } from '../weakEtag'
import { requireMachine, requireSessionFromParam, requireSyncEngine } from './guards'

type Scope = 'session' | 'machine'
type Section = 'models' | 'efforts' | 'variants'
type Route = {
    flavor: string
    section: Section
    label: string
    load: (engine: SyncEngine, id: string, cwd: string, refresh: boolean) => Promise<object>
    requiresCwd?: boolean
    // Preserve which legacy RPC errors map to 503 rather than 500.
    unavailable?: 'missing' | 'missing-or-timeout'
}

const sessionRoutes: Route[] = [
    { flavor: 'codex', section: 'models', label: 'Codex models', unavailable: 'missing-or-timeout',
        load: (e, id) => e.listCodexModelsForSession(id) },
    { flavor: 'opencode', section: 'models', label: 'OpenCode models',
        load: (e, id) => e.listOpencodeModelsForSession(id) },
    { flavor: 'opencode', section: 'efforts', label: 'OpenCode reasoning effort options',
        load: (e, id) => e.listOpencodeReasoningEffortOptionsForSession(id) },
    { flavor: 'grok', section: 'models', label: 'Grok models', load: (e, id) => e.listGrokModelsForSession(id) },
    { flavor: 'grok', section: 'efforts', label: 'Grok effort options',
        load: (e, id) => e.listGrokReasoningEffortOptionsForSession(id) },
    { flavor: 'dsh', section: 'models', label: 'DSH models', unavailable: 'missing',
        load: (e, id) => e.listDshModelsForSession(id) },
    { flavor: 'hermes', section: 'models', label: 'Hermes models', unavailable: 'missing',
        load: (e, id) => e.listHermesModelsForSession(id) },
    { flavor: 'zcode', section: 'models', label: 'ZCode models', unavailable: 'missing',
        load: (e, id) => e.listZcodeModelsForSession(id) },
    { flavor: 'copilot', section: 'models', label: 'Copilot models', load: (e, id) => e.listCopilotModelsForSession(id) },
    { flavor: 'copilot', section: 'efforts', label: 'Copilot effort options',
        load: (e, id) => e.listCopilotReasoningEffortOptionsForSession(id) },
    { flavor: 'kimi', section: 'models', label: 'Kimi models', load: (e, id) => e.listKimiModelsForSession(id) },
    { flavor: 'kimi', section: 'efforts', label: 'Kimi effort options',
        load: (e, id) => e.listKimiReasoningEffortOptionsForSession(id) },
    { flavor: 'cursor', section: 'models', label: 'Cursor models', load: (e, id) => e.listCursorModelsForSession(id) },
    { flavor: 'pi', section: 'models', label: 'Pi models', unavailable: 'missing-or-timeout',
        load: (e, id) => e.listPiModelsForSession(id) }
]

const machineRoutes: Route[] = [
    { flavor: 'agy', section: 'models', label: 'Agy models', unavailable: 'missing',
        load: (e, id, _, refresh) => e.listAgyModelsForMachine(id, { refresh }) },
    { flavor: 'dsh', section: 'models', label: 'DSH models', unavailable: 'missing',
        load: (e, id) => e.listDshModelsForMachine(id) },
    { flavor: 'pi', section: 'models', label: 'Pi models', unavailable: 'missing-or-timeout',
        load: (e, id) => e.listPiModelsForMachine(id) },
    { flavor: 'claude', section: 'models', label: 'Claude models', unavailable: 'missing',
        load: (e, id) => e.listClaudeModelsForMachine(id) },
    { flavor: 'codex', section: 'models', label: 'Codex models', unavailable: 'missing-or-timeout',
        load: (e, id) => e.listCodexModelsForMachine(id) },
    { flavor: 'opencode', section: 'models', label: 'OpenCode models', requiresCwd: true,
        load: (e, id, cwd) => e.listOpencodeModelsForCwd(id, cwd) },
    { flavor: 'opencode', section: 'variants', label: 'OpenCode model variants', unavailable: 'missing-or-timeout',
        load: (e, id, cwd) => e.listOpencodeModelVariantsForMachine(id, cwd || null) },
    { flavor: 'grok', section: 'models', label: 'Grok models', requiresCwd: true,
        load: (e, id, cwd) => e.listGrokModelsForCwd(id, cwd) },
    { flavor: 'kimi', section: 'models', label: 'Kimi models', requiresCwd: true,
        load: (e, id, cwd) => e.listKimiModelsForCwd(id, cwd) },
    { flavor: 'copilot', section: 'models', label: 'Copilot models', requiresCwd: true,
        load: (e, id, cwd) => e.listCopilotModelsForCwd(id, cwd) },
    { flavor: 'cursor', section: 'models', label: 'Cursor models', load: (e, id) => e.listCursorModelsForMachine(id) }
]

const suffix = { models: 'models', efforts: 'reasoning-effort-options', variants: 'model-variants' }
type Target = { engine: SyncEngine; id: string; session?: Session }

function authorize(
    c: Context<WebAppEnv>, scope: Scope, getEngine: () => SyncEngine | null, directory: boolean
): Target | Response {
    if (scope === 'machine') {
        const engine = getEngine()
        if (!engine) return c.json({ success: false, error: 'Not connected' }, 503)
        const id = c.req.param('id') ?? ''
        const machine = requireMachine(c, engine, id)
        if (machine instanceof Response) return machine
        if (directory && !engine.canReadMachineDirectory(id, c.get('namespace'))) {
            return c.json({ code: 'machine_not_found', error: 'Machine not found' }, 404)
        }
        return { engine, id }
    }
    const engine = requireSyncEngine(c, getEngine)
    if (engine instanceof Response) return engine
    const access = requireSessionFromParam(c, engine, { requireActive: true })
    if (access instanceof Response) return access
    if (directory && (access.sessionId !== c.req.param('id') || !engine.canReadTimeline(access.sessionId, c.get('namespace')))) {
        return c.json({ code: 'session_not_found', error: 'Session not found' }, 404)
    }
    return { engine, id: access.sessionId, session: access.session }
}

function rpcError(c: Context<WebAppEnv>, route: Route, error: unknown, scope: Scope) {
    if (route.unavailable && error instanceof RpcTargetMissingError) {
        return c.json({ success: false, error: error.message, code: RPC_TARGET_MISSING_ERROR_CODE }, 503)
    }
    if (route.unavailable === 'missing-or-timeout' && error instanceof RpcTimeoutError) {
        return c.json({ success: false, error: error.message, code: 'engine_unresponsive' }, 503)
    }
    const fallback = scope === 'session' && route.flavor === 'pi' ? 'Internal error' : `Failed to list ${route.label}`
    return c.json({ success: false, error: error instanceof Error ? error.message : fallback }, 500)
}

export function registerAgentDirectoryRoutes(app: Hono<WebAppEnv>, scope: Scope, getEngine: () => SyncEngine | null) {
    const routes = scope === 'session' ? sessionRoutes : machineRoutes
    const base = `/${scope}s/:id`
    // Only share pending RPCs, never responses, guards or projections. Above the cap, bypass sharing.
    const pending = new Map<string, { engine: SyncEngine; promise: Promise<object> }>()

    async function handle(c: Context<WebAppEnv>, legacy?: Route) {
        if (!legacy) c.header('Cache-Control', 'no-store')
        const target = authorize(c, scope, getEngine, !legacy)
        if (target instanceof Response) return target
        if (!legacy && (!agentDirectoryEnabled() || !enrolled(c))) {
            markWithdrawal(c)
            return c.json({ code: 'agent_directory_unavailable', error: 'Agent directory is disabled' }, 409)
        }
        if (!legacy && Object.entries(c.req.queries()).some(([key, values]) =>
            !['flavor', 'section', 'cwd', 'refresh'].includes(key) || values.length !== 1)) {
            return c.json({ code: 'invalid_directory_query', error: 'Invalid directory parameters' }, 400)
        }
        const route = legacy ?? routes.find(r => r.flavor === c.req.query('flavor') && r.section === c.req.query('section'))
        if (!route) return c.json({ success: false, error: 'Unsupported agent directory flavor or section' }, 400)
        const { engine, id, session } = target
        const { flavor, section } = route
        if (session && session.metadata?.flavor !== flavor) {
            const name = flavor === 'dsh' ? 'DeepSeek Harness' : route.label.split(' ')[0]
            const error = flavor === 'pi' ? 'Not a Pi session' : `${route.label} are only available for ${name} sessions`
            return c.json({ success: false, error }, 400)
        }
        const rawCwd = c.req.query('cwd') ?? ''
        const cwd = route.requiresCwd ? rawCwd.trim() : rawCwd
        if (route.requiresCwd && !cwd) return c.json({ success: false, error: 'cwd query parameter is required' }, 400)
        const refresh = c.req.query('refresh') === 'true'
        const key = JSON.stringify([c.get('namespace'), c.get('userId'), id, flavor, section, cwd, refresh])
        let entry = pending.get(key)
        if (!entry || entry.engine !== engine) {
            const promise = Promise.resolve().then(() => route.load(engine, id, cwd, refresh))
            entry = { engine, promise }
            if (pending.size < 256) pending.set(key, entry)
        }
        const result = await entry.promise.then(raw => ({ raw }), error => ({ error }))
        if (pending.get(key) === entry) pending.delete(key)

        const current = authorize(c, scope, getEngine, !legacy)
        if (current instanceof Response) return current
        if (current.id !== id || current.engine !== engine || (current.session && current.session.metadata?.flavor !== flavor)) {
            return c.json({ success: false, error: 'Agent directory target changed' }, 409)
        }
        if ('error' in result) return rpcError(c, route, result.error, scope)
        const { raw } = result
        if (!legacy) {
            try {
                return c.json(projectAgentDirectory(scope, id, flavor, section, raw, current.session))
            } catch {
                // Never include schema diagnostics or provider data in the response/logs.
                return c.json({ code: 'agent_directory_invalid_response', error: 'Invalid agent directory response' }, 502)
            }
        }
        if (flavor === 'dsh' && !('success' in raw && raw.success === false)) return jsonWithWeakEtag(c, raw)
        return c.json(raw)
    }

    for (const route of routes) {
        app.get(`${base}/${route.flavor}-${suffix[route.section]}`, c => handle(c, route))
    }
    app.get(`${base}/agent-directory`, c => handle(c))
}
