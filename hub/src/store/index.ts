import { Database } from 'bun:sqlite'
import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from 'node:fs'
import { dirname } from 'node:path'

import { readHubEnv } from '../config/environment'
import { MachineStore } from './machineStore'
import { MessageStore } from './messageStore'
import { addMessage, bumpAllMessageEpochsForSendTimeOrder, MESSAGE_POSITION_SQL } from './messages'
import { runTextSnapshotBackfill, type TextSnapshotBackfillStats } from './textSnapshotBackfill'
import {
    OnlineMessagePruner,
    resolveOnlinePruneConfig,
    runOnlineMessagePrunePass,
    type OnlineMessagePrunerOptions,
    type OnlinePruneConfig,
    type OnlinePruneStats
} from './onlineMessagePruner'
import { ensureTimelineIndex, readTimelineStamp } from './timelineStamp'
import { clearCachedStatements } from './statementCache'
import { openWithPatience } from './databaseOpen'
import { WriteGate } from './writeGate'
import { backfillLastUserMessageAt } from './sessionUserActivity'
import type { StoredMessage } from './types'
import { PushStore } from './pushStore'
import { FcmStore } from './fcmStore'
import { ScratchlistStore } from './scratchlistStore'
import { SessionJobsStore } from './sessionJobsStore'
import { SESSION_TASK_RUNS_TABLE_SQL, SESSION_TASKS_TABLE_SQL, SessionTaskStore } from './sessionTasks'
import { BOTS_TABLE_SQL, BotStore } from './bots'
import { SESSION_RECEIPTS_TABLE_SQL, SessionReceiptStore } from './sessionReceipts'
import { CommandLedgerStore } from './commandLedger'
import { CreationLedger } from './creationLedger'
import { SessionRedirectStore } from './sessionRedirectStore'
import { SessionStore } from './sessionStore'
import { UserStore } from './userStore'
import { PASSKEY_CREDENTIALS_TABLE_SQL, PasskeyStore } from './passkeyStore'
import { TurnStore } from './turnStore'
import { UsageStore } from './usageStore'
import { WorkGraphStore } from './workGraphStore'
import { TELEMETRY_TABLES_SQL, TelemetryStore } from './telemetry'
import { MESSAGES_UNINVOKED_LOCAL_INDEX_SQL, STORE_MAINTENANCE_TABLE_SQL, adoptOwnSchema } from './adoptSchema'
import {
    backfillMessageContentSearchLookup,
    backfillMessageContentSearchShortIndex,
    createMessageContentSearchTable,
    rebuildMessageContentSearch
} from './messageContentSearch'

export type {
    NativeDevicePlatform,
    StoredMachine,
    StoredMessage,
    MessageDeliveryState,
    StoredPushSubscription,
    StoredFcmDevice,
    StoredScratchlistEntry,
    StoredSessionJob,
    StoredSession,
    StoredUser,
    VersionedUpdateResult
} from './types'
export type { CancelQueuedMessageOptions, CancelQueuedMessageResult, LookupQueuedMessageResult } from './messages'
export { MachineStore } from './machineStore'
export { MessageStore } from './messageStore'
export { PushStore } from './pushStore'
export { FcmStore } from './fcmStore'
export { ScratchlistStore } from './scratchlistStore'
export { SessionJobsStore } from './sessionJobsStore'
export { SessionTaskStore } from './sessionTasks'
export type { StoredSessionTask } from './sessionTasks'
export { BotStore } from './bots'
export type { StoredBot, StoredBotItem, StoredBotItemEvent } from './bots'
export { SessionReceiptStore } from './sessionReceipts'
export type { StoredSessionReceipt } from './sessionReceipts'
export { CommandLedgerStore, COMMAND_LEDGER_TABLE_SQL, COMMAND_LEDGER_TTL_MS, PENDING_UNKNOWN_MS, COMMAND_LEDGER_MAX_BODY_BYTES, COMMAND_LEDGER_PRUNE_BATCH, fitsCommandLedgerBody } from './commandLedger'
export type { CommandKey, LedgerEntry, CommandClaimResult, CommandPeekResult } from './commandLedger'
export { SessionStore } from './sessionStore'
export { UserStore } from './userStore'
export { PasskeyStore } from './passkeyStore'
export type { StoredPasskeyCredential } from './passkeyStore'
export { TurnStore } from './turnStore'
export type { SessionTurn, SessionTurnEndReason, SessionTurnTrigger } from './turns'
export { UsageStore } from './usageStore'
export { WorkGraphStore } from './workGraphStore'
export { TelemetryStore, TELEMETRY_TABLES_SQL, perfRawWindowHours } from './telemetry'
export {
    OnlineMessagePruner,
    resolveOnlinePruneConfig,
    runOnlineMessagePrunePass,
    type OnlineMessagePrunerOptions,
    type OnlinePruneConfig,
    type OnlinePruneStats
} from './onlineMessagePruner'
export {
    WorkGraphNotFoundError,
    WorkGraphPrincipalError,
    WorkGraphValidationError
} from './workGraph'

export const SCHEMA_VERSION: number = 42
const REQUIRED_TABLES = [
    'sessions',
    'machines',
    'messages',
    'message_content_search',
    'message_content_search_lookup',
    'message_content_search_short',
    'message_epochs',
    'store_maintenance',
    'users',
    'push_subscriptions',
    'fcm_devices',
    'session_scratchlist',
    'session_jobs',
    'session_tasks',
    'session_task_runs',
    'bots',
    'bot_items',
    'bot_item_events',
    'session_receipts',
    'usage_events',
    'usage_scan_state',
    'events',
    'event_links',
    'session_turns',
    'session_redirects',
    'passkey_credentials',
    'telemetry_events',
    'perf_samples',
    'perf_sse_episodes',
    'perf_web_vitals',
    'perf_rollup_daily',
    'perf_deploy_marks'
] as const

export class Store {
    private db: Database
    /** Asks whether the database can be written before anything is handled on its behalf, and keeps what cannot be handled yet (`writeGate.ts`). */
    readonly writeGate: WriteGate
    private readonly _dbPath: string
    private closed: boolean = false

    readonly sessions: SessionStore
    readonly machines: MachineStore
    readonly messages: MessageStore
    readonly users: UserStore
    readonly passkeys: PasskeyStore
    readonly push: PushStore
    readonly fcm: FcmStore
    readonly scratchlist: ScratchlistStore
    readonly sessionJobs: SessionJobsStore
    readonly sessionTasks: SessionTaskStore
    readonly bots: BotStore
    readonly sessionReceipts: SessionReceiptStore
    /** Command idempotency ledger (`commandLedger.ts`); installed lazily, independent of the receipts. */
    readonly commandLedger: CommandLedgerStore
    readonly creations: CreationLedger
    readonly sessionRedirects: SessionRedirectStore
    readonly usage: UsageStore
    readonly turns: TurnStore
    readonly workGraph: WorkGraphStore
    readonly telemetry: TelemetryStore

    /**
     * Filesystem path of the underlying SQLite database, or ':memory:' for
     * in-memory stores. Used by the legacy → ACP migrator (#824) to take a
     * backup before a bulk run; treat as read-only.
     */
    get dbPath(): string {
        return this._dbPath
    }

    private timelineIndexReady = false

    /** Opaque equality token. Null means unknown, never a clean hit. */
    getTimelineStamp(sessionId: string, namespace: string): string | null {
        if (this.closed || !this.timelineIndexReady) return null
        return readTimelineStamp(this.db, sessionId, namespace)
    }

    constructor(dbPath: string, options?: { timelineIndex?: boolean }) {
        this._dbPath = dbPath
        if (dbPath !== ':memory:' && !dbPath.startsWith('file::memory:')) {
            const dir = dirname(dbPath)
            mkdirSync(dir, { recursive: true, mode: 0o700 })
            try {
                chmodSync(dir, 0o700)
            } catch {
            }

            if (!existsSync(dbPath)) {
                try {
                    const fd = openSync(dbPath, 'a', 0o600)
                    closeSync(fd)
                } catch {
                }
            }
        }

        // The wait for a lock comes first of all: from here on a statement that meets another process's lock waits for it
        // (up to 5 s) instead of failing at once. The hub used to say `journal_mode` first, with nothing waited — and a
        // hub starting while a maintenance job held the database died on that line before it ever listened (1 to 2 starts
        // in 100, measured on 2026-12-07 during the nightly trim). Should the database be in another process's hands for
        // longer, all of this is tried again after a pause, for up to ten minutes (`openWithPatience`), instead of the
        // hub exiting to be started over.
        this.db = openWithPatience(
            () => new Database(dbPath, { create: true, readwrite: true, strict: true }),
            (db) => {
                db.exec('PRAGMA busy_timeout = 5000')
                db.exec('PRAGMA journal_mode = WAL')
                db.exec('PRAGMA synchronous = NORMAL')
                db.exec('PRAGMA foreign_keys = ON')
                // 32 MiB SQLite page cache + in-memory temp B-trees to speed up cold
                // reads and content search on large (~600 MB) production databases (OPT-24d).
                db.exec('PRAGMA cache_size = -32000')
                db.exec('PRAGMA temp_store = MEMORY')
                // Pin the -wal sidecar truncation floor at 0. Bun's bundled SQLite
                // (1.3.x) defaults journal_size_limit to 32768 rather than SQLite's
                // native -1, but do not rely on that implicit default: pin it
                // explicitly and tightly so any WAL reset (first write after a fully
                // backfilled checkpoint, or a wrap at EOF) truncates the file back to
                // zero instead of retaining a floor/high-water size. Production once
                // showed a WAL stuck at its high-water mark for a whole process
                // lifetime (resets never fired, likely a pinned reader mark) — when
                // resets do fire, this guarantees they actually reclaim the space;
                // live growth stays bounded by autocheckpoint (1000 pages).
                db.exec('PRAGMA journal_size_limit = 0')
                this.db = db
                this.initSchema()
                // Install under the same open/retry/close guard as other schema work.
                if (readHubEnv('BERRY_COMMAND_LEDGER') === '1') new CommandLedgerStore(db).ensureInstalled()
                // Dark deployments never install write triggers. Once installed, maintain
                // and repair them even when reads are disabled; another Hub may share this DB.
                const index = readHubEnv('BERRY_TIMELINE_INDEX')
                const requested = options?.timelineIndex ?? (index === '1' || (index !== '0' &&
                    (readHubEnv('BERRY_TIMELINE_READ') === '1' || readHubEnv('BERRY_PREVIEW_BATCH') === '1')))
                if (requested || db.prepare("SELECT 1 FROM sqlite_master WHERE name='timeline_stamps' OR name='timeline_messages_insert' LIMIT 1").get()) {
                    ensureTimelineIndex(db)
                    this.timelineIndexReady = true
                }
            },
        )
        this.writeGate = new WriteGate({ db: this.db })

        if (dbPath !== ':memory:' && !dbPath.startsWith('file::memory:')) {
            for (const path of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
                try {
                    chmodSync(path, 0o600)
                } catch {
                }
            }
        }

        this.sessions = new SessionStore(this.db)
        this.machines = new MachineStore(this.db)
        this.messages = new MessageStore(this.db)
        this.users = new UserStore(this.db)
        this.passkeys = new PasskeyStore(this.db)
        this.push = new PushStore(this.db)
        this.fcm = new FcmStore(this.db)
        this.scratchlist = new ScratchlistStore(this.db)
        this.sessionJobs = new SessionJobsStore(this.db)
        this.sessionTasks = new SessionTaskStore(this.db)
        this.bots = new BotStore(this.db)
        this.sessionReceipts = new SessionReceiptStore(this.db)
        this.commandLedger = new CommandLedgerStore(this.db)
        this.creations = new CreationLedger(this.db)
        this.sessionRedirects = new SessionRedirectStore(this.db)
        this.usage = new UsageStore(this.db)
        this.turns = new TurnStore(this.db)
        this.workGraph = new WorkGraphStore(this.db)
        this.telemetry = new TelemetryStore(this.db)
    }

