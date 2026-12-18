import { Database } from 'bun:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { openWithPatience } from './databaseOpen'

export type RecoveryStatus = import('@berry/protocol/apiTypes').MachineRecoveryStatus
export type RecoveryCause = 'startup' | 'disconnect' | 'interrupted_restart' | 'upgrade' | 'runner_restart' | 'reconnect'
export type RecoveryItem = {
    planId: string
    machineId: string
    sessionId: string
    status: RecoveryStatus
    reason: string
    attempts: number
    nextCheckAt: number | null
    deadlineAt: number
    updatedAt: number
    actionId: string
    generation: number
    intentVersion: number
}
export type RecoveryTarget = {
    namespace: string
    machineId: string
    sessionId: string
    identity: string
    originalRun: number | null
    blocker: string | null
    runnerStartedAt: number | null
}
export type RecoveryRow = RecoveryItem & RecoveryTarget & { action?: string; evidenceRef?: string | null; cause: RecoveryCause; targetBuild: string | null; createdAt: number }

/** Terminal retention only, aligned with the command ledger's clock. */
export const RECOVERY_HISTORY_TTL_MS = 7 * 24 * 60 * 60_000
/** How many records between opportunistic prunes of superseded history. */
const AUTO_PRUNE_EVERY = 64

// Separate connection to the same WAL. No changes to Store's schema version;
// a previous Core can ignore both tables. All timestamps are Core time.
export class RecoveryStore {
    private readonly db: Database

    private readonly stopDir: string | null

    constructor(path: string) {
        this.stopDir = path === ':memory:' || !path ? null : `${path}.recovery-stops`
        // The hub may be starting while a maintenance job still holds the file.
        // A start that dies here would take the whole hub down for a side table,
        // so the open waits for the lock the way the main store does — briefly:
        // the CLI entry already waited for writability before this.
        this.db = openWithPatience(
            () => new Database(path, { create: true, readwrite: true, strict: true }),
            db => this.prepare(db)
        )
    }

    private prepare(db: Database): void {
        db.exec(`PRAGMA busy_timeout = 250;
            CREATE TABLE IF NOT EXISTS recovery_active (
                namespace TEXT NOT NULL, sessionId TEXT NOT NULL, machineId TEXT NOT NULL,
                identity TEXT NOT NULL, originalRun INTEGER, blocker TEXT, runnerStartedAt INTEGER,
                PRIMARY KEY(namespace,sessionId)
            );
            CREATE TABLE IF NOT EXISTS recovery_plan (
                planId TEXT PRIMARY KEY, namespace TEXT NOT NULL, machineId TEXT NOT NULL,
                cause TEXT NOT NULL, createdAt INTEGER NOT NULL, targetBuild TEXT,
                batch TEXT NOT NULL, rollbackRef TEXT, phase TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS recovery_item (
                planId TEXT NOT NULL REFERENCES recovery_plan(planId), namespace TEXT NOT NULL,
                machineId TEXT NOT NULL, sessionId TEXT NOT NULL, identity TEXT NOT NULL,
                originalRun INTEGER, blocker TEXT, runnerStartedAt INTEGER, intentVersion INTEGER NOT NULL,
                actionId TEXT NOT NULL UNIQUE, generation INTEGER NOT NULL DEFAULT 0,
                action TEXT NOT NULL DEFAULT 'verify', evidenceRef TEXT, status TEXT NOT NULL,
                reason TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, nextCheckAt INTEGER,
                deadlineAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, current INTEGER NOT NULL DEFAULT 1,
                PRIMARY KEY(planId, sessionId)
            );
            CREATE UNIQUE INDEX IF NOT EXISTS recovery_current ON recovery_item(namespace,sessionId) WHERE current=1;
            CREATE INDEX IF NOT EXISTS recovery_versions ON recovery_item(namespace,sessionId,intentVersion);
            CREATE INDEX IF NOT EXISTS recovery_due ON recovery_item(nextCheckAt) WHERE nextCheckAt IS NOT NULL;
            CREATE INDEX IF NOT EXISTS recovery_device ON recovery_item(namespace,machineId,current);`)
    }

    close(): void { this.db.close() }

