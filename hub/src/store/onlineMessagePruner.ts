import { randomUUID } from 'node:crypto'
import type { Database } from 'bun:sqlite'
import type {
    DbPruneDryRunResponse,
    DbPrunePolicy,
    DbPruneSessionPlan,
    DbPruneStats,
    DbPruneStatus
} from '@berry/protocol/apiTypes'
import { readHubEnv } from '../config/environment'
import { decodeMessageContent } from './contentCodec'
import { invalidateMessageContentSearchInjectedTurnCache } from './messageContentSearch'
import { bumpMessageEpoch } from './messages'
import { directChanges } from './statementCache'
import { dropCachedToolCallRowsForSession } from './toolCallRowCache'
import { UNRESOLVED_STATES } from './deliveryStateMachine'
import { sqlList } from './messages'

export const DEFAULT_PRUNE_BATCH_SIZE = 25
export const DEFAULT_PRUNE_YIELD_MS = 250
export const DEFAULT_MAX_MESSAGES_PER_SESSION = 500
export const DEFAULT_ACTIVE_KEEP_MESSAGES = 2000
export const DEFAULT_ARCHIVED_KEEP_MESSAGES = 500
export const DEFAULT_EVENTS_RETENTION_MS = 72 * 60 * 60 * 1000
export const DEFAULT_INCREMENTAL_VACUUM_PAGES = 200
export const DEFAULT_PRUNE_INTERVAL_MS = 60 * 60 * 1000

export type OnlineMessagePrunerOptions = {
    /** Rows deleted per transaction batch (default 25). */
    batchSize?: number
    /** Yield pause in ms between batches to avoid blocking the Hub event loop (default 250ms). */
    yieldMs?: number
    /** Maximum non-protected messages retained per session when tiered limits are not used (default 500). */
    maxMessagesPerSession?: number
    /** Maximum non-protected messages retained for active sessions (default 2000). */
    activeKeepMessages?: number
    /** Maximum non-protected messages retained for archived/inactive sessions (default 500). */
    archivedKeepMessages?: number
    /** Whether `metadata.historyRetention === 'pinned'` sessions are exempt from pruning (default true). */
    protectPinned?: boolean
    /** Align cut points to user turn boundaries so tool/agent turns are never sliced mid-turn (default true). */
    alignToTurnBoundary?: boolean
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
    /** Optional callback invoked when a session's `pruned_before_seq` watermark advances. */
    onSessionPruned?: (sessionId: string, prunedBeforeSeq: number) => void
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
    activeKeepMessages: number
    archivedKeepMessages: number
    protectPinned: boolean
    eventsRetentionMs: number
    incrementalVacuumPages: number
}

export type OnlinePruneStats = DbPruneStats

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

function parseBooleanFlag(raw: string | undefined, fallback: boolean): boolean {
    if (!raw) return fallback
    const trimmed = raw.trim().toLowerCase()
    if (trimmed === '1' || trimmed === 'true' || trimmed === 'yes') return true
    if (trimmed === '0' || trimmed === 'false' || trimmed === 'no') return false
    return fallback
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
    const legacyMax = parsePositiveInt(readHubEnv('BERRY_ONLINE_PRUNE_MAX_MESSAGES_PER_SESSION', env))
    const maxMessagesPerSession = legacyMax ?? DEFAULT_MAX_MESSAGES_PER_SESSION
    const activeKeepMessages = parsePositiveInt(readHubEnv('BERRY_ONLINE_PRUNE_ACTIVE_KEEP_MESSAGES', env))
        ?? legacyMax
        ?? DEFAULT_ACTIVE_KEEP_MESSAGES
    const archivedKeepMessages = parsePositiveInt(readHubEnv('BERRY_ONLINE_PRUNE_ARCHIVED_KEEP_MESSAGES', env))
        ?? legacyMax
        ?? DEFAULT_ARCHIVED_KEEP_MESSAGES
    const protectPinned = parseBooleanFlag(readHubEnv('BERRY_ONLINE_PRUNE_PROTECT_PINNED', env), true)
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
        activeKeepMessages,
        archivedKeepMessages,
        protectPinned,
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

function tableColumns(db: Database, name: string): Set<string> {
    if (!tableExists(db, name)) return new Set()
    const rows = db.prepare(`PRAGMA table_info(${name})`).all() as Array<{ name: string }>
    return new Set(rows.map((r) => r.name))
}

function buildPrunableMessageClause(db: Database, alias = ''): string {
    const p = alias ? `${alias}.` : ''
    const msgCols = tableColumns(db, 'messages')
    const clauses: string[] = [
        `${p}invoked_at IS NOT NULL`,
    ]
    if (msgCols.has('delivery_state')) {
        clauses.push(
            // The protected states come from the table, not from a list of our own: a new state used to be pruned
            // without anyone noticing (2026-12-18 review).
            `(${p}delivery_state IS NULL OR ${p}delivery_state NOT IN (${sqlList([...UNRESOLVED_STATES, 'dispatching'])}))`
        )
    }
    if (msgCols.has('local_id') && tableExists(db, 'session_tasks')) {
        clauses.push(
            `(${p}local_id IS NULL OR NOT EXISTS (SELECT 1 FROM session_tasks t WHERE t.session_id = ${p}session_id AND t.pending_local_id = ${p}local_id))`
        )
    }
    if (msgCols.has('local_id') && tableExists(db, 'session_receipts')) {
        clauses.push(
            `(${p}local_id IS NULL OR NOT EXISTS (SELECT 1 FROM session_receipts r WHERE r.child_session_id = ${p}session_id AND r.task_local_id = ${p}local_id AND r.state IN ('pending', 'delivering')))`
        )
    }
    return clauses.join(' AND ')
}

function readAutoVacuumMode(db: Database): number {
    const row = db.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum?: number } | undefined
    return typeof row?.auto_vacuum === 'number' ? row.auto_vacuum : 0
}

