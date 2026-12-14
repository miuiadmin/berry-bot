import { FALLBACK_ORIGINS_STORAGE_KEY } from '@/lib/storageKeys'
import { getRuntimeFallbackOriginsRaw } from '@/lib/runtime-config'

export { FALLBACK_ORIGINS_STORAGE_KEY }
export const DEFAULT_FAILOVER_THRESHOLD = 3
export const DEFAULT_HEALTH_PROBE_TIMEOUT_MS = 5_000
/** Out-of-band primary recovery probe cadence while operating on a fallback origin (4 min, within 3-5 min). */
export const DEFAULT_PRIMARY_PROBE_INTERVAL_MS = 4 * 60_000
/** Consecutive healthy primary probes required before smoothly switching back from a fallback origin. */
export const DEFAULT_PRIMARY_RECOVERY_SUCCESSES = 2

export type EndpointPoolOptions = {
    logicalHubOrigin: string
    fallbackOrigins?: readonly string[]
    failoverThreshold?: number
    probeTimeoutMs?: number
    primaryProbeIntervalMs?: number
    primaryRecoverySuccesses?: number
    fetchImpl?: typeof fetch
}

function normalizeOrigin(raw: string): string | null {
    const trimmed = raw.trim()
    if (!trimmed) return null
    try {
        const parsed = new URL(trimmed)
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return null
        }
        return parsed.origin
    } catch {
        return null
    }
}

export function parseFallbackOrigins(raw: unknown, excludeOrigin?: string): string[] {
    const normalizedExclude = excludeOrigin ? normalizeOrigin(excludeOrigin) ?? excludeOrigin.trim() : null
    let items: unknown[] = []

    if (Array.isArray(raw)) {
        items = raw
    } else if (typeof raw === 'string') {
        const trimmed = raw.trim()
        if (!trimmed) return []
        if (trimmed.startsWith('[')) {
            try {
                const parsed: unknown = JSON.parse(trimmed)
                if (Array.isArray(parsed)) {
                    items = parsed
                }
            } catch {
                return []
            }
        } else {
            items = trimmed.split(/[\s,]+/)
        }
    } else {
        return []
    }

    const seen = new Set<string>()
    const result: string[] = []
    for (const item of items) {
        if (typeof item !== 'string') continue
        const origin = normalizeOrigin(item)
        if (!origin) continue
        if (normalizedExclude && origin === normalizedExclude) continue
        if (seen.has(origin)) continue
        seen.add(origin)
        result.push(origin)
    }
    return result
}

function readLocalStorageFallbackRaw(): string | null {
    try {
        if (typeof localStorage === 'undefined') return null
        return localStorage.getItem(FALLBACK_ORIGINS_STORAGE_KEY)
    } catch {
        return null
    }
}

function readGlobalFallbackRaw(): unknown {
    try {
        const g = globalThis as { __BERRY_FALLBACK_ORIGINS__?: unknown; __HAPI_FALLBACK_ORIGINS__?: unknown }
        return g.__BERRY_FALLBACK_ORIGINS__ ?? g.__HAPI_FALLBACK_ORIGINS__
    } catch {
        return undefined
    }
}

/**
 * Reads optional fallback API origins from `localStorage['berry_fallback_origins']`,
 * global runtime injection (`__BERRY_FALLBACK_ORIGINS__`, formerly `__HAPI_FALLBACK_ORIGINS__`), or `VITE_FALLBACK_ORIGINS`.
 * Returns an empty array when unconfigured (zero-overhead pass-through).
 */
export function readConfiguredFallbackOrigins(primaryOrigin?: string): string[] {
    const stored = readLocalStorageFallbackRaw()
    if (stored !== null && stored.trim().length > 0) {
        return parseFallbackOrigins(stored, primaryOrigin)
    }
    const injected = readGlobalFallbackRaw()
    if (injected !== undefined && injected !== null) {
        const parsed = parseFallbackOrigins(injected, primaryOrigin)
        if (parsed.length > 0) return parsed
    }
    const fromEnv = getRuntimeFallbackOriginsRaw()
    if (fromEnv) {
        return parseFallbackOrigins(fromEnv, primaryOrigin)
    }
    return []
}

export function writeConfiguredFallbackOrigins(origins: readonly string[]): void {
    const normalized = parseFallbackOrigins(origins)
    try {
        if (typeof localStorage !== 'undefined') {
            if (normalized.length === 0) {
                localStorage.removeItem(FALLBACK_ORIGINS_STORAGE_KEY)
            } else {
                localStorage.setItem(FALLBACK_ORIGINS_STORAGE_KEY, JSON.stringify(normalized))
            }
        }
    } catch {
        // Ignore storage errors
    }
    resetEndpointPoolsForTests()
}

export function isTransportFailureStatus(status: number): boolean {
    return status === 502 || status === 503 || status === 504 || (status >= 520 && status <= 530)
}

