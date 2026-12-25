import type { Database } from 'bun:sqlite'

import {
    abandonSessionTurnRecovery,
    closeDanglingSessionTurns,
    closeSessionTurn,
    getOpenSessionTurnStartedAt,
    listSessionTurns,
    openSessionTurn,
    resumeInterruptedSessionTurn,
    transferSessionTurns,
    type SessionTurn,
    type SessionTurnEndReason,
    type SessionTurnTrigger
} from './turns'

/** When agents were working: one row per stretch a session was thinking. */
export class TurnStore {
    constructor(private readonly db: Database) {}

    open(sessionId: string, namespace: string, startedAt: number, trigger: SessionTurnTrigger): boolean {
        return openSessionTurn(this.db, sessionId, namespace, startedAt, trigger)
    }

    close(sessionId: string, endedAt: number, reason: SessionTurnEndReason): boolean {
        return closeSessionTurn(this.db, sessionId, endedAt, reason)
    }

    /** When the session's open turn began — the record that survives a hub restart, unlike the cache's copy. */
    openStartedAt(sessionId: string): number | null {
        return getOpenSessionTurnStartedAt(this.db, sessionId)
    }

    closeDangling(now: number, recoveryWindowMs: number): string[] {
        return closeDanglingSessionTurns(this.db, now, recoveryWindowMs)
    }

    resumeInterrupted(sessionId: string, now: number): boolean {
        return resumeInterruptedSessionTurn(this.db, sessionId, now)
    }

    abandonRecovery(sessionId: string): void {
        abandonSessionTurnRecovery(this.db, sessionId)
    }

    /**
     * What a Core upgrade would interrupt, across every namespace: open turns,
     * and the sessions whose agent is waiting on the user (a permission or a
     * question). Read-only; a number, not a verdict — the verdict belongs to
     * whoever is deciding between waiting and interrupting.
     */
    conversationWorkload(): { openTurns: number; pendingRequests: number } {
        const openTurns = this.db.prepare('SELECT COUNT(*) AS n FROM session_turns WHERE ended_at IS NULL').get() as { n: number }
        const pendingRequests = this.db
            .prepare("SELECT COUNT(*) AS n FROM sessions s, json_each(s.agent_state, '$.requests') WHERE s.agent_state IS NOT NULL")
            .get() as { n: number }
        return { openTurns: openTurns.n, pendingRequests: pendingRequests.n }
    }

    /** The sessions an upgrade would interrupt: distinct ids of open turns and pending agent requests. */
    busySessionIds(): string[] {
        const rows = this.db.prepare(`
            SELECT DISTINCT session_id AS id FROM session_turns WHERE ended_at IS NULL
            UNION
            SELECT DISTINCT s.id FROM sessions s, json_each(s.agent_state, '$.requests') WHERE s.agent_state IS NOT NULL
        `).all() as Array<{ id: string }>
        return rows.map((row) => row.id)
    }

    list(namespace: string, since: number, until: number): SessionTurn[] {
        return listSessionTurns(this.db, namespace, since, until)
    }

    transferSession(fromSessionId: string, toSessionId: string, now: number = Date.now()): void {
        transferSessionTurns(this.db, fromSessionId, toSessionId, now)
    }
}
