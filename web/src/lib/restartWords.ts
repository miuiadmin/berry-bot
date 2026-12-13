import {
    ApiError,
    SESSION_EXPIRED_MESSAGE,
    apiErrorMessage,
    type SessionRestartResponse,
    type SessionRestartRunResult
} from '@/api/client'

export type Translate = (key: string, params?: Record<string, string | number>) => string

/**
 * Every code the hub can put on a row of a restart run it left alone, in one
 * list.
 *
 * The hub names a gate with a code and never with the page's language. The
 * codes come from two tables that have to agree with each other:
 *
 * - `RestartSkipReason`, `hub/src/sync/restartPlan.ts` — what a plan (and so
 *   every row of a batch run) can decide, including the two codes a run adds
 *   for the sessions it never started (`run_cancelled`, `run_timed_out`).
 * - `restartBlockedBy`, `hub/src/sync/syncEngine.ts` — the single-session
 *   gates, which add `busy`, `no_machine`, `not_idle` and `end_in_flight`, and
 *   `restartSessionOnce`, which answers `session_not_found` for a row that is
 *   gone.
 *
 * 2026-12-11 audit: the page kept this list by hand next to the hub's and four
 * of them had never been added (`busy`, `no_machine`, `retry_pending`,
 * `session_not_found`), so a Chinese page showed the bare code. `busy` was not
 * theoretical: `restartSessionNow` asks `restartBlockedBy` with
 * `includeBusy: true` for every session that is running, so a session that
 * became busy between the plan and the run lands on it even when the operator
 * never ticked "also restart the ones with a turn in flight".
 *
 * A code that is here but unknown to the page still shows the hub's own words
 * (`restartResultWords`), which is the reason even when it is English prose. A
 * code the hub sends and this list does not have is the bug the test below
 * exists to catch.
 */
export const RESTART_SKIP_CODES = [
    // `RestartSkipReason` — the plan's table.
    'not_running',
    'archived',
    'not_dsh',
    'not_runner_started',
    'pty',
    'shared_process',
    'no_resume_target',
    'busy_turn',
    'agent_request_pending',
    'derived_tool_work',
    'session_job_running',
    'history_action_in_flight',
    'archived_fork_pending',
    'opencode_rewind_pending',
    'stop_in_flight',
    'machine_offline',
    'runner_not_on_installed_build',
    'runner_build_changed',
    'permission_needed',
    'over_cap',
    'run_cancelled',
    'run_timed_out',
    'restart_too_soon',
    // `restartBlockedBy` — the single-session gates the plan does not name.
    'busy',
    'no_machine',
    'not_idle',
    'end_in_flight',
    // `restartSessionOnce` — the row is gone.
    'session_not_found'
] as const

/**
 * Every code the hub can put on a row that failed, in one list. These are
 * `restartSessionOnce`'s outcomes (`code` on a `failed` receipt), the refusal
 * it throws out of `restartSessionNow` (`restart_too_soon`,
 * `restart_disabled`), the route's own `invalid_permission_mode`, and the code
 * the run itself writes when a restart threw something else.
 *
 * 2026-12-11 audit: a failed row showed `result.reason`, which is English prose
 * with an internal id and a millisecond count in it
 * (`session X was restarted 1200 ms ago; …`). The words are here instead, and
 * the hub's sentence stays available as the row's detail.
 */
export const RESTART_FAILURE_CODES = [
    'restart_too_soon',
    'restart_disabled',
    'restart_in_flight_failed',
    'restart_failed',
    'mark_not_written',
    'process_end_refused',
    'socket_left',
    'process_not_ended',
    'session_not_resumed',
    'invalid_permission_mode'
] as const

const SKIP_PREFIX = 'settings.machines.restartAll.skip.'
const FAILED_PREFIX = 'settings.machines.restartAll.failed.'

const skipCodes: ReadonlySet<string> = new Set(RESTART_SKIP_CODES)
const failureCodes: ReadonlySet<string> = new Set(RESTART_FAILURE_CODES)

