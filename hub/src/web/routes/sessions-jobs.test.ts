import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { Hono } from 'hono'
import { ATTACHED_JOB_STALE_MS, type AttachedJob, type AttachedJobPatch, type AttachedJobUpsert } from '@berry/protocol'
import { Store } from '../../store'
import { RpcRegistry } from '../../socket/rpcRegistry'
import type { SessionCache } from '../../sync/sessionCache'
import { SyncEngine, type Session } from '../../sync/syncEngine'
import { HUB_CLOCK_HEADER } from '../listJobState'
import type { WebAppEnv } from '../middleware/auth'
import { SessionDeleteConflict, SESSION_DELETE_CONFLICT_MESSAGES } from '../../sync/sessionDeleteConflict'
import { createSessionsRoutes } from './sessions'

function createSession(overrides?: Partial<Session>): Session {
    return {
        id: '11111111-1111-1111-1111-111111111111',
        namespace: 'default',
        seq: 1,
        createdAt: 1,
        updatedAt: 1,
        active: false,
        activeAt: 1,
        metadata: { path: '/music', host: 'local', name: 'Lidarr' },
        metadataVersion: 1,
        agentState: null,
        agentStateVersion: 0,
        thinking: false,
        thinkingAt: 0,
        model: null,
        modelReasoningEffort: null,
        effort: null,
        serviceTier: null,
        ...overrides
    }
}