function readDatabaseMetrics(db: Database): { dbSizeBytes: number; freelistPages: number; autoVacuum: number } {
    const pageCount = (db.prepare('PRAGMA page_count').get() as { page_count?: number } | undefined)?.page_count ?? 0
    const pageSize = (db.prepare('PRAGMA page_size').get() as { page_size?: number } | undefined)?.page_size ?? 4096
    const freelistPages = (db.prepare('PRAGMA freelist_count').get() as { freelist_count?: number } | undefined)?.freelist_count ?? 0
    const autoVacuum = readAutoVacuumMode(db)
    return {
        dbSizeBytes: Math.max(0, pageCount * pageSize),
        freelistPages: Math.max(0, freelistPages),
        autoVacuum: Math.max(0, autoVacuum)
    }
}

type SessionMetaSummary = {
    title: string | null
    flavor: string | null
    active: boolean
    archived: boolean
    pinnedHistory: boolean
}

function parseSessionSummary(rawMetadata: string | null, activeFlag: number): SessionMetaSummary {
    let parsed: Record<string, unknown> | null = null
    if (rawMetadata) {
        try {
            const value = JSON.parse(rawMetadata) as unknown
            if (value && typeof value === 'object' && !Array.isArray(value)) {
                parsed = value as Record<string, unknown>
            }
        } catch {
            parsed = null
        }
    }
    const summaryObj = parsed?.summary && typeof parsed.summary === 'object' && !Array.isArray(parsed.summary)
        ? parsed.summary as Record<string, unknown>
        : null
    const rawTitle = typeof parsed?.name === 'string' && parsed.name.trim()
        ? parsed.name.trim()
        : typeof summaryObj?.text === 'string' && summaryObj.text.trim()
            ? summaryObj.text.trim()
            : null
    const flavor = typeof parsed?.flavor === 'string' && parsed.flavor.trim() ? parsed.flavor.trim() : null
    const lifecycleState = typeof parsed?.lifecycleState === 'string' ? parsed.lifecycleState : null
    const active = activeFlag === 1
    const archived = !active && lifecycleState === 'archived'
    const pinnedHistory = parsed?.historyRetention === 'pinned'
    return { title: rawTitle, flavor, active, archived, pinnedHistory }
}

type CandidateMessageRow = {
    id: string
    seq: number
    created_at: number
    invoked_at: number | null
    content: string | Uint8Array | null
}

function readMessageRole(rawContent: string | Uint8Array | null): string | null {
    const decoded = decodeMessageContent(rawContent)
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return null
    const role = (decoded as Record<string, unknown>).role
    return typeof role === 'string' ? role : null
}

type SessionPruneResolution = {
    plan: DbPruneSessionPlan
    pruneIds: string[]
    pruneItems: Array<{ id: string; seq: number }>
}

