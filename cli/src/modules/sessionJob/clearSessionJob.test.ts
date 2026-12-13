import { describe, expect, it, vi } from 'vitest'
import type { AxiosInstance } from 'axios'
import { SessionJobError, clearSessionJob, exitCodeForSessionJobError, formatSessionJobLiveHint } from './sessionJob'

type MockResponse = { status: number; data: unknown }

/**
 * A hub whose job DELETE answers what the test says, with the session already
 * resolved (`resolved` skips the session-list round trip and the JWT exchange,
 * so one call is one HTTP request — the DELETE the assertions read).
 */
function createHttp(clear: MockResponse) {
    const resolved = {
        apiUrl: 'https://hub.example',
        jwt: 'jwt',
        sessionId: 'sid-1',
        jwtIssuedAtMs: Date.now(),
        serverTime: 1_700_000_000_000
    }
    const http = {
        delete: vi.fn(async (_url: string, _config?: unknown) => clear),
        get: vi.fn(async () => ({ status: 200, data: { sessions: [] } })),
        post: vi.fn(async () => ({ status: 200, data: { token: 'jwt' } }))
    }
    return { http, resolved, run: (extra: { expectedRunId?: string; force?: boolean } = {}) => clearSessionJob({
        sessionIdPrefix: 'sid',
        resolved,
        http: http as unknown as AxiosInstance,
        jobKey: 'import',
        ...extra
    }) }
}

describe('clearSessionJob', () => {
    it('erases a record without naming anything the operator did not ask for', async () => {
        const hub = createHttp({ status: 200, data: { ok: true } })
        await hub.run()
        expect(hub.http.delete).toHaveBeenCalledTimes(1)
        const url = hub.http.delete.mock.calls[0]![0]
        // No `confirm=live`: the live guard only lifts when --force says so.
        expect(url).toBe('https://hub.example/api/sessions/sid-1/jobs/import')
    })

    it('carries expectedRunId as the generation fence, the query parameter the hub reads', async () => {
        const hub = createHttp({ status: 200, data: { ok: true } })
        await hub.run({ expectedRunId: 'run-7' })
        const url = hub.http.delete.mock.calls[0]![0]
        expect(url).toBe('https://hub.example/api/sessions/sid-1/jobs/import?expectedRunId=run-7')
    })

    it('sends the confirmation only when --force asked for it', async () => {
        const hub = createHttp({ status: 200, data: { ok: true } })
        await hub.run({ expectedRunId: 'run-7', force: true })
        const url = hub.http.delete.mock.calls[0]![0]
        expect(url).toBe('https://hub.example/api/sessions/sid-1/jobs/import?expectedRunId=run-7&confirm=live')
    })

    it('reports a live meter as attached_job_live, not as a run mismatch', async () => {
        // The hub's 409 for a row whose supervisor still reports (the endpoint's liveness guard).
        const hub = createHttp({
            status: 409,
            data: {
                code: 'attached_job_running',
                canClearStale: false,
                job: { key: 'import', label: 'Nightly import' },
                error: 'Cannot delete an attached job that is still running. Confirm with confirm=live, or stop it first.'
            }
        })
        const error = await hub.run().catch((caught: unknown) => caught)
        expect(error).toBeInstanceOf(SessionJobError)
        const refusal = error as SessionJobError
        expect(refusal.code).toBe('attached_job_live')
        expect(refusal.httpStatus).toBe(409)
        // The hub's own sentence survives: the operator reads the reason, not a code.
        expect(refusal.message).toContain('still running')
        expect(exitCodeForSessionJobError(refusal)).toBe(7)
    })

    it('reads the same refusal under its other name and without a code', async () => {
        const named = createHttp({ status: 409, data: { code: 'attached_job_live', error: 'attached job is live' } })
        expect(((await named.run().catch((caught: unknown) => caught)) as SessionJobError).code).toBe('attached_job_live')

        // An older/newer hub that only words it: the sentence still says "still running".
        const worded = createHttp({ status: 409, data: { error: 'Cannot delete an attached job that is still running.' } })
        expect(((await worded.run().catch((caught: unknown) => caught)) as SessionJobError).code).toBe('attached_job_live')
    })

    it('keeps a reused key a run mismatch', async () => {
        const hub = createHttp({
            status: 409,
            data: { error: 'Job run mismatch: expectedRunId does not match the current run (key was reused).' }
        })
        const refusal = (await hub.run({ expectedRunId: 'run-1' }).catch((caught: unknown) => caught)) as SessionJobError
        expect(refusal.code).toBe('run_mismatch')
        expect(exitCodeForSessionJobError(refusal)).toBe(6)
    })

    it('keeps a job that already reached its goal as not_found', async () => {
        const hub = createHttp({ status: 404, data: { error: 'Job not found' } })
        const refusal = (await hub.run().catch((caught: unknown) => caught)) as SessionJobError
        expect(refusal.code).toBe('not_found')
        expect(exitCodeForSessionJobError(refusal)).toBe(4)
    })

    it('carries the hub clock the session list resolved through, though it prints no age', async () => {
        // The erase answers `{ok: true}` and this command ages nothing, but the clock travels
        // with every job answer so no future line has to reach for the laptop's (2026-12-11
        // audit, C).
        const hub = createHttp({ status: 200, data: { ok: true } })
        expect((await hub.run()).serverTime).toBe(1_700_000_000_000)
    })

    it('says what a live refusal means and what the operator can do', () => {
        const hint = formatSessionJobLiveHint('import')
        expect(hint).toContain("'import'")
        expect(hint).toContain('--force')
        expect(hint).toContain('still reporting')
    })
})
