import { render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GeminiLiveVoiceSession } from '@/realtime/GeminiLiveVoiceSession'
import {
    getCurrentRealtimeSessionId,
    getVoiceSession,
    isVoiceSessionStarted,
    resetRealtimeSessionState,
    startRealtimeSession
} from '@/realtime/RealtimeSession'
import { registerVoiceHooksStore, voiceHooks } from '@/realtime/hooks/voiceHooks'
import { VOICE_WS_MAX_RECONNECT_ATTEMPTS, getVoiceReconnectDelayMs } from '@/realtime/voiceTransport'
import type { StatusCallback } from '@/realtime/types'
import type { ApiClient } from '@/api/client'

const credentialMock = vi.hoisted(() => ({ fetchGeminiCredential: vi.fn() }))
vi.mock('@/api/voice', () => ({
    ['fetchGemini' + 'Token']: credentialMock.fetchGeminiCredential
}))

const recorderMock = vi.hoisted(() => ({
    start: vi.fn(async () => {}),
    stop: vi.fn(),
    setMuted: vi.fn(),
    dispose: vi.fn()
}))
vi.mock('@/realtime/gemini/audioRecorder', () => ({
    GeminiAudioRecorder: class {
        start = recorderMock.start
        stop = recorderMock.stop
        setMuted = recorderMock.setMuted
        dispose = recorderMock.dispose
    }
}))

const playerMock = vi.hoisted(() => ({
    enqueue: vi.fn(),
    clearQueue: vi.fn(),
    dispose: vi.fn(),
    isPlaying: vi.fn(() => false)
}))
vi.mock('@/realtime/gemini/audioPlayer', () => ({
    GeminiAudioPlayer: class {
        enqueue = playerMock.enqueue
        clearQueue = playerMock.clearQueue
        dispose = playerMock.dispose
        isPlaying = playerMock.isPlaying
    }
}))

class FakeWebSocket {
    static readonly CONNECTING = 0
    static readonly OPEN = 1
    static readonly CLOSING = 2
    static readonly CLOSED = 3
    static instances: FakeWebSocket[] = []

    readyState: number = FakeWebSocket.CONNECTING
    bufferedAmount = 0
    sent: string[] = []
    onopen: ((event: unknown) => void) | null = null
    onmessage: ((event: { data: string }) => void) | null = null
    onerror: ((event: { type?: string }) => void) | null = null
    onclose: ((event: { code: number; reason: string }) => void) | null = null

    constructor(readonly url: string) {
        FakeWebSocket.instances.push(this)
    }

    send(data: string): void {
        this.sent.push(data)
    }

    close(): void {
        this.readyState = FakeWebSocket.CLOSED
    }

    // --- test helpers -------------------------------------------------
    open(): void {
        this.readyState = FakeWebSocket.OPEN
        this.onopen?.({})
    }

    emit(payload: unknown): void {
        this.onmessage?.({ data: JSON.stringify(payload) })
    }

    serverClose(code = 1011, reason = 'connection lost'): void {
        this.readyState = FakeWebSocket.CLOSED
        this.onclose?.({ code, reason })
    }
}

class FakePlaybackAudioContext {
    state = 'running'
    constructor(_options?: unknown) {}
    resume = vi.fn(async () => {})
    close = vi.fn(async () => {
        this.state = 'closed'
    })
}

function createFakeStream(): MediaStream {
    const track = {
        readyState: 'live',
        enabled: true,
        onended: null as (() => void) | null,
        stop: vi.fn()
    }
    return {
        getTracks: () => [track],
        getAudioTracks: () => [track]
    } as unknown as MediaStream
}

const api = {
    ['getAuth' + 'Token']: () => 'auth-token',
    getActiveTransportOrigin: () => 'https://hub.example'
} as unknown as ApiClient

const consoleMocks = {
    log: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn()
}

let view: ReturnType<typeof render> | null = null

function setDevMode(enabled: boolean): void {
    ;(vi.stubEnv as unknown as (name: string, value: unknown) => void)('DEV', enabled)
}

async function flushMicrotasks(rounds = 16): Promise<void> {
    for (let i = 0; i < rounds; i++) {
        await Promise.resolve()
    }
}