function resolveSessionPrunePlan(
    db: Database,
    sessionId: string,
    summary: SessionMetaSummary,
    keepBudget: number,
    protectPinned: boolean,
    alignToTurnBoundary: boolean,
    prunableClause = buildPrunableMessageClause(db)
): SessionPruneResolution {
    const totalRow = db.prepare('SELECT COUNT(*) AS cnt FROM messages WHERE session_id = ?').get(sessionId) as { cnt?: number } | undefined
    const totalMessages = totalRow?.cnt ?? 0
    const prunableRows = db.prepare(`
        SELECT id, seq, created_at, invoked_at, content
        FROM messages
        WHERE session_id = ?
          AND ${prunableClause}
        ORDER BY seq ASC, rowid ASC
    `).all(sessionId) as CandidateMessageRow[]
    const prunableMessages = prunableRows.length

    if (protectPinned && summary.pinnedHistory) {
        return {
            plan: {
                sessionId,
                ...summary,
                totalMessages,
                prunableMessages,
                pruneCount: 0,
                cutBeforeSeq: null,
                skippedReason: 'pinned'
            },
            pruneIds: [],
            pruneItems: []
        }
    }

    const excess = prunableMessages - keepBudget
    if (excess <= 0) {
        return {
            plan: {
                sessionId,
                ...summary,
                totalMessages,
                prunableMessages,
                pruneCount: 0,
                cutBeforeSeq: null,
                skippedReason: 'within_budget'
            },
            pruneIds: [],
            pruneItems: []
        }
    }

    // Never cut into an active/open turn tracked in `session_turns`.
    let openTurnStartAt: number | null = null
    if (tableExists(db, 'session_turns')) {
        const openRow = db.prepare(
            'SELECT MIN(started_at) AS min_started_at FROM session_turns WHERE session_id = ? AND ended_at IS NULL'
        ).get(sessionId) as { min_started_at?: number | null } | undefined
        if (typeof openRow?.min_started_at === 'number') {
            openTurnStartAt = openRow.min_started_at
        }
    }
    const maxSafeCutIdx = (() => {
        if (openTurnStartAt === null) return prunableRows.length - 1
        const openIdx = prunableRows.findIndex((row) => (row.invoked_at ?? row.created_at) >= openTurnStartAt!)
        return openIdx === -1 ? prunableRows.length - 1 : Math.max(0, openIdx)
    })()

    if (!alignToTurnBoundary) {
        const safeCount = Math.min(excess, maxSafeCutIdx)
        if (safeCount <= 0) {
            return {
                plan: {
                    sessionId,
                    ...summary,
                    totalMessages,
                    prunableMessages,
                    pruneCount: 0,
                    cutBeforeSeq: null,
                    skippedReason: 'single_turn_intact'
                },
                pruneIds: [],
                pruneItems: []
            }
        }
        const toDelete = prunableRows.slice(0, safeCount)
        const cutBeforeSeq = prunableRows[safeCount]?.seq ?? null
        return {
            plan: {
                sessionId,
                ...summary,
                totalMessages,
                prunableMessages,
                pruneCount: toDelete.length,
                cutBeforeSeq
            },
            pruneIds: toDelete.map((row) => row.id),
            pruneItems: toDelete.map((row) => ({ id: row.id, seq: row.seq }))
        }
    }

    // Check if this session has invoked user turns; if so, anchor only on invoked user rows.
    const roles = prunableRows.map((row) => readMessageRole(row.content))
    const hasAnyUser = roles.some((role) => role === 'user')
    const hasAnyInvokedUser = prunableRows.some((row, idx) => roles[idx] === 'user' && row.invoked_at !== null)
    const isTurnStart = (idx: number): boolean => {
        if (!hasAnyUser) return true
        if (roles[idx] !== 'user') return false
        return hasAnyInvokedUser ? prunableRows[idx]!.invoked_at !== null : true
    }

    // Prefer cutting backward from `excess` (clamped to openTurnStartAt) so at least `keepBudget` messages survive;
    // if Turn 1 itself is longer than `excess`, look slightly forward while keeping >= 50% of `keepBudget`.
    const clampedExcess = Math.min(excess, maxSafeCutIdx)
    let boundaryIdx: number | null = null
    for (let idx = clampedExcess; idx >= 1; idx--) {
        if (isTurnStart(idx)) {
            boundaryIdx = idx
            break
        }
    }
    if (boundaryIdx === null) {
        const minRetained = Math.max(1, Math.floor(keepBudget * 0.5))
        const maxCutIdx = Math.min(prunableRows.length - minRetained, prunableRows.length - 1, maxSafeCutIdx)
        for (let idx = clampedExcess + 1; idx <= maxCutIdx; idx++) {
            if (isTurnStart(idx)) {
                boundaryIdx = idx
                break
            }
        }
    }

    if (boundaryIdx === null || boundaryIdx <= 0) {
        return {
            plan: {
                sessionId,
                ...summary,
                totalMessages,
                prunableMessages,
                pruneCount: 0,
                cutBeforeSeq: null,
                skippedReason: 'single_turn_intact'
            },
            pruneIds: [],
            pruneItems: []
        }
    }

    const toDelete = prunableRows.slice(0, boundaryIdx)
    const cutBeforeSeq = prunableRows[boundaryIdx]!.seq
    return {
        plan: {
            sessionId,
            ...summary,
            totalMessages,
            prunableMessages,
            pruneCount: toDelete.length,
            cutBeforeSeq
        },
        pruneIds: toDelete.map((row) => row.id),
        pruneItems: toDelete.map((row) => ({ id: row.id, seq: row.seq }))
    }
}

