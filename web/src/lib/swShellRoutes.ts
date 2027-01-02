/**
 * The order in which the service worker registers its two shell routes.
 *
 * Workbox answers a fetch with the first registered route that matches. The
 * precache route matches a navigation to `/` through its `directoryIndex`
 * (`index.html`), so registered first it answered every root navigation from
 * the precached shell — still the previous generation's while a new worker was
 * installing — and the network-first navigation route behind it was never
 * consulted. That is how an open page kept starting the old shell after a
 * deploy even though the server was already serving the new one.
 *
 * The navigation route therefore goes first; the precache route stays behind
 * it for offline navigations (the navigation handler falls back to the
 * precached shell) and for the subresources the manifest covers.
 */
export function registerShellRoutes<RouteType>(options: {
    navigationRoute: RouteType
    registerRoute: (route: RouteType) => void
    registerPrecacheRoute: () => void
}): void {
    options.registerRoute(options.navigationRoute)
    options.registerPrecacheRoute()
}