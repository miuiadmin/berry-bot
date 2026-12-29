import { useCallback, useEffect, useRef, useState } from 'react'
import { registerSW } from 'virtual:pwa-register'
import {
    decideIdleShellReload,
    decideShellReaction,
    personIsComposing,
    runningShellEntry,
    SHELL_ACTIVATED,
    SHELL_IDLE_RELOAD_COOLDOWN_MS,
    SHELL_IDLE_RELOAD_DELAY_MS,
    SHELL_PING,
    SHELL_PONG,
    type ShellMessage,
} from '@/lib/shellUpdate'
import { hardResetPwa } from '@/lib/pwaReset'
import { flushWebDiagnostics, recordReloadDiagnostic, recordShellUpdateDiagnostic } from '@/lib/webDiagnostics'

export const PWA_UPDATE_CHECK_INTERVAL_MS = 5 * 60 * 1000
export const PWA_UPDATE_VISIBILITY_COOLDOWN_MS = 60 * 1000
export const PWA_UPDATE_RELOAD_FALLBACK_MS = 2000
/** sessionStorage stamp of the last idle auto-reload: one per ten minutes per tab. */
const SHELL_IDLE_RELOAD_STORAGE_KEY = 'berry:shell-idle-reload-at'
/** After the timer fires, wait for this much quiet before reloading a visible page. */
const SHELL_IDLE_QUIET_MS = 8_000

async function notifyWaitingServiceWorkerSkipWaiting(): Promise<void> {
    try {
        const sw = typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined
        if (!sw || typeof sw.getRegistration !== 'function') {
            return
        }
        const registration = await sw.getRegistration()
        registration?.waiting?.postMessage({ type: 'SKIP_WAITING' })
    } catch {
        // Best-effort: updateSW(true) below also triggers skipWaiting when available.
    }
}

export async function requestPwaUpdateReload(
    updateSW: ((reloadPage?: boolean) => Promise<void>) | null | undefined,
    options: {
        reloadPage?: () => void
        setTimeoutFn?: typeof setTimeout
        clearTimeoutFn?: typeof clearTimeout
    } = {},
): Promise<void> {
    const reloadPage = options.reloadPage ?? (() => window.location.reload())
    const setTimeoutFn = options.setTimeoutFn ?? setTimeout
    const clearTimeoutFn = options.clearTimeoutFn ?? clearTimeout

    if (!updateSW) {
        await notifyWaitingServiceWorkerSkipWaiting()
        reloadPage()
        return
    }

    let reloaded = false
    const doReload = () => {
        if (reloaded) {
            return
        }
        reloaded = true
        reloadPage()
    }

    const onControllerChange = () => {
        navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange)
        doReload()
    }

    navigator.serviceWorker.addEventListener('controllerchange', onControllerChange)

    let fallbackTimer: ReturnType<typeof setTimeout> | undefined

    try {
        void notifyWaitingServiceWorkerSkipWaiting()
        await updateSW(true)
    } catch (error) {
        console.error('PWA update failed', error)
        navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange)
        if (fallbackTimer !== undefined) {
            clearTimeoutFn(fallbackTimer)
        }
        doReload()
        return
    }

    fallbackTimer = setTimeoutFn(() => {
        navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange)
        doReload()
    }, PWA_UPDATE_RELOAD_FALLBACK_MS)
}