function buildEffectivePolicy(options: OnlineMessagePrunerOptions = {}): DbPrunePolicy {
    const legacyMax = options.maxMessagesPerSession
    const activeKeepMessages = Math.max(1, Math.floor(options.activeKeepMessages ?? legacyMax ?? DEFAULT_ACTIVE_KEEP_MESSAGES))
    const archivedKeepMessages = Math.max(1, Math.floor(options.archivedKeepMessages ?? legacyMax ?? DEFAULT_ARCHIVED_KEEP_MESSAGES))
    const eventsRetentionMs = Math.max(0, Math.floor(options.eventsRetentionMs ?? DEFAULT_EVENTS_RETENTION_MS))
    return {
        activeKeepMessages,
        archivedKeepMessages,
        eventsRetentionHours: Math.max(1, Math.round(eventsRetentionMs / (60 * 60 * 1000))),
        incrementalVacuumPages: Math.max(1, Math.floor(options.incrementalVacuumPages ?? DEFAULT_INCREMENTAL_VACUUM_PAGES)),
        batchSize: Math.max(1, Math.floor(options.batchSize ?? DEFAULT_PRUNE_BATCH_SIZE)),
        yieldMs: Math.max(0, Math.floor(options.yieldMs ?? DEFAULT_PRUNE_YIELD_MS)),
        protectPinned: options.protectPinned ?? true
    }
}

/**
 * Dry-run planner: calculates exactly which messages would be pruned per session
 * under turn-boundary alignment and tiered retention without mutating the database.
 */
