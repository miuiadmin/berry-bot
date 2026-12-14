import type { SessionSummary } from '@berry/protocol'

import { sessionJobState } from './attachedJob'

/**
 * A running *row* exists, for display: the meter chip and the list lenses keep
 * it visible even after its supervisor stopped reporting. This is not the
 * "busy" answer — that is `sessionJobState`, the hub's own verdict.
 */
export function hasRunningAttachedJob(session: SessionSummary): boolean {
    return session.attachedJob?.status === 'running'
}

export function hasUnarchivedJob(session: SessionSummary): boolean {
    // A process can outlive its session. Keep its meter on the project row,
    // but do not let it move an archived conversation back into Active.
    return session.metadata?.lifecycleState !== 'archived' && hasRunningAttachedJob(session)
}

/**
 * Work in progress: the hub says `live` (`?jobStates=true`, aged on the hub's
 * clock). No client-side re-derivation of the window — see `sessionJobState`.
 */
export function hasInProgressJobSession(session: SessionSummary, now = Date.now()): boolean {
    return hasUnarchivedJob(session) && sessionJobState(session, now) === 'live'
}

/**
 * A meter whose supervisor stopped reporting: a record, not work — the thing
 * `clear-stale` exists for. Answered by the hub's verdict, so the row that says
 * "not busy" is the row that says "clearable" instead of each surface choosing.
 */
export function hasStaleAttachedJob(session: SessionSummary, now: number | null | undefined): boolean {
    return hasRunningAttachedJob(session) && sessionJobState(session, now) === 'stale'
}

/**
 * Hub `thinking` that should show the Running spinner / bucket.
 * Ambient ACP chatter is filtered in the CLI (#1553); do not second-guess
 * `thinking` here when a long-running job is also attached — real prompts
 * still set thinking=true via prompt().
 */
export function isAgentForegroundThinking(session: SessionSummary): boolean {
    if (!session.active || !session.thinking) {
        return false
    }
    if ((session.pendingRequestsCount ?? 0) > 0) {
        return false
    }
    return true
}

/** Agent work that belongs in the In progress "Running" bucket (not Jobs). */
export function hasAgentForegroundWork(session: SessionSummary): boolean {
    if (!session.active) {
        return false
    }
    if ((session.backgroundTaskCount ?? 0) > 0) {
        return true
    }
    return isAgentForegroundThinking(session)
}