/**
 * Classifies whether an error represents a transport/origin-level failure that should
 * count toward automatic failover. Business 4xx responses, caller-initiated aborts,
 * superseded requests, and auth proxy redirects NEVER count as transport failures.
 */
export function isTransportFailureError(error: unknown): boolean {
    if (!error || typeof error !== 'object') {
        return false
    }
    const err = error as {
        name?: unknown
        status?: unknown
        timedOut?: unknown
        superseded?: unknown
        message?: unknown
    }
    if (err.superseded === true) {
        return false
    }
    if (err.name === 'AuthProxyRedirectError') {
        return false
    }
    if (err.timedOut === true || err.name === 'ApiTimeoutError' || err.name === 'TimeoutError') {
        return true
    }
    if (err.name === 'AbortError') {
        return false
    }
    if (typeof err.status === 'number') {
        if (err.status >= 400 && err.status < 500) {
            return false
        }
        return isTransportFailureStatus(err.status)
    }
    if (error instanceof TypeError) {
        return true
    }
    if (typeof err.message === 'string') {
        return /failed to fetch|load failed|network|connect-timeout|transport-error|heartbeat-timeout|econnrefused|etimedout/i.test(err.message)
    }
    return false
}

export class EndpointPool {
    readonly logicalHubOrigin: string
    private readonly fallbackOrigins: string[]
    private readonly failoverThreshold: number
    private readonly probeTimeoutMs: number
    private readonly primaryProbeIntervalMs: number
    private readonly primaryRecoverySuccesses: number
    private readonly fetchImpl: typeof fetch

    private activeOrigin: string
    private consecutiveFailures = 0
    private probing = false
    private primaryHealthyStreak = 0
    private primaryProbeTimer: ReturnType<typeof setInterval> | null = null
    private primaryProbeInFlight = false
    private disposed = false
    private readonly listeners = new Set<(activeOrigin: string) => void>()

    constructor(options: EndpointPoolOptions) {
        this.logicalHubOrigin = normalizeOrigin(options.logicalHubOrigin) ?? options.logicalHubOrigin
        this.fallbackOrigins = parseFallbackOrigins(options.fallbackOrigins ?? [], this.logicalHubOrigin)
        this.failoverThreshold = Math.max(1, options.failoverThreshold ?? DEFAULT_FAILOVER_THRESHOLD)
        this.probeTimeoutMs = Math.max(100, options.probeTimeoutMs ?? DEFAULT_HEALTH_PROBE_TIMEOUT_MS)
        this.primaryProbeIntervalMs = Math.max(1_000, options.primaryProbeIntervalMs ?? DEFAULT_PRIMARY_PROBE_INTERVAL_MS)
        this.primaryRecoverySuccesses = Math.max(1, options.primaryRecoverySuccesses ?? DEFAULT_PRIMARY_RECOVERY_SUCCESSES)
        this.fetchImpl = options.fetchImpl ?? ((...args) => globalThis.fetch(...args))
        this.activeOrigin = this.logicalHubOrigin
    }

    getActiveOrigin(): string {
        return this.activeOrigin
    }

    isUsingFallback(): boolean {
        return this.activeOrigin !== this.logicalHubOrigin
    }

    hasFallbacks(): boolean {
        return this.fallbackOrigins.length > 0
    }

    getFallbackOrigins(): readonly string[] {
        return this.fallbackOrigins
    }

    getConsecutiveFailures(): number {
        return this.consecutiveFailures
    }

    subscribe(listener: (activeOrigin: string) => void): () => void {
        this.listeners.add(listener)
        return () => {
            this.listeners.delete(listener)
        }
    }

    reportSuccess(origin?: string): void {
        if (this.disposed || this.fallbackOrigins.length === 0) return
        const target = origin ? (normalizeOrigin(origin) ?? origin) : this.activeOrigin
        if (target === this.activeOrigin) {
            this.consecutiveFailures = 0
        }
    }

    reportFailure(origin?: string, error?: unknown): void {
        if (this.disposed || this.fallbackOrigins.length === 0) return
        if (error !== undefined && !isTransportFailureError(error)) {
            return
        }
        const target = origin ? (normalizeOrigin(origin) ?? origin) : this.activeOrigin
        if (target !== this.activeOrigin) {
            return
        }
        this.consecutiveFailures += 1
        if (this.consecutiveFailures >= this.failoverThreshold && !this.probing) {
            void this.probeAndFailover()
        }
    }

    async probeHealth(origin: string): Promise<boolean> {
        if (this.disposed) return false
        let healthUrl: string
        try {
            healthUrl = new URL('/health', origin).toString()
        } catch {
            return false
        }
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
        const timer = controller
            ? setTimeout(() => {
                controller.abort(new DOMException('Health probe timed out', 'TimeoutError'))
            }, this.probeTimeoutMs)
            : null
        try {
            const response = await this.fetchImpl(healthUrl, {
                method: 'GET',
                cache: 'no-store',
                ...(controller ? { signal: controller.signal } : {})
            })
            return response.ok
        } catch {
            return false
        } finally {
            if (timer !== null) {
                clearTimeout(timer)
            }
        }
    }

