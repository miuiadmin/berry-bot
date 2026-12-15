import { useCallback, useMemo } from 'react'
import { MutationObserver, useMutation, useMutationState, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { isPermissionModeAllowedForFlavor } from '@berry/protocol'
import type { ApiClient } from '@/api/client'
import type { CodexCollaborationMode, CopilotAgentMode, PermissionMode, SessionResponse, SessionsResponse } from '@/types/api'
import type { ReopenSessionResponse } from '@berry/protocol/apiTypes'
import { queryKeys } from '@/lib/query-keys'
import { clearMessageWindow } from '@/lib/windowStoreBridge'
import { isAttachedJobDeleteConflict } from '@/lib/deleteSessionError'
import { formatArchiveError, formatReopenError } from '@/lib/reopenError'
import { isKnownFlavor } from '@berry/protocol'
import { archivedSessionDetailLook, archivedSessionLook } from '@/lib/sessionArchiveLook'
import { reportSessionActionFailure } from '@/lib/sessionActionFailures'

const SESSION_MODEL_KEY = 'session-model'
const SESSION_ARCHIVE_KEY = 'session-archive'
const SESSION_PIN_KEY = 'session-pin'
const SESSION_REOPEN_KEY = 'session-reopen'
/** How long a reopen whose request died is watched for, and how often: a spawn gets 30s (60s for Codex) plus readiness. */
const SESSION_REOPEN_WATCH_MS = 180_000
const SESSION_REOPEN_WATCH_TICK_MS = 3_000
export const sessionModelMutationKey = (sessionId: string) => [SESSION_MODEL_KEY, sessionId] as const
export const sessionArchiveMutationKey = (sessionId: string | null) => [SESSION_ARCHIVE_KEY, sessionId] as const
/** Every archive in flight, across sessions: the key without its session id. */
export const sessionArchiveMutationScope = [SESSION_ARCHIVE_KEY] as const
export const sessionPinMutationKey = (sessionId: string | null) => [SESSION_PIN_KEY, sessionId] as const
/** Every resume of a stopped session runs under this key, whoever started it, so the row and the conversation view can show it in flight. */
export const sessionReopenMutationKey = (sessionId: string | null) => [SESSION_REOPEN_KEY, sessionId] as const
/** Every reopen in flight, across sessions: the key without its session id. */
export const sessionReopenMutationScope = [SESSION_REOPEN_KEY] as const

/**
 * A request that never came back with an answer: aborted by the page (a navigation, a closed tab) or
 * lost on the way. The hub keeps working on what it asked for — a reopen in particular — so this is
 * not the same thing as a refusal, and must not be reported as one.
 */
function isRequestNotAnswered(error: unknown): boolean {
    if (typeof error !== 'object' || error === null) return false
    const name = (error as { name?: string }).name
    const message = (error as { message?: string }).message ?? ''
    return name === 'AbortError'
        || name === 'TimeoutError'
        || /aborted|Failed to fetch|NetworkError|network|load failed/i.test(message)
}

/**
 * The session ids with a pending mutation under `<scope>/<id>` (a per-session
 * key such as `sessionArchiveMutationKey` without its id). One subscription
 * for a whole list: whoever started the request, every row can show it in
 * flight, and rows stay memoized until their own id appears.
 */
export function usePendingSessionIds(scope: readonly unknown[]): ReadonlySet<string> {
    const pending = useMutationState({
        filters: { mutationKey: scope, status: 'pending' },
        select: (mutation) => mutation.options.mutationKey?.[1],
    })
    return useMemo(
        () => new Set(pending.filter((id): id is string => typeof id === 'string')),
        [pending]
    )
}

/**
 * Write the archived look into the list and the detail cache. The list shows
 * a session as archived for as long as its archive request runs (SessionList's
 * overlay); the moment the request settles that overlay lifts, and until the
 * refetch lands the cache may still say active — this keeps the row from
 * flashing back in between.
 */
export function markSessionArchivedInCache(queryClient: QueryClient, targetSessionId: string): void {
    queryClient.setQueryData<SessionResponse | undefined>(queryKeys.session(targetSessionId), (previous) => {
        if (!previous?.session) return previous
        return { ...previous, session: archivedSessionDetailLook(previous.session) }
    })
    queryClient.setQueryData<SessionsResponse | undefined>(queryKeys.sessions, (previous) => {
        if (!previous) return previous
        let changed = false
        const sessions = previous.sessions.map((summary) => {
            if (summary.id !== targetSessionId) return summary
            changed = true
            return archivedSessionLook(summary)
        })
        return changed ? { ...previous, sessions } : previous
    })
}

/** True while a resume or reopen of `sessionId` is in flight, for a caller that only needs the answer now (a click). */
export function isSessionReopening(queryClient: QueryClient, sessionId: string): boolean {
    return queryClient.isMutating({ mutationKey: sessionReopenMutationKey(sessionId), exact: true }) > 0
}

/**
 * Run a resume of a stopped session that does not go through the reopen
 * mutation (a send to an inactive session, the composer's Reopen) under the
 * reopen key, so the row spinner and the conversation banner show it like a
 * Reopen. The observer detaches once settled so the mutation can be collected.
 */
export function runTrackedSessionResume<T>(queryClient: QueryClient, sessionId: string, run: () => Promise<T>): Promise<T> {
    const observer = new MutationObserver(queryClient, {
        mutationKey: sessionReopenMutationKey(sessionId),
        mutationFn: () => run(),
    })
    return observer.mutate().finally(() => observer.reset())
}

export function useSessionActions(
    api: ApiClient | null,
    sessionId: string | null,
    agentFlavor?: string | null,
    codexCollaborationModeSupported?: boolean
): {
    abortSession: () => Promise<void>
    isAborting: boolean
    archiveSession: () => Promise<void>
    reopenSession: () => Promise<ReopenSessionResponse>
    switchSession: () => Promise<void>
    setPermissionMode: (mode: PermissionMode) => Promise<void>
    setCollaborationMode: (mode: CodexCollaborationMode) => Promise<void>
    setCopilotAgentMode: (mode: CopilotAgentMode) => Promise<void>
    setModel: (model: { provider: string; modelId: string } | string | null, options?: { effort: string | null }) => Promise<void>
    setModelReasoningEffort: (modelReasoningEffort: string | null) => Promise<void>
    setEffort: (effort: string | null) => Promise<void>
    setServiceTier: (serviceTier: string | null) => Promise<void>
    renameSession: (name: string | null | undefined, titleLocked?: boolean) => Promise<void>
    setExternalRefs: (refs: import('@/types/api').ExternalRef[]) => Promise<void>
    upsertExternalRef: (ref: import('@/types/api').ExternalRef) => Promise<void>
    removePrimaryExternalRef: () => Promise<void>
    suggestSessionTitle: () => Promise<string>
    updateSessionSummary: (text: string, titleLocked?: boolean) => Promise<void>
    setPinMode: (mode: 'none' | 'project' | 'global') => Promise<void>
    deleteSession: () => Promise<void>
    isPending: boolean
} {
    const queryClient = useQueryClient()

    const markSessionActiveInCache = (targetSessionId: string) => {
        // 中文注释：恢复/重开接口成功后，session-alive SSE 可能已经先到或稍后才到。
        // 这里先乐观更新详情和侧边栏摘要，避免 UI 在下一次 SSE/REST 前仍显示离线。
        queryClient.setQueryData<SessionResponse | undefined>(queryKeys.session(targetSessionId), (previous) => {
            if (!previous?.session) return previous
            return {
                ...previous,
                session: {
                    ...previous.session,
                    active: true,
                    activeAt: Math.max(previous.session.activeAt ?? 0, Date.now())
                }
            }
        })
        queryClient.setQueryData<SessionsResponse | undefined>(queryKeys.sessions, (previous) => {
            if (!previous) return previous
            let changed = false
            const sessions = previous.sessions.map((summary) => {
                if (summary.id !== targetSessionId) return summary
                changed = true
                return {
                    ...summary,
                    active: true,
                    activeAt: Math.max(summary.activeAt ?? 0, Date.now())
                }
            })
            return changed ? { ...previous, sessions } : previous
        })
    }

    const invalidateSession = async () => {
        if (!sessionId) return
        await queryClient.invalidateQueries({ queryKey: queryKeys.session(sessionId) })
        await queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
    }

    const invalidateCursorModels = async () => {
        if (!sessionId || agentFlavor !== 'cursor') return
        await queryClient.invalidateQueries({ queryKey: queryKeys.sessionCursorModels(sessionId) })
        await queryClient.invalidateQueries({ queryKey: ['machine-cursor-models'] })
    }

    // dsh's session catalog carries live state: its effort options describe
    // the CURRENT model, and a model switch changes them (the hub drops its
    // cached copy on the switch as well).
    const invalidateDshModels = async () => {
        if (!sessionId || agentFlavor !== 'dsh') return
        await queryClient.invalidateQueries({ queryKey: queryKeys.sessionDshModels(sessionId) })
    }

    const abortMutation = useMutation({
        mutationFn: async () => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            await api.abortSession(sessionId)
        },
        onSuccess: () => void invalidateSession(),
    })

    const archiveMutation = useMutation({
        mutationKey: sessionArchiveMutationKey(sessionId),
        mutationFn: async () => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            await api.archiveSession(sessionId)
        },
        onSuccess: () => {
            if (sessionId) markSessionArchivedInCache(queryClient, sessionId)
            void invalidateSession()
        },
        // The row looked archived while this ran. A failure is the one thing
        // the operator must hear about, and the row that started it may be gone
        // by now (filtered out, moved section), so the dialog is reported here
        // and shown by the app-root host; the refetch puts the row back on
        // what the hub says (the agent may have stopped before the hub gave up).
        onError: (error) => {
            if (sessionId) {
                reportSessionActionFailure({
                    kind: 'archive',
                    sessionId,
                    message: formatArchiveError(error),
                    error,
                })
            }
            void invalidateSession()
        },
    })

    /**
     * The hub is opening a session the caller no longer has a request open for: `resuming` says an
     * earlier reopen is already in flight, and a request that died on the way (a navigation, a lost
     * connection — the server sees `499`) leaves the same truth behind. Either way the session's row
     * is what says when it is up, so it is watched here instead of the reopen being reported as a
     * failure while the process was already starting. That dead end is how a conversation looked
     * unrecoverable with the hub alive and the restart running.
     */
    const watchUntilActive = (targetSessionId: string) => {
        const startedAt = Date.now()
        const tick = async () => {
            if (Date.now() - startedAt > SESSION_REOPEN_WATCH_MS) return
            try {
                const response = await api?.getSession(targetSessionId)
                if (response?.session.active) {
                    await queryClient.invalidateQueries({ queryKey: queryKeys.session(targetSessionId) })
                    markSessionActiveInCache(targetSessionId)
                    return
                }
            } catch {
                // A read that fails says nothing about the session; the next tick asks again.
            }
            window.setTimeout(() => void tick(), SESSION_REOPEN_WATCH_TICK_MS)
        }
        window.setTimeout(() => void tick(), SESSION_REOPEN_WATCH_TICK_MS)
    }

    // Keyed, so the row (spinner) and the conversation view (banner, composer
    // status) can show the reopen in flight from wherever it was started.
    const reopenMutation = useMutation<ReopenSessionResponse, Error, void>({
        mutationKey: sessionReopenMutationKey(sessionId),
        mutationFn: async () => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            return await api.reopenSession(sessionId)
        },
        onSuccess: (result) => {
            if (result.resuming) {
                // Someone else's reopen is opening it: nothing to report and nothing to wait on here.
                watchUntilActive(result.sessionId)
                return
            }
            void (async () => {
                // When reopen merges into a different id, the source detail may
                // already be gone. Invalidating it while still on the source
                // route races with draft handoff and flashes "Session unavailable".
                if (result.sessionId === sessionId) {
                    await invalidateSession()
                } else {
                    await queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
                }
                markSessionActiveInCache(result.sessionId)
            })()
        },
        // The hub puts the archived state back; the refetch shows that. The
        // failure is reported for the app-root dialog rather than handed to the
        // caller, because the caller (a row, the header, a toast action) need
        // not be mounted by the time the hub answers.
        onError: (error) => {
            // A request that never got its answer (a navigation, a dropped connection: the hub logs
            // `499` and keeps opening the session) is not a failure to report — the row is watched
            // instead, and the caller sees the conversation come back when it does.
            if (sessionId && isRequestNotAnswered(error)) {
                watchUntilActive(sessionId)
                void invalidateSession()
                return
            }
            if (sessionId) {
                reportSessionActionFailure({ kind: 'reopen', sessionId, message: formatReopenError(error), error })
            }
            void invalidateSession()
        },
    })

    const switchMutation = useMutation({
        mutationFn: async () => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            await api.switchSession(sessionId)
        },
        onSuccess: () => void invalidateSession(),
    })

    const permissionMutation = useMutation({
        mutationFn: async (mode: PermissionMode) => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            if (isKnownFlavor(agentFlavor) && !isPermissionModeAllowedForFlavor(mode, agentFlavor)) {
                throw new Error('Invalid permission mode for session flavor')
            }
            await api.setPermissionMode(sessionId, mode)
        },
        onSuccess: () => void invalidateSession(),
    })

    const collaborationMutation = useMutation({
        mutationFn: async (mode: CodexCollaborationMode) => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            if (agentFlavor !== 'codex') {
                throw new Error('Collaboration mode is only supported for Codex sessions')
            }
            if (!codexCollaborationModeSupported) {
                throw new Error('Collaboration mode is only supported for remote Codex sessions')
            }
            await api.setCollaborationMode(sessionId, mode)
        },
        onSuccess: () => void invalidateSession(),
    })

    const copilotAgentModeMutation = useMutation({
        mutationFn: async (mode: CopilotAgentMode) => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            if (agentFlavor !== 'copilot') {
                throw new Error('Agent mode is only supported for Copilot sessions')
            }
            await api.setCopilotAgentMode(sessionId, mode)
        },
        onSuccess: () => void invalidateSession(),
    })

    const modelMutation = useMutation({
        mutationKey: sessionModelMutationKey(sessionId ?? ''),
        mutationFn: async (args: {
            model: { provider: string; modelId: string } | string | null
            options?: { effort: string | null }
        }) => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            await api.setModel(sessionId, args.model, args.options)
        },
        onSuccess: async () => {
            await invalidateSession()
            await invalidateCursorModels()
            await invalidateDshModels()
        },
        // A switch that failed may have landed on the hub all the same: the hub
        // may apply it and its answer never arrive (the line dropped, or the
        // page's wait ran out on a line that stalled), and what the hub then says
        // of it comes by event, not as this request's answer. Without asking
        // again, dsh's session list — keyed by the session alone, fresh for 30 s,
        // and carrying the current model's effort options — would go on showing
        // the previous model's. So what the hub has is asked for again as it is
        // on a success. The caller keeps its error; nothing more is said of it
        // here.
        onError: () => {
            void invalidateSession()
            void invalidateCursorModels()
            void invalidateDshModels()
        },
    })

    const setModel = useCallback(
        (model: { provider: string; modelId: string } | string | null, options?: { effort: string | null }) =>
            modelMutation.mutateAsync({ model, options }),
        [modelMutation.mutateAsync]
    )

    const modelReasoningEffortMutation = useMutation({
        mutationFn: async (modelReasoningEffort: string | null) => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            // dsh and hermes ride the same rail: their `reasoning_effort`
            // config option (thought_level) is applied through the shared
            // set-config mutation.
            if (agentFlavor !== 'codex' && agentFlavor !== 'opencode' && agentFlavor !== 'dsh' && agentFlavor !== 'hermes') {
                throw new Error('Model reasoning effort is only supported for Codex, OpenCode, DSH, and Hermes sessions')
            }
            if (agentFlavor === 'codex' && !codexCollaborationModeSupported) {
                throw new Error('Model reasoning effort is only supported for remote sessions')
            }
            await api.setModelReasoningEffort(sessionId, modelReasoningEffort)
        },
        onSuccess: () => void invalidateSession(),
    })

    const effortMutation = useMutation({
        mutationFn: async (effort: string | null) => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            await api.setEffort(sessionId, effort)
        },
        onSuccess: () => void invalidateSession(),
    })

    const serviceTierMutation = useMutation({
        mutationFn: async (serviceTier: string | null) => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            if (agentFlavor !== 'codex') {
                throw new Error('Fast mode is only supported for Codex sessions')
            }
            if (!codexCollaborationModeSupported) {
                throw new Error('Fast mode is only supported for remote sessions')
            }
            await api.setServiceTier(sessionId, serviceTier)
        },
        onSuccess: () => void invalidateSession(),
    })

    const renameMutation = useMutation({
        mutationFn: async ({ name, titleLocked }: { name: string | null | undefined; titleLocked?: boolean }) => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            await api.renameSession(sessionId, name, titleLocked)
        },
        onSuccess: () => void invalidateSession(),
    })

    const externalRefsMutation = useMutation({
        mutationFn: async (refs: import('@/types/api').ExternalRef[]) => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            await api.setSessionExternalRefs(sessionId, refs)
        },
        onSuccess: () => void invalidateSession(),
    })

    const upsertExternalRefMutation = useMutation({
        mutationFn: async (ref: import('@/types/api').ExternalRef) => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            await api.upsertSessionExternalRef(sessionId, ref)
        },
        onSuccess: () => void invalidateSession(),
    })

    const removePrimaryExternalRefMutation = useMutation({
        mutationFn: async () => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            await api.removePrimarySessionExternalRef(sessionId)
        },
        onSuccess: () => void invalidateSession(),
    })

    const titleSuggestionMutation = useMutation({
        mutationFn: async () => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            const response = await api.suggestSessionTitle(sessionId)
            return response.title
        }
    })

    const summaryMutation = useMutation({
        mutationFn: async ({ text, titleLocked }: { text: string; titleLocked?: boolean }) => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            await api.updateSessionSummary(sessionId, text, titleLocked)
        },
        onSuccess: () => void invalidateSession(),
    })

    const pinMutation = useMutation({
        mutationKey: sessionPinMutationKey(sessionId),
        mutationFn: async (mode: 'none' | 'project' | 'global') => {
            if (!api || !sessionId) throw new Error('Session unavailable')
            await api.setSessionPinMode(sessionId, mode)
        },
        onSuccess: () => void invalidateSession(),
    })

    /**
     * Deleting a session asks the hub one question and does one thing — and nothing else
     * (2026-12-11 audit, A).
     *
     * It used to sweep first: list the session's attached jobs, then `DELETE` every `running`
     * one (tiann/hapi #1404) so the session delete would not be refused. That sweep is
     * `DELETE /sessions/:id/jobs/:key`, which has no liveness guard — it removes a meter
     * whether its process is alive or not — so a *live* background job was erased by the
     * client, silently, and its supervisor went on PATCHing a session that no longer accepted
     * anything — a hole that got easier to fall into once the session delete stopped refusing
     * zombie rows (v29.248). There is nothing left for the client to clear: the hub already asks by the
     * live criterion (heartbeat inside `ATTACHED_JOB_STALE_MS`), so a zombie row is not in the
     * way and a live one is the hub's 409 to give — never the client's process to end behind
     * the operator's back.
     *
     * Clearing a *stale* record survives, but only where an operator asked for it and named the
     * exact row: the restart dialog's `clearStaleSessionJob` calls
     * `POST /sessions/:id/jobs/:key/clear-stale`, which re-checks liveness and the row
     * generation on the hub before it removes anything. A session delete never offers it — its
     * 409 names a live meter, which is not a record anybody may remove (2026-12-11 audit, B).
     *
     * `deleteSession` is also wired straight through as a dialog's `onConfirm`, which may hand
     * it a React event or some other object; no argument means anything, so "just delete" is
     * the only thing it can do.
     */
    const deleteMutation = useMutation<void, Error, void>({
        mutationFn: async () => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            await api.deleteSession(sessionId)
        },
        onSuccess: async () => {
            if (!sessionId) return
            queryClient.removeQueries({ queryKey: queryKeys.session(sessionId) })
            clearMessageWindow(sessionId)
            await queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
        },
        onError: (error) => {
            // The hub still saw a live attached job, so the summary this delete was
            // confirmed against did not show it. Refresh the list so the dialog copy
            // names the job before the operator retries.
            if (isAttachedJobDeleteConflict(error)) {
                void queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
            }
        },
    })

    return {
        abortSession: abortMutation.mutateAsync,
        isAborting: abortMutation.isPending,
        archiveSession: archiveMutation.mutateAsync,
        reopenSession: reopenMutation.mutateAsync,
        switchSession: switchMutation.mutateAsync,
        setPermissionMode: permissionMutation.mutateAsync,
        setCollaborationMode: collaborationMutation.mutateAsync,
        setCopilotAgentMode: copilotAgentModeMutation.mutateAsync,
        setModel,
        setModelReasoningEffort: modelReasoningEffortMutation.mutateAsync,
        setEffort: effortMutation.mutateAsync,
        setServiceTier: serviceTierMutation.mutateAsync,
        renameSession: (name: string | null | undefined, titleLocked?: boolean) => renameMutation.mutateAsync({ name, titleLocked }),
        setExternalRefs: externalRefsMutation.mutateAsync,
        upsertExternalRef: upsertExternalRefMutation.mutateAsync,
        removePrimaryExternalRef: removePrimaryExternalRefMutation.mutateAsync,
        suggestSessionTitle: titleSuggestionMutation.mutateAsync,
        updateSessionSummary: (text: string, titleLocked?: boolean) => summaryMutation.mutateAsync({ text, titleLocked }),
        setPinMode: pinMutation.mutateAsync,
        deleteSession: () => deleteMutation.mutateAsync(),
        isPending: abortMutation.isPending
            || archiveMutation.isPending
            || reopenMutation.isPending
            || switchMutation.isPending
            || permissionMutation.isPending
            || collaborationMutation.isPending
            || copilotAgentModeMutation.isPending
            || modelMutation.isPending
            || modelReasoningEffortMutation.isPending
            || effortMutation.isPending
            || serviceTierMutation.isPending
            || renameMutation.isPending
            || externalRefsMutation.isPending
            || upsertExternalRefMutation.isPending
            || removePrimaryExternalRefMutation.isPending
            || titleSuggestionMutation.isPending
            || summaryMutation.isPending
            || pinMutation.isPending
            || deleteMutation.isPending,
    }
}
