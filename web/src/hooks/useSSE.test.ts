import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@/types/api'
import type { Session } from '@/types/api'
import { readSessionWithLiveUpdates } from '@/lib/sessionDetailRead'
import { queryKeys } from '@/lib/query-keys'
import { BOT_INVALIDATION_DELAY_MS } from '@/hooks/queries/useBots'
import { isSubscriptionTornDown, resetSubscriptionLivenessForTests } from '@/lib/sseSubscriptionLiveness'
import { resetStreamLive, streamsAreLive, streamsTrusted } from '@/lib/streamLive'
import type { ApiClient } from '@/api/client'
import { clearMessageWindow, getMessageWindowState, subscribeMessageWindow } from '@/lib/message-window-store'
import {
    applySessionDetailPatch,
    isGlobalScopedMessageStreamEvent,
    isNewerVersionedPatch,
    isRenderIrrelevantPatch,
    isRenderIrrelevantSessionPatch,
    sameSessionSummaryMetadata,
    shouldInvalidateSessionListForEvent,
    useSSE,
    type SseConnectInfo
} from './useSSE'

describe('session summary metadata equality', () => {
    it('detects capability changes that control list actions', () => {
        const base = { path: '/p', host: 'h' }
        expect(sameSessionSummaryMetadata(base, { ...base, conversationHistory: { forkCurrent: true } })).toBe(false)
        expect(sameSessionSummaryMetadata(
            { ...base, conversationHistory: { forkCurrent: true } },
            { ...base, conversationHistory: { forkCurrent: true } },
        )).toBe(true)
    })
})

class FakeEventSource {
    static instances: FakeEventSource[] = []
    static readonly CONNECTING = 0
    static readonly OPEN = 1
    static readonly CLOSED = 2
    readonly url: string
    readyState = FakeEventSource.CONNECTING
    onopen: (() => void) | null = null
    onmessage: ((event: MessageEvent<string>) => void) | null = null
    onerror: ((error: unknown) => void) | null = null

    constructor(url: string) {
        this.url = url
        FakeEventSource.instances.push(this)
    }

    close(): void {
        this.readyState = FakeEventSource.CLOSED
    }

    simulateOpen(): void {
        this.readyState = FakeEventSource.OPEN
        this.onopen?.()
    }

    simulateMessage(data: unknown, lastEventId?: string): void {
        this.onmessage?.({ data: JSON.stringify(data), lastEventId } as MessageEvent<string>)
    }
}

function renderUseSSE(options?: {
    onDisconnect?: (reason: string) => void
    scope?: 'global' | 'full'
}) {
    const queryClient = new QueryClient()
    const wrapper = ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client: queryClient }, children)
    const hook = renderHook(() => useSSE({
        enabled: true,
        token: 'test-token',
        baseUrl: 'http://hub.test',
        subscription: { all: true },
        scope: options?.scope,
        onEvent: () => {},
        onDisconnect: options?.onDisconnect
    }), { wrapper })
    return { ...hook, queryClient }
}