export function setupRegistrationUpdateChecks(
    registration: ServiceWorkerRegistration,
): () => void {
    let lastCheckAt: number | null = null
    const safeUpdate = () => {
        lastCheckAt = Date.now()
        try {
            void Promise.resolve(registration.update()).catch(() => {})
        } catch {
            // Ignore synchronous throws from mock or invalid registrations.
        }
    }

    // Look at sw.js as soon as the page owns a registration. A shell opened
    // and left in the foreground never fires visibilitychange, so without this
    // its first look is the hourly interval — and the browser's own check may
    // be up to a day away.
    safeUpdate()

    const intervalId = window.setInterval(() => {
        safeUpdate()
    }, PWA_UPDATE_CHECK_INTERVAL_MS)

    const handleVisibilityChange = () => {
        if (document.visibilityState !== 'visible') {
            return
        }
        if (lastCheckAt !== null && Date.now() - lastCheckAt < PWA_UPDATE_VISIBILITY_COOLDOWN_MS) {
            return
        }
        safeUpdate()
    }

    document.addEventListener('visibilitychange', handleVisibilityChange)

    return () => {
        window.clearInterval(intervalId)
        document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
}

export function usePwaUpdate() {
    const [needRefresh, setNeedRefresh] = useState(false)
    const updateSWRef = useRef<((reloadPage?: boolean) => Promise<void>) | null>(null)
    const cleanupRef = useRef<(() => void) | null>(null)
    /** The registration the browser gave us: what `checkForUpdate` asks, and what the interval in `setupRegistrationUpdateChecks` asks. */
    const registrationRef = useRef<ServiceWorkerRegistration | null>(null)
    const idleReloadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    const lastUserActivityRef = useRef(0)

    // Reading without touching anything still counts as idle; scrolling,
    // touching or typing postpones the idle shell reload while it lasts.
    useEffect(() => {
        if (typeof window === 'undefined') return
        const markActive = () => { lastUserActivityRef.current = Date.now() }
        const events = ['pointerdown', 'keydown', 'wheel', 'touchstart', 'scroll'] as const
        for (const event of events) window.addEventListener(event, markActive, { passive: true })
        return () => {
            for (const event of events) window.removeEventListener(event, markActive)
        }
    }, [])

    useEffect(() => {
        const updateSW = registerSW({
            onNeedRefresh() {
                setNeedRefresh(true)
            },
            onOfflineReady() {
                console.log('App ready for offline use')
            },
            onRegistered(registration) {
                cleanupRef.current?.()
                cleanupRef.current = null
                registrationRef.current = registration ?? null

                if (!registration) {
                    return
                }

                cleanupRef.current = setupRegistrationUpdateChecks(registration)
            },
            onRegisterError(error) {
                console.error('SW registration error:', error)
            },
        })

        updateSWRef.current = updateSW

        return () => {
            cleanupRef.current?.()
            cleanupRef.current = null
            updateSWRef.current = null
            registrationRef.current = null
        }
    }, [])

    // A worker of a new generation takes its pages over as soon as it is
    // installed (sw.ts), asks each which shell it runs, and tells the ones on
    // another shell. This page answers, then reloads itself unless the person
    // is writing — in which case the banner above asks (lib/shellUpdate).
    useEffect(() => {
        const worker = typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined
        if (!worker || typeof worker.addEventListener !== 'function') return
        const onMessage = (event: MessageEvent) => {
            const data = event.data as { type?: unknown; entry?: unknown } | null
            if (!data || typeof data !== 'object') return
            if (data.type === SHELL_PING) {
                recordShellUpdateDiagnostic({ action: 'ping', visibility: document.visibilityState })
                event.ports?.[0]?.postMessage({ type: SHELL_PONG, entry: runningShellEntry() } satisfies ShellMessage)
                return
            }
            if (data.type !== SHELL_ACTIVATED) return
            const running = runningShellEntry()
            const visibility = document.visibilityState
            const composing = personIsComposing()
            const reaction = decideShellReaction({
                entry: typeof data.entry === 'string' ? data.entry : null,
                running,
                visibility,
                composing,
            })
            recordShellUpdateDiagnostic({
                action: reaction,
                entryChanged: typeof data.entry === 'string' && running !== null && data.entry !== running,
                visibility,
                composing,
                answered: true
            })
            if (reaction === 'reload') {
                recordReloadDiagnostic('shell-activated')
                void flushWebDiagnostics(true)
                window.location.reload()
            } else if (reaction === 'ask') {
                setNeedRefresh(true)
                const readLastIdleReloadAt = (): number | null => {
                    try {
                        const raw = sessionStorage.getItem(SHELL_IDLE_RELOAD_STORAGE_KEY)
                        if (!raw) return null
                        const at = Number(raw)
                        return Number.isFinite(at) && at > 0 ? at : null
                    } catch {
                        return null
                    }
                }
                if (decideIdleShellReload({
                    visibility,
                    composing,
                    lastAutoReloadAt: readLastIdleReloadAt(),
                    now: Date.now(),
                }) === 'schedule') {
                    if (idleReloadTimerRef.current !== null) {
                        clearTimeout(idleReloadTimerRef.current)
                    }
                    const attemptIdleReload = (): void => {
                        idleReloadTimerRef.current = null
                        if (document.visibilityState === 'visible') {
                            if (personIsComposing()) return
                            const idleFor = Date.now() - lastUserActivityRef.current
                            if (lastUserActivityRef.current > 0 && idleFor < SHELL_IDLE_QUIET_MS) {
                                idleReloadTimerRef.current = setTimeout(attemptIdleReload, SHELL_IDLE_QUIET_MS - idleFor)
                                return
                            }
                        }
                        const now = Date.now()
                        const last = readLastIdleReloadAt()
                        if (last !== null && now - last < SHELL_IDLE_RELOAD_COOLDOWN_MS) return
                        try {
                            sessionStorage.setItem(SHELL_IDLE_RELOAD_STORAGE_KEY, String(now))
                        } catch {
                            // Private mode: the reload still runs; only the cooldown is lost.
                        }
                        recordReloadDiagnostic('shell-idle-auto')
                        void flushWebDiagnostics(true)
                        window.location.reload()
                    }
                    idleReloadTimerRef.current = setTimeout(attemptIdleReload, SHELL_IDLE_RELOAD_DELAY_MS)
                }
            }
        }
        worker.addEventListener('message', onMessage)
        return () => {
            worker.removeEventListener('message', onMessage)
            if (idleReloadTimerRef.current !== null) {
                clearTimeout(idleReloadTimerRef.current)
                idleReloadTimerRef.current = null
            }
        }
    }, [])

    const reload = useCallback(() => {
        if (idleReloadTimerRef.current !== null) {
            clearTimeout(idleReloadTimerRef.current)
            idleReloadTimerRef.current = null
        }
        recordReloadDiagnostic('pwa-update-button')
        void requestPwaUpdateReload(updateSWRef.current)
    }, [])

    /** Unregister the SW, clear CacheStorage and reload into a fresh shell (Settings → About escape hatch). */
    const clearCachesAndReload = useCallback(async () => {
        await hardResetPwa()
    }, [])

    /**
     * Asks the browser whether the hub has a build newer than this page — now,
     * rather than at the next hourly check.
     *
     * The deploy this page is for ends with a `systemctl restart`, and "did it
     * take?" is a question nobody could answer from the page: the interval is an
     * hour and there is no other way in (2026-12-11 audit, W4). A found update
     * reaches the page through `needRefresh` as any other does, so this only
     * needs to say whether one was found. Best-effort: a browser without a
     * registration, or an update that could not be asked for, answers `false`
     * rather than throwing into a settings page.
     */
    const checkForUpdate = useCallback(async (): Promise<boolean> => {
        const registration = registrationRef.current
            ?? await navigator.serviceWorker?.getRegistration?.().catch(() => undefined)
        if (!registration) return false
        try {
            await registration.update()
            return registration.waiting !== null || registration.installing !== null
        } catch {
            return false
        }
    }, [])

    return { needRefresh, reload, checkForUpdate, clearCachesAndReload }
}
