/**
 * Lightweight, always-on Web diagnostics for the Rust stack.
 *
 * The legacy telemetry SDK is negotiated off in core mode, so the shipped Web
 * emitted nothing at all. This module reports a small allowlisted set of
 * numeric measurements and safe enums to the Rust hub's existing
 * POST /api/v1/telemetry/events endpoint:
 *   - boot / reload (navigation type, reload count, navigation timings)
 *   - per-request timings for core-bridge REST calls (normalized route, no ids)
 *   - session open first row / ready timings
 *   - PWA shell update ping / activation decisions
 *
 * It never sends message text, titles, search text, tokens, URLs with ids or
 * query strings. Fail-silent: diagnostics must never break the app.
 */

export type WebDiagnosticEvent = {
    type: 'web'
    name: string
    value?: number
    ts: number
    attributes?: Record<string, string | number | boolean>
}

type Sink = { hubBaseUrl: string; token: string }

const ATTRIBUTES_JSON_MAX = 3500
const MAX_QUEUE = 200
const FLUSH_COUNT = 20
const FLUSH_MS = 10_000

const isTest = (() => {
    try {
        return import.meta.env.MODE === 'test'
    } catch {
        return false
    }
})()

let sink: Sink | null = null
let queue: WebDiagnosticEvent[] = []
let flushTimer: ReturnType<typeof setTimeout> | null = null
let flushing = false
let installed = false
let longTaskObserver: PerformanceObserver | null = null
let lastLongTaskAt = 0

/** Anything past a minute is a suspended tab, not a blocked main thread. */
const MAX_LONG_TASK_MS = 60_000
/** A slow operation shorter than this is not worth an event. */
const SLOW_OPERATION_MIN_MS = 25

function finite(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value)
}

function cleanAttributes(input: Record<string, unknown> | undefined): Record<string, string | number | boolean> | undefined {
    if (!input) return undefined
    const out: Record<string, string | number | boolean> = {}
    for (const [key, raw] of Object.entries(input)) {
        if (typeof raw === 'string') {
            out[key.slice(0, 40)] = raw.slice(0, 120)
        } else if (finite(raw)) {
            out[key.slice(0, 40)] = Math.round(raw * 100) / 100
        } else if (typeof raw === 'boolean') {
            out[key.slice(0, 40)] = raw
        }
    }
    try {
        if (JSON.stringify(out).length > ATTRIBUTES_JSON_MAX) return undefined
    } catch {
        return undefined
    }
    return Object.keys(out).length > 0 ? out : undefined
}

/** Normalize a REST path to a route template: no ids, no query string. */
export function webDiagnosticPath(path: string): string {
    const noQuery = path.split('?')[0]!.split('#')[0]!
    const segments = noQuery.split('/').filter((segment, index) => index === 0 || segment.length > 0)
    return segments.map((segment) => {
        if (!segment) return segment
        if (
            /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(segment)
            || /^[0-9a-f]{16,}$/i.test(segment)
            || /^\d+$/.test(segment)
            || /^[A-Za-z0-9_-]{16,}$/.test(segment)
        ) return ':id'
        return segment
    }).join('/').slice(0, 120)
}

export function webDiagnosticRoute(pathname: string): string {
    const path = webDiagnosticPath(pathname)
    return path.length > 0 ? path : '/'
}

function scheduleFlush(): void {
    if (flushTimer !== null) return
    flushTimer = setTimeout(() => {
        flushTimer = null
        void flushWebDiagnostics(false)
    }, FLUSH_MS)
}

export function recordWebDiagnostic(
    name: string,
    value?: number,
    attributes?: Record<string, unknown>,
): void {
    if (isTest) return
    try {
        const safeName = name.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 128)
        if (!safeName) return
        const event: WebDiagnosticEvent = {
            type: 'web',
            name: safeName,
            ts: Date.now(),
            ...(finite(value) ? { value } : {}),
            ...(cleanAttributes(attributes) ? { attributes: cleanAttributes(attributes) } : {})
        }
        queue.push(event)
        if (queue.length > MAX_QUEUE) queue.shift()
        if (queue.length >= FLUSH_COUNT) void flushWebDiagnostics(false)
        else if (sink) scheduleFlush()
    } catch {
        // fail-silent
    }
}

