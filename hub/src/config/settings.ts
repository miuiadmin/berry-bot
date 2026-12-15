import { existsSync, statSync } from 'node:fs'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { settingsLockPathFor, settingsLockStaleMs, withSettingsFileLock } from '@berry/protocol/settingsFileLock'

export interface Settings {
    machineId?: string
    machineIdConfirmedByServer?: boolean
    runnerAutoStartWhenRunningHappy?: boolean
    cliApiToken?: string
    vapidKeys?: {
        publicKey: string
        privateKey: string
    }
    // Server configuration (persisted from environment variables)
    telegramBotToken?: string
    telegramNotification?: boolean
    serverChanSendKey?: string
    serverChanNotification?: boolean
    serverChanBackgroundOnly?: boolean
    listenHost?: string
    listenPort?: number
    publicUrl?: string
    corsOrigins?: string[]
    /** Opt-in GitHub PR awareness for sessions (tiann/hapi#1162). Default off. */
    githubPrAwareness?: boolean
    // Push delivery (FCM + iOS/APNs) — persisted from env like the rest of
    // this section; interpreted by fcmConfig.ts / iosPushConfig.ts.
    androidPushMode?: string
    fcmServiceAccountPath?: string
    iosPushMode?: string
    iosPushRelayUrl?: string
    apnsKeyP8Path?: string
    apnsKeyId?: string
    apnsTeamId?: string
    apnsBundleId?: string
    apnsEnv?: string
    /** Per-hub relay auth key issued by the relay server (/issue) */
    relayAuthKey?: string
    /**
     * When true, CLI injects the AGENT_NOTIFY_SUMMARY trailing-line contract
     * into supported flavor system / developer instructions. Default off.
     */
    sessionSummaryContract?: boolean
    /** Hub-wide defaults for MCP/CLI spawn_peer (Layer 0 A2A). */
    peerSpawnDefaults?: import('@berry/protocol/peerSpawnDefaults').PeerSpawnDefaults
    /**
     * When true, web chat shows a compact AGENT_NOTIFY_SUMMARY row.
     * Default off: render/copy strip the footer; store stays raw.
     */
    sessionSummaryInChat?: boolean
    /**
     * When true, CLI swaps the injected change_title steer from
     * "use sparingly" to "rewrite the session title at the end of every
     * user turn". Default off.
     */
    autoTitlePerTurn?: boolean
    /**
     * When true, CLI hides the peer-session MCP tools (`list_peers` /
     * `inspect_peer` / `ping_peer`) from wrapped agents so sessions cannot
     * browse or message each other. Default off.
     */
    disablePeerTools?: boolean
    /**
     * With `disablePeerTools`, still hand the peer-session tools to the home
     * chat of a bot. Other sessions stay without them. Default off.
     */
    peerToolsBotsOnly?: boolean
    /**
     * When true, Cursor CLI sessions auto-enqueue a one-shot bridge after a
     * transient model error. Default off. Survives hub/CLI restarts.
     */
    autoBridgeTransientModelErrors?: boolean
    /**
     * Hub-wide default for input translation. Sessions without an explicit
     * `metadata.translateInput` follow it. Default off.
     */
    translateInputByDefault?: boolean
    /**
     * When true (default), passive quota requests may probe the runners.
     * When false, only an explicit `refresh` probes; background polling serves
     * the last snapshot. Stops unattended CLI quota probes — e.g. a signed-out
     * Antigravity CLI opening a login page — from running on their own.
     */
    agentQuotaAutoRefresh?: boolean
    /**
     * When true (default), the hub upgrades a device's Agent on its own once that Agent reports an older build than
     * the hub's (and advertises `upgrade-runner`) — no session, no click, no operator on the host. The upgrade runs
     * through the same signed-OTA path a manual `runner upgrade` uses (see `upgradeMachineRunner`). Turn off to keep
     * every upgrade manual on hosts that must be attended.
     */
    agentAutoUpgrade?: boolean
    /**
     * Hub-side provider API keys / endpoints managed from Settings.
     * Env vars still win when set at process start (ops override).
     */
    providerCredentials?: Partial<Record<string, string>>
    /**
     * Cap (seconds) on one ElevenLabs ConvAI conversation. Env
     * ELEVENLABS_MAX_DURATION_SECONDS still wins when set at process start.
     */
    elevenLabsMaxDurationSeconds?: number
    /**
     * Detailed-logging level 0-3 (0 off / 1 metadata default / 2 detail+
     * sampling / 3 full debug with 24h auto-fallback). Research report
     * 2026-11-20; env BERRY_TELEMETRY_LEVEL hard-overrides at read time.
     */
    telemetryLevel?: 0 | 1 | 2 | 3
    /** Internal: when telemetryLevel last changed (L3 auto-fallback clock). */
    telemetryLevelChangedAt?: number
    /**
     * Hub-centralized non-secret model configuration pushed to connected runners
     * (Claude Code, DSH). Absent until first save; inert when unset.
     */
    agentModelConfig?: import('@berry/protocol/agentModelConfig').HubAgentModelConfig
    /**
     * One model list for every machine: the gateways with a key per agent and
     * the models each offers. Holds no key; absent until the first runner
     * that can be read has been read.
     */
    modelCatalog?: import('@berry/protocol/modelCatalog').ModelCatalog
    /**
     * The owner switched the model catalog off. It stays off (no runner brings
     * it back by registering) until a machine is read again from the page.
     */
    modelCatalogDisabled?: boolean
    /**
     * A model catalog existed on this hub at some time. Written when one is
     * first stored and never cleared by the hub: once the catalog was used,
     * the older per-machine configuration (`agentModelConfig`) is not pushed to
     * any machine again — switched off or not. It comes back only by hand (the
     * manual says how).
     */
    modelCatalogUsed?: boolean
    /**
     * Catalogs the hub could not read (shape changed by a later build, or an
     * entry that does not fit the contract), set aside whole with the time
     * they were found: `{ at, catalog }`, oldest first. Never removed by the
     * hub. While `modelCatalogUnreadableSeen` is not true, the hub writes no
     * catalog; the owner acknowledges on the page.
     */
    modelCatalogUnreadable?: Array<{ at: number; catalog: unknown }>
    modelCatalogUnreadableSeen?: boolean
}

