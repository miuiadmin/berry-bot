import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    PWA_UPDATE_CHECK_INTERVAL_MS,
    PWA_UPDATE_RELOAD_FALLBACK_MS,
    PWA_UPDATE_VISIBILITY_COOLDOWN_MS,
    requestPwaUpdateReload,
    setupRegistrationUpdateChecks,
    setupShellVersionUpdateChecks,
    usePwaUpdate,
} from '@/hooks/usePwaUpdate'

const registerSWMock = vi.fn()
const serviceWorkerListeners = new Map<string, Set<EventListener>>()

vi.mock('virtual:pwa-register', () => ({
    registerSW: (options: Parameters<typeof registerSWMock>[0]) => registerSWMock(options),
}))

beforeEach(() => {
    serviceWorkerListeners.clear()
    Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: {
            addEventListener: (type: string, listener: EventListener) => {
                const bucket = serviceWorkerListeners.get(type) ?? new Set<EventListener>()
                bucket.add(listener)
                serviceWorkerListeners.set(type, bucket)
            },
            removeEventListener: (type: string, listener: EventListener) => {
                serviceWorkerListeners.get(type)?.delete(listener)
            },
        },
    })
})

describe('setupRegistrationUpdateChecks', () => {
    beforeEach(() => {
        vi.useFakeTimers()
    })

    afterEach(() => {
        vi.useRealTimers()
    })

    it('checks for updates on an hourly interval', () => {
        const registration = {
            update: vi.fn().mockResolvedValue(undefined),
        } as unknown as ServiceWorkerRegistration

        const cleanup = setupRegistrationUpdateChecks(registration)

        // One check on boot, before any timer has elapsed.
        expect(registration.update).toHaveBeenCalledTimes(1)

        vi.advanceTimersByTime(PWA_UPDATE_CHECK_INTERVAL_MS)
        expect(registration.update).toHaveBeenCalledTimes(2)

        vi.advanceTimersByTime(PWA_UPDATE_CHECK_INTERVAL_MS)
        expect(registration.update).toHaveBeenCalledTimes(3)

        cleanup()
    })

    it('checks for updates when the tab becomes visible', () => {
        const registration = {
            update: vi.fn().mockResolvedValue(undefined),
        } as unknown as ServiceWorkerRegistration

        const cleanup = setupRegistrationUpdateChecks(registration)
        expect(registration.update).toHaveBeenCalledTimes(1)

        Object.defineProperty(document, 'visibilityState', {
            configurable: true,
            value: 'hidden',
        })
        document.dispatchEvent(new Event('visibilitychange'))
        expect(registration.update).toHaveBeenCalledTimes(1)

        Object.defineProperty(document, 'visibilityState', {
            configurable: true,
            value: 'visible',
        })
        document.dispatchEvent(new Event('visibilitychange'))
        // The boot check just ran: a foreground switch inside the cooldown is skipped.
        expect(registration.update).toHaveBeenCalledTimes(1)

        // Repeated foreground switches within the 5-minute cooldown are skipped.
        vi.advanceTimersByTime(PWA_UPDATE_VISIBILITY_COOLDOWN_MS - 1000)
        document.dispatchEvent(new Event('visibilitychange'))
        expect(registration.update).toHaveBeenCalledTimes(1)

        // Past the 5-minute cooldown, foreground switch checks again.
        vi.advanceTimersByTime(1000)
        document.dispatchEvent(new Event('visibilitychange'))
        expect(registration.update).toHaveBeenCalledTimes(2)

        cleanup()
    })

    it('swallows rejected registration.update() promises without unhandled rejections', async () => {
        const registration = {
            update: vi.fn().mockRejectedValue(new TypeError('Failed to update SW')),
        } as unknown as ServiceWorkerRegistration

        const cleanup = setupRegistrationUpdateChecks(registration)
        Object.defineProperty(document, 'visibilityState', {
            configurable: true,
            value: 'visible',
        })
        document.dispatchEvent(new Event('visibilitychange'))
        await Promise.resolve()
        expect(registration.update).toHaveBeenCalledTimes(1)
        cleanup()
    })

    it('removes listeners and clears the interval on cleanup', () => {
        const registration = {
            update: vi.fn().mockResolvedValue(undefined),
        } as unknown as ServiceWorkerRegistration
        const removeEventListenerSpy = vi.spyOn(document, 'removeEventListener')
        const clearIntervalSpy = vi.spyOn(window, 'clearInterval')

        const cleanup = setupRegistrationUpdateChecks(registration)
        cleanup()

        expect(removeEventListenerSpy).toHaveBeenCalledWith('visibilitychange', expect.any(Function))
        expect(clearIntervalSpy).toHaveBeenCalled()
    })
})