    /**
     * One-time, idempotent transcript cleanup: retire the stale live text
     * snapshot rows stored before the runtime sweep existed (see
     * textSnapshotBackfill.ts). Returns null when a previous run already
     * completed (durable marker in store_maintenance).
     */
    runTextSnapshotBackfill(): Promise<TextSnapshotBackfillStats | null> {
        return runTextSnapshotBackfill(this.db)
    }

    /** One-time: bump every session's message epoch for the send-time timeline order (marker kept in store_maintenance). */
    runSendTimeOrderEpochBump(): number {
        return bumpAllMessageEpochsForSendTimeOrder(this.db)
    }

    /** Return the unresolved prompt timestamp only after a recorded idle boundary.
     * A later independent repeat slot must also have fresh CLI idle evidence. The
     * transaction rechecks this after inserting nextLocalId but before commit. */
    repeatIdleBoundary(namespace: string, sessionId: string, localId: string, nextLocalId?: string): number | null {
        const row = this.db.query<{ created_at: number }, [string, string, string, string | null]>(`
            SELECT m.created_at FROM messages m
            JOIN sessions s ON s.id=m.session_id
            WHERE s.namespace=?1 AND s.id=?2 AND m.local_id=?3 AND m.invoked_at IS NULL
              AND m.delivery_state='indeterminate'
              AND NOT EXISTS (SELECT 1 FROM messages q WHERE q.session_id=s.id AND q.invoked_at IS NULL
                AND q.local_id IS NOT NULL AND q.local_id!=?3 AND (?4 IS NULL OR q.local_id!=?4)
                -- An older, already isolated slot of this very repeat task is
                -- history. It never authorizes a retry or blocks all future slots.
                AND NOT (q.delivery_state='indeterminate' AND q.seq<m.seq AND EXISTS (
                  SELECT 1 FROM session_tasks task JOIN session_task_runs prev ON prev.task_id=task.id
                  WHERE task.session_id=s.id AND task.kind='repeat' AND task.state='active'
                    AND task.pending_local_id=m.local_id AND prev.session_id=s.id AND prev.local_id=q.local_id
                    AND prev.run_number<task.run_count AND prev.outcome='sent' AND prev.taken_at IS NULL
                )))
              AND NOT EXISTS (SELECT 1 FROM session_turns t WHERE t.session_id=s.id AND t.ended_at IS NULL)
              AND (SELECT t.end_reason='idle' AND t.ended_at>m.created_at FROM session_turns t
                WHERE t.session_id=s.id AND t.namespace=s.namespace ORDER BY t.started_at DESC,t.id DESC LIMIT 1)
            LIMIT 1`).get(namespace, sessionId, localId, nextLocalId ?? null)
        return row?.created_at ?? null
    }

    /** Create an opt-in gentle online message/FTS/events pruner bound to this SQLite handle (`R3-15`). */
    createOnlineMessagePruner(options?: OnlineMessagePrunerOptions): OnlineMessagePruner {
        return new OnlineMessagePruner(this.db, options)
    }

    /**
     * Atomically records a CLI prompt-consumption acknowledgement and returns
     * the persisted session activity timestamp. A duplicate or sibling-stamped
     * acknowledgement leaves the session untouched while returning its existing
     * timestamp for replay-safe in-memory cache synchronization.
     */
    recordMessagesConsumed(
        sessionId: string,
        localIds: string[],
        invokedAt: number,
        namespace: string
    ): number {
        return this.db.transaction(() => {
            const changes = this.messages.markMessagesInvoked(sessionId, localIds, invokedAt)
            if (changes > 0) {
                this.sessions.touchSessionUpdatedAt(sessionId, invokedAt, namespace)
            }

            const session = this.sessions.getSessionByNamespace(sessionId, namespace)
            if (!session) {
                throw new Error('session not found after messages-consumed transition')
            }
            if (changes > 0 && session.updatedAt < invokedAt) {
                throw new Error('session activity was not persisted after messages-consumed transition')
            }

            return session.updatedAt
        })()
    }

    /** Persist a steer delivery state before/after the native request. */
    recordSteerDeliveryState(
        sessionId: string,
        localIds: string[],
        state: 'queued' | 'dispatching' | 'indeterminate',
        namespace: string
    ): boolean {
        return this.db.transaction(() => {
            const session = this.sessions.getSessionByNamespace(sessionId, namespace)
            if (!session) throw new Error('session not found before delivery transition')
            const ids = [...new Set(localIds)]
            const metadata = session.metadata
            const confirmEntireBatch = metadata != null && typeof metadata === 'object'
                && 'flavor' in metadata && metadata.flavor === 'dsh'
            if (confirmEntireBatch) {
                const rows = this.messages.getLocalMessageStates(sessionId, ids)
                // Send now and explicit Retry can already have transitioned the
                // same row. Acknowledge the resulting state, not just a write.
                // Never authorize only part of a multi-message ACP prompt.
                if (ids.length === 0 || rows.length !== ids.length || rows.some(row => row.invokedAt !== null)) return false
                // A late wrapper rollback or reservation is not a user Retry. A real
                // Retry first claims this exact row as dispatching inside Core.
                // Reject the whole batch so a stale ACK cannot re-enable auto replay.
                if (state !== 'indeterminate' && rows.some(row => row.deliveryState === 'indeterminate')) return false
            }
            const changes = this.messages.setMessagesDeliveryState(sessionId, ids, state)
            if (changes > 0) {
                this.sessions.touchSessionUpdatedAt(sessionId, Date.now(), namespace)
                return true
            }
            // Nothing moved because nothing had to: every row was already in the state asked for. That is the hub doing
            // what was asked of it, not refusing — and answering `false` here made the caller record a refusal (a mark
            // of "outcome unknown" on a row that was never touched) whenever the line dropped before its first request
            // went out (2026-12-22).
            const rows = this.messages.getLocalMessageStates(sessionId, ids)
            // A waiting row reads back without a state: that is `queued`.
            return ids.length > 0 && rows.length === ids.length
                && rows.every(row => row.invokedAt === null && (row.deliveryState ?? 'queued') === state) ? true : confirmEntireBatch
        })()
    }

    /** Persist an ambiguous agent steer without stamping it delivered. */
    /**
     * What the agent said about rows the hub could not vouch for (`verify-delivery`). `invoked` is not one of these: it
     * takes the same durable path a `messages-consumed` does (`markMessagesInvoked`).
     */
    applyDeliveryVerdicts(
        sessionId: string,
        verdicts: ReadonlyArray<{ localId: string; state: 'invoked' | 'held' | 'absent' | 'lost' | 'unknown'; invokedAt?: number }>,
        namespace: string,
        now: number
    ): number {
        return this.db.transaction(() => {
            let changed = 0
            for (const verdict of verdicts) {
                if (verdict.state === 'invoked') {
                    changed += this.messages.markMessagesInvoked(sessionId, [verdict.localId], verdict.invokedAt ?? now)
                    continue
                }
                if (this.messages.markMessagesVerified(sessionId, verdict.localId, verdict.state, now)) changed += 1
            }
            if (changed > 0) this.sessions.touchSessionUpdatedAt(sessionId, now, namespace)
        return changed
    })()
    }

    /**
     * Prompts the agent's process was handed and cannot account for: `unknown` about a row that was still waiting. The
     * one answer that takes a deliverable row out of delivery, so it has an actor of its own in the state machine, and
     * the caller (`SyncEngine.verifyDelivery`) writes it only with the hub's own record that it handed this very row to
     * the very connection that answered.
     */
    recordRefusedQueuedPrompts(sessionId: string, localIds: string[], namespace: string, now: number): number {
        return this.db.transaction(() => {
            let changed = 0
            for (const localId of localIds) {
                if (this.messages.markMessagesVerified(sessionId, localId, 'unknown', now, 'refusal')) changed += 1
            }
            if (changed > 0) this.sessions.touchSessionUpdatedAt(sessionId, now, namespace)
            return changed
        })()
    }

    /** The rows the hub has not settled and may still ask about, oldest first (bounded by the caller). */
    listUnverifiedLocalIds(sessionId: string, limit: number): string[] {
        return this.messages.listUnverifiedLocalIds(sessionId, limit)
    }

    /** Rows the answerer proved it does not hold — the only ones automation may hand over again. */
    listAbsentLocalIds(sessionId: string, limit: number): string[] {
        return this.messages.listAbsentLocalIds(sessionId, limit)
    }

    listStaleQueuedLocalIds(sessionId: string, olderThan: number, limit: number): string[] {
        return this.messages.listStaleQueuedLocalIds(sessionId, olderThan, limit)
    }

    /** Sessions with a deliverable immediate prompt still waiting — candidates for an automatic wake. */
    listSessionsWithDeliverableQueuedMessages(): string[] {
        return this.messages.listSessionsWithDeliverableQueuedMessages()
    }

    recordMessagesIndeterminate(
        sessionId: string,
        localIds: string[],
        namespace: string
    ): number {
        return this.db.transaction(() => {
            const changes = this.messages.markMessagesIndeterminate(sessionId, localIds)
            const now = Date.now()
            if (changes > 0) {
                this.sessions.touchSessionUpdatedAt(sessionId, now, namespace)
            }
            const session = this.sessions.getSessionByNamespace(sessionId, namespace)
            if (!session) {
                throw new Error('session not found after indeterminate transition')
            }
            return session.updatedAt
        })()
    }