describe('session-attached jobs routes (tiann/hapi#1404)', () => {
    it('lists attachedJob on GET /sessions for inactive session', async () => {
        const session = createSession()
        const jobs = new Map<string, AttachedJob>()

        const engine = {
            resolveSessionAccess: () => ({ ok: true as const, sessionId: session.id, session }),
            resolveAttachedJobSessionId: (id: string) => id,
            resolveAttachedJobKey: (_requested: string, _owner: string, jobKey: string) => jobKey,
            resolveAttachedJobKeyForUpsert: (
                _requested: string,
                _owner: string,
                jobKey: string,
                _ns: string,
                _runId: string | undefined
            ) => jobKey,
            getSessionsByNamespace: () => [session],
            getFutureScheduledMessageCounts: () => new Map(),
            getNextScheduledAtBySessionIds: () => new Map(),
            getSessionTaskSummaries: () => new Map(),
            getPromptWait: () => undefined,
            getPrimaryAttachedJobsBySessionIds: (ids: string[]) => {
                const map = new Map<string, AttachedJob>()
                const primary = [...jobs.values()].find((j) => j.status === 'running')
                if (primary) {
                    for (const id of ids) map.set(id, primary)
                }
                return map
            },
            getPrimaryAttachedJob: () => [...jobs.values()].find((j) => j.status === 'running') ?? null,
            allocateAttachedJobVersion: (() => {
                let n = 0
                return () => {
                    n += 1
                    return Date.now() + n
                }
            })(),
            listSessionJobs: () => [...jobs.values()],
            upsertSessionJob: (_sid: string, key: string, body: AttachedJobUpsert) => {
                const now = Date.now()
                const job: AttachedJob = {
                    key,
                    label: body.label,
                    status: body.status ?? 'running',
                    ...(body.done !== undefined ? { done: body.done } : {}),
                    ...(body.total !== undefined ? { total: body.total } : {}),
                    ...(body.remaining !== undefined ? { remaining: body.remaining } : {}),
                    ...(body.unit !== undefined ? { unit: body.unit } : {}),
                    ...(body.detail !== undefined ? { detail: body.detail } : {}),
                    ...(body.runId !== undefined ? { runId: body.runId } : {}),
                    heartbeatAt: now,
                    startedAt: body.startedAt ?? now,
                    updatedAt: now
                }
                jobs.set(key, job)
                return { outcome: 'upserted' as const, job }
            },
            patchSessionJob: (_sid: string, key: string, patch: AttachedJobPatch) => {
                const existing = jobs.get(key)
                if (!existing) return { outcome: 'not-found' as const }
                if (
                    patch.expectedRunId !== undefined
                    && existing.runId !== patch.expectedRunId
                ) {
                    return { outcome: 'run-mismatch' as const }
                }
                const next: AttachedJob = {
                    ...existing,
                    ...(patch.label !== undefined ? { label: patch.label } : {}),
                    ...(patch.status !== undefined ? { status: patch.status } : {}),
                    ...(patch.done !== undefined && patch.done !== null ? { done: patch.done } : {}),
                    ...(patch.remaining !== undefined && patch.remaining !== null
                        ? { remaining: patch.remaining }
                        : {}),
                    heartbeatAt: Date.now(),
                    updatedAt: Date.now()
                }
                jobs.set(key, next)
                return { outcome: 'patched' as const, job: next }
            },
            deleteSessionJob: (
                _sid: string,
                key: string,
                expectedRunId?: string
            ) => {
                const existing = jobs.get(key)
                if (!existing) return { outcome: 'not-found' as const }
                if (
                    expectedRunId !== undefined
                    && existing.runId !== expectedRunId
                ) {
                    return { outcome: 'run-mismatch' as const }
                }
                jobs.delete(key)
                // The engine hands the route the row it removed: the audit line names
                // what it was (`state=live|stale`), not just that something went.
                return { outcome: 'deleted' as const, job: existing }
            }
        } as unknown as SyncEngine

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createSessionsRoutes(() => engine))

        const put = await app.request(
            `http://localhost/api/sessions/${session.id}/jobs/beets`,
            {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    label: 'beets import',
                    remaining: 120,
                    unit: 'tracks',
                    runId: 'run-a'
                })
            }
        )
        expect(put.status).toBe(200)

        const listedWithRun = await app.request(`http://localhost/api/sessions/${session.id}/jobs`)
        expect(listedWithRun.status).toBe(200)
        const listedBody = await listedWithRun.json() as {
            jobs: AttachedJob[]
            primary: AttachedJob | null
        }
        expect(listedBody.jobs[0]?.runId).toBe('run-a')
        expect(listedBody.primary?.runId).toBe('run-a')

        const res = await app.request('http://localhost/api/sessions')
        expect(res.status).toBe(200)
        const body = await res.json() as {
            sessions: Array<{ active: boolean; attachedJob: AttachedJob | null }>
        }
        expect(body.sessions[0]!.active).toBe(false)
        expect(body.sessions[0]!.attachedJob?.key).toBe('beets')
        expect(body.sessions[0]!.attachedJob?.remaining).toBe(120)

        const path = `http://localhost/api/sessions/${session.id}/jobs/beets/clear-stale`
        const clear = (data: object) => app.request(path, { method: 'POST', body: JSON.stringify(data) })
        const { startedAt, heartbeatAt, runId } = jobs.get('beets')!
        expect((await clear({ startedAt, heartbeatAt, runId })).status).toBe(409) // fresh
        jobs.set('beets', { ...jobs.get('beets')!, heartbeatAt: 1 })
        expect((await clear({ startedAt, heartbeatAt, runId })).status).toBe(409) // heartbeat changed
        expect((await clear({ startedAt, heartbeatAt: 1, runId: 'previous' })).status).toBe(409)
        expect((await clear({ startedAt, heartbeatAt: 1, runId })).status).toBe(200)
        expect(jobs.size).toBe(0)
        jobs.set('beets', listedBody.jobs[0]!)

        const staleDel = await app.request(
            `http://localhost/api/sessions/${session.id}/jobs/beets?expectedRunId=run-stale`,
            { method: 'DELETE' }
        )
        expect(staleDel.status).toBe(409)

        const del = await app.request(
            `http://localhost/api/sessions/${session.id}/jobs/beets?expectedRunId=run-a`,
            { method: 'DELETE' }
        )
        expect(del.status).toBe(200)
        const list = await app.request(`http://localhost/api/sessions/${session.id}/jobs`)
        const listed = await list.json() as { jobs: AttachedJob[]; primary: AttachedJob | null }
        expect(listed.jobs).toEqual([])
        expect(listed.primary).toBeNull()
    })

    it('includes attachedJob on content-search session summaries', async () => {
        const session = createSession({ active: false })
        const job: AttachedJob = {
            key: 'beets',
            label: 'beets import',
            status: 'running',
            remaining: 42,
            unit: 'tracks',
            heartbeatAt: 1,
            startedAt: 1,
            updatedAt: 1
        }
        const engine = {
            getSessionsByNamespace: () => [session],
            getFutureScheduledMessageCounts: () => new Map([[session.id, 0]]),
            getNextScheduledAtBySessionIds: () => new Map([[session.id, null]]),
            getSessionTaskSummaries: () => new Map(),
            getPromptWait: () => undefined,
            getPrimaryAttachedJobsBySessionIds: (ids: string[]) => {
                const map = new Map<string, AttachedJob>()
                for (const id of ids) map.set(id, job)
                return map
            },
            allocateAttachedJobVersion: () => 77,
            hasPotentiallyIncompleteSessionContent: () => false,
            searchSessionContent: () => [{
                sessionId: session.id,
                messageId: 'message-1',
                role: 'assistant' as const,
                seq: 1,
                createdAt: 1,
                snippet: 'needle',
                truncated: false
            }]
        } as unknown as SyncEngine

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createSessionsRoutes(() => engine))

        const res = await app.request('/api/sessions/content-search?query=needle')
        expect(res.status).toBe(200)
        const body = await res.json() as {
            results: Array<{ session: { attachedJob: AttachedJob | null; attachedJobUpdatedAt: number } }>
        }
        expect(body.results[0]!.session.attachedJob?.key).toBe('beets')
        expect(body.results[0]!.session.attachedJob?.remaining).toBe(42)
        expect(body.results[0]!.session.attachedJobUpdatedAt).toBe(77)
    })

    it('follows jobsAccepted redirect when the pre-merge session id 404s', async () => {
        const owner = createSession({ id: '22222222-2222-2222-2222-222222222222' })
        const deletedId = '11111111-1111-1111-1111-111111111111'
        const jobs = new Map<string, AttachedJob>()
        jobs.set('beets', {
            key: 'beets',
            label: 'beets import',
            status: 'running',
            remaining: 3,
            heartbeatAt: 1,
            startedAt: 1,
            updatedAt: 1
        })

        const engine = {
            resolveSessionAccess: (id: string) => {
                if (id === owner.id) {
                    return { ok: true as const, sessionId: owner.id, session: owner }
                }
                return { ok: false as const, reason: 'not-found' as const }
            },
            resolveAttachedJobSessionId: (id: string) => (id === deletedId ? owner.id : id),
            resolveAttachedJobKey: (_requested: string, _owner: string, jobKey: string) => jobKey,
            resolveAttachedJobKeyForUpsert: (
                _requested: string,
                _owner: string,
                jobKey: string
            ) => jobKey,
            listSessionJobs: (sid: string) => (sid === owner.id ? [...jobs.values()] : []),
            getPrimaryAttachedJob: (sid: string) => (sid === owner.id ? jobs.get('beets')! : null),
            upsertSessionJob: () => ({ outcome: 'session-not-found' as const }),
            patchSessionJob: () => ({ outcome: 'not-found' as const }),
            deleteSessionJob: () => ({ outcome: 'not-found' as const })
        } as unknown as SyncEngine

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createSessionsRoutes(() => engine))

        const res = await app.request(`http://localhost/api/sessions/${deletedId}/jobs`)
        expect(res.status).toBe(200)
        const body = await res.json() as { primary: AttachedJob | null }
        expect(body.primary?.key).toBe('beets')
    })

    it('rejects invalid jobKey and invalid upsert body with 400', async () => {
        const session = createSession()
        const engine = {
            resolveSessionAccess: () => ({ ok: true as const, sessionId: session.id, session }),
            resolveAttachedJobSessionId: (id: string) => id,
            resolveAttachedJobKey: (_requested: string, _owner: string, jobKey: string) => jobKey,
            resolveAttachedJobKeyForUpsert: (
                _requested: string,
                _owner: string,
                jobKey: string
            ) => jobKey,
            listSessionJobs: () => [],
            getPrimaryAttachedJob: () => null,
            upsertSessionJob: () => ({ outcome: 'session-not-found' as const }),
            patchSessionJob: () => ({ outcome: 'not-found' as const }),
            deleteSessionJob: () => ({ outcome: 'not-found' as const })
        } as unknown as SyncEngine

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createSessionsRoutes(() => engine))

        const badKey = await app.request(
            `http://localhost/api/sessions/${session.id}/jobs/bad key!`,
            {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ label: 'x' })
            }
        )
        expect(badKey.status).toBe(400)

        const badBody = await app.request(
            `http://localhost/api/sessions/${session.id}/jobs/ok-key`,
            {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ remaining: 1 })
            }
        )
        expect(badBody.status).toBe(400)

        // Client must not supply heartbeatAt — hub stamps receipt time.
        const clientHeartbeat = await app.request(
            `http://localhost/api/sessions/${session.id}/jobs/ok-key`,
            {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    label: 'x',
                    heartbeatAt: 9_999_999_999_999
                })
            }
        )
        expect(clientHeartbeat.status).toBe(400)
    })

    /**
     * The route asks the same question the data layer refuses on
     * (`sessionCache.deleteSession` → `getPrimaryLiveRunning`), so the two cannot
     * disagree: a live meter keeps the record, a `running` row whose supervisor
     * stopped reporting does not (2026-12-11 audit, I-8).
     */
    describe('DELETE /sessions/:id', () => {
        function appFor(options: {
            job: AttachedJob | null
            onDelete?: () => void
            deleteError?: string | Error
        }) {
            const session = createSession({ active: false })
            let deleted = false
            const engine = {
                resolveSessionAccess: () => ({ ok: true as const, sessionId: session.id, session }),
                // The live read: the route must not ask the raw row, whose zombie
                // `running` heartbeat the delete then ignores.
                getPrimaryLiveAttachedJob: () => options.job,
                getPrimaryAttachedJob: () => {
                    throw new Error('the route asked for the raw row, not the live one')
                },
                deleteSession: async () => {
                    deleted = true
                    options.onDelete?.()
                    if (options.deleteError instanceof Error) throw options.deleteError
                    if (options.deleteError !== undefined) throw new Error(options.deleteError)
                }
            } as unknown as SyncEngine

            const app = new Hono<WebAppEnv>()
            app.use('*', async (c, next) => {
                c.set('namespace', 'default')
                await next()
            })
            app.route('/api', createSessionsRoutes(() => engine))
            return { app, session, deleted: () => deleted }
        }

        it('refuses while a live job is running, and offers no leftover to clear', async () => {
            const liveJob: AttachedJob = {
                key: 'beets',
                label: 'beets import',
                status: 'running',
                // Reporting now: not a zombie, so the meter is real work.
                heartbeatAt: Date.now(),
                startedAt: 1,
                updatedAt: 1
            }
            const { app, session, deleted } = appFor({ job: liveJob })
            const res = await app.request(`http://localhost/api/sessions/${session.id}`, { method: 'DELETE' })
            expect(res.status).toBe(409)
            expect(deleted()).toBe(false)
            const body = await res.json() as { code: string; error: string; job: AttachedJob }
            expect(body.code).toBe('attached_job_running')
            expect(body.error).toMatch(/attached job is running/i)
            // The shape web and Android parse: `code` + the job that got in the way.
            expect(body.job).toEqual(liveJob)
            // No `canClearStale`: a job that got in the way here is live, so there is no
            // zombie meter to clear and the field could only ever have said `false`
            // (2026-12-11 audit, B). "Is there a leftover?" is `GET /jobs`'s `primaryState`.
            expect(body).not.toHaveProperty('canClearStale')
        })

        it('deletes over a zombie row: a `running` heartbeat that stopped is not work', async () => {
            // The layer below deletes this session (`getPrimaryLiveRunning` is empty), so a
            // route that refused here would promise a 409 the data layer contradicts.
            const { app, session, deleted } = appFor({
                job: null,
                onDelete: () => {}
            })
            const res = await app.request(`http://localhost/api/sessions/${session.id}`, { method: 'DELETE' })
            expect(res.status).toBe(200)
            expect(await res.json()).toEqual({ ok: true })
            expect(deleted()).toBe(true)
        })

        it('answers the race the read cannot close with the guard\'s own body', async () => {
            const session = createSession({ active: false })
            const lateJob: AttachedJob = {
                key: 'beets',
                label: 'beets import',
                status: 'running',
                heartbeatAt: Date.now(),
                startedAt: 1,
                updatedAt: 1
            }
            // Nothing live at the read, a live one by the time the delete ran.
            let reads = 0
            const engine = {
                resolveSessionAccess: () => ({ ok: true as const, sessionId: session.id, session }),
                getPrimaryLiveAttachedJob: () => (reads++ === 0 ? null : lateJob),
                deleteSession: async () => {
                    throw new Error('Cannot delete a session while an attached job is running. Complete or clear it first.')
                }
            } as unknown as SyncEngine
            const raced = new Hono<WebAppEnv>()
            raced.use('*', async (c, next) => {
                c.set('namespace', 'default')
                await next()
            })
            raced.route('/api', createSessionsRoutes(() => engine))
            const res = await raced.request(`http://localhost/api/sessions/${session.id}`, { method: 'DELETE' })
            expect(res.status).toBe(409)
            const body = await res.json() as { code: string; job: AttachedJob }
            expect(body.code).toBe('attached_job_running')
            expect(body.job).toEqual(lateJob)
            // Both sides of the guard answer one shape — the one without `canClearStale`.
            expect(body).not.toHaveProperty('canClearStale')
        })

        /**
         * A 409 has to carry a `code`: the clients classify refusals by it (web
         * `parseErrorCode`, iOS `machineCode`, Android `parseErrorCode`). A 409 whose
         * only content is a sentence lands as "uncategorised", and a word out of that
         * sentence ("active") must never be read back as the code — the attached-job
         * sentence is a different refusal from the active one, and the catch used to
         * answer it without any code at all (2026-12-12 audit).
         */
        it('answers an active race with code session_active, not a code-less 409', async () => {
            // active was false when the route read it; it was true by the time the
            // data layer looked — the one race the read above cannot close.
            const conflict = new SessionDeleteConflict(
                'session_active',
                SESSION_DELETE_CONFLICT_MESSAGES.session_active
            )
            const { app, session, deleted } = appFor({ job: null, deleteError: conflict })
            const res = await app.request(`http://localhost/api/sessions/${session.id}`, { method: 'DELETE' })
            expect(res.status).toBe(409)
            expect(deleted()).toBe(true)
            const body = await res.json() as { code: string; error: string }
            expect(body.code).toBe('session_active')
            expect(body.error).toBe(SESSION_DELETE_CONFLICT_MESSAGES.session_active)
            // The active refusal has no meter to name, and never offers a leftover to clear.
            expect(body).not.toHaveProperty('job')
            expect(body).not.toHaveProperty('canClearStale')
        })

        it('answers an attached-job race with code attached_job_running and the job', async () => {
            const lateJob: AttachedJob = {
                key: 'beets',
                label: 'beets import',
                status: 'running',
                heartbeatAt: Date.now(),
                startedAt: 1,
                updatedAt: 1
            }
            const conflict = new SessionDeleteConflict(
                'attached_job_running',
                SESSION_DELETE_CONFLICT_MESSAGES.attached_job_running
            )
            // The route's own read found nothing live; the data layer did. Drive the
            // race through an engine whose read is empty and whose delete throws the
            // typed conflict the cache throws.
            const session = createSession({ active: false })
            const raced = new Hono<WebAppEnv>()
            raced.use('*', async (c, next) => {
                c.set('namespace', 'default')
                await next()
            })
            let reads = 0
            const engine = {
                resolveSessionAccess: () => ({ ok: true as const, sessionId: session.id, session }),
                getPrimaryLiveAttachedJob: () => (reads++ === 0 ? null : lateJob),
                deleteSession: async () => {
                    throw conflict
                }
            } as unknown as SyncEngine
            raced.route('/api', createSessionsRoutes(() => engine))
            const res = await raced.request(`http://localhost/api/sessions/${session.id}`, { method: 'DELETE' })
            expect(res.status).toBe(409)
            const body = await res.json() as { code: string; error: string; job: AttachedJob }
            expect(body.code).toBe('attached_job_running')
            expect(body.error).toBe(SESSION_DELETE_CONFLICT_MESSAGES.attached_job_running)
            expect(body.job).toEqual(lateJob)
            expect(body).not.toHaveProperty('canClearStale')
        })

        it('still answers a code for a plain-Error engine, matching the sentence head not a substring', async () => {
            // Engines that are not the cache throw plain Errors; the answer still has
            // to carry a code, and "active" inside the attached-job sentence must not
            // be the one that wins.
            const { app, session } = appFor({
                job: null,
                deleteError: 'Cannot delete a session while an attached job is running. Complete or clear it first.'
            })
            const res = await app.request(`http://localhost/api/sessions/${session.id}`, { method: 'DELETE' })
            expect(res.status).toBe(409)
            const body = await res.json() as { code: string; error: string }
            expect(body.code).toBe('attached_job_running')
            expect(body.error).toMatch(/attached job is running/i)
        })

        it('still answers a code for a plain-Error active refusal', async () => {
            const { app, session } = appFor({ job: null, deleteError: 'Cannot delete active session. Archive it first.' })
            const res = await app.request(`http://localhost/api/sessions/${session.id}`, { method: 'DELETE' })
            expect(res.status).toBe(409)
            const body = await res.json() as { code: string }
            expect(body.code).toBe('session_active')
        })

        it.each([
            ['history_action_in_flight', SESSION_DELETE_CONFLICT_MESSAGES.history_action_in_flight],
            ['archived_fork_pending', SESSION_DELETE_CONFLICT_MESSAGES.archived_fork_pending],
            ['codex_resume_pending', SESSION_DELETE_CONFLICT_MESSAGES.codex_resume_pending]
        ] as const)('answers a typed %s conflict as 409 {code,error}', async (code, message) => {
            const conflict = new SessionDeleteConflict(code, message)
            const { app, session } = appFor({ job: null, deleteError: conflict })
            const res = await app.request(`http://localhost/api/sessions/${session.id}`, { method: 'DELETE' })
            expect(res.status).toBe(409)
            const body = await res.json() as { code: string; error: string }
            expect(body).toEqual({ code, error: message })
        })

        it('maps the legacy codex resume refusal sentence to codex_resume_pending', async () => {
            const message = 'Codex resume startup is unconfirmed; archive to confirm termination before deleting'
            const { app, session } = appFor({ job: null, deleteError: message })
            const res = await app.request(`http://localhost/api/sessions/${session.id}`, { method: 'DELETE' })
            expect(res.status).toBe(409)
            const body = await res.json() as { code: string; error: string }
            expect(body).toEqual({ code: 'codex_resume_pending', error: message })
        })

        it('keeps an unrelated failure a 500', async () => {
            const { app, session } = appFor({ job: null, deleteError: 'database is locked' })
            const res = await app.request(`http://localhost/api/sessions/${session.id}`, { method: 'DELETE' })
            expect(res.status).toBe(500)
            expect(await res.json()).toEqual({ error: 'database is locked' })
        })
    })
})

