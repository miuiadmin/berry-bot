import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiClient, ApiError, staleJobMetersOf } from './client'

/**
 * The records behind `plan.counts.staleJobs`: the confirm lists them and offers to clear each one, which needs the
 * whole record — key, generation, start, heartbeat — because `clear-stale` compares all four with the row the hub holds
 * (2026-12-11 audit, I-4). A count without them left the sentence with nothing to press.
 */
describe('staleJobMetersOf', () => {
    it('reads one meter per queued decision that carries a stale record', () => {
        const plan = {
            decisions: [
                {
                    sessionId: 'session-a',
                    machineId: 'machine-a',
                    status: 'queued',
                    jobStale: true,
                    staleJob: { key: 'import', runId: 'gen-1', startedAt: 10, heartbeatAt: 20 }
                },
                // Live work, left alone: not a stale record at all.
                { sessionId: 'session-b', machineId: 'machine-a', status: 'skipped', reason: 'busy_turn' },
                {
                    sessionId: 'session-c',
                    machineId: 'machine-b',
                    status: 'queued',
                    jobStale: true,
                    staleJob: { jobKey: 'export', runId: 'gen-2', startedAt: 11, heartbeatAt: 21 }
                }
            ],
            counts: { total: 3, queued: 2, skipped: 1, byReason: { busy_turn: 1 }, staleJobs: 2 }
        }

        expect(staleJobMetersOf(plan)).toEqual([
            { sessionId: 'session-a', jobKey: 'import', runId: 'gen-1', startedAt: 10, heartbeatAt: 20 },
            { sessionId: 'session-c', jobKey: 'export', runId: 'gen-2', startedAt: 11, heartbeatAt: 21 }
        ])
    })

    it('reads nothing from a hub that can only count them, or from a malformed row', () => {
        // A hub from before the field answered `staleJobs: 2` and no records: the confirm says the sentence and offers
        // no button, which is the honest answer — clearing needs a record nobody has.
        expect(staleJobMetersOf({ decisions: [{ sessionId: 'session-a', status: 'queued', jobStale: true }], counts: { staleJobs: 1 } })).toEqual([])
        // One bad row does not cost the plan the rows that are readable.
        expect(staleJobMetersOf({
            decisions: [
                { sessionId: 'session-a', staleJob: { key: 'import', runId: 'gen-1', startedAt: 10 } },
                { sessionId: 'session-b', staleJob: { key: 'export', runId: 'gen-2', startedAt: 11, heartbeatAt: 21 } }
            ]
        })).toEqual([{ sessionId: 'session-b', jobKey: 'export', runId: 'gen-2', startedAt: 11, heartbeatAt: 21 }])
        // A row written without a generation is still a meter: `runId` is optional on the hub's side, and the clear
        // names none (a hub that does have one refuses the request rather than removing another run's row).
        expect(staleJobMetersOf({
            decisions: [{ sessionId: 'session-d', staleJob: { jobKey: 'poll', startedAt: 12, heartbeatAt: 22 } }]
        })).toEqual([{ sessionId: 'session-d', jobKey: 'poll', startedAt: 12, heartbeatAt: 22 }])
        expect(staleJobMetersOf(null)).toEqual([])
        expect(staleJobMetersOf('plan')).toEqual([])
        expect(staleJobMetersOf({ decisions: 'none' })).toEqual([])
    })
})

describe('ApiClient.previewSessionRestartAll', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('answers the plan\u2019s counts and the records it named, from the one dry run', async () => {
        const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
            counts: { total: 4, queued: 2, skipped: 2, byReason: { not_running: 2 }, staleJobs: 1 },
            plan: {
                decisions: [
                    {
                        sessionId: 'session-a',
                        machineId: 'machine-a',
                        status: 'queued',
                        jobStale: true,
                        staleJob: { key: 'import', runId: 'gen-1', startedAt: 10, heartbeatAt: 20 }
                    }
                ],
                counts: { total: 4, queued: 2, skipped: 2, byReason: { not_running: 2 }, staleJobs: 1 }
            }
        }), { status: 200 }))

        const api = new ApiClient('test-token')
        const preview = await api.previewSessionRestartAll()

        expect(preview.queued).toBe(2)
        expect(preview.staleMeters).toEqual([
            { sessionId: 'session-a', jobKey: 'import', runId: 'gen-1', startedAt: 10, heartbeatAt: 20 }
        ])
        // Still a dry run: the same endpoint, and nothing started by it.
        expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ dryRun: true })
    })

    it('leaves the counts alone when no record was named', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
            counts: { total: 4, queued: 2, skipped: 2, byReason: {}, staleJobs: 0 },
            plan: { decisions: [] }
        }), { status: 200 }))

        const api = new ApiClient('test-token')
        await expect(api.previewSessionRestartAll()).resolves.toEqual({
            total: 4, queued: 2, skipped: 2, byReason: {}, staleJobs: 0
        })
    })

    it('sends the whole record to clear-stale, key in the path and the rest in the body', async () => {
        const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => (
            new Response(JSON.stringify({ ok: true }), { status: 200 })
        ))

        const api = new ApiClient('test-token')
        await api.clearStaleSessionJob('session /?#', {
            key: 'import',
            runId: 'gen-1',
            startedAt: 10,
            heartbeatAt: 20
        })
        // A record without a generation names none, rather than naming an empty one.
        await api.clearStaleSessionJob('session-b', { key: 'poll', startedAt: 12, heartbeatAt: 22 })

        expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/sessions/session%20%2F%3F%23/jobs/import/clear-stale')
        expect(String(fetchMock.mock.calls[0]?.[1]?.body)).toBe(JSON.stringify({ runId: 'gen-1', startedAt: 10, heartbeatAt: 20 }))
        expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/sessions/session-b/jobs/poll/clear-stale')
        expect(String(fetchMock.mock.calls[1]?.[1]?.body)).toBe(JSON.stringify({ startedAt: 12, heartbeatAt: 22 }))
    })

    it('keeps the hub\u2019s refusal as its own answer', async () => {
        // A record that moved on is not a failure of the click: the caller reads `job_changed` and says so.
        vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(
            JSON.stringify({ error: 'Job changed; check its current status.', code: 'job_changed' }),
            { status: 409 }
        ))

        const api = new ApiClient('test-token')
        const refused = api.clearStaleSessionJob('session-a', { key: 'import', startedAt: 10, heartbeatAt: 20 })
        await expect(refused).rejects.toBeInstanceOf(ApiError)
        await expect(api.clearStaleSessionJob('session-a', { key: 'import', startedAt: 10, heartbeatAt: 20 }))
            .rejects.toMatchObject({ status: 409, code: 'job_changed' })
    })
})