import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearPwaCachesAndUnregister, hardResetPwa } from '@/lib/pwaReset'

describe('pwaReset', () => {
    const originalServiceWorker = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker')

    beforeEach(() => {
        vi.clearAllMocks()
    })

    afterEach(() => {
        vi.unstubAllGlobals()
        if (originalServiceWorker) {
            Object.defineProperty(navigator, 'serviceWorker', originalServiceWorker)
        } else {
            delete (navigator as unknown as Record<string, unknown>).serviceWorker
        }
    })

    it('unregisters every worker, deletes every cache, then reloads', async () => {
        const order: string[] = []
        const unregister = vi.fn(async () => {
            order.push('unregister')
            return true
        })
        Object.defineProperty(navigator, 'serviceWorker', {
            configurable: true,
            value: { getRegistrations: vi.fn(async () => [{ unregister }, { unregister }]) },
        })
        vi.stubGlobal('caches', {
            keys: vi.fn(async () => ['workbox-precache', 'lazy-app-chunks']),
            delete: vi.fn(async (key: string) => {
                order.push(`delete-${key}`)
                return true
            }),
        })
        const reloadPage = vi.fn(() => {
            order.push('reload')
        })

        await hardResetPwa({ reloadPage })

        expect(unregister).toHaveBeenCalledTimes(2)
        expect(order).toContain('delete-workbox-precache')
        expect(order).toContain('delete-lazy-app-chunks')
        expect(reloadPage).toHaveBeenCalledTimes(1)
        // Workers go first: a reload still controlled by the old worker would serve the stale shell again.
        expect(order.indexOf('reload')).toBe(order.length - 1)
        expect(order.indexOf('unregister')).toBeLessThan(order.indexOf('delete-workbox-precache'))
    })

    it('still reloads when unregistering or clearing throws', async () => {
        Object.defineProperty(navigator, 'serviceWorker', {
            configurable: true,
            value: {
                getRegistrations: vi.fn(async () => {
                    throw new Error('nope')
                }),
            },
        })
        vi.stubGlobal('caches', {
            keys: vi.fn(async () => {
                throw new Error('nope')
            }),
            delete: vi.fn(async () => false),
        })
        const reloadPage = vi.fn()

        await clearPwaCachesAndUnregister()
        await hardResetPwa({ reloadPage })

        expect(reloadPage).toHaveBeenCalledTimes(1)
    })
})
