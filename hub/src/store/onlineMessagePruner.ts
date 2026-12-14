import { readHubEnv } from '../config/environment'
import type { Database } from 'bun:sqlite'
import { directChanges } from './statementCache'

export const DEFAULT_PRUNE_BATCH_SIZE = 25
export const DEFAULT_PRUNE_YIELD_MS = 250
export const DEFAULT_MAX_MESSAGES_PER_SESSION = 500
export const DEFAULT_EVENTS_RETENTION_MS = 72 * 60 * 60 * 1000
export const DEFAULT_INCREMENTAL_VACUUM_PAGES = 200
export const DEFAULT_PRUNE_INTERVAL_MS = 60 * 60 * 1000

export type OnlineMessagePrunerOptions = {
    /** Rows deleted per transaction batch (default 25). */
    batchSize?: number
    /** Yield pause in ms between batches to avoid blocking the Hub event loop (default 250ms). */
    yieldMs?: number
    /** Maximum non-protected messages retained per session (default 500). */
    maxMessagesPerSession?: number
    /** Retention age for `events` rows in ms (default 72h). */
    eventsRetentionMs?: number
    /** Pages reclaimed per pass when `PRAGMA auto_vacuum == 2` (default 200). */
    incrementalVacuumPages?: number
    /** Background interval in ms when scheduled via `start()` (default 1h). */
    intervalMs?: number
    /** Initial delay before first scheduled pass (default equals `intervalMs`). */
    initialDelayMs?: number
    /** Injectable clock for deterministic tests. */
    now?: () => number
    /** Injectable sleep for deterministic tests. */
    sleep?: (ms: number) => Promise<void>
    /** Optional logger callback. */
    onPassComplete?: (stats: OnlinePruneStats) => void
    onError?: (error: unknown) => void
}

export type OnlinePruneConfig = {
    enabled: boolean
    intervalMs: number
    batchSize: number
    yieldMs: number
    maxMessagesPerSession: number
    eventsRetentionMs: number
    incrementalVacuumPages: number
}

export type OnlinePruneStats = {
    prunedSessions: number
    prunedMessages: number
    prunedSearchEntries: number
    prunedOrphanLookupRows: number
    prunedOrphanShortRows: number
    prunedOrphanFtsRows: number
    prunedEvents: number
    batchesExecuted: number
    yieldsExecuted: number
    incrementalVacuumRan: boolean
    aborted: boolean
}

function parsePositiveInt(raw: string | undefined): number | null {
    if (!raw) return null
    const trimmed = raw.trim()
    if (!/^\d+$/.test(trimmed)) return null
    const value = Number(trimmed)
    return Number.isSafeInteger(value) && value > 0 ? value : null
}

function parseNonNegativeInt(raw: string | undefined): number | null {
    if (!raw) return null
    const trimmed = raw.trim()
    if (!/^\d+$/.test(trimmed)) return null
    const value = Number(trimmed)
    return Number.isSafeInteger(value) && value >= 0 ? value : null
}

/**
 * Resolves opt-in background pruning config from environment variables.
 *
 * Disabled by default so existing host maintenance timers (e.g. `berry-db-trim.timer`)
 * are never contended with. Enabled only when `BERRY_ONLINE_PRUNE_ENABLED=1|true`
 * or when an explicit positive `BERRY_ONLINE_PRUNE_INTERVAL_MS` is configured
 * (unless explicitly disabled with `BERRY_ONLINE_PRUNE_ENABLED=0|false`).
 */
