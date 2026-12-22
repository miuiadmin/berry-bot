import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, watch, writeFileSync, type FSWatcher, type Stats } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { MODEL_CALL_PREFIX } from '@berry/protocol/modelCatalog'
import { configuration } from '@/configuration'
import { logger } from '@/ui/logger'
import { buildHubRequestHeaders } from './hubExtraHeaders'
import { waitBlocks, waitUntil, type Wait } from '@berry/protocol/wait'

/** Default number of consecutive connect failures before rotating to the next hub entry. */
export const DEFAULT_FAILOVER_AFTER = 3
/**
 * How long an automatic switch back (a state-file sync or a recovered authority probe) waits while the current
 * entry's socket is connected. Two origins pulling a session back and forth on a flapping network tore the socket
 * down every 10–20 s (2026-12-22: active-hub-entry.json reached revision 1746 in 13 h and every CLI session
 * reconnected on each flip; in-flight acks were lost and prompts sat "queued").
 */
export const DEFAULT_MIN_SWITCH_DWELL_MS = 60_000

/** Socket.IO connect handshake timeout (ms) so blackholed entries fail over in < 25s (3 × 8s). */
export const DEFAULT_SOCKET_CONNECT_TIMEOUT_MS = 8_000

/** Sliding window (ms) for detecting short-lived disconnect flaps. */
export const DEFAULT_FLAP_WINDOW_MS = 5 * 60 * 1000

/** Connections that drop within this lifetime (ms) after connecting count as short-lived flaps. */
export const DEFAULT_FLAP_MAX_LIFETIME_MS = 60_000

/** Number of short-lived flaps within the sliding window that triggers hub entry failover. */
export const DEFAULT_FLAP_FAILOVER_THRESHOLD = 3

/** Interval (ms) between out-of-band `/health` probes of the primary entry while on a fallback. */
export const DEFAULT_PRIMARY_PROBE_INTERVAL_MS = 3 * 60 * 1000

/** Per-probe timeout (ms) for out-of-band `GET <primary>/health` checks. */
export const DEFAULT_PRIMARY_PROBE_TIMEOUT_MS = 5_000

/** Consecutive healthy `/health` responses required before failing back to the primary entry. */
export const DEFAULT_PRIMARY_PROBE_SUCCESS_THRESHOLD = 2

/** Lightweight poll fallback interval (ms) alongside `fs.watch` for active hub entry state file sync. */
export const DEFAULT_STATE_SYNC_POLL_MS = 15_000

/** Minimum interval (ms) before re-writing an unchanged active hub entry to disk (lease renewal). */
export const DEFAULT_STATE_LEASE_RENEWAL_MS = 5 * 60 * 1000

/** Delay/interval (ms) for probing the authoritative runner entry when a session locally drifted away. */
export const DEFAULT_AUTHORITY_RECONCILE_DELAY_MS = 60_000

/** Consecutive healthy `/health` responses required before a drifted session switches back to the authoritative entry. */
export const DEFAULT_AUTHORITY_PROBE_SUCCESS_THRESHOLD = 2

/** Burst window (ms) treating back-to-back kernel-level connection rejections as local offline noise. */
export const RAPID_KERNEL_REJECT_WINDOW_MS = 300

/** Periodic wall-clock sampling interval (ms) for detecting host sleep/wake transitions. */
export const WAKE_DETECTOR_INTERVAL_MS = 2_000

/** Single-tick wall-clock jump (ms) treated as host sleep/wake. */
export const WAKE_DETECTOR_JUMP_THRESHOLD_MS = 10_000

/** Grace window (ms) after host wake during which failover failure streaks pause and reconnects stagger. */
export const WAKE_GRACE_WINDOW_MS = 12_000

/** Filename under `~/.berry-bot/` (or `BERRY_HOME`) where the runner atomically publishes its active hub entry. */
export const ACTIVE_HUB_ENTRY_FILENAME = 'active-hub-entry.json'

/** Environment variable carrying the runner's active hub entry into spawned session children. */
export const HUB_ENTRY_ENV_VAR = 'BERRY_HUB_ENTRY'

export type HubEntryChangeReason =
    | 'connect-failure'
    | 'flap'
    | 'primary-recovered'
    | 'authority-recovered'
    | 'rest-failover'
    | 'external-sync'
    | 'manual'

export type HubEntryChangeListener = (
    entry: string,
    reason: HubEntryChangeReason,
    previousEntry: string
) => void

export interface PersistedActiveHubEntry {
    url: string
    primaryUrl: string
    fallbackUrls: string[]
    updatedAt: number
    runnerPid: number
    /** Monotonic write sequence number so handoff/same-ms writes preserve strict ordering. */
    revision?: number
}

export interface HubEntryManagerOptions {
    primaryUrl: string
    fallbackUrlsEnv?: string
    /** Preferred initial active entry if it belongs to the configured ring (e.g. from BERRY_HUB_ENTRY). */
    initialActiveUrl?: string
    /** Consecutive connect failures before rotating to the next entry (default 3). */
    failoverAfter?: number
    /** Minimum time between automatic switches while the current entry is connected (default 60s). */
    minSwitchDwellMs?: number
    /** Sliding window (ms) for short-lived disconnect flap detection (default 5 min). */
    flapWindowMs?: number
    /** Disconnects within this duration (ms) of connect count as flaps (default 60s). */
    flapMaxLifetimeMs?: number
    /** Number of flaps within `flapWindowMs` that triggers failover (default 3). */
    flapThreshold?: number
    /** Enable out-of-band `/health` probing of primary while dwelling on fallback (default true). */
    enablePrimaryProbe?: boolean
    /** Interval (ms) between `/health` probes while on fallback (default 3 min). */
    primaryProbeIntervalMs?: number
    /** Timeout (ms) per `/health` probe request (default 5s). */
    primaryProbeTimeoutMs?: number
    /** Consecutive healthy `/health` responses required before switching back to primary (default 2). */
    primaryProbeSuccessThreshold?: number
    /** Fetch implementation used for `/health` probes (injectable for tests). */
    fetchImpl?: typeof globalThis.fetch
    /** Clock source in ms (injectable for deterministic tests). */
    now?: () => number
    /** Path to `active-hub-entry.json`, or `null` to disable disk state reads/writes. */
    stateFilePath?: string | null
    /** Persist active entry updates atomically to `stateFilePath` (Runner role). */
    persistState?: boolean
    /** Guard invoked before writing `active-hub-entry.json`; returning false skips the write. */
    canWrite?: () => boolean
    /** Guard invoked before writing `active-hub-entry.json`; returning true skips the write (old runner during upgrade handoff). */
    isSuperseded?: () => boolean
    /** Minimum interval (ms) before re-writing an unchanged URL for lease renewal (default 5 min). */
    stateLeaseRenewalMs?: number
    /** Watch/poll `stateFilePath` for Runner-initiated entry switches (Session role). */
    watchStateFile?: boolean
    /** Poll interval (ms) for state file sync fallback (default 15s). */
    stateSyncPollMs?: number
    /** Injectable check for whether the host currently has any non-loopback NIC (for deterministic offline tests). */
    hasNonLoopbackInterface?: () => boolean
    /** Enable lightweight 60s authority reconciliation probe when a session drifts away from `active-hub-entry.json` (default true for non-persisting managers with a stateFilePath). */
    enableAuthorityReconcile?: boolean
    /** Delay/interval (ms) before probing the authoritative entry after local session drift (default 60s). */
    authorityReconcileDelayMs?: number
    /** Consecutive healthy `/health` responses required before switching back to the authoritative entry (default 2). */
    authorityProbeSuccessThreshold?: number
}

