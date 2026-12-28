import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { VoiceErrorBanner, voiceErrorKey } from './VoiceErrorBanner'

const state = vi.hoisted(() => ({
    voice: null as null | { status: string; errorMessage: string | null; setStatus: (status: string) => void }
}))

vi.mock('@/lib/voice-context', () => ({
    useVoiceOptional: () => state.voice
}))

afterEach(() => {
    cleanup()
    state.voice = null
})

describe('voice error localization', () => {
    it.each([
        ['Voice backend did not load. Check your connection and try again.', 'voice.error.backendLoad'],
        ['Failed to start voice session: boom', 'voice.error.startFailed'],
        ['Voice session not initialized', 'voice.error.notInitialized'],
        ['Microphone permission denied', 'voice.error.micPermission'],
        ['Network error', 'voice.error.network'],
        ['Connection error', 'voice.error.connection'],
        ['Voice not allowed', 'voice.error.notAllowed'],
        ['provider SDK said something else entirely', 'voice.error.generic']
    ])('maps %j to %s', (message, key) => {
        expect(voiceErrorKey(message)).toBe(key)
    })

    it('never shows a raw English error sentence in the banner', () => {
        state.voice = { status: 'error', errorMessage: 'provider SDK said something else entirely', setStatus: vi.fn() }
        render(<I18nProvider><VoiceErrorBanner /></I18nProvider>)
        expect(screen.queryByText('provider SDK said something else entirely')).toBeNull()
        expect(screen.getByTestId('voice-error-banner').textContent).toBe('Voice error')
    })
})
