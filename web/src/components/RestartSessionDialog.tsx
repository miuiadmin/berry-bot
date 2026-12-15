import { useEffect, useState } from 'react'
import type { SessionRestartRunResult } from '@/api/client'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import type { SingleSessionRestart } from '@/hooks/useSessionRestart'
import { useTranslation } from '@/lib/use-translation'
import { restartErrorText, restartResultWords } from '@/lib/restartWords'

/**
 * "Restart this session": the question, then what the hub said came of it.
 *
 * A restart is not a request that failed when the session was left alone — the
 * hub answers `skipped` with the gate that left it (`busy_turn`,
 * `permission_needed`, `not_dsh`, …) — so the answer is said with the same words
 * the run's rows use (`restartResultWords`), not as an error.
 *
 * A turn in flight is the operator's to take: the box is off by default and the
 * request carries `includeBusy` only when it is ticked. The confirm used to
 * promise that "a turn under way goes with it" while the request never said so,
 * so the one case an operator most often asks for — restart a session that is
 * working — always answered `busy` and read as a failure of another kind
 * (2026-12-11 audit, C4).
 */
export function RestartSessionDialog(props: {
    restart: SingleSessionRestart
    sessionId: string
    sessionName: string
    machineId?: string
    machineName?: string
    /** What the hub said, as a row of a run would carry it: the same words, from one table. */
}) {
    const { t } = useTranslation()
    const { restart } = props
    const [interruptBusy, setInterruptBusy] = useState(false)
    const forcing = restart.forcing
    const settled = restart.stage === 'settled' || restart.stage === 'unknown' || restart.stage === 'unsupported'

    // A destructive default that is remembered is one click away from cutting a turn: the box goes back to "off"
    // whenever the question is asked again, however the last one was closed (the same rule the batch confirm follows).
    useEffect(() => {
        if (restart.stage === 'confirm') setInterruptBusy(false)
    }, [restart.stage])

    const asResult: SessionRestartRunResult | null = restart.outcome === null
        ? null
        : {
            sessionId: props.sessionId,
            machineId: props.machineId ?? '',
            flavor: '',
            status: restart.outcome.outcome,
            ...(restart.outcome.code === undefined ? {} : { code: restart.outcome.code }),
            ...(restart.outcome.reason === undefined ? {} : { reason: restart.outcome.reason })
        }
    const outcomeWords = asResult === null
        ? null
        : restartResultWords(t, asResult, () => props.machineName)
            ?? t(`settings.machines.restartAll.status.${asResult.status}`)

    return (
        <ConfirmDialog
            key={forcing ? 'force' : 'normal'}
            isOpen={restart.stage !== 'idle'}
            onClose={restart.dismiss}
            title={t(settled ? 'dialog.sessionRestart.result' : forcing ? 'dialog.sessionRestart.forceTitle' : 'dialog.sessionRestart.title')}
            description={settled ? props.sessionName : t(forcing ? 'dialog.sessionRestart.forceDescription' : 'dialog.sessionRestart.description', { name: props.sessionName })}
            hideConfirm={settled}
            confirmLabel={t(forcing ? 'dialog.sessionRestart.forceConfirm' : 'dialog.sessionRestart.confirm')}
            confirmingLabel={t('dialog.sessionRestart.confirming')}
            isPending={restart.stage === 'starting'}
            isConfirmDisabled={restart.busy}
            // The hub is ending a process: a page that closed here stopped listening to an answer that still comes, and
            // then showed neither the outcome nor the refreshed session — "one click, nothing said, a new process"
            // (2026-12-11 audit, C10).
            blockDismissWhilePending
            keepOpenAfterConfirm
            // Once the hub has answered there is nothing left to cancel: the secondary button closes.
            {...(settled ? { cancelLabel: t('button.close') } : {})}
            destructive
            onConfirm={() => restart.start(interruptBusy)}
        >
            {!settled && !forcing ? (
                <label className="flex items-start gap-2 text-sm text-[var(--app-fg)]">
                    <input
                        type="checkbox"
                        className="mt-0.5"
                        checked={interruptBusy}
                        disabled={restart.stage === 'starting'}
                        onChange={(event) => setInterruptBusy(event.target.checked)}
                    />
                    <span>{t('dialog.sessionRestart.interruptBusy')}</span>
                </label>
            ) : null}
            {restart.stage === 'unsupported' ? <p role="alert">{t('dialog.sessionRestart.unsupported')}</p> : null}
            {restart.stage === 'unknown' ? <p role="alert">{t('dialog.sessionRestart.unknown')}</p> : null}
            {restart.busy ? (
                <p className="mt-2 text-sm leading-snug text-[var(--app-hint)]">
                    {t('dialog.sessionRestart.busy')}
                </p>
            ) : null}
            {restart.error ? (
                <p role="alert" className="mt-2 text-sm leading-snug text-red-600 dark:text-red-400">
                    {restartErrorText(t, restart.error)}
                </p>
            ) : null}
            {settled && outcomeWords ? (
                <p
                    role="status"
                    className={`mt-2 text-sm leading-snug ${asResult?.status === 'failed'
                        ? 'text-red-600 dark:text-red-400'
                        : asResult?.status === 'restarted'
                            ? 'text-emerald-700 dark:text-emerald-400'
                            : 'text-[var(--app-hint)]'}`}
                >
                    {outcomeWords}
                </p>
            ) : null}
            {restart.askForce ? (
                <button
                    type="button"
                    className="mt-2 min-h-11 max-w-full whitespace-normal text-left text-sm text-red-600 underline dark:text-red-400"
                    onClick={restart.askForce}
                >
                    {t('dialog.sessionRestart.force')}
                </button>
            ) : null}
        </ConfirmDialog>
    )
}