describe('useSSE connection liveness (mobile suspend/resume)', () => {
    beforeEach(() => {
        vi.useFakeTimers()
        FakeEventSource.instances = []
        vi.stubGlobal('EventSource', FakeEventSource)
    })

    afterEach(() => {
        vi.unstubAllGlobals()
        vi.useRealTimers()
    })

    it('reconnects on visibility resume when a heartbeat interval was missed', () => {
        const onDisconnect = vi.fn()
        const { unmount } = renderUseSSE({ onDisconnect })

        expect(FakeEventSource.instances).toHaveLength(1)
        act(() => {
            FakeEventSource.instances[0]?.simulateOpen()
            FakeEventSource.instances[0]?.simulateMessage({ type: 'connection-changed', data: { status: 'connected', subscriptionId: 'sub-1', resume: 'ok' } })
        })

        // Silence for 50s: above the 45s visibility-resume threshold, below
        // the 60s watchdog threshold (HEARTBEAT_STALE_MS). A resume from
        // background must not trust this connection.
        act(() => { vi.advanceTimersByTime(50_000) })
        act(() => { document.dispatchEvent(new Event('visibilitychange')) })

        expect(onDisconnect).toHaveBeenCalledWith('visibility-recovery')
        expect(FakeEventSource.instances[0]?.readyState).toBe(FakeEventSource.CLOSED)

        // First reconnect attempt is immediate (jitter only)
        act(() => { vi.advanceTimersByTime(600) })
        expect(FakeEventSource.instances).toHaveLength(2)

        unmount()
    })

    it('keeps a fresh connection on visibility resume', () => {
        const onDisconnect = vi.fn()
        const { unmount } = renderUseSSE({ onDisconnect })

        act(() => {
            FakeEventSource.instances[0]?.simulateOpen()
            FakeEventSource.instances[0]?.simulateMessage({ type: 'connection-changed', data: { status: 'connected', subscriptionId: 'sub-1', resume: 'ok' } })
        })
        act(() => { vi.advanceTimersByTime(20_000) })
        act(() => { document.dispatchEvent(new Event('visibilitychange')) })

        expect(onDisconnect).not.toHaveBeenCalled()
        expect(FakeEventSource.instances).toHaveLength(1)

        unmount()
    })

    it('asks the hub for hold on every connection it opens', () => {
        const { unmount } = renderUseSSE()

        const holdOf = (index: number) => new URL(FakeEventSource.instances[index]!.url).searchParams.get('hold')
        expect(holdOf(0)).toBe('true')

        act(() => { FakeEventSource.instances[0]?.simulateOpen() })
        act(() => { FakeEventSource.instances[0]?.onerror?.({}) })
        act(() => { vi.advanceTimersByTime(600) })
        expect(FakeEventSource.instances).toHaveLength(2)
        expect(holdOf(1)).toBe('true')

        unmount()
    })

    it('does not reopen a stream the hub ended while the page was hidden, and reopens it as soon as the page is back', () => {
        // With `hold` the hub ends a stream a little after its page goes hidden — after ten seconds or
        // so, well inside the 45 s after which the page would reconnect by itself.
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
        const { unmount } = renderUseSSE()

        act(() => { FakeEventSource.instances[0]?.simulateOpen() })
        // The stream is ended under a hidden page.
        act(() => { FakeEventSource.instances[0]?.onerror?.({}) })
        expect(FakeEventSource.instances[0]?.readyState).toBe(FakeEventSource.CLOSED)

        // Nothing is reopened while nobody is looking, however long that takes.
        act(() => { vi.advanceTimersByTime(120_000) })
        expect(FakeEventSource.instances).toHaveLength(1)

        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
        act(() => { document.dispatchEvent(new Event('visibilitychange')) })
        expect(FakeEventSource.instances).toHaveLength(2)
        expect(new URL(FakeEventSource.instances[1]!.url).searchParams.get('hold')).toBe('true')

        unmount()
    })

    it('does not lose a cache refresh that was still queued when the stream it came on was ended', () => {
        // The hub ends a hidden page's stream a little after it went hidden. A frame that arrived just
        // before has its refresh queued for a few milliseconds later, and in a hidden tab those timers
        // run late. The page is back with its replacement stream before it fires. The cursor is past
        // that frame, so the hub does not send it again: the refresh has to run.
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
        const { unmount, queryClient } = renderUseSSE()
        const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
        act(() => { FakeEventSource.instances[0]?.simulateOpen() })

        act(() => { FakeEventSource.instances[0]?.simulateMessage({ type: 'machine-updated', machineId: 'm1' }, 'epoch:7:ns') })
        act(() => { FakeEventSource.instances[0]?.onerror?.({}) })
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
        act(() => { document.dispatchEvent(new Event('visibilitychange')) })
        act(() => { FakeEventSource.instances[1]?.simulateOpen() })
        act(() => { FakeEventSource.instances[1]?.simulateMessage({ type: 'connection-changed', data: { status: 'connected', subscriptionId: 'sub-2', resume: 'ok' } }) })
        act(() => { vi.advanceTimersByTime(1000) })

        expect(new URL(FakeEventSource.instances[1]!.url).searchParams.get('lastEventId')).toBe('epoch:7:ns')
        expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.machines })
        unmount()
    })

    it('abandons a connection attempt that does not open in time', () => {
        const onDisconnect = vi.fn()
        const { unmount } = renderUseSSE({ onDisconnect })

        expect(FakeEventSource.instances).toHaveLength(1)
        // never opens (e.g. request hung on a dead pooled socket)
        act(() => { vi.advanceTimersByTime(10_000) })

        expect(onDisconnect).toHaveBeenCalledWith('connect-timeout')
        expect(FakeEventSource.instances[0]?.readyState).toBe(FakeEventSource.CLOSED)

        // The next try is not at once: two seconds at least go by first, so that a line which swallows
        // every connection is not knocked on ten times a minute.
        act(() => { vi.advanceTimersByTime(1_999) })
        expect(FakeEventSource.instances).toHaveLength(1)
        act(() => { vi.advanceTimersByTime(501) })
        expect(FakeEventSource.instances).toHaveLength(2)

        unmount()
    })

    it('says of its stream in lib/streamLive: live once the hub\'s handshake lands, and not from the line dropping to the next handshake', () => {
        resetStreamLive()
        const { unmount } = renderUseSSE()
        // Opened, not yet handshaken: the page holds no word of the hub as of now.
        expect(streamsTrusted()).toBe(false)
        act(() => { FakeEventSource.instances[0]?.simulateOpen() })
        // Open is not the handshake: only the hub's first word says the gap was replayed.
        expect(streamsAreLive()).toBe(false)
        act(() => { FakeEventSource.instances[0]?.simulateMessage({ type: 'connection-changed', data: { status: 'connected', subscriptionId: 'sub-1', resume: 'ok' } }) })
        expect(streamsAreLive()).toBe(true)
        expect(streamsTrusted()).toBe(true)

        // The line drops.
        FakeEventSource.instances[0]!.readyState = FakeEventSource.CLOSED
        act(() => { FakeEventSource.instances[0]?.onerror?.(new Event('error')) })
        expect(streamsAreLive()).toBe(false)
        expect(streamsTrusted()).toBe(false)
        // Back, and handshaken: live again.
        act(() => { vi.advanceTimersByTime(600) })
        act(() => { FakeEventSource.instances[1]?.simulateOpen() })
        act(() => { FakeEventSource.instances[1]?.simulateMessage({ type: 'connection-changed', data: { status: 'connected', subscriptionId: 'sub-2', resume: 'gap' } }) })
        expect(streamsAreLive()).toBe(true)
        unmount()
        expect(streamsAreLive()).toBe(false)
        resetStreamLive()
    })

    it('keeps two seconds between tries on a line that swallows every connection, without climbing the ladder', () => {
        // Pin jitter to 0 so successive rounds stay aligned to the exact 10 s + 2 s boundaries
        // instead of accumulating overshoot across loop iterations.
        const random = vi.spyOn(Math, 'random').mockReturnValue(0)
        const { unmount } = renderUseSSE()
        try {
            for (let round = 0; round < 3; round++) {
                const before = FakeEventSource.instances.length
                // Ten seconds of silence: the attempt is given up on.
                act(() => { vi.advanceTimersByTime(10_000) })
                expect(FakeEventSource.instances[before - 1]?.readyState).toBe(FakeEventSource.CLOSED)
                act(() => { vi.advanceTimersByTime(1_999) })
                expect(FakeEventSource.instances).toHaveLength(before)
                // A hub that is slow to accept is not a hub that is down: the wait is the same two seconds
                // every time, not the ladder's 1, 2, 4...
                act(() => { vi.advanceTimersByTime(1) })
                expect(FakeEventSource.instances).toHaveLength(before + 1)
            }
        } finally {
            unmount()
            random.mockRestore()
        }
    })

    it('makes a retry that is waiting for its turn at once when the browser says the network is back', () => {
        const { unmount } = renderUseSSE()

        // Two drops: the next try has a turn four seconds off.
        act(() => { FakeEventSource.instances[0]?.onerror?.({}) })
        act(() => { vi.advanceTimersByTime(600) })
        act(() => { FakeEventSource.instances[1]?.onerror?.({}) })
        act(() => { vi.advanceTimersByTime(1_600) })
        act(() => { FakeEventSource.instances[2]?.onerror?.({}) })
        expect(FakeEventSource.instances).toHaveLength(3)

        // The line is back and the browser says so; the turn is still seconds away.
        act(() => { vi.advanceTimersByTime(500) })
        act(() => { window.dispatchEvent(new Event('online')) })
        expect(FakeEventSource.instances).toHaveLength(4)

        unmount()
    })

    it('makes a retry that is waiting for its turn at once when the page is visible again', () => {
        const { unmount } = renderUseSSE()

        // Three drops: the next try has a turn eight seconds off, and it was given while the page was visible.
        act(() => { FakeEventSource.instances[0]?.onerror?.({}) })
        act(() => { vi.advanceTimersByTime(600) })
        act(() => { FakeEventSource.instances[1]?.onerror?.({}) })
        act(() => { vi.advanceTimersByTime(1_600) })
        act(() => { FakeEventSource.instances[2]?.onerror?.({}) })
        act(() => { vi.advanceTimersByTime(2_600) })
        act(() => { FakeEventSource.instances[3]?.onerror?.({}) })
        expect(FakeEventSource.instances).toHaveLength(4)

        // Away and back within the turn. Someone is looking again: the try is made now.
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
        act(() => { document.dispatchEvent(new Event('visibilitychange')) })
        expect(FakeEventSource.instances).toHaveLength(4)
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
        act(() => { document.dispatchEvent(new Event('visibilitychange')) })
        expect(FakeEventSource.instances).toHaveLength(5)

        unmount()
    })

    it('leaves a retry that is waiting for its turn to the page that is hidden', () => {
        const { unmount } = renderUseSSE()

        act(() => { FakeEventSource.instances[0]?.onerror?.({}) })
        act(() => { vi.advanceTimersByTime(600) })
        act(() => { FakeEventSource.instances[1]?.onerror?.({}) })
        act(() => { vi.advanceTimersByTime(1_600) })
        act(() => { FakeEventSource.instances[2]?.onerror?.({}) })
        expect(FakeEventSource.instances).toHaveLength(3)

        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
        act(() => { document.dispatchEvent(new Event('visibilitychange')) })

        // The turn comes, and the network is said to be back. Nobody is looking: the stream is not reopened.
        act(() => { window.dispatchEvent(new Event('online')) })
        act(() => { vi.advanceTimersByTime(10_000) })
        expect(FakeEventSource.instances).toHaveLength(3)

        // Back: it is the first thing.
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
        act(() => { document.dispatchEvent(new Event('visibilitychange')) })
        expect(FakeEventSource.instances).toHaveLength(4)

        unmount()
    })

    it('waits a minute at most between tries once the fast retries have failed', () => {
        const { unmount } = renderUseSSE()

        // Eight drops: the turns are 0, 1, 2, 4, 8, 16, 30 and 30 seconds (each with up to half a second more).
        const turns = [600, 1_600, 2_600, 4_600, 8_600, 16_600, 30_600, 30_600]
        act(() => { FakeEventSource.instances[0]?.onerror?.({}) })
        for (const [index, turn] of turns.entries()) {
            act(() => { vi.advanceTimersByTime(turn) })
            expect(FakeEventSource.instances).toHaveLength(index + 2)
            act(() => { FakeEventSource.instances[index + 1]?.onerror?.({}) })
        }
        expect(FakeEventSource.instances).toHaveLength(9)

        // The ninth drop is off the fast retries. The wait was five minutes; it is a minute.
        act(() => { vi.advanceTimersByTime(59_999) })
        expect(FakeEventSource.instances).toHaveLength(9)
        act(() => { vi.advanceTimersByTime(501) })
        expect(FakeEventSource.instances).toHaveLength(10)

        unmount()
    })

    it('does not time out a connection that completes the connection-changed handshake promptly', () => {
        const onDisconnect = vi.fn()
        const { unmount } = renderUseSSE({ onDisconnect })

        act(() => {
            FakeEventSource.instances[0]?.simulateOpen()
            FakeEventSource.instances[0]?.simulateMessage({
                type: 'connection-changed',
                data: { status: 'connected', subscriptionId: 'sub-1', resume: 'ok' }
            })
        })
        act(() => { vi.advanceTimersByTime(30_000) })

        expect(onDisconnect).not.toHaveBeenCalled()
        expect(FakeEventSource.instances).toHaveLength(1)

        unmount()
    })

    it('abandons a connection that reaches onopen but stalls before the first connection-changed handshake', () => {
        const onDisconnect = vi.fn()
        const { unmount } = renderUseSSE({ onDisconnect })

        // HTTP 200 headers arrive (onopen fires), but the server/proxy stalls
        // before delivering the initial connection-changed handshake frame.
        act(() => { vi.advanceTimersByTime(1_000) })
        act(() => { FakeEventSource.instances[0]?.simulateOpen() })

        // Still before CONNECT_TIMEOUT_MS (10s): not abandoned yet.
        act(() => { vi.advanceTimersByTime(8_999) })
        expect(onDisconnect).not.toHaveBeenCalled()
        expect(FakeEventSource.instances[0]?.readyState).toBe(FakeEventSource.OPEN)

        // Crosses CONNECT_TIMEOUT_MS without handshake -> connect-timeout + reconnect.
        act(() => { vi.advanceTimersByTime(1) })
        expect(onDisconnect).toHaveBeenCalledWith('connect-timeout')
        expect(FakeEventSource.instances[0]?.readyState).toBe(FakeEventSource.CLOSED)

        act(() => { vi.advanceTimersByTime(2_600) })
        expect(FakeEventSource.instances).toHaveLength(2)

        unmount()
    })

    it('clears the connect deadline when the stream closes or unmounts after onopen before handshake', () => {
        const onDisconnect = vi.fn()
        const { unmount } = renderUseSSE({ onDisconnect })

        act(() => { FakeEventSource.instances[0]?.simulateOpen() })
        act(() => { vi.advanceTimersByTime(2_000) })
        unmount()

        // Advancing past CONNECT_TIMEOUT_MS after unmount must not fire connect-timeout.
        act(() => { vi.advanceTimersByTime(15_000) })
        expect(onDisconnect).not.toHaveBeenCalled()
        expect(FakeEventSource.instances).toHaveLength(1)
    })

    it('abandons a hung reconnect attempt even after a prior reconnect request', () => {
        const onDisconnect = vi.fn()
        const { unmount } = renderUseSSE({ onDisconnect })

        act(() => { FakeEventSource.instances[0]?.simulateOpen() })
        // First cycle: transport error while the source is up routes through
        // requestReconnect, which is one-shot per EventSource instance.
        act(() => { FakeEventSource.instances[0]?.onerror?.({}) })
        expect(onDisconnect).toHaveBeenCalledWith('transport-error')

        act(() => { vi.advanceTimersByTime(600) })
        expect(FakeEventSource.instances).toHaveLength(2)

        // Second cycle never opens — the connect deadline must still fire
        // (force path) instead of being swallowed by the one-shot guard.
        act(() => { vi.advanceTimersByTime(10_100) })
        expect(onDisconnect).toHaveBeenCalledWith('connect-timeout')
        expect(FakeEventSource.instances[1]?.readyState).toBe(FakeEventSource.CLOSED)

        unmount()
    })
})

