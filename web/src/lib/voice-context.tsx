import { VOICE_LANGUAGE_KEY } from '@/lib/storageKeys'
import { createContext, useCallback, useContext, useState, type ReactNode } from 'react'
import type { ConversationStatus, StatusCallback } from '@/realtime/types'
import { VOICE_BACKEND_MOUNT_REQUEST_EVENT, VOICE_BACKEND_READY_EVENT } from '@/realtime/voiceBackendEvents'

interface VoiceContextValue {
    status: ConversationStatus
    errorMessage: string | null
    micMuted: boolean
    currentSessionId: string | null
    setStatus: (status: ConversationStatus, errorMessage?: string) => void
    setMicMuted: (muted: boolean) => void
    toggleMic: () => void
    startVoice: (sessionId: string) => Promise<void>
    stopVoice: () => Promise<void>
}

const VoiceContext = createContext<VoiceContextValue | null>(null)

export const VOICE_BACKEND_MOUNT_TIMEOUT_MS = 5_000

/**
 * Ask the mounted VoiceBackendSession to load + register the selected backend
 * chunk and wait until it is registered. Resolves early when a session is
 * already registered. Gives up after `timeoutMs` and reports `false` so the
 * caller can surface a real error instead of silently starting a session that
 * has nobody registered to run it.
 */
async function ensureVoiceBackendMounted(
    getVoiceSession: () => unknown,
    timeoutMs = VOICE_BACKEND_MOUNT_TIMEOUT_MS
): Promise<boolean> {
    if (getVoiceSession() !== null) return true
    window.dispatchEvent(new Event(VOICE_BACKEND_MOUNT_REQUEST_EVENT))
    if (getVoiceSession() !== null) return true
    await new Promise<void>((resolve) => {
        let settled = false
        const finish = () => {
            if (settled) return
            settled = true
            window.clearTimeout(timer)
            window.removeEventListener(VOICE_BACKEND_READY_EVENT, finish)
            resolve()
        }
        const timer = window.setTimeout(finish, timeoutMs)
        window.addEventListener(VOICE_BACKEND_READY_EVENT, finish)
    })
    return getVoiceSession() !== null
}

export function VoiceProvider({ children }: { children: ReactNode }) {
    const [status, setStatusInternal] = useState<ConversationStatus>('disconnected')
    const [errorMessage, setErrorMessage] = useState<string | null>(null)
    const [micMuted, setMicMuted] = useState(false)
    const [currentSessionId, setCurrentSessionId] = useState<string | null>(null)

    const setStatus: StatusCallback = useCallback((newStatus, error) => {
        setStatusInternal(newStatus)
        if (newStatus === 'error') {
            setErrorMessage(error ?? null)
        } else if (newStatus === 'connected') {
            setErrorMessage(null)
        }
    }, [])

    const toggleMic = useCallback(() => {
        setMicMuted((prev) => !prev)
    }, [])

    const startVoice = useCallback(async (sessionId: string) => {
        setCurrentSessionId(sessionId)
        const [
            { getVoiceSession, startRealtimeSession },
            { voiceHooks },
            { storeVoiceContextNotice },
            { getElevenLabsCodeFromPreference },
            { readStoredVoiceSelection },
        ] = await Promise.all([
            import('@/realtime/RealtimeSession'),
            import('@/realtime/hooks/voiceHooks'),
            import('@/lib/voiceContextStream'),
            import('@/lib/languages'),
            import('@/lib/voicePickerPreferences'),
        ])
        // The backend component mounts lazily (chunk split); make sure it has
        // registered its session before asking it to start. A backend chunk that
        // never registers must fail loudly — pressing the mic button used to do
        // nothing at all (`[Voice] No voice session registered` warning only).
        const backendMounted = await ensureVoiceBackendMounted(getVoiceSession)
        if (!backendMounted) {
            setCurrentSessionId(null)
            setStatus('error', 'Voice backend did not load. Check your connection and try again.')
            return
        }
        const contextPlan = voiceHooks.prepareVoiceSession(sessionId)
        storeVoiceContextNotice(contextPlan.notice)

        const voiceLang = localStorage.getItem(VOICE_LANGUAGE_KEY)
        const elevenLabsLang = getElevenLabsCodeFromPreference(voiceLang)
        const voiceId = readStoredVoiceSelection('elevenlabs') ?? undefined

        await startRealtimeSession(sessionId, {
            bootstrap: contextPlan.bootstrap,
            streamChunks: contextPlan.streamChunks,
            notice: contextPlan.notice
        }, elevenLabsLang, voiceId)
    }, [setStatus])

    const stopVoice = useCallback(async () => {
        const [{ stopRealtimeSession }, { voiceHooks }] = await Promise.all([
            import('@/realtime/RealtimeSession'),
            import('@/realtime/hooks/voiceHooks'),
        ])
        voiceHooks.onVoiceStopped()
        await stopRealtimeSession()
        setCurrentSessionId(null)
        setStatusInternal('disconnected')
        setErrorMessage(null)
    }, [])

    return (
        <VoiceContext.Provider
            value={{
                status,
                errorMessage,
                micMuted,
                currentSessionId,
                setStatus,
                setMicMuted,
                toggleMic,
                startVoice,
                stopVoice
            }}
        >
            {children}
        </VoiceContext.Provider>
    )
}

export function useVoice(): VoiceContextValue {
    const context = useContext(VoiceContext)
    if (!context) {
        throw new Error('useVoice must be used within a VoiceProvider')
    }
    return context
}

export function useVoiceOptional(): VoiceContextValue | null {
    return useContext(VoiceContext)
}
