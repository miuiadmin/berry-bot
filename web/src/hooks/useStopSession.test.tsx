import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, ApiTimeoutError, type ApiClient } from '@/api/client'
import type { ForceStopResponse } from '@berry/protocol/schemas'
import { noteStreamHandshake, noteStreamOpened, resetStreamLive } from '@/lib/streamLive'
import {
    FORCE_STOP_DEADLINE_MS,
    STOP_FORCE_AFTER_MS,
    STOP_RESEND_AFTER_STREAM_MS,
    STOP_RESEND_DELAYS_MS,
    stopLeftRowsWaiting,
    useStopSession,
    type UseStopSessionInput,
} from './useStopSession'

type Toast = { key?: string; title: string; body: string; action?: { label: string; onClick: () => void }; durationMs: number | null }

const mocks = vi.hoisted(() => ({
    addToast: vi.fn(),
    dismissToast: vi.fn(),
    toasts: [] as Toast[],
    /** The key translated, with what was put into it. */
    translate: vi.fn((key: string, params?: Record<string, string | number>) => (
        params ? `${key}:${JSON.stringify(params)}` : key
    )),
}))

vi.mock('@/lib/use-translation', () => ({ useTranslation: () => ({ t: mocks.translate }) }))
vi.mock('@/lib/toast-context', () => ({
    useOptionalToast: () => ({ toasts: mocks.toasts, addToast: mocks.addToast, dismissToast: mocks.dismissToast }),
}))

const abortFailsWith = (status: number, code: string) => {
    const api = { abortSession: vi.fn(), forceStopSession: vi.fn() } as unknown as ApiClient
    vi.mocked(api.abortSession).mockRejectedValue(new ApiError(`HTTP ${status}`, status, code))
    return api
}
const stopped: ForceStopResponse = { ok: true, outcome: 'aborted', pausedTasks: 0 }

/** What the hub says of the session as the test goes on: `running` is its word for whether the turn is on. */
function setup(overrides: Partial<UseStopSessionInput> = {}, apiOverride?: ApiClient) {
    const api = apiOverride ?? {
        abortSession: vi.fn().mockResolvedValue(undefined),
        forceStopSession: vi.fn().mockResolvedValue(stopped),
    } as unknown as ApiClient
    const sendParked = vi.fn().mockResolvedValue(undefined)
    const onAborted = vi.fn()
    const view = renderHook((props: Partial<UseStopSessionInput>) => useStopSession({
        api,
        sessionId: 'session-1',
        running: true,
        canKill: true,
        parkedCount: 0,
        sendParked,
        onAborted,
        ...props,
    }), { initialProps: overrides })
    /** The session as the hub reports it next; what the test began with stays. */
    const rerender = (props: Partial<UseStopSessionInput>) => act(() => { view.rerender({ ...overrides, ...props }) })
    /** Let the hub's answers land. */
    const settled = async () => { await act(async () => {}) }
    /** Let time pass, with what it sets off. */
    const pass = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }) }
    return { ...view, api, sendParked, onAborted, rerender, settled, pass }
}

/** A hub nothing reaches: every request fails at once, as when a proxy refuses the connection. */
function theLineIsDown() {
    const fail = () => new Promise<never>((_resolve, reject) => { reject(new TypeError('Failed to fetch')) })
    return {
        abortSession: vi.fn(fail),
        forceStopSession: vi.fn(fail),
    } as unknown as ApiClient
}

/** A hub that hears everything and ends the turn when asked. */
function theLineIsBack() {
    return {
        abortSession: vi.fn().mockResolvedValue(undefined),
        forceStopSession: vi.fn().mockResolvedValue(stopped),
    } as unknown as ApiClient
}

/** A stream of the page's connects and the hub's handshake lands on it: the line is back. */
const streamComesBack = () => act(() => { noteStreamOpened(); noteStreamHandshake({}) })

/** The notice as last put up. */
const notice = (): Toast | undefined => mocks.addToast.mock.calls.at(-1)?.[0] as Toast | undefined
const noticesFor = () => mocks.addToast.mock.calls.map((call) => (call[0] as Toast).title)

