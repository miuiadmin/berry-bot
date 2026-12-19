import { ApiError, apiErrorMessage } from '@/api/client'

type Translate = (key: string, params?: Record<string, string | number>) => string

/**
 * tiann/hapi#1404: the hub refuses DELETE /sessions/:id with 409 while a
 * running attached job outlives the session — both in the route guard and in
 * SyncEngine.deleteSession (which maps the same message to 409). The delete
 * flow normally clears running jobs first, so reaching this means the session
 * summary did not show the job (stale list / race). Callers must not clear a
 * job the operator was never told about: surface it and let a retry, with the
 * refreshed copy, do the clearing.
 */
export function isAttachedJobDeleteConflict(error: unknown): boolean {
    if (!(error instanceof ApiError) || error.status !== 409) return false
    return /attached job/i.test(apiErrorMessage(error, ''))
}

/** The explicit machine `code` of a 409 body, never the `error` sentence fallback. */
function deleteConflictCode(error: ApiError): string | undefined {
    if (error.body) {
        try {
            const parsed = JSON.parse(error.body) as { code?: unknown }
            if (typeof parsed.code === 'string' && parsed.code.trim().length > 0) return parsed.code
        } catch {
            // A malformed body names no code; fall through to the error's own field.
        }
    }
    return error.code?.trim() || undefined
}

/** The hub refused a delete because a Codex resume fence has not been reconciled (`codex_resume_pending`). */
export function isCodexResumePendingConflict(error: unknown): boolean {
    return error instanceof ApiError && error.status === 409 && deleteConflictCode(error) === 'codex_resume_pending'
}

/**
 * Delete-confirm error copy. The attached-job 409 and the Codex resume fence
 * become localized, actionable sentences; every other hub refusal keeps the
 * hub's own `error` sentence (`apiErrorMessage`) instead of the raw HTTP
 * envelope, and non-API failures keep the message ConfirmDialog would have
 * shown (raw `Error.message`, or the generic copy for non-Errors).
 */
export function formatDeleteSessionError(error: unknown, t: Translate): string {
    if (isAttachedJobDeleteConflict(error)) return t('dialog.delete.attachedJobConflict')
    if (isCodexResumePendingConflict(error)) return t('dialog.delete.codexResumePending')
    if (error instanceof ApiError) return apiErrorMessage(error, t('dialog.error.default'))
    return error instanceof Error && error.message.trim().length > 0
        ? error.message
        : t('dialog.error.default')
}