    // The sessions.active column is a live cache, not durable restart intent. Persist only the
    // minimum recovery facts (no prompts/credentials), and never project them as online presence.
    checkpoint(target: RecoveryTarget): void {
        this.db.run(`INSERT INTO recovery_active(namespace,sessionId,machineId,identity,originalRun,blocker,runnerStartedAt)
            VALUES (?,?,?,?,?,?,?) ON CONFLICT(namespace,sessionId) DO UPDATE SET machineId=excluded.machineId,
            identity=excluded.identity,originalRun=excluded.originalRun,blocker=excluded.blocker,runnerStartedAt=excluded.runnerStartedAt`,
            [target.namespace, target.sessionId, target.machineId, target.identity, target.originalRun, target.blocker, target.runnerStartedAt])
    }

    /** A reconnect can overlap a new turn. Only a later real idle heartbeat for the very
     * same wrapper may unblock a read-only probe. Never clear a tracked turn or resume. */
    observeIdle(target: RecoveryTarget, now: number): void {
        if (target.blocker !== null || target.originalRun !== null) return
        // A live-only blocker may have appeared after recording. In that case
        // advance only the timer, keeping uncertainty until a fresh read succeeds.
        this.db.run(`UPDATE recovery_item SET nextCheckAt=?
            WHERE namespace=? AND sessionId=? AND machineId=? AND identity=? AND current=1
              AND action='verify' AND originalRun IS NULL AND blocker IS NULL
              AND status='uncertain' AND reason IN ('run_unconfirmed','process_unconfirmed','identity_unverified')
              AND nextCheckAt>? AND deadlineAt>? AND updatedAt<=?`,
            [now, target.namespace, target.sessionId, target.machineId, target.identity, now, now, now])
        this.db.run(`UPDATE recovery_item SET blocker=NULL, status='pending', reason='inventory_required',
              nextCheckAt=?, updatedAt=?, generation=generation+1
            WHERE namespace=? AND sessionId=? AND machineId=? AND identity=? AND current=1
              AND action='verify' AND originalRun IS NULL AND blocker='run_unconfirmed'
              AND nextCheckAt IS NOT NULL AND deadlineAt>? AND updatedAt<=?`,
            [now, now, target.namespace, target.sessionId, target.machineId, target.identity, now, now])
    }

    forgetCheckpoint(namespace: string, id: string): void {
        this.db.run('DELETE FROM recovery_active WHERE namespace=? AND sessionId=?', [namespace, id])
    }

    restoreCheckpoints(now: number): void {
        this.replayStops()
        this.db.transaction(() => {
            const rows = this.db.query<RecoveryTarget, []>('SELECT * FROM recovery_active').all()
            this.record(rows, 'startup', now)
            this.db.run('DELETE FROM recovery_active')
        }).immediate()
    }

    list(namespace: string, machineId?: string): RecoveryItem[] {
        return this.db.query<RecoveryItem, [string, string | null, string | null]>(`SELECT planId,machineId,sessionId,
            status,reason,attempts,nextCheckAt,deadlineAt,updatedAt,actionId,generation,intentVersion
            FROM recovery_item WHERE current=1 AND namespace=? AND (? IS NULL OR machineId=?)
            ORDER BY updatedAt DESC,sessionId`).all(namespace, machineId ?? null, machineId ?? null)
    }