    /**
     * Where a message posted to `sessionId` is sent on to by the session's own metadata — a durable OpenCode
     * clear reservation — and the namespace the target would have to be in. Not checked: the reader and the
     * insert below each check the target their own way. The metadata is the session's to write, so it is not
     * to be trusted for where a message may go.
     */
    private messageRedirectOf(sessionId: string): { namespace: string; target: string } | undefined {
        const row = this.db.prepare('SELECT namespace, metadata FROM sessions WHERE id = ?').get(sessionId) as { namespace: string; metadata: string | null } | undefined
        if (!row) return undefined
        if (!row.metadata) return { namespace: row.namespace, target: sessionId }
        const metadata = JSON.parse(row.metadata) as { opencodeClearOperation?: { replacementSessionId?: string; state?: string }, supersededBySessionId?: string }
        const target = metadata.supersededBySessionId
            ?? (metadata.opencodeClearOperation?.state !== 'aborted'
                ? metadata.opencodeClearOperation?.replacementSessionId
                : undefined)
            ?? sessionId
        return { namespace: row.namespace, target }
    }

    /** Whether `target` is a session of this namespace. */
    private inNamespace(namespace: string, target: string): boolean {
        return Boolean(this.db.prepare('SELECT 1 FROM sessions WHERE id = ? AND namespace = ?').get(target, namespace))
    }

    /**
     * Whether `other` is a session of a namespace other than `sessionId`'s. A session that is not there is
     * not: a replacement that went missing is one thing, one in another namespace is another.
     */
    inAnotherNamespaceThan(sessionId: string, other: string): boolean {
        const own = this.db.prepare('SELECT namespace FROM sessions WHERE id = ?').get(sessionId) as { namespace: string } | undefined
        if (!own) return false
        const theirs = this.db.prepare('SELECT namespace FROM sessions WHERE id = ?').get(other) as { namespace: string } | undefined
        return theirs !== undefined && theirs.namespace !== own.namespace
    }

    /**
     * The session a message posted to `sessionId` is stored in: itself, or the replacement an OpenCode clear
     * under way sends it on to — only one in the source's own namespace, as the insert below insists. Read
     * only: a target outside it reads as no redirect.
     */
    messageTargetSessionId(sessionId: string): string {
        const redirect = this.messageRedirectOf(sessionId)
        if (!redirect || redirect.target === sessionId || !this.inNamespace(redirect.namespace, redirect.target)) return sessionId
        return redirect.target
    }

    /**
     * Where a message posted to `sessionId` lands: the session itself, or the replacement an unfinished
     * OpenCode /clear redirects new messages to. Null when the session does not exist. (The fork's session
     * tasks ask this before they post a prompt in their own name.)
     */
    resolveMessageTarget(sessionId: string): string | null {
        if (!this.messageRedirectOf(sessionId)) return null
        return this.messageTargetSessionId(sessionId)
    }

    /** Resolve a durable OpenCode clear reservation and insert in one SQLite transaction. */
    addMessageForCurrentSession(
        sessionId: string,
        content: unknown,
        localId?: string,
        scheduledAt?: number | null,
        accept?: () => void
    ): { sessionId: string; message: StoredMessage; inserted: boolean } {
        return this.db.transaction(() => {
            const redirect = this.messageRedirectOf(sessionId)
            if (!redirect) throw new Error('Message source session not found')
            const targetSessionId = redirect.target
            if (targetSessionId !== sessionId && !this.inNamespace(redirect.namespace, targetSessionId)) {
                throw new Error('OpenCode clear redirect target is unavailable in the source namespace')
            }
            const alreadyExists = localId
                ? Boolean(this.db.prepare('SELECT 1 FROM messages WHERE session_id = ? AND local_id = ? LIMIT 1')
                    .get(targetSessionId, localId))
                : false
            const message = addMessage(this.db, targetSessionId, content, localId, scheduledAt)
            // A previously existing local id follows the existing idempotent reconciliation path.
            if (!alreadyExists) accept?.()
            return { sessionId: targetSessionId, message, inserted: !alreadyExists }
        })()
    }

    /** Durable delivery gate for a preallocated replacement owned by an unfinished clear. */
    isOpenCodeClearDeliveryGated(sessionId: string): boolean {
        const target = this.db.prepare('SELECT namespace FROM sessions WHERE id = ?')
            .get(sessionId) as { namespace: string } | undefined
        if (!target) return false
        const rows = this.db.prepare('SELECT metadata FROM sessions WHERE namespace = ? AND metadata IS NOT NULL')
            .all(target.namespace) as Array<{ metadata: string }>
        return rows.some((row) => {
            try {
                const operation = (JSON.parse(row.metadata) as {
                    opencodeClearOperation?: { replacementSessionId?: string; state?: string }
                }).opencodeClearOperation
                return operation?.replacementSessionId === sessionId
                    && operation.state !== 'completed'
                    && operation.state !== 'aborted'
            } catch {
                return false
            }
        })
    }

    abortOpenCodeClearOperation(
        sessionId: string,
        replacementSessionId: string,
        metadata: unknown,
        expectedVersion: number,
        namespace: string,
        expected?: { replacementSessionId: string; state: string; requireInactive?: boolean }
    ) {
        return this.db.transaction(() => {
            const current = this.sessions.getSessionByNamespace(sessionId, namespace)
            const operation = current?.metadata && typeof current.metadata === 'object'
                ? (current.metadata as { opencodeClearOperation?: { replacementSessionId?: string; state?: string } }).opencodeClearOperation
                : undefined
            if (expected && (!current
                || (expected.requireInactive === true && current.active)
                || operation?.replacementSessionId !== expected.replacementSessionId
                || operation.state !== expected.state)) {
                return { result: 'version-mismatch' as const }
            }
            const result = this.sessions.updateSessionMetadata(sessionId, metadata, expectedVersion, namespace, { touchUpdatedAt: false })
            if (result.result === 'success') {
                this.messages.moveUninvokedMessages(replacementSessionId, sessionId)
                // A task whose prompt followed the messages back now waits in the source session. Without this the
                // clock looks for the row where it no longer is and never releases the task (2026-12-18 review).
                this.db.prepare(`UPDATE session_tasks SET pending_session_id = ? WHERE pending_session_id = ? AND pending_local_id IS NOT NULL`)
                    .run(sessionId, replacementSessionId)
            }
            return result
        })()
    }

    transitionOpenCodeClearOperation(
        sessionId: string,
        metadata: unknown,
        expectedVersion: number,
        namespace: string,
        expected: { replacementSessionId: string; state: string }
    ) {
        return this.db.transaction(() => {
            const current = this.sessions.getSessionByNamespace(sessionId, namespace)
            const operation = current?.metadata && typeof current.metadata === 'object'
                ? (current.metadata as { opencodeClearOperation?: { replacementSessionId?: string; state?: string } }).opencodeClearOperation
                : undefined
            if (!current
                || operation?.replacementSessionId !== expected.replacementSessionId
                || operation.state !== expected.state) {
                return { result: 'version-mismatch' as const }
            }
            return this.sessions.updateSessionMetadata(sessionId, metadata, expectedVersion, namespace, { touchUpdatedAt: false })
        })()
    }

    /**
     * Run `fn` in one SQLite transaction. Nested `runInTransaction` calls
     * become savepoints (bun:sqlite). Throw to roll back.
     */
    runInTransaction<T>(fn: () => T): T {
        return this.db.transaction(fn)()
    }

    close(): void {
        if (this.closed) return
        this.writeGate.stop()
        clearCachedStatements(this.db)
        this.db.close()
        this.closed = true

        // Bun's SQLite close uses sqlite3_close_v2 by default, so prepared
        // statements that are already unreachable may keep the underlying file
        // handle alive until the next GC cycle. Windows refuses to remove a
        // directory while those SQLite WAL/SHM handles are still pending.
        if (process.platform === 'win32') {
            Bun.gc(true)
        }
    }

