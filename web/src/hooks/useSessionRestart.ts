import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { ApiError, type ApiClient, type SessionRestartResponse } from '@/api/client'
import { queryKeys } from '@/lib/query-keys'
import { restartReceiptOf } from '@/lib/restartWords'

/**
 * Where the page is with one session's restart: nothing open (`idle`), asking
 * (`confirm`), the ask on its way (`starting`), or the hub has answered
 * (`settled`), the answer is missing (`unknown`) or a legacy hub rejected force (`unsupported`).
 */
export type SingleSessionRestartStage = 'idle' | 'confirm' | 'starting' | 'settled' | 'unknown' | 'unsupported'

export type SingleSessionRestart = {
    stage: SingleSessionRestartStage
    /** What the hub said the restart came to. */
    outcome: SessionRestartResponse | null
    /** Why the page could not ask, in the hub's words: mapped by `restartErrorText` where it has words of its own. */
    error: unknown
    /**
     * A run of "restart every session" is going in this namespace. The hub
     * refuses a second run (`run_in_progress`) and would make a single restart
     * race the run's own end→resume of this session, so the page does not ask
     * while one is going.
     */
    busy: boolean
    ask: () => void
    askForce?: () => void
    forcing?: boolean
    /** `includeBusy` takes the interruption: a turn in flight is ended first (`POST …/restart` `{includeBusy: true}`). */
    start: (includeBusy?: boolean) => Promise<void>
    dismiss: () => void
}

/**
 * Whether a run of "restart every session" is going in this namespace — or
 * null when this page cannot tell.
 *
 * The question is a courtesy, not a gate. `GET
 * /api/maintenance/sessions/restart-all` is the hub owner's alone (403 for any
 * other namespace) and a hub from before the feature answers 404, and the first
 * cut let either answer end the restart before it was ever asked: the one
 * endpoint that a namespace may use for one session was silently disabled by a
 * probe for a different one (2026-12-11 audit, C1/C2). Two paths off one
 * process is the hub's own business anyway — `restartInFlight` and
 * `restartRunByNamespace` keep them apart — so all this does is avoid asking
 * when the answer is certainly yes.
 */
async function aRunIsGoing(api: ApiClient, signal: AbortSignal): Promise<boolean> {
    try {
        const current = await api.getCurrentSessionRestartRun({ signal })
        return current !== null && current.state === 'running'
    } catch {
        return false
    }
}

/**
 * Restart one session in place: `POST /api/sessions/:id/restart`, which ends
 * the session's process and opens it again in a process of the build its
 * machine's runner starts now.
 *
 * The hub's endpoint has been there since the feature shipped and the page had
 * no way to reach it (2026-12-11 audit: `api.restartSession` had zero
 * references in `web/`), so the only way to move one session onto a new build
 * was to restart every online session and then deal with the rest.
 *
 * A restart answers with what came of it rather than with a request that
 * failed: `skipped` carries the gate that left the session alone (`busy_turn`,
 * `permission_needed`, `not_dsh`, …), which is not a failure and is not said as
 * one — and the hub sends it with the status of the gate (409, 429, 503), so the
 * receipt in the body is read back out of the thrown `ApiError` rather than the
 * status being taken for the answer (2026-12-11 audit, C3/C8: every gate was
 * explained as "a run is already under way"). Only an answer that carries no
 * receipt reaches `error`.
 */