/**
 * Lightweight 2s periodic unref()'d wall-clock jump detector for host sleep/wake.
 * When a single tick jumps more than `jumpThresholdMs` (default 10s), arms a
 * `graceWindowMs` (default 12s) grace window and invokes `onWake`.
 */
export class SystemWakeDetector {
    private timer: ReturnType<typeof setInterval> | null = null
    private lastTickAt: number
    /** A grace after a hub entry change: a `Wait`, so "still inside the grace?" has one answer (`waitBlocks`). */
    private graceWait: Wait | null = null
    private readonly now: () => number
    private readonly intervalMs: number
    private readonly jumpThresholdMs: number
    private readonly graceWindowMs: number
    private readonly onWake?: (wallDeltaMs: number) => void

    constructor(options: {
        now?: () => number
        intervalMs?: number
        jumpThresholdMs?: number
        graceWindowMs?: number
        onWake?: (wallDeltaMs: number) => void
    } = {}) {
        this.now = options.now ?? Date.now
        this.intervalMs = options.intervalMs ?? WAKE_DETECTOR_INTERVAL_MS
        this.jumpThresholdMs = options.jumpThresholdMs ?? WAKE_DETECTOR_JUMP_THRESHOLD_MS
        this.graceWindowMs = options.graceWindowMs ?? WAKE_GRACE_WINDOW_MS
        this.onWake = options.onWake
        this.lastTickAt = this.now()
    }

    start(): void {
        if (this.timer) return
        this.lastTickAt = this.now()
        this.timer = setInterval(() => {
            this.tick()
        }, this.intervalMs)
        this.timer.unref?.()
    }

    tick(): boolean {
        const current = this.now()
        const wallDelta = current - this.lastTickAt
        this.lastTickAt = current
        if (wallDelta > this.jumpThresholdMs) {
            const deadline = Math.max(this.graceWait?.deadlineAt ?? 0, current + this.graceWindowMs)
            this.graceWait = waitUntil('hub-entry:grace', deadline, 'retry')
            logger.debug(
                `[HUB ENTRY] System sleep/wake detected (wallDelta=${wallDelta}ms); entering ${this.graceWindowMs}ms grace window`
            )
            this.onWake?.(wallDelta)
            return true
        }
        return false
    }

    isInGraceWindow(currentTime: number = this.now()): boolean {
        return waitBlocks(this.graceWait, currentTime)
    }

    triggerGraceWindow(durationMs: number = this.graceWindowMs, currentTime: number = this.now()): void {
        const deadline = Math.max(this.graceWait?.deadlineAt ?? 0, currentTime + durationMs)
        this.graceWait = waitUntil('hub-entry:grace', deadline, 'retry')
    }

    stop(): void {
        if (this.timer) {
            clearInterval(this.timer)
            this.timer = null
        }
    }
}

/** Strips surrounding whitespace and any trailing slashes from a hub entry URL. */
export function normalizeHubEntryUrl(raw: string): string {
    return raw.trim().replace(/\/+$/, '')
}

/**
 * Builds the hub entry rotation ring: primary entry first, followed by
 * comma-separated fallback entries. Trailing slashes are strictly stripped
 * from BOTH primary and all fallback entries, and blanks/duplicates are dropped.
 */
export function buildHubEntryRotation(primaryUrl: string, fallbackUrlsEnv: string | undefined): string[] {
    const primary = normalizeHubEntryUrl(primaryUrl)
    const entries: string[] = primary ? [primary] : []
    for (const rawEntry of (fallbackUrlsEnv ?? '').split(',')) {
        const entry = normalizeHubEntryUrl(rawEntry)
        if (!entry || entries.includes(entry)) continue
        entries.push(entry)
    }
    return entries
}

/**
 * Parses `BERRY_API_FAILOVER_AFTER` (minimum 1). Unset, non-numeric or
 * non-positive values fall back to `DEFAULT_FAILOVER_AFTER` (3).
 */
export function resolveFailoverThreshold(envValue: string | undefined): number {
    const parsed = Number.parseInt((envValue ?? '').trim(), 10)
    if (!Number.isFinite(parsed) || parsed < 1) {
        return DEFAULT_FAILOVER_AFTER
    }
    return parsed
}

export function activeHubEntryFilePath(homeDir: string = configuration.happyHomeDir): string {
    return join(homeDir, ACTIVE_HUB_ENTRY_FILENAME)
}

interface CachedHubEntryFile {
    mtimeMs: number
    ino: number
    size: number
    parsed: PersistedActiveHubEntry | null
}

const activeHubEntryFileCache = new Map<string, CachedHubEntryFile>()

/** Clears the stat-based `readActiveHubEntryFile` cache (for tests). */
export function clearActiveHubEntryFileCacheForTests(): void {
    activeHubEntryFileCache.clear()
}

function clonePersistedEntry(entry: PersistedActiveHubEntry | null): PersistedActiveHubEntry | null {
    if (!entry) return null
    return {
        ...entry,
        fallbackUrls: [...entry.fallbackUrls],
    }
}

/**
 * Atomically writes the runner's currently active hub entry to disk via
 * sibling temp file + `renameSync` so session processes never see partial JSON.
 */
export function writeActiveHubEntryFile(
    record: PersistedActiveHubEntry,
    filePath: string = activeHubEntryFilePath()
): void {
    const normalized: PersistedActiveHubEntry = {
        url: normalizeHubEntryUrl(record.url),
        primaryUrl: normalizeHubEntryUrl(record.primaryUrl),
        fallbackUrls: record.fallbackUrls.map(normalizeHubEntryUrl).filter(Boolean),
        updatedAt: record.updatedAt,
        runnerPid: record.runnerPid,
        ...(typeof record.revision === 'number' && Number.isFinite(record.revision) && record.revision >= 0
            ? { revision: Math.floor(record.revision) }
            : {}),
    }
    const dir = dirname(filePath)
    const tmpPath = join(dir, `.${basename(filePath)}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`)
    try {
        if (!existsSync(dir)) {
            mkdirSync(dir, { recursive: true })
        }
        writeFileSync(tmpPath, JSON.stringify(normalized, null, 2), 'utf-8')
        renameSync(tmpPath, filePath)
        activeHubEntryFileCache.delete(filePath)
    } catch (error) {
        try {
            if (existsSync(tmpPath)) unlinkSync(tmpPath)
        } catch {
            // Best-effort temp cleanup
        }
        logger.debug('[HUB ENTRY] Failed to persist active hub entry state', error)
    }
}