/** The page's words for a code a session was left alone with, or null when it has none. */
export function restartSkipWords(t: Translate, code: string | undefined, params?: Record<string, string | number>): string | null {
    if (code === undefined || !skipCodes.has(code)) return null
    return t(`${SKIP_PREFIX}${code}`, params)
}

/** The page's words for a code a session failed with, or null when it has none. */
export function restartFailureWords(t: Translate, code: string | undefined): string | null {
    if (code === undefined || !failureCodes.has(code)) return null
    return t(`${FAILED_PREFIX}${code}`)
}

/**
 * The hub's code of a session left alone: the code it gave when it ran the
 * restart, or — for a session the plan left alone before the run started — the
 * gate it named as the reason, which is the same word.
 */
export function gateOf(result: SessionRestartRunResult): string | undefined {
    return result.code ?? result.reason
}

/**
 * What a row of the run says under its session's name: why it was left alone,
 * or what went wrong. `permission_needed` is not a failure and is not said as
 * one — nothing is broken; this machine has not been told yet that the hub may
 * touch the session's files, and one allowed window on it settles that for all
 * of them (W-company-machine).
 */
export function restartResultWords(
    t: Translate,
    result: SessionRestartRunResult,
    machineName: (machineId: string) => string | undefined
): string | null {
    const gate = gateOf(result)
    if (gate === 'permission_needed') {
        return t('settings.machines.restartAll.skip.permission_needed', {
            machine: machineName(result.machineId) ?? result.machineId
        })
    }
    if (result.status === 'skipped') {
        // The code is the reason in the page's language; the hub's sentence (when it gave one) is only a fallback
        // for a gate this build of the page has not learned yet.
        return restartSkipWords(t, gate) ?? result.reason ?? result.code ?? t('settings.machines.restartAll.skip.other')
    }
    if (result.status === 'failed') {
        return restartFailureWords(t, gate) ?? restartFailureWords(t, result.code) ?? result.reason ?? result.code ?? null
    }
    return null
}

/**
 * The hub's receipt inside a refusal.
 *
 * A restart of one session is not a request that failed when the session was
 * left alone: the hub answers `{ok: false, outcome: 'skipped', reason, code}`
 * with the status of the gate (409/429/503) or of the failure (502), and
 * `request()` throws every non-2xx answer as an `ApiError`. Reading the body
 * back is what makes those answers say why — the status alone is one word for
 * several gates, and the page said the wrong one for each of them
 * (2026-12-11 audit, C3/C8: a busy session was explained as "a run is already
 * under way", a machine that is offline as "restarting is switched off").
 */
export function restartReceiptOf(error: unknown): SessionRestartResponse | null {
    if (!(error instanceof ApiError) || error.body === undefined) return null
    let parsed: unknown
    try {
        parsed = JSON.parse(error.body)
    } catch {
        return null
    }
    if (parsed === null || typeof parsed !== 'object') return null
    const receipt = parsed as { outcome?: unknown; reason?: unknown; code?: unknown; ms?: unknown }
    if (receipt.outcome !== 'restarted' && receipt.outcome !== 'skipped' && receipt.outcome !== 'failed') return null
    return {
        ok: receipt.outcome === 'restarted',
        outcome: receipt.outcome,
        ...(typeof receipt.reason === 'string' ? { reason: receipt.reason } : {}),
        ...(typeof receipt.code === 'string' ? { code: receipt.code } : {}),
        ...(typeof receipt.ms === 'number' ? { ms: receipt.ms } : {})
    }
}

/**
 * What a receipt says about a restart that did not happen, in the page's
 * language — the same words a row of a run uses (`restartResultWords`), since
 * the gates are the same table. Null for a receipt that says the session was
 * restarted: that is not an error and is said elsewhere.
 */
export function restartReceiptWords(
    t: Translate,
    receipt: SessionRestartResponse,
    machineName: (machineId: string) => string | undefined = () => undefined,
    machineId = ''
): string | null {
    if (receipt.outcome === 'restarted') return null
    return restartResultWords(t, {
        sessionId: '',
        machineId,
        flavor: '',
        status: receipt.outcome,
        ...(receipt.reason === undefined ? {} : { reason: receipt.reason }),
        ...(receipt.code === undefined ? {} : { code: receipt.code })
    }, machineName)
}

