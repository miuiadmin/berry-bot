/// <reference lib="webworker" />
import { addRoute as registerPrecacheRoute, createHandlerBoundToURL, precache } from 'workbox-precaching'
import { NavigationRoute, registerRoute } from 'workbox-routing'
import { CacheFirst } from 'workbox-strategies'
import { ExpirationPlugin } from 'workbox-expiration'
import {
    cleanupExpiredShareTransfers,
    ingestShareRequest,
    putShareTransfer,
} from './lib/shareTransfer'
import { shareTargetPathname } from './lib/sharePath'
import { cacheJavaScriptOnly } from './lib/swCachePolicy'
import { focusOrOpenNotificationClient, resolveNotificationTarget } from './lib/notificationClick'
import { announceActivatedShell, shellEntryOf } from './lib/shellUpdate'
import { registerShellRoutes } from './lib/swShellRoutes'

const sharePath = shareTargetPathname()

declare const self: ServiceWorkerGlobalScope & {
    __WB_MANIFEST: Array<string | { url: string; revision?: string }>
}

type PushPayload = {
    title: string
    body?: string
    icon?: string
    badge?: string
    tag?: string
    data?: {
        type?: string
        sessionId?: string
        url?: string
    }
}

const precacheManifest = self.__WB_MANIFEST
// The manifest must be in the controller before `createHandlerBoundToURL`
// binds `index.html`; the route that serves it is registered further down,
// after the navigation route.
precache(precacheManifest)

// A new generation takes over as soon as its precache is complete. It used to
// wait for the person to accept a prompt, and a refresh kept answering with the
// precached shell of the generation in control — on 2026-12-28 a reader tested
// fixes for an hour on a page three deploys old. Open pages are brought over in
// `activate` below; a navigation here is answered from the server first.
self.addEventListener('install', (event) => {
    event.waitUntil(self.skipWaiting())
})

const precachedShell = createHandlerBoundToURL('index.html')

