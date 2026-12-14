import type { Context } from 'hono'
import { FOLLOW_SESSION_REDIRECTS_HEADER } from '@berry/protocol'
import type { Machine, Session, SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'

export function requireSyncEngine(
    c: Context<WebAppEnv>,
    getSyncEngine: () => SyncEngine | null
): SyncEngine | Response {
    const engine = getSyncEngine()
    if (!engine) {
        // The `code` is what a client can tell this apart by: "the hub is not connected to its CLI" is not "the hub
        // says no" and not "the feature is switched off", and a page that only had the sentence showed one for the
        // other (2026-12-11 audit, C3: a restart answered 503 here and was explained as `BERRY_SESSION_RESTART=off`).
        return c.json({ error: 'Not connected', code: 'hub_not_connected' }, 503)
    }
    return engine
}

export function requireSession(
    c: Context<WebAppEnv>,
    engine: SyncEngine,
    sessionId: string,
    options?: { requireActive?: boolean }
): { sessionId: string; session: Session } | Response {
    const namespace = c.get('namespace')
    // Only clients that rebind to the returned id opt into merged-id redirects.
    const followRedirects = c.req.header(FOLLOW_SESSION_REDIRECTS_HEADER) === '1'
    const access = engine.resolveSessionAccess(sessionId, namespace, { followRedirects })
    if (!access.ok) {
        const status = access.reason === 'access-denied' ? 403 : 404
        // `access_denied` is not "for the hub's owner only": the caller may use the route and may not use this row,
        // and a page that had only the status said the first for the second (2026-12-11 audit, C3).
        const code = access.reason === 'access-denied' ? 'access_denied' : 'session_not_found'
        const error = access.reason === 'access-denied' ? 'Session access denied' : 'Session not found'
        return c.json({ error, code }, status)
    }
    if (options?.requireActive && !access.session.active) {
        // `code` lets the web client discriminate the inactive-session 409 from
        // other 4xx without string-matching the human message (which is i18n'd
        // by the consumer and may change).  See web onError handler in
        // router.tsx which surfaces a Reopen affordance on this code.
        return c.json({ error: 'Session is inactive', code: 'session_inactive' }, 409)
    }
    return { sessionId: access.sessionId, session: access.session }
}

export function requireSessionFromParam(
    c: Context<WebAppEnv>,
    engine: SyncEngine,
    options?: { paramName?: string; requireActive?: boolean }
): { sessionId: string; session: Session } | Response {
    const paramName = options?.paramName ?? 'id'
    const sessionId = c.req.param(paramName) ?? ''
    const result = requireSession(c, engine, sessionId, { requireActive: options?.requireActive })
    if (result instanceof Response) {
        return result
    }
    return result
}

export function requireMachine(
    c: Context<WebAppEnv>,
    engine: SyncEngine,
    machineId: string
): Machine | Response {
    const namespace = c.get('namespace')
    const machine = engine.getMachine(machineId)
    if (!machine) {
        return c.json({ error: 'Machine not found' }, 404)
    }
    if (machine.namespace !== namespace) {
        return c.json({ error: 'Machine access denied' }, 403)
    }
    return machine
}