    /** One batch per device. Repeated signals and Core restarts join outstanding work. */
    record(targets: RecoveryTarget[], cause: RecoveryCause, now: number, targetBuild: string | null = null): string[] {
        if (!targets.length) return []
        this.recordsSincePrune += targets.length
        const planIds = this.db.transaction(() => {
            const plans = new Map<string, string>()
            const seen = new Set<string>()
            for (const t of targets) {
                const key = JSON.stringify([t.namespace, t.machineId])
                const sessionKey = JSON.stringify([t.namespace, t.sessionId])
                if (seen.has(sessionKey)) continue
                seen.add(sessionKey)
                const old = this.db.query<RecoveryRow, [string, string]>(`SELECT i.*,p.cause FROM recovery_item i
                    JOIN recovery_plan p USING(planId) WHERE i.namespace=? AND i.sessionId=? AND current=1`)
                    .get(t.namespace, t.sessionId)
                const maintenance = cause === 'upgrade' || cause === 'runner_restart'
                if (old?.status === 'cancelled') continue // only an explicit reopen retires the stop fence
                if (old && old.status !== 'recovered' && !maintenance) {
                    // Preserve risk discovered while an earlier outage was already being tracked.
                    const blocker = cause === 'interrupted_restart' ? 'restart_outcome_unknown' : t.blocker
                    if (!old.blocker && blocker) this.db.run(`UPDATE recovery_item SET blocker=?,generation=generation+1,
                        status='uncertain',reason=?,updatedAt=?,nextCheckAt=? WHERE actionId=? AND nextCheckAt IS NOT NULL`,
                        [blocker, blocker, now, now, old.actionId])
                    continue
                }
                if (old) {
                    this.db.run(`UPDATE recovery_item SET current=0,
                        status=CASE WHEN nextCheckAt IS NULL THEN status ELSE 'cancelled' END,
                        reason=CASE WHEN nextCheckAt IS NULL THEN reason ELSE 'superseded' END,
                        nextCheckAt=NULL WHERE actionId=?`, [old.actionId])
                    this.settle(old.planId)
                }
                let plan = plans.get(key)
                if (!plan) {
                    plan = randomUUID()
                    plans.set(key, plan)
                    this.db.run(`INSERT INTO recovery_plan(planId,namespace,machineId,cause,createdAt,targetBuild,batch,phase)
                        VALUES(?,?,?,?,?,?,?,'reconciling')`, [plan, t.namespace, t.machineId, cause, now, targetBuild, plan])
                }
                this.db.run(`INSERT INTO recovery_item(planId,namespace,machineId,sessionId,identity,originalRun,blocker,
                    runnerStartedAt,intentVersion,actionId,status,reason,nextCheckAt,deadlineAt,updatedAt)
                    VALUES(?,?,?,?,?,?,?,?,?,?,'pending',?,?,?,?)`, [plan, t.namespace, t.machineId, t.sessionId,
                    t.identity, t.originalRun, t.blocker ?? (old?.status !== 'recovered' ? old?.blocker : null) ?? null,
                    t.runnerStartedAt, (old?.intentVersion ?? this.lastVersion(t.namespace, t.sessionId)) + 1, randomUUID(), cause, now, now + 86_400_000, now])
            }
            return [...plans.values()]
        }).immediate()
        if (this.recordsSincePrune >= AUTO_PRUNE_EVERY) {
            this.recordsSincePrune = 0
            try {
                this.pruneExpired(now)
            } catch (error) {
                // Housekeeping may fail for any store reason; the record itself is already committed.
                console.warn('[recovery] history prune deferred', error instanceof Error ? error.message : String(error))
            }
        }
        return planIds
    }

    /** A no-op upgrade still needs a session probe, but not a new process generation. */
    noteUpgradeReply(plans: string[], unchanged: boolean, installed: string | undefined, now: number): void {
        this.db.transaction(() => {
            for (const planId of plans) {
                const changed = this.db.run(`UPDATE recovery_plan SET cause=?,targetBuild=?
                    WHERE planId=? AND cause='upgrade' AND phase='reconciling'`,
                    [unchanged ? 'reconnect' : 'upgrade', unchanged ? null : installed ?? null, planId])
                if (!changed.changes) continue
                this.db.run(`UPDATE recovery_item SET generation=generation+1, status='pending',reason=?,
                    updatedAt=?,nextCheckAt=? WHERE planId=? AND current=1 AND nextCheckAt IS NOT NULL`,
                    [unchanged ? 'reconnect' : 'upgrade', now, now, planId])
            }
        }).immediate()
    }

    /** Superseded history ages out; the current row of a session is never touched. */
    pruneExpired(now: number, maxRows = 500): number {
        const items = this.db.run(`DELETE FROM recovery_item WHERE rowid IN (
            SELECT rowid FROM recovery_item WHERE current=0 AND updatedAt < ? ORDER BY updatedAt LIMIT ?)`,
            [now - RECOVERY_HISTORY_TTL_MS, Math.max(0, maxRows)])
        const plans = this.db.run(`DELETE FROM recovery_plan WHERE planId IN (
            SELECT p.planId FROM recovery_plan p WHERE NOT EXISTS
                (SELECT 1 FROM recovery_item i WHERE i.planId = p.planId) AND p.createdAt < ? LIMIT ?)`,
            [now - RECOVERY_HISTORY_TTL_MS, Math.max(0, maxRows)])
        return items.changes + plans.changes
    }

    private recordsSincePrune = 0

    private settle(planId: string): void {
        this.db.run(`UPDATE recovery_plan SET phase='reviewed' WHERE planId=? AND NOT EXISTS
            (SELECT 1 FROM recovery_item WHERE planId=? AND nextCheckAt IS NOT NULL)`, [planId, planId])
    }

    // A separate, write-only-on-failure journal is necessary: a second SQLite connection
    // to the same file cannot durably record an intent while the first has the write lock.
    private stopPath(target: RecoveryTarget): string | null {
        if (!this.stopDir) return null
        const id = createHash('sha256').update(JSON.stringify([target.namespace, target.sessionId])).digest('hex')
        return join(this.stopDir, `${id}.json`)
    }