/**
 * `primary` is a display projection: the earliest-started `running` row, which
 * may be a zombie whose supervisor stopped reporting. `primaryState` is the
 * same fact stated instead of left to be inferred from `status` — a page or a
 * script must not have to read a timestamp and a 15-minute constant to know
 * whether the session is busy (2026-12-11 audit).
 *
 * Additive on purpose: the `jobs`/`primary` shape is untouched, so clients that
 * only know those two read exactly what they read before.
 */
describe('GET /sessions/:id/jobs primaryState', () => {
    function appFor(primary: AttachedJob | null) {
        const session = createSession()
        const jobs = primary === null ? [] : [primary]
        const engine = {
            resolveSessionAccess: () => ({ ok: true as const, sessionId: session.id, session }),
            resolveAttachedJobSessionId: (id: string) => id,
            listSessionJobs: () => jobs,
            getPrimaryAttachedJob: () => primary
        } as unknown as SyncEngine
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createSessionsRoutes(() => engine))
        return { app, session }
    }

    async function read(app: Hono<WebAppEnv>, sessionId: string) {
        const res = await app.request(`http://localhost/api/sessions/${sessionId}/jobs`)
        expect(res.status).toBe(200)
        return await res.json() as {
            jobs: AttachedJob[]
            primary: AttachedJob | null
            primaryState: string
            serverTime: number
        }
    }

    it('says `live` for a row whose heartbeat is inside ATTACHED_JOB_STALE_MS', async () => {
        const job: AttachedJob = {
            key: 'beets', label: 'beets import', status: 'running',
            heartbeatAt: Date.now() - 60_000, startedAt: 1, updatedAt: 1
        }
        const { app, session } = appFor(job)
        const body = await read(app, session.id)
        expect(body.primaryState).toBe('live')
        // The raw projection is untouched: old readers still see the row.
        expect(body.primary).toEqual(job)
        expect(body.jobs).toEqual([job])
    })

    it('says `stale` for a running record whose supervisor stopped reporting', async () => {
        const job: AttachedJob = {
            key: 'r11s', label: 'R11s VM', status: 'running',
            heartbeatAt: Date.now() - ATTACHED_JOB_STALE_MS - 60_000, startedAt: 1, updatedAt: 1
        }
        const { app, session } = appFor(job)
        const body = await read(app, session.id)
        expect(body.primaryState).toBe('stale')
        // Still the same row: `primary` is display, and the record is still shown.
        expect(body.primary).toEqual(job)
        expect(body.jobs).toEqual([job])
    })

    it('says `none` when no job runs, and still answers the two fields old clients read', async () => {
        const { app, session } = appFor(null)
        const body = await read(app, session.id)
        expect(body.primaryState).toBe('none')
        expect(body.primary).toBeNull()
        expect(body.jobs).toEqual([])
    })

    it('counts a reporting sibling as live even when the projected primary row is old', async () => {
        // The list projection carries the newest heartbeat across running jobs;
        // a session with one reporting job is busy whatever the primary row says.
        const job: AttachedJob = {
            key: 'beets', label: 'beets import', status: 'running',
            heartbeatAt: 1, latestRunningHeartbeatAt: Date.now(), startedAt: 1, updatedAt: 1
        }
        const { app, session } = appFor(job)
        expect((await read(app, session.id)).primaryState).toBe('live')
    })

    /**
     * `serverTime` is the clock the client must age `primary.heartbeatAt`
     * against: the verdict is measured on the hub, and a laptop a few minutes
     * off would otherwise reach a different one from the same numbers
     * (2026-12-11 audit, C).
     *
     * The assertion is the self-consistency, not a recomputation: a body whose
     * `serverTime` does not place `primary.heartbeatAt` on the side of
     * `ATTACHED_JOB_STALE_MS` that its own `primaryState` claims is a body that
     * lies to every client that trusts the clock. Tolerance covers the round trip
     * between the hub computing the state and reading `Date.now()`.
     */
    it('sends a hub clock that agrees with the primaryState it computed', async () => {
        const TOLERANCE_MS = 60_000
        const cases: Array<{ job: AttachedJob; expected: string }> = [
            {
                job: {
                    key: 'beets', label: 'beets import', status: 'running',
                    heartbeatAt: Date.now() - 60_000, startedAt: 1, updatedAt: 1
                },
                expected: 'live',
            },
            {
                job: {
                    key: 'r11s', label: 'R11s VM', status: 'running',
                    heartbeatAt: Date.now() - ATTACHED_JOB_STALE_MS - 60_000, startedAt: 1, updatedAt: 1
                },
                expected: 'stale',
            },
        ]

        for (const { job, expected } of cases) {
            const { app, session } = appFor(job)
            const body = await read(app, session.id)
            expect(body.primaryState).toBe(expected)
            expect(typeof body.serverTime).toBe('number')
            expect(Number.isFinite(body.serverTime)).toBe(true)

            const age = body.serverTime - job.heartbeatAt
            if (expected === 'live') {
                expect(age).toBeLessThanOrEqual(ATTACHED_JOB_STALE_MS + TOLERANCE_MS)
            } else {
                expect(age).toBeGreaterThan(ATTACHED_JOB_STALE_MS - TOLERANCE_MS)
            }
        }
    })

    it('sends a hub clock even when there is no row to age', async () => {
        // `none` still carries the clock: a client with a cached row (or an
        // in-flight patch) must be able to age it without inventing a time.
        const { app, session } = appFor(null)
        const body = await read(app, session.id)
        expect(body.primaryState).toBe('none')
        expect(typeof body.serverTime).toBe('number')
        expect(Math.abs(Date.now() - body.serverTime)).toBeLessThan(60_000)
    })

    /**
     * The boundary to the millisecond — and why the verdict and the clock beside
     * it have to be *one* clock read (2026-12-12 audit, C).
     *
     * `isAttachedJobStale` compares with `>`, so a heartbeat exactly
     * `ATTACHED_JOB_STALE_MS` back is still `live` and one millisecond further
     * is a record. The response therefore has exactly one value of
     * `serverTime` that is consistent with the `primaryState` it reports, and a
     * route that reads the clock twice can hand back the other one: the verdict
     * computed on instant T, the body's `serverTime` at T+1, and the caller —
     * which ages the row with `serverTime`, the only clock it is told to trust —
     * recomputing `stale` from a body that just said `live`. The stub below
     * advances 1 ms per read, so the second read is not hypothetical: it is
     * exactly what such an answer would carry.
     */
    it('reads the hub clock once, so the verdict and the clock that ages it are the same instant', async () => {
        const cases: Array<{ offset: number; expected: string }> = [
            // Exactly the window: `>` keeps it live, and the body must say so.
            { offset: 0, expected: 'live' },
            // One millisecond past it: the first instant the row is a record.
            { offset: 1, expected: 'stale' }
        ]

        for (const { offset, expected } of cases) {
            const base = 1_700_000_000_000
            const job: AttachedJob = {
                key: 'beets', label: 'beets import', status: 'running',
                heartbeatAt: base - ATTACHED_JOB_STALE_MS - offset, startedAt: 1, updatedAt: 1
            }
            let reads = 0
            const clock = spyOn(Date, 'now').mockImplementation(() => base + reads++)
            try {
                const { app, session } = appFor(job)
                const res = await app.request(`http://localhost/api/sessions/${session.id}/jobs`)
                expect(res.status).toBe(200)
                const body = await res.json() as { primaryState: string; serverTime: number }

                expect(body.primaryState).toBe(expected)
                // Foot to foot, not within a tolerance: the clock in the body
                // places the heartbeat on the side of the window the verdict
                // claims, and it is the *only* clock this answer carries, so the
                // caller that ages the row and the route that judged it cannot
                // end up on two clocks. One read is all this answer gets.
                expect(reads).toBe(1)
                expect(body.serverTime).toBe(base)
                expect(body.serverTime - job.heartbeatAt).toBe(ATTACHED_JOB_STALE_MS + offset)
                // No clock header here (2026-12-12, B): this route answers no
                // validator, so there is no `304` that would need the instant in
                // a header, and the body's `serverTime` is the one spelling of it.
                // A second spelling nobody reads is a second thing to keep in
                // sync — asserted absent so it cannot quietly come back.
                expect(res.headers.get(HUB_CLOCK_HEADER)).toBeNull()
                // What replaces the validator's "never served blind" promise.
                expect(res.headers.get('Cache-Control')).toBe('no-store')
            } finally {
                clock.mockRestore()
            }
        }
    })
})

