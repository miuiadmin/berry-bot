import { useEffect } from 'react'
import { StatusStrip } from '@/components/StatusStrip'
import { useVoiceOptional } from '@/lib/voice-context'

const VOICE_ERROR_BANNER_MS = 3000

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
            {voice.errorMessage}
        </StatusStrip>
    )
}