export function resolveOnlinePruneConfig(
    env: Record<string, string | undefined> = process.env
): OnlinePruneConfig {
    const rawEnabled = readHubEnv('BERRY_ONLINE_PRUNE_ENABLED', env)?.trim().toLowerCase()
    const explicitIntervalMs = parsePositiveInt(readHubEnv('BERRY_ONLINE_PRUNE_INTERVAL_MS', env))
    const explicitlyDisabled = rawEnabled === '0' || rawEnabled === 'false'
    const explicitlyEnabled = rawEnabled === '1' || rawEnabled === 'true'
    const enabled = !explicitlyDisabled && (explicitlyEnabled || explicitIntervalMs !== null)

    const batchSize = parsePositiveInt(readHubEnv('BERRY_ONLINE_PRUNE_BATCH_SIZE', env)) ?? DEFAULT_PRUNE_BATCH_SIZE
    const yieldMs = parseNonNegativeInt(readHubEnv('BERRY_ONLINE_PRUNE_YIELD_MS', env)) ?? DEFAULT_PRUNE_YIELD_MS
    const maxMessagesPerSession = parsePositiveInt(readHubEnv('BERRY_ONLINE_PRUNE_MAX_MESSAGES_PER_SESSION', env))
        ?? DEFAULT_MAX_MESSAGES_PER_SESSION
    const retentionHours = parsePositiveInt(readHubEnv('BERRY_ONLINE_PRUNE_EVENTS_RETENTION_HOURS', env))
    const eventsRetentionMs = retentionHours !== null
        ? retentionHours * 60 * 60 * 1000
        : DEFAULT_EVENTS_RETENTION_MS
    const incrementalVacuumPages = parsePositiveInt(readHubEnv('BERRY_ONLINE_PRUNE_VACUUM_PAGES', env))
        ?? DEFAULT_INCREMENTAL_VACUUM_PAGES

    return {
        enabled,
        intervalMs: explicitIntervalMs ?? DEFAULT_PRUNE_INTERVAL_MS,
        batchSize,
        yieldMs,
        maxMessagesPerSession,
        eventsRetentionMs,
        incrementalVacuumPages
    }
}

function defaultSleep(ms: number): Promise<void> {
    if (ms <= 0) {
        return new Promise((resolve) => setImmediate(resolve))
    }
    return new Promise((resolve) => {
        const timer = setTimeout(resolve, ms)
        timer.unref?.()
    })
}

function tableExists(db: Database, name: string): boolean {
    const row = db.prepare(
        "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?"
    ).get(name) as { present?: number } | undefined
    return row?.present === 1
}

function readAutoVacuumMode(db: Database): number {
    const row = db.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum?: number } | undefined
    return typeof row?.auto_vacuum === 'number' ? row.auto_vacuum : 0
}

/**
 * Executes one gentle, online pruning pass over a live SQLite database.
 *
 * Every mutation batch is bounded by `batchSize` (default 25) and followed by
 * an asynchronous yield (`yieldMs`, default 250ms) so the Hub event loop and
 * concurrent SQLite writers never experience long stalls.
 */