/**
 * Reads `active-hub-entry.json` with a `(mtimeMs, ino, size)` stat cache so
 * unchanged files perform zero `readFileSync` and zero `JSON.parse` calls.
 */
export function readActiveHubEntryFile(
    filePath: string = activeHubEntryFilePath()
): PersistedActiveHubEntry | null {
    let stats: Stats
    try {
        stats = statSync(filePath)
    } catch {
        activeHubEntryFileCache.delete(filePath)
        return null
    }

    const cached = activeHubEntryFileCache.get(filePath)
    if (
        cached
        && cached.mtimeMs === stats.mtimeMs
        && cached.ino === stats.ino
        && cached.size === stats.size
    ) {
        return clonePersistedEntry(cached.parsed)
    }

    let parsed: PersistedActiveHubEntry | null = null
    try {
        const raw = JSON.parse(readFileSync(filePath, 'utf-8')) as Record<string, unknown>
        if (raw && typeof raw === 'object') {
            const url = typeof raw.url === 'string' ? normalizeHubEntryUrl(raw.url) : ''
            const primaryUrl = typeof raw.primaryUrl === 'string' ? normalizeHubEntryUrl(raw.primaryUrl) : ''
            const updatedAt = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0
            const runnerPid = typeof raw.runnerPid === 'number' && Number.isFinite(raw.runnerPid) ? raw.runnerPid : 0
            const revision = typeof raw.revision === 'number' && Number.isFinite(raw.revision) && raw.revision >= 0
                ? Math.floor(raw.revision)
                : undefined
            const fallbackUrls = Array.isArray(raw.fallbackUrls)
                ? raw.fallbackUrls
                    .filter((item): item is string => typeof item === 'string')
                    .map(normalizeHubEntryUrl)
                    .filter(Boolean)
                : []
            if (url && primaryUrl) {
                parsed = {
                    url,
                    primaryUrl,
                    fallbackUrls,
                    updatedAt,
                    runnerPid,
                    ...(revision !== undefined ? { revision } : {}),
                }
            }
        }
    } catch {
        parsed = null
    }

    activeHubEntryFileCache.set(filePath, {
        mtimeMs: stats.mtimeMs,
        ino: stats.ino,
        size: stats.size,
        parsed,
    })
    return clonePersistedEntry(parsed)
}

const LOCAL_NETWORK_OFFLINE_ERROR_CODES: ReadonlySet<string> = new Set([
    'ENETUNREACH',
    'EHOSTUNREACH',
    'EAI_AGAIN',
    'ENOTFOUND',
])

const LOCAL_NETWORK_OFFLINE_MESSAGE_PATTERN = /\b(ENETUNREACH|EHOSTUNREACH|EAI_AGAIN|ENOTFOUND)\b/

export function hasNonLoopbackNetworkInterface(): boolean {
    try {
        const ifaces = networkInterfaces()
        for (const entries of Object.values(ifaces)) {
            if (!entries) continue
            for (const iface of entries) {
                if (!iface.internal && Boolean(iface.address)) {
                    return true
                }
            }
        }
        return false
    } catch {
        return true
    }
}

function hasLocalNetworkOfflineErrorCode(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false
    const err = error as {
        code?: unknown
        message?: unknown
        cause?: { code?: unknown; message?: unknown } | null
        description?: { code?: unknown; message?: unknown; cause?: { code?: unknown } | null } | string | null
    }

    const candidates = [
        err.code,
        err.cause?.code,
        typeof err.description === 'object' && err.description ? err.description.code : undefined,
        typeof err.description === 'object' && err.description ? err.description.cause?.code : undefined,
    ]
    for (const code of candidates) {
        if (typeof code === 'string' && LOCAL_NETWORK_OFFLINE_ERROR_CODES.has(code)) {
            return true
        }
    }

    const messages = [
        err.message,
        err.cause?.message,
        typeof err.description === 'string' ? err.description : err.description?.message,
    ]
    for (const msg of messages) {
        if (typeof msg === 'string' && LOCAL_NETWORK_OFFLINE_MESSAGE_PATTERN.test(msg)) {
            return true
        }
    }

    return false
}

/**
 * Returns true when `error` is a local-network offline error (`ENETUNREACH` /
 * `EHOSTUNREACH` / `EAI_AGAIN` / `ENOTFOUND`) while the host has no active
 * non-loopback network interface (e.g. Wi-Fi down or mid-wake transition).
 */
export function isLocalNetworkOfflineError(
    error: unknown,
    options?: { hasNonLoopbackInterface?: () => boolean }
): boolean {
    if (!hasLocalNetworkOfflineErrorCode(error)) {
        return false
    }
    const checkNic = options?.hasNonLoopbackInterface ?? hasNonLoopbackNetworkInterface
    return !checkNic()
}

const NETWORK_ERROR_CODES: ReadonlySet<string> = new Set([
    'ECONNREFUSED',
    'ECONNRESET',
    'ECONNABORTED',
    'ETIMEDOUT',
    'ENOTFOUND',
    'EAI_AGAIN',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'EPIPE',
    'ERR_NETWORK',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_SOCKET',
    'UND_ERR_HEADERS_TIMEOUT',
])

/**
 * Determines whether a REST failure indicates an unreachable hub entry (transport
 * failure, timeout, or edge gateway 502/504) that should trigger failover to the
 * next candidate entry. Explicit aborts and HTTP 4xx/500/503 responses are NOT
 * treated as entry-level network failures.
 */
export function isNetworkFailoverError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false
    const err = error as {
        name?: unknown
        code?: unknown
        isAxiosError?: unknown
        response?: { status?: unknown } | null
        cause?: { code?: unknown } | null
    }

    if (err.code === 'ERR_CANCELED' || err.name === 'AbortError' || err.name === 'CanceledError') {
        return false
    }

    if (err.isAxiosError === true) {
        if (!err.response) return true
        const status = err.response.status
        return status === 502 || status === 504
    }

    if (err.response && typeof err.response.status === 'number') {
        return err.response.status === 502 || err.response.status === 504
    }

    if (typeof err.code === 'string' && NETWORK_ERROR_CODES.has(err.code)) {
        return true
    }

    if (typeof err.cause?.code === 'string' && NETWORK_ERROR_CODES.has(err.cause.code)) {
        return true
    }

    if (error instanceof TypeError) {
        return true
    }

    return false
}

export class HubEntryManager {
    private readonly entries: readonly string[]
    private activeIndex = 0
    private connectFailureStreak = 0
    private lastConnectErrorAt: number | null = null
    /** The longer grace a hub wake gets — also a `Wait` (kept as its own so the two can be told apart in a log). */
    private wakeGraceWait: Wait | null = null
    private readonly failoverAfter: number
    private readonly minSwitchDwellMs: number
    private lastSwitchAt = 0
    private dwellTimer: ReturnType<typeof setTimeout> | null = null
    private readonly flapWindowMs: number
    private readonly flapMaxLifetimeMs: number
    private readonly flapThreshold: number
    private flapTimestamps: number[] = []
    private lastConnectedAt: number | null = null

