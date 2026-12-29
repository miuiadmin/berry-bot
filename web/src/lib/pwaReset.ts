/**
 * The last-resort escape hatch for a page whose service worker keeps serving
 * an old shell: unregister every worker, drop every CacheStorage entry (the
 * precache included) and reload. The next navigation goes to the network.
 *
 * localStorage and IndexedDB are left alone: sign-in, settings and drafts stay.
 */

import { recordReloadDiagnostic } from '@/lib/webDiagnostics'

/** Unregister every service worker and delete all CacheStorage entries for this origin. */
export async function clearPwaCachesAndUnregister(): Promise<void> {
    const serviceWorker = typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined
    if (serviceWorker && typeof serviceWorker.getRegistrations === 'function') {
        try {
            const registrations = await serviceWorker.getRegistrations()
            await Promise.all(registrations.map((registration) => registration.unregister().catch(() => false)))
        } catch {
            // Best-effort: the cache clear and reload below still move the page forward.
        }
    }
    if (typeof caches !== 'undefined') {
        try {
            const keys = await caches.keys()
            await Promise.all(keys.map((key) => caches.delete(key).catch(() => false)))
        } catch {
            // Best-effort.
        }
    }
}

/** Clear the PWA's cached shell and reload from the network. */
export async function hardResetPwa(options: { reloadPage?: () => void } = {}): Promise<void> {
    await clearPwaCachesAndUnregister()
    recordReloadDiagnostic('pwa-hard-reset')
    const reloadPage = options.reloadPage ?? (() => window.location.reload())
    reloadPage()
}
