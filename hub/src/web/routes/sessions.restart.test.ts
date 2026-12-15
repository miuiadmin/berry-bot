import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { SignJWT } from 'jose'
import type { Session, SyncEngine } from '../../sync/syncEngine'
import { SessionRestartRefused, type RestartSessionOutcome } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { createAuthMiddleware } from '../middleware/auth'
import { createSessionsRoutes } from './sessions'

const JWT_SECRET = new TextEncoder().encode('test-secret')

function createSession(overrides?: Partial<Session>): Session {
    return {
        id: 'session-1',
        namespace: 'default',
        seq: 1,
        createdAt: 1,
        updatedAt: 1,
        active: true,
        activeAt: 1,
        metadata: { path: '/tmp/project', host: 'localhost', flavor: 'claude', machineId: 'machine-1' },
        metadataVersion: 1,
        agentState: { controlledByUser: false, requests: {}, completedRequests: {} },
        agentStateVersion: 1,
        thinking: false,
        thinkingAt: 1,
        model: null,
        modelReasoningEffort: null,
        effort: null,
        serviceTier: null,
        permissionMode: 'default',
        collaborationMode: 'default',
        ...overrides
    } as Session
}

type RestartCall = { sessionId: string; namespace: string; opts: { includeBusy?: boolean; force?: boolean; permissionMode?: string } }

function createApp(opts?: {
    session?: Session
    sessionExists?: boolean
    namespace?: string
    restartSessionNow?: (sessionId: string, namespace: string, callOpts: { includeBusy?: boolean; force?: boolean; permissionMode?: string }) => Promise<RestartSessionOutcome>
    withAuth?: boolean
}) {
    const session = opts?.session ?? createSession()
    const sessionExists = opts?.sessionExists !== false
    const calls: RestartCall[] = []
    const restartSessionNow = opts?.restartSessionNow ?? (async () => {
        return { outcome: 'restarted' as const, ms: 12, beforeHostPid: 111, afterHostPid: 222 }
    })
    const engine = {
        resolveSessionAccess: () => sessionExists
            ? { ok: true, sessionId: session.id, session }
            : { ok: false, reason: 'not-found' },
        restartSessionNow: async (sessionId: string, namespace: string, callOpts: { includeBusy?: boolean; force?: boolean; permissionMode?: string }) => {
            calls.push({ sessionId, namespace, opts: callOpts })
            return await restartSessionNow(sessionId, namespace, callOpts)
        }
    } as unknown as SyncEngine

    const app = new Hono<WebAppEnv>()
    if (opts?.withAuth === true) {
        app.use('/api/*', createAuthMiddleware(JWT_SECRET))
    } else {
        app.use('*', async (c, next) => {
            c.set('namespace', opts?.namespace ?? 'default')
            await next()
        })
    }
    app.route('/api', createSessionsRoutes(() => engine, { isGithubPrAwarenessEnabled: () => true }))
    return { app, calls }
}

async function token(namespace = 'default'): Promise<string> {
    return await new SignJWT({ uid: 1, ns: namespace })
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuedAt()
        .setExpirationTime('1h')
        .sign(JWT_SECRET)
}

function restart(app: Hono<WebAppEnv>, sessionId: string, body?: unknown) {
    return app.request(`/api/sessions/${sessionId}/restart`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
    })
}