export async function runOnlineMessagePrunePass(
    db: Database,
    options: OnlineMessagePrunerOptions = {},
    signal?: AbortSignal
): Promise<OnlinePruneStats> {
    const batchSize = Math.max(1, Math.floor(options.batchSize ?? DEFAULT_PRUNE_BATCH_SIZE))
    const yieldMs = Math.max(0, Math.floor(options.yieldMs ?? DEFAULT_PRUNE_YIELD_MS))
    const maxMessagesPerSession = Math.max(1, Math.floor(options.maxMessagesPerSession ?? DEFAULT_MAX_MESSAGES_PER_SESSION))
    const eventsRetentionMs = Math.max(0, Math.floor(options.eventsRetentionMs ?? DEFAULT_EVENTS_RETENTION_MS))
    const incrementalVacuumPages = Math.max(1, Math.floor(options.incrementalVacuumPages ?? DEFAULT_INCREMENTAL_VACUUM_PAGES))
    const now = options.now ?? (() => Date.now())
    const sleep = options.sleep ?? defaultSleep

    const stats: OnlinePruneStats = {
        prunedSessions: 0,
        prunedMessages: 0,
        prunedSearchEntries: 0,
        prunedOrphanLookupRows: 0,
        prunedOrphanShortRows: 0,
        prunedOrphanFtsRows: 0,
        prunedEvents: 0,
        batchesExecuted: 0,
        yieldsExecuted: 0,
        incrementalVacuumRan: false,
        aborted: false
    }

    const yieldBatch = async (): Promise<boolean> => {
        if (signal?.aborted) {
            stats.aborted = true
            return false
        }
        stats.yieldsExecuted += 1
        await sleep(yieldMs)
        if (signal?.aborted) {
            stats.aborted = true
            return false
        }
        return true
    }

    const hasSearchLookup = tableExists(db, 'message_content_search_lookup')
    const hasSearchShort = tableExists(db, 'message_content_search_short')
    const hasSearchFts = tableExists(db, 'message_content_search')
    const hasEvents = tableExists(db, 'events')
    const hasEventLinks = tableExists(db, 'event_links')

    // 1. Per-session message pruning (oldest-first beyond maxMessagesPerSession,
    //    strictly preserving undelivered scheduled messages).
    const candidateSessions = db.prepare(`
        SELECT session_id
        FROM messages
        WHERE NOT (scheduled_at IS NOT NULL AND invoked_at IS NULL)
        GROUP BY session_id
        HAVING COUNT(*) > ?
    `).all(maxMessagesPerSession) as Array<{ session_id: string }>

    const countPrunableStmt = db.prepare(`
        SELECT COUNT(*) AS cnt
        FROM messages
        WHERE session_id = ?
          AND NOT (scheduled_at IS NOT NULL AND invoked_at IS NULL)
    `)
    const selectOldestPrunableStmt = db.prepare(`
        SELECT id
        FROM messages
        WHERE session_id = ?
          AND NOT (scheduled_at IS NOT NULL AND invoked_at IS NULL)
        ORDER BY COALESCE(invoked_at, created_at) ASC, seq ASC, rowid ASC
        LIMIT ?
    `)

    for (const { session_id: sessionId } of candidateSessions) {
        if (signal?.aborted) {
            stats.aborted = true
            return stats
        }

        let sessionPruned = false
        while (true) {
            if (signal?.aborted) {
                stats.aborted = true
                return stats
            }

            const countRow = countPrunableStmt.get(sessionId) as { cnt: number } | undefined
            const excess = (countRow?.cnt ?? 0) - maxMessagesPerSession
            if (excess <= 0) {
                break
            }

            const take = Math.min(batchSize, excess)
            const rows = selectOldestPrunableStmt.all(sessionId, take) as Array<{ id: string }>
            if (rows.length === 0) {
                break
            }

            const ids = rows.map((row) => row.id)
            const batchResult = db.transaction((messageIds: string[]) => {
                const placeholders = messageIds.map(() => '?').join(', ')
                let deletedSearch = 0

                if (hasSearchLookup) {
                    const lookupRows = db.prepare(`
                        SELECT search_rowid
                        FROM message_content_search_lookup
                        WHERE target_message_id IN (${placeholders})
                           OR message_id IN (${placeholders})
                    `).all(...messageIds, ...messageIds) as Array<{ search_rowid: number }>

                    if (lookupRows.length > 0) {
                        const rowIds = lookupRows.map((r) => r.search_rowid)
                        const rowIdPlaceholders = rowIds.map(() => '?').join(', ')
                        if (hasSearchShort) {
                            db.prepare(
                                `DELETE FROM message_content_search_short WHERE search_rowid IN (${rowIdPlaceholders})`
                            ).run(...rowIds)
                        }
                        if (hasSearchFts) {
                            db.prepare(
                                `DELETE FROM message_content_search WHERE rowid IN (${rowIdPlaceholders})`
                            ).run(...rowIds)
                        }
                        db.prepare(
                            `DELETE FROM message_content_search_lookup WHERE search_rowid IN (${rowIdPlaceholders})`
                        ).run(...rowIds)
                        deletedSearch = rowIds.length
                    }
                }

                // Double-guard against deleting undelivered scheduled messages even under concurrency.
                db.prepare(`
                    DELETE FROM messages
                    WHERE id IN (${placeholders})
                      AND NOT (scheduled_at IS NOT NULL AND invoked_at IS NULL)
                `).run(...messageIds)

                return {
                    deletedMessages: directChanges(db),
                    deletedSearch
                }
            })(ids)

            if (batchResult.deletedMessages === 0) {
                break
            }

            sessionPruned = true
            stats.prunedMessages += batchResult.deletedMessages
            stats.prunedSearchEntries += batchResult.deletedSearch
            stats.batchesExecuted += 1

            if (!(await yieldBatch())) {
                return stats
            }
        }

        if (sessionPruned) {
            stats.prunedSessions += 1
        }
    }

    // 2. Clean up orphaned search index rows across lookup, short-gram, and FTS5 tables.
    if (hasSearchLookup) {
        const selectOrphanLookupsStmt = db.prepare(`
            SELECT l.search_rowid
            FROM message_content_search_lookup l
            WHERE NOT EXISTS (
                SELECT 1 FROM messages m WHERE m.id = l.target_message_id
            )
            LIMIT ?
        `)

        while (true) {
            if (signal?.aborted) {
                stats.aborted = true
                return stats
            }
            const orphanLookups = selectOrphanLookupsStmt.all(batchSize) as Array<{ search_rowid: number }>
            if (orphanLookups.length === 0) break

            const rowIds = orphanLookups.map((row) => row.search_rowid)
            db.transaction((searchRowIds: number[]) => {
                const placeholders = searchRowIds.map(() => '?').join(', ')
                if (hasSearchShort) {
                    db.prepare(
                        `DELETE FROM message_content_search_short WHERE search_rowid IN (${placeholders})`
                    ).run(...searchRowIds)
                }
                if (hasSearchFts) {
                    db.prepare(
                        `DELETE FROM message_content_search WHERE rowid IN (${placeholders})`
                    ).run(...searchRowIds)
                }
                db.prepare(
                    `DELETE FROM message_content_search_lookup WHERE search_rowid IN (${placeholders})`
                ).run(...searchRowIds)
            })(rowIds)

            stats.prunedOrphanLookupRows += rowIds.length
            stats.batchesExecuted += 1
            if (!(await yieldBatch())) return stats
        }

        if (hasSearchShort) {
            const selectOrphanShortStmt = db.prepare(`
                SELECT DISTINCT s.search_rowid
                FROM message_content_search_short s
                WHERE NOT EXISTS (
                    SELECT 1 FROM message_content_search_lookup l WHERE l.search_rowid = s.search_rowid
                )
                LIMIT ?
            `)
            while (true) {
                if (signal?.aborted) {
                    stats.aborted = true
                    return stats
                }
                const orphanShort = selectOrphanShortStmt.all(batchSize) as Array<{ search_rowid: number }>
                if (orphanShort.length === 0) break

                const rowIds = orphanShort.map((row) => row.search_rowid)
                const deleted = db.transaction((searchRowIds: number[]) => {
                    const placeholders = searchRowIds.map(() => '?').join(', ')
                    return db.prepare(
                        `DELETE FROM message_content_search_short WHERE search_rowid IN (${placeholders})`
                    ).run(...searchRowIds).changes
                })(rowIds)

                stats.prunedOrphanShortRows += deleted
                stats.batchesExecuted += 1
                if (!(await yieldBatch())) return stats
            }
        }

        if (hasSearchFts) {
            const selectOrphanFtsStmt = db.prepare(`
                SELECT f.rowid AS search_rowid
                FROM message_content_search f
                WHERE NOT EXISTS (
                    SELECT 1 FROM message_content_search_lookup l WHERE l.search_rowid = f.rowid
                )
                LIMIT ?
            `)
            while (true) {
                if (signal?.aborted) {
                    stats.aborted = true
                    return stats
                }
                const orphanFts = selectOrphanFtsStmt.all(batchSize) as Array<{ search_rowid: number }>
                if (orphanFts.length === 0) break

                const rowIds = orphanFts.map((row) => row.search_rowid)
                db.transaction((searchRowIds: number[]) => {
                    const placeholders = searchRowIds.map(() => '?').join(', ')
                    db.prepare(
                        `DELETE FROM message_content_search WHERE rowid IN (${placeholders})`
                    ).run(...searchRowIds)
                })(rowIds)

                stats.prunedOrphanFtsRows += rowIds.length
                stats.batchesExecuted += 1
                if (!(await yieldBatch())) return stats
            }
        }
    }

    // 3. Prune `events` older than retention window (default 72h).
    if (hasEvents) {
        const cutoffTs = now() - eventsRetentionMs
        const selectOldEventsStmt = db.prepare(`
            SELECT id
            FROM events
            WHERE ts < ?
            ORDER BY ts ASC
            LIMIT ?
        `)

        while (true) {
            if (signal?.aborted) {
                stats.aborted = true
                return stats
            }
            const oldEvents = selectOldEventsStmt.all(cutoffTs, batchSize) as Array<{ id: string }>
            if (oldEvents.length === 0) break

            const eventIds = oldEvents.map((row) => row.id)
            const deleted = db.transaction((idsToDelete: string[]) => {
                const placeholders = idsToDelete.map(() => '?').join(', ')
                if (hasEventLinks) {
                    db.prepare(`
                        DELETE FROM event_links
                        WHERE from_event_id IN (${placeholders})
                           OR to_event_id IN (${placeholders})
                    `).run(...idsToDelete, ...idsToDelete)
                }
                return db.prepare(`
                    DELETE FROM events WHERE id IN (${placeholders})
                `).run(...idsToDelete).changes
            })(eventIds)

            if (deleted === 0) break
            stats.prunedEvents += deleted
            stats.batchesExecuted += 1
            if (!(await yieldBatch())) return stats
        }
    }

    // 4. Small incremental vacuum step when SQLite is configured for incremental auto_vacuum (mode 2).
    if (!signal?.aborted && readAutoVacuumMode(db) === 2) {
        db.exec(`PRAGMA incremental_vacuum(${incrementalVacuumPages})`)
        stats.incrementalVacuumRan = true
    }

    return stats
}