/**
 * Before v29.248 the client's `clearRunningAttachedJobs` deleted every `running`
 * meter unconditionally, and the route let it: the session `DELETE` used to
 * refuse zombie rows, so the meters the flow met were the ones it could not get
 * past anyway. Now the session delete goes over a zombie, so the client walks to
 * this route holding meters that are genuinely alive — and this route has to
 * answer for the record of work in progress it would otherwise erase
 * (2026-12-11 audit, I-A).
 *
 * These run against the real engine and the real store: the question under test
 * is which rows the hub actually removes, and a stub would only restate the
 * route's own opinion.
 */
describe('DELETE /sessions/:id/jobs/:key and the meters it must not erase', () => {
    const SESSION_ID = '33333333-3333-4333-8333-333333333333'
    const USER_ID = 42

    let open: Array<{ engine: SyncEngine; store: Store }> = []

    afterEach(() => {
        for (const { engine, store } of open) {
            engine.stop()
            store.close()
        }
        open = []
    })

    function setup(): { store: Store; app: Hono<WebAppEnv>; audit: string[]; restore: () => void } {
        const store = new Store(':memory:')
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        const cache = (engine as unknown as { sessionCache: SessionCache }).sessionCache
        cache.getOrCreateSession(
            'watch', { path: '/music', host: 'local', flavor: 'codex' }, null, 'default', undefined, undefined, undefined, SESSION_ID
        )
        open.push({ engine, store })

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('userId', USER_ID)
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createSessionsRoutes(() => engine))

        const audit: string[] = []
        const info = spyOn(console, 'info').mockImplementation((line: unknown) => { audit.push(String(line)) })
        return { store, app, audit, restore: () => info.mockRestore() }
    }

    function put(app: Hono<WebAppEnv>, key: string, body: object) {
        return app.request(`http://localhost/api/sessions/${SESSION_ID}/jobs/${key}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        })
    }

    function remove(app: Hono<WebAppEnv>, key: string, query = '') {
        return app.request(`http://localhost/api/sessions/${SESSION_ID}/jobs/${key}${query}`, { method: 'DELETE' })
    }

    it('keeps a meter that is still reporting, and answers with the body the dialogs already read', async () => {
        const { app, store, audit, restore } = setup()
        try {
            expect((await put(app, 'beets', { label: 'beets import', remaining: 12, runId: 'run-a' })).status).toBe(200)
            // Reporting right now, so the row the guard sees is alive by the predicate.
            expect(store.sessionJobs.getPrimaryLiveRunning(SESSION_ID)?.key).toBe('beets')

            const res = await remove(app, 'beets')

            expect(res.status).toBe(409)
            const body = await res.json() as {
                code: string
                error: string
                job: AttachedJob
            }
            // The same code and job the session-level 409 carries: `DeleteSessionDialog`
            // and the Android dialog parse this shape. No `canClearStale` — the row is
            // alive, so there is no zombie record to offer to clear (2026-12-11 audit, B).
            expect(body.code).toBe('attached_job_running')
            expect(body).not.toHaveProperty('canClearStale')
            expect(body.job.key).toBe('beets')
            expect(body.job.runId).toBe('run-a')
            // `isAttachedJobDeleteConflict` reads the message, not the code.
            expect(body.error).toMatch(/attached job/i)

            // The work and its record both survive.
            expect(store.sessionJobs.get(SESSION_ID, 'beets')).not.toBeNull()
            expect(store.sessionJobs.getPrimaryLiveRunning(SESSION_ID)).not.toBeNull()

            // Who was told: one line, naming the actor, the row, and that it was alive.
            const refused = audit.filter((line) => line.startsWith('[session-job-audit] refused-live'))
            expect(refused).toHaveLength(1)
            expect(refused[0]).toContain(`user=${USER_ID}`)
            expect(refused[0]).toContain('ns=default')
            expect(refused[0]).toContain(`session=${SESSION_ID}`)
            expect(refused[0]).toContain('job=beets')
            expect(refused[0]).toContain('run=run-a')
            expect(refused[0]).toContain('state=live')
            expect(refused[0]).toMatch(/heartbeat=\d+(ms|s|min|h)-ago/)
        } finally {
            restore()
        }
    })

    it('removes that live meter when the caller names what it is erasing', async () => {
        const { app, store, audit, restore } = setup()
        try {
            expect((await put(app, 'exports', { label: 'nightly export', runId: 'run-b' })).status).toBe(200)

            const res = await remove(app, 'exports', '?confirm=live')

            expect(res.status).toBe(200)
            expect(await res.json()).toEqual({ ok: true })
            expect(store.sessionJobs.get(SESSION_ID, 'exports')).toBeNull()

            const deleted = audit.filter((line) => line.startsWith('[session-job-audit] deleted'))
            expect(deleted).toHaveLength(1)
            expect(deleted[0]).toContain('job=exports')
            expect(deleted[0]).toContain('state=live')
            expect(deleted[0]).toContain('confirmed=confirm=live')
        } finally {
            restore()
        }
    })

    it('removes a zombie meter without a confirmation, and says it was stale', async () => {
        const { app, store, audit, restore } = setup()
        try {
            // Written when its supervisor was still reporting, and never again: the
            // shape the whole audit is about (a container restarted, a machine slept).
            store.sessionJobs.upsert(
                SESSION_ID,
                'r11s',
                { label: 'R11s VM', status: 'running', runId: 'run-zombie' },
                Date.now() - ATTACHED_JOB_STALE_MS - 60_000
            )

            const res = await remove(app, 'r11s')

            expect(res.status).toBe(200)
            expect(store.sessionJobs.get(SESSION_ID, 'r11s')).toBeNull()

            const deleted = audit.filter((line) => line.startsWith('[session-job-audit] deleted'))
            expect(deleted).toHaveLength(1)
            expect(deleted[0]).toContain('job=r11s')
            expect(deleted[0]).toContain('status=running')
            expect(deleted[0]).toContain('state=stale')
            // It named nothing, and the line says so rather than inventing a confirmation.
            expect(deleted[0]).not.toContain('confirmed=')
        } finally {
            restore()
        }
    })

    it('keeps the answers it gave before: 404 for a key that is gone, 409 for a generation that moved', async () => {
        const { app, audit, restore } = setup()
        try {
            expect((await put(app, 'beets', { label: 'beets import', runId: 'run-a' })).status).toBe(200)

            const gone = await remove(app, 'missing')
            expect(gone.status).toBe(404)
            expect(await gone.json()).toEqual({ error: 'Job not found' })

            const moved = await remove(app, 'beets', '?expectedRunId=run-old')
            expect(moved.status).toBe(409)
            expect(await moved.json()).toEqual({
                error: 'Job run mismatch: expectedRunId does not match the current run (key was reused).'
            })

            // Neither attempt removed anything, so neither is a receipt — a client
            // looping on them must not be able to grow the log.
            expect(audit.filter((line) => line.startsWith('[session-job-audit]'))).toEqual([])
        } finally {
            restore()
        }
    })
})

