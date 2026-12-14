import { describe, expect, it, vi } from 'vitest'
import type { AxiosInstance } from 'axios'
import type { AttachedJobPatch, AttachedJobUpsert } from '@berry/protocol'
import {
    SessionJobError,
    exitCodeForSessionJobError,
    formatSessionJobLiveWriteHint,
    setSessionJob,
    updateSessionJob,
    type SessionJobResolvedClient
} from './sessionJob'

type MockResponse = { status: number; data: unknown }

/**
 * A hub whose job PATCH/PUT answers what the test says, with the session already
 * resolved (`resolved` skips the session-list round trip and the JWT exchange, so
 * one call is one HTTP request — the request the assertions read).
 */
function createHttp(reply: MockResponse) {
    const resolved: SessionJobResolvedClient = {
        apiUrl: 'https://hub.example',
        jwt: 'jwt',
        sessionId: 'sid-1',
        jwtIssuedAtMs: Date.now(),
        serverTime: 1_700_000_000_000
    }
    const http = {
        patch: vi.fn(async (_url: string, _body?: unknown, _config?: unknown) => reply),
        put: vi.fn(async (_url: string, _body?: unknown, _config?: unknown) => reply),
        delete: vi.fn(async () => reply),
        get: vi.fn(async () => ({ status: 200, data: { sessions: [] } })),
        post: vi.fn(async () => ({ status: 200, data: { token: 'jwt' } }))
    }
    const client = http as unknown as AxiosInstance
    return {
        http,
        resolved,
        runUpdate: (extra: { confirmLive?: boolean; body?: AttachedJobPatch } = {}) => updateSessionJob({
            sessionIdPrefix: 'sid',
            resolved,
            http: client,
            jobKey: 'import',
            body: extra.body ?? { status: 'failed' },
            ...(extra.confirmLive === true ? { confirmLive: true } : {})
        }),
        runSet: (extra: { confirmLive?: boolean; body?: Partial<AttachedJobUpsert> } = {}) => setSessionJob({
            sessionIdPrefix: 'sid',
            resolved,
            http: client,
            jobKey: 'import',
            body: { label: 'Nightly import', status: 'failed', ...(extra.body ?? {}) },
            ...(extra.confirmLive === true ? { confirmLive: true } : {})
        })
    }
}

describe('updateSessionJob', () => {
    it('sends the patch bare: the confirmation only travels when --force asked for it', async () => {
        const hub = createHttp({ status: 200, data: { job: { key: 'import', label: 'x', status: 'failed', heartbeatAt: 1, startedAt: 1, updatedAt: 1 } } })
        await hub.runUpdate()
        expect(hub.http.patch).toHaveBeenCalledTimes(1)
        expect(hub.http.patch.mock.calls[0]![0]).toBe('https://hub.example/api/sessions/sid-1/jobs/import')
    })

    it('carries ?confirm=live when --force asked for it', async () => {
        const hub = createHttp({ status: 200, data: { job: { key: 'import', label: 'x', status: 'failed', heartbeatAt: 1, startedAt: 1, updatedAt: 1 } } })
        await hub.runUpdate({ confirmLive: true })
        expect(hub.http.patch.mock.calls[0]![0]).toBe('https://hub.example/api/sessions/sid-1/jobs/import?confirm=live')
    })

    it('reports a live meter as attached_job_live (exit 7), not as a run mismatch', async () => {
        // The hub's 409 for a status write onto a row whose supervisor still reports.
        const hub = createHttp({
            status: 409,
            data: {
                code: 'attached_job_running',
                canClearStale: false,
                job: { key: 'import', label: 'Nightly import' },
                error: 'Cannot change the status of an attached job that is still running. Confirm with confirm=live, or stop it first.'
            }
        })
        const error = (await hub.runUpdate().catch((caught: unknown) => caught)) as SessionJobError
        expect(error).toBeInstanceOf(SessionJobError)
        expect(error.code).toBe('attached_job_live')
        expect(error.httpStatus).toBe(409)
        // The hub's own sentence survives: the operator reads the reason, not a code.
        expect(error.message).toContain('still running')
        expect(exitCodeForSessionJobError(error)).toBe(7)
    })

    it('reads the refusal without a code too: an older hub only words it', async () => {
        const hub = createHttp({
            status: 409,
            data: { error: 'Cannot change the status of an attached job that is still running.' }
        })
        const error = (await hub.runUpdate().catch((caught: unknown) => caught)) as SessionJobError
        expect(error.code).toBe('attached_job_live')
    })

    it('keeps a generation that moved a run mismatch (exit 6)', async () => {
        const hub = createHttp({
            status: 409,
            data: { error: 'Job run mismatch: expectedRunId does not match the current run (key was reused).' }
        })
        const error = (await hub.runUpdate().catch((caught: unknown) => caught)) as SessionJobError
        expect(error.code).toBe('run_mismatch')
        expect(exitCodeForSessionJobError(error)).toBe(6)
    })

    it('keeps a missing meter not_found (exit 4)', async () => {
        const hub = createHttp({ status: 404, data: { error: 'Job not found' } })
        const error = (await hub.runUpdate().catch((caught: unknown) => caught)) as SessionJobError
        expect(error.code).toBe('not_found')
        expect(exitCodeForSessionJobError(error)).toBe(4)
    })
})

