import { useCallback, useEffect, useRef, useState } from 'react'
import {
    ApiError,
    expiredSessionRestartRun,
    type ApiClient,
    type SessionRestartPlanCounts,
    type SessionRestartRun,
    type SessionRestartRunResult,
    type SessionRestartStaleJob
} from '@/api/client'

/** How long the page waits before the first question, and the base of the backoff after a failed one. */
export const SESSION_RESTART_POLL_MS = 1000

/** The longest the page waits between two questions about a run that will not answer. */
export const SESSION_RESTART_POLL_MAX_MS = 30_000

/**
 * How many times in a row a failed poll is tried again before the page stops
 * asking. Five, at 1 s → 2 s → 4 s → 8 s → 16 s: a runner restart or a tunnel
 * that drops for a few seconds is waited out, and a hub that is really gone is
 * given up on after about half a minute rather than after three seconds
 * (2026-12-11 audit: one second apart and three tries meant a mobile network
 * twitching for three seconds froze the page for good).
 */
export const SESSION_RESTART_POLL_RETRIES = 5

/**
 * How long after a run ends before its failed rows may be asked again. The hub
 * restarts one session at most every 30 s (`restartConfig.minIntervalMs`,
 * `hub/src/sync/syncEngine.ts`) and takes the mark before it ends the process,
 * so every session a run touched is inside that window when the run finishes:
 * a retry pressed at once is refused for all of them
 * (`restart_too_soon`). Mirrored here so the button can say how long is left
 * instead of failing — change the two together.
 */
export const SESSION_RESTART_RETRY_COOLDOWN_MS = 30_000

/**
 * Where the page is: nothing open (`idle`), asking (`confirm`), the ask is on
 * its way (`starting`), the failed rows are being asked again (`retrying`), a
 * run is being watched (`running`), or it came to an end (`done`, `cancelled`,
 * `timed_out`).
 */
export type SessionRestartStage =
    | 'idle'
    | 'confirm'
    | 'starting'
    | 'retrying'
    | 'running'
    | 'done'
    | 'cancelled'
    | 'timed_out'

/** What the page asked to be restarted: everything the hub would restart, or only these machines. */
export type SessionRestartTarget = {
    machineIds?: string[]
    /** Take sessions with a turn under way too, ending that turn first. Off unless asked for. */
    includeBusy?: boolean
}

export type SessionRestartAll = {
    stage: SessionRestartStage
    /** The run as last seen; kept after it ends so the page can say what came of it. */
    run: SessionRestartRun | null
    /** Why the page could not start, or could no longer watch, a run. */
    error: unknown
    /** The sessions of the run that failed: the only ones a retry names. */
    failed: SessionRestartRunResult[]
    /** Whether a question about the run is still being asked; false once it has ended or the page gave up. */
    watching: boolean
    /**
     * What the hub's own plan says this ask would do (`dryRun`), or null while
     * it is being asked and when it could not be answered. The confirm reads
     * its numbers from here: the count of *online* sessions the page happens to
     * hold is not the count a run restarts (2026-12-11 audit, R-14/C5: the page
     * promised 82 and the plan would restart 11).
     */
    preview: SessionRestartPlanCounts | null
    /** Whether the plan is being asked for right now. */
    previewing: boolean
    /**
     * The stale background-job meters the plan named, one per session — the records `clear-stale` needs. Read apart
     * from `preview.staleJobs`, which is only the count: a hub that counts them but cannot name them leaves the confirm
     * with the sentence and no button, which is the honest answer (2026-12-11 audit, I-4).
     */
    staleMeters: SessionRestartStaleJob[]
    /** The session whose meter is being cleared right now, or null. */
    clearingMeter: string | null
    /**
     * What came of the last clear, for the confirm to say: `cleared` (the record is gone), `changed` (the hub holds a
     * different record now — a reused key, a newer heartbeat — and refused, the plan having been read again) or
     * `failed` (the hub could not be asked, or answered something else).
     */
    meterClear: { sessionId: string; outcome: 'cleared' | 'changed' | 'failed' } | null
    /** Removes the record the plan named, then reads the plan again whatever came of it. */
    clearStaleMeter: (meter: SessionRestartStaleJob) => Promise<void>
    /** Asks for the plan again — `includeBusy` is the confirm's box, which changes what would be queued. */
    previewPlan: (includeBusy?: boolean) => Promise<void>
    /** Opens the confirm, and picks up a run another page left going in this namespace. */
    ask: (target?: SessionRestartTarget) => void
    /** Starts the run; a refusal is thrown for the caller's dialog to say, except "one is already running". */
    start: (options?: { includeBusy?: boolean }) => Promise<void>
    /** Asks again for the failed sessions only. */
    retryFailed: () => Promise<void>
    /** Stops the run: what is in flight finishes, nothing further is started. */
    cancel: () => Promise<void>
    /** Asks about the run again after the page stopped being able to. */
    resumeWatching: () => void
    dismiss: () => void
}

