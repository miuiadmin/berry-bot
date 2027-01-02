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
    SHELL_IDLE_RELOAD_RETRY_MS,
    SHELL_IDLE_QUIET_MS,
    SHELL_PING,
    SHELL_PONG,
    type ShellMessage,
} from '@/lib/shellUpdate'
import { hardResetPwa } from '@/lib/pwaReset'
import { flushWebDiagnostics, recordReloadDiagnostic, recordShellUpdateDiagnostic } from '@/lib/webDiagnostics'

export const PWA_UPDATE_CHECK_INTERVAL_MS = 5 * 60 * 1000
export const PWA_UPDATE_VISIBILITY_COOLDOWN_MS = 60 * 1000
export const PWA_UPDATE_RELOAD_FALLBACK_MS = 2000
export const SHELL_VERSION_POLL_INTERVAL_MS = 5 * 60 * 1000

export type ShellVersionStamp = {
    gitSha?: string
    buildNumber?: number
}

export type ShellVersionFetchResult =
    | { ok: true; stamp: ShellVersionStamp }
    | { ok: false }

/** Read `/version.json` with no-store; the deploy's own build identity only decides
 *  whether to ask the service worker to check for a new shell. It never reloads. */
export async function fetchShellVersion(
    fetchFn: typeof fetch = globalThis.fetch,
): Promise<ShellVersionFetchResult> {
    if (typeof fetchFn !== 'function') return { ok: false }
    try {
        const response = await fetchFn('/version.json', {
            cache: 'no-store',
            headers: { Accept: 'application/json' },
        })
        if (!response.ok) return { ok: false }
        const body = await response.json() as unknown
        if (!body || typeof body !== 'object') return { ok: false }
        const row = body as Record<string, unknown>
        const gitSha = typeof row.gitSha === 'string' && row.gitSha.trim() ? row.gitSha.trim() : undefined
        const buildNumber = typeof row.buildNumber === 'number' && Number.isFinite(row.buildNumber)
            ? row.buildNumber
            : undefined
        if (!gitSha && buildNumber === undefined) return { ok: false }
        return { ok: true, stamp: { ...(gitSha ? { gitSha } : {}), ...(buildNumber !== undefined ? { buildNumber } : {}) } }
    } catch {
        return { ok: false }
    }
}

function shellVersionKey(stamp: ShellVersionStamp | null | undefined): string | null {
    if (!stamp) return null
    const sha = stamp.gitSha?.trim() || ''
    const build = stamp.buildNumber !== undefined ? String(stamp.buildNumber) : ''
    if (!sha && !build) return null
    return `${sha}:${build}`
}

/** The build identity this page's own bundle carries. */
function runningShellVersionKey(): string | null {
    return shellVersionKey(typeof __WEB_BUILD__ !== 'undefined' ? __WEB_BUILD__ : null)
}

export function setupShellVersionUpdateChecks(
    registration: ServiceWorkerRegistration,
    options: {
        fetchFn?: typeof fetch
        intervalMs?: number
        runningStamp?: ShellVersionStamp | null
        /** Called once per newly seen server build when this page runs another one. */
        onShellChanged?: () => void
    } = {},
): () => void {
    const runningKey = options.runningStamp !== undefined
        ? shellVersionKey(options.runningStamp)
        : runningShellVersionKey()
    let lastSeenKey: string | null = null
    let offeredKey: string | null = null
    let checking = false
    const check = async () => {
        if (checking || !runningKey) return
        checking = true
        try {
            const result = await fetchShellVersion(options.fetchFn)
            if (!result.ok) return
            const serverKey = shellVersionKey(result.stamp)
            if (!serverKey || serverKey === lastSeenKey) return
            if (serverKey !== runningKey) {
                // The hub serves a build this page does not run. The worker may be a
                // new generation that activated while the page was hidden (its
                // navigation silently did not happen, and no ping reaches the page
                // afterwards), so the server stamp itself asks the page the same way
                // the worker's activation message does. Offered once per build; if the
                // worker update fails, the next poll still retries it.
                if (offeredKey !== serverKey) {
                    offeredKey = serverKey
                    options.onShellChanged?.()
                }
                try {
                    await Promise.resolve(registration.update())
                } catch {
                    return
                }
            }
            lastSeenKey = serverKey
        } finally {
            checking = false
        }
    }
    void check()
    const intervalId = window.setInterval(() => void check(), options.intervalMs ?? SHELL_VERSION_POLL_INTERVAL_MS)
    const onVisibility = () => {
        if (document.visibilityState === 'visible') void check()
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
        window.clearInterval(intervalId)
        document.removeEventListener('visibilitychange', onVisibility)
    }
}
/** sessionStorage stamp of the last idle auto-reload: one per ten minutes per tab. */
const SHELL_IDLE_RELOAD_STORAGE_KEY = 'berry:shell-idle-reload-at'

function readLastIdleReloadAt(): number | null {
    try {
        const raw = sessionStorage.getItem(SHELL_IDLE_RELOAD_STORAGE_KEY)
        if (!raw) return null
        const at = Number(raw)
        return Number.isFinite(at) && at > 0 ? at : null
    } catch {
        return null
    }
}