    private readonly enablePrimaryProbe: boolean
    private readonly primaryProbeIntervalMs: number
    private readonly primaryProbeTimeoutMs: number
    private readonly primaryProbeSuccessThreshold: number
    private readonly fetchImpl: typeof globalThis.fetch
    private readonly now: () => number
    private readonly hasNonLoopbackInterface: () => boolean
    private primaryProbeTimer: ReturnType<typeof setTimeout> | null = null
    private primaryProbeAbortController: AbortController | null = null
    private primaryProbeInFlight = false
    private primaryHealthyStreak = 0

    private readonly stateFilePath: string | null
    private readonly persistState: boolean
    private readonly canWrite?: () => boolean
    private readonly isSuperseded?: () => boolean
    private readonly stateLeaseRenewalMs: number
    private readonly stateSyncPollMs: number
    private stateWatcher: FSWatcher | null = null
    private statePollTimer: ReturnType<typeof setInterval> | null = null
    private lastSyncedStateUpdatedAt = 0
    private lastSyncedStateRevision = 0
    private lastPersistedUrl: string | null = null
    private lastPersistedAt: number | null = null
    private stateRevision = 0

    private readonly enableAuthorityReconcile: boolean
    private readonly authorityReconcileDelayMs: number
    private readonly authorityProbeSuccessThreshold: number
    private authoritativeUrl: string | null = null
    private authorityProbeTimer: ReturnType<typeof setTimeout> | null = null
    private authorityProbeAbortController: AbortController | null = null
    private authorityProbeInFlight = false
    private authorityHealthyStreak = 0
    private authorityProbeTargetUrl: string | null = null

    private readonly listeners = new Set<HubEntryChangeListener>()
    private disposed = false

    constructor(options: HubEntryManagerOptions) {
        const ring = buildHubEntryRotation(options.primaryUrl, options.fallbackUrlsEnv)
        this.entries = ring.length > 0 ? ring : [normalizeHubEntryUrl(options.primaryUrl)]
        this.failoverAfter = options.failoverAfter ?? DEFAULT_FAILOVER_AFTER
        this.minSwitchDwellMs = options.minSwitchDwellMs ?? DEFAULT_MIN_SWITCH_DWELL_MS
        this.flapWindowMs = options.flapWindowMs ?? DEFAULT_FLAP_WINDOW_MS
        this.flapMaxLifetimeMs = options.flapMaxLifetimeMs ?? DEFAULT_FLAP_MAX_LIFETIME_MS
        this.flapThreshold = options.flapThreshold ?? DEFAULT_FLAP_FAILOVER_THRESHOLD

        this.enablePrimaryProbe = options.enablePrimaryProbe ?? true
        this.primaryProbeIntervalMs = options.primaryProbeIntervalMs ?? DEFAULT_PRIMARY_PROBE_INTERVAL_MS
        this.primaryProbeTimeoutMs = options.primaryProbeTimeoutMs ?? DEFAULT_PRIMARY_PROBE_TIMEOUT_MS
        this.primaryProbeSuccessThreshold = options.primaryProbeSuccessThreshold ?? DEFAULT_PRIMARY_PROBE_SUCCESS_THRESHOLD
        this.fetchImpl = options.fetchImpl ?? globalThis.fetch
        this.now = options.now ?? Date.now
        this.hasNonLoopbackInterface = options.hasNonLoopbackInterface ?? hasNonLoopbackNetworkInterface

        this.stateFilePath = options.stateFilePath ?? null
        this.persistState = options.persistState ?? false
        this.canWrite = options.canWrite
        this.isSuperseded = options.isSuperseded
        this.stateLeaseRenewalMs = options.stateLeaseRenewalMs ?? DEFAULT_STATE_LEASE_RENEWAL_MS
        this.stateSyncPollMs = options.stateSyncPollMs ?? DEFAULT_STATE_SYNC_POLL_MS

        this.enableAuthorityReconcile = options.enableAuthorityReconcile ?? (!this.persistState && this.stateFilePath !== null)
        this.authorityReconcileDelayMs = options.authorityReconcileDelayMs ?? DEFAULT_AUTHORITY_RECONCILE_DELAY_MS
        this.authorityProbeSuccessThreshold = options.authorityProbeSuccessThreshold ?? DEFAULT_AUTHORITY_PROBE_SUCCESS_THRESHOLD

        // Resolve initial active entry:
        // 1. If reading from runner's state file (non-runner role) and a matching entry exists, adopt it.
        // 2. Otherwise, honor initialActiveUrl (e.g. BERRY_HUB_ENTRY passed at spawn) if it's in our ring.
        let adoptedFromState = false
        if (this.stateFilePath && !this.persistState) {
            const persisted = readActiveHubEntryFile(this.stateFilePath)
            if (persisted && persisted.primaryUrl === this.entries[0]) {
                this.lastSyncedStateUpdatedAt = persisted.updatedAt
                this.lastSyncedStateRevision = persisted.revision ?? 0
                const persistedIdx = this.entries.indexOf(persisted.url)
                if (persistedIdx !== -1) {
                    this.authoritativeUrl = persisted.url
                    this.activeIndex = persistedIdx
                    adoptedFromState = true
                }
            }
        }
        if (!adoptedFromState && options.initialActiveUrl) {
            const normalizedInitial = normalizeHubEntryUrl(options.initialActiveUrl)
            const initialIdx = this.entries.indexOf(normalizedInitial)
            if (initialIdx !== -1) {
                this.activeIndex = initialIdx
            }
        }

        if (options.watchStateFile && this.stateFilePath) {
            this.startWatchingStateFile()
        }
    }

    getEntries(): readonly string[] {
        return this.entries
    }

    getPrimaryBaseUrl(): string {
        return this.entries[0]
    }

    getFallbackUrls(): string[] {
        return this.entries.slice(1)
    }

    getActiveBaseUrl(): string {
        return this.entries[this.activeIndex] ?? this.entries[0]
    }

    getActiveIndex(): number {
        return this.activeIndex
    }

    isOnFallback(): boolean {
        return this.activeIndex !== 0
    }

    hasFallbacks(): boolean {
        return this.entries.length > 1
    }

    getFailoverAfter(): number {
        return this.failoverAfter
    }

    getConnectFailureStreak(): number {
        return this.connectFailureStreak
    }

    getPrimaryHealthyStreak(): number {
        return this.primaryHealthyStreak
    }

    isPrimaryProbeArmed(): boolean {
        return this.primaryProbeTimer !== null
    }

    isAuthorityProbeArmed(): boolean {
        return this.authorityProbeTimer !== null
    }

    getAuthorityHealthyStreak(): number {
        return this.authorityHealthyStreak
    }

    /** Enters a wake grace window pausing failover failure/flap streak accumulation. */
    enterWakeGraceWindow(durationMs: number = WAKE_GRACE_WINDOW_MS): void {
        if (this.disposed) return
        const until = this.now() + Math.max(0, durationMs)
        if (until > (this.wakeGraceWait?.deadlineAt ?? 0)) {
            this.wakeGraceWait = waitUntil('hub-entry:wake-grace', until, 'retry')
        }
    }