describe('useStopSession', () => {
    beforeEach(() => {
        mocks.addToast.mockReset()
        mocks.dismissToast.mockReset()
        mocks.toasts = []
        vi.useFakeTimers()
    })
    afterEach(() => {
        vi.useRealTimers()
    })

    it('the notice is up at once, before the hub has answered, and says Stop again does nothing', async () => {
        let answer!: () => void
        const api = { abortSession: vi.fn(() => new Promise<void>((resolve) => { answer = resolve })), forceStopSession: vi.fn() } as unknown as ApiClient
        const h = setup({}, api)
        expect(h.result.current.phase).toBeNull()
        expect(mocks.addToast).not.toHaveBeenCalled()

        act(() => { h.result.current.stop() })
        expect(h.result.current.phase).toBe('stopping')
        expect(h.result.current.busy).toBe(true)
        expect(notice()).toMatchObject({
            key: 'stop:session-1',
            title: 'stopNotice.stopping',
            body: 'stopNotice.stoppingBody',
            action: { label: 'stopNotice.force' },
            durationMs: null,
        })
        act(() => { h.result.current.stop() })
        expect(api.abortSession).toHaveBeenCalledTimes(1)

        // The hub took the abort. That alone does not make the session stopped.
        await act(async () => { answer() })
        expect(h.onAborted).toHaveBeenCalledTimes(1)
        expect(h.result.current.phase).toBe('stopping')
        expect(api.forceStopSession).not.toHaveBeenCalled()
    })

    it('is stopped when the hub says the turn is over, and the notice goes by itself', async () => {
        const h = setup()
        act(() => { h.result.current.stop() })
        await h.settled()
        h.rerender({ running: false })
        expect(h.result.current.phase).toBe('stopped')
        expect(h.result.current.busy).toBe(false)
        expect(h.result.current.parkedAtOnce).toBe(true)
        expect(notice()).toMatchObject({ title: 'stopNotice.stopped', body: '', durationMs: 2_000 })
        expect(vi.mocked(h.api.forceStopSession)).not.toHaveBeenCalled()
    })

    it('five seconds on, an agent still running is made to stop', async () => {
        let answer!: (response: ForceStopResponse) => void
        const api = {
            abortSession: vi.fn().mockResolvedValue(undefined),
            forceStopSession: vi.fn(() => new Promise<ForceStopResponse>((resolve) => { answer = resolve })),
        } as unknown as ApiClient
        const h = setup({}, api)
        act(() => { h.result.current.stop() })
        await h.pass(STOP_FORCE_AFTER_MS - 1)
        expect(h.result.current.phase).toBe('stopping')
        await h.pass(1)
        expect(h.result.current.phase).toBe('forcing')
        expect(notice()).toMatchObject({ title: 'stopNotice.forcing', durationMs: null })
        expect(vi.mocked(h.api.forceStopSession)).toHaveBeenCalledTimes(1)
        expect(vi.mocked(h.api.forceStopSession)).toHaveBeenCalledWith('session-1', { kill: true })
        expect(h.result.current.busy).toBe(true)

        await act(async () => { answer({ ok: true, outcome: 'killed', pausedTasks: 2 }) })
        await h.settled()
        expect(h.result.current.phase).toBe('forced')
        expect(notice()).toMatchObject({
            title: 'stopNotice.forced',
            body: 'stopNotice.forcedBody stopNotice.forcedTasks:{"count":2}',
            durationMs: 8_000,
        })
    })

    it('a stop let go when the next prompt is sent does not force-stop the turn that prompt starts', async () => {
        // 2026-12-29: Stop pressed on a leftover child-agent state (nothing to cancel),
        // then "咋样" sent — the stop's five-second force killed the new turn.
        const h = setup({ running: true })
        act(() => { h.result.current.stop() })
        await h.settled()
        expect(h.result.current.phase).toBe('stopping')
        act(() => { h.result.current.release() })
        expect(h.result.current.phase).toBeNull()
        expect(h.result.current.owed).toBe(false)
        // The new prompt's turn runs on (running stays true) — the old stop is gone.
        await h.pass(STOP_FORCE_AFTER_MS + 100)
        expect(vi.mocked(h.api.forceStopSession)).not.toHaveBeenCalled()
        expect(vi.mocked(h.api.abortSession)).toHaveBeenCalledTimes(1)
        expect(mocks.dismissToast).toHaveBeenCalled()
    })

    it('the process is ended only on the word that the session can be resumed', async () => {
        const h = setup({ canKill: false })
        act(() => { h.result.current.stop() })
        await h.pass(STOP_FORCE_AFTER_MS)
        expect(vi.mocked(h.api.forceStopSession)).toHaveBeenCalledWith('session-1', { kill: false })
    })

    it('an abort nothing took has the hub end the process at once, without the five seconds', async () => {
        for (const [status, code] of [[503, 'rpc_target_missing'], [503, 'engine_unresponsive']] as const) {
            const api = abortFailsWith(status, code)
            vi.mocked(api.forceStopSession).mockResolvedValue({ ok: true, outcome: 'killed', pausedTasks: 0 })
            const h = setup({}, api)
            act(() => { h.result.current.stop() })
            await h.settled()
            expect(h.result.current.phase).toBe('forced')
            expect(api.forceStopSession).toHaveBeenCalledTimes(1)
            h.unmount()
        }
    })

    it('a session the hub already calls inactive is stopped', async () => {
        const api = abortFailsWith(409, 'session_inactive')
        const h = setup({}, api)
        act(() => { h.result.current.stop() })
        await h.settled()
        expect(h.result.current.phase).toBe('stopped')
        expect(api.forceStopSession).not.toHaveBeenCalled()
    })

    it('the notice\'s "force" ends the process now', () => {
        const h = setup()
        act(() => { h.result.current.stop() })
        act(() => { h.result.current.force() })
        expect(h.result.current.phase).toBe('forcing')
        expect(vi.mocked(h.api.forceStopSession)).toHaveBeenCalledTimes(1)
        // …once, however many times it is pressed
        act(() => { h.result.current.force() })
        expect(vi.mocked(h.api.forceStopSession)).toHaveBeenCalledTimes(1)
    })

    it.each([
        ['already-idle', 'stopped'], ['aborted', 'stopped'], ['killed', 'forced'], ['detached', 'detached'],
    ] as const)('the hub\'s "%s" is shown as %s, with what is parked in the queue', async (outcome, phase) => {
        const h = setup({ parkedCount: 2 })
        vi.mocked(h.api.forceStopSession).mockResolvedValue({ ok: true, outcome, pausedTasks: 0 })
        act(() => { h.result.current.stop() })
        await h.pass(STOP_FORCE_AFTER_MS)
        await h.settled()
        expect(h.result.current.phase).toBe(phase)
        expect(notice()).toMatchObject({
            title: `stopNotice.${phase}`,
            body: expect.stringContaining('stopNotice.stoppedParked:{"count":2}'),
            action: { label: 'stopNotice.send' },
            durationMs: null,
        })
        expect(stopLeftRowsWaiting(phase)).toBe(true)
    })

    it('keeps the notice when its own Force stop is pressed, though a toast takes itself down as its button is pressed', async () => {
        let answer!: (response: ForceStopResponse) => void
        const api = {
            abortSession: vi.fn().mockResolvedValue(undefined),
            forceStopSession: vi.fn(() => new Promise<ForceStopResponse>((resolve) => { answer = resolve })),
        } as unknown as ApiClient
        const h = setup({}, api)
        act(() => { h.result.current.stop() })
        // The notice is up.
        mocks.toasts = [{ key: 'stop:session-1', title: 'stopNotice.stopping', body: '', durationMs: null }]
        h.rerender({})
        await act(async () => {
            // What the toast does around its button: down first, then the press.
            mocks.toasts = []
            h.result.current.force()
        })
        expect(h.result.current.phase).toBe('forcing')
        expect(notice()?.title).toBe('stopNotice.forcing')
        await act(async () => { answer({ ok: true, outcome: 'killed', pausedTasks: 0 }) })
        expect(h.result.current.phase).toBe('forced')
        expect(notice()?.title).toBe('stopNotice.forced')
    })

    it('"send" sends what is parked and closes the notice', async () => {
        const h = setup({ parkedCount: 1 })
        act(() => { h.result.current.stop() })
        await h.settled()
        h.rerender({ running: false })
        expect(notice()?.action?.label).toBe('stopNotice.send')
        act(() => { notice()?.action?.onClick() })
        expect(h.sendParked).toHaveBeenCalledTimes(1)
        expect(mocks.dismissToast).toHaveBeenCalledWith('stop:session-1')
    })

    it('a stop the hub could not make is said, and can be asked for again', async () => {
        const h = setup()
        vi.mocked(h.api.forceStopSession).mockRejectedValueOnce(new Error('hub gone'))
        act(() => { h.result.current.stop() })
        await h.pass(STOP_FORCE_AFTER_MS)
        await h.settled()
        expect(h.result.current.phase).toBe('failed')
        expect(h.result.current.busy).toBe(false)
        expect(notice()).toMatchObject({ title: 'stopNotice.failed', action: { label: 'stopNotice.retry' }, durationMs: null })
        expect(h.result.current.parkedAtOnce).toBe(false)

        act(() => { h.result.current.retry() })
        expect(h.result.current.phase).toBe('forcing')
        await h.settled()
        expect(h.result.current.phase).toBe('stopped')
        expect(vi.mocked(h.api.forceStopSession)).toHaveBeenCalledTimes(2)
    })

    it('a hub that does not answer in time is a failed stop', async () => {
        const api = {
            abortSession: vi.fn().mockResolvedValue(undefined),
            forceStopSession: vi.fn(() => new Promise<ForceStopResponse>(() => {})),
        } as unknown as ApiClient
        const h = setup({}, api)
        act(() => { h.result.current.stop() })
        await h.pass(STOP_FORCE_AFTER_MS)
        await h.pass(FORCE_STOP_DEADLINE_MS - 1)
        expect(h.result.current.phase).toBe('forcing')
        await h.pass(1)
        expect(h.result.current.phase).toBe('failed')
    })

    it('a session that stopped after all is not left as one that could not be stopped', async () => {
        const api = abortFailsWith(503, 'rpc_target_missing')
        vi.mocked(api.forceStopSession).mockRejectedValue(new Error('hub gone'))
        const h = setup({}, api)
        act(() => { h.result.current.stop() })
        await h.settled()
        expect(h.result.current.phase).toBe('failed')
        h.rerender({ running: false })
        expect(h.result.current.phase).toBe('stopped')
    })

    it('a stop that could only be marked here keeps its notice when the turn comes back, and stops parking rows', async () => {
        const api = abortFailsWith(503, 'rpc_target_missing')
        vi.mocked(api.forceStopSession).mockResolvedValue({ ok: true, outcome: 'detached', pausedTasks: 0 })
        const h = setup({ parkedCount: 1 }, api)
        act(() => { h.result.current.stop() })
        await h.settled()
        expect(h.result.current.phase).toBe('detached')
        expect(h.result.current.parkedAtOnce).toBe(true)
        mocks.dismissToast.mockClear()
        // The machine answered the heartbeat with the turn still on, and the hub showed the session stopped for a moment.
        h.rerender({ running: false })
        h.rerender({ running: true })
        expect(h.result.current.phase).toBe('detached')
        expect(h.result.current.parkedAtOnce).toBe(false)
        expect(h.result.current.busy).toBe(false)
        expect(mocks.dismissToast).not.toHaveBeenCalled()
        // The user tries again: a new stop, and its notice.
        act(() => { h.result.current.stop() })
        expect(h.result.current.phase).toBe('stopping')
        expect(notice()?.title).toBe('stopNotice.stopping')
    })

    it('the notice of a stopped session is over once the agent works again', async () => {
        const h = setup()
        act(() => { h.result.current.stop() })
        await h.settled()
        h.rerender({ running: false })
        expect(h.result.current.phase).toBe('stopped')
        mocks.dismissToast.mockClear()
        h.rerender({ running: true })
        expect(h.result.current.phase).toBeNull()
        expect(h.result.current.parkedAtOnce).toBe(false)
        expect(mocks.dismissToast).toHaveBeenCalledWith('stop:session-1')
    })

    it('a notice closed from the toast stays closed for the rest of that stop, unless the stop fails', async () => {
        const h = setup({ parkedCount: 1 })
        act(() => { h.result.current.stop() })
        await h.settled()
        h.rerender({ running: false })
        expect(noticesFor()).toContain('stopNotice.stopped')
        // Up, and closed by the user
        mocks.toasts = [{ key: 'stop:session-1', title: 'stopNotice.stopped', body: '', durationMs: null }]
        h.rerender({ running: false })
        mocks.toasts = []
        mocks.addToast.mockClear()
        h.rerender({ parkedCount: 3 })
        expect(mocks.addToast).not.toHaveBeenCalled()

        // The next stop is a new notice
        mocks.toasts = []
        h.rerender({ running: true })
        act(() => { h.result.current.stop() })
        expect(notice()?.title).toBe('stopNotice.stopping')
        h.unmount()
    })

    it('with nothing to ask, the stop is failed at once', async () => {
        const h = setup({ api: null })
        act(() => { h.result.current.stop() })
        await h.settled()
        expect(h.result.current.phase).toBe('failed')
        expect(notice()?.title).toBe('stopNotice.failed')
    })

    it('the notice goes with the view; the stop itself is not held up by that', () => {
        const h = setup()
        act(() => { h.result.current.stop() })
        h.unmount()
        expect(mocks.dismissToast).toHaveBeenCalledWith('stop:session-1')
    })
})