describe('useSSE visibility-recovery REST discipline (wake load)', () => {
    beforeEach(() => {
        vi.useFakeTimers()
        FakeEventSource.instances = []
        vi.stubGlobal('EventSource', FakeEventSource)
        resetSubscriptionLivenessForTests()
    })

    afterEach(() => {
        vi.unstubAllGlobals()
        vi.useRealTimers()
    })

    function handshake(source: FakeEventSource, subscriptionId: string, resume: 'ok' | 'gap') {
        act(() => { source.simulateOpen() })
        act(() => {
            source.simulateMessage({
                type: 'connection-changed',
                data: { status: 'open', subscriptionId, resume }
            })
        })
    }

    /** Wake the tab past the 45s resume-staleness threshold: the common
     * mobile-PWA resume path that used to fire REST invalidations up front. */
    function wakeStale() {
        act(() => { vi.advanceTimersByTime(50_000) })
        act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    }

    it('skips preemptive invalidation when the resume handshake replays the gap', () => {
        const onDisconnect = vi.fn()
        const { queryClient, result, unmount } = renderUseSSE({ onDisconnect })
        const invalidate = vi.spyOn(queryClient, 'invalidateQueries')

        handshake(FakeEventSource.instances[0]!, 'sub-1', 'ok')
        expect(result.current.subscriptionId).toBe('sub-1')
        // The connection URL declared the (jsdom-default) visible state, so
        // the hub already applies it for this subscription.
        expect(result.current.subscriptionVisibility).toBe('visible')

        wakeStale()
        expect(onDisconnect).toHaveBeenCalledWith('visibility-recovery')
        // Before this change the wake fired sessions+machines invalidations
        // immediately, duplicating what the replay delivers.
        expect(invalidate).not.toHaveBeenCalled()

        act(() => { vi.advanceTimersByTime(600) })
        expect(FakeEventSource.instances).toHaveLength(2)
        handshake(FakeEventSource.instances[1]!, 'sub-2', 'ok')
        expect(result.current.subscriptionId).toBe('sub-2')

        // The handshake disarmed the delayed REST fallback: zero invalidations
        // across the whole wake when the hub replayed the gap.
        act(() => { vi.advanceTimersByTime(10_000) })
        expect(invalidate).not.toHaveBeenCalled()

        unmount()
    })

    it('falls back to REST invalidations when the handshake never lands', () => {
        const { queryClient, unmount } = renderUseSSE()
        const invalidate = vi.spyOn(queryClient, 'invalidateQueries')

        handshake(FakeEventSource.instances[0]!, 'sub-1', 'ok')
        wakeStale()

        // Reconnect opens the socket but the hub never handshakes (pooled
        // black hole). The fallback fires 5s after the wake — sessions and
        // machines, the old up-front freshness floor, now only on demand.
        act(() => { vi.advanceTimersByTime(600) })
        const second = FakeEventSource.instances[1]!
        act(() => { second.simulateOpen() })
        expect(invalidate).not.toHaveBeenCalled()

        act(() => { vi.advanceTimersByTime(5_000) })
        expect(invalidate).toHaveBeenCalledTimes(2)
        expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.sessions })
        expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.machines })

        unmount()
    })

    it('keeps the machines freshness floor when the handshake verdict is a gap', () => {
        const { queryClient, unmount } = renderUseSSE()
        const invalidate = vi.spyOn(queryClient, 'invalidateQueries')

        handshake(FakeEventSource.instances[0]!, 'sub-1', 'ok')
        wakeStale()

        act(() => { vi.advanceTimersByTime(600) })
        handshake(FakeEventSource.instances[1]!, 'sub-2', 'gap')

        // Sessions/details are App's onConnect resync's job; machines is not
        // covered there and the gap verdict means replay did not cover it
        // either — exactly one machines invalidation, no sessions duplicate.
        expect(invalidate).toHaveBeenCalledTimes(1)
        expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.machines })

        act(() => { vi.advanceTimersByTime(10_000) })
        expect(invalidate).toHaveBeenCalledTimes(1)

        unmount()
    })

    it('marks the dying subscription torn down and revives the replacement', () => {
        const { unmount } = renderUseSSE()

        handshake(FakeEventSource.instances[0]!, 'sub-1', 'ok')
        expect(isSubscriptionTornDown('sub-1')).toBe(false)

        wakeStale()
        // requestReconnect closed the socket synchronously; the visibility
        // reporter must be able to see the subscription is already dead.
        expect(isSubscriptionTornDown('sub-1')).toBe(true)

        act(() => { vi.advanceTimersByTime(600) })
        handshake(FakeEventSource.instances[1]!, 'sub-2', 'ok')
        expect(isSubscriptionTornDown('sub-2')).toBe(false)
        expect(isSubscriptionTornDown('sub-1')).toBe(true)

        unmount()
    })
})

describe('useSSE scratchlist status invalidation', () => {
    beforeEach(() => {
        vi.useFakeTimers()
        FakeEventSource.instances = []
        vi.stubGlobal('EventSource', FakeEventSource)
    })

    afterEach(() => {
        vi.unstubAllGlobals()
        vi.useRealTimers()
    })

    it.each(['global', 'full'] as const)('refetches the tasks (and, by prefix, their history) and the session list on session-tasks-changed under scope %s', (scope) => {
        const { unmount, queryClient } = renderUseSSE({ scope })
        const invalidateQueries = vi.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined)

        act(() => {
            FakeEventSource.instances[0]?.simulateMessage({ type: 'session-tasks-changed', sessionId: 'session-1' })
            vi.advanceTimersByTime(20)
        })

        // The tasks key covers the run history, which is keyed under it.
        expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: queryKeys.sessionTasks('session-1') })
        expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: queryKeys.sessions })
        expect(invalidateQueries).not.toHaveBeenCalledWith({ queryKey: queryKeys.session('session-1') })
        unmount()
    })

    it('keeps a session row\'s task count and next run when a full session record arrives without them', () => {
        const { queryClient, unmount } = renderUseSSE()
        queryClient.setQueryData(queryKeys.sessions, { sessions: [makeSummary({ id: 'session-1', activeTaskCount: 2, nextTaskRunAt: 123_456 })] })
        act(() => FakeEventSource.instances[0]?.simulateMessage({
            type: 'session-updated', sessionId: 'session-1',
            data: {
                ...makeSummary({ activeTaskCount: 0, nextTaskRunAt: null }), id: 'session-1', namespace: 'default', seq: 1,
                createdAt: 1, agentState: null, thinkingAt: 0
            }
        }))
        const data = queryClient.getQueryData<{ sessions: SessionSummary[] }>(queryKeys.sessions)
        expect(data?.sessions[0]).toMatchObject({ activeTaskCount: 2, nextTaskRunAt: 123_456 })
        unmount()
    })

    it('writes what a session\'s prompts wait for into its row and its detail when the hub says it changed, once per change', () => {
        const { queryClient, unmount } = renderUseSSE()
        const record = (seq: number) => ({
            ...makeSummary({ id: 'session-1' }), id: 'session-1', namespace: 'default', seq, createdAt: 1, agentState: null, thinkingAt: 0
        })
        queryClient.setQueryData(queryKeys.sessions, { sessions: [makeSummary({ id: 'session-1' })] })
        queryClient.setQueryData(queryKeys.session('session-1'), { session: record(1) })
        const list = () => queryClient.getQueryData<{ sessions: SessionSummary[] }>(queryKeys.sessions)
        const detail = () => queryClient.getQueryData<{ session: Session }>(queryKeys.session('session-1'))

        const wait = { reason: 'agent_turn', since: 1_000, turnStartedAt: 500, lastProgressAt: 2_000 }
        // Both connections say it: the second is not a change, and does not hand React a new row.
        act(() => {
            FakeEventSource.instances[0]?.simulateMessage({ type: 'prompt-wait-changed', sessionId: 'session-1', wait })
            FakeEventSource.instances[0]?.simulateMessage({ type: 'prompt-wait-changed', sessionId: 'session-1', wait })
        })
        expect(list()?.sessions[0]?.promptWait).toEqual(wait)
        expect(detail()?.session.promptWait).toEqual(wait)
        const listAfterEvent = list()
        const detailAfterEvent = detail()

        act(() => { FakeEventSource.instances[0]?.simulateMessage({ type: 'prompt-wait-changed', sessionId: 'session-1', wait }) })
        expect(list()).toBe(listAfterEvent)
        expect(detail()).toBe(detailAfterEvent)

        // A record does not carry it, and does not drop it either.
        act(() => FakeEventSource.instances[0]?.simulateMessage({ type: 'session-updated', sessionId: 'session-1', data: record(2) }))
        expect(list()?.sessions[0]?.promptWait).toEqual(wait)
        expect(detail()?.session).toMatchObject({ seq: 2, promptWait: wait })

        // The last prompt taken: nothing waits, said once.
        act(() => FakeEventSource.instances[0]?.simulateMessage({ type: 'prompt-wait-changed', sessionId: 'session-1', wait: null }))
        expect(list()?.sessions[0]?.promptWait).toBeNull()
        expect(detail()?.session.promptWait).toBeNull()
        unmount()
    })

    it('writes the active turn start from a session patch into the detail cache', () => {
        const { queryClient, unmount } = renderUseSSE()
        const record = {
            ...makeSummary({ id: 'session-1', thinking: false }),
            id: 'session-1', namespace: 'default', seq: 1, createdAt: 1,
            agentState: null, thinkingAt: 0, activeTurnStartedAt: 1_000
        }
        queryClient.setQueryData(queryKeys.session('session-1'), { session: record })
        queryClient.setQueryData(queryKeys.sessions, { sessions: [makeSummary({ id: 'session-1', thinking: false })] })
        const detail = () => queryClient.getQueryData<{ session: Session }>(queryKeys.session('session-1'))
        const listRow = () => queryClient.getQueryData<{ sessions: SessionSummary[] }>(queryKeys.sessions)?.sessions[0]

        act(() => FakeEventSource.instances[0]?.simulateMessage({
            type: 'session-updated', sessionId: 'session-1',
            data: { thinking: true, activeTurnStartedAt: 2_000 }
        }))
        expect(detail()?.session).toMatchObject({ thinking: true, activeTurnStartedAt: 2_000 })
        // The list row keeps the same start so an open-from-list seed does not restart the clock at zero.
        expect(listRow()).toMatchObject({ thinking: true, activeTurnStartedAt: 2_000 })

        act(() => FakeEventSource.instances[0]?.simulateMessage({
            type: 'session-updated', sessionId: 'session-1',
            data: { thinking: false, activeTurnStartedAt: null }
        }))
        expect(detail()?.session).toMatchObject({ thinking: false, activeTurnStartedAt: null })
        expect(listRow()).toMatchObject({ thinking: false, activeTurnStartedAt: null })
        unmount()
    })

    it('invalidates both the session scratchlist and batch status queries', () => {
        const { unmount, queryClient } = renderUseSSE()
        const invalidateQueries = vi.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined)

        act(() => {
            FakeEventSource.instances[0]?.simulateMessage({
                type: 'session-updated',
                sessionId: 'session-1',
                data: { scratchlistUpdatedAt: 1234 }
            })
            vi.advanceTimersByTime(20)
        })

        expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: queryKeys.scratchlist('session-1') })
        expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: queryKeys.scratchlistSessionIds })
        unmount()
    })
})