    isInWakeGraceWindow(currentTime: number = this.now()): boolean {
        return waitBlocks(this.wakeGraceWait, currentTime)
    }

    /**
     * Returns candidate base URLs in priority order starting from the currently
     * active entry, followed by the remaining entries around the ring.
     */
    getCandidateUrls(): string[] {
        if (this.entries.length <= 1) {
            return [this.entries[0]]
        }
        const candidates: string[] = []
        for (let offset = 0; offset < this.entries.length; offset += 1) {
            candidates.push(this.entries[(this.activeIndex + offset) % this.entries.length])
        }
        return candidates
    }

    onChange(listener: HubEntryChangeListener): () => void {
        this.listeners.add(listener)
        return () => {
            this.listeners.delete(listener)
        }
    }

    /**
     * Persists the currently active entry to `stateFilePath` if persistence is enabled.
     * Skips writing if `canWrite` returns false or `isSuperseded` returns true (upgrade handoff),
     * and suppresses redundant disk writes unless the active URL changed or the 5-minute lease
     * renewal interval has elapsed (unless `options.force` is true).
     */
    persistCurrentEntry(options?: { force?: boolean }): boolean {
        if (!this.persistState || !this.stateFilePath || this.disposed) return false
        if (this.canWrite?.() === false || this.isSuperseded?.() === true) {
            logger.debug('[HUB ENTRY] Skipping active-hub-entry write: runner superseded or write disallowed')
            return false
        }

        const currentUrl = this.getActiveBaseUrl()
        const currentTime = this.now()
        const urlChanged = this.lastPersistedUrl !== currentUrl
        const leaseExpired = this.lastPersistedAt === null
            || currentTime - this.lastPersistedAt >= this.stateLeaseRenewalMs

        if (!options?.force && !urlChanged && !leaseExpired) {
            return false
        }

        const existing = readActiveHubEntryFile(this.stateFilePath)
        const existingRevision = existing && existing.primaryUrl === this.getPrimaryBaseUrl()
            ? (existing.revision ?? 0)
            : 0
        const nextRevision = Math.max(this.stateRevision, existingRevision) + 1

        this.stateRevision = nextRevision
        this.lastPersistedUrl = currentUrl
        this.lastPersistedAt = currentTime

        writeActiveHubEntryFile({
            url: currentUrl,
            primaryUrl: this.getPrimaryBaseUrl(),
            fallbackUrls: this.getFallbackUrls(),
            updatedAt: currentTime,
            runnerPid: process.pid,
            revision: nextRevision,
        }, this.stateFilePath)
        return true
    }

    /**
     * Record a successful Socket.IO handshake on the active entry.
     * Clears the consecutive connect failure streak and — while dwelling on a
     * fallback entry — arms out-of-band Make-Before-Break `/health` probing of
     * the primary entry.
     */
    recordConnect(): void {
        if (this.disposed) return
        this.connectFailureStreak = 0
        this.lastConnectErrorAt = null
        this.lastConnectedAt = this.now()
        if (this.persistState) {
            this.persistCurrentEntry()
        }
        if (this.isOnFallback() && this.enablePrimaryProbe) {
            this.startPrimaryProbe()
        } else {
            this.stopPrimaryProbe()
        }
    }

    /**
     * Record a Socket.IO disconnect on the active entry. Short-lived connections
     * that drop within `flapMaxLifetimeMs` are recorded in a sliding window; once
     * `flapThreshold` flaps accumulate within `flapWindowMs`, rotates to the next
     * entry so intermittent RST/half-open flapping cannot keep a client pinned on
     * a degraded origin.
     *
     * Returns `true` if this disconnect triggered an entry switch.
     */
    recordDisconnect(reason?: string): boolean {
        if (this.disposed) return false
        const currentTime = this.now()
        const connectedAt = this.lastConnectedAt
        this.lastConnectedAt = null

        if (reason === 'io client disconnect') {
            return false
        }

        if (this.isInWakeGraceWindow(currentTime)) {
            logger.debug('[HUB ENTRY] Ignoring disconnect flap during wake grace window')
            return false
        }

        if (connectedAt !== null && currentTime - connectedAt <= this.flapMaxLifetimeMs) {
            this.flapTimestamps.push(currentTime)
            const cutoff = currentTime - this.flapWindowMs
            this.flapTimestamps = this.flapTimestamps.filter((ts) => ts >= cutoff)
            if (this.entries.length > 1 && this.flapTimestamps.length >= this.flapThreshold) {
                return this.rotateToNext('flap')
            }
        }
        return false
    }

    /**
     * Record a Socket.IO `connect_error` on the active entry. Rotates to the next
     * entry once `failoverAfter` consecutive failures occur.
     *
     * Exempts local-network offline errors (host has no non-loopback interface),
     * rapid <300ms kernel rejection bursts, and failures inside the post-sleep wake
     * grace window from incrementing `connectFailureStreak`.
     *
     * Returns `true` if this failure triggered an entry switch.
     */
    recordConnectError(error?: unknown): boolean {
        if (this.disposed) return false
        const currentTime = this.now()
        const prevErrorAt = this.lastConnectErrorAt
        this.lastConnectErrorAt = currentTime

        if (this.isInWakeGraceWindow(currentTime)) {
            logger.debug('[HUB ENTRY] Exempting connect_error during wake grace window')
            return false
        }

        if (isLocalNetworkOfflineError(error, { hasNonLoopbackInterface: this.hasNonLoopbackInterface })) {
            logger.debug('[HUB ENTRY] Exempting local-network offline connect_error from failover streak')
            return false
        }

        if (prevErrorAt !== null) {
            const elapsed = currentTime - prevErrorAt
            if (elapsed >= 0 && elapsed < RAPID_KERNEL_REJECT_WINDOW_MS && (elapsed > 0 || hasLocalNetworkOfflineErrorCode(error))) {
                logger.debug(`[HUB ENTRY] Exempting rapid kernel-reject connect_error (delta=${elapsed}ms) from failover streak`)
                return false
            }
        }

        this.connectFailureStreak += 1
        if (this.entries.length > 1 && this.connectFailureStreak >= this.failoverAfter) {
            return this.rotateToNext('connect-failure')
        }
        return false
    }

    /** Rotate to the next entry in the ring. No-op for single-entry configs. */
    rotateToNext(reason: HubEntryChangeReason = 'manual'): boolean {
        if (this.disposed || this.entries.length <= 1) return false
        const nextIndex = (this.activeIndex + 1) % this.entries.length
        return this.switchToIndex(nextIndex, reason)
    }

    /** Select a specific known entry in the ring as active. */
    selectEntry(url: string, reason: HubEntryChangeReason = 'manual'): boolean {
        if (this.disposed) return false
        const normalized = normalizeHubEntryUrl(url)
        const nextIndex = this.entries.indexOf(normalized)
        if (nextIndex === -1 || nextIndex === this.activeIndex) {
            return false
        }
        // A working socket is not torn down by a state-file sync or a recovery probe inside the dwell window: the
        // other side may flip back a moment later, and every flip costs in-flight frames (2026-12-22).
        if ((reason === 'external-sync' || reason === 'authority-recovered') && this.connectedWithinDwell()) {
            this.scheduleDwellRecheck()
            return false
        }
        return this.switchToIndex(nextIndex, reason)
    }

