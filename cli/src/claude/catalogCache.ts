/**
 * What Claude says about itself when it starts — its tools, skills and slash commands — is asked of a Claude process
 * of its own every time a session starts (`metadataExtractor`), so that a session can complete `/` before its first
 * message. Each ask is a process started, a model request made and an empty session file left behind.
 *
 * The answer does not depend on the session. It depends on the project, on the launch arguments that shape the
 * catalog, on the Claude that is installed and on the files the catalog is read from. So sessions of one project that
 * start close together share one ask: the first to start makes it, the others take its answer. Two that start at the
 * same moment make one ask between them (a lock), and an answer is kept only while nothing it was read from has
 * changed, and never for long.
 *
 * Nothing here can fail a session: a cache that cannot be read, locked or written is no cache, and the ask is made.
 */

import { createHash } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { configuration } from '@/configuration'
import { isProcessAlive } from '@/utils/process'

export type CatalogMetadata = { tools?: string[]; skills?: string[]; slashCommands?: string[] }

/** How long an answer stands. Short on purpose: what is edited inside a command file is not seen by the key. */
export const CATALOG_CACHE_TTL_MS = 10 * 60_000
/** A lock older than this belongs to a probe that is gone (one gives up after ten seconds). */
export const CATALOG_LOCK_STALE_MS = 20_000
/**
 * How long a session starting waits for another's probe of the same catalog before making one of its own. A probe
 * takes about half a second; the first message of a session waits on the catalog, so no session is kept waiting on a
 * probe that is taking longer than a slow one.
 */
export const CATALOG_LOCK_PATIENCE_MS = 5_000
/** …and never on a probe that started before this, whatever its age when the session came. */
const CATALOG_LOCK_MAX_WAIT_MS = 12_000
const CATALOG_LOCK_POLL_MS = 200
/** Entries not used for this long are dropped when another is written. */
const CATALOG_CACHE_KEEP_MS = 24 * 60 * 60_000

export type CatalogCacheKeyInput = {
    cwd: string
    /** What `filterCatalogAffectingClaudeArgs` kept of the session's arguments. */
    catalogArgs: readonly string[]
    /** The Claude that answers. */
    claudePath: string
    /** Where Claude keeps what is not in the project. */
    configDir: string
}

type Mark = unknown

/** A directory as far as the catalog sees it: itself and the directories in it, by time. No file is opened. */
function directoryMark(path: string): Mark {
    try {
        const root = statSync(path, { throwIfNoEntry: false })
        if (!root) return null
        if (!root.isDirectory()) return ['file', root.mtimeMs, root.size]
        const inside: Mark[] = []
        for (const name of readdirSync(path).sort()) {
            let entry
            try {
                entry = statSync(join(path, name), { throwIfNoEntry: false })
            } catch {
                continue
            }
            if (entry?.isDirectory()) inside.push([name, entry.mtimeMs])
        }
        return ['directory', root.mtimeMs, inside]
    } catch {
        // Not this one's to read (permissions, a broken link): named as unreadable, so the key changes with nothing.
        return 'unreadable'
    }
}

/** A file by its time and size, without being opened. */
function fileMark(path: string): Mark {
    try {
        const stat = statSync(path, { throwIfNoEntry: false })
        return stat ? [stat.mtimeMs, stat.size] : null
    } catch {
        return 'unreadable'
    }
}

/** A launch argument that names a place the catalog is read from (`--add-dir` names as many as follow it). */
const PLACE_FLAGS = new Set(['--add-dir', '--plugin-dir', '--settings'])

/** The places those arguments name, as they were given. */
export function catalogPlaces(catalogArgs: readonly string[]): Array<{ flag: string; place: string }> {
    const places: Array<{ flag: string; place: string }> = []
    for (let i = 0; i < catalogArgs.length; i++) {
        const arg = catalogArgs[i]!
        const equals = arg.indexOf('=')
        const flag = equals > 0 ? arg.slice(0, equals) : arg
        if (!PLACE_FLAGS.has(flag)) continue
        if (equals > 0) {
            places.push({ flag, place: arg.slice(equals + 1) })
            continue
        }
        while (i + 1 < catalogArgs.length && !catalogArgs[i + 1]!.startsWith('-')) {
            places.push({ flag, place: catalogArgs[++i]! })
            if (flag !== '--add-dir') break
        }
    }
    return places
}