describe('POST /sessions/:id/restart', () => {
    it('answers 401 to a request with no token', async () => {
        const { app, calls } = createApp({ withAuth: true })
        const response = await restart(app, 'session-1')
        expect(response.status).toBe(401)
        expect(calls).toEqual([])
    })

    it('restarts the session named in the path and answers what came of it', async () => {
        const { app, calls } = createApp()
        const response = await restart(app, 'session-1', { includeBusy: true, permissionMode: 'acceptEdits' })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
            ok: true,
            outcome: 'restarted',
            ms: 12,
            beforeHostPid: 111,
            afterHostPid: 222
        })
        expect(calls).toEqual([{ sessionId: 'session-1', namespace: 'default', opts: { includeBusy: true, permissionMode: 'acceptEdits' } }])
        expect(response.headers.get('Cache-Control')).toBe('no-store')
    })

    it('carries the force word to the engine and the receipt back to the caller', async () => {
        // `force` is the double-confirmed word for cutting the busy markers of this one session; the receipt of a
        // forced restart says it was one and what it released, so a page can answer the confirmation it asked for.
        const { app, calls } = createApp({
            restartSessionNow: async () => ({
                outcome: 'restarted' as const,
                ms: 20,
                beforeHostPid: 111,
                afterHostPid: 222,
                forced: true as const,
                releasedBusy: ['thinking', 'session_job']
            })
        })

        const response = await restart(app, 'session-1', { force: true, includeBusy: false })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
            ok: true,
            outcome: 'restarted',
            ms: 20,
            beforeHostPid: 111,
            afterHostPid: 222,
            forced: true,
            releasedBusy: ['thinking', 'session_job']
        })
        // Both words given: each travels as its own — the engine takes force as the wider one.
        expect(calls).toEqual([{ sessionId: 'session-1', namespace: 'default', opts: { includeBusy: false, force: true } }])
    })

    it('accepts the force word on its own, and refuses a misspelt one as ever', async () => {
        const { app, calls } = createApp()
        const response = await restart(app, 'session-1', { force: true })

        expect(response.status).toBe(200)
        expect(calls).toEqual([{ sessionId: 'session-1', namespace: 'default', opts: { force: true } }])

        // The schema stays strict: a wrong-typed force is a 400, not a quiet default.
        const wrongType = await restart(app, 'session-1', { force: 'yes' })
        expect(wrongType.status).toBe(400)
        expect(calls).toHaveLength(1)
    })

    it('answers a gate the force word does not release with the status that gate has always had', async () => {
        // Force releases the busy markers; the identity gates, the stop fence and the machine gates hold — a forced
        // restart refused by one of them is the same refusal, with the echo that it was forced.
        const { app, calls } = createApp({
            restartSessionNow: async () => ({ outcome: 'skipped' as const, reason: 'not_runner_started', ms: 1, forced: true as const })
        })

        const response = await restart(app, 'session-1', { force: true })

        expect(response.status).toBe(409)
        expect(await response.json()).toMatchObject({ ok: false, outcome: 'skipped', reason: 'not_runner_started', forced: true })
        expect(calls).toEqual([{ sessionId: 'session-1', namespace: 'default', opts: { force: true } }])
    })

    it('answers 404 for a session that is not there', async () => {
        const { app, calls } = createApp({ sessionExists: false })
        const response = await restart(app, 'session-missing')
        expect(response.status).toBe(404)
        expect(calls).toEqual([])
    })

    it('answers 400 for a key it does not know, rather than restarting on a guess', async () => {
        const { app, calls } = createApp()
        const extra = await restart(app, 'session-1', { includeBusy: false, kill: true })
        expect(extra.status).toBe(400)
        const wrongType = await restart(app, 'session-1', { includeBusy: 'yes' })
        expect(wrongType.status).toBe(400)
        expect(calls).toEqual([])
    })

    it('answers a gate the caller can act on with a status, and never `ok` for a session it did not restart', async () => {
        // Four gates used to fall through to `200 {ok: true, outcome: 'skipped'}`: the status said the restart happened
        // and `ok` said so too, while the outcome said it did not (2026-12-11 audit, C7).
        const refused: Array<{ reason: string; status: number }> = [
            { reason: 'not_running', status: 409 },
            { reason: 'archived', status: 409 },
            { reason: 'no_machine', status: 409 },
            { reason: 'session_not_found', status: 404 }
        ]
        for (const { reason, status } of refused) {
            const { app } = createApp({
                restartSessionNow: async () => ({ outcome: 'skipped', reason, ms: 1 })
            })
            const response = await restart(app, 'session-1')
            expect(response.status).toBe(status)
            expect(await response.json()).toMatchObject({ ok: false, outcome: 'skipped', reason })
        }

        // A gate this build of the route has not learned yet is still not a restart: 200 says "answered", and `ok`
        // says what came of it, which is nothing.
        const { app } = createApp({
            restartSessionNow: async () => ({ outcome: 'skipped', reason: 'something_new', ms: 1 })
        })
        const response = await restart(app, 'session-1')
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: false, outcome: 'skipped', reason: 'something_new', ms: 1 })
    })

    it('takes the status of a gate that says come back later or not on this hub', async () => {
        const tooSoon = createApp({
            restartSessionNow: async () => {
                throw new SessionRestartRefused('restart_too_soon', 'restarted just now')
            }
        })
        const tooSoonResponse = await restart(tooSoon.app, 'session-1')
        expect(tooSoonResponse.status).toBe(429)
        expect(await tooSoonResponse.json()).toMatchObject({ ok: false, code: 'restart_too_soon' })

        const disabled = createApp({
            restartSessionNow: async () => {
                throw new SessionRestartRefused('restart_disabled', 'switched off')
            }
        })
        const disabledResponse = await restart(disabled.app, 'session-1')
        expect(disabledResponse.status).toBe(503)
        expect(await disabledResponse.json()).toMatchObject({ ok: false, code: 'restart_disabled' })
    })

    it('answers 503 when the session machine is not there to open it again', async () => {
        const { app } = createApp({
            restartSessionNow: async () => ({ outcome: 'skipped', reason: 'machine_offline', ms: 2 })
        })
        const response = await restart(app, 'session-1')
        expect(response.status).toBe(503)
        expect(await response.json()).toMatchObject({ ok: false, outcome: 'skipped', reason: 'machine_offline' })
    })

    it('answers 409 when a turn or a job of the session holds it', async () => {
        for (const reason of ['busy', 'busy_turn', 'session_job_running', 'opencode_rewind_pending']) {
            const { app } = createApp({
                restartSessionNow: async () => ({ outcome: 'skipped', reason, ms: 3 })
            })
            const response = await restart(app, 'session-1')
            expect(response.status).toBe(409)
            expect(await response.json()).toMatchObject({ ok: false, reason })
        }
    })

    it('answers 502 when the restart itself failed, with the code it failed on', async () => {
        const { app } = createApp({
            restartSessionNow: async () => ({
                outcome: 'failed',
                code: 'process_not_ended',
                reason: 'the machine did not confirm the end of the process',
                ms: 40
            })
        })
        const response = await restart(app, 'session-1')
        expect(response.status).toBe(502)
        expect(await response.json()).toEqual({
            ok: false,
            outcome: 'failed',
            code: 'process_not_ended',
            reason: 'the machine did not confirm the end of the process',
            ms: 40
        })
        expect(response.headers.get('Cache-Control')).toBe('no-store')
    })

    it('answers 400 for a permission mode the session\'s flavor does not have', async () => {
        // The body's shape alone let a restart open a session in a mode its flavor does not have, while `POST /resume`
        // refuses the same thing (2026-12-11 audit).
        const { app, calls } = createApp({ session: createSession({ metadata: { path: '/tmp/project', host: 'localhost', flavor: 'claude', machineId: 'machine-1' } }) })
        const response = await restart(app, 'session-1', { permissionMode: 'yolo' })
        expect(response.status).toBe(400)
        expect(await response.json()).toMatchObject({ code: 'invalid_permission_mode' })
        expect(calls).toEqual([])
    })

    it('answers the reason a restart was left alone with a status the caller can act on', async () => {
        // A skipped restart used to read as 200 `ok: true` for every reason the map did not know — including the one
        // that says the hub may not end this process at all (2026-12-11 audit).
        for (const reason of ['permission_needed', 'not_dsh', 'not_runner_started', 'shared_process', 'pty', 'no_resume_target']) {
            const { app } = createApp({
                restartSessionNow: async () => ({ outcome: 'skipped', reason, ms: 1 })
            })
            const response = await restart(app, 'session-1')
            expect(response.status).toBe(409)
            expect(await response.json()).toMatchObject({ ok: false, outcome: 'skipped', reason })
        }
    })

    it('keeps the namespace of the caller and not of the path', async () => {
        const { app, calls } = createApp({ namespace: 'team-a' })
        const response = await restart(app, 'session-1')
        expect(response.status).toBe(200)
        expect(calls[0]?.namespace).toBe('team-a')
    })

    it('carries an owner token through to a running hub', async () => {
        const { app } = createApp({ withAuth: true })
        const response = await app.request('/api/sessions/session-1/restart', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${await token()}` },
            body: JSON.stringify({})
        })
        expect(response.status).toBe(200)
    })
})