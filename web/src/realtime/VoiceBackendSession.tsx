import { lazy, Suspense, useCallback, useEffect, useState } from 'react'
import { getVoiceSession } from './RealtimeSession'
import { fetchVoiceBackend } from '@/api/voice'
import { resolveSelectedVoiceBackend } from '@/lib/voicePickerPreferences'
import { VOICE_BACKEND_MOUNT_REQUEST_EVENT, VOICE_BACKEND_READY_EVENT } from './voiceBackendEvents'
import type { ApiClient } from '@/api/client'
import type { Session } from '@/types/api'
import type { StatusCallback } from './types'
import type { VoiceBackendType } from '@berry/protocol/voice'

export interface RealtimeVoiceSessionProps {
    api: ApiClient
    micMuted?: boolean
    onStatusChange?: StatusCallback
    onRegistered?: () => void
    getSession?: (sessionId: string) => Session | null
    sendMessage?: (sessionId: string, message: string) => void
    approvePermission?: (sessionId: string, requestId: string) => Promise<void>
    denyPermission?: (sessionId: string, requestId: string) => Promise<void>
}

// Lazy-load every backend so its SDK chunk only downloads when voice is
// actually used.
const GeminiLiveVoiceSession = lazy(() =>
    import('./GeminiLiveVoiceSession').then((m) => ({ default: m.GeminiLiveVoiceSession }))
)
const QwenVoiceSession = lazy(() =>
    import('./QwenVoiceSession').then((m) => ({ default: m.QwenVoiceSession }))
)

export type VoiceBackendSessionProps = RealtimeVoiceSessionProps & {
    api: ApiClient
    onReadyChange?: (ready: boolean) => void
}

/**
 * Selects voice session from user preference (when multiple backends configured) or hub default.
 * Re-resolves on mount and whenever Settings changes the backend preference
 * (`berry-voice-backends-refresh`), so preview selection cannot disagree with the registered
 * realtime session.
 * Signals readiness as soon as a backend is detected (the voice affordance must not wait for a
 * chunk download); the backend component itself mounts lazily on the first voice request and
 * announces registration via VOICE_BACKEND_READY_EVENT, which startVoice awaits.
 */
export function VoiceBackendSession(props: VoiceBackendSessionProps) {
    const [backend, setBackend] = useState<VoiceBackendType | null>(null)
    const [resolveEpoch, setResolveEpoch] = useState(0)
    // The backend component only mounts once voice has been requested (or a
    // session is already registered — e.g. this remount is a session switch
    // while voice is live). Detection stays eager because it is one cheap
    // REST call whose result decides whether the voice affordance shows.
    const [mountRequested, setMountRequested] = useState(() => getVoiceSession() !== null)

    useEffect(() => {
        const onRequestMount = () => setMountRequested(true)
        window.addEventListener(VOICE_BACKEND_MOUNT_REQUEST_EVENT, onRequestMount)
        return () => window.removeEventListener(VOICE_BACKEND_MOUNT_REQUEST_EVENT, onRequestMount)
    }, [])

    useEffect(() => {
        const onRefresh = () => setResolveEpoch((n) => n + 1)
        window.addEventListener('berry-voice-backends-refresh', onRefresh)
        return () => window.removeEventListener('berry-voice-backends-refresh', onRefresh)
    }, [])

    useEffect(() => {
        let cancelled = false
        setBackend(null)
        fetchVoiceBackend(props.api).then((resp) => {
            if (!cancelled) {
                const resolved = resolveSelectedVoiceBackend(resp.backends, resp.backend)
                setBackend(resolved)
                // Readiness now means "a backend is configured": the mic button
                // must be pressable before any backend chunk has downloaded.
                // The chunk itself mounts on the first press via
                // VOICE_BACKEND_MOUNT_REQUEST_EVENT.
                if (resolved) props.onReadyChange?.(true)
            }
        }).catch((err: unknown) => {
            if (!cancelled) {
                // Detection runs on mount for every session, not in response to a user action,
                // so it must not raise the global voice error banner. Leaving `backend` null
                // keeps `onReadyChange` false, which disables the voice button.
                console.error('Could not detect voice backend:', err)
            }
        })
        return () => {
            cancelled = true
            props.onReadyChange?.(false)
        }
    }, [props.api, resolveEpoch]) // eslint-disable-line react-hooks/exhaustive-deps

    const handleRegistered = useCallback(() => {
        props.onReadyChange?.(true)
        // Wake the startVoice caller that requested this mount.
        window.dispatchEvent(new Event(VOICE_BACKEND_READY_EVENT))
    }, [props.onReadyChange])

    if (!backend || !mountRequested) return null

    if (backend === 'gemini-live') {
        return (
            <Suspense fallback={null}>
                <GeminiLiveVoiceSession {...props} onRegistered={handleRegistered} />
            </Suspense>
        )
    }

    if (backend === 'qwen-realtime') {
        return (
            <Suspense fallback={null}>
                <QwenVoiceSession {...props} onRegistered={handleRegistered} />
            </Suspense>
        )
    }

    return null
}