export function planOnlineMessagePrune(
    db: Database,
    options: OnlineMessagePrunerOptions = {}
): DbPruneDryRunResponse {
    const policy = buildEffectivePolicy(options)
    const alignToTurnBoundary = options.alignToTurnBoundary ?? true
    const metrics = readDatabaseMetrics(db)

    const sessionRows = db.prepare(`
        SELECT id, active, metadata
        FROM sessions
        ORDER BY updated_at DESC
    `).all() as Array<{ id: string; active: number; metadata: string | null }>

    const plans: DbPruneSessionPlan[] = []
    let totalPrunableMessages = 0

    for (const row of sessionRows) {
        const summary = parseSessionSummary(row.metadata, row.active)
        const keepBudget = options.maxMessagesPerSession !== undefined
            ? Math.max(1, Math.floor(options.maxMessagesPerSession))
            : summary.active
                ? policy.activeKeepMessages
                : policy.archivedKeepMessages
        const { plan } = resolveSessionPrunePlan(
            db,
            row.id,
            summary,
            keepBudget,
            policy.protectPinned,
            alignToTurnBoundary
        )
        if (plan.pruneCount > 0 || plan.skippedReason === 'pinned' || plan.skippedReason === 'single_turn_intact') {
            plans.push(plan)
        }
        totalPrunableMessages += plan.pruneCount
    }

    return {
        dryRun: true,
        policy,
        dbSizeBytes: metrics.dbSizeBytes,
        freelistPages: metrics.freelistPages,
        totalPrunableMessages,
        sessions: plans
    }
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
    const startedAt = Date.now()
    const policy = buildEffectivePolicy(options)
    const batchSize = policy.batchSize
    const yieldMs = policy.yieldMs
    const eventsRetentionMs = Math.max(0, Math.floor(options.eventsRetentionMs ?? DEFAULT_EVENTS_RETENTION_MS))
    const incrementalVacuumPages = policy.incrementalVacuumPages
    const alignToTurnBoundary = options.alignToTurnBoundary ?? true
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

    const finalize = (): OnlinePruneStats => ({
        ...stats,
        durationMs: Math.max(0, Date.now() - startedAt)
    })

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
    const hasMessageEpochs = tableExists(db, 'message_epochs')
    const hasEvents = tableExists(db, 'events')
    const hasEventLinks = tableExists(db, 'event_links')
    const hasSessionsTable = tableExists(db, 'sessions')
    const sessionColumns = tableColumns(db, 'sessions')
    const messageColumns = tableColumns(db, 'messages')
    const eventColumns = tableColumns(db, 'events')
    const hasPrunedBeforeSeqCol = sessionColumns.has('pruned_before_seq')
    const canRetireUnread = sessionColumns.has('read_revision')
        && sessionColumns.has('content_revision')
        && sessionColumns.has('read_state_version')
        && messageColumns.has('content_revision')
    const prunableClauseBare = buildPrunableMessageClause(db)
    const prunableClauseAliased = buildPrunableMessageClause(db, 'm')

    const minBudgetThreshold = options.maxMessagesPerSession !== undefined
        ? Math.min(policy.activeKeepMessages, policy.archivedKeepMessages, Math.max(1, Math.floor(options.maxMessagesPerSession)))
        : Math.min(policy.activeKeepMessages, policy.archivedKeepMessages)

    const candidateSessions = db.prepare(`
        SELECT DISTINCT m.session_id
        FROM messages m
        WHERE ${prunableClauseAliased}
        GROUP BY m.session_id
        HAVING COUNT(*) > ?
    `).all(minBudgetThreshold) as Array<{ session_id: string }>

    const selectSessionMetaStmt = hasSessionsTable
        ? db.prepare('SELECT active, metadata FROM sessions WHERE id = ?')
        : null

    for (const { session_id: sessionId } of candidateSessions) {
        if (signal?.aborted) {
            stats.aborted = true
            return finalize()
        }

        const metaRow = selectSessionMetaStmt?.get(sessionId) as { active: number; metadata: string | null } | undefined
        const summary = parseSessionSummary(metaRow?.metadata ?? null, metaRow?.active ?? 0)
        const keepBudget = options.maxMessagesPerSession !== undefined
            ? Math.max(1, Math.floor(options.maxMessagesPerSession))
            : summary.active
                ? policy.activeKeepMessages
                : policy.archivedKeepMessages

        const resolution = resolveSessionPrunePlan(
            db,
            sessionId,
            summary,
            keepBudget,
            policy.protectPinned,
            alignToTurnBoundary,
            prunableClauseBare
        )
        if (resolution.pruneItems.length === 0) {
            continue
        }

        let sessionPruned = false
        let lastCommittedCutSeq: number | null = null
        try {
            for (let offset = 0; offset < resolution.pruneItems.length; offset += batchSize) {
                if (signal?.aborted) {
                    stats.aborted = true
                    return finalize()
                }
                // Re-check pin protection across yield boundaries so a freshly pinned session is left untouched.
                if (policy.protectPinned && selectSessionMetaStmt) {
                    const freshMeta = selectSessionMetaStmt.get(sessionId) as { active: number; metadata: string | null } | undefined
                    if (parseSessionSummary(freshMeta?.metadata ?? null, freshMeta?.active ?? 0).pinnedHistory) {
                        break
                    }
                }
                const batchItems = resolution.pruneItems.slice(offset, offset + batchSize)
                const batchIds = batchItems.map((item) => item.id)
                if (batchIds.length === 0) break

                const nextPlannedSeq = resolution.pruneItems[offset + batchItems.length]?.seq
                    ?? resolution.plan.cutBeforeSeq
                    ?? (batchItems[batchItems.length - 1]!.seq + 1)

                const batchResult = db.transaction((messageIds: string[]) => {
                    const placeholders = messageIds.map(() => '?').join(', ')
                    // Delete messages first with RETURNING id so search indexes are only removed
                    // for rows that were actually deleted after concurrency guards ran.
                    const deletedRows = db.prepare(`
                        DELETE FROM messages
                        WHERE id IN (${placeholders})
                          AND ${prunableClauseBare}
                        RETURNING id, seq
                    `).all(...messageIds) as Array<{ id: string; seq: number }>

                    const deletedIds = deletedRows.map((r) => r.id)
                    const deletedMessages = deletedIds.length
                    if (deletedMessages === 0) {
                        return { deletedMessages: 0, deletedSearch: 0, effectiveCutSeq: null as number | null }
                    }

                    let deletedSearch = 0
                    if (hasSearchLookup) {
                        const delPlaceholders = deletedIds.map(() => '?').join(', ')
                        const lookupRows = db.prepare(`
                            SELECT search_rowid
                            FROM message_content_search_lookup
                            WHERE target_message_id IN (${delPlaceholders})
                               OR message_id IN (${delPlaceholders})
                        `).all(...deletedIds, ...deletedIds) as Array<{ search_rowid: number }>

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

                    const minSurvivingInvoked = db.prepare(`
                        SELECT MIN(seq) AS min_seq
                        FROM messages
                        WHERE session_id = ? AND invoked_at IS NOT NULL
                    `).get(sessionId) as { min_seq?: number | null } | undefined
                    const maxDeletedSeq = deletedRows.reduce((m, r) => (r.seq > m ? r.seq : m), 0)
                    const candidateCut = nextPlannedSeq ?? (maxDeletedSeq + 1)
                    const effectiveCutSeq = typeof minSurvivingInvoked?.min_seq === 'number'
                        ? Math.min(candidateCut, minSurvivingInvoked.min_seq)
                        : candidateCut

                    if (hasPrunedBeforeSeqCol && effectiveCutSeq > 0) {
                        db.prepare(`
                            UPDATE sessions
                            SET pruned_before_seq = MAX(COALESCE(pruned_before_seq, 0), ?)
                            WHERE id = ?
                              AND (pruned_before_seq IS NULL OR pruned_before_seq < ?)
                        `).run(effectiveCutSeq, sessionId, effectiveCutSeq)
                    }

                    if (canRetireUnread) {
                        db.prepare(`
                            UPDATE sessions
                            SET read_revision = content_revision, read_state_version = read_state_version + 1
                            WHERE id = ?
                              AND read_revision < content_revision
                              AND NOT EXISTS (
                                  SELECT 1 FROM messages WHERE session_id = sessions.id AND content_revision > sessions.read_revision
                              )
                        `).run(sessionId)
                    }

                    dropCachedToolCallRowsForSession(db, sessionId)
                    invalidateMessageContentSearchInjectedTurnCache(db, [sessionId])
                    if (hasMessageEpochs) {
                        bumpMessageEpoch(db, sessionId)
                    }

                    return {
                        deletedMessages,
                        deletedSearch,
                        effectiveCutSeq
                    }
                })(batchIds)

                if (batchResult.deletedMessages === 0) {
                    break
                }

                sessionPruned = true
                lastCommittedCutSeq = batchResult.effectiveCutSeq ?? nextPlannedSeq
                stats.prunedMessages += batchResult.deletedMessages
                stats.prunedSearchEntries += batchResult.deletedSearch
                stats.batchesExecuted += 1

                if (!(await yieldBatch())) {
                    return finalize()
                }
            }
        } catch (error) {
            console.warn('[OnlineMessagePruner] session prune skipped after error', {
                sessionId,
                error: error instanceof Error ? error.message : String(error)
            })
        } finally {
            if (sessionPruned) {
                stats.prunedSessions += 1
                if (lastCommittedCutSeq !== null) {
                    options.onSessionPruned?.(sessionId, lastCommittedCutSeq)
                }
            }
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
                return finalize()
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
            if (!(await yieldBatch())) return finalize()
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
                    return finalize()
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
                if (!(await yieldBatch())) return finalize()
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
                    return finalize()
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
                if (!(await yieldBatch())) return finalize()
            }
        }
    }

    // 3. Prune expired or aged-out `events` while preserving unexpired entries and work_ad causal chains.
    if (hasEvents) {
        const nowMs = now()
        const cutoffTs = nowMs - eventsRetentionMs
        const hasExpiresAt = eventColumns.has('expires_at')
        const hasEventType = eventColumns.has('event_type')
        const whereClause = hasExpiresAt && hasEventType
            ? '((expires_at IS NOT NULL AND expires_at < ?) OR (expires_at IS NULL AND ts < ? AND event_type != \'work_ad\'))'
            : 'ts < ?'
        const selectOldEventsStmt = db.prepare(`
            SELECT id
            FROM events
            WHERE ${whereClause}
            ORDER BY ts ASC
            LIMIT ?
        `)

        while (true) {
            if (signal?.aborted) {
                stats.aborted = true
                return finalize()
            }
            const oldEvents = (hasExpiresAt && hasEventType
                ? selectOldEventsStmt.all(nowMs, cutoffTs, batchSize)
                : selectOldEventsStmt.all(cutoffTs, batchSize)) as Array<{ id: string }>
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
            if (!(await yieldBatch())) return finalize()
        }
    }

    // 4. Small incremental vacuum step when SQLite is configured for incremental auto_vacuum (mode 2).
    if (!signal?.aborted && readAutoVacuumMode(db) === 2) {
        db.exec(`PRAGMA incremental_vacuum(${incrementalVacuumPages})`)
        stats.incrementalVacuumRan = true
    }

    return finalize()
}

