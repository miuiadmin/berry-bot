import { act, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { VoiceProvider, useVoice } from '@/lib/voice-context'
import { VOICE_BACKEND_MOUNT_TIMEOUT_MS } from '@/lib/voice-context'
import { VOICE_BACKEND_READY_EVENT } from '@/realtime/voiceBackendEvents'
import { registerVoiceSession, resetRealtimeSessionState } from '@/realtime/RealtimeSession'
// Warm the lazily-imported voice modules so `startVoice`'s dynamic imports
// resolve from the module cache while fake timers are installed.
import '@/realtime/RealtimeSession'
import '@/realtime/hooks/voiceHooks'
import '@/lib/voiceContextStream'
import '@/lib/languages'
import '@/lib/voicePickerPreferences'

function VoiceProbe() {
    const voice = useVoice()
    return (
        <div>
            <span data-testid="status">{voice.status}</span>
            <span data-testid="error">{voice.errorMessage ?? ''}</span>
            <button type="button" onClick={() => { void voice.startVoice('session-1') }}>
                start
            </button>
        </div>
    )
}

async function flushMicrotasks(rounds = 20): Promise<void> {
    for (let i = 0; i < rounds; i++) {
        await Promise.resolve()
    }
}

describe('VoiceProvider backend mount', () => {
    beforeEach(() => {
        vi.useFakeTimers()
        vi.spyOn(console, 'warn').mockImplementation(() => {})
        vi.spyOn(console, 'error').mockImplementation(() => {})
    })

    afterEach(() => {
        vi.useRealTimers()
        vi.restoreAllMocks()
    })

    it('surfaces an error when no backend registers within the mount timeout', async () => {
        const view = render(
            <VoiceProvider>
                <VoiceProbe />
            </VoiceProvider>
        )

        await act(async () => {
            fireEvent.click(view.getByText('start'))
            await flushMicrotasks()
        })
        // The dynamic imports and the mount request are done; the wait is now
        // the backend chunk registration.
        expect(view.getByTestId('status').textContent).toBe('disconnected')

        await act(async () => {
            await vi.advanceTimersByTimeAsync(VOICE_BACKEND_MOUNT_TIMEOUT_MS + 10)
            await flushMicrotasks()
        })

        expect(view.getByTestId('status').textContent).toBe('error')
        expect(view.getByTestId('error').textContent).toContain('Voice backend did not load')
    })

    it('starts the session once a backend registers before the timeout', async () => {
        const startSession = vi.fn(async (_config: { sessionId: string }) => {})
        registerVoiceSession({
            startSession,
            endSession: vi.fn(async () => {}),
            sendTextMessage: vi.fn(),
            sendContextualUpdate: vi.fn()
        })

        const view = render(
            <VoiceProvider>
                <VoiceProbe />
            </VoiceProvider>
        )

        await act(async () => {
            fireEvent.click(view.getByText('start'))
            await flushMicrotasks()
        })
        await act(async () => {
            window.dispatchEvent(new Event(VOICE_BACKEND_READY_EVENT))
            await flushMicrotasks()
        })

        expect(startSession).toHaveBeenCalledTimes(1)
        expect(startSession.mock.calls[0]?.[0]).toMatchObject({ sessionId: 'session-1' })
        expect(view.getByTestId('status').textContent).toBe('disconnected')
        expect(view.getByTestId('error').textContent).toBe('')

        resetRealtimeSessionState()
    })
})