describe('useSSE bot events', () => {
    beforeEach(() => {
        vi.useFakeTimers()
        FakeEventSource.instances = []
        vi.stubGlobal('EventSource', FakeEventSource)
    })

    afterEach(() => {
        vi.unstubAllGlobals()
        vi.useRealTimers()
    })

    /** Bot events are held for a moment so a burst (and the second SSE connection) refetches once. */
    const deliverAndFlush = (events: unknown[]) => {
        act(() => {
            for (const event of events) FakeEventSource.instances[0]?.simulateMessage(event)
            vi.advanceTimersByTime(BOT_INVALIDATION_DELAY_MS)
        })
    }

    it('bots-changed refreshes the list, and that bot when one is named', () => {
        const { unmount, queryClient } = renderUseSSE()
        const invalidateQueries = vi.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined)

        deliverAndFlush([{ type: 'bots-changed', botId: 'bot-1' }])
        const keys = invalidateQueries.mock.calls.map(([arg]) => arg?.queryKey)
        expect(keys).toEqual([queryKeys.bots, queryKeys.bot('bot-1')])
        // A bot-level change says nothing about its ledger.
        expect(keys).not.toContainEqual(queryKeys.botItems('bot-1'))

        invalidateQueries.mockClear()
        deliverAndFlush([{ type: 'bots-changed' }])
        expect(invalidateQueries.mock.calls.map(([arg]) => arg?.queryKey)).toEqual([queryKeys.bots])
        unmount()
    })

    it('bot-items-changed refreshes the bot\'s lists and the named item log, not the bot list', () => {
        const { unmount, queryClient } = renderUseSSE()
        const invalidateQueries = vi.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined)

        deliverAndFlush([{ type: 'bot-items-changed', sessionId: 'home-1', botId: 'bot-1', itemId: 'item-9' }])
        expect(invalidateQueries.mock.calls.map(([arg]) => arg?.queryKey)).toEqual([
            queryKeys.botItems('bot-1'),
            queryKeys.botNeedsYou('bot-1'),
            queryKeys.botWorkers('bot-1'),
            queryKeys.botItemEvents('bot-1', 'item-9')
        ])
        unmount()
    })

    it('coalesces the same event arriving on both connections into one refetch per key', () => {
        const { unmount, queryClient } = renderUseSSE()
        const invalidateQueries = vi.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined)

        act(() => {
            // The global connection and the session's each deliver the burst.
            for (let i = 0; i < 3; i++) {
                FakeEventSource.instances[0]?.simulateMessage({ type: 'bot-items-changed', sessionId: 'home-1', botId: 'bot-1', itemId: 'item-9' })
                FakeEventSource.instances[0]?.simulateMessage({ type: 'bot-items-changed', sessionId: 'home-1', botId: 'bot-1' })
            }
        })
        expect(invalidateQueries).not.toHaveBeenCalled()
        act(() => { vi.advanceTimersByTime(BOT_INVALIDATION_DELAY_MS) })
        expect(invalidateQueries.mock.calls.map(([arg]) => arg?.queryKey)).toEqual([
            queryKeys.botItems('bot-1'),
            queryKeys.botNeedsYou('bot-1'),
            queryKeys.botWorkers('bot-1'),
            queryKeys.botItemEvents('bot-1', 'item-9')
        ])
        unmount()
    })
})

function makeSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
    return {
        id: 'session-1',
        active: true,
        thinking: false,
        activeAt: 1_000,
        updatedAt: 2_000,
        metadata: null,
        metadataVersion: 0,
        agentStateVersion: 0,
        todosUpdatedAt: 0,
        todoProgress: null,
        pendingRequestsCount: 0,
        pendingRequestKinds: [],
        pendingRequests: [],
        backgroundTaskCount: 0,
        futureScheduledMessageCount: 0,
        nextScheduledAt: null,
        activeTaskCount: 0,
        nextTaskRunAt: null,
        attachedJob: null,
        attachedJobUpdatedAt: 0,
        model: null,
        effort: null,
        ...overrides
    } as SessionSummary
}

describe('isNewerVersionedPatch (PR #897 review, upstream review bot 2026-06-16 Major)', () => {
    // Pin the version-monotonicity contract for structured metadata /
    // agentState patches. Without this gate, an SSE reconnect that replays
    // a buffered older patch after a fresh REST refetch would regress the
    // cache (e.g. drop a newer resume id / pending request). Mirrors the
    // hub's CLI room handler check (`incoming.version > currentVersion`).
    it('accepts a strictly newer patch', () => {
        expect(isNewerVersionedPatch(5, 4)).toBe(true)
    })

    it('rejects an older patch (the bug case: stale buffered patch on reconnect)', () => {
        expect(isNewerVersionedPatch(4, 5)).toBe(false)
    })

    it('rejects a same-version patch (idempotent / duplicate replay)', () => {
        expect(isNewerVersionedPatch(5, 5)).toBe(false)
    })

    it('accepts the first write into a freshly-cached session (currentVersion=0)', () => {
        expect(isNewerVersionedPatch(1, 0)).toBe(true)
    })
})

describe('useSSE scope handling', () => {
    it('refreshes the session list for a task change on every connection scope, and only there besides ownership', () => {
        expect(shouldInvalidateSessionListForEvent('global', 'session-tasks-changed')).toBe(true)
        expect(shouldInvalidateSessionListForEvent('full', 'session-tasks-changed')).toBe(true)
        expect(shouldInvalidateSessionListForEvent('global', 'messages-invalidated')).toBe(true)
        expect(shouldInvalidateSessionListForEvent('full', 'messages-invalidated')).toBe(false)
        expect(shouldInvalidateSessionListForEvent('global', 'session-updated')).toBe(false)
    })

    it('invalidates the global session list when message ownership changes', () => {
        expect(shouldInvalidateSessionListForEvent('global', 'messages-invalidated')).toBe(true)
        expect(shouldInvalidateSessionListForEvent('full', 'messages-invalidated')).toBe(false)
    })

    it('treats message stream events as global-scoped skips', () => {
        expect(isGlobalScopedMessageStreamEvent('global', 'message-received')).toBe(true)
        expect(isGlobalScopedMessageStreamEvent('global', 'messages-consumed')).toBe(true)
        expect(isGlobalScopedMessageStreamEvent('global', 'message-cancelled')).toBe(true)
        expect(isGlobalScopedMessageStreamEvent('global', 'scheduled-matured')).toBe(true)
    })

    it('does not skip session lifecycle events on the global connection', () => {
        expect(isGlobalScopedMessageStreamEvent('global', 'session-updated')).toBe(false)
        expect(isGlobalScopedMessageStreamEvent('global', 'session-added')).toBe(false)
        expect(isGlobalScopedMessageStreamEvent('global', 'session-removed')).toBe(false)
    })

    it('processes message stream events on full-scoped connections', () => {
        expect(isGlobalScopedMessageStreamEvent('full', 'message-received')).toBe(false)
    })
})