export function getSettingsFile(dataDir: string): string {
    return join(dataDir, 'settings.json')
}

/**
 * Read settings from file, preserving all existing fields.
 * Returns null if file exists but cannot be parsed (to avoid data loss).
 */
export async function readSettings(settingsFile: string): Promise<Settings | null> {
    if (!existsSync(settingsFile)) {
        return {}
    }
    try {
        const content = await readFile(settingsFile, 'utf8')
        return JSON.parse(content)
    } catch (error) {
        // Return null to signal parse error - caller should not overwrite
        console.error(`[WARN] Failed to parse ${settingsFile}: ${error}`)
        return null
    }
}

export async function readSettingsOrThrow(settingsFile: string): Promise<Settings> {
    const settings = await readSettings(settingsFile)
    return settingsOrUnreadable(settings, settingsFile)
}

function settingsOrUnreadable(settings: Settings | null, settingsFile: string): Settings {
    if (settings === null) {
        throw new Error(
            `Cannot read ${settingsFile}. Please fix or remove the file and restart.`
        )
    }
    return settings
}

/**
 * Per-request settings reads (session bootstrap POST/GET /cli/sessions,
 * settings GET, voice credential status) used to hit the disk on every
 * call: each flag helper re-reads the whole settings.json, so a
 * 15-session reconnect fan-out queued ~45 file reads on the single hub
 * event loop — during engine long turns those trivial probes measured
 * 1-9s. The cached reader serves in-memory snapshots instead:
 *
 * - fresh (within TTL)     -> memory hit, zero disk I/O
 * - stale (past TTL)       -> stale snapshot returned immediately plus ONE
 *                             single-flight background revalidation
 * - cold (no snapshot yet) -> await the shared in-flight read
 * - writes (this process)  -> write-through refresh from the
 *                             writeSettingsUnlocked funnel; a generation
 *                             counter keeps a late-landing revalidation
 *                             (stale inode) from stomping the newer value
 *
 * updateSettings / writeSettings still read authoritatively under the
 * lock; only hot read paths use the cache. External hand-edits of
 * settings.json converge within the TTL.
 */