/**
 * Periodic in-process scheduler for gentle online message + FTS + events pruning.
 * Never overlaps runs and stops cleanly on Hub shutdown.
 */
export class OnlineMessagePruner {
    private readonly db: Database
    private readonly options: OnlineMessagePrunerOptions
    private readonly intervalMs: number
    private readonly initialDelayMs: number
    private timer: ReturnType<typeof setTimeout> | null = null
    private runningPass: Promise<OnlinePruneStats> | null = null
    private abortController: AbortController | null = null
    private started = false

    constructor(db: Database, options: OnlineMessagePrunerOptions = {}) {
        this.db = db
        this.options = options
        this.intervalMs = Math.max(1, Math.floor(options.intervalMs ?? DEFAULT_PRUNE_INTERVAL_MS))
        this.initialDelayMs = Math.max(0, Math.floor(options.initialDelayMs ?? this.intervalMs))
    }

    get isStarted(): boolean {
        return this.started
    }

    get isRunning(): boolean {
        return this.runningPass !== null
    }

    start(): void {
        if (this.started) return
        this.started = true
        this.scheduleNext(this.initialDelayMs)
    }

    async runPass(): Promise<OnlinePruneStats> {
        if (this.runningPass) {
            return await this.runningPass
        }
        const controller = new AbortController()
        this.abortController = controller
        const passPromise = runOnlineMessagePrunePass(this.db, this.options, controller.signal)
            .then((stats) => {
                this.options.onPassComplete?.(stats)
                return stats
            })
            .catch((error) => {
                this.options.onError?.(error)
                throw error
            })
            .finally(() => {
                if (this.runningPass === passPromise) {
                    this.runningPass = null
                }
                if (this.abortController === controller) {
                    this.abortController = null
                }
            })
        this.runningPass = passPromise
        return await passPromise
    }

    async stop(): Promise<void> {
        this.started = false
        if (this.timer) {
            clearTimeout(this.timer)
            this.timer = null
        }
        this.abortController?.abort()
        if (this.runningPass) {
            try {
                await this.runningPass
            } catch {
                // Swallow pass error during shutdown.
            }
        }
    }

    private scheduleNext(delayMs: number): void {
        if (!this.started) return
        if (this.timer) {
            clearTimeout(this.timer)
        }
        this.timer = setTimeout(() => {
            this.timer = null
            if (!this.started) return
            void this.runPass()
                .catch(() => {})
                .finally(() => {
                    if (this.started) {
                        this.scheduleNext(this.intervalMs)
                    }
                })
        }, delayMs)
        this.timer.unref?.()
    }
}
