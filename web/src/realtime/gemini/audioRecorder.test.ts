import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GeminiAudioRecorder } from '@/realtime/gemini/audioRecorder'

class FakeGainNode {
    gain: { value: number } = { value: 1 }
    connect = vi.fn()
    disconnect = vi.fn()
}

class FakeSourceNode {
    connect = vi.fn()
    disconnect = vi.fn()
}

class FakeWorkletNode {
    port = { onmessage: null as ((event: unknown) => void) | null }
    connect = vi.fn()
    disconnect = vi.fn()
}

class FakeScriptProcessorNode {
    onaudioprocess: ((event: unknown) => void) | null = null
    connect = vi.fn()
    disconnect = vi.fn()
}

class FakeAudioContext {
    static instances: FakeAudioContext[] = []

    state = 'running'
    destination = { marker: 'destination' }
    gains: FakeGainNode[] = []
    scriptProcessors: FakeScriptProcessorNode[] = []
    workletNodes: FakeWorkletNode[] = []
    /** Simulates a browser without AudioWorklet support. */
    workletLoads = false
    audioWorklet = {
        addModule: vi.fn(async () => {
            if (!this.workletLoads) {
                throw new Error('AudioWorklet is not available')
            }
        }),
    }

    constructor(_options?: unknown) {
        FakeAudioContext.instances.push(this)
    }

    resume = vi.fn(async () => {})
    close = vi.fn(async () => {
        this.state = 'closed'
    })

    createMediaStreamSource = vi.fn(() => new FakeSourceNode())
    createGain = vi.fn(() => {
        const node = new FakeGainNode()
        this.gains.push(node)
        return node
    })
    createScriptProcessor = vi.fn(() => {
        const node = new FakeScriptProcessorNode()
        this.scriptProcessors.push(node)
        return node
    })
}

function createFakeStream(): MediaStream {
    const track = {
        readyState: 'live',
        enabled: true,
        onended: null as (() => void) | null,
        stop: vi.fn(),
    }
    return {
        getTracks: () => [track],
        getAudioTracks: () => [track],
    } as unknown as MediaStream
}

function stubAudioContext(options?: { workletLoads?: boolean }) {
    class StubbedAudioContext extends FakeAudioContext {
        workletLoads = options?.workletLoads === true
    }
    vi.stubGlobal('AudioContext', StubbedAudioContext)
}

describe('GeminiAudioRecorder', () => {
    beforeEach(() => {
        FakeAudioContext.instances = []
        // The fallback path is expected to warn about the missing AudioWorklet.
        vi.spyOn(console, 'warn').mockImplementation(() => {})
        vi.stubGlobal('URL', {
            createObjectURL: vi.fn(() => 'blob:fake-worklet'),
            revokeObjectURL: vi.fn(),
        })
    })

    afterEach(() => {
        vi.unstubAllGlobals()
        vi.restoreAllMocks()
    })

    it('routes the ScriptProcessor fallback through a zero-gain sink instead of the destination', async () => {
        stubAudioContext({ workletLoads: false })

        const recorder = new GeminiAudioRecorder()
        await recorder.start(vi.fn(), undefined, createFakeStream())

        const context = FakeAudioContext.instances[0]!
        expect(context.audioWorklet.addModule).toHaveBeenCalled()
        expect(context.scriptProcessors).toHaveLength(1)
        const scriptNode = context.scriptProcessors[0]!
        const sink = context.gains[0]!

        // Connecting the fallback node straight to the destination would play the
        // user's own microphone back out of the speakers.
        expect(scriptNode.connect).not.toHaveBeenCalledWith(context.destination)
        expect(scriptNode.connect).toHaveBeenCalledWith(sink)

        // The graph still has to reach the destination to be pulled, and does so
        // through a silent gain node.
        expect(sink.gain.value).toBe(0)
        expect(sink.connect).toHaveBeenCalledWith(context.destination)

        recorder.stop()
        expect(sink.disconnect).toHaveBeenCalled()
    })

    it('keeps the AudioWorklet path on the same zero-gain sink', async () => {
        stubAudioContext({ workletLoads: true })
        vi.stubGlobal('AudioWorkletNode', FakeWorkletNode)

        const recorder = new GeminiAudioRecorder()
        await recorder.start(vi.fn(), undefined, createFakeStream())

        const context = FakeAudioContext.instances[0]!
        expect(context.scriptProcessors).toHaveLength(0)
        const sink = context.gains[0]!
        expect(sink.gain.value).toBe(0)
        expect(sink.connect).toHaveBeenCalledWith(context.destination)

        recorder.stop()
        expect(sink.disconnect).toHaveBeenCalled()
    })
})