export interface SettingsReadCache {
    read(settingsFile: string): Promise<Settings | null>
    refreshAfterWrite(settingsFile: string, settings: Settings): void
    clear(): void
}

interface SettingsCacheEntry {
    settings: Settings
    readAt: number
    generation: number
}

export function createSettingsReadCache(options: {
    ttlMs: number
    now: () => number
    read: (settingsFile: string) => Promise<Settings | null>
}): SettingsReadCache {
    const entries = new Map<string, SettingsCacheEntry>()
    const generations = new Map<string, number>()
    const inFlight = new Map<string, Promise<Settings | null>>()

    function startRead(settingsFile: string): Promise<Settings | null> {
        const shared = inFlight.get(settingsFile)
        if (shared) return shared
        const generationAtStart = generations.get(settingsFile) ?? 0
        const pending = options.read(settingsFile).then((parsed) => {
            if (parsed === null) {
                // Corrupt file: evict so the next read surfaces the parse
                // error loudly (pre-cache semantics).
                const entry = entries.get(settingsFile)
                if (entry && entry.generation === generationAtStart) {
                    entries.delete(settingsFile)
                }
                return null
            }
            const entry = entries.get(settingsFile)
            if (!entry) {
                if (generationAtStart === (generations.get(settingsFile) ?? 0)) {
                    entries.set(settingsFile, {
                        settings: parsed,
                        readAt: options.now(),
                        generation: generationAtStart
                    })
                }
                return parsed
            }
            if (entry.generation !== generationAtStart) {
                // A write-through refresh landed while this read was in
                // flight; it is newer than this (possibly stale-inode)
                // snapshot.
                return entry.settings
            }
            entry.settings = parsed
            entry.readAt = options.now()
            return parsed
        })
        const tracked = pending.finally(() => {
            if (inFlight.get(settingsFile) === tracked) {
                inFlight.delete(settingsFile)
            }
        })
        inFlight.set(settingsFile, tracked)
        return tracked
    }

    return {
        read(settingsFile) {
            const entry = entries.get(settingsFile)
            if (!entry) {
                return startRead(settingsFile)
            }
            if (options.now() - entry.readAt < options.ttlMs) {
                return Promise.resolve(entry.settings)
            }
            // Stale: answer from memory now, revalidate once in background.
            if (!inFlight.has(settingsFile)) {
                startRead(settingsFile).catch(() => undefined)
            }
            return Promise.resolve(entry.settings)
        },
        refreshAfterWrite(settingsFile, settings) {
            const generation = (generations.get(settingsFile) ?? 0) + 1
            generations.set(settingsFile, generation)
            const entry = entries.get(settingsFile)
            if (entry) {
                entry.settings = settings
                entry.readAt = options.now()
                entry.generation = generation
            } else {
                entries.set(settingsFile, {
                    settings,
                    readAt: options.now(),
                    generation
                })
            }
        },
        clear() {
            entries.clear()
            generations.clear()
            inFlight.clear()
        }
    }
}

export const SETTINGS_READ_CACHE_TTL_MS = 5_000

const defaultSettingsReadCache = createSettingsReadCache({
    ttlMs: SETTINGS_READ_CACHE_TTL_MS,
    now: () => Date.now(),
    read: (settingsFile) => readSettings(settingsFile)
})

/** Hot-path cached read with stale-while-revalidate semantics (see above). */
export function readSettingsCached(settingsFile: string): Promise<Settings | null> {
    return defaultSettingsReadCache.read(settingsFile)
}