/**
 * Writing to a meter is not the same act as erasing one, but it is the same
 * question: is this row work in progress? `PATCH`/`PUT` had no liveness guard at
 * all, so `berry-bot job update --status failed` could end a row whose supervisor was
 * still reporting — the terminal status fired `wake_on_terminal` (the hub
 * resumes the session and posts a prompt *into* the running work) and the next
 * heartbeat wrote the row back, or the two raced (2026-12-11 audit, I-B).
 *
 * The guard has to let the supervisor through, or the meter could never end: its
 * terminal write is `{status, expectedRunId}` and the generation is the proof
 * that the caller is the run that owns the row. These run against the real
 * engine and store, because the question is which rows the hub actually writes.
 */
describe('PATCH/PUT /sessions/:id/jobs/:key and the meters it must not end', () => {
    const SESSION_ID = '44444444-4444-4444-8444-444444444444'
    const USER_ID = 7

    let open: Array<{ engine: SyncEngine; store: Store }> = []

    afterEach(() => {
        for (const { engine, store } of open) {
            engine.stop()
            store.close()
        }
        open = []
    })

    function setup(): { store: Store; app: Hono<WebAppEnv>; audit: string[]; restore: () => void } {
        const store = new Store(':memory:')
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        const cache = (engine as unknown as { sessionCache: SessionCache }).sessionCache
        cache.getOrCreateSession(
            'watch', { path: '/music', host: 'local', flavor: 'codex' }, null, 'default', undefined, undefined, undefined, SESSION_ID
        )
        open.push({ engine, store })

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('userId', USER_ID)
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createSessionsRoutes(() => engine))

        const audit: string[] = []
        const info = spyOn(console, 'info').mockImplementation((line: unknown) => { audit.push(String(line)) })
        return { store, app, audit, restore: () => info.mockRestore() }
    }

    /** A row whose supervisor reported just now: work in progress by the predicate. */
    function liveRow(
        store: Store,
        key = 'beets',
        body: Partial<AttachedJobUpsert> = {}
    ): void {
        const stored = store.sessionJobs.upsert(SESSION_ID, key, {
            label: 'beets import',
            status: 'running',
            remaining: 12,
            ...body
        })
        // The fixture has to be a row the guard will treat as live, or every test
        // below would pass for the wrong reason.
        if (stored.outcome !== 'upserted') throw new Error('the fixture row was not written')
        if (store.sessionJobs.getPrimaryLiveRunning(SESSION_ID)?.key !== key) {
            throw new Error('the fixture row is not live')
        }
    }

    function patch(app: Hono<WebAppEnv>, key: string, body: object, query = '') {
        return app.request(`http://localhost/api/sessions/${SESSION_ID}/jobs/${key}${query}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        })
    }

    function put(app: Hono<WebAppEnv>, key: string, body: object, query = '') {
        return app.request(`http://localhost/api/sessions/${SESSION_ID}/jobs/${key}${query}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        })
    }

    it('refuses to mark a live meter failed, keeps the row, and says who tried', async () => {
        const { app, store, audit, restore } = setup()
        try {
            liveRow(store, 'beets', { wakeOnTerminal: true, wakePrompt: 'continue' })

            const res = await patch(app, 'beets', { status: 'failed', detail: 'looks done' })

            expect(res.status).toBe(409)
            const body = await res.json() as {
                code: string
                error: string
                job: AttachedJob
            }
            // The shape the DELETE route answers with, so one client reader covers both.
            expect(body.code).toBe('attached_job_running')
            expect(body).not.toHaveProperty('canClearStale')
            expect(body.job.key).toBe('beets')
            expect(body.error).toMatch(/still running/i)

            const kept = store.sessionJobs.get(SESSION_ID, 'beets')
            // Nothing about the row moved: not the status, not the detail.
            expect(kept?.status).toBe('running')
            expect(kept?.detail).toBeUndefined()
            expect(store.sessionJobs.getPrimaryLiveRunning(SESSION_ID)?.key).toBe('beets')
            // And nothing was queued to wake the session into the running work.
            expect(store.sessionJobs.listPendingTerminalWakes()).toEqual([])

            const refused = audit.filter((line) => line.startsWith('[session-job-audit] refused-live-write'))
            expect(refused).toHaveLength(1)
            expect(refused[0]).toContain(`user=${USER_ID}`)
            expect(refused[0]).toContain('via=update')
            expect(refused[0]).toContain(`session=${SESSION_ID}`)
            expect(refused[0]).toContain('job=beets')
            expect(refused[0]).toContain('status=running')
            expect(refused[0]).toContain('state=live')
            // It named no generation and no confirmation — the line says so by omission.
            expect(refused[0]).not.toContain('confirmed=')
        } finally {
            restore()
        }
    })

    it('lets the supervisor end its own run: the generation is the proof', async () => {
        const { app, store, audit, restore } = setup()
        try {
            liveRow(store, 'beets', { runId: 'run-a' })
            // Exactly what `berry-bot job run` sends after the child exits.
            const res = await patch(app, 'beets', { status: 'completed', expectedRunId: 'run-a' })

            expect(res.status).toBe(200)
            expect((await res.json() as { job: AttachedJob }).job.status).toBe('completed')
            expect(store.sessionJobs.get(SESSION_ID, 'beets')?.status).toBe('completed')
            // The write that ends a meter is not a refusal, so it writes no refusal line.
            expect(audit.filter((line) => line.startsWith('[session-job-audit]'))).toEqual([])
        } finally {
            restore()
        }
    })

    it('lets a heartbeat through untouched: that is what the supervisor does every 5 minutes', async () => {
        const { app, store, audit, restore } = setup()
        try {
            liveRow(store, 'beets', { runId: 'run-a' })
            const before = store.sessionJobs.get(SESSION_ID, 'beets')!

            // No status, no generation: progress only.
            const res = await patch(app, 'beets', { remaining: 3 })

            expect(res.status).toBe(200)
            const after = store.sessionJobs.get(SESSION_ID, 'beets')!
            expect(after.status).toBe('running')
            expect(after.remaining).toBe(3)
            expect(after.heartbeatAt).toBeGreaterThanOrEqual(before.heartbeatAt)
            expect(audit.filter((line) => line.startsWith('[session-job-audit]'))).toEqual([])
        } finally {
            restore()
        }
    })

    it('writes over the live row when the caller names the act, and leaves no refusal behind', async () => {
        const { app, store, audit, restore } = setup()
        try {
            liveRow(store, 'beets', { runId: 'run-a' })

            const res = await patch(app, 'beets', { status: 'failed' }, '?confirm=live')

            expect(res.status).toBe(200)
            expect(store.sessionJobs.get(SESSION_ID, 'beets')?.status).toBe('failed')
            expect(audit.filter((line) => line.startsWith('[session-job-audit]'))).toEqual([])
        } finally {
            restore()
        }
    })

    it('still lets a zombie meter be marked failed: a row that stopped reporting is a record', async () => {
        const { app, store, restore } = setup()
        try {
            // Written when its supervisor reported, never again (a container restart).
            store.sessionJobs.upsert(
                SESSION_ID,
                'r11s',
                { label: 'R11s VM', status: 'running', runId: 'run-zombie' },
                Date.now() - ATTACHED_JOB_STALE_MS - 60_000
            )

            const res = await patch(app, 'r11s', { status: 'failed' })

            expect(res.status).toBe(200)
            expect(store.sessionJobs.get(SESSION_ID, 'r11s')?.status).toBe('failed')
        } finally {
            restore()
        }
    })

    it('keeps a newer generation the answer it already had: 409 run_mismatch, not a live refusal', async () => {
        const { app, store, audit, restore } = setup()
        try {
            liveRow(store, 'beets', { runId: 'run-new' })

            // A supervisor from before a key reuse: it may not touch this row, and the
            // CLI must not read that as "the meter is alive, stop trying".
            const res = await patch(app, 'beets', { status: 'completed', expectedRunId: 'run-old' })

            expect(res.status).toBe(409)
            expect(await res.json()).toEqual({
                error: 'Job run mismatch: expectedRunId does not match the current run (key was reused).'
            })
            expect(store.sessionJobs.get(SESSION_ID, 'beets')?.status).toBe('running')
            // A generation that already moved is not a refusal worth logging.
            expect(audit.filter((line) => line.startsWith('[session-job-audit]'))).toEqual([])
        } finally {
            restore()
        }
    })

    it('guards the PUT too: `job set --status failed` cannot end a live meter', async () => {
        const { app, store, audit, restore } = setup()
        try {
            liveRow(store, 'beets', { runId: 'run-a' })

            const res = await put(app, 'beets', { label: 'beets import', status: 'failed' })

            expect(res.status).toBe(409)
            const body = await res.json() as { code: string; job: AttachedJob }
            expect(body.code).toBe('attached_job_running')
            expect(body.job.key).toBe('beets')
            expect(body).not.toHaveProperty('canClearStale')
            expect(store.sessionJobs.get(SESSION_ID, 'beets')?.status).toBe('running')

            const refused = audit.filter((line) => line.startsWith('[session-job-audit] refused-live-write'))
            expect(refused).toHaveLength(1)
            expect(refused[0]).toContain('via=set')
        } finally {
            restore()
        }
    })

    it('lets a new run take the key over: `job run` starts a generation, it does not end one', async () => {
        const { app, store, audit, restore } = setup()
        try {
            liveRow(store, 'beets', { runId: 'run-old' })

            const res = await put(app, 'beets', {
                label: 'beets import',
                status: 'running',
                runId: 'run-fresh'
            })

            expect(res.status).toBe(200)
            expect(store.sessionJobs.get(SESSION_ID, 'beets')?.runId).toBe('run-fresh')
            expect(audit.filter((line) => line.startsWith('[session-job-audit]'))).toEqual([])
        } finally {
            restore()
        }
    })

    it('creates a terminal meter without a word: there is no live row to protect', async () => {
        const { app, store, restore } = setup()
        try {
            expect((await put(app, 'once', { label: 'one-shot', status: 'completed' })).status).toBe(200)
            expect(store.sessionJobs.get(SESSION_ID, 'once')?.status).toBe('completed')
        } finally {
            restore()
        }
    })
})