describe('setSessionJob and the same guard on the upsert', () => {
    it('sends the confirmation only for --force', async () => {
        const hub = createHttp({ status: 200, data: { job: { key: 'import', label: 'x', status: 'failed', heartbeatAt: 1, startedAt: 1, updatedAt: 1 } } })
        await hub.runSet()
        expect(hub.http.put.mock.calls[0]![0]).toBe('https://hub.example/api/sessions/sid-1/jobs/import')

        const forced = createHttp({ status: 200, data: { job: { key: 'import', label: 'x', status: 'failed', heartbeatAt: 1, startedAt: 1, updatedAt: 1 } } })
        await forced.runSet({ confirmLive: true })
        expect(forced.http.put.mock.calls[0]![0]).toBe('https://hub.example/api/sessions/sid-1/jobs/import?confirm=live')
    })

    it('reports the live refusal as attached_job_live, not as a request failure', async () => {
        const hub = createHttp({
            status: 409,
            data: { code: 'attached_job_running', error: 'Cannot change the status of an attached job that is still running.' }
        })
        const error = (await hub.runSet().catch((caught: unknown) => caught)) as SessionJobError
        expect(error.code).toBe('attached_job_live')
        expect(exitCodeForSessionJobError(error)).toBe(7)
    })
})

describe('the clock a write answer comes with (2026-12-11 audit, C)', () => {
    it('carries the hub clock the session list resolved through, for both routes', async () => {
        const ok = { status: 200, data: { job: { key: 'import', label: 'x', status: 'failed', heartbeatAt: 1, startedAt: 1, updatedAt: 1 } } }
        const hub = createHttp(ok)
        // `resolved.serverTime` is the reading `GET /api/sessions` named while this handle was
        // built: a PUT/PATCH answer has no clock of its own, and the printed age of the row it
        // returns is measured against this one, never the laptop's.
        expect((await hub.runUpdate()).serverTime).toBe(1_700_000_000_000)
        expect((await hub.runSet()).serverTime).toBe(1_700_000_000_000)
    })

    it('carries null when the resolve named no clock, so the caller falls back knowingly', async () => {
        const hub = createHttp({ status: 200, data: { job: { key: 'import', label: 'x', status: 'failed', heartbeatAt: 1, startedAt: 1, updatedAt: 1 } } })
        hub.resolved.serverTime = null
        expect((await hub.runUpdate()).serverTime).toBeNull()
    })
})

describe('what the live write refusal tells the operator', () => {
    it('names the job, why the write is refused, and the one way past it', () => {
        const hint = formatSessionJobLiveWriteHint('import', 'update')
        expect(hint).toContain("'import'")
        expect(hint).toContain('still reporting')
        expect(hint).toContain('--force')
        // It must not read like the clear hint: nothing is being erased here.
        expect(hint).not.toContain('erased')
    })

    it('says the command it will take, so the operator can copy it', () => {
        expect(formatSessionJobLiveWriteHint('beets', 'set')).toContain('berry-bot job set')
        expect(formatSessionJobLiveWriteHint('beets', 'update')).toContain('berry-bot job update')
    })
})