/** Throwing variant of {@link readSettingsCached} for flag helpers. */
export async function readSettingsOrThrowCached(settingsFile: string): Promise<Settings> {
    return settingsOrUnreadable(await readSettingsCached(settingsFile), settingsFile)
}

/** @internal isolate the module-level default cache between tests. */
export function __resetSettingsReadCacheForTests(): void {
    defaultSettingsReadCache.clear()
}

/** Per-file in-process promise chain (hub concurrent requests). */
const settingsUpdateChains = new Map<string, Promise<unknown>>()

async function withInProcessSettingsLock<T>(
    settingsFile: string,
    work: () => Promise<T>
): Promise<T> {
    const previous = settingsUpdateChains.get(settingsFile) ?? Promise.resolve()
    const run = previous.catch(() => undefined).then(work)
    settingsUpdateChains.set(settingsFile, run.then(() => undefined, () => undefined))
    return run
}

/**
 * Serialize against in-process writers and the CLI's cross-process `.lock` file.
 * A failure to take the lock is said for what it is — the lock of which file,
 * and that another process holds it — not as the lock library's bare error.
 */
export async function withSettingsLock<T>(
    settingsFile: string,
    work: () => Promise<T>
): Promise<T> {
    let entered = false
    return withInProcessSettingsLock(settingsFile, () => withSettingsFileLock(settingsFile, async () => {
        entered = true
        return await work()
    })).catch((error: unknown) => {
        if (entered) throw error
        throw describeLockFailure(settingsFile, error)
    })
}

function describeLockFailure(settingsFile: string, error: unknown): unknown {
    const code = (error as { code?: unknown } | null)?.code
    if (typeof code !== 'string') return error
    const said = code === 'ELOCKED'
        ? `could not take the settings lock of ${settingsFile}: another process holds it (is another hub running on this data directory?)`
        : `could not take the settings lock of ${settingsFile} (${code}): ${error instanceof Error ? error.message : String(error)}`
    return new Error(said, { cause: error })
}

export { resolveHubHome as hubDataDirAtStart } from './paths'

/**
 * How much longer than the lock's stale threshold the hub's start waits for
 * a leftover lock, so that the threshold has surely passed when the first
 * thing to need the lock comes.
 */
export const LEFTOVER_SETTINGS_LOCK_MARGIN_MS = 1_000
const LEFTOVER_SETTINGS_LOCK_POLL_MS = 100

/** What the hub's start found on the lock of its settings file. */
export type LeftoverSettingsLock = 'none' | 'already-stale' | 'went-stale' | 'released' | 'held'

/**
 * Wait out the lock a killed hub left on the settings file.
 *
 * A hub that dies while writing its settings (`kill -9`, OOM, a power cut)
 * leaves the lock directory behind, and it only counts as stale — and may be
 * taken over — once it is older than the lock's threshold (thirty seconds on
 * a real hub). The first thing a start does with the settings is take that
 * lock (`loadServerSettings`, from `createConfiguration()`), and it is tried
 * for five seconds: a hub that is restarted within seconds of such a death,
 * as systemd restarts it, dies at start, again and again, until the leftover
 * is old enough. So the start waits, before anything needs the lock, for a
 * leftover younger than the threshold to grow stale — at most until then,
 * plus a margin — and says so.
 *
 * Nothing is removed here: a lock that is still fresh after the wait is kept
 * fresh by a process that is alive (a hub already running on this data
 * directory), and is left alone; what wanted the lock then fails as it would
 * have, its error saying which file and who holds it.
 */
