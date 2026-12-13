import { describe, expect, it, vi } from 'vitest'
import type { AxiosInstance } from 'axios'
import { listSessionJobs } from './sessionJob'

const jobJson = {
    key: 'beets',
    label: 'beets import',
    status: 'running',
    heartbeatAt: 1_699_999_940_000,
    startedAt: 1_699_999_000_000,
    updatedAt: 1_699_999_940_000
}

/**
 * A hub whose `GET /sessions/:id/jobs` answers exactly [data]. `resolved` skips the
 * session-list round trip and the JWT exchange, so one call is one HTTP request and
 * the assertions read the answer, not the plumbing.
 */
function hubAnswering(data: unknown, status = 200, resolvedServerTime: number | null = null) {
    const resolved = {
        apiUrl: 'https://hub.example',
        jwt: 'jwt',
        sessionId: 'sid-1',
        jwtIssuedAtMs: Date.now(),
        serverTime: resolvedServerTime
    }
    const http = {
        get: vi.fn(async () => ({ status, data })),
        post: vi.fn(async () => ({ status: 200, data: { token: 'jwt' } })),
        delete: vi.fn()
    }
    return {
        http,
        run: () => listSessionJobs({
            sessionIdPrefix: 'sid',
            resolved,
            http: http as unknown as AxiosInstance
        })
    }
}

describe('listSessionJobs clock sample (2026-12-11 audit, C)', () => {
    it('carries the hub own serverTime so callers age rows on the hub clock', async () => {
        const hub = hubAnswering({ jobs: [jobJson], primary: jobJson, primaryState: 'live', serverTime: 1_700_000_000_000 })
        const result = await hub.run()
        expect(result.serverTime).toBe(1_700_000_000_000)
        expect(result.jobs).toHaveLength(1)
        expect(result.primary?.key).toBe('beets')
        // `primaryState` is additive and unread here: the CLI prints rows, it does not judge them.
        expect(hub.http.get).toHaveBeenCalledTimes(1)
    })

    it('reports null when no hub anywhere names a clock', async () => {
        const hub = hubAnswering({ jobs: [jobJson], primary: jobJson })
        expect((await hub.run()).serverTime).toBeNull()
    })

    it("falls back to the clock the session list named when /jobs names none", async () => {
        // An earlier hub answers `/jobs` without `serverTime` but has always named one on
        // `GET /api/sessions` — the reading this call resolved through. The laptop is the
        // last resort, not the first (2026-12-11 audit, C).
        const resolveClock = 1_700_000_000_000
        const hub = hubAnswering({ jobs: [jobJson], primary: jobJson }, 200, resolveClock)
        expect((await hub.run()).serverTime).toBe(resolveClock)
    })

    it('prefers the clock of the answer it is printing over the resolve clock', async () => {
        const hub = hubAnswering(
            { jobs: [jobJson], primary: jobJson, serverTime: 1_700_000_123_456 },
            200,
            1_700_000_000_000
        )
        expect((await hub.run()).serverTime).toBe(1_700_000_123_456)
    })

    it('reports null for a serverTime that is not an instant', async () => {
        expect((await hubAnswering({ jobs: [], serverTime: 'yesterday' }).run()).serverTime).toBeNull()
        expect((await hubAnswering({ jobs: [], serverTime: 0 }).run()).serverTime).toBeNull()
        expect((await hubAnswering({ jobs: [], serverTime: null }).run()).serverTime).toBeNull()
    })

    it('keeps the answer readable when the hub sends nothing at all', async () => {
        const result = await hubAnswering(undefined).run()
        expect(result.jobs).toEqual([])
        expect(result.primary).toBeNull()
        expect(result.serverTime).toBeNull()
    })

    it('still refuses a non-2xx answer', async () => {
        const error = await hubAnswering({ error: 'runner offline' }, 500).run().catch((caught: unknown) => caught)
        expect((error as Error).message).toContain('list jobs failed')
    })
})