    /** True while the active entry's socket is connected and it was established (or switched to) less than the dwell ago. */
    private connectedWithinDwell(): boolean {
        if (this.lastConnectedAt === null) return false
        return this.now() - Math.max(this.lastSwitchAt, this.lastConnectedAt) < this.minSwitchDwellMs
    }

    /** When the dwell is over, look at the state file again (an authority probe re-arms itself). */
    private scheduleDwellRecheck(): void {
        if (this.dwellTimer !== null || this.disposed || !this.persistState) return
        const remaining = Math.max(1000, this.minSwitchDwellMs - (this.now() - Math.max(this.lastSwitchAt, this.lastConnectedAt ?? 0)))
        this.dwellTimer = setTimeout(() => {
            this.dwellTimer = null
            if (!this.disposed) this.syncFromStateFile()
        }, remaining)
        this.dwellTimer.unref?.()
    }

    private switchToIndex(nextIndex: number, reason: HubEntryChangeReason): boolean {
        if (this.disposed || nextIndex === this.activeIndex || nextIndex < 0 || nextIndex >= this.entries.length) {
            return false
        }
        const previousEntry = this.getActiveBaseUrl()
        this.activeIndex = nextIndex
        this.lastSwitchAt = this.now()
        const nextEntry = this.getActiveBaseUrl()
        this.connectFailureStreak = 0
        this.lastConnectErrorAt = null
        this.flapTimestamps = []
        this.lastConnectedAt = null
        this.stopPrimaryProbe()

        if (this.persistState) {
            this.persistCurrentEntry()
        } else {
            this.reconcileAuthorityProbeState(reason)
        }

        logger.debug(`[HUB ENTRY] switched active hub entry ${previousEntry} -> ${nextEntry} (reason=${reason})`)

        for (const listener of [...this.listeners]) {
            try {
                listener(nextEntry, reason, previousEntry)
            } catch (error) {
                logger.debug('[HUB ENTRY] onChange listener threw', error)
            }
        }
        return true
    }

    private reconcileAuthorityProbeState(reason?: HubEntryChangeReason): void {
        if (this.disposed || this.persistState || !this.enableAuthorityReconcile || !this.stateFilePath) {
            return
        }
        // Refresh our known authoritative URL from disk if we haven't recorded one yet.
        if (!this.authoritativeUrl) {
            const record = readActiveHubEntryFile(this.stateFilePath)
            if (record && record.primaryUrl === this.getPrimaryBaseUrl() && this.entries.includes(record.url)) {
                this.authoritativeUrl = record.url
            }
        }
        const authoritative = this.authoritativeUrl
        if (!authoritative || !this.entries.includes(authoritative) || authoritative === this.getActiveBaseUrl()) {
            this.stopAuthorityReconcileProbe()
            return
        }
        // Session drifted away from the runner's authoritative entry (e.g. local rest-failover):
        // arm the 60s lightweight /health probe so it converges back once healthy.
        if (reason === 'rest-failover' || reason === 'connect-failure' || reason === 'flap' || reason === undefined) {
            this.startAuthorityReconcileProbe(authoritative)
        }
    }

    private startAuthorityReconcileProbe(targetUrl: string): void {
        if (this.disposed || !this.enableAuthorityReconcile || this.persistState || !this.stateFilePath) {
            return
        }
        if (this.authorityProbeTargetUrl !== targetUrl) {
            this.stopAuthorityReconcileProbe()
            this.authorityProbeTargetUrl = targetUrl
        }
        if (this.authorityProbeTimer !== null || this.authorityProbeInFlight) {
            return
        }
        this.scheduleNextAuthorityProbe()
    }

    private scheduleNextAuthorityProbe(): void {
        if (this.disposed || !this.enableAuthorityReconcile || this.persistState || !this.stateFilePath) {
            return
        }
        if (this.authorityProbeTimer !== null) {
            clearTimeout(this.authorityProbeTimer)
        }
        this.authorityProbeTimer = setTimeout(() => {
            this.authorityProbeTimer = null
            void this.probeAuthorityOnce()
        }, this.authorityReconcileDelayMs)
        this.authorityProbeTimer.unref?.()
    }

    stopAuthorityReconcileProbe(): void {
        if (this.authorityProbeTimer !== null) {
            clearTimeout(this.authorityProbeTimer)
            this.authorityProbeTimer = null
        }
        if (this.authorityProbeAbortController) {
            this.authorityProbeAbortController.abort()
            this.authorityProbeAbortController = null
        }
        this.authorityHealthyStreak = 0
        this.authorityProbeTargetUrl = null
    }

    /**
     * Performs one lightweight `GET <record.url>/health` probe against the runner's
     * authoritative entry in `active-hub-entry.json`. Switches a locally-drifted
     * session back after `authorityProbeSuccessThreshold` (default 2) consecutive
     * healthy responses, regardless of whether `record.updatedAt` advanced.
     */
    async probeAuthorityOnce(): Promise<boolean> {
        if (this.disposed || this.persistState || !this.stateFilePath || this.authorityProbeInFlight) {
            return false
        }
        const record = readActiveHubEntryFile(this.stateFilePath)
        if (!record || record.primaryUrl !== this.getPrimaryBaseUrl() || !this.entries.includes(record.url)) {
            this.stopAuthorityReconcileProbe()
            return false
        }
        this.authoritativeUrl = record.url
        if (record.url === this.getActiveBaseUrl()) {
            this.stopAuthorityReconcileProbe()
            return false
        }

        const targetUrl = record.url
        if (this.authorityProbeTargetUrl !== targetUrl) {
            this.authorityProbeTargetUrl = targetUrl
            this.authorityHealthyStreak = 0
        }

        this.authorityProbeInFlight = true
        const controller = new AbortController()
        this.authorityProbeAbortController = controller
        const timeout = setTimeout(() => {
            controller.abort()
        }, this.primaryProbeTimeoutMs)
        timeout.unref?.()

        let healthy = false
        try {
            const response = await this.fetchImpl(`${targetUrl}/health`, {
                method: 'GET',
                headers: buildHubRequestHeaders({}),
                signal: controller.signal,
            })
            healthy = response.ok
            await response.body?.cancel?.().catch(() => undefined)
        } catch {
            healthy = false
        } finally {
            clearTimeout(timeout)
            if (this.authorityProbeAbortController === controller) {
                this.authorityProbeAbortController = null
            }
            this.authorityProbeInFlight = false
        }

        if (this.disposed || this.getActiveBaseUrl() === targetUrl) {
            this.stopAuthorityReconcileProbe()
            return false
        }

        if (healthy) {
            this.authorityHealthyStreak += 1
            logger.debug(
                `[HUB ENTRY] authoritative entry health probe succeeded (${this.authorityHealthyStreak}/${this.authorityProbeSuccessThreshold}) for ${targetUrl}`
            )
            if (this.authorityHealthyStreak >= this.authorityProbeSuccessThreshold) {
                if (this.selectEntry(targetUrl, 'authority-recovered')) {
                    this.stopAuthorityReconcileProbe()
                    return true
                }
                if (this.getActiveBaseUrl() === targetUrl) {
                    this.stopAuthorityReconcileProbe()
                    return false
                }
                // Inside the dwell window: keep the working socket and probe again later.
                this.scheduleNextAuthorityProbe()
                return true
            }
            this.scheduleNextAuthorityProbe()
            return true
        }

        if (this.authorityHealthyStreak > 0) {
            logger.debug(`[HUB ENTRY] authoritative entry health probe failed for ${targetUrl}; resetting healthy streak`)
        }
        this.authorityHealthyStreak = 0
        this.scheduleNextAuthorityProbe()
        return false
    }

