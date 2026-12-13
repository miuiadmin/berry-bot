import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, type ApiClient, type SessionRestartRun, type SessionRestartRunResult } from '@/api/client'
import {
    SESSION_RESTART_POLL_MAX_MS,
    SESSION_RESTART_POLL_MS,
    SESSION_RESTART_POLL_RETRIES,
    useSessionRestartAll
} from './useSessionRestartAll'

function result(sessionId: string, status: SessionRestartRunResult['status']): SessionRestartRunResult {
    return { sessionId, machineId: 'machine-a', flavor: 'dsh', status }
}

function run(over: Partial<SessionRestartRun> = {}): SessionRestartRun {
    return {
        runId: 'restart-1',
        state: 'running',
        total: 2,
        done: 0,
        startedAt: 1,
        results: [result('session-a', 'queued'), result('session-b', 'queued')],
        ...over
    }
}

function createApi(over: Partial<ApiClient>): ApiClient {
    return {
        getCurrentSessionRestartRun: vi.fn(async () => null),
        ...over
    } as unknown as ApiClient
}

const refuse = (status: number, code: string, body: Record<string, unknown>) =>
    new ApiError(`HTTP ${status}`, status, code, JSON.stringify({ code, ...body }))

type Callable = { mock: { calls: ReadonlyArray<ReadonlyArray<unknown>> } }

/** One argument of one call, so a test can say what the hook passed down. */
const callArg = (mock: Callable, call = 0, arg = 0): unknown =>
    (mock.mock.calls[call] as ReadonlyArray<unknown> | undefined)?.[arg]

/** The signal the hook passed down, so a test can say what it aborted. */
const signalOf = (mock: Callable, call = 0): AbortSignal | undefined =>
    (callArg(mock, call, 1) as { signal?: AbortSignal } | undefined)?.signal

beforeEach(() => {
    vi.useFakeTimers()
})

afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
})