    private initSchema(): void {
        const currentVersion = this.getUserVersion()

        if (currentVersion === SCHEMA_VERSION) {
            // The same number does not mean the same DDL: upstream's 37→42 and
            // this one's add different tables at the same versions, so a
            // database upstream migrated to 42 lands here with the number this
            // build expects and none of the tables it reads. Adopt them before
            // the check, without touching `user_version` (it is the rollback
            // door — see adoptSchema.ts). The check below stays the door.
            adoptOwnSchema(this.db)
            this.assertRequiredTablesPresent()
            this.ensureUsageScanParserVersion()
            this.ensureSessionJobSweepIndex()
            this.ensureDeliveryOwnership()
            this.ensureSendTimePositionIndex()
            return
        }

        if (currentVersion === 0 && !this.hasAnyUserTables()) {
            this.createSchema()
            this.ensureUsageScanParserVersion()
            this.ensureSessionJobSweepIndex()
            this.ensureDeliveryOwnership()
            this.ensureSendTimePositionIndex()
            this.setUserVersion(SCHEMA_VERSION)
            return
        }

        // Run the same migration steps on unversioned databases after
        // checking for the legacy machine schema.
        const stepMigrations: Record<number, () => void> = {
            1: () => this.migrateFromV1ToV2(currentVersion === 0),
            2: () => this.migrateFromV2ToV3(),
            3: () => this.migrateFromV3ToV4(),
            4: () => this.migrateFromV4ToV5(),
            5: () => this.migrateFromV5ToV6(),
            6: () => this.migrateFromV6ToV7(),
            7: () => this.migrateFromV7ToV8(),
            8: () => this.migrateFromV8ToV9(),
            9: () => this.migrateFromV9ToV10(),
            10: () => this.migrateFromV10ToV11(),
            11: () => this.migrateFromV11ToV12(),
            12: () => this.migrateFromV12ToV13(),
            13: () => this.migrateFromV13ToV14(),
            14: () => this.migrateFromV14ToV15(),
            15: () => this.migrateFromV15ToV16(),
            16: () => this.migrateFromV16ToV17(),
            17: () => this.migrateFromV17ToV18(),
            18: () => this.migrateFromV18ToV19(),
            19: () => this.migrateFromV19ToV20(),
            20: () => this.migrateFromV20ToV21(),
            // Upstream #1115 dual-pin at v21→v22; #1467 A2A events at v22→v23;
            // iOS push_key at v23→v24; steer delivery_state at v24→v25;
            // immediate-queue heartbeat index at v25→v26;
            // future-scheduled index + FTS table init at v26→v27;
            // fork uninvoked-local index at v27→v28; fork store_maintenance at v28→v29;
            // upstream session_turns at v29→v30; last_user_message_at at v30→v31;
            // upstream read-state at v31→v32; upstream FTS rebuild at v32→v33;
            // #1404 session_jobs at v33→v34; run_id fence at v34→v35;
            // #1489 wake-on-terminal at v35→v36; session_redirects at v36→v37;
            // upstream passkey_credentials at v37→v38 (renumbered from upstream
            // v35→v36 onto the fork ladder); telemetry six-table family
            // (telemetry_events + perf_*) at v38→v39.
            // session_tasks (repeat/queue schedules) at v39→v40; start_at and the
            // session_task_runs history at v40→v41.
            21: () => this.migrateFromV21ToV22(),
            22: () => this.migrateFromV22ToV23(),
            23: () => this.migrateFromV23ToV24(),
            24: () => this.migrateFromV24ToV25(),
            25: () => this.migrateFromV25ToV26(),
            26: () => this.migrateFromV26ToV27(),
            27: () => this.migrateFromV27ToV28(),
            28: () => this.migrateFromV28ToV29(),
            29: () => this.migrateFromV29ToV30(),
            30: () => this.migrateFromV30ToV31(),
            31: () => this.migrateFromV31ToV32(),
            32: () => this.migrateFromV32ToV33(),
            33: () => this.migrateFromV33ToV34(),
            34: () => this.migrateFromV34ToV35(),
            35: () => this.migrateFromV35ToV36(),
            36: () => this.migrateFromV36ToV37(),
            // upstream passkey_credentials, renumbered v35→v36 → v37→v38
            37: () => this.migrateFromV37ToV38(),
            // telemetry six-table family (research report 2026-11-20 §5.1)
            38: () => this.migrateFromV38ToV39(),
            // session_tasks (repeat/queue schedules)
            39: () => this.migrateFromV39ToV40(),
            // start_at on session_tasks (phase 2 of session tasks)
            40: () => this.migrateFromV40ToV41(),
            // bots, their item ledger, and session receipts
            41: () => this.migrateFromV41ToV42(),
        }

        if (currentVersion !== 0 && (currentVersion > SCHEMA_VERSION || !stepMigrations[currentVersion])) {
            throw this.buildSchemaMismatchError(currentVersion)
        }

        const versions = `v${currentVersion} to v${SCHEMA_VERSION}`
        console.log(`[Store] Migrating database schema from ${versions}...`)
        if (currentVersion === 0) {
            this.migrateLegacySchemaIfNeeded()
            // Run the full step ladder BEFORE createSchema so legacy tables
            // pick up every later-version column (e.g. invoked_at) via ALTER
            // TABLE.  Without this, createSchema below would try to build
            // idx_messages_session_position over a column that does not
            // exist yet, and CREATE TABLE IF NOT EXISTS would not add the
            // missing column to the existing table.  It also backfills any
            // *missing* tables (sessions, machines, ...) that a partially-built
            // legacy DB may not have yet.
            for (let v = 1; v < SCHEMA_VERSION; v++) {
                stepMigrations[v]?.()
            }
            this.createSchema()
        } else if (currentVersion === 26) {
            // A v26 database predates all three derived-index refinements. Create
            // the final schema and rebuild once instead of running the v26→v27
            // rebuild, v30→v31 short-index backfill, and v32→v33 rebuild in turn.
            // Keep the individual steps below for databases that resume from an
            // intermediate schema version after an interrupted upgrade.
            //
            // The fast path covers steps 26–28 and then joins the same ladder at
            // 29.  It must run every step up to SCHEMA_VERSION: a hand-written
            // list here once stopped short, and a database coming from v26 was
            // stamped with the new version without the tables the last step adds.
            this.migrateFromV26ToV29()
            this.runStepMigrations(stepMigrations, 29, 26)
        } else {
            this.runStepMigrations(stepMigrations, currentVersion, currentVersion)
        }
        this.finishSchemaUpgrade(versions)
    }

    /** Runs every step from `from` up to SCHEMA_VERSION. Stamping the version is the caller's: see `finishSchemaUpgrade`. */
    private runStepMigrations(steps: Record<number, () => void>, from: number, found: number): void {
        for (let v = from; v < SCHEMA_VERSION; v++) {
            const step = steps[v]
            if (!step) throw this.buildSchemaMismatchError(found)
            step()
        }
    }

    /**
     * Stamps SCHEMA_VERSION.  Called only after every table this build opens
     * exists, so a version is never stamped for a schema that was not reached
     * (an upgrade that stops short would otherwise start without a table and
     * fail later, at the first query that names it).
     */
    private finishSchemaUpgrade(versions: string): void {
        // A step ladder ends at the number, not necessarily at this build's
        // tables (a database resumed from an upstream fork's version runs the
        // steps this ladder has and no others). Adopt first, then check.
        adoptOwnSchema(this.db)
        this.assertRequiredTablesPresent()
        this.ensureUsageScanParserVersion()
        this.ensureSessionJobSweepIndex()
        this.ensureDeliveryOwnership()
        this.ensureSendTimePositionIndex()
        this.setUserVersion(SCHEMA_VERSION)
        console.log(`[Store] Database schema migration complete (${versions}).`)
    }

    private createSchema(): void {
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS sessions (
                id TEXT PRIMARY KEY,
                tag TEXT,
                namespace TEXT NOT NULL DEFAULT 'default',
                machine_id TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                last_user_message_at INTEGER,
                content_revision INTEGER NOT NULL DEFAULT 0,
                read_revision INTEGER NOT NULL DEFAULT 0,
                read_state_version INTEGER NOT NULL DEFAULT 0,
                manual_unread INTEGER NOT NULL DEFAULT 0,
                metadata TEXT,
                metadata_version INTEGER DEFAULT 1,
                agent_state TEXT,
                agent_state_version INTEGER DEFAULT 1,
                model TEXT,
                model_reasoning_effort TEXT,
                effort TEXT,
                service_tier TEXT,
                todos TEXT,
                todos_updated_at INTEGER,
                team_state TEXT,
                team_state_updated_at INTEGER,
                pinned INTEGER NOT NULL DEFAULT 0,
                global_pinned INTEGER NOT NULL DEFAULT 0,
                active INTEGER DEFAULT 0,
                active_at INTEGER,
                seq INTEGER DEFAULT 0,
                pruned_before_seq INTEGER
            );
            CREATE INDEX IF NOT EXISTS idx_sessions_tag ON sessions(tag);
            CREATE INDEX IF NOT EXISTS idx_sessions_tag_namespace ON sessions(tag, namespace);

            CREATE TABLE IF NOT EXISTS machines (
                id TEXT PRIMARY KEY,
                namespace TEXT NOT NULL DEFAULT 'default',
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                metadata TEXT,
                metadata_version INTEGER DEFAULT 1,
                runner_state TEXT,
                runner_state_version INTEGER DEFAULT 1,
                active INTEGER DEFAULT 0,
                active_at INTEGER,
                seq INTEGER DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS idx_machines_namespace ON machines(namespace);

            CREATE TABLE IF NOT EXISTS messages (
                content_revision INTEGER NOT NULL DEFAULT 0,
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                content TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                seq INTEGER NOT NULL,
                local_id TEXT,
                invoked_at INTEGER,
                scheduled_at INTEGER,
                delivery_state TEXT NOT NULL DEFAULT 'queued',
                FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, seq);
            CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_local_id ON messages(session_id, local_id) WHERE local_id IS NOT NULL;
            CREATE INDEX IF NOT EXISTS idx_messages_session_position
                ON messages(session_id, COALESCE(invoked_at, created_at) DESC, seq DESC);
            CREATE INDEX IF NOT EXISTS idx_messages_session_send_time_position
                ON messages(session_id, (${MESSAGE_POSITION_SQL}) DESC, seq DESC);
            CREATE INDEX IF NOT EXISTS idx_messages_scheduled_pending
                ON messages(scheduled_at)
                WHERE scheduled_at IS NOT NULL AND invoked_at IS NULL;
            CREATE INDEX IF NOT EXISTS idx_messages_immediate_queued
                ON messages(session_id, seq)
                WHERE invoked_at IS NULL
                  AND local_id IS NOT NULL
                  AND scheduled_at IS NULL
                  AND delivery_state = 'queued';
            CREATE INDEX IF NOT EXISTS idx_messages_future_scheduled_queued
                ON messages(session_id, scheduled_at)
                WHERE invoked_at IS NULL
                  AND local_id IS NOT NULL
                  AND scheduled_at IS NOT NULL
                  AND delivery_state = 'queued';
            ${MESSAGES_UNINVOKED_LOCAL_INDEX_SQL};

            CREATE TABLE IF NOT EXISTS message_epochs (
                session_id TEXT PRIMARY KEY,
                epoch INTEGER NOT NULL DEFAULT 0,
                FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
            );

            ${STORE_MAINTENANCE_TABLE_SQL}

            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                platform TEXT NOT NULL,
                platform_user_id TEXT NOT NULL,
                namespace TEXT NOT NULL DEFAULT 'default',
                created_at INTEGER NOT NULL,
                UNIQUE(platform, platform_user_id)
            );
            CREATE INDEX IF NOT EXISTS idx_users_platform ON users(platform);
            CREATE INDEX IF NOT EXISTS idx_users_platform_namespace ON users(platform, namespace);

            CREATE TABLE IF NOT EXISTS push_subscriptions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                namespace TEXT NOT NULL,
                endpoint TEXT NOT NULL,
                p256dh TEXT NOT NULL,
                auth TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                UNIQUE(namespace, endpoint)
            );
            CREATE INDEX IF NOT EXISTS idx_push_subscriptions_namespace ON push_subscriptions(namespace);

            CREATE TABLE IF NOT EXISTS fcm_devices (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                namespace TEXT NOT NULL,
                token TEXT NOT NULL,
                platform TEXT NOT NULL,
                device_id TEXT NOT NULL,
                push_key TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                UNIQUE(namespace, device_id, platform)
            );
            CREATE INDEX IF NOT EXISTS idx_fcm_devices_namespace ON fcm_devices(namespace);
            CREATE INDEX IF NOT EXISTS idx_fcm_devices_token ON fcm_devices(token);