    clearPendingStop(namespace: string, sessionId: string): void {
        const path = this.stopPath({ namespace, sessionId, machineId: '', identity: '', runnerStartedAt: 0, originalRun: null, blocker: null })
        if (path) rmSync(path, { force: true })
    }

    private replayStops(): void {
        if (!this.stopDir || !existsSync(this.stopDir)) return
        for (const file of readdirSync(this.stopDir)) {
            if (!/^[a-f0-9]{64}\.json$/.test(file)) continue
            const path = join(this.stopDir, file)
            try {
                const { target, reason, at } = JSON.parse(readFileSync(path, 'utf8'))
                if (!target || this.stopPath(target) !== path || !Number.isSafeInteger(at)
                    || !['stopped','aborted','archived','deleted'].includes(reason)) {
                    throw new Error('Invalid pending stop record')
                }
                if (reason === 'aborted') {
                    rmSync(path, { force: true })
                    continue
                }
                this.stop(target, reason, at)
            } catch (error) {
                console.warn('[recovery] skipping corrupted stop file', path, error instanceof Error ? error.message : String(error))
                rmSync(path, { force: true })
            }
        }
    }

    stop(target: RecoveryTarget, reason: string, now: number): void {
        const path = this.stopPath(target)
        try {
            this.db.transaction(() => {
                this.record([target], 'disconnect', now)
                this.cancel(target.namespace, target.sessionId, reason, now)
                this.forgetCheckpoint(target.namespace, target.sessionId)
            }).immediate()
        } catch (error) {
            if (path && this.stopDir) {
                mkdirSync(this.stopDir, { recursive: true, mode: 0o700 })
                const tmp = `${path}.${randomUUID()}`
                try {
                    writeFileSync(tmp, JSON.stringify({ target, reason, at: now }), { mode: 0o600, flag: 'wx', flush: true })
                    renameSync(tmp, path)
                } finally { rmSync(tmp, { force: true }) }
            }
            throw error
        }
        if (path) rmSync(path, { force: true })
    }

    cancel(namespace: string, sessionId: string, reason: string, now: number, observed?: RecoveryRow): void {
        this.db.transaction(() => {
            if (observed && !this.db.query(`SELECT 1 FROM recovery_item WHERE actionId=? AND current=1
                AND generation=? AND intentVersion=?`).get(observed.actionId, observed.generation, observed.intentVersion)) return
            const row = this.db.query<{ planId: string }, [string, number, string, string]>(`UPDATE recovery_item
                SET status='cancelled',reason=?,updatedAt=?,nextCheckAt=NULL,intentVersion=intentVersion+1,generation=generation+1
                WHERE namespace=? AND sessionId=? AND current=1 RETURNING planId`)
                .get(reason, now, namespace, sessionId)
            if (row) this.settle(row.planId)
        }).immediate()
    }

    private lastVersion(namespace: string, sessionId: string): number {
        return this.db.query<{ version: number }, [string, string]>(`SELECT COALESCE(MAX(intentVersion),0) AS version
            FROM recovery_item WHERE namespace=? AND sessionId=?`).get(namespace, sessionId)!.version
    }

    stopVersion(namespace: string, sessionId: string): number | undefined {
        return this.db.query<{ intentVersion: number }, [string, string]>(`SELECT intentVersion FROM recovery_item
            WHERE namespace=? AND sessionId=? AND current=1 AND status='cancelled'
                AND reason IN ('stopped','archived','deleted')`).get(namespace, sessionId)?.intentVersion
    }

    reopen(namespace: string, sessionId: string, version: number): void {
        this.db.run(`UPDATE recovery_item SET current=0 WHERE namespace=? AND sessionId=? AND current=1
            AND status='cancelled' AND intentVersion=?`, [namespace, sessionId, version])
    }

    reopenArchived(namespace: string, sessionId: string): boolean {
        const res = this.db.run(`UPDATE recovery_item SET current=0 WHERE namespace=? AND sessionId=? AND current=1
            AND status='cancelled' AND reason='archived'`, [namespace, sessionId])
        return res.changes > 0
    }

    reopenStoppedOrArchived(namespace: string, sessionId: string): boolean {
        const res = this.db.run(`UPDATE recovery_item SET current=0 WHERE namespace=? AND sessionId=? AND current=1
            AND status='cancelled' AND reason IN ('stopped','archived')`, [namespace, sessionId])
        return res.changes > 0
    }

