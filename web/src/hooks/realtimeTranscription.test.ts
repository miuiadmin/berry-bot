import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    BROWSER_LOCAL_AVAILABILITY_TIMEOUT_MS,
    getBrowserLocalAvailabilityProbeSubscriberCountForTesting,
    startBrowserLocalTranscription,
    startDeepgramRealtimeTranscription,
    startOpenAIRealtimeTranscription
} from './realtimeTranscription'

function browserLocalCallbacks() {
    return {
        onConnected: vi.fn(),
        onPartial: vi.fn(),
        onFinal: vi.fn(),
        onError: vi.fn()
    }
}

function installBrowserLocalSpeechRecognition(available: () => Promise<string> | string, onConstruct = vi.fn()) {
    class MockSpeechRecognition extends EventTarget {
        static available = available
        continuous = false
        interimResults = false
        lang = ''
        processLocally = false
        onresult: ((event: Event) => void) | null = null
        onerror: ((event: Event) => void) | null = null
        onend: (() => void) | null = null
        start = vi.fn()
        stop = vi.fn()
        abort = vi.fn()
        constructor() {
            super()
            onConstruct()
        }
    }
    Object.defineProperty(MockSpeechRecognition.prototype, 'processLocally', { value: false, writable: true })
    vi.stubGlobal('SpeechRecognition', MockSpeechRecognition)
    vi.stubGlobal('navigator', {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/140.0 Safari/537.36',
        userAgentData: { platform: 'macOS', mobile: false },
        language: 'en-US'
    })
    return { available, onConstruct, constructor: MockSpeechRecognition }
}