            CREATE TABLE IF NOT EXISTS session_scratchlist (
                session_id TEXT NOT NULL,
                entry_id TEXT NOT NULL,
                text TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                attachments TEXT DEFAULT NULL,
                PRIMARY KEY (session_id, entry_id),
                FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_session_scratchlist_session_created
                ON session_scratchlist(session_id, created_at DESC);

            CREATE TABLE IF NOT EXISTS session_jobs (
                session_id TEXT NOT NULL,
                job_key TEXT NOT NULL,
                label TEXT NOT NULL,
                status TEXT NOT NULL,
                done REAL,
                total REAL,
                remaining REAL,
                unit TEXT,
                detail TEXT,
                run_id TEXT,
                wake_on_terminal INTEGER NOT NULL DEFAULT 0,
                wake_prompt TEXT,
                wake_emitted_run_id TEXT,
                heartbeat_at INTEGER NOT NULL,
                started_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (session_id, job_key),
                FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_session_jobs_session_status_updated
                ON session_jobs(session_id, status, updated_at DESC);
            CREATE INDEX IF NOT EXISTS idx_session_jobs_status_heartbeat
                ON session_jobs(status, heartbeat_at);

            ${SESSION_TASKS_TABLE_SQL}
            ${SESSION_TASK_RUNS_TABLE_SQL}

            ${BOTS_TABLE_SQL}

            ${SESSION_RECEIPTS_TABLE_SQL}

            CREATE TABLE IF NOT EXISTS session_redirects (
                old_id TEXT PRIMARY KEY,
                new_id TEXT NOT NULL,
                namespace TEXT NOT NULL,
                created_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_session_redirects_namespace_new
                ON session_redirects(namespace, new_id);

            ${PASSKEY_CREDENTIALS_TABLE_SQL}

            CREATE TABLE IF NOT EXISTS usage_events (
                session_id TEXT NOT NULL,
                source_key TEXT NOT NULL,
                source_seq INTEGER NOT NULL,
                created_at INTEGER NOT NULL,
                agent TEXT NOT NULL,
                model TEXT,
                kind TEXT NOT NULL CHECK (kind IN ('delta', 'cumulative')),
                input_tokens INTEGER NOT NULL DEFAULT 0,
                output_tokens INTEGER NOT NULL DEFAULT 0,
                cache_read_tokens INTEGER NOT NULL DEFAULT 0,
                cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
                last_input_tokens INTEGER,
                last_output_tokens INTEGER,
                last_cache_read_tokens INTEGER,
                last_cache_creation_tokens INTEGER,
                PRIMARY KEY (session_id, source_key),
                FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_usage_events_session_created
                ON usage_events(session_id, created_at, source_seq);
            CREATE INDEX IF NOT EXISTS idx_usage_events_created
                ON usage_events(created_at);

            CREATE TABLE IF NOT EXISTS usage_scan_state (
                session_id TEXT PRIMARY KEY,
                message_epoch INTEGER NOT NULL DEFAULT 0,
                last_seq INTEGER NOT NULL DEFAULT 0,
                parser_version INTEGER NOT NULL DEFAULT 2,
                FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS events (
                id TEXT PRIMARY KEY,
                ts INTEGER NOT NULL,
                source_kind TEXT NOT NULL,
                source_ref TEXT NOT NULL,
                sink_kind TEXT,
                sink_ref TEXT,
                event_type TEXT NOT NULL,
                summary TEXT,
                payload_json TEXT,
                artifact_refs TEXT NOT NULL DEFAULT '[]',
                tags TEXT NOT NULL DEFAULT '[]',
                related_session_id TEXT,
                related_event_id TEXT,
                provenance TEXT,
                idempotency_key TEXT,
                dedupe_key TEXT,
                confidence REAL,
                severity TEXT,
                expires_at INTEGER,
                namespace TEXT NOT NULL,
                principal_json TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_events_namespace_ts
                ON events(namespace, ts DESC);
            CREATE INDEX IF NOT EXISTS idx_events_namespace_related_session
                ON events(namespace, related_session_id, ts DESC);
            CREATE INDEX IF NOT EXISTS idx_events_namespace_expires
                ON events(namespace, expires_at);
            CREATE UNIQUE INDEX IF NOT EXISTS idx_events_namespace_idempotency
                ON events(namespace, idempotency_key)
                WHERE idempotency_key IS NOT NULL;

            CREATE TABLE IF NOT EXISTS event_links (
                id TEXT PRIMARY KEY,
                from_event_id TEXT NOT NULL,
                to_event_id TEXT NOT NULL,
                relation_type TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                metadata_json TEXT,
                namespace TEXT NOT NULL,
                FOREIGN KEY (from_event_id) REFERENCES events(id) ON DELETE CASCADE,
                FOREIGN KEY (to_event_id) REFERENCES events(id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_event_links_namespace_from
                ON event_links(namespace, from_event_id);
            CREATE INDEX IF NOT EXISTS idx_event_links_namespace_to
                ON event_links(namespace, to_event_id);

            CREATE TABLE IF NOT EXISTS session_turns (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL,
                namespace TEXT NOT NULL,
                started_at INTEGER NOT NULL,
                ended_at INTEGER,
                end_reason TEXT,
                started_by TEXT NOT NULL,
                recover_until INTEGER,
                FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_session_turns_namespace_started
                ON session_turns(namespace, started_at);
            CREATE INDEX IF NOT EXISTS idx_session_turns_session_started
                ON session_turns(session_id, started_at);
            CREATE UNIQUE INDEX IF NOT EXISTS idx_session_turns_one_open
                ON session_turns(session_id)
                WHERE ended_at IS NULL;
        `)
        createMessageContentSearchTable(this.db)
        // Telemetry table family (v39): same DDL as the step migration —
        // fresh databases get it at creation, upgraded ones via the ladder.
        this.db.exec(TELEMETRY_TABLES_SQL)
    }

    private migrateLegacySchemaIfNeeded(): void {
        const columns = this.getMachineColumnNames()
        if (columns.size === 0) {
            return
        }

        const hasDaemon = columns.has('daemon_state') || columns.has('daemon_state_version')
        const hasRunner = columns.has('runner_state') || columns.has('runner_state_version')

        if (hasDaemon && hasRunner) {
            throw new Error('SQLite schema has both daemon_state and runner_state columns in machines; manual cleanup required.')
        }

        if (hasDaemon && !hasRunner) {
            this.migrateFromV1ToV2()
        }
    }

    private migrateFromV1ToV2(legacy: boolean = false): void {
        const columns = this.getMachineColumnNames()
        if (columns.size === 0) {
            // In the legacy branch the table may not exist yet — createSchema
            // will build the up-to-date one.  When invoked from the regular
            // upgrade path (user_version >= 1), missing the machines table is
            // still an error.
            if (legacy) return
            throw new Error('SQLite schema missing machines table for v1 to v2 migration.')
        }

        const hasDaemon = columns.has('daemon_state') && columns.has('daemon_state_version')
        const hasRunner = columns.has('runner_state') && columns.has('runner_state_version')

        if (hasRunner && !hasDaemon) {
            return
        }

        if (!hasDaemon) {
            if (legacy) return
            throw new Error('SQLite schema missing daemon_state columns for v1 to v2 migration.')
        }

        try {
            this.db.exec('BEGIN')
            this.db.exec('ALTER TABLE machines RENAME COLUMN daemon_state TO runner_state')
            this.db.exec('ALTER TABLE machines RENAME COLUMN daemon_state_version TO runner_state_version')
            this.db.exec('COMMIT')
            return
        } catch (error) {
            this.db.exec('ROLLBACK')
        }

        try {
            this.db.exec('BEGIN')
            this.db.exec(`
                CREATE TABLE machines_new (
                    id TEXT PRIMARY KEY,
                    namespace TEXT NOT NULL DEFAULT 'default',
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL,
                    metadata TEXT,
                    metadata_version INTEGER DEFAULT 1,
                    runner_state TEXT,
                    runner_state_version INTEGER DEFAULT 1,
                    active INTEGER DEFAULT 0,
                    active_at INTEGER,
                    seq INTEGER DEFAULT 0
                );
            `)
            this.db.exec(`
                INSERT INTO machines_new (
                    id, namespace, created_at, updated_at,
                    metadata, metadata_version,
                    runner_state, runner_state_version,
                    active, active_at, seq
                )
                SELECT id, namespace, created_at, updated_at,
                       metadata, metadata_version,
                       daemon_state, daemon_state_version,
                       active, active_at, seq
                FROM machines;
            `)
            this.db.exec('DROP TABLE machines')
            this.db.exec('ALTER TABLE machines_new RENAME TO machines')
            this.db.exec('CREATE INDEX IF NOT EXISTS idx_machines_namespace ON machines(namespace)')
            this.db.exec('COMMIT')
        } catch (error) {
            this.db.exec('ROLLBACK')
            const message = error instanceof Error ? error.message : String(error)
            throw new Error(`SQLite schema migration v1->v2 failed: ${message}`)
        }
    }

    private migrateFromV2ToV3(): void {
        return
    }

    private migrateFromV3ToV4(): void {
        const columns = this.getSessionColumnNames()
        // When the legacy branch invokes the full step ladder, an upstream-only
        // DB may not have the sessions table yet — createSchema runs after the
        // ladder.  Skip ALTERs in that case; createSchema will build the table
        // with the up-to-date columns.
        if (columns.size === 0) return
        if (!columns.has('team_state')) {
            this.db.exec('ALTER TABLE sessions ADD COLUMN team_state TEXT')
        }
        if (!columns.has('team_state_updated_at')) {
            this.db.exec('ALTER TABLE sessions ADD COLUMN team_state_updated_at INTEGER')
        }
    }

    private migrateFromV4ToV5(): void {
        const columns = this.getSessionColumnNames()
        if (columns.size === 0) return
        if (!columns.has('model')) {
            this.db.exec('ALTER TABLE sessions ADD COLUMN model TEXT')
        }
    }

    private migrateFromV5ToV6(): void {
        const columns = this.getSessionColumnNames()
        if (columns.size === 0) return
        if (!columns.has('effort')) {
            this.db.exec('ALTER TABLE sessions ADD COLUMN effort TEXT')
        }
    }

    private migrateFromV6ToV7(): void {
        const columns = this.getSessionColumnNames()
        if (columns.size === 0) return
        if (!columns.has('model_reasoning_effort')) {
            this.db.exec('ALTER TABLE sessions ADD COLUMN model_reasoning_effort TEXT')
        }
    }

    private migrateFromV7ToV8(): void {
        const columns = this.getMessageColumnNames()
        if (columns.size === 0) {
            // No messages table yet — createSchema will build the up-to-date one.
            return
        }
        if (!columns.has('invoked_at')) {
            this.db.exec('ALTER TABLE messages ADD COLUMN invoked_at INTEGER')
        }
        // Idempotent (WHERE invoked_at IS NULL); safe to re-run if a previous attempt
        // crashed between ALTER and UPDATE before user_version was bumped.
        this.db.exec('UPDATE messages SET invoked_at = created_at WHERE invoked_at IS NULL')
        // Position index for byPosition pagination — idempotent via IF NOT EXISTS.
        this.db.exec(`
            CREATE INDEX IF NOT EXISTS idx_messages_session_position
                ON messages(session_id, COALESCE(invoked_at, created_at) DESC, seq DESC)
        `)
    }

    private migrateFromV8ToV9(): void {
        const columns = this.getMessageColumnNames()
        if (columns.size === 0) {
            // No messages table yet — createSchema will build the up-to-date one.
            return
        }
        if (!columns.has('scheduled_at')) {
            this.db.exec('ALTER TABLE messages ADD COLUMN scheduled_at INTEGER')
        }
        // Partial index for efficient mature scheduled message lookup.
        // Idempotent via IF NOT EXISTS.
        this.db.exec(`
            CREATE INDEX IF NOT EXISTS idx_messages_scheduled_pending
                ON messages(scheduled_at)
                WHERE scheduled_at IS NOT NULL AND invoked_at IS NULL
        `)
    }

    private migrateFromV9ToV10(): void {
        const columns = this.getSessionColumnNames()
        if (columns.size === 0) return
        if (!columns.has('service_tier')) {
            this.db.exec('ALTER TABLE sessions ADD COLUMN service_tier TEXT')
        }
    }

    private migrateFromV10ToV11(): void {
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS fcm_devices (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                namespace TEXT NOT NULL,
                token TEXT NOT NULL,
                platform TEXT NOT NULL,
                device_id TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                UNIQUE(namespace, device_id, platform)
            );
            CREATE INDEX IF NOT EXISTS idx_fcm_devices_namespace ON fcm_devices(namespace);
            CREATE INDEX IF NOT EXISTS idx_fcm_devices_token ON fcm_devices(token);
        `)
    }

    /**
     * tiann/hapi#893 (scratchlist v2): introduce the per-session
     * `session_scratchlist` typed table. Upstream main took V10→V11 for
     * `fcm_devices`; scratchlist is V11→V12.
     *
     * Idempotent via `CREATE TABLE IF NOT EXISTS` + `CREATE INDEX IF NOT
     * EXISTS`. Cascade-delete from `sessions(id)` handles delete-session
     * cleanup. No data backfill: the web client's first-run migration
     * pushes any existing `localStorage` entries up via REST.
     *
     * Rollback: `DROP TABLE session_scratchlist; PRAGMA user_version = 11;`
     */
    private migrateFromV11ToV12(): void {
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS session_scratchlist (
                session_id TEXT NOT NULL,
                entry_id TEXT NOT NULL,
                text TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (session_id, entry_id),
                FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_session_scratchlist_session_created
                ON session_scratchlist(session_id, created_at DESC);
        `)
    }

    private migrateFromV12ToV13(): void {
        // Two development branches previously used schema v12 for different
        // tables. Reconcile both shapes before advancing the version.
        this.migrateFromV11ToV12()
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS message_epochs (
                session_id TEXT PRIMARY KEY,
                epoch INTEGER NOT NULL DEFAULT 0,
                FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
            )
        `)
    }

    private migrateFromV13ToV14(): void {
        // Repair v13 databases produced before the divergent v12 migrations
        // were reconciled. Both underlying migrations are idempotent.
        this.migrateFromV12ToV13()
    }

    /**
     * tiann/hapi#921 (scratchlist v2.2): attachment metadata JSON column.
     * Bytes live on hub filesystem under BERRY_HOME/scratchlist-attachments/.
     * Upstream ladder: V11→V12 = session_scratchlist (#896); V12–V14 =
     * message_epochs reconciliation; this step is V14→V15 for attachments.
     *
     * Rollback: `ALTER TABLE session_scratchlist DROP COLUMN attachments` is
     * unsupported on older SQLite; rebuild DB or leave column unused.
     */
    private migrateFromV14ToV15(): void {
        const columns = this.db.prepare('PRAGMA table_info(session_scratchlist)').all() as Array<{ name: string }>
        if (!columns.some((col) => col.name === 'attachments')) {
            this.db.exec(`ALTER TABLE session_scratchlist ADD COLUMN attachments TEXT DEFAULT NULL`)
        }
    }

    /**
     * V16 has no DDL change: messages.content may now hold zstd-compressed
     * BLOBs alongside legacy plaintext JSON TEXT (see contentCodec.ts). The
     * version bump exists so an older hub build refuses to open the DB with a
     * schema-mismatch error instead of silently rendering every compressed
     * message as null.
     */
    private migrateFromV15ToV16(): void {}

    private migrateFromV16ToV17(): void {
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS usage_events (
                session_id TEXT NOT NULL,
                source_key TEXT NOT NULL,
                source_seq INTEGER NOT NULL,
                created_at INTEGER NOT NULL,
                agent TEXT NOT NULL,
                model TEXT,
                kind TEXT NOT NULL CHECK (kind IN ('delta', 'cumulative')),
                input_tokens INTEGER NOT NULL DEFAULT 0,
                output_tokens INTEGER NOT NULL DEFAULT 0,
                cache_read_tokens INTEGER NOT NULL DEFAULT 0,
                cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (session_id, source_key),
                FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_usage_events_session_created
                ON usage_events(session_id, created_at, source_seq);
            CREATE INDEX IF NOT EXISTS idx_usage_events_created
                ON usage_events(created_at);
        `)
    }

    private migrateFromV17ToV18(): void {
        // Usage events are a rebuildable index; v18 changes their source key
        // and baseline semantics, so stale rows must not be mixed with new ones.
        const columns = new Set(
            (this.db.prepare('PRAGMA table_info(usage_events)').all() as Array<{ name: string }>)
                .map((column) => column.name)
        )
        for (const name of [
            'last_input_tokens',
            'last_output_tokens',
            'last_cache_read_tokens',
            'last_cache_creation_tokens'
        ]) {
            if (!columns.has(name)) {
                this.db.exec(`ALTER TABLE usage_events ADD COLUMN ${name} INTEGER`)
            }
        }
        this.db.exec('DELETE FROM usage_events')
    }

    private migrateFromV18ToV19(): void {
        // Cumulative event keys are stable in v19, so repeated transcript
        // imports collapse to one snapshot. Rebuild the derived index once.
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS usage_scan_state (
                session_id TEXT PRIMARY KEY,
                message_epoch INTEGER NOT NULL DEFAULT 0,
                last_seq INTEGER NOT NULL DEFAULT 0,
                parser_version INTEGER NOT NULL DEFAULT 2,
                FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
            );
            DELETE FROM usage_events;
            DELETE FROM usage_scan_state;
        `)
    }

    private migrateFromV19ToV20(): void {
        // tiann/hapi#1359 stamps a stable session-model fallback onto usage
        // events that predate model attribution. That only helps events
        // indexed after the upgrade, so clear the scan state once to force
        // usageService's lazy re-index to re-derive every event. The events
        // table is left alone: the re-index replaces each session's rows and
        // reuses any previously indexed explicit models.
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS usage_scan_state (
                session_id TEXT PRIMARY KEY,
                message_epoch INTEGER NOT NULL DEFAULT 0,
                last_seq INTEGER NOT NULL DEFAULT 0,
                parser_version INTEGER NOT NULL DEFAULT 2,
                FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
            );
            DELETE FROM usage_scan_state;
        `)
    }

    private migrateFromV20ToV21(): void {
        // Usage events and scan cursors are a derived index. v21 moves cache
        // normalization to parse time, so every row must be rebuilt under the
        // same inclusive-input invariant rather than mixing old and new rows.
        this.db.exec(`
            DELETE FROM usage_events;
            DELETE FROM usage_scan_state;
        `)
    }

    private migrateFromV21ToV22(): void {
        // Upstream #1115 dual-pin columns.
        const columns = this.getSessionColumnNames()
        if (columns.size === 0) return
        if (!columns.has('pinned')) {
            this.db.exec('ALTER TABLE sessions ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0')
        }
        if (!columns.has('global_pinned')) {
            this.db.exec('ALTER TABLE sessions ADD COLUMN global_pinned INTEGER NOT NULL DEFAULT 0')
        }
    }

    /** v23→v24: add the iOS push envelope key. */
    private migrateFromV23ToV24(): void {
        const fcmColumns = this.db.prepare('PRAGMA table_info(fcm_devices)').all() as Array<{ name: string }>
        if (fcmColumns.length > 0 && !fcmColumns.some((column) => column.name === 'push_key')) {
            this.db.exec('ALTER TABLE fcm_devices ADD COLUMN push_key TEXT')
        }
    }

    /** v24→v25: add durable unknown-delivery state for steers. */
    private migrateFromV24ToV25(): void {
        const messageColumns = this.getMessageColumnNames()
        if (messageColumns.size > 0 && !messageColumns.has('delivery_state')) {
            this.db.exec("ALTER TABLE messages ADD COLUMN delivery_state TEXT NOT NULL DEFAULT 'queued'")
        }
    }

    /** v25→v26: make empty immediate-queue heartbeat replay an indexed lookup. */
    private migrateFromV25ToV26(): void {
        this.db.exec(`
            CREATE INDEX IF NOT EXISTS idx_messages_immediate_queued
                ON messages(session_id, seq)
                WHERE invoked_at IS NULL
                  AND local_id IS NOT NULL
                  AND scheduled_at IS NULL
                  AND delivery_state = 'queued';
        `)
    }

    /**
     * v26→v27: make the session-list future-scheduled lookups indexed and
     * initialize the derived message-content search tables.
     * GET /api/sessions runs countFutureScheduledBySessionIds and
     * minFutureScheduledAtBySessionIds over every session id in the namespace.
     * Neither the (session_id, seq) indexes nor idx_messages_scheduled_pending
     * match the full predicate set, so SQLite falls back to probing
     * idx_messages_local_id — one pass over every local message per call
     * (O(all local messages), twice per session-list refresh) even though the
     * matching set is almost always empty. This partial index covers every
     * constant predicate and exposes (session_id, scheduled_at), so both
     * queries become a near-empty index range scan.
     */
    private migrateFromV26ToV27(): void {
        this.db.exec(`
            CREATE INDEX IF NOT EXISTS idx_messages_future_scheduled_queued
                ON messages(session_id, scheduled_at)
                WHERE invoked_at IS NULL
                  AND local_id IS NOT NULL
                  AND scheduled_at IS NOT NULL
                  AND delivery_state = 'queued';
        `)
        createMessageContentSearchTable(this.db)
        if (this.getMessageColumnNames().size === 0) return
        this.rebuildMessageContentSearchIndex()
    }

    /**
     * v27→v28: index the uninvoked-local-message lookup (PR #2342).
     * getUninvokedLocalMessages (messages.ts) runs
     * `WHERE session_id = ? AND invoked_at IS NULL AND local_id IS NOT NULL
     * [AND delivery_state = 'queued'] ORDER BY seq ASC` on every latest-page
     * sync read and queued-message replay. The narrower immediate/future
     * scheduled indexes cannot serve it (their predicates add scheduled_at /
     * delivery_state terms the query does not imply), so SQLite fell back to
     * probing idx_messages_local_id — one pass over every local message of
     * the session. This partial index covers the shared predicate prefix and
     * exposes (session_id, seq), turning both variants into a near-empty
     * index range scan.
     */
    private migrateFromV27ToV28(): void {
        if (this.getMessageColumnNames().size === 0) return
        this.db.exec(MESSAGES_UNINVOKED_LOCAL_INDEX_SQL)
    }

    /**
     * v28→v29: durable marker table for one-time store maintenance jobs
     * (first user: textSnapshotBackfill.ts). Fork-ladder rung — upstream
     * migrations landing on later version numbers are renumbered onto this
     * fork's ladder when picked, exactly like v27→v28 before it.
     */
    private migrateFromV28ToV29(): void {
        this.db.exec(STORE_MAINTENANCE_TABLE_SQL)
    }

    /**
     * A2A Layer 1 / P1 (#1374) + P3 substrate: hub work-graph ledger tables.
     * Namespace + principal_json required on every events row.
     * Bumped as v22→v23 because upstream main already ships schema 22.
     */
    private migrateFromV22ToV23(): void {
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS events (
                id TEXT PRIMARY KEY,
                ts INTEGER NOT NULL,
                source_kind TEXT NOT NULL,
                source_ref TEXT NOT NULL,
                sink_kind TEXT,
                sink_ref TEXT,
                event_type TEXT NOT NULL,
                summary TEXT,
                payload_json TEXT,
                artifact_refs TEXT NOT NULL DEFAULT '[]',
                tags TEXT NOT NULL DEFAULT '[]',
                related_session_id TEXT,
                related_event_id TEXT,
                provenance TEXT,
                idempotency_key TEXT,
                dedupe_key TEXT,
                confidence REAL,
                severity TEXT,
                expires_at INTEGER,
                namespace TEXT NOT NULL,
                principal_json TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_events_namespace_ts
                ON events(namespace, ts DESC);
            CREATE INDEX IF NOT EXISTS idx_events_namespace_related_session
                ON events(namespace, related_session_id, ts DESC);
            CREATE INDEX IF NOT EXISTS idx_events_namespace_expires
                ON events(namespace, expires_at);
            CREATE UNIQUE INDEX IF NOT EXISTS idx_events_namespace_idempotency
                ON events(namespace, idempotency_key)
                WHERE idempotency_key IS NOT NULL;

            CREATE TABLE IF NOT EXISTS event_links (
                id TEXT PRIMARY KEY,
                from_event_id TEXT NOT NULL,
                to_event_id TEXT NOT NULL,
                relation_type TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                metadata_json TEXT,
                namespace TEXT NOT NULL,
                FOREIGN KEY (from_event_id) REFERENCES events(id) ON DELETE CASCADE,
                FOREIGN KEY (to_event_id) REFERENCES events(id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_event_links_namespace_from
                ON event_links(namespace, from_event_id);
            CREATE INDEX IF NOT EXISTS idx_event_links_namespace_to
                ON event_links(namespace, to_event_id);
        `)
    }

    /**
     * Combined v26→v29 fast path: future-scheduled index + FTS table init,
     * the fork-only uninvoked-local index, and store_maintenance.
     */
    private migrateFromV26ToV29(): void {
        this.migrateFromV26ToV27()
        this.migrateFromV27ToV28()
        this.migrateFromV28ToV29()
    }

    /**
     * v29→v30 (renumbered from upstream v27→v28): persist agent turns.
     * Also completes the derived message-content index lookup added after v27.
     */
    private migrateFromV29ToV30(): void {
        createMessageContentSearchTable(this.db)
        backfillMessageContentSearchLookup(this.db)
        if (this.getSessionColumnNames().size === 0) return
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS session_turns (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL,
                namespace TEXT NOT NULL,
                started_at INTEGER NOT NULL,
                ended_at INTEGER,
                end_reason TEXT,
                started_by TEXT NOT NULL,
                recover_until INTEGER,
                FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_session_turns_namespace_started
                ON session_turns(namespace, started_at);
            CREATE INDEX IF NOT EXISTS idx_session_turns_session_started
                ON session_turns(session_id, started_at);
            CREATE UNIQUE INDEX IF NOT EXISTS idx_session_turns_one_open
                ON session_turns(session_id)
                WHERE ended_at IS NULL;
        `)
    }

    /**
     * v30→v31 (renumbered from upstream v28→v29): last_user_message_at.
     * Also adds the indexed short-query n-gram table to the message-content
     * index.
     */
    private migrateFromV30ToV31(): void {
        createMessageContentSearchTable(this.db)
        backfillMessageContentSearchShortIndex(this.db)
        const columns = this.getSessionColumnNames()
        if (columns.size === 0 || columns.has('last_user_message_at')) return
        this.db.transaction(() => {
            this.db.exec('ALTER TABLE sessions ADD COLUMN last_user_message_at INTEGER')
            if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages'").get()) {
                backfillLastUserMessageAt(this.db)
            }
        })()
    }

    /** v31→v32 (renumbered from upstream v29→v30): add read-state revisions. */
    private migrateFromV31ToV32(): void {
        const columns = this.getSessionColumnNames()
        for (const name of ['content_revision', 'read_revision', 'read_state_version', 'manual_unread']) {
            if (columns.size > 0 && !columns.has(name)) {
                this.db.exec(`ALTER TABLE sessions ADD COLUMN ${name} INTEGER NOT NULL DEFAULT 0`)
            }
        }

        const messageColumns = this.getMessageColumnNames()
        if (messageColumns.size > 0 && !messageColumns.has('content_revision')) {
            this.db.exec('ALTER TABLE messages ADD COLUMN content_revision INTEGER NOT NULL DEFAULT 0')
        }
    }

    /**
     * v32→v33 (renumbered from upstream v30→v31): create and backfill the
     * message-content search index.
     */
    private migrateFromV32ToV33(): void {
        createMessageContentSearchTable(this.db)
        if (this.getMessageColumnNames().size > 0) this.rebuildMessageContentSearchIndex()
    }

    private rebuildMessageContentSearchIndex(): void {
        console.log('[Store] Rebuilding message search index...')
        rebuildMessageContentSearch(this.db)
    }

    private getSessionColumnNames(): Set<string> {
        const rows = this.db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>
        return new Set(rows.map((row) => row.name))
    }

    private getMachineColumnNames(): Set<string> {
        const rows = this.db.prepare('PRAGMA table_info(machines)').all() as Array<{ name: string }>
        return new Set(rows.map((row) => row.name))
    }

    private getMessageColumnNames(): Set<string> {
        const rows = this.db.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>
        return new Set(rows.map((row) => row.name))
    }

    /**
     * v33→v34 (renumbered from upstream v31→v32): #1404 session-attached
     * jobs. Also repairs session_turns + last_user_message_at — both ensures
     * are idempotent, so databases that already picked them up earlier on the
     * ladder are untouched.
     */
    private migrateFromV33ToV34(): void {
        this.migrateFromV29ToV30()
        this.migrateFromV30ToV31()
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS session_jobs (
                session_id TEXT NOT NULL,
                job_key TEXT NOT NULL,
                label TEXT NOT NULL,
                status TEXT NOT NULL,
                done REAL,
                total REAL,
                remaining REAL,
                unit TEXT,
                detail TEXT,
                wake_on_terminal INTEGER NOT NULL DEFAULT 0,
                wake_prompt TEXT,
                wake_emitted_run_id TEXT,
                heartbeat_at INTEGER NOT NULL,
                started_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (session_id, job_key),
                FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_session_jobs_session_status_updated
                ON session_jobs(session_id, status, updated_at DESC);
        `)
    }

    /**
     * v34→v35 (renumbered from upstream v32→v33): supervisor run generation —
     * CAS fence for key reuse (#1424). Also ensures message-content FTS and
     * the read-state columns for databases that resume from an intermediate
     * fork schema version.
     */
    private migrateFromV34ToV35(): void {
        this.migrateFromV31ToV32()
        this.migrateFromV32ToV33()
        const cols = this.db.prepare('PRAGMA table_info(session_jobs)').all() as Array<{ name: string }>
        if (cols.length > 0 && !cols.some((c) => c.name === 'run_id')) {
            this.db.exec('ALTER TABLE session_jobs ADD COLUMN run_id TEXT')
        }
    }

    /**
     * v35→v36 (renumbered from upstream v33→v34): tiann/hapi#1489 — opt-in
     * terminal wake + one-shot claim marker.
     */
    private migrateFromV35ToV36(): void {
        const cols = this.db.prepare('PRAGMA table_info(session_jobs)').all() as Array<{ name: string }>
        const names = new Set(cols.map((c) => c.name))
        if (!names.has('wake_on_terminal')) {
            this.db.exec('ALTER TABLE session_jobs ADD COLUMN wake_on_terminal INTEGER NOT NULL DEFAULT 0')
        }
        if (!names.has('wake_prompt')) {
            this.db.exec('ALTER TABLE session_jobs ADD COLUMN wake_prompt TEXT')
        }
        if (!names.has('wake_emitted_run_id')) {
            this.db.exec('ALTER TABLE session_jobs ADD COLUMN wake_emitted_run_id TEXT')
        }
    }

    /**
     * v36→v37 (renumbered from upstream v34→v35): durable redirects from
     * merged-away session ids to the surviving row, so links and peer
     * references to a merged session keep resolving.
     */
    /** v37→v38: upstream WebAuthn passkey_credentials (renumbered from upstream v35→v36). */
    private migrateFromV37ToV38(): void {
        this.db.exec(PASSKEY_CREDENTIALS_TABLE_SQL)
    }

    /** v39: telemetry six-table family (generic events + narrow perf tables). */
    private migrateFromV38ToV39(): void {
        this.db.exec(TELEMETRY_TABLES_SQL)
    }

    /**
     * v39→v40: session_tasks — hub-scheduled repeat/queue prompts that send
     * into a session unattended. Idempotent (`IF NOT EXISTS`).
     * Rollback: `DROP TABLE session_tasks; PRAGMA user_version = 39;`
     */
    private migrateFromV39ToV40(): void {
        this.db.exec(SESSION_TASKS_TABLE_SQL)
    }

    /**
     * v41→v42: bots (the home chat of each is one session), their item ledger
     * with its event log, and session receipts (the hub's promise to post a
     * worker's reply back into the session that messaged it). Idempotent.
     * Rollback: `DROP TABLE session_receipts; DROP TABLE bot_item_events;
     * DROP TABLE bot_items; DROP TABLE bots; PRAGMA user_version = 41;`
     */
    private migrateFromV41ToV42(): void {
        this.db.exec(BOTS_TABLE_SQL)
        this.db.exec(SESSION_RECEIPTS_TABLE_SQL)
    }

    private migrateFromV36ToV37(): void {
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS session_redirects (
                old_id TEXT PRIMARY KEY,
                new_id TEXT NOT NULL,
                namespace TEXT NOT NULL,
                created_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_session_redirects_namespace_new
                ON session_redirects(namespace, new_id);
        `)
    }

    /**
     * v40→v41: `start_at` on session_tasks (a task that has not run yet keeps
     * its first-run time across a pause) and `session_task_runs`, the history
     * of what the tasks did. A database that got the table from the v39→v40
     * step of this build already carries the column. Rows written before the
     * column exist are dated from their planned first run when they have not
     * run yet (phase 1 kept it in `next_run_at`), and from their creation
     * once they have. Idempotent.
     * Rollback: `DROP TABLE session_task_runs; ALTER TABLE session_tasks DROP COLUMN start_at; PRAGMA user_version = 40;`
     */
    private migrateFromV40ToV41(): void {
        const columns = this.db.prepare('PRAGMA table_info(session_tasks)').all() as Array<{ name: string }>
        if (!columns.some((col) => col.name === 'start_at')) {
            this.db.exec(`
                ALTER TABLE session_tasks ADD COLUMN start_at INTEGER NOT NULL DEFAULT 0;
                UPDATE session_tasks
                SET start_at = CASE WHEN run_count = 0 AND next_run_at IS NOT NULL THEN next_run_at ELSE created_at END;
            `)
        }
        this.db.exec(SESSION_TASK_RUNS_TABLE_SQL)
    }

    /**
     * Delivery ownership and abandoned rows (2026-12-17).
     *
     * `messages.owner_epoch` names the agent process that took a row for delivery; `session_tasks.pending_since` dates a
     * prompt a task is waiting on; `session_epochs` remembers which process serves a session and when it started. An
     * additive repair rather than a version step on purpose: a schema version is a door the previous build cannot open,
     * and these are columns and one table, not a new shape.
     */
    private ensureDeliveryOwnership(): void {
        const sessionColumns = this.db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>
        if (sessionColumns.length > 0 && !sessionColumns.some((col) => col.name === 'pruned_before_seq')) {
            this.db.exec('ALTER TABLE sessions ADD COLUMN pruned_before_seq INTEGER')
        }
        const messageColumns = this.getMessageColumnNames()
        if (messageColumns.size > 0 && !messageColumns.has('owner_epoch')) {
            this.db.exec('ALTER TABLE messages ADD COLUMN owner_epoch TEXT')
        }
        const taskColumns = this.db.prepare('PRAGMA table_info(session_tasks)').all() as Array<{ name: string }>
        const addTaskColumn = (name: string, ddl: string) => {
            if (taskColumns.length > 0 && !taskColumns.some((col) => col.name === name)) {
                this.db.exec(`ALTER TABLE session_tasks ADD COLUMN ${name} ${ddl}`)
            }
        }
        addTaskColumn('pending_since', 'INTEGER')
        // What a task is waiting for and when that wait ends — written by whoever creates the wait, cleared by whoever
        // ends it, so six kinds of wait cannot each invent a shape for the screen.
        addTaskColumn('waiting_reason', 'TEXT')
        addTaskColumn('deadline_at', 'INTEGER')
        // The session the pending prompt actually landed in. A `/clear` redirects the insert to another session, and a
        // task whose prompt went elsewhere could never match its own row — its wait was unreachable for the clock
        // (2026-12-17 review).
        addTaskColumn('pending_session_id', 'TEXT')
        // Rows written before `pending_since` existed still wait: without a start they were excluded from the clock for
        // good. `last_run_at` is the send that created the pending marker. The column list above is a snapshot taken
        // *before* the ALTERs, so this must not consult it — checking the snapshot skipped the repair on the very open
        // that added the column (2026-12-18 review).
        const hasPendingSince = (this.db.prepare('PRAGMA table_info(session_tasks)').all() as Array<{ name: string }>)
            .some((col) => col.name === 'pending_since')
        if (hasPendingSince) {
            // Only rows that need it, and only where a write is possible. A read-only connection leaves the repair to the
            // writer, but any other failure must be said out loud instead of silently leaving rows outside the clock.
            try {
                const stale = this.db
                    .prepare('SELECT 1 FROM session_tasks WHERE pending_local_id IS NOT NULL AND pending_since IS NULL LIMIT 1')
                    .get()
                if (stale) {
                    this.db.exec(`UPDATE session_tasks
                                  SET pending_since = COALESCE(last_run_at, updated_at, created_at)
                                  WHERE pending_local_id IS NOT NULL AND pending_since IS NULL`)
                }
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error)
                if (!/readonly|read-only|SQLITE_READONLY/i.test(message)) {
                    console.warn(`[store] pending_since backfill failed: ${message}`)
                }
            }
        }
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS session_epochs (
                session_id TEXT PRIMARY KEY,
                namespace TEXT NOT NULL,
                epoch TEXT NOT NULL,
                pid INTEGER,
                start_marker TEXT,
                started_at INTEGER NOT NULL,
                seen_at INTEGER NOT NULL
            )
        `)
        // Added to the table rather than written into the CREATE above: the table may be there from the build before.
        // Each has a default the build before never reads and a rollback cannot trip on (`recordSessionEpoch` says what
        // they mean). `journaled` starts at "unknown" for rows that were written before this column existed: whether
        // those processes kept records was never asked of them.
        const epochColumns = this.db.prepare('PRAGMA table_info(session_epochs)').all() as Array<{ name: string }>
        const addEpochColumn = (name: string, ddl: string) => {
            if (!epochColumns.some((col) => col.name === name)) {
                this.db.exec(`ALTER TABLE session_epochs ADD COLUMN ${name} ${ddl}`)
            }
        }
        addEpochColumn('journaled', 'INTEGER NOT NULL DEFAULT -1')
        addEpochColumn('inherited_settle_at', 'INTEGER NOT NULL DEFAULT 0')
        addEpochColumn('unjournaled_since', 'INTEGER NOT NULL DEFAULT 0')
    }

    private ensureUsageScanParserVersion(): void {
        const columns = this.db.prepare('PRAGMA table_info(usage_scan_state)').all() as Array<{ name: string }>
        if (columns.length === 0) return
        if (!columns.some((col) => col.name === 'parser_version')) {
            this.db.exec('ALTER TABLE usage_scan_state ADD COLUMN parser_version INTEGER NOT NULL DEFAULT 2')
            this.db.exec('DELETE FROM usage_scan_state')
        }
    }

    /**
     * The sweep of stale job meters reads `WHERE status = 'running' AND heartbeat_at < ?`,
     * which the table's one index (`session_id, status, updated_at`) cannot serve: every
     * minute would be a full scan of a table that only ever grows (one row per `berry-bot job
     * run`). The index is added here rather than in a versioned migration on purpose —
     * a schema version is a door the build before this one cannot open, and an index is
     * not: a rollback has to start on the database the newer build left behind.
     */
    private ensureSessionJobSweepIndex(): void {
        const columns = this.db.prepare('PRAGMA table_info(session_jobs)').all() as Array<{ name: string }>
        if (columns.length === 0) return
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_session_jobs_status_heartbeat ON session_jobs(status, heartbeat_at)')
    }

    /**
     * Expression index for the send-time timeline position (0.2.83): the position key moved from
     * `COALESCE(invoked_at, created_at)` to `MAX(created_at, scheduled_at)`-style send time, so the old
     * expression index no longer serves the pagination ORDER BY. Added on the fast path like the
     * other ensure* indexes — a rollback build keeps its own index and still opens this database.
     */
    private ensureSendTimePositionIndex(): void {
        const columns = this.getMessagesColumnSet()
        if (columns.size === 0) return
        if (!columns.has('scheduled_at') || !columns.has('created_at')) return
        this.db.exec(`
            CREATE INDEX IF NOT EXISTS idx_messages_session_send_time_position
                ON messages(session_id, (${MESSAGE_POSITION_SQL}) DESC, seq DESC)
        `)
    }

    private getMessagesColumnSet(): Set<string> {
        const rows = this.db.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>
        return new Set(rows.map((row) => row.name))
    }

    private getUserVersion(): number {
        const row = this.db.prepare('PRAGMA user_version').get() as { user_version: number } | undefined
        return row?.user_version ?? 0
    }

    private setUserVersion(version: number): void {
        this.db.exec(`PRAGMA user_version = ${version}`)
    }

    private hasAnyUserTables(): boolean {
        const row = this.db.prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1"
        ).get() as { name?: string } | undefined
        return Boolean(row?.name)
    }

    private assertRequiredTablesPresent(): void {
        const placeholders = REQUIRED_TABLES.map(() => '?').join(', ')
        const rows = this.db.prepare(
            `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${placeholders})`
        ).all(...REQUIRED_TABLES) as Array<{ name: string }>
        const existing = new Set(rows.map((row) => row.name))
        const missing = REQUIRED_TABLES.filter((table) => !existing.has(table))

        if (missing.length > 0) {
            throw new Error(
                `SQLite schema is missing required tables (${missing.join(', ')}). ` +
                'Back up and rebuild the database, or run an offline migration to the expected schema version.'
            )
        }
    }

    private buildSchemaMismatchError(currentVersion: number): Error {
        const location = (this._dbPath === ':memory:' || this._dbPath.startsWith('file::memory:'))
            ? 'in-memory database'
            : this._dbPath
        return new Error(
            `SQLite schema version mismatch for ${location}. ` +
            `Expected ${SCHEMA_VERSION}, found ${currentVersion}. ` +
            'This build does not run compatibility migrations. ' +
            'Back up and rebuild the database, or run an offline migration to the expected schema version.'
        )
    }
}
