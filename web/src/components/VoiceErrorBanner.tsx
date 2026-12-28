import { useEffect } from 'react'
import { StatusStrip } from '@/components/StatusStrip'
import { useVoiceOptional } from '@/lib/voice-context'
import { useTranslation } from '@/lib/use-translation'

const VOICE_ERROR_BANNER_MS = 3000

/**
 * The locale key for a raw voice error. The realtime session reports plain
 * English sentences (some from the provider SDK itself); the banner shows
 * the localized line for the ones we know and a generic localized line for
 * the rest, so a Chinese page never shows an English failure sentence.
 */
export function voiceErrorKey(message: string): string {
    const text = message.trim()
    if (text.startsWith('Voice backend did not load')) return 'voice.error.backendLoad'
    if (text.startsWith('Failed to start voice session')) return 'voice.error.startFailed'
    if (text === 'Voice session not initialized' || text === 'Realtime voice session not initialized') {
        return 'voice.error.notInitialized'
    }
    if (text === 'Microphone permission denied') return 'voice.error.micPermission'
    if (text === 'Network error') return 'voice.error.network'
    if (text === 'Connection error') return 'voice.error.connection'
    if (text.startsWith('Voice not allowed')) return 'voice.error.notAllowed'
    return 'voice.error.generic'
}

/**
 * A failed voice turn, said in the status column instead of over the page.
 *
 * It is the shortest-lived of the six (three seconds, then it puts the voice
 * state back to disconnected), so it sits above the two action cards and below
 * the connection strips: a dropped line explains a failed voice turn, not the
 * other way round. `role="alert"`: it is a failure that appears and leaves on
 * its own, and nothing else will mention it.
 */
export function VoiceErrorBanner() {
    const voice = useVoiceOptional()
    const { t } = useTranslation()

    const shouldShow = voice && voice.status === 'error' && voice.errorMessage

    useEffect(() => {
        if (!shouldShow || !voice) return

        const timer = setTimeout(() => {
            voice.setStatus('disconnected')
        },VOICE_ERROR_BANNER_MS)

        return () => clearTimeout(timer)
    }, [shouldShow, voice])

    if (!shouldShow) {
        return null
    }

    return (
        <StatusStrip testId="voice-error-banner" role="alert" tone="error">
            {t(voiceErrorKey(voice.errorMessage ?? ''))}
        </StatusStrip>
    )
}
