import type { AttachedJob, AttachedJobPrimaryState } from '@berry/protocol'
import type { SessionSummary } from '@/types/api'
import { attentionSummaryJson, getWasmSemantics } from '@/lib/semantics'

import { attachedJobPrimaryState, attachedJobStateHolds, isAttachedJobStale } from '@berry/protocol'
export { ATTACHED_JOB_STALE_MS, isAttachedJobLive, isAttachedJobStale } from '@berry/protocol'
export type { AttachedJobPrimaryState } from '@berry/protocol'

/** The row fields the hub's verdict rides on (`?jobStates=true`). */
export type SessionJobVerdictFields = {
    attachedJob?: AttachedJob | null
    attachedJobState?: AttachedJobPrimaryState
    attachedJobLiveUntil?: number | null
}

/**
 * What this row's job is, as of `now` on the **hub's** clock (`serverTime`):
 * `live` work, a `stale` record that can be cleared, or `none`.
 *
 * The list asks the hub for the verdict (`?jobStates=true`) so that "busy?" and
 * "clearable?" are answered in one place instead of once per client. When the
 * row carries one, this only ages it — `live` lasts until the deadline the hub
 * sent, then it is a record; no window, no heartbeat arithmetic, no local clock
 * (a laptop a few minutes off used to age a live meter into a zombie).
 *
 * Without a verdict the row still gets an answer: rows patched by SSE after the
 * read, rows restored from the offline cache of an older hub, and hubs older
 * than the switch carry the raw projection only, and `attachedJobPrimaryState`
 * is the same predicate the hub computed with — the fallback is a second
 * *caller*, not a second opinion.
 */
export function sessionJobState(
    session: SessionJobVerdictFields,
    now: number | null | undefined
): AttachedJobPrimaryState | null {
    // No hub clock, no claim. Neither `live` nor `stale` nor `none` is honest before the
    // first answer: `stale` is the licence for an irreversible delete, and `none` says
    // "Stopped". Callers keep the meter chip (that is `attachedJob`, a fact from when the
    // row was written) and drop the sentence that would be a guess.
    if (now === null || now === undefined) return null
    const wasm = getWasmSemantics()
    if (wasm) {
        try {
            const state = wasm.sessionJobStateJson(attentionSummaryJson(session as unknown as SessionSummary), now)
            if (state === 'live' || state === 'stale' || state === 'none') return state
        } catch {
            /* fall back to the TS implementation */
        }
    }
    if (session.attachedJobState !== undefined) {
        return attachedJobStateHolds(
            { state: session.attachedJobState, liveUntil: session.attachedJobLiveUntil ?? null },
            now
        )
    }
    return attachedJobPrimaryState(session.attachedJob, now)
}

/**
 * Compact lettered elapsed duration for list chrome.
 * Max two units; never an ETA / time-remaining estimate.
 */
export function formatCompactElapsed(elapsedMs: number): string {
    if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return '0s'
    const totalSec = Math.floor(elapsedMs / 1000)
    if (totalSec < 60) return `${totalSec}s`
    const totalMin = Math.floor(totalSec / 60)
    if (totalMin < 60) return `${totalMin}m`
    const totalHr = Math.floor(totalMin / 60)
    const remMin = totalMin % 60
    if (totalHr < 24) {
        return remMin > 0 ? `${totalHr}h ${remMin}m` : `${totalHr}h`
    }
    const days = Math.floor(totalHr / 24)
    const remHr = totalHr % 24
    return remHr > 0 ? `${days}d ${remHr}h` : `${days}d`
}

/** Elapsed since job.startedAt (hub clock). */
export function formatAttachedJobElapsed(job: AttachedJob, now: number = Date.now()): string {
    return formatCompactElapsed(now - job.startedAt)
}

/** How long since the last heartbeat (for stale chrome). */
export function formatAttachedJobHeartbeatAge(job: AttachedJob, now: number = Date.now()): string {
    return formatCompactElapsed(Math.max(0, now - job.heartbeatAt))
}

/** Optional locale fragments; defaults keep unit tests / English callers working. */
export type AttachedJobProgressLabels = {
    left: string
    running: string
    noHeartbeat: string
}

const DEFAULT_ATTACHED_JOB_PROGRESS_LABELS: AttachedJobProgressLabels = {
    left: 'left',
    running: 'running',
    noHeartbeat: 'no heartbeat',
}

/**
 * Progress label for the session row.
 * Always appends elapsed from startedAt — honest wall time, not an ETA.
 * When stale, appends an explicit "no heartbeat · Xm" so a frozen done/total
 * is not mistaken for a healthy live job (wardrobe dogfood).
 */
export function formatAttachedJobProgress(
    job: AttachedJob,
    now: number = Date.now(),
    labels: AttachedJobProgressLabels = DEFAULT_ATTACHED_JOB_PROGRESS_LABELS
): string {
    const elapsed = formatAttachedJobElapsed(job, now)
    let base: string
    if (job.remaining !== undefined) {
        const unit = job.unit ? ` ${job.unit}` : ''
        base = `${job.remaining}${unit} ${labels.left} · ${elapsed}`
    } else if (job.done !== undefined && job.total !== undefined && job.total > 0) {
        const pct = Math.min(100, Math.round((job.done / job.total) * 100))
        base = `${pct}% · ${job.done}/${job.total}${job.unit ? ` ${job.unit}` : ''} · ${elapsed}`
    } else {
        base = isAttachedJobStale(job, now) ? elapsed : `${labels.running} · ${elapsed}`
    }
    if (isAttachedJobStale(job, now)) {
        return `${base} · ${labels.noHeartbeat} · ${formatAttachedJobHeartbeatAge(job, now)}`
    }
    return base
}

export function attachedJobFraction(job: AttachedJob): number | null {
    // Same precedence as formatAttachedJobProgress: remaining wins over done/total
    // so a PATCH that only updates remaining cannot leave a stale done% on the bar.
    if (job.remaining !== undefined && job.total !== undefined && job.total > 0) {
        const done = Math.max(0, job.total - job.remaining)
        return Math.max(0, Math.min(1, done / job.total))
    }
    if (job.done !== undefined && job.total !== undefined && job.total > 0) {
        return Math.max(0, Math.min(1, job.done / job.total))
    }
    return null
}
