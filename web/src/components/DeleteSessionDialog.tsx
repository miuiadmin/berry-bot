import { useState } from 'react'
import type { AttachedJob } from '@berry/protocol'
import { parseAttachedJob } from '@/lib/protocolLite'
import { ApiError, apiErrorMessage, type ApiClient } from '@/api/client'
import { useIsMutating, useQuery } from '@tanstack/react-query'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { sessionArchiveMutationKey } from '@/hooks/mutations/useSessionActions'
import { isAttachedJobDeleteConflict, isCodexResumePendingConflict } from '@/lib/deleteSessionError'
import { queryKeys } from '@/lib/query-keys'
import { useTranslation } from '@/lib/use-translation'

type DeleteSessionDialogProps = {
    isOpen: boolean
    sessionId: string
    /**
     * The hub client the leftover question is asked through (`GET /sessions/:id/jobs` and the row
     * erase next to it). Null renders the dialog without that question — nothing is offered, and the
     * delete goes ahead as before.
     */
    api: ApiClient | null
    onClose: () => void
    description: string
    onConfirm: () => Promise<void>
    isPending: boolean
}

/** The 409 body as far as it can be read; a malformed one is treated as empty. */
function conflictBody(error: ApiError): Record<string, unknown> {
    try {
        const parsed: unknown = JSON.parse(error.body ?? '{}')
        return parsed !== null && typeof parsed === 'object' ? parsed as Record<string, unknown> : {}
    } catch {
        return {}
    }
}

/**
 * Confirm a session delete, and say the truth when the hub refuses.
 *
 * `DELETE /sessions/:id` answers `409 attached_job_running` while a *live* meter
 * holds the session (`code` + `job`). A `running` row whose heartbeat stopped is
 * not a reason to refuse: the hub cascades it, and the copy therefore never warns
 * about one (2026-12-11 audit, A).
 *
 * The refusal carries no `canClearStale`: the row it names is live by the read
 * that produced it, so "you may clear that stale record and retry" was a branch no
 * hub can reach (2026-12-11 audit, B).
 *
 * **Which records this dialog may erase is the hub's answer, asked first**
 * (2026-12-12 audit, B). Web was the one client that never asked: Android's delete
 * lists the session's jobs and only erases when the hub's `primaryState` says
 * `stale` (`SessionStore.clearStaleAttachedJobs`), and this dialog is the same
 * rule at the same moment — the erase entry appears only for `stale`, is offered
 * nowhere for `live` (that is work in progress; the hub's 409 names its meter) or
 * `none` (nothing to erase), and is never offered on a hub that cannot answer.
 * `primaryState` is the one verdict allowed here because it is the hub's own,
 * computed on the hub's clock from the whole projection: no window, no heartbeat
 * arithmetic, no local clock — the reader's device plays no part in deciding
 * whether a record may go.
 */
export function DeleteSessionDialog(props: DeleteSessionDialogProps) {
    // Closed dialogs (including the header's always-mounted wrapper) must not
    // subscribe to every mutation-cache notification across the session list.
    return props.isOpen ? <OpenDeleteSessionDialog key={props.sessionId} {...props} /> : null
}

