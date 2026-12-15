import { logger } from '@/ui/logger'

/** Where a deferred version handoff came from. */
export type HandoffIntentTrigger = 'control' | 'rpc' | 'heartbeat'

/**
 * One intent to hand the runner over to a newer CLI, kept while the runner is busy.
 *
 * Busy — in-flight model streams, management requests, a spawn in its bootstrap window,
 * a heartbeat or handoff attempt already running — is not a failure and takes no backoff.
 * Exactly one intent is kept ("忙时保留一次意图"): repeated requests while one waits do
 * not stack a second. The quiet window is looked for by events (`nudge`) and by a short
 * bounded poll; when it is found the handoff happens at once, without interrupting
 * anything — the busy predicates are the same fence the handoff itself checks last.
 *
 * Real spawn failures keep their own backoff (`isBackoffActive`): a quiet window is not
 * enough to retry those, and the intent simply waits it out.
 */
export interface HandoffIntentOptions {
    /**
     * Busy right now: in-flight model streams, management requests, spawns in their
     * bootstrap window, or a heartbeat / handoff attempt already running.
     */
    isBusy: () => boolean
    /**
     * Why the intent is void now (manual stop, disabled, a non-headless owner, the runner
     * stopping, the installed CLI current again), or null to keep waiting.
     */
    cancelReason: () => string | null
    /** A real spawn-failure backoff window is active: quiet alone is not enough until it ends. */
    isBackoffActive: () => boolean
    /** The quiet window was found: perform the handoff. Called at most once per armed intent. */
    onQuiet: (trigger: HandoffIntentTrigger) => void
    /** Said once when the intent is first armed (a request was kept), with what kept it. */
    onArmed?: (trigger: HandoffIntentTrigger, cause: 'busy' | 'backoff') => void
    /** Said once when the intent is given up by detection (a `dispose` does not say it). */
    onCancelled?: (reason: string) => void
    /** How often the quiet window is looked for while an intent waits. Default 500 ms. */
    pollIntervalMs?: number
    /** One line per state change; defaults to the runner logger. */
    log?: (message: string) => void
}

export interface HandoffIntent {
    /**
     * Keep ONE intent to hand off. Repeated arms while one waits change nothing.
     * `cause` says what kept it — busy, or the spawn-failure backoff — and is only
     * reported when the intent is first armed.
     */
    arm: (trigger: HandoffIntentTrigger, cause?: 'busy' | 'backoff') => void
    /**
     * An event says the busy period may have ended (a management request drained, the
     * relay's calls drained): the quiet window is looked for at once, off the caller's
     * stack. Does nothing when no intent waits.
     */
    nudge: () => void
    /** Give the intent up (the runner is stopping); a later `arm` starts fresh. */
    dispose: (reason: string) => void
    armed: () => boolean
}

/** Default quiet-window poll: short and bounded, so a drained stream is noticed in well under a second. */
export const DEFAULT_HANDOFF_IDLE_POLL_MS = 500

export function createHandoffIntent(options: HandoffIntentOptions): HandoffIntent {
    const log = options.log ?? ((message: string) => { logger.debug(message) })
    const pollIntervalMs = Math.max(50, options.pollIntervalMs ?? DEFAULT_HANDOFF_IDLE_POLL_MS)
    let intent: { trigger: HandoffIntentTrigger; armedAt: number; cause: 'busy' | 'backoff' } | null = null
    let poll: ReturnType<typeof setInterval> | null = null
    let nudgeTimer: ReturnType<typeof setTimeout> | null = null
    let saidBackoffWait = false

    const stopPoll = (): void => {
        if (poll !== null) {
            clearInterval(poll)
            poll = null
        }
    }

    const stopNudge = (): void => {
        if (nudgeTimer !== null) {
            clearTimeout(nudgeTimer)
            nudgeTimer = null
        }
    }

    const evaluate = (): void => {
        if (!intent) return
        const cancel = options.cancelReason()
        if (cancel !== null) {
            const reason = cancel
            intent = null
            stopPoll()
            stopNudge()
            log(`[RUNNER RUN] Deferred version handoff cancelled: ${reason}`)
            options.onCancelled?.(reason)
            return
        }
        if (options.isBackoffActive()) {
            if (!saidBackoffWait) {
                saidBackoffWait = true
                log('[RUNNER RUN] Deferred version handoff found a quiet window but the spawn-failure backoff is still on; waiting it out')
            }
            return
        }
        if (options.isBusy()) return
        const armed = intent
        intent = null
        stopPoll()
        stopNudge()
        log(`[RUNNER RUN] Quiet window found for the deferred version handoff (trigger: ${armed.trigger}, waited ${Date.now() - armed.armedAt} ms); handing off now`)
        options.onQuiet(armed.trigger)
    }

    return {
        arm: (trigger, cause = 'busy') => {
            // One intent: the first is kept — a later request while one waits changes nothing.
            if (intent) return
            intent = { trigger, armedAt: Date.now(), cause }
            saidBackoffWait = false
            log(`[RUNNER RUN] Version handoff deferred ${cause === 'backoff' ? 'behind the spawn-failure backoff' : 'while busy'} (trigger: ${trigger}); one intent kept, waiting for a quiet window`)
            options.onArmed?.(trigger, cause)
            if (poll === null) {
                poll = setInterval(evaluate, pollIntervalMs)
                poll.unref?.()
            }
        },
        nudge: () => {
            if (!intent || nudgeTimer !== null) return
            // Off the caller's stack (an RPC completing, a relay frame): the handoff
            // spawn must not run inside the event that drained the busy period.
            nudgeTimer = setTimeout(() => {
                nudgeTimer = null
                evaluate()
            }, 0)
            nudgeTimer.unref?.()
        },
        dispose: (reason) => {
            if (!intent) {
                stopPoll()
                stopNudge()
                return
            }
            intent = null
            stopPoll()
            stopNudge()
            log(`[RUNNER RUN] Deferred version handoff given up: ${reason}`)
        },
        armed: () => intent !== null,
    }
}