describe('isRenderIrrelevantPatch', () => {
    it('treats a keep-alive that only moves activeAt as irrelevant', () => {
        const current = makeSummary({ activeAt: 1_000 })
        const next = makeSummary({ activeAt: 11_000 })

        expect(isRenderIrrelevantPatch(current, next)).toBe(true)
    })

    it('treats an identical summary as irrelevant', () => {
        expect(isRenderIrrelevantPatch(makeSummary(), makeSummary())).toBe(true)
    })

    it('does not throw when the slim projection omitted the pending fields on both sides', () => {
        // Regression: the slim list projection deletes empty pendingRequestKinds/
        // pendingRequests (typed required, omitted on the wire), and the bare
        // `.length` compare threw a TypeError as an unhandled rejection on every
        // keep-alive patch of a slim list entry (telemetry fingerprint
        // TypeError:bf50c0bb, caught live 2026-11-20).
        const strip = (s: SessionSummary): SessionSummary => {
            const copy = { ...s } as Partial<SessionSummary>
            delete copy.pendingRequestKinds
            delete copy.pendingRequests
            return copy as SessionSummary
        }
        const current = strip(makeSummary({ activeAt: 1_000 }))
        const next = strip(makeSummary({ activeAt: 11_000 }))

        expect(() => isRenderIrrelevantPatch(current, next)).not.toThrow()
        expect(isRenderIrrelevantPatch(current, next)).toBe(true)
    })

    it('reports pending fields appearing (absent → present) as relevant', () => {
        const current = makeSummary({ activeAt: 1_000 })
        delete (current as Partial<SessionSummary>).pendingRequestKinds
        const next = makeSummary({ activeAt: 11_000, pendingRequestKinds: [] })

        expect(isRenderIrrelevantPatch(current, next)).toBe(false)
    })

    it.each([
        ['active', { active: false }],
        ['thinking', { thinking: true }],
        ['updatedAt', { updatedAt: 9_999 }],
        ['backgroundTaskCount', { backgroundTaskCount: 3 }],
        ['model', { model: 'opus' }],
        ['modelReasoningEffort', { modelReasoningEffort: 'high' }],
        ['effort', { effort: 'medium' }],
        ['pendingRequestsCount', { pendingRequestsCount: 2 }],
        ['metadata.path', { metadata: { path: '/other', name: undefined } }],
        ['metadata.flavor', { metadata: { path: '/tmp', flavor: 'claude' as const } }],
        ['metadata.machineId', { metadata: { path: '/tmp', machineId: 'Teemo' } }],
        ['metadata.worktree.branch', {
            metadata: {
                path: '/tmp',
                worktree: {
                    basePath: '/tmp',
                    branch: 'feat/x',
                    name: 'x',
                    worktreePath: '/tmp/x'
                }
            }
        }]
    ] as Array<[string, Partial<SessionSummary>]>)('reports %s changes as relevant', (_field, change) => {
        const current = makeSummary()
        const next = makeSummary({ ...change, activeAt: 11_000 })

        expect(isRenderIrrelevantPatch(current, next)).toBe(false)
    })

    it('reports attachedJob.startedAt changes as relevant', () => {
        const job = {
            key: 'beets',
            label: 'beets',
            status: 'running' as const,
            heartbeatAt: 100,
            startedAt: 100,
            updatedAt: 100
        }
        const current = makeSummary({ attachedJob: job })
        const next = makeSummary({
            attachedJob: { ...job, startedAt: 50 },
            activeAt: 11_000
        })
        expect(isRenderIrrelevantPatch(current, next)).toBe(false)
    })
})

describe('isRenderIrrelevantSessionPatch', () => {
    const session = {
        id: 'session-1',
        active: true,
        thinking: false,
        activeAt: 1_000,
        updatedAt: 2_000,
        model: 'opus',
        effort: null,
        permissionMode: 'default',
        serviceTier: null
    } as unknown as Session

    it('treats a sub-minute activeAt keep-alive as irrelevant', () => {
        // Relative age stays in the `just now` bucket until 60s; accepting
        // every ~10s heartbeat would thrash the full chat tree for no visible change.
        expect(isRenderIrrelevantSessionPatch(session, {
            active: true,
            thinking: false,
            activeAt: 11_000,
            model: 'opus',
            effort: null,
            permissionMode: 'default',
            serviceTier: null
        })).toBe(true)
    })

    it('treats an activeAt move of at least one minute as render-relevant', () => {
        // Live sessions need the cached stamp to advance so the header does
        // not flip from `just now` to `1m ago` while keep-alives continue.
        expect(isRenderIrrelevantSessionPatch(session, {
            active: true,
            thinking: false,
            activeAt: 1_000 + 60_000,
            model: 'opus',
            effort: null,
            permissionMode: 'default',
            serviceTier: null
        })).toBe(false)
    })

    it('reports a changed field as relevant even alongside a new activeAt', () => {
        expect(isRenderIrrelevantSessionPatch(session, {
            thinking: true,
            activeAt: 11_000
        })).toBe(false)
    })

    it('reports a field the session does not carry yet as relevant', () => {
        // scratchlistUpdatedAt is absent from the cached session, so the patch
        // genuinely adds information and must not be dropped.
        expect(isRenderIrrelevantSessionPatch(session, {
            activeAt: 11_000,
            scratchlistUpdatedAt: 5_000
        })).toBe(false)
    })

    it('treats an empty patch as irrelevant', () => {
        expect(isRenderIrrelevantSessionPatch(session, {})).toBe(true)
    })
})

describe('applySessionDetailPatch (PR #897 review, Copilot keep-alive)', () => {
    const session = {
        id: 'session-1',
        active: true,
        thinking: false,
        activeAt: 1_000,
        updatedAt: 2_000,
        model: 'gpt-5',
        effort: null,
        permissionMode: 'default',
        collaborationMode: undefined,
        copilotAgentMode: 'interactive',
        serviceTier: null,
        metadataVersion: 1,
        agentStateVersion: 1,
        todosUpdatedAt: 0,
        teamStateUpdatedAt: 0
    } as unknown as Session

    it('applies a copilotAgentMode keep-alive change to the detail session', () => {
        // Hub emits copilotAgentMode from markSessionActive keep-alives. The
        // field-by-field mapper must copy it — otherwise detailPatched=true
        // suppresses invalidation and SessionChat keeps the stale mode.
        const next = applySessionDetailPatch(session, {
            active: true,
            thinking: false,
            activeAt: 11_000,
            copilotAgentMode: 'plan'
        })
        expect(next).not.toBeNull()
        expect(next?.copilotAgentMode).toBe('plan')
        expect(next?.activeAt).toBe(11_000)
    })

    it('returns null for a keep-alive that only repeats the current Copilot mode', () => {
        expect(applySessionDetailPatch(session, {
            active: true,
            thinking: false,
            activeAt: 11_000,
            copilotAgentMode: 'interactive'
        })).toBeNull()
    })
})

describe('useSSE user-activity ordering', () => {
    beforeEach(() => {
        FakeEventSource.instances = []
        vi.stubGlobal('EventSource', FakeEventSource)
    })
    afterEach(() => vi.unstubAllGlobals())

    it('ignores agent/status updates, promotes new input, and rejects stale replay', () => {
        const { queryClient, unmount } = renderUseSSE()
        const sessions = [
            makeSummary({ id: 'new', createdAt: 3_000, lastUserMessageAt: 8_000 }),
            makeSummary({ id: 'old', createdAt: 1_000, lastUserMessageAt: 5_000 })
        ]
        queryClient.setQueryData(queryKeys.sessions, { sessions })
        const patch = (sessionId: string, data: Record<string, unknown>) => act(() => {
            FakeEventSource.instances[0]?.simulateMessage({ type: 'session-updated', sessionId, data })
        })
        const read = () => queryClient.getQueryData<{ sessions: SessionSummary[] }>(queryKeys.sessions)!.sessions
        for (let i = 0; i < 10; i++) {
            patch('old', { updatedAt: 90_000 + i, thinking: true, active: true })
            patch('new', { updatedAt: 100_000 + i, thinking: false, active: false })
            expect(read().map(s => s.id)).toEqual(['new', 'old'])
        }
        patch('old', { lastUserMessageAt: 200_000 })
        expect(read().map(s => s.id)).toEqual(['old', 'new'])
        patch('old', { lastUserMessageAt: 4_000 })
        expect(read()[0]!.lastUserMessageAt).toBe(200_000)
        expect(read().map(s => s.id)).toEqual(['old', 'new'])
        unmount()
    })

    it('observes an expiry even without a detail row to patch during a cold fetch', async () => {
        const { queryClient, unmount } = renderUseSSE()
        let resolve!: (value: { session: Session }) => void
        const stopped = { active: false, activeAt: 10, thinking: false, activeTurnStartedAt: null } as Session
        const fetch = vi.fn().mockImplementationOnce(() => new Promise(done => { resolve = done })).mockResolvedValue({ session: stopped })
        const read = readSessionWithLiveUpdates(queryClient, 'cold', fetch)
        act(() => FakeEventSource.instances[0]?.simulateMessage({ type: 'session-updated', sessionId: 'cold',
            data: { active: false, activeAt: 10, thinking: false, activeTurnStartedAt: null } }))
        resolve({ session: { active: true, activeAt: 10, thinking: true, activeTurnStartedAt: 5 } as Session })
        expect((await read).session).toMatchObject({ active: false, activeAt: 10, thinking: false, activeTurnStartedAt: null })
        unmount()
    })

    it('carries what the stream said of a session\'s waiting prompts into a detail read that was on the wire', async () => {
        const { queryClient, unmount } = renderUseSSE()
        const id = 'cold-wait-' + Math.random().toString(36).slice(2, 8)
        let resolve!: (value: { session: Session }) => void
        const fetch = vi.fn().mockImplementationOnce(() => new Promise(done => { resolve = done }))
        const read = readSessionWithLiveUpdates(queryClient, id, fetch)
        // The turn ended while the read was out: what its prompt waits for is no longer that turn.
        act(() => FakeEventSource.instances[0]?.simulateMessage({
            type: 'prompt-wait-changed', sessionId: id, wait: { reason: 'dispatching', since: 1 }
        }))
        resolve({ session: { active: true, activeAt: 10, thinking: false, promptWait: { reason: 'agent_turn', since: 1 } } as Session })
        expect((await read).session.promptWait).toEqual({ reason: 'dispatching', since: 1 })

        // A read that began after the stream spoke takes the hub's own answer.
        await new Promise(done => setTimeout(done, 5))
        const later = await readSessionWithLiveUpdates(queryClient, id, async () => ({ session: { active: true, promptWait: null } as Session }))
        expect(later.session.promptWait).toBeNull()
        unmount()
    })

    it('preserves the user timestamp through a stale full-session event', () => {
        const { queryClient, unmount } = renderUseSSE()
        queryClient.setQueryData(queryKeys.sessions, { sessions: [makeSummary({ id: 'session-1', lastUserMessageAt: 9_000 })] })
        act(() => FakeEventSource.instances[0]?.simulateMessage({
            type: 'session-updated', sessionId: 'session-1',
            data: {
                ...makeSummary(), id: 'session-1', namespace: 'default', seq: 1,
                createdAt: 1, agentState: null, thinkingAt: 0, lastUserMessageAt: 1_000
            }
        }))
        const data = queryClient.getQueryData<{ sessions: SessionSummary[] }>(queryKeys.sessions)
        expect(data?.sessions[0]?.lastUserMessageAt).toBe(9_000)
        unmount()
    })
})

