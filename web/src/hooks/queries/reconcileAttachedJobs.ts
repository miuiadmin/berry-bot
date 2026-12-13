import type { SessionSummary, SessionsResponse } from '@/types/api'

/**
 * Keep a fresher attachedJob from an in-flight SSE cache when a slower
 * /api/sessions response would otherwise clobber it (clear/progress race).
 *
 * The opt-in verdict (`attachedJobState` / `attachedJobLiveUntil`) describes the
 * projection that came *with* it, so when the cached row's job wins, the
 * verdict it does not describe is dropped with it — the row then answers from
 * the shared protocol predicate until a read replaces both. Keeping the stale
 * verdict would say "not busy" about a job that just appeared, or name a
 * `clear-stale` for one that just went live (2026-12-11 audit, A).
 */
export function reconcileAttachedJobsFromCache(
    fetched: SessionsResponse,
    cached: SessionsResponse | undefined
): SessionsResponse {
    if (!cached?.sessions?.length) {
        return fetched
    }
    const cachedById = new Map(cached.sessions.map((session) => [session.id, session]))
    return {
        ...fetched,
        sessions: fetched.sessions.map((session) => {
            const previous = cachedById.get(session.id)
            if (!previous) {
                return session
            }
            const previousAt = previous.attachedJobUpdatedAt ?? 0
            const fetchedAt = session.attachedJobUpdatedAt ?? 0
            if (previousAt <= fetchedAt) {
                return session
            }
            const { attachedJobState: _staleVerdict, attachedJobLiveUntil: _staleLiveUntil, ...withoutVerdict } = session
            return {
                ...withoutVerdict,
                attachedJob: previous.attachedJob,
                attachedJobUpdatedAt: previous.attachedJobUpdatedAt,
            } satisfies SessionSummary
        }),
    }
}