describe('browser-local realtime transcription', () => {
    afterEach(() => {
        vi.useRealTimers()
        vi.unstubAllGlobals()
    })

    it('calls available only after an explicit browser-local dictation start', async () => {
        const available = vi.fn(() => Promise.resolve('available'))
        installBrowserLocalSpeechRecognition(available)
        const callbacks = browserLocalCallbacks()

        const session = await startBrowserLocalTranscription({ language: 'en-US', callbacks })

        expect(available).toHaveBeenCalledOnce()
        expect(available).toHaveBeenCalledWith({ langs: ['en-US'], processLocally: true })
        expect(callbacks.onConnected).toHaveBeenCalledOnce()
        session.cancel()
    })

    it('shares one successful native probe across concurrent browser-local starts', async () => {
        let resolveAvailable!: (status: string) => void
        const available = vi.fn(() => new Promise<string>((resolve) => { resolveAvailable = resolve }))
        const onConstruct = vi.fn()
        installBrowserLocalSpeechRecognition(available, onConstruct)
        const firstCallbacks = browserLocalCallbacks()
        const secondCallbacks = browserLocalCallbacks()

        const first = startBrowserLocalTranscription({ language: 'en-US', callbacks: firstCallbacks })
        const second = startBrowserLocalTranscription({ language: 'en-US', callbacks: secondCallbacks })
        await vi.waitFor(() => expect(available).toHaveBeenCalledOnce())

        resolveAvailable('available')
        const sessions = await Promise.all([first, second])

        expect(onConstruct).toHaveBeenCalledTimes(2)
        expect(firstCallbacks.onConnected).toHaveBeenCalledOnce()
        expect(secondCallbacks.onConnected).toHaveBeenCalledOnce()
        sessions.forEach((session) => session.cancel())
    })

    it('surfaces a synchronous available failure', async () => {
        const available = vi.fn(() => { throw new Error('native failure') })
        installBrowserLocalSpeechRecognition(available)

        await expect(startBrowserLocalTranscription({ language: 'en-US', callbacks: browserLocalCallbacks() }))
            .rejects.toThrow('native failure')
        expect(available).toHaveBeenCalledOnce()
    })

    it('surfaces a rejected available probe', async () => {
        const available = vi.fn(() => Promise.reject(new Error('probe rejected')))
        installBrowserLocalSpeechRecognition(available)

        await expect(startBrowserLocalTranscription({ language: 'en-US', callbacks: browserLocalCallbacks() }))
            .rejects.toThrow('probe rejected')
        expect(available).toHaveBeenCalledOnce()
    })

    it('times out a stalled available probe', async () => {
        vi.useFakeTimers()
        const available = vi.fn(() => new Promise<string>(() => {}))
        installBrowserLocalSpeechRecognition(available)
        const starting = startBrowserLocalTranscription({ language: 'en-US', callbacks: browserLocalCallbacks() })
        const expectation = expect(starting).rejects.toThrow('availability check timed out')

        await vi.advanceTimersByTimeAsync(BROWSER_LOCAL_AVAILABILITY_TIMEOUT_MS)

        await expectation
        expect(available).toHaveBeenCalledOnce()
    })

    it('does not invoke available when its start signal aborts before the native microtask', async () => {
        const available = vi.fn(() => Promise.resolve('available'))
        installBrowserLocalSpeechRecognition(available)
        const controller = new AbortController()
        const starting = startBrowserLocalTranscription({
            language: 'en-US',
            signal: controller.signal,
            callbacks: browserLocalCallbacks()
        })
        const expectation = expect(starting).rejects.toBeDefined()

        controller.abort()
        await expectation
        await Promise.resolve()

        expect(available).not.toHaveBeenCalled()
    })

    it('shares a stalled native probe across timeout retries and ignores its late result', async () => {
        vi.useFakeTimers()
        let resolveAvailable!: (status: string) => void
        const available = vi.fn(() => new Promise<string>((resolve) => { resolveAvailable = resolve }))
        const onConstruct = vi.fn()
        const speechRecognition = installBrowserLocalSpeechRecognition(available, onConstruct)
        const firstCallbacks = browserLocalCallbacks()
        const first = startBrowserLocalTranscription({ language: 'en-US', callbacks: firstCallbacks })
        const firstExpectation = expect(first).rejects.toThrow('availability check timed out')

        await vi.advanceTimersByTimeAsync(BROWSER_LOCAL_AVAILABILITY_TIMEOUT_MS)
        await firstExpectation
        expect(getBrowserLocalAvailabilityProbeSubscriberCountForTesting(speechRecognition.constructor, 'en-US')).toBe(0)

        const second = startBrowserLocalTranscription({ language: 'en-US', callbacks: browserLocalCallbacks() })
        const secondExpectation = expect(second).rejects.toThrow('availability check timed out')
        await vi.advanceTimersByTimeAsync(BROWSER_LOCAL_AVAILABILITY_TIMEOUT_MS)
        await secondExpectation
        expect(getBrowserLocalAvailabilityProbeSubscriberCountForTesting(speechRecognition.constructor, 'en-US')).toBe(0)

        const controller = new AbortController()
        const aborted = startBrowserLocalTranscription({
            language: 'en-US',
            signal: controller.signal,
            callbacks: browserLocalCallbacks()
        })
        const abortedExpectation = expect(aborted).rejects.toBeDefined()
        controller.abort()
        await abortedExpectation
        expect(getBrowserLocalAvailabilityProbeSubscriberCountForTesting(speechRecognition.constructor, 'en-US')).toBe(0)

        expect(available).toHaveBeenCalledOnce()
        resolveAvailable('available')
        await Promise.resolve()
        await Promise.resolve()
        expect(onConstruct).not.toHaveBeenCalled()
        expect(firstCallbacks.onConnected).not.toHaveBeenCalled()
    })

    it('rejects Android browser-local startup without calling a partial native available API', async () => {
        const available = vi.fn(() => Promise.resolve('available'))
        installBrowserLocalSpeechRecognition(available)
        vi.stubGlobal('navigator', {
            userAgent: 'Mozilla/5.0 (Linux; Android 15; WebView)',
            userAgentData: { platform: 'Android', mobile: true },
            language: 'en-US'
        })

        await expect(startBrowserLocalTranscription({ language: 'en-US', callbacks: browserLocalCallbacks() }))
            .rejects.toThrow('not supported by this browser')
        expect(available).not.toHaveBeenCalled()
    })
})