describe('useSessionRestartAll', () => {
    it('asks the hub what its plan would do, and keeps it for the confirm', async () => {
        // The confirm said "{count} online sessions will be disconnected and opened again" with the count of the page's
        // own online rows, while the plan restarted 11 of 82 (2026-12-11 audit, R-14/C5). `dryRun` was a field of the
        // wire type with no caller at all.
        const previewSessionRestartAll = vi.fn(async () => ({
            total: 82, queued: 11, skipped: 71, byReason: { permission_needed: 20, busy_turn: 7 }
        }))
        const api = createApi({ previewSessionRestartAll })
        const { result: hook } = renderHook(() => useSessionRestartAll(api))

        await act(async () => {
            hook.current.ask({ machineIds: ['machine-a'] })
        })
        await act(async () => { await Promise.resolve() })

        expect(previewSessionRestartAll).toHaveBeenCalledWith(
            { machineIds: ['machine-a'], includeBusy: false },
            expect.anything()
        )
        expect(hook.current.preview).toEqual({ total: 82, queued: 11, skipped: 71, byReason: { permission_needed: 20, busy_turn: 7 } })
        expect(hook.current.previewing).toBe(false)

        // Ticking the confirm's box changes what would be queued, so the plan is asked for again with it.
        await act(async () => { await hook.current.previewPlan(true) })
        expect(previewSessionRestartAll).toHaveBeenLastCalledWith(
            { machineIds: ['machine-a'], includeBusy: true },
            expect.anything()
        )
    })

    it('keeps the confirm on the page\'s own count when the hub cannot answer the plan', async () => {
        const api = createApi({
            previewSessionRestartAll: vi.fn(async () => { throw new ApiError('HTTP 503', 503, 'hub_not_connected') })
        })
        const { result: hook } = renderHook(() => useSessionRestartAll(api))

        await act(async () => { hook.current.ask() })
        await act(async () => { await Promise.resolve() })

        // No plan: the dialog falls back to the online count and says it is an estimate. Nothing throws into the page.
        expect(hook.current.preview).toBeNull()
        expect(hook.current.stage).toBe('confirm')
    })

    it('stops the run it is watching, not a run it never asked the hub about', async () => {
        // The click landed before the first poll answered: `run` was still null, the page entered `cancelled` without a
        // request, and said "what was in flight was not interrupted" about a run the hub was still carrying out
        // (2026-12-11 audit, C11).
        const cancelSessionRestartRun = vi.fn(async () => ({ cancelling: true as const }))
        let firstPoll: ((value: SessionRestartRun) => void) | undefined
        const api = createApi({
            runSessionRestartAll: vi.fn(async () => ({ runId: 'restart-1', status: 'queued' as const })),
            // The first reading of the run has not come back yet: this is the window the audit found.
            getSessionRestartRun: vi.fn()
                .mockImplementationOnce(() => new Promise<SessionRestartRun>((resolve) => { firstPoll = resolve }))
                .mockResolvedValue(run({ runId: 'restart-1', state: 'cancelled', done: 2, total: 2 })),
            cancelSessionRestartRun
        })
        const { result: hook } = renderHook(() => useSessionRestartAll(api))

        await act(async () => { await hook.current.start() })
        expect(hook.current.stage).toBe('running')
        expect(hook.current.run).toBeNull()

        await act(async () => { await hook.current.cancel() })

        // The run the watcher holds is the one the hub is asked to stop — not "cancelled" with no request at all.
        expect(cancelSessionRestartRun).toHaveBeenCalledWith('restart-1')
        expect(hook.current.stage).toBe('cancelled')

        // The reading that was in flight when the click landed is not the page's any more.
        await act(async () => { firstPoll!(run({ runId: 'restart-1', done: 1 })) })
    })

    it('watches the run a second at a time until it is done, then stops', async () => {
        const getSessionRestartRun = vi.fn()
            .mockResolvedValueOnce(run({ done: 1, results: [result('session-a', 'restarted'), result('session-b', 'ending')] }))
            .mockResolvedValueOnce(run({ done: 2, state: 'done', results: [result('session-a', 'restarted'), result('session-b', 'restarted')] }))
        const api = createApi({
            runSessionRestartAll: vi.fn(async () => ({ runId: 'restart-1', status: 'queued' as const })),
            getSessionRestartRun
        })
        const { result: hook } = renderHook(() => useSessionRestartAll(api))

        await act(async () => { await hook.current.start() })
        expect(hook.current.stage).toBe('running')
        // A turn under way is not taken unless the confirm asked for it.
        expect(api.runSessionRestartAll).toHaveBeenCalledWith({ includeBusy: false })
        // The first reading comes with the start, so the page is not blank between the ask and the first tick.
        await act(async () => { await Promise.resolve() })
        expect(hook.current.stage).toBe('running')
        expect(hook.current.run?.done).toBe(1)

        await act(async () => { await vi.advanceTimersByTimeAsync(SESSION_RESTART_POLL_MS) })
        expect(hook.current.stage).toBe('done')
        expect(hook.current.run?.done).toBe(2)
        expect(hook.current.watching).toBe(false)

        // A finished run is not asked about again: the page stops as soon as it can say how the run came out.
        await act(async () => { await vi.advanceTimersByTimeAsync(SESSION_RESTART_POLL_MS * 5) })
        expect(getSessionRestartRun).toHaveBeenCalledTimes(2)
    })

    it('takes up the run a 409 points at instead of failing', async () => {
        const getSessionRestartRun = vi.fn(async () => run({ runId: 'restart-running', done: 1 }))
        const api = createApi({
            runSessionRestartAll: vi.fn(async () => {
                throw refuse(409, 'run_in_progress', { runId: 'restart-running' })
            }),
            getSessionRestartRun
        })
        const { result: hook } = renderHook(() => useSessionRestartAll(api))

        await act(async () => { await hook.current.start() })

        expect(hook.current.stage).toBe('running')
        expect(hook.current.error).toBeNull()
        expect(callArg(getSessionRestartRun)).toBe('restart-running')
        // The read is abortable: a page that closes stops it rather than leaving it to run out its 25 s wait.
        expect(signalOf(getSessionRestartRun)).toBeInstanceOf(AbortSignal)
    })

    it('asks again for the failed sessions only', async () => {
        const getSessionRestartRun = vi.fn()
            .mockResolvedValueOnce(run({
                state: 'done',
                done: 3,
                total: 3,
                results: [
                    result('session-a', 'failed'),
                    result('session-b', 'restarted'),
                    result('session-c', 'failed')
                ]
            }))
            .mockResolvedValueOnce(run({ runId: 'restart-2', total: 2, results: [result('session-a', 'queued'), result('session-c', 'queued')] }))
        const runSessionRestartAll = vi.fn()
            .mockResolvedValueOnce({ runId: 'restart-1', status: 'queued' as const })
            .mockResolvedValueOnce({ runId: 'restart-2', status: 'queued' as const })
        const api = createApi({ runSessionRestartAll, getSessionRestartRun })
        const { result: hook } = renderHook(() => useSessionRestartAll(api))

        await act(async () => { await hook.current.start() })
        await act(async () => { await vi.advanceTimersByTimeAsync(SESSION_RESTART_POLL_MS) })
        expect(hook.current.stage).toBe('done')
        expect(hook.current.failed.map((entry) => entry.sessionId)).toEqual(['session-a', 'session-c'])

        await act(async () => { await hook.current.retryFailed() })

        expect(runSessionRestartAll).toHaveBeenLastCalledWith({ includeBusy: false, sessionIds: ['session-a', 'session-c'] })
        expect(hook.current.stage).toBe('running')
        expect(hook.current.run?.runId).toBe('restart-2')
    })

    it('keeps the progress dialog on a retry, not the batch confirm', async () => {
        let resolveRetry: (value: { runId: string; status: 'queued' }) => void = () => {}
        const runSessionRestartAll = vi.fn()
            .mockResolvedValueOnce({ runId: 'restart-1', status: 'queued' as const })
            .mockImplementationOnce(() => new Promise((resolve) => { resolveRetry = resolve }))
        const getSessionRestartRun = vi.fn(async () => run({
            state: 'done',
            done: 1,
            total: 1,
            results: [result('session-a', 'failed')]
        }))
        const api = createApi({ runSessionRestartAll, getSessionRestartRun })
        const { result: hook } = renderHook(() => useSessionRestartAll(api))

        await act(async () => { await hook.current.start() })
        await act(async () => { await vi.advanceTimersByTimeAsync(SESSION_RESTART_POLL_MS) })
        expect(hook.current.stage).toBe('done')

        let retried: Promise<void> = Promise.resolve()
        act(() => { retried = hook.current.retryFailed() })
        // The ask is on its way, and the page is still the run it names — not "restart all sessions?" with the whole
        // online count and every button disabled (2026-12-11 audit).
        expect(hook.current.stage).toBe('retrying')

        await act(async () => {
            resolveRetry({ runId: 'restart-2', status: 'queued' })
            await retried
        })
        // Whatever the new snapshot says, the page never went back to the batch confirm.
        expect(hook.current.stage).not.toBe('confirm')
        expect(hook.current.stage).not.toBe('retrying')
    })

    it('takes sessions with a turn under way only when the confirm asked for it', async () => {
        const runSessionRestartAll = vi.fn(async () => ({ runId: 'restart-1', status: 'queued' as const }))
        const api = createApi({ runSessionRestartAll, getSessionRestartRun: vi.fn(async () => run({ done: 1 })) })
        const { result: hook } = renderHook(() => useSessionRestartAll(api))

        await act(async () => { await hook.current.start({ includeBusy: true }) })
        expect(runSessionRestartAll).toHaveBeenCalledWith({ includeBusy: true })
    })

    it('stops watching when the run is cancelled', async () => {
        const getSessionRestartRun = vi.fn(async () => run({ done: 1 }))
        const cancelSessionRestartRun = vi.fn(async () => ({ cancelling: true as const }))
        const api = createApi({
            runSessionRestartAll: vi.fn(async () => ({ runId: 'restart-1', status: 'queued' as const })),
            getSessionRestartRun,
            cancelSessionRestartRun
        })
        const { result: hook } = renderHook(() => useSessionRestartAll(api))

        await act(async () => { await hook.current.start() })
        await act(async () => { await vi.advanceTimersByTimeAsync(SESSION_RESTART_POLL_MS) })
        const pollsBeforeCancel = getSessionRestartRun.mock.calls.length

        await act(async () => { await hook.current.cancel() })

        expect(cancelSessionRestartRun).toHaveBeenCalledWith('restart-1')
        expect(hook.current.stage).toBe('cancelled')
        await act(async () => { await vi.advanceTimersByTimeAsync(SESSION_RESTART_POLL_MS * 5) })
        // One reading after the cancel (no more), so the rows say what the hub says.
        expect(getSessionRestartRun).toHaveBeenCalledTimes(pollsBeforeCancel + 1)
    })

    it('answers for the sessions a cancelled run never started', async () => {
        const api = createApi({
            runSessionRestartAll: vi.fn(async () => ({ runId: 'restart-1', status: 'queued' as const })),
            // The snapshot is taken before the run ends: two rows still say they are waiting, one says it is being
            // ended.
            getSessionRestartRun: vi.fn(async () => run({
                done: 1,
                total: 3,
                results: [result('session-a', 'restarted'), result('session-b', 'ending'), result('session-c', 'queued')]
            })),
            cancelSessionRestartRun: vi.fn(async () => ({ cancelling: true as const }))
        })
        const { result: hook } = renderHook(() => useSessionRestartAll(api))

        await act(async () => { await hook.current.start() })
        await act(async () => { await hook.current.cancel() })

        expect(hook.current.stage).toBe('cancelled')
        const rows = hook.current.run?.results ?? []
        // Nothing is "waiting" in a run that has ended: the hub answers for these before it stops, and a page that
        // keeps saying "queued" says the opposite (2026-12-11 audit).
        expect(rows.map((row) => row.status)).toEqual(['restarted', 'skipped', 'skipped'])
        expect(rows.slice(1).map((row) => row.code)).toEqual(['run_cancelled', 'run_cancelled'])
        expect(hook.current.run?.done).toBe(3)
    })

    it('says the run is still going when the cancel does not land', async () => {
        const api = createApi({
            runSessionRestartAll: vi.fn(async () => ({ runId: 'restart-1', status: 'queued' as const })),
            getSessionRestartRun: vi.fn(async () => run({ done: 1 })),
            // A dropped connection, a 503, a request that timed out: the hub may still be ending processes, so the
            // page must not say "cancelled — what was in flight was not interrupted" (2026-12-11 audit).
            cancelSessionRestartRun: vi.fn(async () => {
                throw new ApiError('HTTP 500', 500, 'server_error', '')
            })
        })
        const { result: hook } = renderHook(() => useSessionRestartAll(api))

        await act(async () => { await hook.current.start() })
        await act(async () => { await hook.current.cancel() })

        expect(hook.current.stage).toBe('running')
        expect(hook.current.error).toBeInstanceOf(ApiError)
        expect(hook.current.watching).toBe(false)
    })

    it('reads where a run came to when it ended before the cancel got there', async () => {
        const getSessionRestartRun = vi.fn()
            .mockResolvedValueOnce(run({ done: 1 }))
            .mockResolvedValueOnce(run({ state: 'done', done: 2 }))
        const api = createApi({
            runSessionRestartAll: vi.fn(async () => ({ runId: 'restart-1', status: 'queued' as const })),
            getSessionRestartRun,
            cancelSessionRestartRun: vi.fn(async () => {
                throw refuse(409, 'run_not_running', {})
            })
        })
        const { result: hook } = renderHook(() => useSessionRestartAll(api))

        await act(async () => { await hook.current.start() })
        await act(async () => { await hook.current.cancel() })

        expect(hook.current.stage).toBe('done')
        expect(hook.current.error).toBeNull()
        expect(hook.current.run?.done).toBe(2)
    })

    it('keeps asking, further apart each time, and never gives up without saying so', async () => {
        const getSessionRestartRun = vi.fn(async (_runId: string, _options?: { signal?: AbortSignal }): Promise<SessionRestartRun> => {
            throw new ApiError('HTTP 502', 502, 'bad_gateway', '')
        })
        const api = createApi({
            runSessionRestartAll: vi.fn(async () => ({ runId: 'restart-1', status: 'queued' as const })),
            getSessionRestartRun
        })
        const { result: hook } = renderHook(() => useSessionRestartAll(api))

        await act(async () => { await hook.current.start() })
        // 1 s → 2 s → 4 s → 8 s → 16 s: a tunnel that drops for a few seconds is waited out.
        await act(async () => { await vi.advanceTimersByTimeAsync(SESSION_RESTART_POLL_MS - 1) })
        expect(getSessionRestartRun).toHaveBeenCalledTimes(1)
        await act(async () => { await vi.advanceTimersByTimeAsync(1) })
        expect(getSessionRestartRun).toHaveBeenCalledTimes(2)
        await act(async () => { await vi.advanceTimersByTimeAsync(2 * SESSION_RESTART_POLL_MS - 1) })
        expect(getSessionRestartRun).toHaveBeenCalledTimes(2)
        await act(async () => { await vi.advanceTimersByTimeAsync(1) })
        expect(getSessionRestartRun).toHaveBeenCalledTimes(3)

        await act(async () => { await vi.advanceTimersByTimeAsync(SESSION_RESTART_POLL_MAX_MS * 4) })
        expect(getSessionRestartRun).toHaveBeenCalledTimes(SESSION_RESTART_POLL_RETRIES)
        // The page gave up asking but the run is still the hub's: it says so, rather than pretending nothing happened.
        expect(hook.current.error).toBeInstanceOf(ApiError)
        expect(hook.current.stage).toBe('running')
        expect(hook.current.watching).toBe(false)

        // ...and it can be asked again from there.
        getSessionRestartRun.mockResolvedValueOnce(run({ state: 'done', done: 2 }))
        await act(async () => { hook.current.resumeWatching() })
        await vi.waitFor(() => expect(hook.current.stage).toBe('done'))
        expect(hook.current.error).toBeNull()
    })

    it('stops asking when a poll is refused as unauthorized', async () => {
        const getSessionRestartRun = vi.fn(async () => {
            throw new ApiError('HTTP 401', 401, 'unauthorized', '{}')
        })
        const api = createApi({
            runSessionRestartAll: vi.fn(async () => ({ runId: 'restart-1', status: 'queued' as const })),
            getSessionRestartRun
        })
        const { result: hook } = renderHook(() => useSessionRestartAll(api))

        await act(async () => { await hook.current.start() })
        await act(async () => { await vi.advanceTimersByTimeAsync(SESSION_RESTART_POLL_MS * 10) })

        expect(getSessionRestartRun).toHaveBeenCalledTimes(1)
        expect(hook.current.error).toBeInstanceOf(ApiError)
    })

    it('reads a run the hub has dropped as an answer, not as a poll to retry', async () => {
        // A run is dropped for its age and count. The page used to read the 404 as a transient failure: 1 s → 2 s → 4 s
        // → 8 s → 16 s of asking about a run that had been over for half an hour, and then "keep watching" a run whose
        // per-session results were gone (2026-12-11 audit, R2-01). The hub answers `410 run_expired` with the run.
        const expired = run({
            state: 'done',
            done: 2,
            results: [result('session-a', 'restarted'), result('session-b', 'skipped')],
        })
        const getSessionRestartRun = vi.fn(async () => {
            throw new ApiError('HTTP 410', 410, 'run_expired', JSON.stringify({ code: 'run_expired', run: expired }))
        })
        const api = createApi({
            runSessionRestartAll: vi.fn(async () => ({ runId: 'restart-1', status: 'queued' as const })),
            getSessionRestartRun
        })
        const { result: hook } = renderHook(() => useSessionRestartAll(api))

        await act(async () => { await hook.current.start() })
        await act(async () => { await Promise.resolve() })

        // One question, and the page has the run: how it ended, with the rows it was promised.
        expect(getSessionRestartRun).toHaveBeenCalledTimes(1)
        expect(hook.current.stage).toBe('done')
        expect(hook.current.run?.results.map((row) => row.status)).toEqual(['restarted', 'skipped'])
        expect(hook.current.error).toBeNull()
        expect(hook.current.watching).toBe(false)
    })

    it('gives up on a run id the hub has never heard of, instead of asking half a minute for it', async () => {
        const getSessionRestartRun = vi.fn(async () => {
            throw new ApiError('HTTP 404', 404, 'run_not_found', JSON.stringify({ code: 'run_not_found' }))
        })
        const api = createApi({
            runSessionRestartAll: vi.fn(async () => ({ runId: 'restart-1', status: 'queued' as const })),
            getSessionRestartRun
        })
        const { result: hook } = renderHook(() => useSessionRestartAll(api))

        await act(async () => { await hook.current.start() })
        await act(async () => { await vi.advanceTimersByTimeAsync(SESSION_RESTART_POLL_MS * 2) })

        expect(getSessionRestartRun).toHaveBeenCalledTimes(1)
        expect(hook.current.error).toBeInstanceOf(ApiError)
        expect(hook.current.stage).toBe('running')
        expect(hook.current.watching).toBe(false)
    })

    it('says a run that ran out of time as one', async () => {
        const api = createApi({
            runSessionRestartAll: vi.fn(async () => ({ runId: 'restart-1', status: 'queued' as const })),
            getSessionRestartRun: vi.fn(async () => run({
                state: 'timed_out',
                done: 1,
                results: [result('session-a', 'restarted'), result('session-b', 'queued')]
            }))
        })
        const { result: hook } = renderHook(() => useSessionRestartAll(api))

        await act(async () => { await hook.current.start() })
        await act(async () => { await Promise.resolve() })

        // A run cut short is not a run that finished: the page says so, and the sessions it never reached are named.
        expect(hook.current.stage).toBe('timed_out')
        expect(hook.current.run?.results[1]).toMatchObject({ status: 'skipped', code: 'run_timed_out' })
    })

    it('picks up a run another page left going when the dialog opens', async () => {
        const getCurrentSessionRestartRun = vi.fn(async (_options?: { signal?: AbortSignal }) =>
            run({ runId: 'restart-elsewhere', done: 1 }))
        const getSessionRestartRun = vi.fn(async () => run({ runId: 'restart-elsewhere', done: 1 }))
        const api = createApi({ getCurrentSessionRestartRun, getSessionRestartRun })
        const { result: hook } = renderHook(() => useSessionRestartAll(api))

        act(() => { hook.current.ask() })
        expect(hook.current.stage).toBe('confirm')

        await act(async () => { await Promise.resolve() })
        expect(hook.current.stage).toBe('running')
        expect(callArg(getSessionRestartRun)).toBe('restart-elsewhere')
        // The current-run probe is abortable too: closing the dialog does not leave it to run out its read wait.
        expect((callArg(getCurrentSessionRestartRun) as { signal?: AbortSignal } | undefined)?.signal)
            .toBeInstanceOf(AbortSignal)
    })

    it('does not begin a watcher when the answer lands after the page is gone', async () => {
        let resolveStart: (value: { runId: string; status: 'queued' }) => void = () => {}
        const runSessionRestartAll = vi.fn(() => new Promise<{ runId: string; status: 'queued' }>((resolve) => {
            resolveStart = resolve
        }))
        const getSessionRestartRun = vi.fn(async () => run())
        const api = createApi({ runSessionRestartAll, getSessionRestartRun })
        const { result: hook, unmount } = renderHook(() => useSessionRestartAll(api))

        let started: Promise<void> = Promise.resolve()
        act(() => { started = hook.current.start() })
        expect(hook.current.stage).toBe('starting')

        unmount()
        await act(async () => {
            resolveStart({ runId: 'restart-1', status: 'queued' })
            await started
        })
        await act(async () => { await vi.advanceTimersByTimeAsync(SESSION_RESTART_POLL_MS * 5) })

        // The cleanup on unmount only stops the watcher that exists; a watcher begun by a late answer is one nobody
        // would ever stop, and it polled once a second until the run ended (2026-12-11 audit).
        expect(getSessionRestartRun).not.toHaveBeenCalled()
    })

    it('does not take up a run when the dialog was closed before the probe answered', async () => {
        let resolveCurrent: (value: SessionRestartRun | null) => void = () => {}
        const getCurrentSessionRestartRun = vi.fn(() => new Promise<SessionRestartRun | null>((resolve) => {
            resolveCurrent = resolve
        }))
        const getSessionRestartRun = vi.fn(async () => run())
        const api = createApi({ getCurrentSessionRestartRun, getSessionRestartRun })
        const { result: hook } = renderHook(() => useSessionRestartAll(api))

        act(() => { hook.current.ask() })
        // Esc, the backdrop, or "Cancel": the dialog is closed while the probe is on its way.
        act(() => { hook.current.dismiss() })
        expect(hook.current.stage).toBe('idle')

        await act(async () => { resolveCurrent(run({ runId: 'restart-elsewhere' })) })
        await act(async () => { await vi.advanceTimersByTimeAsync(SESSION_RESTART_POLL_MS * 5) })

        expect(hook.current.stage).toBe('idle')
        expect(getSessionRestartRun).not.toHaveBeenCalled()
    })

    it('aborts the request in flight when the page is closed', async () => {
        let seen: AbortSignal | undefined
        const getSessionRestartRun = vi.fn((_runId: string, options?: { signal?: AbortSignal }) => {
            seen = options?.signal
            return new Promise<SessionRestartRun>(() => {})
        })
        const api = createApi({
            runSessionRestartAll: vi.fn(async () => ({ runId: 'restart-1', status: 'queued' as const })),
            getSessionRestartRun
        })
        const { result: hook, unmount } = renderHook(() => useSessionRestartAll(api))

        await act(async () => { await hook.current.start() })
        expect(seen?.aborted).toBe(false)

        unmount()
        // Left in flight, the request holds a connection and keeps the hub walking every session for the full read
        // wait with nobody listening (2026-12-11 audit).
        expect(seen?.aborted).toBe(true)
    })

    it('clears the exact record the plan named, then reads the plan again', async () => {
        // The meter outlived the restart and the confirm could only describe it (2026-12-11 audit, I-4). `clear-stale`
        // compares key, generation, start and heartbeat, so the whole record goes over — and the plan is read again,
        // or the sentence next to the button keeps claiming a record that is gone.
        const meter = { sessionId: 'session-a', jobKey: 'import', runId: 'gen-1', startedAt: 10, heartbeatAt: 20 }
        const previewSessionRestartAll = vi.fn()
            .mockResolvedValueOnce({ total: 4, queued: 2, skipped: 2, byReason: {}, staleJobs: 1, staleMeters: [meter] })
            .mockResolvedValueOnce({ total: 4, queued: 2, skipped: 2, byReason: {}, staleJobs: 0 })
        const clearStaleSessionJob = vi.fn(async () => {})
        const api = createApi({ previewSessionRestartAll, clearStaleSessionJob })
        const { result: hook } = renderHook(() => useSessionRestartAll(api))

        await act(async () => { hook.current.ask({ machineIds: ['machine-a'] }) })
        await act(async () => { await Promise.resolve() })
        expect(hook.current.staleMeters).toEqual([meter])

        await act(async () => { await hook.current.clearStaleMeter(meter) })

        expect(clearStaleSessionJob).toHaveBeenCalledWith('session-a', {
            key: 'import',
            runId: 'gen-1',
            startedAt: 10,
            heartbeatAt: 20
        })
        expect(hook.current.meterClear).toEqual({ sessionId: 'session-a', outcome: 'cleared' })
        expect(hook.current.clearingMeter).toBeNull()
        // Read again with the same ask: the plan says the meter is gone, and nothing is listed any more.
        expect(previewSessionRestartAll).toHaveBeenCalledTimes(2)
        expect(previewSessionRestartAll).toHaveBeenLastCalledWith(
            { machineIds: ['machine-a'], includeBusy: false },
            expect.anything()
        )
        expect(hook.current.preview?.staleJobs).toBe(0)
        expect(hook.current.staleMeters).toEqual([])
    })

    it('says a record moved on when the hub refuses it, not that the click failed', async () => {
        // `409 job_changed` is the hub saying what it holds now — a key reused by a newer run, a heartbeat that moved.
        // The plan is read again so the list says what the hub has, and the answer is told as information.
        const meter = { sessionId: 'session-a', jobKey: 'import', runId: 'gen-1', startedAt: 10, heartbeatAt: 20 }
        const previewSessionRestartAll = vi.fn(async () => ({
            total: 4, queued: 2, skipped: 2, byReason: {}, staleJobs: 1, staleMeters: [meter]
        }))
        const api = createApi({
            previewSessionRestartAll,
            clearStaleSessionJob: vi.fn(async () => { throw refuse(409, 'job_changed', {}) })
        })
        const { result: hook } = renderHook(() => useSessionRestartAll(api))

        await act(async () => { hook.current.ask() })
        await act(async () => { await Promise.resolve() })
        await act(async () => { await hook.current.clearStaleMeter(meter) })

        expect(hook.current.meterClear).toEqual({ sessionId: 'session-a', outcome: 'changed' })
        expect(previewSessionRestartAll).toHaveBeenCalledTimes(2)
        // The record the hub still holds is the one it listed: nothing is dropped from the page on a refusal.
        expect(hook.current.staleMeters).toEqual([meter])
    })

    it('says a clear did not come off when the ask itself failed', async () => {
        const meter = { sessionId: 'session-a', jobKey: 'import', runId: 'gen-1', startedAt: 10, heartbeatAt: 20 }
        const previewSessionRestartAll = vi.fn(async () => ({ total: 1, queued: 1, skipped: 0, byReason: {}, staleJobs: 1, staleMeters: [meter] }))
        const api = createApi({
            previewSessionRestartAll,
            clearStaleSessionJob: vi.fn(async () => { throw refuse(503, 'hub_not_connected', {}) })
        })
        const { result: hook } = renderHook(() => useSessionRestartAll(api))

        await act(async () => { hook.current.ask() })
        await act(async () => { await Promise.resolve() })
        await act(async () => { await hook.current.clearStaleMeter(meter) })

        expect(hook.current.meterClear).toEqual({ sessionId: 'session-a', outcome: 'failed' })
        expect(hook.current.clearingMeter).toBeNull()
        // Still asked again: a hub that could not answer one write may answer the next read, and a page that stopped
        // reading would keep whatever it happened to hold.
        expect(previewSessionRestartAll).toHaveBeenCalledTimes(2)
    })

    it('re-reads the plan with the confirm\'s box as it was left', async () => {
        // The box changes what would be queued. A refresh that reset it to off would show the untouched numbers under a
        // box the operator had already ticked.
        const meter = { sessionId: 'session-a', jobKey: 'import', runId: 'gen-1', startedAt: 10, heartbeatAt: 20 }
        const previewSessionRestartAll = vi.fn(async () => ({ total: 4, queued: 3, skipped: 1, byReason: {}, staleJobs: 1, staleMeters: [meter] }))
        const api = createApi({ previewSessionRestartAll, clearStaleSessionJob: vi.fn(async () => {}) })
        const { result: hook } = renderHook(() => useSessionRestartAll(api))

        await act(async () => { hook.current.ask() })
        await act(async () => { await hook.current.previewPlan(true) })
        await act(async () => { await hook.current.clearStaleMeter(meter) })

        expect(previewSessionRestartAll).toHaveBeenLastCalledWith(
            { includeBusy: true },
            expect.anything()
        )
    })

    it('says nothing of its own when the ask is refused', async () => {
        const api = createApi({
            runSessionRestartAll: vi.fn(async () => {
                throw refuse(403, 'namespace_forbidden', {})
            })
        })
        const { result: hook } = renderHook(() => useSessionRestartAll(api))

        await act(async () => {
            await expect(hook.current.start()).rejects.toBeInstanceOf(ApiError)
        })

        // The confirm dialog is what asked, and it says why. Two sources for one sentence showed it twice (2026-12-11
        // audit): once in the confirm, and again the next time the stage moved.
        expect(hook.current.stage).toBe('confirm')
        expect(hook.current.error).toBeNull()
    })
})