describe('useSSE handshake info', () => {
    beforeEach(() => {
        vi.useFakeTimers()
        FakeEventSource.instances = []
        vi.stubGlobal('EventSource', FakeEventSource)
        resetSubscriptionLivenessForTests()
    })

    afterEach(() => {
        vi.unstubAllGlobals()
        vi.useRealTimers()
    })

    function handshake(source: FakeEventSource, subscriptionId: string, resume: 'ok' | 'gap') {
        act(() => { source.simulateOpen() })
        act(() => {
            source.simulateMessage({
                type: 'connection-changed',
                data: { status: 'open', subscriptionId, resume }
            })
        })
    }

    /** A session-scoped stream for `sessionId`, reporting every handshake to `onConnect`. */
    function renderSessionStream(sessionId: string, onConnect: (info: SseConnectInfo) => void, timelineApi?: ApiClient) {
        const queryClient = new QueryClient()
        const wrapper = ({ children }: { children: ReactNode }) =>
            createElement(QueryClientProvider, { client: queryClient }, children)
        return renderHook(({ current }: { current: string }) => useSSE({
            enabled: true,
            token: 'test-token',
            baseUrl: 'http://hub.test',
            subscription: { sessionId: current },
            timelineApi,
            scope: 'full',
            onEvent: () => {},
            onConnect
        }), { wrapper, initialProps: { current: sessionId } })
    }

    it('a session\'s first handshake is initial and names the session', () => {
        const connects: SseConnectInfo[] = []
        const { unmount } = renderSessionStream('s-a', (info) => connects.push(info))

        handshake(FakeEventSource.instances[0]!, 'sub-1', 'gap')
        expect(connects).toEqual([{ resumed: false, initial: true, sessionId: 's-a' }])

        // A replayed gap reads as resumed.
        handshake(FakeEventSource.instances[0]!, 'sub-2', 'ok')
        expect(connects[1]).toEqual({ resumed: true, initial: true, sessionId: 's-a' })
        unmount()
    })

    it('routes only visible, current, authenticated heartbeat hints to the mounted session, including after replay', async () => {
        const id = 'heartbeat-session'
        const getMessages = vi.fn(async () => ({ messages: [], page: { epoch: 1, direction: 'latest', hasMore: false } }))
        const getAuthToken = vi.fn(() => 'test-token')
        const api = { getMessages, getAuthToken, getActiveTransportOrigin: () => 'http://hub.test' } as unknown as ApiClient
        const hook = renderSessionStream(id, () => {}, api)
        const first = FakeEventSource.instances[0]!
        const hint = { contract: 1, sessionId: id, stamp: 'a'.repeat(32) }
        const beat = (source: FakeEventSource, timeline: unknown) => source.simulateMessage({ type: 'heartbeat', data: { timestamp: 1, timeline } })
        handshake(first, 'one', 'ok')
        getMessageWindowState(id)
        beat(first, hint)
        const unsubscribe = subscribeMessageWindow(id, () => {})
        const visibility = vi.spyOn(document, 'visibilityState', 'get')
        try {
            beat(first, undefined)
            beat(first, { ...hint, contract: 2 })
            beat(first, { ...hint, sessionId: 'other' })
            beat(first, { ...hint, stamp: 'A'.repeat(32) })
            visibility.mockReturnValue('hidden')
            beat(first, hint)
            visibility.mockReturnValue('visible')
            getAuthToken.mockReturnValueOnce('other-account')
            beat(first, hint)
            await vi.dynamicImportSettled()
            expect(getMessages).not.toHaveBeenCalled()
            beat(first, hint)
            await vi.waitFor(() => expect(getMessages).toHaveBeenCalledTimes(1))
            act(() => { first.onerror?.({}); vi.advanceTimersByTime(5_000) })
            const second = FakeEventSource.instances[1]!
            handshake(second, 'two', 'ok')
            beat(second, { ...hint, stamp: 'b'.repeat(32) })
            await vi.waitFor(() => expect(getMessages).toHaveBeenCalledTimes(2))
            hook.rerender({ current: 'elsewhere' })
            beat(second, hint)
            await vi.dynamicImportSettled()
            expect(getMessages).toHaveBeenCalledTimes(2)
        } finally {
            visibility.mockRestore()
            hook.unmount()
            unsubscribe()
            clearMessageWindow(id)
        }
    })

    it('a connection that dropped and came back is not initial', () => {
        const connects: SseConnectInfo[] = []
        const { unmount } = renderSessionStream('s-a', (info) => connects.push(info))
        const first = FakeEventSource.instances[0]!
        handshake(first, 'sub-1', 'gap')

        act(() => { first.onerror?.({}) })
        act(() => { vi.advanceTimersByTime(600) })
        expect(FakeEventSource.instances).toHaveLength(2)
        handshake(FakeEventSource.instances[1]!, 'sub-2', 'gap')

        expect(connects).toEqual([
            { resumed: false, initial: true, sessionId: 's-a' },
            { resumed: false, initial: false, sessionId: 's-a' }
        ])
        unmount()
    })

    it('a session selected again after another one starts over as initial', () => {
        const connects: SseConnectInfo[] = []
        const { rerender, unmount } = renderSessionStream('s-a', (info) => connects.push(info))
        handshake(FakeEventSource.instances[0]!, 'sub-1', 'gap')

        rerender({ current: 's-b' })
        expect(FakeEventSource.instances).toHaveLength(2)
        handshake(FakeEventSource.instances[1]!, 'sub-2', 'gap')

        rerender({ current: 's-a' })
        expect(FakeEventSource.instances).toHaveLength(3)
        handshake(FakeEventSource.instances[2]!, 'sub-3', 'gap')

        expect(connects).toEqual([
            { resumed: false, initial: true, sessionId: 's-a' },
            { resumed: false, initial: true, sessionId: 's-b' },
            { resumed: false, initial: true, sessionId: 's-a' }
        ])
        unmount()
    })

    it('the global stream carries no session', () => {
        const connects: SseConnectInfo[] = []
        const queryClient = new QueryClient()
        const wrapper = ({ children }: { children: ReactNode }) =>
            createElement(QueryClientProvider, { client: queryClient }, children)
        const global = renderHook(() => useSSE({
            enabled: true,
            token: 'test-token',
            baseUrl: 'http://hub.test',
            subscription: { all: true },
            onEvent: () => {},
            onConnect: (info) => connects.push(info)
        }), { wrapper })
        handshake(FakeEventSource.instances[0]!, 'sub-g', 'gap')
        expect(connects).toEqual([{ resumed: false, initial: true, sessionId: null }])
        global.unmount()
    })

    it('a handshake that lands after its subscription was left is not reported', () => {
        const connects: SseConnectInfo[] = []
        const { rerender, unmount } = renderSessionStream('s-a', (info) => connects.push(info))
        const leftBehind = FakeEventSource.instances[0]!

        // The user switches to s-b; s-a's source is closed on the way out,
        // but its handshake was already queued for dispatch.
        rerender({ current: 's-b' })
        act(() => {
            leftBehind.simulateMessage({
                type: 'connection-changed',
                data: { status: 'open', subscriptionId: 'sub-a', resume: 'gap' }
            })
        })
        expect(connects).toEqual([])

        handshake(FakeEventSource.instances[1]!, 'sub-b', 'gap')
        expect(connects).toEqual([{ resumed: false, initial: true, sessionId: 's-b' }])
        unmount()
    })

    it('a subscription set up again after the stream was disabled is initial', () => {
        const connects: SseConnectInfo[] = []
        const queryClient = new QueryClient()
        const wrapper = ({ children }: { children: ReactNode }) =>
            createElement(QueryClientProvider, { client: queryClient }, children)
        const hook = renderHook(({ enabled }: { enabled: boolean }) => useSSE({
            enabled,
            token: 'test-token',
            baseUrl: 'http://hub.test',
            subscription: { sessionId: 's-a' },
            onEvent: () => {},
            onConnect: (info) => connects.push(info)
        }), { wrapper, initialProps: { enabled: true } })
        handshake(FakeEventSource.instances[0]!, 'sub-1', 'gap')

        hook.rerender({ enabled: false })
        expect(FakeEventSource.instances).toHaveLength(1)
        hook.rerender({ enabled: true })
        expect(FakeEventSource.instances).toHaveLength(2)
        handshake(FakeEventSource.instances[1]!, 'sub-2', 'gap')

        expect(connects).toEqual([
            { resumed: false, initial: true, sessionId: 's-a' },
            { resumed: false, initial: true, sessionId: 's-a' }
        ])
        hook.unmount()
    })

    it('keeps a live SSE connection open when token is renewed without disconnecting', () => {
        const queryClient = new QueryClient()
        const wrapper = ({ children }: { children: ReactNode }) =>
            createElement(QueryClientProvider, { client: queryClient }, children)

        const hook = renderHook(({ token }: { token: string }) => useSSE({
            enabled: true,
            token,
            baseUrl: 'http://hub.test',
            subscription: { all: true },
            onEvent: () => {},
        }), { wrapper, initialProps: { token: 'token-v1' } })

        expect(FakeEventSource.instances).toHaveLength(1)
        const first = FakeEventSource.instances[0]!
        handshake(first, 'sub-1', 'gap')

        // Routine JWT renewal must not tear down or reconnect the healthy stream.
        hook.rerender({ token: 'token-v2' })
        expect(FakeEventSource.instances).toHaveLength(1)
        expect(first.readyState).not.toBe(FakeEventSource.CLOSED)

        hook.unmount()
    })

    it('awaits onAuthError refresh on closed error before scheduling reconnect with the fresh token', async () => {
        const queryClient = new QueryClient()
        const wrapper = ({ children }: { children: ReactNode }) =>
            createElement(QueryClientProvider, { client: queryClient }, children)

        let resolveRefresh!: (token: string | null) => void
        const onAuthError = vi.fn(() => new Promise<string | null>((resolve) => {
            resolveRefresh = resolve
        }))

        const hook = renderHook(() => useSSE({
            enabled: true,
            token: 'expired-token',
            baseUrl: 'http://hub.test',
            subscription: { sessionId: 's-auth' },
            onEvent: () => {},
            onAuthError,
        }), { wrapper })

        expect(FakeEventSource.instances).toHaveLength(1)
        const first = FakeEventSource.instances[0]!
        // Simulate 401 -> EventSource CLOSED error.
        act(() => {
            first.readyState = FakeEventSource.CLOSED
            first.onerror?.(new Event('error'))
        })

        expect(onAuthError).toHaveBeenCalledTimes(1)
        // Must NOT reconnect yet while token refresh is still in flight.
        await act(async () => {
            vi.advanceTimersByTime(5_000)
        })
        expect(FakeEventSource.instances).toHaveLength(1)

        // Once token refresh resolves, reconnect schedules and uses the refreshed token.
        await act(async () => {
            resolveRefresh('refreshed-token-2')
            await Promise.resolve()
        })
        await act(async () => {
            vi.advanceTimersByTime(1_000)
        })
        expect(FakeEventSource.instances).toHaveLength(2)
        expect(FakeEventSource.instances[1]!.url).toContain('token=refreshed-token-2')

        hook.unmount()
    })

    it('OPT-05: appends summaryOnly=1 when summaryOnly is true and omits it when false or unset', () => {
        const queryClient = new QueryClient()
        const wrapper = ({ children }: { children: ReactNode }) =>
            createElement(QueryClientProvider, { client: queryClient }, children)

        const globalHook = renderHook(() => useSSE({
            enabled: true,
            token: 'test-token',
            baseUrl: 'http://hub.test',
            subscription: { all: true },
            scope: 'global',
            summaryOnly: true,
            onEvent: () => {},
        }), { wrapper })

        const sessionHook = renderHook(() => useSSE({
            enabled: true,
            token: 'test-token',
            baseUrl: 'http://hub.test',
            subscription: { sessionId: 's-1' },
            scope: 'full',
            summaryOnly: false,
            onEvent: () => {},
        }), { wrapper })

        expect(FakeEventSource.instances).toHaveLength(2)
        const globalUrl = new URL(FakeEventSource.instances[0]!.url)
        const sessionUrl = new URL(FakeEventSource.instances[1]!.url)
        expect(globalUrl.searchParams.get('all')).toBe('true')
        expect(globalUrl.searchParams.get('summaryOnly')).toBe('1')
        expect(sessionUrl.searchParams.get('sessionId')).toBe('s-1')
        expect(sessionUrl.searchParams.has('summaryOnly')).toBe(false)

        globalHook.unmount()
        sessionHook.unmount()
    })

    it('OPT-05: global summaryOnly stream keeps handling session-updated, session-removed, machine-updated, and scheduledAt events', () => {
        const queryClient = new QueryClient()
        queryClient.setQueryData(queryKeys.sessions, {
            sessions: [{
                id: 's-1',
                seq: 1,
                createdAt: 1,
                updatedAt: 1,
                active: true,
                activeAt: 1,
                thinking: false,
                thinkingAt: 0,
                metadata: { name: 'Alpha', path: '/a', host: 'h' },
                metadataVersion: 1,
                agentStateVersion: 1,
                todosUpdatedAt: 0,
                pendingRequestsCount: 0,
                pendingRequestKinds: [],
                pendingRequests: [],
                backgroundTaskCount: 0,
                derivedToolWork: false,
                model: null,
                modelReasoningEffort: null,
                effort: null,
            }]
        })
        queryClient.setQueryData(queryKeys.machines, {
            machines: [{ id: 'm-1', active: true, activeAt: 1, updatedAt: 1, metadata: { host: 'h', platform: 'darwin', happyCliVersion: '1.0.0', homeDir: '/', happyHomeDir: '/.berry-bot' } }]
        })
        const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')
        const receivedTypes: string[] = []
        const wrapper = ({ children }: { children: ReactNode }) =>
            createElement(QueryClientProvider, { client: queryClient }, children)

        const hook = renderHook(() => useSSE({
            enabled: true,
            token: 'test-token',
            baseUrl: 'http://hub.test',
            subscription: { all: true },
            scope: 'global',
            summaryOnly: true,
            onEvent: (event) => receivedTypes.push(event.type),
        }), { wrapper })

        const es = FakeEventSource.instances[0]!
        act(() => {
            es.simulateOpen()
            es.simulateMessage({ type: 'connection-changed', data: { status: 'connected', subscriptionId: 'sub-g', resume: 'ok' } })
            es.simulateMessage({ type: 'session-updated', sessionId: 's-1', data: { thinking: true, updatedAt: 2 } })
            es.simulateMessage({
                type: 'message-received',
                sessionId: 's-1',
                message: { id: 'msg-sched', seq: 2, createdAt: 2, content: {}, scheduledAt: 99_999 }
            })
            es.simulateMessage({ type: 'machine-updated', machineId: 'm-1', data: null })
            es.simulateMessage({ type: 'session-removed', sessionId: 's-1' })
            vi.advanceTimersByTime(50)
        })

        expect(receivedTypes).toContain('session-updated')
        expect(receivedTypes).toContain('message-received')
        expect(receivedTypes).toContain('machine-updated')
        expect(receivedTypes).toContain('session-removed')
        expect(queryClient.getQueryData<{ sessions: unknown[] }>(queryKeys.sessions)?.sessions).toEqual([])
        expect(queryClient.getQueryData<{ machines: unknown[] }>(queryKeys.machines)?.machines).toEqual([])
        expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.sessions })

        hook.unmount()
    })

    it('OPT-26: routes EventSource through active transportOrigin / EndpointPool and preserves cursor across failover', async () => {
        const { EndpointPool } = await import('@/lib/endpointPool')
        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
            if (String(input) === 'https://backup.hub.test/health') {
                return new Response('{}', { status: 200 })
            }
            return new Response('down', { status: 503 })
        })
        const pool = new EndpointPool({
            logicalHubOrigin: 'https://primary.hub.test',
            fallbackOrigins: ['https://backup.hub.test'],
            failoverThreshold: 2,
            fetchImpl: fetchMock as unknown as typeof fetch
        })

        const queryClient = new QueryClient()
        const wrapper = ({ children }: { children: ReactNode }) =>
            createElement(QueryClientProvider, { client: queryClient }, children)

        const hook = renderHook(() => useSSE({
            enabled: true,
            token: 'test-token',
            baseUrl: 'https://primary.hub.test',
            endpointPool: pool,
            subscription: { all: true },
            scope: 'global',
            summaryOnly: true,
            onEvent: () => {},
        }), { wrapper })

        expect(FakeEventSource.instances).toHaveLength(1)
        expect(new URL(FakeEventSource.instances[0]!.url).origin).toBe('https://primary.hub.test')

        // Receive an event with a cursor id on primary before primary starts failing.
        act(() => {
            FakeEventSource.instances[0]!.simulateOpen()
            FakeEventSource.instances[0]!.simulateMessage(
                { type: 'connection-changed', data: { status: 'connected', subscriptionId: 'sub-p1', resume: 'ok' } },
                'evt-100'
            )
        })

        // Trigger 2 transport failures -> pool fails over to backup.
        await act(async () => {
            FakeEventSource.instances[0]!.onerror?.(new Event('error'))
            vi.advanceTimersByTime(600)
        })
        expect(FakeEventSource.instances).toHaveLength(2)

        await act(async () => {
            FakeEventSource.instances[1]!.onerror?.(new Event('error'))
            for (let i = 0; i < 6; i++) await Promise.resolve()
        })

        expect(pool.getActiveOrigin()).toBe('https://backup.hub.test')
        const latestEs = FakeEventSource.instances[FakeEventSource.instances.length - 1]!
        const latestUrl = new URL(latestEs.url)
        expect(latestUrl.origin).toBe('https://backup.hub.test')
        expect(latestUrl.searchParams.get('lastEventId')).toBe('evt-100')

        hook.unmount()
        pool.dispose()
    })

    it('OPT-25b: shares one global EventSource across tabs via Web Locks + BroadcastChannel and hands off on Leader unmount', async () => {
        class TestBroadcastChannel {
            static channels = new Map<string, Set<TestBroadcastChannel>>()
            readonly name: string
            onmessage: ((event: MessageEvent<unknown>) => void) | null = null
            closed = false
            constructor(name: string) {
                this.name = name
                let peers = TestBroadcastChannel.channels.get(name)
                if (!peers) {
                    peers = new Set()
                    TestBroadcastChannel.channels.set(name, peers)
                }
                peers.add(this)
            }
            postMessage(data: unknown): void {
                if (this.closed) return
                for (const peer of [...(TestBroadcastChannel.channels.get(this.name) ?? [])]) {
                    if (peer === this || peer.closed) continue
                    peer.onmessage?.({ data } as MessageEvent<unknown>)
                }
            }
            close(): void {
                this.closed = true
                TestBroadcastChannel.channels.get(this.name)?.delete(this)
            }
        }

        const holders = new Map<string, number>()
        const queues = new Map<string, Array<{ cb: (lock: Lock | null) => unknown; resolve: (v: unknown) => void; reject: (e: unknown) => void; aborted: boolean }>>()
        let seq = 0
        const grant = (name: string, cb: (lock: Lock | null) => unknown): Promise<unknown> => {
            const id = ++seq
            holders.set(name, id)
            const p = Promise.resolve().then(() => cb({ name, mode: 'exclusive' }))
            void p.finally(() => {
                if (holders.get(name) === id) {
                    holders.delete(name)
                    const q = queues.get(name)
                    while (q && q.length > 0) {
                        const next = q.shift()!
                        if (next.aborted) continue
                        void grant(name, next.cb).then(next.resolve, next.reject)
                        break
                    }
                }
            })
            return p
        }
        const fakeLocks = {
            request(name: string, optsOrCb: LockOptions | ((lock: Lock | null) => unknown), maybeCb?: (lock: Lock | null) => unknown) {
                const opts: LockOptions = typeof optsOrCb === 'function' ? {} : optsOrCb
                const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb!
                if (opts.ifAvailable) {
                    if (holders.has(name)) return Promise.resolve().then(() => cb(null))
                    return grant(name, cb)
                }
                if (!holders.has(name)) return grant(name, cb)
                return new Promise((resolve, reject) => {
                    const entry = { cb, resolve, reject, aborted: false }
                    let q = queues.get(name)
                    if (!q) { q = []; queues.set(name, q) }
                    q.push(entry)
                    opts.signal?.addEventListener('abort', () => {
                        entry.aborted = true
                        reject(new DOMException('aborted', 'AbortError'))
                    }, { once: true })
                })
            }
        }

        vi.stubGlobal('BroadcastChannel', TestBroadcastChannel)
        Object.defineProperty(navigator, 'locks', { value: fakeLocks, configurable: true })

        try {
            const qc1 = new QueryClient()
            const qc2 = new QueryClient()
            const wrap = (client: QueryClient) => ({ children }: { children: ReactNode }) =>
                createElement(QueryClientProvider, { client }, children)

            const events2: string[] = []
            const tab1 = renderHook(() => useSSE({
                enabled: true,
                token: 'tok',
                baseUrl: 'http://hub.test',
                subscription: { all: true },
                scope: 'global',
                summaryOnly: true,
                onEvent: () => {},
            }), { wrapper: wrap(qc1) })

            await act(async () => {
                for (let i = 0; i < 6; i++) await Promise.resolve()
            })
            expect(FakeEventSource.instances).toHaveLength(1)
            expect(tab1.result.current.isSharedFollower).toBe(false)

            const tab2 = renderHook(() => useSSE({
                enabled: true,
                token: 'tok',
                baseUrl: 'http://hub.test',
                subscription: { all: true },
                scope: 'global',
                summaryOnly: true,
                onEvent: (e) => events2.push(e.type),
            }), { wrapper: wrap(qc2) })

            await act(async () => {
                for (let i = 0; i < 6; i++) await Promise.resolve()
            })

            // Still only ONE global EventSource across both tabs!
            expect(FakeEventSource.instances).toHaveLength(1)
            expect(tab2.result.current.isSharedFollower).toBe(true)

            // Leader connects and receives an event -> Follower receives forwarded connect & event.
            act(() => {
                FakeEventSource.instances[0]!.simulateOpen()
                FakeEventSource.instances[0]!.simulateMessage({
                    type: 'connection-changed',
                    data: { status: 'connected', subscriptionId: 'sub-leader', resume: 'ok' }
                })
                FakeEventSource.instances[0]!.simulateMessage({
                    type: 'session-updated',
                    sessionId: 's-shared',
                    data: { thinking: true }
                }, 'evt-shared-7')
            })
            expect(tab2.result.current.subscriptionId).toBe('sub-leader')
            expect(events2).toContain('session-updated')

            // Leader unmounts -> Follower seamlessly acquires Web Lock and opens EventSource with lastEventId!
            await act(async () => {
                tab1.unmount()
                for (let i = 0; i < 8; i++) await Promise.resolve()
            })

            expect(tab2.result.current.isSharedFollower).toBe(false)
            expect(FakeEventSource.instances).toHaveLength(2)
            expect(new URL(FakeEventSource.instances[1]!.url).searchParams.get('lastEventId')).toBe('evt-shared-7')

            tab2.unmount()
        } finally {
            TestBroadcastChannel.channels.clear()
            delete (navigator as unknown as { locks?: unknown }).locks
        }
    })

    it('R3-08: appends streamDelta=1 on single-session SSE URL and routes stream-baseline / stream-delta / stream-end + gap callback', () => {
        const queryClient = new QueryClient()
        const wrapper = ({ children }: { children: ReactNode }) =>
            createElement(QueryClientProvider, { client: queryClient }, children)
        const sessionId = 'sse-delta-session-1'
        clearMessageWindow(sessionId)
        const onStreamGap = vi.fn()
        const receivedTypes: string[] = []

        const globalHook = renderHook(() => useSSE({
            enabled: true,
            token: 'token-1',
            baseUrl: 'https://hub.test',
            scope: 'global',
            summaryOnly: true,
            subscription: { all: true },
            onEvent: () => {}
        }), { wrapper })

        const sessionHook = renderHook(() => useSSE({
            enabled: true,
            token: 'token-1',
            baseUrl: 'https://hub.test',
            scope: 'full',
            summaryOnly: false,
            subscription: { sessionId },
            onEvent: (ev) => { receivedTypes.push(ev.type) },
            onStreamGap
        }), { wrapper })

        expect(FakeEventSource.instances).toHaveLength(2)
        const globalUrl = new URL(FakeEventSource.instances[0]!.url)
        const sessionUrl = new URL(FakeEventSource.instances[1]!.url)
        expect(globalUrl.searchParams.has('streamDelta')).toBe(false)
        expect(sessionUrl.searchParams.get('streamDelta')).toBe('1')

        const sessionEs = FakeEventSource.instances[1]!
        act(() => {
            sessionEs.simulateMessage({
                type: 'stream-baseline',
                sessionId,
                streamId: 'st-1',
                kind: 'text',
                seq: 1,
                offset: 5,
                text: 'Hello',
                createdAt: 1_000
            })
            sessionEs.simulateMessage({
                type: 'stream-delta',
                sessionId,
                streamId: 'st-1',
                kind: 'text',
                seq: 2,
                offset: 5,
                delta: ' world',
                createdAt: 1_000
            })
        })

        const liveMsg = getMessageWindowState(sessionId).messages.find((m) => m.id === 'live-stream:st-1')
        expect((liveMsg?.content as { content: { data: { message: string } } }).content.data.message).toBe('Hello world')
        expect(onStreamGap).not.toHaveBeenCalled()

        // Non-contiguous offset jump invokes onStreamGap for tail-sync self-healing.
        act(() => {
            sessionEs.simulateMessage({
                type: 'stream-delta',
                sessionId,
                streamId: 'st-1',
                kind: 'text',
                seq: 5,
                offset: 99,
                delta: 'jumped',
                createdAt: 1_000
            })
            sessionEs.simulateMessage({
                type: 'stream-end',
                sessionId,
                streamId: 'st-1',
                kind: 'text',
                finalText: 'Final text',
                reason: 'completed'
            })
        })

        expect(onStreamGap).toHaveBeenCalledWith(sessionId)
        expect(receivedTypes).toEqual(['stream-baseline', 'stream-delta', 'stream-delta', 'stream-end'])
        const endedMsg = getMessageWindowState(sessionId).messages.find((m) => m.id === 'live-stream:st-1')
        expect((endedMsg?.content as { content: { data: { message: string } } }).content.data.message).toBe('Final text')

        sessionHook.unmount()
        globalHook.unmount()
        clearMessageWindow(sessionId)
    })
})