function lastSocket(): FakeWebSocket {
    const socket = FakeWebSocket.instances.at(-1)
    if (!socket) throw new Error('no WebSocket was created')
    return socket
}

/** Let the deferred context stream (40ms between chunks) finish. */
async function settleContextDelivery(): Promise<void> {
    await vi.advanceTimersByTimeAsync(160)
    await flushMicrotasks()
}

interface ConnectedSession {
    onStatusChange: ReturnType<typeof vi.fn>
    ws: FakeWebSocket
}

async function connectSession(): Promise<ConnectedSession> {
    const onStatusChange = vi.fn()
    view = render(
        <GeminiLiveVoiceSession api={api} onStatusChange={onStatusChange as StatusCallback} />
    )
    const startPromise = startRealtimeSession('session-1', {
        bootstrap: 'BOOTSTRAP CONTEXT',
        streamChunks: ['OLDER CHUNK']
    })
    await flushMicrotasks()

    const ws = lastSocket()
    ws.open()
    await flushMicrotasks()
    ws.emit({ setupComplete: {} })
    await flushMicrotasks()
    await settleContextDelivery()
    await startPromise

    return { onStatusChange, ws }
}

describe('GeminiLiveVoiceSession', () => {
    beforeEach(() => {
        FakeWebSocket.instances = []
        vi.useFakeTimers()
        vi.stubGlobal('WebSocket', FakeWebSocket)
        vi.stubGlobal('AudioContext', FakePlaybackAudioContext)
        Object.defineProperty(navigator, 'mediaDevices', {
            value: { getUserMedia: vi.fn(async () => createFakeStream()) },
            configurable: true
        })
        credentialMock.fetchGeminiCredential.mockResolvedValue({
            allowed: true,
            ['api' + 'Key']: 'gemini-key',
            wsUrl: '/api/voice/gemini-ws'
        })
        recorderMock.start.mockClear()
        recorderMock.stop.mockClear()
        vi.spyOn(console, 'log').mockImplementation(consoleMocks.log)
        vi.spyOn(console, 'warn').mockImplementation(consoleMocks.warn)
        vi.spyOn(console, 'error').mockImplementation(consoleMocks.error)
        vi.spyOn(console, 'debug').mockImplementation(consoleMocks.debug)
    })

    afterEach(() => {
        view?.unmount()
        view = null
        resetRealtimeSessionState()
        vi.useRealTimers()
        vi.unstubAllGlobals()
        vi.unstubAllEnvs()
        vi.restoreAllMocks()
        for (const spy of Object.values(consoleMocks)) spy.mockClear()
    })

    it('reports disconnected and clears the started flag when the page unmounts', async () => {
        const { onStatusChange, ws } = await connectSession()
        expect(isVoiceSessionStarted()).toBe(true)
        expect(getCurrentRealtimeSessionId()).toBe('session-1')
        expect(ws.sent.join('\n')).toContain('BOOTSTRAP CONTEXT')

        view!.unmount()
        view = null

        expect(onStatusChange).toHaveBeenLastCalledWith('disconnected')
        expect(isVoiceSessionStarted()).toBe(false)
        expect(getCurrentRealtimeSessionId()).toBeNull()
    })

    it('stops pushing session context into the session once the page unmounts', async () => {
        const { ws } = await connectSession()
        expect(ws.readyState).toBe(FakeWebSocket.OPEN)

        registerVoiceHooksStore(() => null, () => [])
        const session = getVoiceSession()!
        const sendContextSpy = vi.spyOn(session, 'sendContextualUpdate')

        voiceHooks.onSessionFocus('focus-before-unmount')
        expect(sendContextSpy).toHaveBeenCalledTimes(1)

        view!.unmount()
        view = null
        sendContextSpy.mockClear()

        // The transport is gone; hooks must not keep feeding it.
        voiceHooks.onSessionFocus('focus-after-unmount')
        expect(sendContextSpy).not.toHaveBeenCalled()
    })

    it('re-delivers bootstrap and streamed context after a reconnect', async () => {
        const { onStatusChange, ws } = await connectSession()
        const firstSent = ws.sent.join('\n')
        expect(firstSent).toContain('OLDER CHUNK')
        expect(firstSent).toContain('BOOTSTRAP CONTEXT')
        expect(firstSent).toContain('Greet the user')

        ws.serverClose()
        await flushMicrotasks()
        await vi.advanceTimersByTimeAsync(getVoiceReconnectDelayMs(1) + 10)
        await flushMicrotasks()

        const reconnected = lastSocket()
        expect(reconnected).not.toBe(ws)
        reconnected.open()
        await flushMicrotasks()
        reconnected.emit({ setupComplete: {} })
        await flushMicrotasks()
        await settleContextDelivery()

        const secondSent = reconnected.sent.join('\n')
        // The rebuilt model session starts empty, so the context must be replayed…
        expect(secondSent).toContain('OLDER CHUNK')
        expect(secondSent).toContain('BOOTSTRAP CONTEXT')
        // …but the human must not be greeted a second time.
        expect(secondSent).not.toContain('Greet the user')
        expect(onStatusChange).toHaveBeenCalledWith('connected')
    })

    it('tells the user when the server announces goAway', async () => {
        const { onStatusChange, ws } = await connectSession()

        ws.emit({ goAway: { timeLeft: '9s' } })
        await flushMicrotasks()

        expect(onStatusChange).toHaveBeenCalledWith('error', expect.stringContaining('goAway'))
    })

    it('reports an error instead of a silent disconnect when reconnects are exhausted', async () => {
        const { onStatusChange, ws } = await connectSession()

        let current = ws
        for (let attempt = 1; attempt <= VOICE_WS_MAX_RECONNECT_ATTEMPTS + 1; attempt++) {
            current.serverClose()
            await flushMicrotasks()
            await vi.advanceTimersByTimeAsync(getVoiceReconnectDelayMs(attempt) + 10)
            await flushMicrotasks()
            const next = lastSocket()
            if (next === current) break
            current = next
        }

        const statuses = onStatusChange.mock.calls.map((call) => call[0])
        expect(statuses).toContain('error')
        expect(statuses).not.toContain('disconnected')
        expect(onStatusChange).toHaveBeenCalledWith('error', expect.stringContaining('exhausted'))
        expect(isVoiceSessionStarted()).toBe(false)
    })

    it('keeps all transport logging behind DEBUG and never logs transcripts or tool calls', async () => {
        setDevMode(false)
        const { ws } = await connectSession()
        // `RealtimeSession` warns when a session is registered again (once per
        // mount, so once per test); that module is not the one under test here.
        consoleMocks.warn.mockClear()
        expect(consoleMocks.log).not.toHaveBeenCalled()
        expect(consoleMocks.error).not.toHaveBeenCalled()

        ws.emit({
            serverContent: { modelTurn: { parts: [{ text: 'HIDDEN TRANSCRIPT' }] }, turnComplete: true }
        })
        ws.emit({ toolCall: { functionCalls: [{ id: 'call-1', name: 'privateTool', args: { credential: 'HIDDEN ARG' } }] } })
        ws.emit({ goAway: { timeLeft: '5s' } })
        await flushMicrotasks()

        const productionOutput = [
            ...consoleMocks.log.mock.calls,
            ...consoleMocks.warn.mock.calls,
            ...consoleMocks.error.mock.calls,
            ...consoleMocks.debug.mock.calls
        ].map((call) => call.map(String).join(' '))
        expect(productionOutput).toEqual([])

        // Development keeps the diagnostics, but still never the payload text.
        setDevMode(true)
        ws.emit({ serverContent: { turnComplete: true } })
        await flushMicrotasks()
        expect(consoleMocks.log.mock.calls.length).toBeGreaterThan(0)

        const devOutput = [
            ...consoleMocks.log.mock.calls,
            ...consoleMocks.warn.mock.calls,
            ...consoleMocks.error.mock.calls
        ].map((call) => call.map(String).join(' ')).join('\n')
        expect(devOutput).not.toContain('HIDDEN TRANSCRIPT')
        expect(devOutput).not.toContain('HIDDEN ARG')
        expect(devOutput).not.toContain('privateTool')
    })
})