describe('requestPwaUpdateReload', () => {
    it('reloads immediately when updateSW is unavailable', async () => {
        const reloadPage = vi.fn()

        await requestPwaUpdateReload(null, { reloadPage })

        expect(reloadPage).toHaveBeenCalledTimes(1)
    })

    it('calls updateSW and reloads on controllerchange', async () => {
        const updateSW = vi.fn().mockImplementation(async () => {
            for (const listener of serviceWorkerListeners.get('controllerchange') ?? []) {
                listener(new Event('controllerchange'))
            }
        })
        const reloadPage = vi.fn()

        await requestPwaUpdateReload(updateSW, { reloadPage })

        expect(updateSW).toHaveBeenCalledWith(true)
        expect(reloadPage).toHaveBeenCalledTimes(1)
    })

    it('falls back to reload when controllerchange never fires', async () => {
        vi.useFakeTimers()

        const updateSW = vi.fn().mockResolvedValue(undefined)
        const reloadPage = vi.fn()

        const pending = requestPwaUpdateReload(updateSW, {
            reloadPage,
            setTimeoutFn: vi.fn((callback, delay) => {
                expect(delay).toBe(PWA_UPDATE_RELOAD_FALLBACK_MS)
                return setTimeout(callback, delay)
            }) as unknown as typeof setTimeout,
        })

        await pending
        vi.runAllTimers()

        expect(updateSW).toHaveBeenCalledWith(true)
        expect(reloadPage).toHaveBeenCalledTimes(1)

        vi.useRealTimers()
    })
})

describe('usePwaUpdate', () => {
    let capturedOptions: {
        onNeedRefresh?: () => void
        onRegistered?: (registration: ServiceWorkerRegistration | undefined) => void
    } = {}
    const updateSW = vi.fn().mockResolvedValue(undefined)

    beforeEach(() => {
        capturedOptions = {}
        updateSW.mockClear()
        registerSWMock.mockImplementation((options) => {
            capturedOptions = options
            return updateSW
        })
    })

    it('registers the service worker and exposes refresh state', () => {
        const { result } = renderHook(() => usePwaUpdate())

        expect(registerSWMock).toHaveBeenCalledTimes(1)
        expect(result.current.needRefresh).toBe(false)

        act(() => {
            capturedOptions.onNeedRefresh?.()
        })

        expect(result.current.needRefresh).toBe(true)
    })

    it('reloads through updateSW when reload is called', async () => {
        const updateSW = vi.fn().mockImplementation(async () => {
            for (const listener of serviceWorkerListeners.get('controllerchange') ?? []) {
                listener(new Event('controllerchange'))
            }
        })
        registerSWMock.mockImplementation((options) => {
            capturedOptions = options
            return updateSW
        })

        const { result } = renderHook(() => usePwaUpdate())

        await act(async () => {
            result.current.reload()
        })

        expect(updateSW).toHaveBeenCalledWith(true)
    })

    it('keeps needRefresh true until a successful reload clears the page', () => {
        const { result } = renderHook(() => usePwaUpdate())

        act(() => {
            capturedOptions.onNeedRefresh?.()
        })

        expect(result.current.needRefresh).toBe(true)

        act(() => {
            result.current.reload()
        })

        expect(updateSW).toHaveBeenCalledWith(true)
        expect(result.current.needRefresh).toBe(true)
    })

    it('checks for an update now when the page asks, and says whether one was found', async () => {
        // The deploy ends with a `systemctl restart`, and "did it take?" could not be answered from the page: the
        // interval is an hour and there was no other way in (2026-12-11 audit, W1/W4).
        const registration = {
            update: vi.fn().mockResolvedValue(undefined),
            waiting: null,
            installing: null,
        } as unknown as ServiceWorkerRegistration
        const { result } = renderHook(() => usePwaUpdate())

        act(() => {
            capturedOptions.onRegistered?.(registration)
        })
        await act(async () => {
            expect(await result.current.checkForUpdate()).toBe(false)
        })
        // One check on registration (boot) plus the one this ask made.
        expect(registration.update).toHaveBeenCalledTimes(2)

        // A build waiting on this page is one the reader can take now.
        const waiting = { ...registration, waiting: {} } as unknown as ServiceWorkerRegistration
        act(() => {
            capturedOptions.onRegistered?.(waiting)
        })
        await act(async () => {
            expect(await result.current.checkForUpdate()).toBe(true)
        })
        // Asking does not decide for the reader: `needRefresh` is set by the browser's own answer, not by the check.
        expect(result.current.needRefresh).toBe(false)
    })

    it('falls back to the browser registration, and answers false when an update cannot be asked for', async () => {
        const registration = {
            update: vi.fn().mockRejectedValue(new Error('offline')),
            waiting: null,
            installing: null,
        } as unknown as ServiceWorkerRegistration
        Object.defineProperty(navigator, 'serviceWorker', {
            configurable: true,
            value: {
                addEventListener: () => {},
                removeEventListener: () => {},
                getRegistration: async () => registration,
            },
        })
        const { result } = renderHook(() => usePwaUpdate())

        // Nothing has registered yet: the browser is asked, and its failure is an answer rather than a throw.
        await act(async () => {
            expect(await result.current.checkForUpdate()).toBe(false)
        })
        expect(registration.update).toHaveBeenCalledTimes(1)
    })

    it('wires registration update checks from onRegistered', () => {
        vi.useFakeTimers()

        const registration = {
            update: vi.fn().mockResolvedValue(undefined),
        } as unknown as ServiceWorkerRegistration

        renderHook(() => usePwaUpdate())

        act(() => {
            capturedOptions.onRegistered?.(registration)
        })

        expect(registration.update).toHaveBeenCalledTimes(1)
        vi.advanceTimersByTime(PWA_UPDATE_CHECK_INTERVAL_MS)
        expect(registration.update).toHaveBeenCalledTimes(2)

        vi.useRealTimers()
    })

    it('offers the new shell when /version.json reports another build while the new worker is already active', async () => {
        const originalFetch = globalThis.fetch
        globalThis.fetch = vi.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ gitSha: 'newsha', buildNumber: 2 }),
        }) as unknown as typeof fetch
        try {
            const registration = {
                update: vi.fn().mockResolvedValue(undefined),
                waiting: null,
                installing: null,
            } as unknown as ServiceWorkerRegistration
            const { result } = renderHook(() => usePwaUpdate())

            act(() => {
                capturedOptions.onRegistered?.(registration)
            })
            // No waiting worker exists (it already activated while the page was hidden),
            // yet the server serves a build this page does not run: the banner comes up.
            await vi.waitFor(() => expect(result.current.needRefresh).toBe(true))

            await act(async () => {
                expect(await result.current.checkForUpdate()).toBe(true)
            })
        } finally {
            globalThis.fetch = originalFetch
        }
    })
})