/**
 * Why the page could not start, or could no longer watch, a run — in the
 * page's language.
 *
 * `apiErrorMessage` puts the hub's own `error` string first, and for this
 * endpoint those are English prose about the hub's internals (`Run not found`,
 * `Restarting every session is only available to the hub owner`). A reader of
 * the Chinese page then gets a sentence they cannot act on, and a 404 that says
 * nothing about what to do next. The code (or, when the hub gave none, the
 * status) is the part that is the same everywhere; the words for it are here,
 * and the hub's sentence stays as the last resort for a code this build has not
 * learned yet (2026-12-11 audit).
 *
 * The order matters, and it was the wrong way round: a restart the hub *ran*
 * and left alone answers with an outcome, not with an error — 409 `busy`,
 * 503 `machine_offline`, 404 `session_not_found`, 502 `process_not_ended` —
 * and reading the status first explained each of them as something else
 * (2026-12-11 audit, C3/C8). The receipt in the body is asked first; the status
 * is only for an answer that carries none.
 */
export function restartErrorText(t: Translate, error: unknown): string {
    const fallback = t('settings.machines.restartAll.error')
    // A receipt: the session was left alone or the restart failed, and the hub said which gate. The same table the
    // rows of a run use, so a single restart and a batch row read the same.
    const receipt = restartReceiptOf(error)
    if (receipt !== null) {
        const words = restartReceiptWords(t, receipt)
        if (words !== null) return words
    }
    if (!(error instanceof ApiError)) {
        // Signed out while asking: `request()` throws a plain `Error` for that, not an `ApiError`, and the reader was
        // shown the hub's English sentence (2026-12-11 audit, C15).
        return apiErrorMessage(error, fallback) === SESSION_EXPIRED_MESSAGE
            ? t('settings.machines.restartAll.error.unauthorized')
            : apiErrorMessage(error, fallback)
    }
    const byCode: Record<string, string> = {
        namespace_forbidden: 'settings.machines.restartAll.error.namespaceForbidden',
        access_denied: 'settings.machines.restartAll.error.accessDenied',
        hub_not_connected: 'settings.machines.restartAll.error.hubNotConnected',
        restart_disabled: 'settings.machines.restartAll.error.restartDisabled',
        run_in_progress: 'settings.machines.restartAll.error.runInProgress',
        run_not_found: 'settings.machines.restartAll.error.runNotFound',
        run_expired: 'settings.machines.restartAll.error.runExpired',
        run_not_running: 'settings.machines.restartAll.error.runNotRunning',
        body_too_large: 'settings.machines.restartAll.error.bodyTooLarge',
        invalid_permission_mode: 'settings.machines.restartAll.error.invalidPermissionMode',
        restart_too_soon: 'settings.machines.restartAll.error.restartTooSoon',
        session_not_found: 'settings.machines.restartAll.error.sessionNotFound',
        unauthorized: 'settings.machines.restartAll.error.unauthorized',
    }
    const byStatus: Record<number, string> = {
        400: 'settings.machines.restartAll.error.badRequest',
        401: 'settings.machines.restartAll.error.unauthorized',
        403: 'settings.machines.restartAll.error.namespaceForbidden',
        404: 'settings.machines.restartAll.error.runNotFound',
        410: 'settings.machines.restartAll.error.runExpired',
        409: 'settings.machines.restartAll.error.runInProgress',
        429: 'settings.machines.restartAll.error.restartTooSoon',
        502: 'settings.machines.restartAll.failed.restart_failed',
        503: 'settings.machines.restartAll.error.restartDisabled',
    }
    const key = (error.code === undefined ? undefined : byCode[error.code]) ?? byStatus[error.status]
    if (key !== undefined) return t(key)
    // The hub's own sentence when it wrote one — and never the bare code, which is what `apiErrorMessage` falls back
    // to: `server_error` is not a sentence, and saying it to the reader says nothing about what to do next.
    const message = apiErrorMessage(error, fallback)
    return message === (error.code ?? '').trim() ? fallback : message
}