export function useSessionRestart(api: ApiClient | null, sessionId: string): SingleSessionRestart {
    const queryClient = useQueryClient()
    const [stage, setStage] = useState<SingleSessionRestartStage>('idle')
    const [result, setResult] = useState<{ outcome: SessionRestartResponse; status: number } | null>(null)
    const outcome = result?.outcome ?? null
    const [error, setError] = useState<unknown>(null)
    const [forcing, setForcing] = useState(false)
    const [busy, setBusy] = useState(false)
    const mountedRef = useRef(true)
    /** Bumped by every `dismiss`: an answer that belongs to a closed dialog is not the page's. */
    const generationRef = useRef(0)
    const abortRef = useRef<AbortController | null>(null)

    useLayoutEffect(() => {
        mountedRef.current = true
        setForcing(false)
        setStage('idle')
        setResult(null)
        setError(null)
        setBusy(false)
        return () => {
            mountedRef.current = false
            generationRef.current += 1
            abortRef.current?.abort()
            abortRef.current = null
        }
    }, [sessionId])

    const ask = useCallback(() => {
        setForcing(false)
        setResult(null)
        setError(null)
        setBusy(false)
        setStage('confirm')
    }, [])

    // Only a busy receipt from this session can open the separate force question.
    const askForce = (result?.status === 200 || result?.status === 409) && !forcing && stage === 'settled' && outcome?.outcome === 'skipped'
        && ['busy_turn', 'agent_request_pending', 'session_job_running', 'derived_tool_work'].includes(outcome.code ?? outcome.reason ?? '')
        ? () => {
            setForcing(true)
            setResult(null)
            setStage('confirm')
        }
        : undefined

    const start = useCallback(async (includeBusy = false) => {
        if (!api || abortRef.current) return
        const generation = generationRef.current
        const stale = () => !mountedRef.current || generationRef.current !== generation
        const controller = new AbortController()
        abortRef.current = controller
        setStage('starting')
        setResult(null)
        setError(null)
        setBusy(false)
        try {
            // The run's own end→resume of this session is what a single restart would race; a probe that cannot answer
            // (another namespace, an older hub) is not an answer, and the restart goes ahead (see `aRunIsGoing`).
            if (await aRunIsGoing(api, controller.signal)) {
                if (stale()) return
                setBusy(true)
                setStage('confirm')
                return
            }
            if (stale()) return
            const answer = await api.restartSession(
                sessionId,
                forcing ? { force: true } : includeBusy ? { includeBusy: true } : {},
                { signal: controller.signal }
            )
            if (stale()) return
            if (!answer || !['skipped', 'failed', 'restarted'].includes(answer.outcome)
                || (answer.outcome === 'restarted' && answer.ok !== true)) {
                setStage('unknown')
                return
            }
            setResult({ outcome: answer, status: 200 })
            setStage('settled')
            if (answer.outcome === 'restarted') {
                // The session's row (and the list it is on) now say a different process: ask for them again rather
                // than waiting for the next poll to notice.
                void queryClient.invalidateQueries({ queryKey: queryKeys.session(sessionId) })
                void queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
            }
        } catch (thrown) {
            if (stale()) return
            // A gate answers with the status of the gate and its receipt in the body; that receipt is the answer, said
            // under the question that asked (`keepOpenAfterConfirm`), not an error.
            const receipt = restartReceiptOf(thrown)
            if (forcing && thrown instanceof ApiError && thrown.status === 400) {
                // Older hubs reject unknown fields. Never downgrade this to a second normal restart.
                setStage('unsupported')
                return
            }
            if (receipt && receipt.outcome !== 'restarted' && thrown instanceof ApiError) {
                setResult({ outcome: receipt, status: thrown.status })
                setStage('settled')
                return
            }
            // No conclusive receipt: don't offer a blind retry on a lost response.
            if (!(thrown instanceof ApiError) || thrown.status >= 500 || thrown.status === 408 || receipt) {
                setStage('unknown')
                return
            }
            setError(thrown)
            setStage(forcing ? 'settled' : 'confirm')
        } finally {
            if (abortRef.current === controller) abortRef.current = null
        }
    }, [api, queryClient, sessionId, forcing])

    const dismiss = useCallback(() => {
        generationRef.current += 1
        abortRef.current?.abort()
        abortRef.current = null
        setForcing(false)
        setStage('idle')
        setResult(null)
        setError(null)
        setBusy(false)
    }, [])

    return { stage, outcome, error, busy, ask, askForce, forcing, start, dismiss }
}
