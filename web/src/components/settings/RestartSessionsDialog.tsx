import { useEffect, useRef, useState } from 'react'
import type { SessionRestartRunResult } from '@/api/client'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { SESSION_RESTART_RETRY_COOLDOWN_MS, type SessionRestartAll } from '@/hooks/useSessionRestartAll'
import { useTranslation } from '@/lib/use-translation'
import { gateOf, restartErrorText, restartResultWords, restartSkipWords } from '@/lib/restartWords'
import { deadlinePassed } from '@berry/protocol/wait'

const RESTART_POLL_MS = 1000

export { restartResultWords, gateOf } from '@/lib/restartWords'

function statusClass(result: SessionRestartRunResult): string {
    if (gateOf(result) === 'permission_needed') return 'text-[var(--app-hint)]'
    if (result.status === 'failed') return 'text-red-600 dark:text-red-400'
    if (result.status === 'restarted') return 'text-emerald-700 dark:text-emerald-400'
    return 'text-[var(--app-hint)]'
}

/**
 * The session the run is on now: the one whose process is being ended or opened
 * again. Only while the run is `running` — a run that has ended is not ending
 * anything, however its last snapshot read, and a row stuck on `ending` made the
 * page say "current: <session>" for ever in a run that was over (2026-12-11
 * audit).
 */
function currentResult(run: SessionRestartAll['run']): SessionRestartRunResult | null {
    if (!run || run.state !== 'running') return null
    return run.results.find((result) => result.status === 'ending' || result.status === 'resuming') ?? null
}

/** Seconds left until `until`, ticking; 0 once it is past. */
function useSecondsLeft(until: number | null): number {
    const [now, setNow] = useState(() => Date.now())
    useEffect(() => {
        if (until === null) return
        setNow(Date.now())
        const timer = setInterval(() => {
            const left = until - Date.now()
            setNow(Date.now())
            if (left <= 0) clearInterval(timer)
        },RESTART_POLL_MS)
        return () => clearInterval(timer)
    }, [until])
    if (until === null) return 0
    return Math.max(0, Math.ceil((until - now) / 1000))
}

/**
 * "Restart all sessions": one confirm that says how many sessions it takes and
 * that a turn in flight goes with them, then the run itself, session by
 * session, until it ends. The hub does the restarting; this only asks how it
 * goes and offers the two things a page can do about it — cancel the rest, or
 * ask again for what failed.
 *
 * Screen readers get the run twice over, on purpose (2026-12-11 audit):
 *
 * - The **description** is one static sentence. It used to be the progress line
 *   itself, and Radix binds the description as `aria-describedby`, so every poll
 *   re-read the whole dialog — and read "12/82 · current: …" out loud once a
 *   second, which no one can follow for an 82-session run.
 * - The **progress** is announced from one `sr-only` live region that changes
 *   only when the session being worked on changes, when the stage changes, or
 *   every ten sessions. Everything visible is `aria-hidden`, so the visual count
 *   and the spoken one do not both fire.
 */
