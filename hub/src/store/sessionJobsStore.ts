import type { Database } from 'bun:sqlite'
import type { AttachedJob, AttachedJobPatch, AttachedJobUpsert } from '@berry/protocol'

import type { StoredSessionJob } from './types'
import {
    deleteSessionJob,
    getPrimaryLiveRunningBySessionIds,
    getPrimaryRunningJobsBySessionIds,
    getSessionJob,
    listSessionJobs,
    patchSessionJob,
    claimSessionJobTerminalWake,
    releaseSessionJobTerminalWake,
    markSessionJobTerminalWakeDelivered,
    clearAbandonedProvisionalWakeClaims,
    listPendingTerminalWakes,
    settleSessionJob,
    settleStaleRunningJobs,
    settleStaleRunningJobsOfSession,
    transferSessionJobs,
    upsertSessionJob,
    allocateRemappedJobKey,
    type PatchSessionJobResult,
    type SettleSessionJobResult,
    type TransferSessionJobsResult,
    type UpsertSessionJobResult
} from './sessionJobs'

export class SessionJobsStore {
    private readonly db: Database

    constructor(db: Database) {
        this.db = db
    }

    list(sessionId: string): StoredSessionJob[] {
        return listSessionJobs(this.db, sessionId)
    }

    get(sessionId: string, jobKey: string): StoredSessionJob | null {
        return getSessionJob(this.db, sessionId, jobKey)
    }

    getPrimaryRunning(sessionId: string): AttachedJob | null {
        return this.getPrimaryRunningBySessionIds([sessionId]).get(sessionId) ?? null
    }

    getPrimaryRunningBySessionIds(sessionIds: string[]): Map<string, AttachedJob> {
        return getPrimaryRunningJobsBySessionIds(this.db, sessionIds)
    }

    /**
     * The primary job of each session that is *still* running: a `running` row
     * whose heartbeat stopped is a zombie (see `getPrimaryLiveRunningBySessionIds`)
     * and is not a reason to leave the session's process alone.
     */
    getPrimaryLiveRunning(sessionId: string, now?: number): AttachedJob | null {
        return this.getPrimaryLiveRunningBySessionIds([sessionId], now).get(sessionId) ?? null
    }

    getPrimaryLiveRunningBySessionIds(sessionIds: string[], now?: number): Map<string, AttachedJob> {
        return getPrimaryLiveRunningBySessionIds(this.db, sessionIds, now)
    }

    /**
     * Write the terminal status of a `running` row whose supervisor is gone,
     * CAS on the heartbeat the caller read (see `settleSessionJob`). Not
     * `patch`: that path schedules a terminal wake.
     */
    settle(sessionId: string, jobKey: string, expectedHeartbeatAt: number, now?: number, detail?: string): SettleSessionJobResult {
        return settleSessionJob(this.db, sessionId, jobKey, expectedHeartbeatAt, now, detail)
    }

    /** Settle the stale `running` rows of one session (the end of its process). */
    settleStaleOfSession(sessionId: string, now?: number): StoredSessionJob[] {
        return settleStaleRunningJobsOfSession(this.db, sessionId, now)
    }

    /** Settle every stale `running` row in the table (the minute sweep). */
    settleAllStale(now?: number): StoredSessionJob[] {
        return settleStaleRunningJobs(this.db, now)
    }

    upsert(
        sessionId: string,
        jobKey: string,
        body: AttachedJobUpsert,
        now?: number,
        options?: import('./sessionJobs').SessionJobWriteOptions
    ): UpsertSessionJobResult {
        return upsertSessionJob(this.db, sessionId, jobKey, body, now, options)
    }

    patch(
        sessionId: string,
        jobKey: string,
        patch: AttachedJobPatch,
        now?: number,
        options?: import('./sessionJobs').SessionJobWriteOptions
    ): PatchSessionJobResult {
        return patchSessionJob(this.db, sessionId, jobKey, patch, now, options)
    }

    /** One-shot provisional claim for #1489 terminal wake. */
    claimTerminalWake(sessionId: string, jobKey: string): StoredSessionJob | null {
        return claimSessionJobTerminalWake(this.db, sessionId, jobKey)
    }

    /** Release a provisional wake claim after a recoverable delivery failure. */
    releaseTerminalWake(sessionId: string, jobKey: string, expectedClaimId: string): boolean {
        return releaseSessionJobTerminalWake(this.db, sessionId, jobKey, expectedClaimId)
    }

    /** Persist durable wake delivery after the prompt is stored. */
    markTerminalWakeDelivered(sessionId: string, jobKey: string, claimId: string): boolean {
        return markSessionJobTerminalWakeDelivered(this.db, sessionId, jobKey, claimId)
    }

    /** Clear abandoned `pending:*` markers after hub restart. */
    clearAbandonedProvisionalWakeClaims(): number {
        return clearAbandonedProvisionalWakeClaims(this.db)
    }

    /** Terminal + opt-in jobs still awaiting wake delivery for their current run. */
    listPendingTerminalWakes(): StoredSessionJob[] {
        return listPendingTerminalWakes(this.db)
    }

    delete(
        sessionId: string,
        jobKey: string,
        expectedRunId?: string,
        options?: import('./sessionJobs').DeleteSessionJobOptions
    ): import('./sessionJobs').DeleteSessionJobResult {
        return deleteSessionJob(this.db, sessionId, jobKey, expectedRunId, options)
    }

    transfer(fromSessionId: string, toSessionId: string): TransferSessionJobsResult {
        return transferSessionJobs(this.db, fromSessionId, toSessionId)
    }

    allocateRemappedKey(
        toSessionId: string,
        fromSessionId: string,
        fromKey: string
    ): string {
        return allocateRemappedJobKey(this.db, toSessionId, fromSessionId, fromKey)
    }
}
