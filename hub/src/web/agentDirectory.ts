import { markWithdrawal } from './unifiedUsage'
import { enrolled } from './apiRollout'
import { Hono } from 'hono'
import { z } from 'zod'
import {
    AgentFlavorSchema, getFlavorLabel, getPermissionModesForFlavor, hasActiveSteeringTurn,
    isSteeringSupportedForFlavor, isSteeringSupportedForSession, supportsEffort, supportsModelChange,
    usesEffortWithModelChange, usesModelReasoningEffort
} from '@berry/protocol'
import {
    AgentDirectorySchema, directoryFields, type AgentCapabilities, type AgentDirectory,
    type AgentDirectoryScope, type AgentDirectorySection
} from '@berry/protocol/agentDirectory'
import { readHubEnv } from '../config/environment'
import type { Session, SyncEngine } from '../sync/syncEngine'
import type { WebAppEnv } from './middleware/auth'
import { requireSessionFromParam, requireSyncEngine } from './routes/guards'

export function agentDirectoryEnabled(): boolean {
    return readHubEnv('BERRY_AGENT_DIRECTORY') === '1'
}

/** Shared with model and permission writes; active state is checked separately by the route guard. */
export function hasRemoteControl(session: Session): boolean {
    return !session.agentState?.controlledByUser || !!session.metadata?.capabilities?.concurrentClients
}
export function remoteModelRestriction(flavor: string, session: Session): string | null {
    if (hasRemoteControl(session)) return null
    return flavor === 'codex' ? 'Codex' : flavor === 'cursor' ? 'Cursor' : flavor === 'grok' ? 'Grok' : null
}
export function localPlanRestricted(flavor: string, mode: string, session: Session): boolean {
    return flavor === 'opencode' && mode === 'plan' && !hasRemoteControl(session)
}

export function describeAgent(flavor: string, session?: Session): AgentCapabilities {
    const active = session?.active ?? true
    const remote = !session || hasRemoteControl(session)
    const modelChange = active && supportsModelChange(flavor) && (!session || !remoteModelRestriction(flavor, session))
    const steer = active && remote && (session ? isSteeringSupportedForSession(session.metadata) : isSteeringSupportedForFlavor(flavor))
    return {
        label: getFlavorLabel(flavor), modelChange,
        permissionModes: getPermissionModesForFlavor(flavor).filter(mode => !session || !localPlanRestricted(flavor, mode, session)),
        effort: active && supportsEffort(flavor) && (remote || flavor !== 'grok'),
        reasoningEffort: active && remote && usesModelReasoningEffort(flavor),
        combinedEffort: modelChange && usesEffortWithModelChange(flavor), steer,
        ...(session ? { active, remote, activeSteer: steer && hasActiveSteeringTurn(session) } : {})
    }
}

const nativeResult = z.object({ success: z.boolean() }).passthrough()
const nativeRows = z.array(z.record(z.string(), z.unknown()))
export function projectAgentDirectory(
    scope: AgentDirectoryScope, id: string, flavor: string, section: AgentDirectorySection, raw: unknown, session?: Session
): AgentDirectory {
    const { success, ...meta } = nativeResult.parse(raw)
    const [list, value, name] = directoryFields(flavor, section)
    const hasItems = !!list && meta[list] !== undefined
    const items = list && hasItems ? nativeRows.parse(meta[list]).map(row => {
        const { [value]: id, [name]: label, ...extra } = row
        return { id, ...(label === undefined ? {} : { label }), extra }
    }) : []
    if (list) delete meta[list]
    return AgentDirectorySchema.parse({
        contract: 1, scope, id, flavor, section, capabilities: describeAgent(flavor, session), success, items, hasItems, meta
    })
}

/** A session may have no model-list RPC at all. Its profile never probes a machine. */
export function createAgentProfileRoutes(getEngine: () => SyncEngine | null): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()
    app.get('/sessions/:id/agent-profile', c => {
        c.header('Cache-Control', 'private, no-store')
        const engine = requireSyncEngine(c, getEngine)
        if (engine instanceof Response) return engine
        const access = requireSessionFromParam(c, engine)
        if (access instanceof Response) return access
        const { session, sessionId } = access
        if (sessionId !== c.req.param('id') || !engine.canReadTimeline(sessionId, c.get('namespace'))) {
            return c.json({ code: 'session_not_found', error: 'Session not found' }, 404)
        }
        if (!agentDirectoryEnabled() || !enrolled(c)) {
            markWithdrawal(c)
            return c.json({ code: 'agent_directory_unavailable', error: 'Directory disabled' }, 409)
        }
        const flavor = AgentFlavorSchema.safeParse(session.metadata?.flavor ?? 'claude')
        if (!flavor.success) return c.json({ code: 'unsupported_flavor', error: 'Unsupported agent' }, 400)
        return c.json({ contract: 1, sessionId, flavor: flavor.data, capabilities: describeAgent(flavor.data, session) })
    })
    return app
}