describe('setupShellVersionUpdateChecks', () => {
    it('asks the service worker to update when /version.json reports another build', async () => {
        const registration = { update: vi.fn().mockResolvedValue(undefined) } as unknown as ServiceWorkerRegistration
        const fetchFn = vi.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ gitSha: 'news1234', buildNumber: 99 }),
        })
        const cleanup = setupShellVersionUpdateChecks(registration, {
            fetchFn: fetchFn as unknown as typeof fetch,
            runningStamp: { gitSha: 'old12345', buildNumber: 98 },
            intervalMs: 60_000,
        })
        await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledWith('/version.json', expect.objectContaining({ cache: 'no-store' })))
        await vi.waitFor(() => expect(registration.update).toHaveBeenCalledTimes(1))
        cleanup()
    })

    it('does not ask for a worker update when the deployed build matches and ignores failures', async () => {
        const registration = { update: vi.fn().mockResolvedValue(undefined) } as unknown as ServiceWorkerRegistration
        const fetchFn = vi.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ gitSha: 'same1234', buildNumber: 7 }),
        })
        const cleanup = setupShellVersionUpdateChecks(registration, {
            fetchFn: fetchFn as unknown as typeof fetch,
            runningStamp: { gitSha: 'same1234', buildNumber: 7 },
            intervalMs: 60_000,
        })
        await Promise.resolve()
        await Promise.resolve()
        expect(registration.update).not.toHaveBeenCalled()
        cleanup()
    })

    it('offers each new server build once and retries a failed worker update on the next poll', async () => {
        const update = vi.fn()
            .mockRejectedValueOnce(new Error('offline'))
            .mockResolvedValue(undefined)
        const registration = { update } as unknown as ServiceWorkerRegistration
        const fetchFn = vi.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ gitSha: 'news1234', buildNumber: 99 }),
        })
        const onShellChanged = vi.fn()
        const cleanup = setupShellVersionUpdateChecks(registration, {
            fetchFn: fetchFn as unknown as typeof fetch,
            runningStamp: { gitSha: 'old12345', buildNumber: 98 },
            intervalMs: 20,
            onShellChanged,
        })
        try {
            // The first update failed: the next poll sees the same build again, does not
            // offer it a second time, and retries the worker update until it succeeds.
            await vi.waitFor(() => expect(update.mock.calls.length).toBeGreaterThanOrEqual(2))
            await new Promise((resolve) => setTimeout(resolve, 60))
            expect(update.mock.calls.length).toBe(2)
            expect(onShellChanged).toHaveBeenCalledTimes(1)
        } finally {
            cleanup()
        }
    })
})