function stageOf(run: SessionRestartRun): SessionRestartStage {
    if (run.state === 'running') return 'running'
    if (run.state === 'cancelled') return 'cancelled'
    if (run.state === 'timed_out') return 'timed_out'
    return 'done'
}

/**
 * A run that has ended, as the page shows it. The hub answers for every session
 * it never started before it stops (`settleUnstartedRows`: a row is `skipped`
 * with `run_cancelled` / `run_timed_out`, never left `queued`), so a snapshot
 * that still says `queued`, `ending` or `resuming` is the one taken before the
 * end: `queued` becomes the skip it is, and the two that name what was under way
 * stop reading as "waiting" in a run nothing is waiting on any more
 * (2026-12-11 audit).
 */
function settledRun(run: SessionRestartRun): SessionRestartRun {
    if (run.state === 'running') return run
    const reason = run.state === 'cancelled' ? 'run_cancelled' : 'run_timed_out'
    let started = 0
    const results = run.results.map((result) => {
        if (result.status !== 'queued' && result.status !== 'ending' && result.status !== 'resuming') return result
        started += 1
        return { ...result, status: 'skipped' as const, code: reason, reason: undefined }
    })
    if (started === 0) return run
    // A row that was being worked on when the page stopped asking is answered for here: the run counts it as done
    // because nothing of the run is left to do it (the hub settles it the moment it ends, and this page reads it as
    // `skipped` either way).
    return { ...run, results, done: Math.min(run.total, run.done + started) }
}

/**
 * The run id a "one is already running" refusal points at. The page takes that
 * run up instead of telling the user their click failed: the click's intent —
 * these sessions restarted — is the running run's.
 */
function runInProgressId(error: unknown): string | null {
    if (!(error instanceof ApiError) || error.status !== 409 || error.code !== 'run_in_progress') return null
    try {
        const parsed = JSON.parse(error.body ?? '') as { runId?: unknown }
        return typeof parsed.runId === 'string' && parsed.runId.length > 0 ? parsed.runId : null
    } catch {
        return null
    }
}

function failedOf(run: SessionRestartRun | null): SessionRestartRunResult[] {
    return (run?.results ?? []).filter((result) => result.status === 'failed')
}

/**
 * "Restart all sessions", from the click to the last session of the run. The
 * hub carries the restarts out in its own process and this only asks how it
 * goes; a page that is closed mid-run stops asking, and the run goes on.
 *
 * Two things are load-bearing here, and both were wrong in the first cut of
 * this hook (2026-12-11 audit):
 *
 * - **Nothing outlives the page.** A watcher is a chain of `setTimeout`s and a
 *   request; the cleanup on unmount only stopped the watcher that existed when
 *   it was registered, so a `start()` whose answer landed after the dialog was
 *   closed began a new one nobody would ever stop — one request a second until
 *   the run ended, each one `setState` on a component that is gone. `generation`
 *   is bumped by every `dismiss` and by unmount, and each continuation checks it
 *   before it touches the page.
 * - **A stage is only ever the hub's word.** `cancelled` used to be entered for
 *   any error out of `cancelSessionRestartRun` — a dropped connection, a 503, a
 *   request that timed out — and the page then said "cancelled — what was in
 *   flight was not interrupted" while the hub was still ending processes, with
 *   the progress dialog closed and no way back to it.
 */
