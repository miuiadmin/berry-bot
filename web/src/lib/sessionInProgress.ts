import type { SessionSummary } from '@berry/protocol'

import { sessionJobState } from './attachedJob'
import { attentionSummaryJson, getWasmSemantics } from '@/lib/semantics'

interface InProgressFlags {
    hasRunningJob: boolean
    hasUnarchivedJob: boolean
    inProgressJob: boolean
    staleJob: boolean
    foregroundThinking: boolean
    foregroundWork: boolean
    pinnedOff: boolean
    pinnedJobs: boolean
    pinnedAll: boolean
}

function inProgressFlags(session: SessionSummary, now: number): InProgressFlags | null {
    const wasm = getWasmSemantics()
    if (!wasm) return null
    try {
        return JSON.parse(wasm.sessionInProgressJson(attentionSummaryJson(session), now)) as InProgressFlags
    } catch {
        return null
    }
}

/**
 * A running *row* exists, for display: the meter chip and the list lenses keep
 * it visible even after its supervisor stopped reporting. This is not the
 * "busy" answer — that is `sessionJobState`, the hub's own verdict.
 */
export function hasRunningAttachedJob(session: SessionSummary): boolean {
    return session.attachedJob?.status === 'running'
}

export function hasUnarchivedJob(session: SessionSummary): boolean {
    const flags = inProgressFlags(session, 0)
    if (flags) return flags.hasUnarchivedJob
    // A process can outlive its session. Keep its meter on the project row,
    // but do not let it move an archived conversation back into Active.
    return session.metadata?.lifecycleState !== 'archived' && hasRunningAttachedJob(session)
}

/**
 * Work in progress: the hub says `live` (`?jobStates=true`, aged on the hub's
 * clock). No client-side re-derivation of the window — see `sessionJobState`.
 */
export function hasInProgressJobSession(session: SessionSummary, now = Date.now()): boolean {
    const flags = inProgressFlags(session, now)
    if (flags) return flags.inProgressJob
    return hasUnarchivedJob(session) && sessionJobState(session, now) === 'live'
}

/**
 * A meter whose supervisor stopped reporting: a record, not work — the thing
 * `clear-stale` exists for. Answered by the hub's verdict, so the row that says
 * "not busy" is the row that says "clearable" instead of each surface choosing.
 */
export function hasStaleAttachedJob(session: SessionSummary, now: number | null | undefined): boolean {
    if (now !== null && now !== undefined) {
        const flags = inProgressFlags(session, now)
        if (flags) return flags.staleJob
    }
    return hasRunningAttachedJob(session) && sessionJobState(session, now) === 'stale'
}

/**
 * Hub `thinking` that should show the Running spinner / bucket.
 * Ambient ACP chatter is filtered in the CLI (#1553); do not second-guess
 * `thinking` here when a long-running job is also attached — real prompts
 * still set thinking=true via prompt().
 */
export function isAgentForegroundThinking(session: SessionSummary): boolean {
    const flags = inProgressFlags(session, 0)
    if (flags) return flags.foregroundThinking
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
    const flags = inProgressFlags(session, 0)
    if (flags) return flags.foregroundWork
    if (!session.active) {
        return false
    }
    if ((session.backgroundTaskCount ?? 0) > 0) {
        return true
    }
    return isAgentForegroundThinking(session)
}

/** Sessions that float into the pinned In progress section (shared predicate). */
export function isPinnedInProgressSession(
    session: SessionSummary,
    mode: 'off' | 'jobs' | 'all',
    now = Date.now()
): boolean {
    const flags = inProgressFlags(session, now)
    if (flags) {
        return mode === 'jobs' ? flags.pinnedJobs : mode === 'all' ? flags.pinnedAll : flags.pinnedOff
    }
    if (mode === 'off') return false
    if (mode === 'jobs') return hasInProgressJobSession(session, now)
    return hasInProgressJobSession(session, now)
        || (session.active && (hasAgentForegroundWork(session) || (session.pendingRequestsCount ?? 0) > 0))
}