function OpenDeleteSessionDialog(props: DeleteSessionDialogProps) {
    const { t } = useTranslation()
    // A row may remount, or the archive may originate in another view. Observe
    // shared progress only while this dialog needs to gate deletion.
    const isArchiving = useIsMutating({ mutationKey: sessionArchiveMutationKey(props.sessionId), exact: true }) > 0
    const api = props.api
    /*
     * The gate, asked of the hub when this dialog opens (2026-12-12 audit, B).
     *
     * `primaryState` is a verdict about an instant — `live` is work in progress, `stale` is a
     * record whose supervisor stopped reporting, `none` is no running row at all — so a cached
     * copy is a verdict about a past instant, which is exactly the thing the erase must not act
     * on. Hence `staleTime: 0` and no `gcTime`: every open asks again.
     */
    const jobs = useQuery({
        queryKey: queryKeys.sessionJobs(props.sessionId),
        queryFn: ({ signal }) => {
            if (!api) throw new Error('Session unavailable')
            return api.listSessionJobs(props.sessionId, { signal })
        },
        enabled: api !== null,
        staleTime: 0,
        gcTime: 0,
        retry: false
    })
    // Only the hub's `stale` licenses an erase, and only the `running` rows are records: a terminal
    // one is history the hub does not block on. `live` and `none` — and a hub that says nothing, or
    // an older one whose body has no `primaryState` — leave the entry away entirely: an erase the hub
    // did not name is the client's guess, and a guess is not a licence (the same rule Android's
    // `primaryVerdict != STALE` return states).
    const staleJobs = jobs.data?.primaryState === 'stale'
        ? jobs.data.jobs.filter((job) => job.status === 'running')
        : []
    // What the operator said last time does not carry into the next dialog: the box starts ticked,
    // and it is only there at all because the hub named a leftover.
    const [clearStale, setClearStale] = useState(true)

    const confirmDelete = async () => {
        try {
            if (clearStale && api !== null) {
                for (const job of staleJobs) {
                    try {
                        // Each row is erased on its own: `DELETE /sessions/:id/jobs/:key` refuses a row
                        // that started reporting again between the read above and this line, so a live
                        // meter cannot be ended here whatever this list said a moment ago.
                        await api.deleteSessionJob(props.sessionId, job.key)
                    } catch (error) {
                        // The record is already gone: the goal state, not a failure.
                        if (error instanceof ApiError && error.status === 404) continue
                        throw error
                    }
                }
            }
            await props.onConfirm()
            props.onClose()
        } catch (error) {
            // The hub names what got in the way: `attached_job_running` with the job.
            // Say which job it is instead of a generic failure.
            const conflictError = error instanceof ApiError && error.status === 409
                && (error.code === 'attached_job_running' || isAttachedJobDeleteConflict(error))
            if (conflictError) {
                const job: AttachedJob | null = parseAttachedJob(conflictBody(error).job)
                if (job) throw new Error(t('dialog.delete.liveMeter', { job: job.label }))
                throw new Error(t('dialog.delete.attachedJobConflict'))
            }
            // A Codex resume fence the hub could not reconcile wants a different
            // act from "still active": archive to confirm termination, then delete.
            if (isCodexResumePendingConflict(error)) {
                throw new Error(t('dialog.delete.codexResumePending'))
            }
            // Any other 409 keeps the hub's own `error` sentence rather than the
            // raw HTTP envelope (the dialog's previous fallback lost it).
            throw new Error(apiErrorMessage(error, t('dialog.error.default')))
        }
    }
    return (
        <ConfirmDialog
            isOpen={props.isOpen}
            onClose={props.onClose}
            title={t('dialog.delete.title')}
            description={isArchiving ? t('dialog.delete.waitingForArchiveDescription') : props.description}
            confirmLabel={t(isArchiving ? 'dialog.delete.waitingForArchive' : 'dialog.delete.confirm')}
            confirmingLabel={t('dialog.delete.confirming')}
            onConfirm={confirmDelete}
            keepOpenAfterConfirm
            isPending={props.isPending && !isArchiving}
            isConfirmDisabled={isArchiving}
            destructive
            centerTitle
        >
            {staleJobs.length > 0 ? (
                <label className="flex items-start gap-2 text-sm text-[var(--app-fg)]">
                    <input
                        type="checkbox"
                        className="mt-0.5"
                        checked={clearStale}
                        disabled={props.isPending}
                        onChange={(event) => setClearStale(event.target.checked)}
                    />
                    <span>
                        {staleJobs.length === 1
                            ? t('dialog.delete.clearStaleJob', { job: staleJobs[0]?.label ?? '' })
                            : t('dialog.delete.clearStaleJobs', { n: staleJobs.length })}
                    </span>
                </label>
            ) : null}
        </ConfirmDialog>
    )
}
