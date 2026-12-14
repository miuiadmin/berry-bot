import { isAttachedJobStale } from '@berry/protocol'

/**
 * Who removed a `session_jobs` row, which row it was, and whether its supervisor
 * was still reporting — one line per removal, 2026-12-11 audit (I-A).
 *
 * Deleting a session is the operator asking for a transcript to go; the hub
 * already says so in the plan and the confirm. Deleting a *meter* is not the
 * same act: it takes away the record of work that is still running, and the
 * client does it unconditionally before it deletes a session
 * (`clearRunningAttachedJobs` → `DELETE /sessions/:id/jobs/:key`). A supervisor
 * cannot tell that its row is gone — it keeps PATCHing a 404 until it dies — so
 * the hub is the only place where that act can leave a trace.
 *
 * Two rules keep the trace readable ("别刷屏"):
 *
 * 1. A line is written when a row was actually removed, or when a removal of a
 *    *live* row was refused, or when a status write to a live row was refused
 *    (`PATCH`/`PUT` — the act that would end work in progress and fire its
 *    wake). Polls (`GET`), heartbeats and attempts that removed nothing (404, a
 *    run generation that had already moved) write nothing: a retrying client
 *    must not be able to fill the log with states that did not change.
 * 2. The refusal is the noisy one — an old client retries on its own schedule —
 *    so repeats for the same actor, route, session and key inside `quietMs` are
 *    counted and folded into the next line instead of printed.
 */

export type SessionJobAuditActor = {
    /** `c.get('userId')` — the subject of the JWT that made the request. */
    userId: number | undefined
    namespace: string
}

/** The routes that can remove or rewrite a row. All are operator/supervisor-initiated. */
export type SessionJobAuditVia = 'delete' | 'clear-stale' | 'update' | 'set'

export type SessionJobAuditEntry = {
    actor: SessionJobAuditActor
    via: SessionJobAuditVia
    /**
     * The id in the URL. A merged-away session id still resolves, so this is not
     * always the session that held the row — that one is `sessionId`.
     */
    requestedSessionId: string
    /** The session whose `session_jobs` row this was. */
    sessionId: string
    job: {
        key: string
        status: string
        runId?: string
        heartbeatAt: number
        startedAt: number
    }
    /**
     * What the caller named beyond the key: the run generation (`expectedRunId`),
     * or the whole observed record (`clear-stale`), or `confirm=live` for a row
     * that was still reporting. Absent when it named nothing — which is exactly
     * the case the guard refuses for a live row.
     */
    confirmedBy?: string
}

export type SessionJobAuditAction = 'deleted' | 'refused-live' | 'refused-live-write'

/** `now`, `42s`, `3min`, `2h` — enough to see a live row from a zombie one. */
function heartbeatAge(heartbeatAt: number, now: number): string {
    const ms = now - heartbeatAt
    if (ms < 1_000) return `${Math.max(0, ms)}ms`
    if (ms < 90_000) return `${Math.round(ms / 1_000)}s`
    if (ms < 90 * 60_000) return `${Math.round(ms / 60_000)}min`
    return `${Math.round(ms / 3_600_000)}h`
}

/**
 * One line, fixed field order, no JSON: it is meant to be grepped
 * (`session-job-audit`) and read by a person looking at a session that lost work.
 */
export function formatSessionJobAudit(
    action: SessionJobAuditAction,
    entry: SessionJobAuditEntry,
    now: number = Date.now(),
    suppressed: number = 0
): string {
    const live = entry.job.status === 'running'
        && !isAttachedJobStale({ heartbeatAt: entry.job.heartbeatAt }, now)
    const parts = [
        '[session-job-audit]',
        action,
        `user=${entry.actor.userId ?? 'unknown'}`,
        `ns=${entry.actor.namespace}`,
        `via=${entry.via}`,
        `session=${entry.sessionId}`,
        // Only when a merge is what brought the route here: it is the one case
        // where the row and the URL disagree, and that is worth seeing.
        ...(entry.requestedSessionId === entry.sessionId
            ? []
            : [`requested=${entry.requestedSessionId}`]),
        `job=${entry.job.key}`,
        `run=${entry.job.runId ?? 'none'}`,
        `status=${entry.job.status}`,
        `state=${live ? 'live' : 'stale'}`,
        `heartbeat=${heartbeatAge(entry.job.heartbeatAt, now)}-ago`,
        ...(entry.confirmedBy ? [`confirmed=${entry.confirmedBy}`] : []),
        ...(suppressed > 0 ? [`suppressed=${suppressed}`] : [])
    ]
    return parts.join(' ')
}

export type SessionJobAudit = {
    /** A row was removed. `state=` says what it was when it went. */
    deleted(entry: SessionJobAuditEntry, now?: number): void
    /** A live row was kept. Repeats inside `quietMs` are counted, not printed. */
    refusedLive(entry: SessionJobAuditEntry, now?: number): void
    /**
     * A live row was kept *and* a status write to it was dropped
     * (`PATCH`/`PUT`, `via=update|set`). Its own action, because it is a
     * different act with a different cost: the write did not erase a record, it
     * tried to end work in progress — which would fire `wake_on_terminal` into
     * the running job and be written over by the next heartbeat.
     */
    refusedLiveWrite(entry: SessionJobAuditEntry, now?: number): void
}

export type SessionJobAuditOptions = {
    log?: (line: string) => void
    /** How long an identical refusal stays quiet. Default 60s. */
    quietMs?: number
}

function refusalKey(action: SessionJobAuditAction, entry: SessionJobAuditEntry): string {
    // The action and the route are part of the key: a client that answers a
    // refused clear by trying to mark the same row failed must not have that
    // folded into the clear's suppressed count — two different acts, two lines,
    // and `via=` is what tells them apart when they are read back.
    return [
        action,
        entry.via,
        entry.actor.userId ?? 'unknown',
        entry.actor.namespace,
        entry.sessionId,
        entry.job.key
    ].join('\u0000')
}

export function createSessionJobAudit(options: SessionJobAuditOptions = {}): SessionJobAudit {
    const log = options.log ?? ((line: string) => console.info(line))
    const quietMs = options.quietMs ?? 60_000
    const lastRefusal = new Map<string, { at: number; suppressed: number }>()

    /** A client spraying distinct keys must not grow this map without end. */
    function pruneQuiet(now: number): void {
        if (lastRefusal.size < 256) return
        for (const [key, prior] of lastRefusal) {
            if (now - prior.at >= quietMs) lastRefusal.delete(key)
        }
    }

    function refuse(action: SessionJobAuditAction, entry: SessionJobAuditEntry, now: number): void {
        pruneQuiet(now)
        const key = refusalKey(action, entry)
        const prior = lastRefusal.get(key)
        if (prior && now - prior.at < quietMs) {
            prior.suppressed += 1
            return
        }
        lastRefusal.set(key, { at: now, suppressed: 0 })
        log(formatSessionJobAudit(action, entry, now, prior?.suppressed ?? 0))
    }

    return {
        deleted(entry, now = Date.now()) {
            // A removal is rare and irreversible; one line each is the receipt,
            // not a burst — the bulk paths (session delete, merge) do not come
            // through here at all.
            log(formatSessionJobAudit('deleted', entry, now))
        },
        refusedLive(entry, now = Date.now()) {
            refuse('refused-live', entry, now)
        },
        refusedLiveWrite(entry, now = Date.now()) {
            refuse('refused-live-write', entry, now)
        }
    }
}

/** The hub-wide log the job routes write to. */
export const sessionJobAudit: SessionJobAudit = createSessionJobAudit()