export function useSessionRestartAll(api: ApiClient | null): SessionRestartAll {
    const [stage, setStage] = useState<SessionRestartStage>('idle')
    const [run, setRun] = useState<SessionRestartRun | null>(null)
    const [error, setError] = useState<unknown>(null)
    const [watching, setWatching] = useState(false)
    const [preview, setPreview] = useState<SessionRestartPlanCounts | null>(null)
    const [previewing, setPreviewing] = useState(false)
    const [clearingMeter, setClearingMeter] = useState<string | null>(null)
    const [meterClear, setMeterClear] = useState<{ sessionId: string; outcome: 'cleared' | 'changed' | 'failed' } | null>(null)
    /**
     * The `includeBusy` the plan was last asked with. The clear below reads the plan again after it, and a page that
     * asked with the confirm's box ticked must not get the untouched numbers back under it.
     */
    const planIncludeBusyRef = useRef(false)
    const targetRef = useRef<SessionRestartTarget>({})
    const watchRef = useRef<{ stop: () => void } | null>(null)
    const askAbortRef = useRef<AbortController | null>(null)
    const previewAbortRef = useRef<AbortController | null>(null)
    /** The stage the run last came to: where a refused retry goes back to, so the progress dialog keeps its rows. */
    const settledStageRef = useRef<SessionRestartStage>('done')
    /**
     * The run being watched. Not `run.runId`: the very first question can fail, and a page that only knows the run
     * from an answer it never got has nothing to ask about again — "keep watching" would do nothing at all.
     */
    const watchedRunIdRef = useRef<string | null>(null)
    /** Whether this hook's component is still mounted: a continuation that outlived it must not touch it. */
    const mountedRef = useRef(true)
    /** Bumped by every `dismiss` and by unmount: a request answered for an older generation is not the page's. */
    const generationRef = useRef(0)

    const stopWatching = useCallback(() => {
        watchRef.current?.stop()
        watchRef.current = null
        // The current-run probe is the one request that is not part of a watcher: it is aborted here so that closing
        // the dialog does not leave it to run out its 25 s read wait with nobody listening. The plan is one more of
        // those (a dry run is read, not watched).
        askAbortRef.current?.abort()
        askAbortRef.current = null
        previewAbortRef.current?.abort()
        previewAbortRef.current = null
        setWatching(false)
        setPreviewing(false)
    }, [])

    // Closing the page (or the dialog) ends the watching here; the hub's run is its own and goes on. The generation is
    // bumped first, so a `start` / `ask` answer that lands after this does not begin a watcher of its own.
    useEffect(() => {
        mountedRef.current = true
        return () => {
            mountedRef.current = false
            generationRef.current += 1
            stopWatching()
        }
    }, [stopWatching])

    const watch = useCallback((runId: string) => {
        watchedRunIdRef.current = runId
        stopWatching()
        if (!api || !mountedRef.current) return
        const generation = generationRef.current
        const controller = new AbortController()
        let stopped = false
        let timer: ReturnType<typeof setTimeout> | null = null
        let failures = 0
        // A page that was closed (or dismissed) is not the page this answer is for: nothing here may `setState` after.
        const stale = () => stopped || !mountedRef.current || generationRef.current !== generation
        const poll = async (): Promise<void> => {
            timer = null
            if (stale()) return
            try {
                const next = settledRun(await api.getSessionRestartRun(runId, { signal: controller.signal }))
                if (stale()) return
                failures = 0
                setRun(next)
                if (next.state === 'running') {
                    timer = setTimeout(() => void poll(), SESSION_RESTART_POLL_MS)
                    return
                }
                stopWatching()
                setStage(stageOf(next))
            } catch (thrown) {
                if (stale()) return
                // A run the hub no longer keeps but remembers the end of (`410 run_expired`): the page is being told
                // how it ended, with the per-session results, not that the run is gone. Read as an answer, not as a
                // failure — retrying a run that ended half an hour ago asks the same question and gets the same 410
                // (2026-12-11 audit, R2-01).
                if (thrown instanceof ApiError && thrown.status === 410) {
                    const expired = expiredSessionRestartRun(thrown)
                    if (expired !== null) {
                        const settled = settledRun(expired)
                        setRun(settled)
                        stopWatching()
                        setStage(stageOf(settled))
                        return
                    }
                    setError(thrown)
                    stopWatching()
                    setStage('running')
                    return
                }
                // A run id this hub has never heard of (a page from before a hub restart, a stray link): asking
                // again asks the same, and the retries used to spend half a minute on it before saying so.
                if (thrown instanceof ApiError && thrown.status === 404) {
                    setError(thrown)
                    stopWatching()
                    setStage('running')
                    return
                }
                // Signed out (401) or the hub cannot say what it is running (503): asking again asks the same.
                if (thrown instanceof ApiError && (thrown.status === 401 || thrown.status === 503)) {
                    setError(thrown)
                    stopWatching()
                    // The run is still the hub's: the stage stays `running` so the page says "I cannot see it any
                    // more" next to a run it is no longer watching, and offers to ask again or to close.
                    setStage('running')
                    return
                }
                failures += 1
                if (failures >= SESSION_RESTART_POLL_RETRIES) {
                    setError(thrown)
                    stopWatching()
                    setStage('running')
                    return
                }
                // 1 s → 2 s → 4 s → 8 s → 16 s, never more than the cap: a hub that is coming back is asked again,
                // a network that is only slow is not hammered.
                const wait = Math.min(SESSION_RESTART_POLL_MS * 2 ** (failures - 1), SESSION_RESTART_POLL_MAX_MS)
                timer = setTimeout(() => void poll(), wait)
            }
        }
        watchRef.current = {
            stop: () => {
                stopped = true
                controller.abort()
                if (timer) clearTimeout(timer)
                timer = null
            }
        }
        setWatching(true)
        void poll()
    }, [api, stopWatching])

    const begin = useCallback(async (
        request: { sessionIds?: string[]; includeBusy?: boolean },
        /** The stage the page shows while the ask is on its way: `starting` from the confirm, `retrying` from a retry. */
        startingStage: 'starting' | 'retrying' = 'starting'
    ): Promise<void> => {
        if (!api) return
        const generation = generationRef.current
        setStage(startingStage)
        setError(null)
        try {
            // A session with a turn under way is left alone unless the operator asked for it in the confirm: ending a
            // turn is not something a "restart everything" should decide on its own.
            const includeBusy = request.includeBusy ?? targetRef.current.includeBusy === true
            const started = await api.runSessionRestartAll({ ...targetRef.current, includeBusy, ...request })
            // The dialog was closed (or the page left) while the ask was on its way: the run is the hub's and goes on,
            // but this page is not the one that shows it — and asking again (`ask`) picks it up through
            // `getCurrentSessionRestartRun`, which is the path that exists for it.
            if (!mountedRef.current || generationRef.current !== generation) return
            setStage('running')
            watch(started.runId)
        } catch (thrown) {
            if (!mountedRef.current || generationRef.current !== generation) return
            // A run of this namespace is already going: take it up, it is what the click would have done.
            const runningId = runInProgressId(thrown)
            if (runningId) {
                setStage('running')
                watch(runningId)
                return
            }
            // A retry was refused: the page goes back to the run whose rows it names, and says why under them. The
            // batch confirm is not what asked, so opening it would show "restart all sessions?" — the whole online
            // count and the "also restart the ones with a turn in flight" box — for a request about two sessions.
            if (startingStage === 'retrying') {
                setStage(settledStageRef.current)
                throw thrown
            }
            // The confirm dialog owns the message for this failure (it is the thing that asked), so `error` is left
            // alone here: two sources for one sentence showed it twice — in the confirm, and again in the progress
            // dialog the next time the stage moved (2026-12-11 audit).
            setStage('confirm')
            throw thrown
        }
    }, [api, watch])

    /**
     * The plan behind the confirm: what a run would restart, and why the rest are left alone. Not the count of online
     * sessions the page holds — those two numbers differ by however many sessions a restart would not touch (a turn in
     * flight, a machine without permission given by hand, a session that is not a dsh one), and the confirm promised
     * every one of them (2026-12-11 audit, R-14/C5).
     *
     * A hub that cannot answer leaves the page with no plan, and the confirm says it is estimating.
     */
    const previewPlan = useCallback(async (includeBusy = false) => {
        if (!api) {
            setPreview(null)
            return
        }
        previewAbortRef.current?.abort()
        const controller = new AbortController()
        previewAbortRef.current = controller
        const askedWith = includeBusy || targetRef.current.includeBusy === true
        planIncludeBusyRef.current = askedWith
        setPreviewing(true)
        try {
            const counts = await api.previewSessionRestartAll(
                { ...targetRef.current, includeBusy: askedWith },
                { signal: controller.signal }
            )
            if (previewAbortRef.current !== controller) return
            previewAbortRef.current = null
            setPreview(counts)
        } catch {
            if (previewAbortRef.current !== controller) return
            previewAbortRef.current = null
            // No plan: the confirm falls back to the count of online sessions and says it is an estimate.
            setPreview(null)
        } finally {
            if (previewAbortRef.current === null) setPreviewing(false)
        }
    }, [api])

    /**
     * Clears one stale background-job meter, and reads the plan again afterwards. The record is handed over whole (key,
     * generation, start, heartbeat) because that is what the hub compares: it removes the row only while its own copy
     * still says exactly this, and answers `409 job_changed` when it does not — a key reused by a newer run, or a
     * heartbeat that moved on, is a record nobody confirmed (2026-12-11 audit, I-4).
     *
     * The plan is re-read either way, and before the answer is spoken: a record that is gone must stop being listed,
     * and one that moved is a different record than the sentence next to the button.
     */
    const clearStaleMeter = useCallback(async (meter: SessionRestartStaleJob) => {
        const generation = generationRef.current
        setClearingMeter(meter.sessionId)
        setMeterClear(null)
        let outcome: 'cleared' | 'changed' | 'failed' = 'cleared'
        if (!api) {
            outcome = 'failed'
        } else {
            try {
                await api.clearStaleSessionJob(meter.sessionId, {
                    key: meter.jobKey,
                    runId: meter.runId,
                    startedAt: meter.startedAt,
                    heartbeatAt: meter.heartbeatAt
                })
            } catch (thrown) {
                // A refusal is the hub saying what it holds now, not the click failing: `job_changed` is that answer,
                // and anything else (a 403, a dropped connection) is a clear that did not land.
                outcome = thrown instanceof ApiError && thrown.code === 'job_changed' ? 'changed' : 'failed'
            }
        }
        if (!mountedRef.current || generationRef.current !== generation) return
        setClearingMeter(null)
        setMeterClear({ sessionId: meter.sessionId, outcome })
        await previewPlan(planIncludeBusyRef.current)
    }, [api, previewPlan])

    const ask = useCallback((target: SessionRestartTarget = {}) => {
        targetRef.current = target
        setError(null)
        setRun(null)
        setPreview(null)
        // A meter's answer belongs to the confirm it was given in: the next ask starts without one.
        setMeterClear(null)
        setClearingMeter(null)
        setStage('confirm')
        // The plan is asked for whatever the current-run probe says: a run already going means this confirm is not
        // shown at all, and a probe that cannot answer must not leave the confirm without its numbers.
        void previewPlan(target.includeBusy === true)
        if (!api) return
        const generation = generationRef.current
        const controller = new AbortController()
        askAbortRef.current = controller
        // A run another page left going is what this click would start: show its progress rather than a second confirm.
        void (async () => {
            try {
                const current = await api.getCurrentSessionRestartRun({ signal: controller.signal })
                if (!mountedRef.current || generationRef.current !== generation) return
                if (current && current.state === 'running') {
                    setStage('running')
                    watch(current.runId)
                }
            } catch {
                // The confirm stands on its own; a hub that cannot say falls back to the ask.
            } finally {
                if (askAbortRef.current === controller) askAbortRef.current = null
            }
        })()
    }, [api, previewPlan, watch])

    const start = useCallback(async (options?: { includeBusy?: boolean }) => {
        await begin(options === undefined ? {} : { includeBusy: options.includeBusy === true })
    }, [begin])

    const retryFailed = useCallback(async () => {
        const sessionIds = failedOf(run).map((result) => result.sessionId)
        if (sessionIds.length === 0) return
        // Where the page goes back to when the retry is refused: the run whose failed rows it just named.
        settledStageRef.current = run === null ? 'done' : stageOf(run)
        try {
            await begin({ sessionIds }, 'retrying')
        } catch (thrown) {
            // Said under the list the failures are still in, not in a confirm that asks about all of them again.
            setError(thrown)
        }
    }, [begin, run])

    const cancel = useCallback(async () => {
        const generation = generationRef.current
        if (!api) {
            stopWatching()
            setStage('cancelled')
            return
        }
        // The run being watched: `run.runId` needs the first answer to have landed, the watcher's own id does not.
        // A click that landed before that first answer used to say "cancelled — what was in flight was not
        // interrupted" while the hub's run went on untouched: the page is the only place the run is visible, and it
        // said it had stopped something it never asked to stop (2026-12-11 audit, C11).
        let runId = run?.runId ?? watchedRunIdRef.current
        if (runId === null) {
            try {
                runId = (await api.getCurrentSessionRestartRun())?.runId ?? null
            } catch {
                runId = null
            }
            if (!mountedRef.current || generationRef.current !== generation) return
            if (runId === null) {
                // Still nothing the hub would recognise: the page keeps watching, and the click can be made again once
                // there is a run to stop.
                return
            }
        }
        // The watching ends with the click: what is left is one answer from the hub, not another second of polls.
        stopWatching()
        try {
            await api.cancelSessionRestartRun(runId)
            if (!mountedRef.current || generationRef.current !== generation) return
            // 200 `{cancelling: true}`: the hub has stopped starting sessions. Read the run once so the rows say what
            // the hub says (every session it never started is `skipped` with `run_cancelled`), rather than leaving the
            // snapshot that still has them `queued`.
            setStage('cancelled')
            try {
                const next = await api.getSessionRestartRun(runId)
                if (!mountedRef.current || generationRef.current !== generation) return
                // The hub answered 200 `{cancelling: true}`: the run starts nothing more, so a row the snapshot still
                // has as `queued` (or as being worked on) is one this page is not going to see settle.
                setRun(settledRun({ ...next, state: next.state === 'running' ? 'cancelled' : next.state }))
            } catch {
                // The page still has the snapshot; `settledRun` on the way in keeps it from claiming a session is
                // being worked on in a run that has stopped.
                setRun((current) => (current === null ? null : settledRun({ ...current, state: 'cancelled' })))
            }
        } catch (thrown) {
            if (!mountedRef.current || generationRef.current !== generation) return
            // It came to an end between the click and the ask: read once where it came to, and say that instead.
            if (thrown instanceof ApiError && thrown.code === 'run_not_running') {
                try {
                    const next = await api.getSessionRestartRun(runId)
                    if (!mountedRef.current || generationRef.current !== generation) return
                    setRun(settledRun(next))
                    setStage(stageOf(next))
                    return
                } catch {
                    // Fall through: the page says it could not stop the run, which is what it just found out.
                }
            }
            // The cancel did not land, so the run may still be ending processes. Saying "cancelled" here was the worst
            // of the audit's findings: the page is the only place the run is visible, and it said the run had stopped
            // while the hub was still restarting sessions. The stage stays `running` and the page says what happened.
            setError(thrown)
            setStage('running')
        }
    }, [api, run?.runId, stopWatching])

    const resumeWatching = useCallback(() => {
        const runId = run?.runId ?? watchedRunIdRef.current
        if (runId === null) return
        setError(null)
        watch(runId)
    }, [run?.runId, watch])

    const dismiss = useCallback(() => {
        // The generation goes first: an answer that is already on its way belongs to the dialog being closed.
        generationRef.current += 1
        stopWatching()
        targetRef.current = {}
        watchedRunIdRef.current = null
        setStage('idle')
        setRun(null)
        setError(null)
        setPreview(null)
        setMeterClear(null)
        setClearingMeter(null)
    }, [stopWatching])

    return {
        stage,
        run,
        error,
        failed: failedOf(run),
        watching,
        preview,
        previewing,
        // The records behind `preview.staleJobs`: what the confirm's clear buttons act on.
        staleMeters: preview?.staleMeters ?? [],
        clearingMeter,
        meterClear,
        clearStaleMeter,
        previewPlan,
        ask,
        start,
        retryFailed,
        cancel,
        resumeWatching,
        dismiss
    }
}
