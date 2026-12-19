/**
 * A lifecycle write (delete or archive) the data layer refused because another
 * action holds the session, carrying the `code` the HTTP layer answers with.
 *
 * `DELETE /sessions/:id` asks two questions before deleting — is the session
 * active, and does a *live* attached job hold the record — and then calls the
 * data layer, which asks the same two questions again. Both sides must answer
 * one shape: the client classifies a 409 by `code` (web `parseErrorCode`, iOS
 * `machineCode`, Android `parseErrorCode`), so a 409 that only carried a
 * sentence would land as "uncategorised" — or, worse, have a word out of that
 * sentence read back as a code. The code therefore travels on the error, not in
 * its wording (2026-12-12 audit).
 */
export type SessionDeleteConflictCode =
    | 'session_active'
    | 'attached_job_running'
    | 'codex_resume_pending'
    | 'history_action_in_flight'
    | 'archived_fork_pending'

/** One sentence per code, so the guard and the catch behind it say the same thing. */
export const SESSION_DELETE_CONFLICT_MESSAGES = {
    session_active: 'Cannot delete active session. Archive it first.',
    attached_job_running: 'Cannot delete a session while an attached job is running. Complete or clear it first.',
    codex_resume_pending: 'Codex resume startup is unconfirmed; archive to confirm termination before deleting.',
    history_action_in_flight: 'Conversation history action already in progress; retry after it finishes',
    archived_fork_pending: 'Archived fork is pending; reconcile it before deleting the source'
} as const satisfies Record<SessionDeleteConflictCode, string>

export class SessionDeleteConflict extends Error {
    constructor(readonly code: SessionDeleteConflictCode, message: string) {
        super(message)
        this.name = 'SessionDeleteConflict'
    }
}