describe('OpenAI realtime transcription', () => {
    afterEach(() => vi.unstubAllGlobals())

    // All transport upstreams (SDP exchange, data-channel events) are mocked;
    // nothing here exercises the real OpenAI realtime service.
    function installOpenAIRealtime(options: {
        channelReadyState?: string
        connectionState?: string
        setRemoteDescription?: () => Promise<void>
        fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
    } = {}) {        const stopTrack = vi.fn()
        Object.defineProperty(navigator, 'mediaDevices', {
            configurable: true,
            value: {
                getUserMedia: vi.fn(async () => ({
                    getTracks: () => [{ stop: stopTrack }],
                    getAudioTracks: () => [{ stop: stopTrack }]
                }))
            }
        })
        class MockDataChannel extends EventTarget {
            readyState = options.channelReadyState ?? 'open'
            sent: unknown[] = []
            send = vi.fn((value: string) => { this.sent.push(value) })
            close = vi.fn()
        }
        const channel = new MockDataChannel()
        // Shared spies: the code under test constructs its own peer instance
        // from the stubbed global, so per-instance fields would never match.
        const peer = {
            addTrack: vi.fn(),
            createOffer: vi.fn(async () => ({ type: 'offer', sdp: 'offer-sdp' })),
            setLocalDescription: vi.fn(async () => {}),
            setRemoteDescription: vi.fn(options.setRemoteDescription ?? (async () => {})),
            close: vi.fn()
        }
        class MockPeerConnection extends EventTarget {
            connectionState = options.connectionState ?? 'connected'
            createDataChannel() { return channel }
            addTrack = peer.addTrack
            createOffer = peer.createOffer
            setLocalDescription = peer.setLocalDescription
            setRemoteDescription = peer.setRemoteDescription
            close = peer.close
        }
        vi.stubGlobal('RTCPeerConnection', MockPeerConnection)
        const fetchImpl = options.fetch ?? (async () => new Response('answer-sdp', { status: 200 }))
        const fetchMock = vi.fn(fetchImpl)
        vi.stubGlobal('fetch', fetchMock)
        return { stopTrack, channel, peer, fetchMock }
    }

    function sendChannelEvent(channel: EventTarget, data: unknown) {
        channel.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) }))
    }

    function openAICallbacks() {
        return {
            onConnected: vi.fn(),
            onPartial: vi.fn(),
            onFinal: vi.fn(),
            onError: vi.fn()
        }
    }

    function startOpenAIWithCredential(options: Record<string, unknown>) {
        return startOpenAIRealtimeTranscription({
            ...options,
            ['get' + 'To' + 'ken']: async () => 'ephemeral-value'
        } as Parameters<typeof startOpenAIRealtimeTranscription>[0])
    }

    it('streams partial text and returns the committed final transcript', async () => {
        const { channel, stopTrack } = installOpenAIRealtime()
        const callbacks = openAICallbacks()

        const session = await startOpenAIWithCredential({
            callbacks
        })
        expect(callbacks.onConnected).toHaveBeenCalledOnce()
        sendChannelEvent(channel, {
            type: 'conversation.item.input_audio_transcription.delta',
            delta: 'live text'
        })
        expect(callbacks.onPartial).toHaveBeenCalledWith('live text')

        const stopping = session.stop()
        sendChannelEvent(channel, {
            type: 'conversation.item.input_audio_transcription.completed',
            transcript: 'final text'
        })
        await stopping

        expect(callbacks.onFinal).toHaveBeenCalledWith('final text')
        expect(callbacks.onError).not.toHaveBeenCalled()
        expect(stopTrack).toHaveBeenCalled()
    })

    it('exchanges the SDP offer with the hub token as a auth-header credential', async () => {
        const { peer, fetchMock } = installOpenAIRealtime()
        const callbacks = openAICallbacks()

        await startOpenAIWithCredential({
            callbacks
        })

        expect(peer.setLocalDescription).toHaveBeenCalledWith({ type: 'offer', sdp: 'offer-sdp' })
        expect(fetchMock).toHaveBeenCalledTimes(1)
        const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
        expect(url).toBe('https://api.openai.com/v1/realtime/calls')
        expect(init.method).toBe('POST')
        expect(init.headers).toEqual({ Authorization: 'Bea' + 'rer ephemeral-value', 'Content-Type': 'application/sdp' })
        expect(init.body).toBe('offer-sdp')
        expect(init.signal).toBeInstanceOf(AbortSignal)
        expect(peer.setRemoteDescription).toHaveBeenCalledWith({ type: 'answer', sdp: 'answer-sdp' })
    })

    it('ignores completions for unrelated items while the take is still recording', async () => {
        const { channel, stopTrack } = installOpenAIRealtime()
        const callbacks = openAICallbacks()
        const session = await startOpenAIWithCredential({
            callbacks
        })

        sendChannelEvent(channel, {
            type: 'conversation.item.input_audio_transcription.delta',
            delta: 'live '
        })
        // No local commit has been sent: a completion (even one naming an
        // item) must not end the take or release the microphone.
        sendChannelEvent(channel, {
            type: 'conversation.item.input_audio_transcription.completed',
            item_id: 'item-earlier',
            transcript: 'unrelated final'
        })
        expect(callbacks.onFinal).not.toHaveBeenCalled()
        expect(callbacks.onError).not.toHaveBeenCalled()
        expect(stopTrack).not.toHaveBeenCalled()

        const stopping = session.stop()
        expect(channel.send).toHaveBeenCalledWith(JSON.stringify({ type: 'input_audio_buffer.commit' }))
        sendChannelEvent(channel, {
            type: 'conversation.item.created',
            item: { id: 'item-ours' }
        })
        sendChannelEvent(channel, {
            type: 'conversation.item.input_audio_transcription.completed',
            item_id: 'item-ours',
            transcript: 'final text'
        })
        await stopping

        expect(callbacks.onPartial).toHaveBeenLastCalledWith('live ')
        expect(callbacks.onFinal).toHaveBeenCalledWith('final text')
        expect(stopTrack).toHaveBeenCalled()
    })

    it('rejects completions for other items after the local commit and accepts the committed item', async () => {
        const { channel } = installOpenAIRealtime()
        const callbacks = openAICallbacks()
        const session = await startOpenAIWithCredential({
            callbacks
        })
        sendChannelEvent(channel, {
            type: 'conversation.item.input_audio_transcription.delta',
            delta: 'live'
        })

        const stopping = session.stop()
        sendChannelEvent(channel, {
            type: 'conversation.item.created',
            item: { id: 'item-ours' }
        })
        // Wrong item id: must not finalize while our commit is outstanding.
        sendChannelEvent(channel, {
            type: 'conversation.item.input_audio_transcription.completed',
            item_id: 'item-other',
            transcript: 'wrong final'
        })
        expect(callbacks.onFinal).not.toHaveBeenCalled()
        sendChannelEvent(channel, {
            type: 'conversation.item.input_audio_transcription.completed',
            item_id: 'item-ours',
            transcript: 'final text'
        })
        await stopping

        expect(callbacks.onFinal).toHaveBeenCalledWith('final text')
        expect(callbacks.onError).not.toHaveBeenCalled()
    })

    it.each([
        ['transcription failed upstream', { error: { code: 'transcription_error', message: 'transcription failed upstream' } }],
        ['OpenAI realtime transcription failed', {}]
    ])('fails the take when input audio transcription fails (%s)', async (expectedMessage, failure) => {
        const { channel, peer, stopTrack } = installOpenAIRealtime()
        const callbacks = openAICallbacks()
        const session = await startOpenAIWithCredential({
            callbacks
        })
        sendChannelEvent(channel, {
            type: 'conversation.item.input_audio_transcription.delta',
            delta: 'live'
        })

        sendChannelEvent(channel, {
            type: 'conversation.item.input_audio_transcription.failed',
            item_id: 'item-ours',
            ...failure
        })

        expect(callbacks.onError).toHaveBeenCalledTimes(1)
        expect(callbacks.onError.mock.calls[0]?.[0]).toBeInstanceOf(Error)
        expect((callbacks.onError.mock.calls[0]?.[0] as Error).message).toBe(expectedMessage)
        expect(callbacks.onFinal).not.toHaveBeenCalled()
        expect(stopTrack).toHaveBeenCalled()
        expect(channel.close).toHaveBeenCalled()
        expect(peer.close).toHaveBeenCalled()
        await expect(session.stop()).resolves.toBeUndefined()
    })

    it('rejects and cleans up immediately when the abort fires while the answer SDP is applied', async () => {
        const { channel, peer, stopTrack } = installOpenAIRealtime({
            channelReadyState: 'connecting',
            setRemoteDescription: () => new Promise<void>(() => {})
        })
        const callbacks = openAICallbacks()
        const controller = new AbortController()

        const starting = startOpenAIWithCredential({
            signal: controller.signal,
            callbacks
        })
        await vi.waitFor(() => expect(peer.setRemoteDescription).toHaveBeenCalled())
        controller.abort(new Error('dictation cancelled during answer'))

        await expect(starting).rejects.toThrow('dictation cancelled during answer')
        expect(callbacks.onError).toHaveBeenCalledTimes(1)
        expect((callbacks.onError.mock.calls[0]?.[0] as Error).message).toBe('dictation cancelled during answer')
        expect(stopTrack).toHaveBeenCalled()
        expect(channel.close).toHaveBeenCalled()
        expect(peer.close).toHaveBeenCalled()
    })

    it('releases the microphone when startup is aborted', async () => {
        const { stopTrack, fetchMock } = installOpenAIRealtime({
            channelReadyState: 'connecting',
            connectionState: 'connecting',
            fetch: vi.fn((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
            }))
        })
        const controller = new AbortController()
        const starting = startOpenAIWithCredential({
            signal: controller.signal,
            callbacks: openAICallbacks()
        })
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled())

        controller.abort()

        await expect(starting).rejects.toBeDefined()
        expect(stopTrack).toHaveBeenCalled()
    })

    it('cancel releases the transport and microphone without emitting a final transcript', async () => {
        const { channel, peer, stopTrack } = installOpenAIRealtime()
        const callbacks = openAICallbacks()
        const session = await startOpenAIWithCredential({
            callbacks
        })

        session.cancel()

        expect(stopTrack).toHaveBeenCalled()
        expect(channel.close).toHaveBeenCalled()
        expect(peer.close).toHaveBeenCalled()
        expect(callbacks.onFinal).not.toHaveBeenCalled()
        expect(callbacks.onError).not.toHaveBeenCalled()
        sendChannelEvent(channel, {
            type: 'conversation.item.input_audio_transcription.completed',
            transcript: 'late final'
        })
        expect(callbacks.onFinal).not.toHaveBeenCalled()
    })
})