    /** Retire any legacy `reason='aborted'` stop rows left by earlier builds and return their session IDs with namespaces. */
    retireAbortedFences(): Array<{ namespace: string; sessionId: string }> {
        return this.db.transaction(() => {
            const rows = this.db.query<{ namespace: string; sessionId: string }, []>(`SELECT DISTINCT namespace, sessionId FROM recovery_item
                WHERE current=1 AND status='cancelled' AND reason='aborted'`).all()
            if (rows.length > 0) {
                this.db.run(`UPDATE recovery_item SET current=0 WHERE current=1 AND status='cancelled' AND reason='aborted'`)
            }
            return rows
        }).immediate()
    }

    wake(namespace: string, machineId: string, now: number): void {
        // Inventory directly answers connectivity waits. For other verify results
        // coalesce reconnect bursts without postponing an already earlier check.
        const wakeAt = `CASE WHEN action='verify' AND reason NOT IN ('device_offline','inventory_required')
            THEN MAX(?1,updatedAt+30000) ELSE ?1 END`
        this.db.run(`UPDATE recovery_item SET nextCheckAt=${wakeAt}
            WHERE namespace=?2 AND machineId=?3 AND current=1 AND deadlineAt>?1
              AND status IN ('waiting','uncertain') AND nextCheckAt>${wakeAt}`, [now, namespace, machineId])
    }

    due(now: number): RecoveryRow[] {
        return this.db.query<RecoveryRow, [number]>(`SELECT i.*,p.cause,p.targetBuild,p.createdAt FROM recovery_item i
            JOIN recovery_plan p USING(planId) WHERE current=1 AND nextCheckAt<=? ORDER BY nextCheckAt,attempts LIMIT 128`).all(now)
    }

    // Admission is tied to the proven former process generation. A replay must never reset
    // an already-issued resume. A crash between reservation and RPC only permits verification.
    exit(target: RecoveryTarget, context: string, now: number): void {
        this.db.transaction(() => {
            this.record([target], 'disconnect', now)
            this.db.run(`UPDATE recovery_item SET action='verified_exit',evidenceRef=?,nextCheckAt=?,
                status='pending',reason='process_unconfirmed',updatedAt=?,generation=generation+1
                WHERE namespace=? AND machineId=? AND sessionId=? AND current=1 AND identity=?
                AND action='verify' AND blocker IS NULL AND originalRun IS NULL
                AND status NOT IN ('cancelled','recovered','attention')`,
                [context, now, now, target.namespace, target.machineId, target.sessionId, target.identity])
        }).immediate()
    }

    reserveResume(row: RecoveryRow, now: number): boolean {
        return this.db.run(`UPDATE recovery_item SET action='resume_requested',status='verifying',reason='handoff_unverified',
            nextCheckAt=?,updatedAt=? WHERE actionId=? AND generation=? AND intentVersion=? AND current=1
            AND status='executing' AND action='verified_exit' AND blocker IS NULL AND deadlineAt>?
            AND NOT EXISTS (SELECT 1 FROM recovery_item other WHERE other.namespace=? AND other.sessionId=?
                AND other.action='resume_requested' AND other.updatedAt>?)`,
            [now + 30_000, now, row.actionId, row.generation, row.intentVersion, now,
                row.namespace, row.sessionId, now - 300_000]).changes === 1
    }

    // Only read probes can be reclaimed. A timed out probe is never evidence of exit.
    claim(row: RecoveryRow, now: number): boolean {
        const result = this.db.run(`UPDATE recovery_item SET status='executing',generation=generation+1,
            attempts=attempts+1,updatedAt=?,nextCheckAt=? WHERE actionId=? AND current=1 AND generation=?
            AND intentVersion=? AND nextCheckAt<=?`, [now, now + 10_000, row.actionId, row.generation, row.intentVersion, now])
        if (!result.changes) return false
        row.generation++
        row.attempts++
        return true
    }

    report(row: RecoveryRow, status: RecoveryStatus, reason: string, now: number, next: number | null): boolean {
        return this.db.transaction(() => {
            const result = this.db.run(`UPDATE recovery_item SET status=?,reason=?,updatedAt=?,nextCheckAt=?,
                evidenceRef=CASE WHEN ?='recovered' THEN actionId || ':' || generation ELSE evidenceRef END
                WHERE actionId=? AND current=1 AND generation=? AND intentVersion=? AND status IN ('executing','verifying')`,
                [status, reason, now, next, status, row.actionId, row.generation, row.intentVersion])
            if (result.changes && next === null) this.settle(row.planId)
            return result.changes === 1
        }).immediate()
    }
}