/**
 * Where the catalog is read from, by name. Only places whose change means another catalog are named, and only by
 * what a person or a tool does to them on purpose — never by anything Claude writes while it runs (its plugin store
 * changes on every start; the list of installed plugins is what the catalog depends on).
 */
function catalogSources(cwd: string, configDir: string, catalogArgs: readonly string[]): Mark[] {
    const directories = [
        join(cwd, '.claude', 'commands'), join(cwd, '.claude', 'skills'),
        join(configDir, 'commands'), join(configDir, 'skills'),
    ]
    const files = [
        join(configDir, 'plugins', 'installed_plugins.json'),
        join(configDir, 'plugins', 'known_marketplaces.json'),
    ]
    for (const { flag, place } of catalogPlaces(catalogArgs)) {
        if (flag === '--add-dir') {
            directories.push(join(place, '.claude', 'commands'), join(place, '.claude', 'skills'))
        } else if (flag === '--plugin-dir') {
            directories.push(join(place, 'commands'), join(place, 'skills'))
            files.push(join(place, '.claude-plugin', 'plugin.json'))
        } else {
            files.push(place)
        }
    }
    return [...directories.map(directoryMark), ...files.map(fileMark)]
}

/** One name for everything the answer depends on, other than the files: a different catalog is a different name. */
export function catalogCacheKey(input: CatalogCacheKeyInput): string {
    const key = [
        input.cwd, input.catalogArgs, fileMark(input.claudePath), input.configDir,
        catalogSources(input.cwd, input.configDir, input.catalogArgs),
    ]
    return createHash('sha256').update(JSON.stringify(key)).digest('hex').slice(0, 32)
}

export type CatalogCacheFiles = { directory: string }

/** Everything that touches the disk for the cache, in one place: a test hands it a directory of its own. */
export type CatalogCacheIo = {
    /** An answer kept and still standing, or `null`. */
    read(key: string, now: number): CatalogMetadata | null
    /** The lock for `key`, if a probe that may still be running holds it. */
    lockHolder(key: string): { pid: number; at: number } | null
    /** Take the lock; `false` when another probe holds it. */
    takeLock(key: string, pid: number, now: number): boolean
    releaseLock(key: string): void
    keep(key: string, metadata: CatalogMetadata, now: number): void
}

export function fileCatalogCache(files: CatalogCacheFiles): CatalogCacheIo {
    const entryPath = (key: string): string => join(files.directory, `${key}.json`)
    const lockPath = (key: string): string => join(files.directory, `${key}.lock`)
    const ensureDirectory = (): void => {
        mkdirSync(files.directory, { recursive: true })
    }
    return {
        read(key, now) {
            try {
                const raw = readFileSync(entryPath(key), 'utf8')
                const entry = JSON.parse(raw) as { at?: unknown; metadata?: CatalogMetadata }
                if (typeof entry.at !== 'number' || now - entry.at >= CATALOG_CACHE_TTL_MS || !entry.metadata) return null
                if (!Array.isArray(entry.metadata.slashCommands)) return null
                return entry.metadata
            } catch {
                return null
            }
        },
        lockHolder(key) {
            try {
                const holder = JSON.parse(readFileSync(lockPath(key), 'utf8')) as { pid?: unknown; at?: unknown }
                if (typeof holder.pid !== 'number' || typeof holder.at !== 'number') return { pid: 0, at: 0 }
                return { pid: holder.pid, at: holder.at }
            } catch {
                return null
            }
        },
        takeLock(key, pid, now) {
            try {
                ensureDirectory()
                const fd = openSync(lockPath(key), 'wx')
                try {
                    writeFileSync(fd, JSON.stringify({ pid, at: now }))
                } finally {
                    closeSync(fd)
                }
                return true
            } catch {
                return false
            }
        },
        releaseLock(key) {
            try {
                unlinkSync(lockPath(key))
            } catch {
                // Not there to release.
            }
        },
        keep(key, metadata, now) {
            try {
                ensureDirectory()
                const tmp = `${entryPath(key)}.${process.pid}.tmp`
                writeFileSync(tmp, JSON.stringify({ at: now, metadata }))
                renameSync(tmp, entryPath(key))
                // Entries nobody has used for a day are dropped; there is one per catalog ever asked about.
                for (const name of readdirSync(files.directory)) {
                    if (!name.endsWith('.json')) continue
                    try {
                        const path = join(files.directory, name)
                        if (now - statSync(path).mtimeMs > CATALOG_CACHE_KEEP_MS) rmSync(path, { force: true })
                    } catch {
                        // Left where it is.
                    }
                }
            } catch {
                // Not kept: the next session asks again.
            }
        },
    }
}