// Navigations follow the server, so that a refresh loads the shell the hub
// serves now whichever generation is in control (a new one activates by itself
// a moment later); offline, the precached shell still answers. API, CLI,
// Socket.IO, and static hashed asset paths are not navigations of the shell.
// The navigation route must be registered before the precache route: Workbox
// takes the first route that matches, and the precache route matches a
// navigation to `/` through its `directoryIndex` (`index.html`) — registered
// first it answers every root navigation from the precached (possibly older)
// shell and the network-first route below is never reached.
registerShellRoutes({
    navigationRoute: new NavigationRoute(async ({ url, request, event }) => {
        try {
            const response = await fetch(request)
            if (response.ok) return response
        } catch {
            // Offline: the precached shell is what there is.
        }
        return precachedShell({ url, request, event, params: {} })
    }, {
        denylist: [/^\/api\//, /^\/cli\//, /^\/socket\.io\//, /^\/assets\//],
    }),
    registerRoute: (route) => { registerRoute(route) },
    registerPrecacheRoute,
})

registerRoute(
    ({ url }) => url.origin === self.location.origin && /\/assets\/shiki-[^/]+\.js$/.test(url.pathname),
    new CacheFirst({
        cacheName: 'syntax-grammars',
        plugins: [
            cacheJavaScriptOnly,
            new ExpirationPlugin({ maxEntries: 64, maxAgeSeconds: 60 * 60 * 24 * 30 }),
        ],
    }),
)

// On-demand lazy JS chunks (Mermaid, Cytoscape, Wardley, html2canvas,
// Terminal, non-core locales, etc.) excluded from initial precache to keep SW
// installation lightweight on slow networks. Hashed filenames are immutable.
registerRoute(
    ({ url }) => url.origin === self.location.origin && /\/assets\/[^/]+\.js$/.test(url.pathname),
    new CacheFirst({
        cacheName: 'lazy-app-chunks',
        plugins: [
            cacheJavaScriptOnly,
            new ExpirationPlugin({ maxEntries: 160, maxAgeSeconds: 60 * 60 * 24 * 30 }),
        ],
    }),
)

// The content-hashed wasm core is cached on first use rather than precached:
// it is >3 MB and changes with the core wasm rebuild, so precaching it made
// every phone download it during service-worker install (blocking shell
// activation on weak links) and tripped Workbox's 2 MB precache limit.
registerRoute(
    ({ url }) => url.origin === self.location.origin && /\/assets\/[^/]+\.wasm$/.test(url.pathname),
    new CacheFirst({
        cacheName: 'core-wasm',
        plugins: [
            new ExpirationPlugin({ maxEntries: 4, maxAgeSeconds: 60 * 60 * 24 * 30 }),
        ],
    }),
)

// On-demand fonts (e.g. legacy .woff fallback or lazy KaTeX fonts).
registerRoute(
    ({ url }) => url.origin === self.location.origin && /\.(?:woff2?|ttf)$/.test(url.pathname),
    new CacheFirst({
        cacheName: 'lazy-fonts',
        plugins: [
            new ExpirationPlugin({ maxEntries: 64, maxAgeSeconds: 60 * 60 * 24 * 60 }),
        ],
    }),
)

// Note: `/api/*` requests intentionally bypass Workbox `NetworkFirst` 10s
// caching so slow networks never receive 5-10 minute stale 200 OK JSON that
// silently overwrites fresher SSE / React Query state or leaks across accounts.

registerRoute(
    /^https:\/\/cdn\.socket\.io\/.*/,
    new CacheFirst({
        cacheName: 'cdn-socketio',
        plugins: [
            new ExpirationPlugin({
                maxEntries: 5,
                maxAgeSeconds: 60 * 60 * 24 * 30
            })
        ]
    })
)

registerRoute(
    /^https:\/\/telegram\.org\/.*/,
    new CacheFirst({
        cacheName: 'cdn-telegram',
        plugins: [
            new ExpirationPlugin({
                maxEntries: 5,
                maxAgeSeconds: 60 * 60 * 24 * 7
            })
        ]
    })
)

self.addEventListener('message', (event) => {
    if (event.data?.type === 'SKIP_WAITING') {
        self.skipWaiting()
    }
})

// Take the open pages over, then bring each to this generation's shell: the
// worker reloads a page nobody is looking at (or one from a generation without
// the ping listener), and tells a page in view, which reloads itself unless the
// person is writing (lib/shellUpdate).
self.addEventListener('activate', (event) => {
    // Claim the pages, then bring them over inside the activate lifetime. A bare
    // setTimeout outside waitUntil can be killed with the worker before it runs
    // (iOS/Safari), silently leaving open pages on the old shell. Navigations
    // are network-first now, so answering after `claim()` is safe.
    event.waitUntil(self.clients.claim().then(() => bringPagesOver()))
})

async function bringPagesOver(): Promise<void> {
    try {
        await announceActivatedShell({ clients: self.clients, entry: await precachedShellEntry() })
    } catch (error) {
        // The pages are still served the new shell on their next navigation.
        console.warn('shell announcement failed', error)
    }
}

/** This generation's precached `index.html`, looked up by the key workbox stored it under. By URL alone the
 *  cache can still hold the previous generation's copy at the moment this one activates, and answers with it. */
async function precachedShellDocument(): Promise<Response | undefined> {
    const entry = precacheManifest.find((item) => (typeof item === 'string' ? item : item.url).split(/[?#]/)[0]?.endsWith('index.html'))
    if (!entry) return undefined
    if (typeof entry === 'string') return caches.match(entry)
    const url = new URL(entry.url, self.location.href)
    if (entry.revision) url.searchParams.set('__WB_REVISION__', entry.revision)
    return caches.match(url.href)
}

/** The entry script this generation's precached `index.html` names. */
async function precachedShellEntry(): Promise<string | null> {
    const cached = await precachedShellDocument()
    if (!cached) return null
    return shellEntryOf(await cached.text())
}

self.addEventListener('push', (event) => {
    const payload = event.data?.json() as PushPayload | undefined
    if (!payload) {
        return
    }

    const title = payload.title || 'Berry Bot'
    const body = payload.body ?? ''
    const icon = payload.icon ?? '/pwa-192x192.png'
    const badge = payload.badge ?? '/pwa-64x64.png'
    const data = payload.data
    const tag = payload.tag

    event.waitUntil(
        self.registration.showNotification(title, {
            body,
            icon,
            badge,
            data,
            tag
        })
    )
})

self.addEventListener('notificationclick', (event) => {
    event.notification.close()
    const data = event.notification.data as { url?: string } | undefined
    const url = resolveNotificationTarget(data?.url, self.registration.scope)
    event.waitUntil(focusOrOpenNotificationClient(self.clients, url, self.registration.scope))
})

// Web Share Target — manifest declares POST /share, Android Chrome posts a
// multipart form with title/text/url/files. Stash in IDB so the SPA route
// can read it after the 303 redirect (which converts POST -> GET).
self.addEventListener('fetch', (event) => {
    const request = event.request
    if (request.method !== 'POST') return
    const url = new URL(request.url)
    if (url.pathname !== sharePath) return

    event.respondWith(handleShareTarget(request))
})

async function handleShareTarget(request: Request): Promise<Response> {
    // Resolve to absolute URLs because Response.redirect throws on relative
    // input per the Fetch spec; Chrome currently tolerates relative paths
    // but the SW spec is explicit and the cost of resolving is one line.
    const origin = self.location.origin
    try {
        const { redirectTo } = await ingestShareRequest(request, { put: putShareTransfer })
        return Response.redirect(new URL(redirectTo, origin).toString(), 303)
    } catch (error) {
        // Surface a minimal page if IDB write fails — don't 5xx silently or
        // the user gets a Chrome error sheet instead of useful UI.
        console.error('share-target ingest failed', error)
        return Response.redirect(new URL(`${sharePath}?error=ingest`, origin).toString(), 303)
    }
}

// Best-effort GC for stale share transfers (TTL-only — never blocks
// anything else). 1h TTL is set in shareTransfer.ts.
self.addEventListener('activate', (event) => {
    event.waitUntil(
        cleanupExpiredShareTransfers().catch((error) => {
            console.warn('share-transfer cleanup failed', error)
        })
    )
})