export function RestartSessionsDialog(props: {
    restart: SessionRestartAll
    /**
     * How many sessions the page holds as online in this ask's scope — the
     * ceiling, not the number a run restarts. The confirm's number comes from
     * the hub's own plan (`restart.preview`, `dryRun`); this one is what the
     * page can say when the plan could not be read.
     */
    onlineCount: number
    machineName?: (machineId: string) => string | undefined
    sessionName?: (sessionId: string) => string | undefined
}) {
    const { t, locale } = useTranslation()
    const { restart } = props
    const [cancelling, setCancelling] = useState(false)
    const [interruptBusy, setInterruptBusy] = useState(false)
    const contentRef = useRef<HTMLDivElement | null>(null)
    // Counts are read in the page's numerals, not in whatever the browser defaults to for a bare number.
    const count = (value: number) => new Intl.NumberFormat(locale).format(value)
    const machineName = props.machineName ?? (() => undefined)
    // A session the page's list does not hold (archived, another namespace's run): say the tail of its id, which reads
    // as an identifier rather than as a name cut off mid-word.
    const sessionName = (sessionId: string) => props.sessionName?.(sessionId) ?? `…${sessionId.slice(-6)}`

    const confirming = restart.stage === 'confirm' || restart.stage === 'starting'
    const run = restart.run
    const current = currentResult(run)

    // What the hub's plan says this ask would do. The count of online sessions is only what the page can offer when the
    // plan could not be read: the two differ by every session a restart would leave alone — a turn in flight, a machine
    // whose "Documents" dialog nobody has answered, a session that is not a dsh one — and the confirm used to promise
    // the larger one (2026-12-11 audit, R-14/C5).
    const plan = restart.preview
    const planDescription = plan === null
        ? t(
            props.onlineCount === 1
                ? 'settings.machines.restartAll.description.one'
                : 'settings.machines.restartAll.description.other',
            { count: count(props.onlineCount) }
        )
        : t('settings.machines.restartAll.plan.counts', {
            queued: count(plan.queued),
            online: count(props.onlineCount),
            skipped: count(plan.skipped)
        })
    // The two or three gates that leave the most sessions alone: "11 of 82" without a reason reads as a bug.
    const planReasons = plan === null
        ? null
        : Object.entries(plan.byReason)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 3)
            .map(([reason, howMany]) => {
                const words = restartSkipWords(t, reason, { machine: t('settings.machines.restartAll.plan.someMachine') })
                return words === null ? null : `${count(howMany)} · ${words}`
            })
            .filter((line): line is string => line !== null)
    const planReasonsLine = planReasons !== null && planReasons.length > 0
        ? t('settings.machines.restartAll.plan.reasons', { reasons: planReasons.join('; ') })
        : null
    // A session queued here whose background-job meter still says `running` although its supervisor stopped reporting
    // long ago: the restart does not clear it, and a confirm that said nothing left the operator to find the chip
    // still there afterwards, with no way to tell that from a restart that did not come off (2026-12-11 audit, I-4).
    const staleJobCount = plan?.staleJobs ?? 0
    const staleJobsLine = staleJobCount > 0
        ? t('settings.machines.restartAll.plan.staleJobs', { count: count(staleJobCount) })
        : null
    // The records behind that count, when the hub names them: each is a row the operator can remove here, because a
    // restart will not, and a sentence that said so and stopped left the meter there with nothing to do about it
    // (2026-12-11 audit, I-4).
    const staleMeters = restart.staleMeters
    // What came of the last clear, said next to the list it was pressed in. `changed` is not a failure: the hub holds a
    // different record now, and the plan has just been read again under this line.
    const meterClear = restart.meterClear
    const meterClearLine = meterClear === null
        ? null
        : t(`settings.machines.restartAll.staleJobs.${meterClear.outcome}`, { name: sessionName(meterClear.sessionId) })

    // A destructive default that is remembered is one click away from interrupting every turn on the hub: the box goes
    // back to "off" whenever the confirm is closed, however it was closed (2026-12-11 audit).
    useEffect(() => {
        if (!confirming) setInterruptBusy(false)
    }, [confirming])

    // The two dialogs swap in one render and neither has a `DialogTrigger`, so Radix hands focus back to the page body
    // when the confirm closes: a keyboard user starts outside the modal they are now looking at. Put focus back on the
    // dialog whenever the stage moves and nothing inside it has it (2026-12-11 audit).
    useEffect(() => {
        if (confirming || restart.stage === 'idle') return
        const active = document.activeElement
        if (active === null || active === document.body) contentRef.current?.focus()
    }, [confirming, restart.stage])

    const progressLine = run
        ? current
            ? t('settings.machines.restartAll.progress', {
                done: count(run.done),
                total: count(run.total),
                name: sessionName(current.sessionId)
            })
            : t('settings.machines.restartAll.progressCount', { done: count(run.done), total: count(run.total) })
        : t('settings.machines.restartAll.starting')

    // The count in the live region is coarsened to about ten steps: a spoken "1/82, 2/82, 3/82…" is a queue of
    // utterances no one can keep up with, and it interrupts everything else the reader is saying. A run of ten or
    // fewer sessions is spoken exactly — there is nothing to coarsen.
    const bucket = Math.max(1, Math.floor((run?.total ?? 0) / 10))
    const spokenDone = Math.floor((run?.done ?? 0) / bucket) * bucket
    let announcement = t('settings.machines.restartAll.starting')
    if (run && restart.stage === 'cancelled') announcement = t('settings.machines.restartAll.cancelledNote')
    else if (run && restart.stage === 'timed_out') announcement = t('settings.machines.restartAll.timedOutNote')
    else if (run && restart.stage === 'done') {
        announcement = t('settings.machines.restartAll.live.done', { done: count(run.done), total: count(run.total) })
    } else if (run && current !== null) {
        announcement = t('settings.machines.restartAll.progress', {
            done: count(spokenDone),
            total: count(run.total),
            name: sessionName(current.sessionId)
        })
    } else if (run) {
        announcement = t('settings.machines.restartAll.progressCount', { done: count(spokenDone), total: count(run.total) })
    }

    // The hub restarts one session at most every 30 s (`minIntervalMs`). A run that just finished is inside that window
    // for every session it touched, so a retry pressed now is refused for all of them — the button says how long is
    // left instead of failing (2026-12-11 audit).
    const terminalStage = restart.stage === 'done' || restart.stage === 'cancelled' || restart.stage === 'timed_out'
    const cooldownUntil = terminalStage && run?.finishedAt !== undefined
        ? run.finishedAt + SESSION_RESTART_RETRY_COOLDOWN_MS
        : null
    const secondsLeft = useSecondsLeft(cooldownUntil !== null && !deadlinePassed(cooldownUntil, Date.now()) ? cooldownUntil : null)
    const retryBusy = restart.stage === 'retrying'

    // One button, always mounted, whatever the stage: Cancel, then "ask again", then Close. A footer that is unmounted
    // between stages is a footer that drops the focus it held.
    let secondaryLabel = t('button.close')
    let secondaryOnClick: () => void = restart.dismiss
    let secondaryDisabled = false
    if (restart.stage === 'running' && restart.error) {
        secondaryLabel = t('settings.machines.restartAll.keepWatching')
        secondaryOnClick = restart.resumeWatching
    } else if (restart.stage === 'running') {
        secondaryLabel = t(cancelling ? 'settings.machines.restartAll.cancelling' : 'settings.machines.restartAll.cancel')
        secondaryDisabled = cancelling
        secondaryOnClick = () => {
            setCancelling(true)
            void restart.cancel().finally(() => setCancelling(false))
        }
    }

    return (
        <>
            <ConfirmDialog
                isOpen={confirming}
                onClose={restart.dismiss}
                title={t('settings.machines.restartAll.title')}
                description={planDescription}
                confirmLabel={t('settings.machines.restartAll.confirm')}
                confirmingLabel={t('settings.machines.restartAll.confirming')}
                isPending={restart.stage === 'starting'}
                // The run outlives this dialog: closing it here would leave a restart going with nothing to show it.
                blockDismissWhilePending
                keepOpenAfterConfirm
                destructive
                // The refusal is said here, in the page's language: the confirm is what asked, and letting it through
                // untouched showed the hub's English sentence (`Restarting every session is only available to the hub
                // owner`) under a Chinese dialog — the words `restartErrorText` has were unreachable on this path
                // (2026-12-11 audit, C6). `ConfirmDialog` prints a plain `Error` as it is.
                onConfirm={() => restart.start({ includeBusy: interruptBusy }).catch((error: unknown) => {
                    throw new Error(restartErrorText(t, error))
                })}
            >
                <div className="flex flex-col gap-1.5">
                    <label className="flex items-start gap-2 text-sm text-[var(--app-fg)]">
                        <input
                            type="checkbox"
                            className="mt-0.5"
                            checked={interruptBusy}
                            // Ticking it changes what would be queued, so the plan is asked again with it: a number
                            // that does not move when the box does would be the wrong number for the ask that follows.
                            onChange={(event) => {
                                setInterruptBusy(event.target.checked)
                                void restart.previewPlan(event.target.checked)
                            }}
                        />
                        <span>{t('settings.machines.restartAll.interruptBusy')}</span>
                    </label>
                    {planReasonsLine ? (
                        <p className="text-xs leading-snug text-[var(--app-hint)]">{planReasonsLine}</p>
                    ) : null}
                    {staleJobsLine ? (
                        <p data-testid="restart-stale-jobs" className="text-xs leading-snug text-[var(--app-hint)]">{staleJobsLine}</p>
                    ) : null}
                    {staleMeters.length > 0 ? (
                        <ul
                            role="list"
                            aria-label={t('settings.machines.restartAll.staleJobs.list')}
                            data-testid="restart-stale-meters"
                            className="mt-0.5 flex flex-col gap-1"
                        >
                            {staleMeters.map((meter) => {
                                const name = sessionName(meter.sessionId)
                                const clearing = restart.clearingMeter === meter.sessionId
                                return (
                                    <li key={meter.sessionId} className="flex items-center justify-between gap-2">
                                        {/* For the eye: the button below carries the name in its own label, and a row
                                            read twice ("Session A", then "clear Session A's record") is one sentence
                                            too many in a dialog a reader is already listening to. */}
                                        <span aria-hidden="true" className="min-w-0 truncate text-xs text-[var(--app-fg)]">{name}</span>
                                        <Button
                                            type="button"
                                            variant="outline"
                                            size="sm"
                                            data-testid="restart-clear-stale"
                                            // The name is in the button's own label: a list of identical "Clear the
                                            // record" buttons tells a screen reader nothing about which one it is on.
                                            aria-label={t('settings.machines.restartAll.staleJobs.clearFor', { name })}
                                            // One clear at a time: two in flight would both re-read the plan, and the
                                            // second read would answer the first click. Not while the run is being
                                            // started either — the numbers under it are already on their way.
                                            disabled={restart.clearingMeter !== null || restart.stage === 'starting'}
                                            onClick={() => void restart.clearStaleMeter(meter)}
                                        >
                                            {clearing
                                                ? t('settings.machines.restartAll.staleJobs.clearing')
                                                : t('settings.machines.restartAll.staleJobs.clear')}
                                        </Button>
                                    </li>
                                )
                            })}
                        </ul>
                    ) : null}
                    {meterClearLine ? (
                        <p
                            role="status"
                            data-testid="restart-stale-result"
                            className={`text-xs leading-snug ${meterClear?.outcome === 'failed' ? 'text-red-600 dark:text-red-400' : 'text-[var(--app-hint)]'}`}
                        >
                            {meterClearLine}
                        </p>
                    ) : null}
                </div>
            </ConfirmDialog>

            <Dialog
                open={!confirming && restart.stage !== 'idle'}
                onOpenChange={(open) => {
                    if (!open) restart.dismiss()
                }}
            >
                <DialogContent
                    ref={contentRef}
                    tabIndex={-1}
                    className="flex max-h-[min(85vh,calc(var(--app-viewport-height,100dvh)-24px))] max-w-md flex-col gap-3"
                >
                    <DialogHeader className="shrink-0">
                        <DialogTitle>{t('settings.machines.restartAll.progressTitle')}</DialogTitle>
                        <DialogDescription className="mt-1">
                            {t('settings.machines.restartAll.progressDescription')}
                        </DialogDescription>
                    </DialogHeader>

                    {/* The one live region. Outside the description on purpose: a live region inside it is read as part
                        of `aria-describedby`, so every update re-reads the dialog. */}
                    <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
                        {announcement}
                    </span>

                    <div
                        role="region"
                        aria-label={t('settings.machines.restartAll.progressList')}
                        tabIndex={0}
                        className="min-h-0 flex-1 overflow-y-auto overscroll-contain rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]"
                    >
                        {/* For the eye only; the live region above is what is spoken. */}
                        <div aria-hidden="true" className="px-2 pb-1 text-xs text-[var(--app-hint)]">
                            {progressLine}
                        </div>
                        <ul role="list" className="flex flex-col">
                            {(run?.results ?? []).map((result) => {
                                const detail = restartResultWords(t, result, machineName)
                                const status = t(`settings.machines.restartAll.status.${result.status}`)
                                const name = sessionName(result.sessionId)
                                // The reason the session was left alone is the useful half of the row, and it is a
                                // separate line: `aria-label` alone left a reader with "S · Left alone" and no way to
                                // hear why (2026-12-11 audit, C13).
                                const detailId = `restart-session-detail-${result.sessionId}`
                                return (
                                    <li
                                        key={result.sessionId}
                                        data-testid="restart-session-row"
                                        // The status sits at the far end of the row from the name, and the same word
                                        // repeats down the list: without this a reader says "Left alone, left alone"
                                        // and never says which session.
                                        aria-label={`${name} · ${status}`}
                                        {...(detail ? { 'aria-describedby': detailId } : {})}
                                        title={result.sessionId}
                                        className="flex items-start justify-between gap-3 px-2 py-1.5"
                                    >
                                        <div className="min-w-0">
                                            <div className="truncate text-sm text-[var(--app-fg)]">{name}</div>
                                            {detail ? (
                                                <div
                                                    id={detailId}
                                                    className={`mt-0.5 text-xs leading-snug ${statusClass(result)}`}
                                                    // The hub's own sentence stays reachable (hover) while the words
                                                    // on the line are the page's: it names the internal id and the
                                                    // millisecond count, which is detail, not a sentence to read first
                                                    // (2026-12-11 audit).
                                                    title={result.reason !== undefined && result.reason !== detail ? result.reason : undefined}
                                                >
                                                    {detail}
                                                </div>
                                            ) : null}
                                        </div>
                                        <span aria-hidden="true" className={`shrink-0 text-xs ${statusClass(result)}`}>
                                            {status}
                                        </span>
                                    </li>
                                )
                            })}
                        </ul>
                    </div>

                    {restart.stage === 'cancelled' ? (
                        <div className="shrink-0 text-xs leading-snug text-[var(--app-hint)]">
                            {t('settings.machines.restartAll.cancelledNote')}
                        </div>
                    ) : null}

                    {restart.stage === 'timed_out' ? (
                        <div className="shrink-0 text-xs leading-snug text-[var(--app-hint)]">
                            {t('settings.machines.restartAll.timedOutNote')}
                        </div>
                    ) : null}

                    {restart.error ? (
                        <div role="alert" className="shrink-0 text-sm leading-snug text-red-600 dark:text-red-400">
                            {restartErrorText(t, restart.error)}
                        </div>
                    ) : null}

                    <div className="flex shrink-0 flex-wrap justify-end gap-2">
                        <Button type="button" variant="secondary" disabled={secondaryDisabled} onClick={secondaryOnClick}>
                            {secondaryLabel}
                        </Button>
                        {restart.failed.length > 0 ? (
                            <Button
                                type="button"
                                variant="outline"
                                disabled={retryBusy || secondsLeft > 0}
                                title={secondsLeft > 0
                                    ? t('settings.machines.restartAll.retryWaiting', { seconds: secondsLeft })
                                    : undefined}
                                onClick={() => void restart.retryFailed()}
                            >
                                {retryBusy
                                    ? t('settings.machines.restartAll.retrying')
                                    : secondsLeft > 0
                                        ? t('settings.machines.restartAll.retryWaiting', { seconds: secondsLeft })
                                        : t(
                                            restart.failed.length === 1
                                                ? 'settings.machines.restartAll.retryFailed.one'
                                                : 'settings.machines.restartAll.retryFailed.other',
                                            { count: count(restart.failed.length) }
                                        )}
                            </Button>
                        ) : null}
                    </div>
                </DialogContent>
            </Dialog>
        </>
    )
}