describe('a stop the line swallowed', () => {
    beforeEach(() => {
        mocks.addToast.mockReset()
        mocks.dismissToast.mockReset()
        mocks.toasts = []
        vi.useFakeTimers()
    })
    afterEach(() => {
        vi.useRealTimers()
        resetStreamLive()
    })

    it('both requests failing at once is a failed stop, and the notice says it will be tried again once the line is back', async () => {
        const api = theLineIsDown()
        const h = setup({}, api)
        act(() => { h.result.current.stop() })
        await h.settled()
        expect(h.result.current.phase).toBe('failed')
        expect(api.forceStopSession).toHaveBeenCalledTimes(1)
        expect(notice()).toMatchObject({ title: 'stopNotice.failed', body: 'stopNotice.failedLineBody', action: { label: 'stopNotice.retry' } })
    })

    it('is asked again once a stream of the page is back, and goes on from there', async () => {
        const api = theLineIsDown()
        const h = setup({}, api)
        act(() => { h.result.current.stop() })
        await h.settled()
        expect(api.abortSession).toHaveBeenCalledTimes(1)

        vi.mocked(api.abortSession).mockResolvedValue(undefined)
        streamComesBack()
        // A breath for the events the stream replayed to say whether the turn is still on.
        await h.pass(STOP_RESEND_AFTER_STREAM_MS - 1)
        expect(api.abortSession).toHaveBeenCalledTimes(1)
        await h.pass(1)
        expect(api.abortSession).toHaveBeenCalledTimes(2)
        expect(h.result.current.phase).toBe('stopping')
        expect(notice()).toMatchObject({ title: 'stopNotice.stopping', action: { label: 'stopNotice.force' } })
        expect(h.onAborted).toHaveBeenCalledTimes(1)

        // The hub says the turn is over.
        h.rerender({ running: false })
        expect(h.result.current.phase).toBe('stopped')
        await h.pass(STOP_RESEND_AFTER_STREAM_MS * 2)
        expect(api.abortSession).toHaveBeenCalledTimes(2)
        expect(api.forceStopSession).toHaveBeenCalledTimes(1)
        h.unmount()
    })

    it('is asked again on its own after a while with no stream to say the line is back, each time the line fails again, up to four times', async () => {
        const api = theLineIsDown()
        const h = setup({}, api)
        act(() => { h.result.current.stop() })
        await h.settled()
        let asked = 1
        for (const delay of STOP_RESEND_DELAYS_MS) {
            await h.pass(delay - 1)
            expect(api.abortSession).toHaveBeenCalledTimes(asked)
            await h.pass(1)
            asked += 1
            expect(api.abortSession).toHaveBeenCalledTimes(asked)
            await h.settled()
        }
        expect(asked).toBe(5)
        // The notice stays as it was all along: one failed stop, not five.
        expect(h.result.current.phase).toBe('failed')
        expect(notice()).toMatchObject({ title: 'stopNotice.failed' })
        // That is all that is asked on its own; a stream coming back is still heard.
        await h.pass(STOP_RESEND_DELAYS_MS.at(-1)! * 3)
        expect(api.abortSession).toHaveBeenCalledTimes(5)
        vi.mocked(api.abortSession).mockResolvedValue(undefined)
        streamComesBack()
        await h.pass(STOP_RESEND_AFTER_STREAM_MS)
        expect(api.abortSession).toHaveBeenCalledTimes(6)
        expect(h.result.current.phase).toBe('stopping')
        h.unmount()
    })

    it('is asked again at once when the browser says the network is back', async () => {
        const api = theLineIsDown()
        const h = setup({}, api)
        act(() => { h.result.current.stop() })
        await h.settled()
        vi.mocked(api.abortSession).mockResolvedValue(undefined)
        await act(async () => { window.dispatchEvent(new Event('online')) })
        await h.settled()
        expect(api.abortSession).toHaveBeenCalledTimes(2)
        expect(h.result.current.phase).toBe('stopping')
        h.unmount()
    })

    it('is not asked again once its notice is closed: that is the user letting it be', async () => {
        const api = theLineIsDown()
        const h = setup({}, api)
        act(() => { h.result.current.stop() })
        await h.settled()
        act(() => { h.result.current.dismiss() })
        await h.pass(STOP_RESEND_DELAYS_MS.reduce((sum, ms) => sum + ms, 0) * 2)
        streamComesBack()
        await h.pass(STOP_RESEND_AFTER_STREAM_MS * 2)
        expect(api.abortSession).toHaveBeenCalledTimes(1)
        expect(notice()).toMatchObject({ title: 'stopNotice.failed', body: 'stopNotice.failedLineBody' })
        // The notice was closed: nothing new is put up.
        mocks.addToast.mockClear()
        streamComesBack()
        await h.pass(STOP_RESEND_AFTER_STREAM_MS * 2)
        expect(mocks.addToast).not.toHaveBeenCalled()
        h.unmount()
    })

    it.each([
        ['the hub refused it', new ApiError('HTTP 500: {"error":"engine gone"}', 500, 'engine_unresponsive')],
        ['the hub said the session has nothing to stop', new ApiError('HTTP 409', 409, 'session_inactive')],
    ] as const)('is not asked again when %s: that is not the line', async (_case, error) => {
        const api = {
            abortSession: vi.fn().mockRejectedValue(new TypeError('Failed to fetch')),
            forceStopSession: vi.fn().mockRejectedValue(error),
        } as unknown as ApiClient
        const h = setup({}, api)
        act(() => { h.result.current.stop() })
        await h.settled()
        expect(h.result.current.phase).toBe('failed')
        expect(notice()).toMatchObject({ title: 'stopNotice.failed', body: '' })
        await h.pass(STOP_RESEND_DELAYS_MS.reduce((sum, ms) => sum + ms, 0) * 2)
        streamComesBack()
        await h.pass(STOP_RESEND_AFTER_STREAM_MS * 2)
        expect(api.abortSession).toHaveBeenCalledTimes(1)
        h.unmount()
    })

    it('is asked again when the page gave up waiting for the process to end: nothing came back, which is the line too', async () => {
        const api = {
            abortSession: vi.fn().mockRejectedValue(new TypeError('Failed to fetch')),
            forceStopSession: vi.fn(() => new Promise<ForceStopResponse>(() => {})),
        } as unknown as ApiClient
        const h = setup({}, api)
        act(() => { h.result.current.stop() })
        await h.pass(FORCE_STOP_DEADLINE_MS)
        expect(h.result.current.phase).toBe('failed')
        expect(notice()).toMatchObject({ title: 'stopNotice.failed', body: 'stopNotice.failedLineBody' })
        await h.pass(STOP_RESEND_DELAYS_MS[0]!)
        expect(api.abortSession).toHaveBeenCalledTimes(2)
        h.unmount()
    })

    it.each([
        ['the page stopped waiting for the process to end', new ApiTimeoutError('POST', 30_000)],
        ['a proxy answered for a hub it cannot reach', new ApiError('HTTP 502 Bad Gateway', 502)],
    ] as const)('is asked again when %s: the hub was not heard', async (_case, error) => {
        const api = {
            abortSession: vi.fn().mockRejectedValue(new TypeError('Failed to fetch')),
            forceStopSession: vi.fn().mockRejectedValue(error),
        } as unknown as ApiClient
        const h = setup({}, api)
        act(() => { h.result.current.stop() })
        await h.settled()
        expect(h.result.current.owed).toBe(true)
        vi.mocked(api.abortSession).mockResolvedValue(undefined)
        await h.pass(STOP_RESEND_DELAYS_MS[0]!)
        expect(api.abortSession).toHaveBeenCalledTimes(2)
        expect(h.result.current.phase).toBe('stopping')
        h.unmount()
    })

    it('with the session stopping on its own meanwhile is stopped, and nothing is asked again', async () => {
        const api = theLineIsDown()
        const h = setup({}, api)
        act(() => { h.result.current.stop() })
        await h.settled()
        streamComesBack()
        h.rerender({ running: false })
        await h.pass(STOP_RESEND_AFTER_STREAM_MS * 2)
        await h.pass(STOP_RESEND_DELAYS_MS.reduce((sum, ms) => sum + ms, 0))
        expect(h.result.current.phase).toBe('stopped')
        expect(api.abortSession).toHaveBeenCalledTimes(1)
    })

    it('asked for again by hand, the new attempt is not undone by the answer to the earlier ask', async () => {
        const api = theLineIsDown()
        let answer!: () => void
        const h = setup({}, api)
        act(() => { h.result.current.stop() })
        await h.settled()
        // The ask made on its own is out, and hangs.
        vi.mocked(api.abortSession).mockImplementationOnce(() => new Promise<void>((resolve) => { answer = resolve }))
        await act(async () => { window.dispatchEvent(new Event('online')) })
        expect(api.abortSession).toHaveBeenCalledTimes(2)
        // The user does not wait for it: Retry.
        vi.mocked(api.forceStopSession).mockResolvedValue({ ok: true, outcome: 'killed', pausedTasks: 0 })
        act(() => { h.result.current.retry() })
        await h.settled()
        expect(h.result.current.phase).toBe('forced')
        // The hung ask is heard after all: the stop is over, and it does not reopen it.
        await act(async () => { answer() })
        expect(h.result.current.phase).toBe('forced')
        await h.pass(STOP_FORCE_AFTER_MS)
        expect(api.abortSession).toHaveBeenCalledTimes(2)
        h.unmount()
    })

    it('goes with the view: nothing is asked for a session the user left', async () => {
        const api = theLineIsDown()
        const h = setup({}, api)
        act(() => { h.result.current.stop() })
        await h.settled()
        h.unmount()
        await act(async () => { await vi.advanceTimersByTimeAsync(STOP_RESEND_DELAYS_MS.reduce((sum, ms) => sum + ms, 0) * 2) })
        streamComesBack()
        expect(api.abortSession).toHaveBeenCalledTimes(1)
    })
})