function writeLastIdleReloadAt(at: number): void {
    try {
        sessionStorage.setItem(SHELL_IDLE_RELOAD_STORAGE_KEY, String(at))
    } catch {
        // Private mode: the reload still runs; only the cooldown is lost.
    }
}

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
    const versionCleanupRef = useRef<(() => void) | null>(null)
    /** The registration the browser gave us: what `checkForUpdate` asks, and what the interval in `setupRegistrationUpdateChecks` asks. */
    const registrationRef = useRef<ServiceWorkerRegistration | null>(null)
    const idleReloadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    const lastUserActivityRef = useRef(0)
    const attemptIdleReloadRef = useRef<() => void>(() => {})

    const scheduleIdleReload = useCallback((delayMs: number) => {
        if (idleReloadTimerRef.current !== null) {
            clearTimeout(idleReloadTimerRef.current)
        }
        idleReloadTimerRef.current = setTimeout(() => {
            idleReloadTimerRef.current = null
            attemptIdleReloadRef.current()
        }, delayMs)
    }, [])

    const attemptIdleReload = useCallback((): void => {
        const now = Date.now()
        const decision = decideIdleShellReload({
            visibility: document.visibilityState,
            composing: personIsComposing(),
            idleForMs: lastUserActivityRef.current > 0 ? now - lastUserActivityRef.current : null,
            lastAutoReloadAt: readLastIdleReloadAt(),
            now,
        })
        if (decision.action === 'wait') {
            // Composing, hidden or still active: try again shortly rather than
            // dropping the update for the lifetime of the tab.
            scheduleIdleReload(decision.delayMs)
            return
        }
        if (decision.action === 'cooldown') return
        writeLastIdleReloadAt(now)
        recordReloadDiagnostic('shell-idle-auto')
        void flushWebDiagnostics(true)
        window.location.reload()
    }, [scheduleIdleReload])

    useEffect(() => {
        attemptIdleReloadRef.current = attemptIdleReload
    }, [attemptIdleReload])

    /**
     * Offer the new shell to this page. A hidden page reloads at once (nobody is
     * reading it); a visible page shows the banner, and an automatic offer (from
     * the worker or the version poll) also schedules an idle reload unless this
     * tab already auto-reloaded inside the cooldown.
     */
    const offerShellUpdate = useCallback((
        source: 'activated' | 'version',
        options: { autoReload?: boolean } = {},
    ): void => {
        const autoReload = options.autoReload !== false
        if (autoReload && document.visibilityState === 'hidden') {
            recordReloadDiagnostic(source === 'version' ? 'shell-version-hidden' : 'shell-activated')
            void flushWebDiagnostics(true)
            window.location.reload()
            return
        }
        setNeedRefresh(true)
        if (!autoReload) return
        const last = readLastIdleReloadAt()
        if (last !== null && Date.now() - last < SHELL_IDLE_RELOAD_COOLDOWN_MS) return
        scheduleIdleReload(SHELL_IDLE_RELOAD_DELAY_MS)
    }, [scheduleIdleReload])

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
                versionCleanupRef.current?.()
                versionCleanupRef.current = null
                registrationRef.current = registration ?? null

                if (!registration) {
                    return
                }

                cleanupRef.current = setupRegistrationUpdateChecks(registration)
                versionCleanupRef.current = setupShellVersionUpdateChecks(registration, {
                    onShellChanged: () => {
                        recordShellUpdateDiagnostic({
                            action: 'version-changed',
                            visibility: document.visibilityState,
                            composing: personIsComposing(),
                        })
                        offerShellUpdate('version')
                    },
                })
            },
            onRegisterError(error) {
                console.error('SW registration error:', error)
            },
        })

        updateSWRef.current = updateSW

        return () => {
            cleanupRef.current?.()
            cleanupRef.current = null
            versionCleanupRef.current?.()
            versionCleanupRef.current = null
            updateSWRef.current = null
            registrationRef.current = null
        }
    }, [offerShellUpdate])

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
                offerShellUpdate('activated')
            }
        }
        worker.addEventListener('message', onMessage)
        return () => {
            worker.removeEventListener('message', onMessage)
        }
    }, [offerShellUpdate])

    // A reload attempt that was waiting (hidden, composing, or recent activity) is
    // tried as soon as the page is back in view instead of waiting for the next retry tick.
    useEffect(() => {
        const onVisibility = () => {
            if (document.visibilityState === 'visible' && idleReloadTimerRef.current !== null) {
                scheduleIdleReload(0)
            }
        }
        document.addEventListener('visibilitychange', onVisibility)
        return () => {
            document.removeEventListener('visibilitychange', onVisibility)
            if (idleReloadTimerRef.current !== null) {
                clearTimeout(idleReloadTimerRef.current)
                idleReloadTimerRef.current = null
            }
        }
    }, [scheduleIdleReload])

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
     * A found update reaches the page through `needRefresh` as any other does.
     * When a new worker is already active there is no `waiting` entry to report
     * even though this page still runs the previous shell (it activated while
     * the tab was hidden), so the hub's `/version.json` build stamp is checked
     * as well. Best-effort: a browser without a registration, or an update that
     * could not be asked for, answers `false` rather than throwing into a
     * settings page.
     */
    const checkForUpdate = useCallback(async (): Promise<boolean> => {
        const registration = registrationRef.current
            ?? await navigator.serviceWorker?.getRegistration?.().catch(() => undefined)
        let found = false
        if (registration) {
            try {
                await registration.update()
                found = registration.waiting !== null || registration.installing !== null
            } catch {
                found = false
            }
        }
        if (!found) {
            const runningKey = runningShellVersionKey()
            const version = await fetchShellVersion()
            if (runningKey && version.ok && shellVersionKey(version.stamp) !== runningKey) {
                found = true
                offerShellUpdate('version', { autoReload: false })
            }
        }
        return found
    }, [offerShellUpdate])

    return { needRefresh, reload, checkForUpdate, clearCachesAndReload }
}