/**
 * Periodic in-process scheduler for gentle online message + FTS + events pruning.
 * Never overlaps runs, exposes status + dry-run + manual run controls, and stops cleanly on Hub shutdown.
 */
export class OnlineMessagePruner {
    private readonly db: Database
    private readonly options: OnlineMessagePrunerOptions
    private readonly intervalMs: number
    private readonly initialDelayMs: number
    private timer: ReturnType<typeof setTimeout> | null = null
    private runningPass: Promise<OnlinePruneStats> | null = null
    private currentRunId: string | null = null
    private abortController: AbortController | null = null
    private started = false
    private lastRunAt: number | null = null
    private lastError: string | null = null
    private lastStats: OnlinePruneStats | null = null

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

    getStatus(): DbPruneStatus {
        const metrics = readDatabaseMetrics(this.db)
        return {
            enabled: this.started,
            running: this.runningPass !== null,
            runId: this.currentRunId,
            intervalMs: this.intervalMs,
            policy: buildEffectivePolicy(this.options),
            dbSizeBytes: metrics.dbSizeBytes,
            freelistPages: metrics.freelistPages,
            autoVacuum: metrics.autoVacuum,
            lastRunAt: this.lastRunAt,
            lastError: this.lastError,
            lastStats: this.lastStats
        }
    }