export async function waitForLeftoverSettingsLock(
    dataDir: string,
    log: (message: string) => void = (message) => console.warn(message)
): Promise<{ waitedMs: number; found: LeftoverSettingsLock }> {
    const settingsFile = getSettingsFile(dataDir)
    const lockPath = settingsLockPathFor(settingsFile)
    const stale = settingsLockStaleMs()
    const mtimeOf = (): number | null => {
        try {
            return statSync(lockPath).mtimeMs
        } catch {
            return null
        }
    }
    const mtime = mtimeOf()
    if (mtime === null) return { waitedMs: 0, found: 'none' }
    const startedAt = Date.now()
    // The lock library rounds the lock's mtime up to the next second on some file systems, so the age can be negative
    // here: the wait only gets longer by that second, and stays bounded.
    const age = startedAt - mtime
    if (age >= stale) return { waitedMs: 0, found: 'already-stale' }
    const waitMs = stale - age + LEFTOVER_SETTINGS_LOCK_MARGIN_MS
    log(`settings.json is locked by another process (a hub that was killed while writing it?); waiting up to ${Math.ceil(waitMs / 1000)}s`)
    while (Date.now() - startedAt < waitMs) {
        const left = waitMs - (Date.now() - startedAt)
        await new Promise((resolve) => setTimeout(resolve, Math.max(1, Math.min(LEFTOVER_SETTINGS_LOCK_POLL_MS, left))))
        // Its holder let go of it (it was alive after all).
        if (mtimeOf() === null) return { waitedMs: Date.now() - startedAt, found: 'released' }
    }
    const again = mtimeOf()
    const waitedMs = Date.now() - startedAt
    if (again === null) return { waitedMs, found: 'released' }
    if (Date.now() - again < stale) {
        log(`settings.json is still locked after ${Math.round(waitedMs / 1000)}s: another process holds it (a hub already running on this data directory?); the lock is left alone`)
        return { waitedMs, found: 'held' }
    }
    return { waitedMs, found: 'went-stale' }
}

/**
 * Atomic write without taking the settings lock.
 * Callers must already hold `withSettingsLock` for `settingsFile`.
 * Unique temp path + owner-only modes (Codex #1376 / #1392).
 */
async function writeSettingsUnlocked(settingsFile: string, settings: Settings): Promise<void> {
    const dir = dirname(settingsFile)
    if (!existsSync(dir)) {
        await mkdir(dir, { recursive: true, mode: 0o700 })
    }
    await chmod(dir, 0o700).catch(() => {})

    const tmpFile = join(dir, `.settings.${randomUUID()}.tmp`)
    try {
        await writeFile(tmpFile, JSON.stringify(settings, null, 2), { mode: 0o600 })
        await chmod(tmpFile, 0o600).catch(() => {})
        await rename(tmpFile, settingsFile)
        await chmod(settingsFile, 0o600).catch(() => {})
    } catch (error) {
        await unlink(tmpFile).catch(() => {})
        throw error
    }
    // Write-through: hot readers see this immediately without a disk read.
    defaultSettingsReadCache.refreshAfterWrite(settingsFile, settings)
}

/**
 * Write settings to file atomically (unique temp file + rename).
 * Owner-only modes: settings may hold provider API keys and bot tokens.
 * Serialized against every other settings writer for this file.
 */
export async function writeSettings(settingsFile: string, settings: Settings): Promise<void> {
    return withSettingsLock(settingsFile, () => writeSettingsUnlocked(settingsFile, settings))
}

export type SettingsUpdateOutcome<T> = {
    settings: Settings
    result: T
    afterCommit?: () => void
    /** When false, skip persisting (lock still held for a consistent read). Default true. */
    write?: boolean
}

/**
 * Serialized read-modify-write for settings.json.
 * Prefer this over unlocked read + `writeSettings` for any runtime mutation.
 */
export async function updateSettings<T>(
    settingsFile: string,
    mutate: (settings: Settings) => SettingsUpdateOutcome<T> | Promise<SettingsUpdateOutcome<T>>
): Promise<T> {
    return withSettingsLock(settingsFile, async () => {
        const current = await readSettingsOrThrow(settingsFile)
        const outcome = await mutate(current)
        if (outcome.write !== false) {
            await writeSettingsUnlocked(settingsFile, outcome.settings)
        }
        outcome.afterCommit?.()
        return outcome.result
    })
}