let defaultFiles: CatalogCacheFiles | null = null
function defaultCatalogCache(): CatalogCacheIo {
    if (!defaultFiles) defaultFiles = { directory: join(configuration.happyHomeDir, 'claude-catalog-cache') }
    return fileCatalogCache(defaultFiles)
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** A cache that cannot answer is no cache: nothing it does may fail the ask. */
function tried<T>(work: () => T, instead: T): T {
    try {
        return work()
    } catch {
        return instead
    }
}

export type CatalogAnswer = { metadata: CatalogMetadata; from: 'cache' | 'probe' | 'another probe' }

/**
 * The catalog's answer for one session start: kept, another probe's, or one made now. Only a whole answer is kept —
 * one without slash commands is a probe that was cut short, and the session asks again later.
 */
export async function answerCatalog(
    key: string,
    probe: () => Promise<CatalogMetadata>,
    options: { io?: CatalogCacheIo; waitMs?: number; pollMs?: number } = {}
): Promise<CatalogAnswer> {
    const io = options.io ?? defaultCatalogCache()
    const kept = tried(() => io.read(key, Date.now()), null)
    if (kept) return { metadata: kept, from: 'cache' }

    const takeLock = (): boolean => {
        if (tried(() => io.takeLock(key, process.pid, Date.now()), false)) return true
        const holder = tried(() => io.lockHolder(key), null)
        // A probe that is not running any more, or has not answered in a long time: its lock is not a lock.
        if (holder && Date.now() - holder.at < CATALOG_LOCK_STALE_MS && isProcessAlive(holder.pid)) return false
        tried(() => io.releaseLock(key), undefined)
        return tried(() => io.takeLock(key, process.pid, Date.now()), false)
    }

    // A whole answer is kept as soon as it is had, by whoever asks.
    const ask = async (): Promise<CatalogAnswer> => {
        const metadata = await probe()
        if (Array.isArray(metadata.slashCommands)) tried(() => io.keep(key, metadata, Date.now()), undefined)
        return { metadata, from: 'probe' }
    }

    if (takeLock()) {
        try {
            return await ask()
        } finally {
            tried(() => io.releaseLock(key), undefined)
        }
    }

    // Another session's probe is on its way: its answer is this one's too.
    const holderAt = tried(() => io.lockHolder(key), null)?.at
    const now = Date.now()
    const until = Math.min(
        now + (options.waitMs ?? CATALOG_LOCK_MAX_WAIT_MS),
        holderAt === undefined ? now : holderAt + CATALOG_LOCK_PATIENCE_MS
    )
    while (Date.now() < until) {
        await sleep(options.pollMs ?? CATALOG_LOCK_POLL_MS)
        const theirs = tried(() => io.read(key, Date.now()), null)
        if (theirs) return { metadata: theirs, from: 'another probe' }
        // The other probe is done and kept nothing — it was cut short, or Claude did not answer: nothing is coming.
        const holder = tried(() => io.lockHolder(key), null)
        const held = holder !== null && Date.now() - holder.at < CATALOG_LOCK_STALE_MS && isProcessAlive(holder.pid)
        if (!held) {
            // Read once more: the answer is kept before the lock is let go, not after.
            const late = tried(() => io.read(key, Date.now()), null)
            if (late) return { metadata: late, from: 'another probe' }
            break
        }
    }
    // Nothing is coming, or it has been too long: asked for itself, lock or no lock.
    return await ask()
}

/** Where Claude keeps what is not in the project, as Claude decides it. */
export function claudeConfigDir(env: NodeJS.ProcessEnv = process.env): string {
    return env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
}