/** Whether the core-native diagnostics uplink is attached (available in production core mode). */
export function hasWebDiagnosticSink(): boolean {
    return sink !== null && !isTest
}

/** Attach the current hub origin + auth token (called by CoreRest on construction). */
export function attachWebDiagnosticSink(hubBaseUrl: string, token: string | null): void {
    if (isTest) return
    try {
        if (!token || !hubBaseUrl) {
            sink = null
            return
        }
        sink = { hubBaseUrl: hubBaseUrl.replace(/\/+$/, ''), token }
        installLifecycleFlush()
        if (queue.length > 0) {
            void flushWebDiagnostics(false)
        } else {
            scheduleFlush()
        }
    } catch {
        // fail-silent
    }
}

/** Flush the queue now (keepalive for pagehide/visibility hidden/unload). */
export async function flushWebDiagnostics(keepalive: boolean): Promise<void> {
    if (isTest || flushing || !sink || queue.length === 0) return
    flushing = true
    if (flushTimer !== null) {
        clearTimeout(flushTimer)
        flushTimer = null
    }
    const events = queue.splice(0, 50)
    const target = sink
    try {
        const response = await fetch(`${target.hubBaseUrl}/api/v1/telemetry/events`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${target.token}`,
                'x-berry-telemetry': '1'
            },
            body: JSON.stringify({ events }),
            keepalive,
            cache: 'no-store'
        })
        if (!response.ok) {
            // Drop the batch; telemetry must never retry-storm the hub.
        }
    } catch {
        // fail-silent
    } finally {
        flushing = false
        if (queue.length > 0) {
            if (queue.length >= FLUSH_COUNT) void flushWebDiagnostics(false)
            else scheduleFlush()
        }
    }
}

function installLifecycleFlush(): void {
    if (installed || typeof window === 'undefined') return
    installed = true
    try {
        const flushNow = (): void => { void flushWebDiagnostics(true) }
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
            document.addEventListener('visibilitychange', () => {
                if (document.visibilityState === 'hidden') flushNow()
            })
        }
        window.addEventListener('pagehide', flushNow)
        window.addEventListener('beforeunload', flushNow)
        installLongTaskObserver()
    } catch {
        // fail-silent
    }
}

function installLongTaskObserver(): void {
    if (longTaskObserver || typeof PerformanceObserver === 'undefined') return
    try {
        longTaskObserver = new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) {
                const durationMs = Math.round(entry.duration)
                if (durationMs < 50) continue
                // A suspended tab reports the whole suspension as one entry
                // (minutes, not a blocked main thread). Those are not jank and
                // would hide the real tail of the distribution.
                if (durationMs > MAX_LONG_TASK_MS) continue
                const now = Date.now()
                // One sample per two seconds is enough to see jank without
                // flooding telemetry on a slow device.
                if (now - lastLongTaskAt < 2000) continue
                lastLongTaskAt = now
                recordWebDiagnostic('longtask', durationMs, {
                    route: typeof window !== 'undefined' ? webDiagnosticRoute(window.location.pathname) : undefined,
                    hidden: typeof document !== 'undefined' && document.visibilityState === 'hidden',
                    name: typeof entry.name === 'string' ? entry.name.slice(0, 40) : undefined
                })
            }
        })
        longTaskObserver.observe({ entryTypes: ['longtask'] })
    } catch {
        longTaskObserver = null
    }
}

// ---- boot / reload ---------------------------------------------------------

const BOOT_KEY = 'berry-diagnostics-boots-v1'
const RELOAD_INTENT_KEY = 'berry-diagnostics-reload-intent-v1'
const BOOT_WINDOW_MS = 10 * 60 * 1000
const moduleLoadedAt = typeof performance !== 'undefined' ? performance.now() : 0

type BootEntry = { at: number; route: string; navigationType: string }

function readBootHistory(): BootEntry[] {
    try {
        const raw = sessionStorage.getItem(BOOT_KEY)
        if (!raw) return []
        const parsed: unknown = JSON.parse(raw)
        if (!Array.isArray(parsed)) return []
        return parsed
            .filter((row): row is BootEntry => (
                typeof row === 'object' && row !== null
                && finite((row as BootEntry).at)
                && typeof (row as BootEntry).route === 'string'
                && typeof (row as BootEntry).navigationType === 'string'
            ))
            .slice(-50)
    } catch {
        return []
    }
}

function navigationEntry(): PerformanceNavigationTiming | null {
    try {
        const entries = performance.getEntriesByType?.('navigation') as PerformanceNavigationTiming[] | undefined
        return entries && entries.length > 0 ? entries[0]! : null
    } catch {
        return null
    }
}

export function recordBootDiagnostic(extra: {
    locale_ms?: number
    telegram_sdk_ms?: number
    render_ms?: number
    route?: string
} = {}): void {
    if (isTest) return
    try {
        const now = Date.now()
        const navigation = navigationEntry()
        const navigationType = navigation?.type ?? 'navigate'
        const route = extra.route ?? webDiagnosticRoute(window.location.pathname)
        const history = readBootHistory().filter((entry) => now - entry.at <= BOOT_WINDOW_MS)
        const before = history.length
        history.push({ at: now, route, navigationType })
        try { sessionStorage.setItem(BOOT_KEY, JSON.stringify(history.slice(-50))) } catch { /* ignore */ }
        const bootMs = typeof performance !== 'undefined' ? performance.now() - moduleLoadedAt : 0
        const reloadCount = history.filter((entry) => entry.navigationType === 'reload').length
        const sameRoute = history.filter((entry) => entry.route === route).length
        let reloadReason: string | undefined
        try {
            const rawIntent = sessionStorage.getItem(RELOAD_INTENT_KEY)
            sessionStorage.removeItem(RELOAD_INTENT_KEY)
            const parsedIntent = rawIntent ? JSON.parse(rawIntent) as { reason?: unknown; at?: unknown } : null
            if (parsedIntent && typeof parsedIntent.reason === 'string'
                && typeof parsedIntent.at === 'number' && Number.isFinite(parsedIntent.at)
                && now - parsedIntent.at >= 0 && now - parsedIntent.at < 60_000) {
                reloadReason = parsedIntent.reason.slice(0, 80)
            }
        } catch { /* ignore */ }
        recordWebDiagnostic('boot', bootMs, {
            navigation_type: navigationType,
            route,
            boot_count_10m: before + 1,
            reload_count_10m: reloadCount,
            same_route_count_10m: sameRoute,
            boot_ms: bootMs,
            module_start_ms: moduleLoadedAt,
            ttfb_ms: finite(navigation?.responseStart) ? navigation!.responseStart : undefined,
            dom_content_loaded_ms: finite(navigation?.domContentLoadedEventEnd) ? navigation!.domContentLoadedEventEnd : undefined,
            load_event_ms: finite(navigation?.loadEventEnd) ? navigation!.loadEventEnd : undefined,
            sw_controlled: typeof navigator !== 'undefined' && Boolean(navigator.serviceWorker?.controller),
            visibility_hidden: typeof document !== 'undefined' ? document.visibilityState === 'hidden' : false,
            ...(reloadReason ? { reload_reason: reloadReason } : {}),
            ...(extra.locale_ms !== undefined ? { locale_ms: extra.locale_ms } : {}),
            ...(extra.telegram_sdk_ms !== undefined ? { telegram_sdk_ms: extra.telegram_sdk_ms } : {}),
            ...(extra.render_ms !== undefined ? { render_ms: extra.render_ms } : {})
        })
    } catch {
        // fail-silent
    }
}

// ---- HTTP request timing ---------------------------------------------------

export function recordHttpDiagnostic(input: {
    method: string
    path: string
    status: number
    durationMs: number
    outcome: string
    responseBytes?: number
    requestBytes?: number
    timeout?: boolean
    hidden?: boolean
    aborted?: boolean
    online?: boolean
    serverMs?: number
}): void {
    if (isTest) return
    recordWebDiagnostic('http', input.durationMs, {
        method: input.method.toUpperCase(),
        path: webDiagnosticPath(input.path),
        status: input.status,
        outcome: input.outcome,
        response_bytes: input.responseBytes,
        request_bytes: input.requestBytes,
        timeout: input.timeout === true,
        hidden: input.hidden === true,
        aborted: input.aborted === true,
        online: input.online,
        server_ms: input.serverMs
    })
}

/**
 * The hub's own processing time from a `Server-Timing` header
 * (`app;dur=12.3`), so a client duration can be split into hub work and the
 * network/proxy/queue in front of it. Unparseable or absent → undefined.
 */
export function parseServerTimingMs(header: string | null | undefined): number | undefined {
    if (!header) return undefined
    for (const entry of header.split(',')) {
        const parts = entry.split(';').map((part) => part.trim())
        const name = parts[0]?.toLowerCase()
        if (name !== 'app') continue
        for (const part of parts.slice(1)) {
            const match = /^dur\s*=\s*([0-9]+(?:\.[0-9]+)?)$/i.exec(part)
            if (match) {
                const ms = Number(match[1])
                if (Number.isFinite(ms) && ms >= 0) return ms
            }
        }
    }
    return undefined
}

/** Record the reason a page is about to reload, then flush while the old page still lives. */
export function recordReloadDiagnostic(reason: string): void {
    if (isTest) return
    try {
        try {
            sessionStorage.setItem(RELOAD_INTENT_KEY, JSON.stringify({ reason, at: Date.now() }))
        } catch { /* storage unavailable: the flushed event is the only record */ }
        recordWebDiagnostic('reload', 1, {
            reason,
            route: typeof window !== 'undefined' ? webDiagnosticRoute(window.location.pathname) : undefined,
            navigation: typeof performance !== 'undefined'
                ? (performance.getEntriesByType?.('navigation') as PerformanceNavigationTiming[] | undefined)?.[0]?.type
                : undefined,
            sw_controlled: typeof navigator !== 'undefined' && Boolean(navigator.serviceWorker?.controller)
        })
        void flushWebDiagnostics(true)
    } catch {
        // fail-silent
    }
}

/**
 * Report a synchronous operation that took long enough to block a frame.
 * `startedAt` is a `performance.now()` reading taken before the work.
 */
export function recordSlowOperation(
    name: string,
    startedAt: number,
    attributes: Record<string, unknown> = {},
    minMs: number = SLOW_OPERATION_MIN_MS,
): void {
    if (isTest) return
    try {
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
        const elapsed = Math.round(now - startedAt)
        if (elapsed < minMs) return
        recordWebDiagnostic(name, elapsed, attributes)
    } catch {
        // fail-silent
    }
}

// ---- shell update / session open ------------------------------------------

export function recordShellUpdateDiagnostic(input: {
    action: string
    entryChanged?: boolean
    visibility?: string
    composing?: boolean
    answered?: boolean
}): void {
    if (isTest) return
    recordWebDiagnostic('shell_update', 1, {
        action: input.action,
        entry_changed: input.entryChanged === true,
        visibility: input.visibility,
        composing: input.composing === true,
        answered: input.answered
    })
}

export function recordSessionOpenDiagnostic(name: 'session_open_first_row' | 'session_open_ready', ms: number, attrs: Record<string, unknown> = {}): void {
    if (isTest) return
    recordWebDiagnostic(name, ms, attrs)
}