    /**
     * Arms periodic out-of-band `/health` probing of the primary entry while on a
     * fallback. Never tears down the working fallback connection until the primary
     * passes `primaryProbeSuccessThreshold` consecutive health probes.
     */
    startPrimaryProbe(): void {
        if (this.disposed || !this.enablePrimaryProbe || !this.isOnFallback()) {
            return
        }
        if (this.primaryProbeTimer !== null) {
            return
        }
        this.scheduleNextPrimaryProbe()
    }

    private scheduleNextPrimaryProbe(): void {
        if (this.disposed || !this.enablePrimaryProbe || !this.isOnFallback()) {
            return
        }
        if (this.primaryProbeTimer !== null) {
            clearTimeout(this.primaryProbeTimer)
        }
        this.primaryProbeTimer = setTimeout(() => {
            this.primaryProbeTimer = null
            void this.probePrimaryOnce()
        }, this.primaryProbeIntervalMs)
        this.primaryProbeTimer.unref?.()
    }

    stopPrimaryProbe(): void {
        if (this.primaryProbeTimer !== null) {
            clearTimeout(this.primaryProbeTimer)
            this.primaryProbeTimer = null
        }
        if (this.primaryProbeAbortController) {
            this.primaryProbeAbortController.abort()
            this.primaryProbeAbortController = null
        }
        this.primaryHealthyStreak = 0
    }

    /**
     * Performs a single out-of-band `GET <primary>/health` probe with a 5s timeout.
     * Switches back to primary ONLY after `primaryProbeSuccessThreshold` (default 2)
     * consecutive healthy responses; otherwise leaves the active fallback untouched.
     */
    async probePrimaryOnce(): Promise<boolean> {
        if (this.disposed || !this.isOnFallback() || this.primaryProbeInFlight) {
            return false
        }
        this.primaryProbeInFlight = true
        const controller = new AbortController()
        this.primaryProbeAbortController = controller
        const timeout = setTimeout(() => {
            controller.abort()
        }, this.primaryProbeTimeoutMs)
        timeout.unref?.()

        const primaryUrl = this.getPrimaryBaseUrl()
        let healthy = false
        try {
            const response = await this.fetchImpl(`${primaryUrl}/health`, {
                method: 'GET',
                headers: buildHubRequestHeaders({}),
                signal: controller.signal,
            })
            healthy = response.ok
            await response.body?.cancel?.().catch(() => undefined)
        } catch {
            healthy = false
        } finally {
            clearTimeout(timeout)
            if (this.primaryProbeAbortController === controller) {
                this.primaryProbeAbortController = null
            }
            this.primaryProbeInFlight = false
        }

        if (this.disposed || !this.isOnFallback()) {
            return false
        }

        if (healthy) {
            this.primaryHealthyStreak += 1
            logger.debug(
                `[HUB ENTRY] primary health probe succeeded (${this.primaryHealthyStreak}/${this.primaryProbeSuccessThreshold}) for ${primaryUrl}`
            )
            if (this.primaryHealthyStreak >= this.primaryProbeSuccessThreshold) {
                this.switchToIndex(0, 'primary-recovered')
                return true
            }
            this.scheduleNextPrimaryProbe()
            return true
        }

        if (this.primaryHealthyStreak > 0) {
            logger.debug(`[HUB ENTRY] primary health probe failed for ${primaryUrl}; resetting healthy streak`)
        }
        this.primaryHealthyStreak = 0
        this.scheduleNextPrimaryProbe()
        return false
    }

    /**
     * Execute an HTTP REST call against candidate hub entries starting from the
     * currently active entry. When a candidate fails with a network/gateway error,
     * automatically tries the next candidate and promotes the succeeding entry as
     * active (notifying listeners and persisting state when enabled) — provided
     * the active entry was not moved elsewhere while this call was in flight.
     */
    async executeRestWithFailover<T>(
        request: (baseUrl: string) => Promise<T>,
        options: {
            isRetryable?: (error: unknown) => boolean
            allowFailover?: boolean
        } = {}
    ): Promise<T> {
        if (this.stateFilePath && !this.persistState) {
            this.syncFromStateFile()
        }
        const candidates = options.allowFailover === false
            ? [this.getActiveBaseUrl()]
            : this.getCandidateUrls()
        const isRetryable = options.isRetryable ?? isNetworkFailoverError
        const entryAtStart = this.getActiveBaseUrl()

        let lastError: unknown
        for (let i = 0; i < candidates.length; i += 1) {
            const candidate = candidates[i]
            try {
                const result = await request(candidate)
                // Only an entry this call had to fail over to is promoted, and only while the entry the call
                // started on is still the active one. The entry can be moved elsewhere while a call is in
                // flight (the runner's record, connect failures, flaps, the primary probe); an answer that was
                // asked for on the entry that move left does not overrule it. It used to: the call put the old
                // entry back, the socket was built for it, its connect asked again on that entry, and with a
                // call in flight on either entry the two took turns at moving the entry for as long as both
                // kept answering.
                if (candidate !== entryAtStart && this.getActiveBaseUrl() === entryAtStart) {
                    this.selectEntry(candidate, 'rest-failover')
                }
                return result
            } catch (error) {
                lastError = error
                const hasMore = i + 1 < candidates.length
                if (!hasMore || !isRetryable(error)) {
                    throw error
                }
                logger.debug(
                    `[HUB ENTRY] REST call failed on ${candidate}, trying fallback entry ${candidates[i + 1]}`,
                    error instanceof Error ? error.message : String(error)
                )
            }
        }
        throw lastError
    }

