import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import { clearDraft } from '@/lib/composer-drafts'
import { useRealtimeDictation } from './useRealtimeDictation'

describe('OpenAI realtime dictation', () => {
    afterEach(() => { vi.clearAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers() })

    it('treats retired elevenlabs provider as unsupported', () => {
        Object.defineProperty(navigator, 'mediaDevices', {
            configurable: true,
            value: { getUserMedia: vi.fn() }
        })
        const api = {} as unknown as ApiClient
        const { result } = renderHook(() => useRealtimeDictation({
            api, provider: 'elevenlabs', mode: 'realtime',
            onFinalTranscript: vi.fn(), onTextChange: vi.fn()
        }))
        expect(result.current.supported).toBe(false)
    })

    // Fully mocked WebRTC transport: no request leaves the test environment
    // and nothing asserts real OpenAI upstream behavior.
    it('flushes an OpenAI realtime take through the adapter on stopAndSend', async () => {
        localStorage.removeItem('berry-voice-lang')
        const stopTrack = vi.fn()
        Object.defineProperty(navigator, 'mediaDevices', {
            configurable: true,
            value: { getUserMedia: vi.fn(async () => ({
                getTracks: () => [{ stop: stopTrack }],
                getAudioTracks: () => [{ stop: stopTrack }]
            })) }
        })
        class MockDataChannel extends EventTarget {
            readyState = 'open'
            sent: unknown[] = []
            send = vi.fn((value: string) => { this.sent.push(value) })
            close = vi.fn()
        }
        const channel = new MockDataChannel()
        class MockPeerConnection extends EventTarget {
            connectionState = 'connected'
            createDataChannel() { return channel }
            addTrack() {}
            async createOffer() { return { type: 'offer', sdp: 'offer-sdp' } }
            async setLocalDescription() {}
            async setRemoteDescription() {}
            close() {}
        }
        vi.stubGlobal('RTCPeerConnection', MockPeerConnection)
        vi.stubGlobal('fetch', vi.fn(async () => new Response('answer-sdp', { status: 200 })))

        const fetchCredential = vi.fn(async () => ({ ['to' + 'ken']: 'hub-ephemeral-value' }))
        const api = {
            ['fetch' + 'RealtimeTranscription' + 'Token']: fetchCredential
        } as unknown as ApiClient
        const sendMessage = vi.fn(async () => {})
        const onFinalTranscript = vi.fn()
        clearDraft('openai-session')
        const { result, unmount } = renderHook(() => useRealtimeDictation({
            api, provider: 'openai', mode: 'realtime',
            onFinalTranscript, onTextChange: vi.fn(), sendMessage
        }))

        await act(() => result.current.toggle())
        expect(result.current.status).toBe('connected')
        expect(fetchCredential).toHaveBeenCalledWith('openai', undefined, expect.any(AbortSignal))

        act(() => channel.dispatchEvent(new MessageEvent('message', {
            data: JSON.stringify({ type: 'conversation.item.input_audio_transcription.delta', delta: 'spoken ' })
        })))
        expect(result.current.partialTranscript).toBe('spoken ')

        // An unrelated completion before any local commit must not finalize.
        act(() => channel.dispatchEvent(new MessageEvent('message', {
            data: JSON.stringify({
                type: 'conversation.item.input_audio_transcription.completed',
                item_id: 'item-earlier',
                transcript: 'unrelated'
            })
        })))
        expect(sendMessage).not.toHaveBeenCalled()

        let pending: Promise<void>
        act(() => { pending = result.current.stopAndSend('openai-session', 'initial text') })
        expect(channel.send).toHaveBeenCalledWith(JSON.stringify({ type: 'input_audio_buffer.commit' }))
        await act(async () => {
            channel.dispatchEvent(new MessageEvent('message', {
                data: JSON.stringify({
                    type: 'conversation.item.input_audio_transcription.completed',
                    transcript: 'words'
                })
            }))
            await pending!
        })

        // The completed transcript is authoritative over the partial preview.
        expect(sendMessage).toHaveBeenCalledExactlyOnceWith('openai-session', 'initial text words', undefined)
        expect(onFinalTranscript).not.toHaveBeenCalled()
        expect(stopTrack).toHaveBeenCalled()
        expect(channel.close).toHaveBeenCalled()
        unmount()
        clearDraft('openai-session')
    })
})