    async probeAndFailover(): Promise<string> {
        if (this.disposed || this.fallbackOrigins.length === 0) {
            return this.activeOrigin
        }
        if (this.probing) {
            return this.activeOrigin
        }
        this.probing = true
        try {
            const allOrigins = [this.logicalHubOrigin, ...this.fallbackOrigins]
            const candidates = allOrigins.filter((origin) => origin !== this.activeOrigin)
            for (const candidate of candidates) {
                if (this.disposed) break
                const healthy = await this.probeHealth(candidate)
                if (healthy && !this.disposed) {
                    this.switchActiveOrigin(candidate)
                    return this.activeOrigin
                }
            }
            // No candidate answered healthy; reset streak so we do not tight-loop probes.
            this.consecutiveFailures = 0
            return this.activeOrigin
        } finally {
            this.probing = false
        }
    }

    async probePrimaryRecovery(): Promise<boolean> {
        if (this.disposed || !this.isUsingFallback() || this.primaryProbeInFlight) {
            return false
        }
        this.primaryProbeInFlight = true
        try {
            const healthy = await this.probeHealth(this.logicalHubOrigin)
            if (this.disposed || !this.isUsingFallback()) {
                return false
            }
            if (healthy) {
                this.primaryHealthyStreak += 1
                if (this.primaryHealthyStreak >= this.primaryRecoverySuccesses) {
                    this.switchActiveOrigin(this.logicalHubOrigin)
                    return true
                }
            } else {
                this.primaryHealthyStreak = 0
            }
            return false
        } finally {
            this.primaryProbeInFlight = false
        }
    }

    private switchActiveOrigin(nextOrigin: string): void {
        const changed = this.activeOrigin !== nextOrigin
        this.activeOrigin = nextOrigin
        this.consecutiveFailures = 0
        this.primaryHealthyStreak = 0
        if (this.isUsingFallback()) {
            this.startPrimaryRecoveryTimer()
        } else {
            this.stopPrimaryRecoveryTimer()
        }
        if (changed) {
            for (const listener of [...this.listeners]) {
                try {
                    listener(this.activeOrigin)
                } catch {
                    // Isolate listener errors
                }
            }
        }
    }

    private startPrimaryRecoveryTimer(): void {
        if (this.primaryProbeTimer !== null) return
        this.primaryProbeTimer = setInterval(() => {
            if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
                return
            }
            void this.probePrimaryRecovery()
        }, this.primaryProbeIntervalMs)
    }

    private stopPrimaryRecoveryTimer(): void {
        if (this.primaryProbeTimer !== null) {
            clearInterval(this.primaryProbeTimer)
            this.primaryProbeTimer = null
        }
    }

    dispose(): void {
        if (this.disposed) return
        this.disposed = true
        this.stopPrimaryRecoveryTimer()
        this.listeners.clear()
    }
}

type CachedPoolEntry = {
    fallbackKey: string
    pool: EndpointPool
}

const configuredPools = new Map<string, CachedPoolEntry>()

/**
 * Returns the shared `EndpointPool` for `logicalHubOrigin` if fallback origins
 * are configured, or `null` when unconfigured (zero-overhead pass-through).
 */
export function getConfiguredEndpointPool(logicalHubOrigin: string): EndpointPool | null {
    const normalized = normalizeOrigin(logicalHubOrigin)
    if (!normalized) {
        return null
    }
    const fallbacks = readConfiguredFallbackOrigins(normalized)
    if (fallbacks.length === 0) {
        const existing = configuredPools.get(normalized)
        if (existing) {
            existing.pool.dispose()
            configuredPools.delete(normalized)
        }
        return null
    }
    const fallbackKey = fallbacks.join('\n')
    const existing = configuredPools.get(normalized)
    if (existing && existing.fallbackKey === fallbackKey) {
        return existing.pool
    }
    if (existing) {
        existing.pool.dispose()
    }
    const pool = new EndpointPool({
        logicalHubOrigin: normalized,
        fallbackOrigins: fallbacks
    })
    configuredPools.set(normalized, { fallbackKey, pool })
    return pool
}

/**
 * Resolves the active transport origin for `logicalHubOrigin`. When no fallback
 * origins are configured, returns `logicalHubOrigin` immediately with zero overhead.
 */
export function resolveActiveTransportOrigin(logicalHubOrigin: string): string {
    return getConfiguredEndpointPool(logicalHubOrigin)?.getActiveOrigin() ?? logicalHubOrigin
}

/** Test seam: dispose and clear all cached EndpointPool instances. */
export function resetEndpointPoolsForTests(): void {
    for (const entry of configuredPools.values()) {
        entry.pool.dispose()
    }
    configuredPools.clear()
}