    /**
     * Checks `active-hub-entry.json` written by the runner. Adopts a newer entry
     * (by monotonic `revision` or `updatedAt`) if it matches our logical primary URL
     * and belongs to our configured ring. When the file has NOT advanced but the
     * session locally drifted away from `record.url`, arms the 60s lightweight
     * `/health` authority-reconciliation probe so the session cannot stay permanently
     * stranded on a fallback.
     */
    syncFromStateFile(): boolean {
        if (this.disposed || !this.stateFilePath || this.persistState) {
            return false
        }
        const record = readActiveHubEntryFile(this.stateFilePath)
        if (!record) return false
        if (record.primaryUrl !== this.getPrimaryBaseUrl()) {
            return false
        }
        if (!this.entries.includes(record.url)) {
            return false
        }
        this.authoritativeUrl = record.url

        const recordRevision = record.revision ?? 0
        const isNewerRevision = recordRevision > 0 && recordRevision > this.lastSyncedStateRevision
        const isNewerTimestamp = record.updatedAt > this.lastSyncedStateUpdatedAt
        if (!isNewerRevision && !isNewerTimestamp) {
            if (record.url !== this.getActiveBaseUrl()) {
                this.reconcileAuthorityProbeState()
            } else {
                this.stopAuthorityReconcileProbe()
            }
            return false
        }

        if (record.updatedAt > this.lastSyncedStateUpdatedAt) {
            this.lastSyncedStateUpdatedAt = record.updatedAt
        }
        if (recordRevision > this.lastSyncedStateRevision) {
            this.lastSyncedStateRevision = recordRevision
        }
        if (record.url === this.getActiveBaseUrl()) {
            this.stopAuthorityReconcileProbe()
            return false
        }
        return this.selectEntry(record.url, 'external-sync')
    }

    private startWatchingStateFile(): void {
        if (!this.stateFilePath || this.stateWatcher || this.statePollTimer) return
        const targetDir = dirname(this.stateFilePath)
        const targetFile = basename(this.stateFilePath)
        try {
            if (existsSync(targetDir)) {
                this.stateWatcher = watch(targetDir, (_eventType, filename) => {
                    if (!filename || filename === targetFile) {
                        this.syncFromStateFile()
                    }
                })
                this.stateWatcher.on('error', () => {
                    // Fallback poll timer continues working if fs.watch errors.
                })
                this.stateWatcher.unref?.()
            }
        } catch {
            // fs.watch may be unavailable in restricted environments; poll timer covers it.
        }
        this.statePollTimer = setInterval(() => {
            this.syncFromStateFile()
        }, this.stateSyncPollMs)
        this.statePollTimer.unref?.()
    }

    dispose(): void {
        if (this.disposed) return
        this.disposed = true
        this.stopPrimaryProbe()
        this.stopAuthorityReconcileProbe()
        if (this.stateWatcher) {
            try {
                this.stateWatcher.close()
            } catch {
                // Already closed
            }
            this.stateWatcher = null
        }
        if (this.statePollTimer) {
            clearInterval(this.statePollTimer)
            this.statePollTimer = null
        }
        this.listeners.clear()
    }
}

// --- Process-wide shared HubEntryManager ---

let overrideSharedManager: HubEntryManager | null = null
let defaultSharedManager: HubEntryManager | null = null
let defaultSharedConfigKey: string | null = null

function currentDefaultConfigKey(): string {
    return `${configuration.apiUrl}\0${process.env.BERRY_API_FALLBACK_URLS ?? ''}\0${process.env[HUB_ENTRY_ENV_VAR] ?? ''}\0${process.env.BERRY_API_FAILOVER_AFTER ?? ''}`
}

/**
 * Registers (or clears with `null`) an explicit process-wide `HubEntryManager`
 * (e.g. the runner's persistent manager or a test fixture).
 */
export function setSharedHubEntryManager(manager: HubEntryManager | null): void {
    overrideSharedManager = manager
}

/**
 * Returns the process-wide `HubEntryManager`. Automatically re-initializes if
 * `configuration.apiUrl` or failover env vars change (important for tests).
 */
export function getSharedHubEntryManager(): HubEntryManager {
    if (overrideSharedManager) {
        return overrideSharedManager
    }
    const key = currentDefaultConfigKey()
    if (!defaultSharedManager || defaultSharedConfigKey !== key) {
        defaultSharedManager?.dispose()
        const ring = buildHubEntryRotation(configuration.apiUrl, process.env.BERRY_API_FALLBACK_URLS)
        defaultSharedManager = new HubEntryManager({
            primaryUrl: configuration.apiUrl,
            fallbackUrlsEnv: process.env.BERRY_API_FALLBACK_URLS,
            initialActiveUrl: process.env[HUB_ENTRY_ENV_VAR],
            failoverAfter: resolveFailoverThreshold(process.env.BERRY_API_FAILOVER_AFTER),
            enablePrimaryProbe: false,
            stateFilePath: ring.length > 1 ? activeHubEntryFilePath() : null,
            persistState: false,
            watchStateFile: false,
        })
        defaultSharedConfigKey = key
    }
    return defaultSharedManager
}

/** Resets the cached default shared manager (for tests). */
export function resetSharedHubEntryManagerForTests(): void {
    overrideSharedManager = null
    defaultSharedManager?.dispose()
    defaultSharedManager = null
    defaultSharedConfigKey = null
    clearActiveHubEntryFileCacheForTests()
}

/**
 * Returns the currently active normalized Hub base URL. If `explicitApiUrl` is
 * provided, returns it normalized verbatim; otherwise reads from the shared
 * `HubEntryManager` (syncing with `active-hub-entry.json` when fallbacks exist).
 */
export function getActiveHubBaseUrl(explicitApiUrl?: string): string {
    if (explicitApiUrl !== undefined) {
        return normalizeHubEntryUrl(explicitApiUrl)
    }
    const manager = getSharedHubEntryManager()
    if (manager.hasFallbacks()) {
        manager.syncFromStateFile()
    }
    return manager.getActiveBaseUrl()
}

/**
 * Dynamically rewrites a Hub model-relay URL (`<hubEntry>/cli/model-call/...`)
 * to use the currently active Hub entry when the original prefix is one of
 * this process's configured Hub entries (or when an explicit resolver is
 * supplied). Direct (non-relayed) gateway URLs are returned unchanged.
 *
 * Only an entry of this process's own ring is followed to another one. An
 * address built on an entry the environment names but the ring does not hold
 * is left as it is: the manager does not adopt such an entry as its own
 * either (see the constructor), and a call that was planned for that hub is
 * not sent to a different one in its stead.
 */
export function resolveDynamicModelRelayUrl(
    upstreamUrl: string,
    overrideActiveEntry?: () => string | null
): string {
    const markerIndex = upstreamUrl.indexOf(MODEL_CALL_PREFIX)
    if (markerIndex <= 0) {
        return upstreamUrl
    }
    const prefix = normalizeHubEntryUrl(upstreamUrl.slice(0, markerIndex))
    const suffix = upstreamUrl.slice(markerIndex)

    if (overrideActiveEntry) {
        const dynamicEntry = overrideActiveEntry()
        if (dynamicEntry && normalizeHubEntryUrl(dynamicEntry)) {
            return `${normalizeHubEntryUrl(dynamicEntry)}${suffix}`
        }
        return upstreamUrl
    }

    const manager = getSharedHubEntryManager()
    const isKnownHubPrefix = manager.getEntries().includes(prefix)

    if (!isKnownHubPrefix) {
        return upstreamUrl
    }

    if (manager.hasFallbacks()) {
        manager.syncFromStateFile()
    }
    const active = manager.getActiveBaseUrl()
    return active ? `${active}${suffix}` : upstreamUrl
}