    dryRun(overrides: Partial<OnlineMessagePrunerOptions> = {}): DbPruneDryRunResponse {
        return planOnlineMessagePrune(this.db, {
            ...this.options,
            ...overrides
        })
    }

    startManualRun(overrides: Partial<OnlineMessagePrunerOptions> = {}): { started: true; runId: string; status: DbPruneStatus } | { started: false; runId: string | null } {
        if (this.runningPass) {
            return { started: false, runId: this.currentRunId }
        }
        const runId = `db-prune-${randomUUID()}`
        void this.executePass(runId, { ...this.options, ...overrides }).catch(() => {})
        return { started: true, runId, status: this.getStatus() }
    }

    cancelRun(): boolean {
        if (!this.runningPass || !this.abortController) {
            return false
        }
        this.abortController.abort()
        return true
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
        return await this.executePass(`db-prune-${randomUUID()}`, this.options)
    }

    private async executePass(runId: string, passOptions: OnlineMessagePrunerOptions): Promise<OnlinePruneStats> {
        const controller = new AbortController()
        this.abortController = controller
        this.currentRunId = runId
        const passPromise = runOnlineMessagePrunePass(this.db, passOptions, controller.signal)
            .then((stats) => {
                this.lastRunAt = Date.now()
                this.lastError = null
                this.lastStats = stats
                passOptions.onPassComplete?.(stats)
                return stats
            })
            .catch((error) => {
                this.lastRunAt = Date.now()
                this.lastError = error instanceof Error ? error.message : String(error)
                passOptions.onError?.(error)
                throw error
            })
            .finally(() => {
                if (this.runningPass === passPromise) {
                    this.runningPass = null
                    this.currentRunId = null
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