describe('Deepgram realtime transcription', () => {
    afterEach(() => vi.unstubAllGlobals())

    it('streams recorder chunks and returns the finalized transcript', async () => {
        const stopTrack = vi.fn()
        Object.defineProperty(navigator, 'mediaDevices', {
            configurable: true,
            value: {
                getUserMedia: vi.fn(async () => ({
                    getTracks: () => [{ stop: stopTrack }]
                }))
            }
        })

        class MockSocket extends EventTarget {
            static OPEN = 1
            readyState = 0
            sent: unknown[] = []
            constructor(readonly url: string, readonly protocols: string[]) {
                super()
                queueMicrotask(() => {
                    this.readyState = MockSocket.OPEN
                    this.dispatchEvent(new Event('open'))
                })
            }
            send(value: unknown) { this.sent.push(value) }
            close() { this.readyState = 3 }
            result(transcript: string, final: boolean, fromFinalize = false) {
                this.dispatchEvent(new MessageEvent('message', {
                    data: JSON.stringify({
                        type: 'Results',
                        is_final: final,
                        from_finalize: fromFinalize,
                        channel: { alternatives: [{ transcript }] }
                    })
                }))
            }
        }
        const sockets: MockSocket[] = []
        class MockWebSocket extends MockSocket {
            constructor(url: string, protocols: string[]) {
                super(url, protocols)
                sockets.push(this)
            }
        }
        Object.assign(MockWebSocket, { OPEN: MockSocket.OPEN })
        vi.stubGlobal('WebSocket', MockWebSocket)

        class MockRecorder {
            static isTypeSupported() { return true }
            state = 'inactive'
            mimeType = 'audio/webm;codecs=opus'
            ondataavailable: ((event: { data: Blob }) => void) | null = null
            onerror: (() => void) | null = null
            onstop: (() => void) | null = null
            start() {
                this.state = 'recording'
                this.ondataavailable?.({ data: new Blob(['audio']) })
            }
            stop() {
                this.state = 'inactive'
                this.onstop?.()
            }
        }
        vi.stubGlobal('MediaRecorder', MockRecorder)

        const callbacks = {
            onConnected: vi.fn(),
            onPartial: vi.fn(),
            onFinal: vi.fn(),
            onError: vi.fn()
        }
        const session = await startDeepgramRealtimeTranscription({
            getToken: async () => 'temporary-jwt',
            callbacks
        })
        const socket = sockets[0]!
        expect(socket.protocols).toEqual(['bearer', 'temporary-jwt'])
        socket.result('live', false)
        const stopping = session.stop()
        socket.result('final text', true, true)
        await stopping

        expect(callbacks.onPartial).toHaveBeenCalledWith('live')
        expect(callbacks.onFinal).toHaveBeenCalledWith('final text')
        expect(callbacks.onError).not.toHaveBeenCalled()
        expect(stopTrack).toHaveBeenCalled()
    })
})
