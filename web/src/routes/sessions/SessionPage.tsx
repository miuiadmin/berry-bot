import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useNavigate, useParams, useRouter, useSearch } from '@tanstack/react-router'
import type { MessageDeliveryMode } from '@berry/protocol'
import { lazyWithRetry } from '@/lib/lazyWithRetry'
import { PRESERVE_SESSION_SIDEBAR_SCROLL } from '@/lib/sessionNavigation'
import { LoadingState } from '@/components/LoadingState'
import { useAppContext } from '@/lib/app-context'
import { useAppGoBack } from '@/hooks/useAppGoBack'
import { useMessages } from '@/hooks/queries/useMessages'
import { useMachines } from '@/hooks/queries/useMachines'
import { useMachineLabels } from '@/hooks/useMachineLabels'
import { useMentionInactiveCollapsed } from '@/hooks/useMentionInactiveCollapsed'
import { useSession } from '@/hooks/queries/useSession'
import { useCursorChatStoreStatus } from '@/hooks/queries/useCursorChatStoreStatus'
import { useSessions } from '@/hooks/queries/useSessions'
import { useSlashCommands } from '@/hooks/queries/useSlashCommands'
import { useSkills } from '@/hooks/queries/useSkills'
import { buildSessionMentionSuggestions } from '@/lib/sessionMentionSuggestions'
import { createDeferredSuggestions } from '@/lib/deferredSuggestions'
import type { Suggestion, SuggestionRequestContext } from '@/hooks/useActiveSuggestions'
import { useSendMessage, type SendErrorInfo, SendStillOnItsWay } from '@/hooks/mutations/useSendMessage'
import type { ComposerSendError } from '@/components/AssistantChat/HappyComposer'
import { ApiError } from '@/api/client'
import { queryKeys } from '@/lib/query-keys'
import { useAddToast } from '@/lib/toast-context'
import { useTranslation } from '@/lib/use-translation'
import { seedMessageWindowFromSession, syncTailMessages } from '@/lib/message-window-store'
import { clearDraftsAfterSend } from '@/lib/clearDraftsAfterSend'
import { transferComposerDraftThenNavigate } from '@/lib/composer-draft-transfer'
import { getDraftAttachments } from '@/lib/composer-attachment-drafts'
import { refreshSessionDetailPreservingActive } from '@/lib/session-detail-optimistic'
import { inactiveSessionCanResume, resolveCursorReopenGate, resumeFailure } from '@/lib/sessionResume'
import { isOnSessionPage, resolveVoiceSession } from '@/lib/dictationSend'
import { getSessionLastSeenAt } from '@/lib/sessionLastSeen'
import { useSessionVisitTelemetry } from '@/hooks/useSessionVisitTelemetry'
import { clearCodexImportedSession } from '@/lib/codexImportedSessions'
import { migrateSuppressedSendError } from '@/lib/suppressed-send-error'
import { useConsumedMessageTarget } from '@/lib/useConsumedMessageTarget'
import { buildFileMentionSearchQuery } from '@/lib/file-search-query'
import { retargetSharePendingTransfer } from '@/lib/sharePendingState'
import { runTrackedSessionResume } from '@/hooks/mutations/useSessionActions'

const SessionChat = lazyWithRetry(() => import('@/components/SessionChat').then((m) => ({ default: m.SessionChat })))

/** Command/skill names compare without their `/` or `$` trigger prefix. */
function stripSuggestionPrefix(text: string): string {
    return text.replace(/^[/$]/, '')
}

function levenshteinDistance(a: string, b: string): number {
    if (a.length === 0) return b.length
    if (b.length === 0) return a.length
    const matrix: number[][] = []
    for (let i = 0; i <= b.length; i++) matrix[i] = [i]
    for (let j = 0; j <= a.length; j++) matrix[0][j] = j
    for (let i = 1; i <= b.length; i++) {
        for (let j = 1; j <= a.length; j++) {
            matrix[i][j] = b[i - 1] === a[j - 1]
                ? matrix[i - 1][j - 1]
                : Math.min(matrix[i - 1][j - 1] + 1, matrix[i][j - 1] + 1, matrix[i - 1][j] + 1)
        }
    }
    return matrix[b.length][a.length]
}

/** Same match tiers as the slash/skill hooks so cross-group ranking is comparable. */
function unifiedSuggestionScore(name: string, term: string): number {
    const lower = name.toLowerCase()
    if (!term) return 0
    if (lower === term) return 0
    if (lower.startsWith(term)) return 1
    if (lower.includes(term)) return 2
    const dist = levenshteinDistance(term, lower)
    const maxDistance = Math.max(2, Math.floor(term.length / 2))
    return dist <= maxDistance ? 3 + dist : Infinity
}

/**
 * Pick the best unified match across merged groups for the default keyboard
 * highlight. Groups keep their own order; only the highlighted row is marked.
 */
function markBestUnifiedSuggestion(suggestions: Suggestion[], term: string): Suggestion[] {
    if (suggestions.length === 0 || !term) return suggestions
    let bestIndex = -1
    let bestScore = Infinity
    for (let index = 0; index < suggestions.length; index++) {
        const suggestion = suggestions[index]
        const score = unifiedSuggestionScore(stripSuggestionPrefix(suggestion.label || suggestion.text), term)
        if (score < bestScore) {
            bestScore = score
            bestIndex = index
        }
    }
    if (bestIndex === -1 || !Number.isFinite(bestScore)) return suggestions
    return suggestions.map((suggestion, index) => (
        index === bestIndex ? { ...suggestion, defaultSelected: true } : suggestion
    ))
}

function SessionChatFallback() {
    return (
        <div className="flex-1 flex items-center justify-center p-4" role="status">
            <LoadingState label="Loading…" className="text-sm" />
        </div>
    )
}

/**
 * Classify a thrown send error into a {message, code} pair the composer can
 * render.  `code` lets the consumer attach a recovery affordance (Reopen on
 * `session_inactive`) without re-inspecting the raw error.
 *
 * `request<T>` in the api client throws `ApiError` for !res.ok with `status`
 * and `code` parsed from the JSON body.  Older / non-JSON failures arrive as
 * plain `Error`; we surface those by their message verbatim, falling back to
 * a localized default when nothing usable is present (e.g. an aborted fetch
 * that resolved with no message).
 */
function classifySendError(
    error: unknown,
    t: (key: string) => string,
): { message: string; code: string | null } {
    if (error instanceof ApiError && error.status === 409 && error.code === 'session_inactive') {
        return { message: t('chat.sendError.sessionInactive'), code: 'session_inactive' }
    }
    // The message was typed while an earlier one was still the page's to finish: it is back in the
    // composer, and this says why it did not go — rather than an empty box and no message sent.
    if (error instanceof SendStillOnItsWay) {
        return { message: t('chat.sendError.stillOnItsWay'), code: 'still_on_its_way' }
    }
    if (error instanceof Error && error.message) {
        return { message: error.message, code: null }
    }
    return { message: t('chat.sendError.fallback'), code: null }
}

export default function SessionPage() {
    const { api, titleSuggestionAvailable = false } = useAppContext()
    const { t } = useTranslation()
    const goBack = useAppGoBack()
    const navigate = useNavigate()
    const queryClient = useQueryClient()
    const addToast = useAddToast()
    const { sessionId } = useParams({ from: '/sessions/$sessionId' })
    const { outline, messageId, messageQuery, pendingRequestId } = useSearch({ from: '/sessions/$sessionId' })
    const {
        effectiveMessageId: effectiveInitialMessageId,
        effectiveMessageQuery: effectiveInitialMessageQuery,
        searchRequestId,
        consume: consumeMessageTarget,
        clear: clearConsumedMessageTarget,
    } = useConsumedMessageTarget(sessionId, messageId, messageQuery)
    const hasCompleteInitialMessageTarget = Boolean(
        effectiveInitialMessageId?.trim() && effectiveInitialMessageQuery?.trim()
    )
    const {
        session,
        error: sessionError,
        isFetching: checkingSession,
        refetch: refetchSession,
    } = useSession(api, sessionId)

    // Observation only (session_open / session_close / pause-resume visit
    // semantics — see chat/sessionVisitTelemetry). The seen-tail closure is
    // evaluated once at close time: the read-state watermark vs the
    // session's content revision.
    useSessionVisitTelemetry(sessionId, {
        searchHint: { messageId, pendingRequestId },
        getSeenTail: () => {
            try {
                const revision = session?.contentRevision
                if (revision === undefined) {
                    return undefined
                }
                return getSessionLastSeenAt(sessionId) >= revision
            } catch {
                return undefined
            }
        }
    })
    const {
        status: cursorChatStoreStatus,
        isApplicable: cursorChatStoreApplicable,
        error: cursorChatStoreError,
        isLoading: cursorChatStoreLoading,
    } = useCursorChatStoreStatus({ api, session })
    const {
        messages,
        warning: messagesWarning,
        pageLoadError: messagesPageLoadError,
        isSyncingTail: messagesSyncingTail,
        isCatchingUpFromCache: messagesCatchingUpFromCache,
        cachedTailFirstFrame: messagesCachedTailFirstFrame,
        isLoadingMore: messagesLoadingMore,
        hasMore: messagesHasMore,
        hasMoreNewer: messagesHasMoreNewer,
        loadMore: loadMoreMessages,
        loadNewer: loadNewerMessages,
        cancelLoadMore: cancelLoadMoreMessages,
        refetch: refetchMessages,
        loadStatus: messagesLoadStatus,
        retryLoad: retryLoadMessages,
        loadMessageContext: loadMessageContextForSession,
        viewMode: messagesViewMode,
        messagesVersion,
        historyVersion,
        tailRevision,
        readThroughRevision,
        setViewMode,
        jumpToTail,
    } = useMessages(api, sessionId, {
        skipInitialTailSync: hasCompleteInitialMessageTarget
    })

    // Must stay above the `if (!session)` early return below: declaring it
    // after that branch changes the hook count once session data resolves.
    const handleLoadNewerMessages = useCallback(async (
        resolvePreserveMessageId?: () => string | null
    ): Promise<boolean> => {
        const outcome = await loadNewerMessages(resolvePreserveMessageId)
        return outcome.kind === 'caught-up'
    }, [loadNewerMessages])

    // Tracks the most recent send the hub rejected (4xx/5xx/network), keyed
    // by the session the failed POST actually targeted (post-resolveSessionId).
    // assistant-ui clears the composer eagerly when a send is invoked, so to
    // retain the typed text on error we keep it here and hand it back to the
    // composer for restore + visual error affordance.  Keying by sessionId
    // covers the inactive-session resume race: useSendMessage can resolve
    // the target id, kick off async navigation to it, and then have the POST
    // fail before navigation completes.  Without keying, we'd restore the
    // text into the OLD session's composer and the next render would clear
    // it.  The bumped `id` still lets the composer dedupe restorations of
    // identical text.
    //
    // We persist the classifier `code` (not the bound action) so the
    // composer-visible action stays reactive to `reopeningSessionId` state
    // changes -- the action is built fresh on each render from {raw error
    // record} x {current reopen state}.  See classifySendError + the
    // Reopen affordance below.
    type RawSendError = {
        id: number
        text: string
        message: string
        code: string | null
        scheduledAt: number | null
        deliveryMode: MessageDeliveryMode
        mutationStarted: boolean
        restoreSuppressed: boolean
        /** The row that went up for this send, when one did: what is kept if the composer cannot take the text back. */
        localId: string | null
    }
    const [sendErrors, setSendErrors] = useState<Record<string, RawSendError>>({})
    const [reopeningSessionId, setReopeningSessionId] = useState<string | null>(null)
    const sendErrorIdRef = useRef(0)
    const clearSendError = useCallback(() => {
        setSendErrors((prev) => {
            if (!(sessionId in prev)) return prev
            const next = { ...prev }
            delete next[sessionId]
            return next
        })
    }, [sessionId])

    const suppressSendErrorRestore = useCallback((id: number) => {
        setSendErrors((prev) => {
            const current = prev[sessionId]
            if (!current || current.id !== id || current.restoreSuppressed) return prev
            return {
                ...prev,
                [sessionId]: { ...current, restoreSuppressed: true }
            }
        })
    }, [sessionId])

    // Reopen recovery (#918): one-click affordance attached to the inline
    // composer error when the rejected send was inactive-session.  Mirrors
    // SessionList's Reopen UX -- POST /sessions/:id/reopen via
    // api.reopenSession -- so the operator's mental model is consistent
    // across surfaces.  We do NOT auto-replay the send: per #917 the reopen
    // path has known fragility, so the operator re-clicks Send on the
    // restored composer text once Reopen lands.
    const reopenFromErrorAffordance = useCallback((errorSessionId: string) => {
        if (!api) return
        setReopeningSessionId((prev) => prev ?? errorSessionId)
        void (async () => {
            try {
                // Under the reopen key: the row spinner and the conversation
                // banner show it like any other reopen.
                const result = await runTrackedSessionResume(queryClient, errorSessionId, () => api.reopenSession(errorSessionId))
                // Clear the inline error -- the operator now has a live
                // session to retry against.
                setSendErrors((prev) => {
                    if (!(errorSessionId in prev)) return prev
                    const next = { ...prev }
                    delete next[errorSessionId]
                    return next
                })
                await queryClient.invalidateQueries({ queryKey: queryKeys.session(result.sessionId) })
                await queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
                if (result.sessionId && result.sessionId !== errorSessionId) {
                    retargetSharePendingTransfer(errorSessionId, result.sessionId)
                    await transferComposerDraftThenNavigate(
                        errorSessionId,
                        result.sessionId,
                        () => navigate({
                            to: '/sessions/$sessionId',
                            params: { sessionId: result.sessionId },
                            replace: true,
                            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
                        }),
                    )
                }
            } catch (err) {
                // What kept it from happening, in the page's words — not the HTTP status line.
                const words = resumeFailure(err, t)
                addToast({
                    title: words.title,
                    body: words.body,
                    sessionId: errorSessionId,
                    url: ''
                })
            } finally {
                setReopeningSessionId(null)
            }
        })()
    }, [api, queryClient, navigate, addToast, t])

    const cursorReopenGate = resolveCursorReopenGate({
        applicable: cursorChatStoreApplicable,
        onDisk: cursorChatStoreStatus?.onDisk,
        error: cursorChatStoreError,
        isLoading: cursorChatStoreLoading,
    })
    const cursorReopenDisabledReason = cursorReopenGate.disabledReason === 'missing'
        ? t('session.action.reopenCursorMissing')
        : cursorReopenGate.disabledReason === 'checking'
            ? t('session.action.reopenCursorChecking')
            : undefined
    const cursorReopenUnverifiedHint = cursorReopenGate.probeUnverified
        ? t('session.action.reopenCursorUnverified')
        : undefined
    const canOfferInactiveReopen = session
        ? inactiveSessionCanResume(session, messages.length, cursorChatStoreStatus?.onDisk)
        : false
    const rawSendError = sendErrors[sessionId] ?? null
    // Memoized so the prop identity only changes with the error itself (it used to be a
    // fresh object on every SessionPage render while an error was showing).
    const sendError: ComposerSendError | null = useMemo(() => rawSendError
        ? {
            id: rawSendError.id,
            text: rawSendError.text,
            message: rawSendError.message,
            scheduledAt: rawSendError.scheduledAt,
            deliveryMode: rawSendError.deliveryMode,
            mutationStarted: rawSendError.mutationStarted,
            restoreSuppressed: rawSendError.restoreSuppressed,
            localId: rawSendError.localId,
            action: rawSendError.code === 'session_inactive' && canOfferInactiveReopen
                ? {
                    label: t('chat.sendError.sessionInactive.action'),
                    onClick: () => reopenFromErrorAffordance(sessionId),
                    pending: reopeningSessionId === sessionId
                }
                : null
        }
        : null, [rawSendError, canOfferInactiveReopen, t, sessionId, reopenFromErrorAffordance, reopeningSessionId])

    const resolvedSessionRef = useRef<{ source: string; target: Promise<string> } | null>(null)
    // Clear when the session id or active flag changes so a same-id resume
    // that later archives again cannot reuse a stale in-flight/cached resume.
    useEffect(() => {
        resolvedSessionRef.current = null
    }, [session?.id, session?.active])
    const resolveSessionId = useCallback(async (currentSessionId: string) => {
        if (!api || !session || session.active) {
            return { sessionId: currentSessionId, resumed: false }
        }
        const cached = resolvedSessionRef.current
        if (cached?.source === currentSessionId) {
            return { sessionId: await cached.target, resumed: true }
        }
        if (!inactiveSessionCanResume(session, messages.length, cursorChatStoreStatus?.onDisk)) {
            throw new ApiError(
                t('chat.sendError.sessionInactive'),
                409,
                'session_inactive',
            )
        }
        try {
            // Under the reopen key, so the row's spinner and the conversation
            // view's banner show the resume like a Reopen.
            const target = runTrackedSessionResume(
                queryClient,
                currentSessionId,
                () => api.resumeSession(currentSessionId, { permissionMode: session.permissionMode ?? undefined }),
            )
            resolvedSessionRef.current = { source: currentSessionId, target }
            return { sessionId: await target, resumed: true }
        } catch (error) {
            if (resolvedSessionRef.current?.source === currentSessionId) {
                resolvedSessionRef.current = null
            }
            const words = resumeFailure(error, t)
            addToast({
                title: words.title,
                body: words.body,
                sessionId: currentSessionId,
                url: ''
            })
            // Not `session_inactive`: the session is not archived, its resume is what did not happen.
            // The composer says that, and keeps the message; the Reopen affordance is for an archived session.
            throw new ApiError(words.message, error instanceof ApiError ? error.status : 0, words.code)
        }
    }, [api, session, messages.length, cursorChatStoreStatus?.onDisk, t, addToast, queryClient])

    const resolveSessionIdForUpload = useCallback(async (id: string) => {
        return (await resolveSessionId(id)).sessionId
    }, [resolveSessionId])

    // Abort-restore errors are handed to the composer through this prop; keep the
    // identity stable so the memoized SessionChat does not re-render for it.
    const handleAbortRestore = useCallback((text: string) => {
        sendErrorIdRef.current += 1
        setSendErrors((prev) => ({
            ...prev,
            [sessionId]: {
                id: sendErrorIdRef.current,
                text,
                message: t('chat.sendError.aborted'),
                code: 'abort',
                scheduledAt: null,
                deliveryMode: 'queue',
                mutationStarted: true,
                localId: null,
                restoreSuppressed: false
            }
        }))
    }, [sessionId, t])

    const handleSessionResolved = useCallback((resolvedSessionId: string) => {
        if (session) {
            if (resolvedSessionId !== session.id) {
                retargetSharePendingTransfer(session.id, resolvedSessionId)
                seedMessageWindowFromSession(session.id, resolvedSessionId)
            }
            queryClient.setQueryData(queryKeys.session(resolvedSessionId), (previous: { session?: typeof session } | undefined) => ({
                session: { ...(previous?.session ?? session), id: resolvedSessionId, active: true }
            }))
            void queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
        }
        navigate({
            to: '/sessions/$sessionId',
            params: { sessionId: resolvedSessionId },
            replace: true,
            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
        })
        if (api) {
            void refreshSessionDetailPreservingActive(
                queryClient,
                resolvedSessionId,
                () => api.getSession(resolvedSessionId),
            )
            void syncTailMessages(api, resolvedSessionId).catch(() => {})
        }
    }, [api, navigate, queryClient, session])

    const resolveVoiceSessionId = useCallback(async (currentSessionId: string) => {
        if (!api) throw new Error('API unavailable')
        try {
            return await resolveVoiceSession(api, currentSessionId)
        } catch (error) {
            // The dictation shows the error under its own button: what kept the resume from happening, in the page's words.
            const words = resumeFailure(error, t)
            throw new ApiError(words.message, error instanceof ApiError ? error.status : 0, words.code)
        }
    }, [api, t])

    // Voice dictation direct-sends finish asynchronously after transcription
    // and may complete long after the operator navigated away (stopAndSend is
    // designed to survive unmount, #1435). Only navigate to the resumed
    // session when the operator is still on the source session's page;
    // otherwise the completed background send would yank them away from where
    // they moved. The router instance is stable and its state is read live at
    // callback time — a render-time pathname would be stale once the source
    // SessionPage unmounts.
    const router = useRouter()
    const handleVoiceSessionResolved = useCallback((resolvedSessionId: string) => {
        // The chat stays mounted beside the side pane on every viewport now.
        const chatBesideFiles = true
        if (!isOnSessionPage(router.state.location.pathname, sessionId, { chatBesideFiles })) return
        handleSessionResolved(resolvedSessionId)
    }, [handleSessionResolved, router, sessionId])

    // A send that could not be made, before anything went out for it. The composer refuses one while
    // the page carries as many unsent sends as it keeps, and keeps the message (told of by
    // `tellRefused`, which says so); the sender refuses some others before they start.
    const tellBlocked = (reason: 'no-api' | 'no-session' | 'pending' | 'outbox-full') => {
        if (reason === 'no-api' || reason === 'outbox-full') {
            addToast({
                title: t('send.blocked.title'),
                body: t(reason === 'no-api' ? 'send.blocked.noConnection' : 'send.blocked.outboxFull'),
                sessionId: sessionId ?? '',
                url: ''
            })
        }
        // 'no-session' and 'pending' don't need toast - either invalid state or expected behavior
    }

    // The composer refused a send because the page carries as many unsent sends as it keeps: the
    // message never left the composer, and the user is told why it did not go.
    const tellRefused = () => {
        addToast({
            title: t('send.blocked.title'),
            body: t('send.blocked.outboxFullKept'),
            sessionId: sessionId ?? '',
            url: ''
        })
    }

    const {
        sendMessage,
        retryMessage,
        cancelSending,
        keepFailedSend,
        restoredHandedSend,
        isSending,
        isComposerLocked,
    } = useSendMessage(api, sessionId, {
        isSessionThinking: session?.thinking ?? false,
        // A live session posts its sends in order without locking the composer, keeps a failed send
        // in the thread, and can stop a send that is still in flight.
        isActive: session?.active === true,
        // A draft stored while the request was out (a follow-up, saved on leaving the page) is
        // newer than the message and stays: `sent` tells the clear where the message ends.
        onSuccess: (sentSessionId, sent) => {
            clearDraftsAfterSend(sentSessionId, sessionId, sent)
            // 中文注释：一旦用户已经在 Berry Bot 内继续这个 Codex 会话，就清除"刚从 Codex 导入"的标记。
            clearCodexImportedSession(session?.metadata?.codexSessionId)
            // A successful send supersedes any previously-rendered error
            // for that session.  Other sessions' errors stay put.
            setSendErrors((prev) => {
                if (!(sentSessionId in prev)) return prev
                const next = { ...prev }
                delete next[sentSessionId]
                return next
            })
        },
        onError: (info: SendErrorInfo) => {
            sendErrorIdRef.current += 1
            const { message, code } = classifySendError(info.error, t)
            setSendErrors((prev) => ({
                ...prev,
                [info.sessionId]: {
                    id: sendErrorIdRef.current,
                    text: info.text,
                    message,
                    code,
                    scheduledAt: info.scheduledAt,
                    deliveryMode: info.deliveryMode,
                    mutationStarted: info.mutationStarted,
                    restoreSuppressed: false,
                    localId: info.localId ?? null,
                }
            }))
        },
        resolveSessionId,
        onSessionResolved: async (resolvedSessionId, context) => {
            if (!sessionId) return undefined
            setSendErrors((prev) => migrateSuppressedSendError(prev, sessionId, resolvedSessionId))
            await transferComposerDraftThenNavigate(
                sessionId,
                resolvedSessionId,
                () => handleSessionResolved(resolvedSessionId),
                [],
                // assistant-ui clears composer text without awaiting this path;
                // keep the submitted snapshot so deferred hydration still has it.
                { textOverride: context.text },
            )
            // Cross-session resume: visible metadata may still carry source-scoped
            // upload paths, and inactive remounts hide stored files entirely.
            // Always defer so the active target can hydrate/re-upload before POST.
            const stored = await getDraftAttachments(resolvedSessionId)
            if ((context.attachments?.length ?? 0) > 0 || stored.length > 0) {
                return { deferUntilDraftHydrated: true }
            }
            return undefined
        },

        onBlocked: tellBlocked
    })

    // Get agent type from session metadata for slash commands
    const agentType = session?.metadata?.flavor ?? 'claude'
    const {
        commands: slashCommands,
        getSuggestions: getSlashSuggestions,
    } = useSlashCommands(api, sessionId, agentType)
    const {
        getSuggestions: getSkillSuggestions,
    } = useSkills(api, sessionId)
    // Mentionable sessions must have conversation content (#1506).
    const { sessions: allSessions } = useSessions(api)
    const { mentionInactiveCollapsed, setMentionInactiveCollapsed } = useMentionInactiveCollapsed()
    const { machines: mentionMachines } = useMachines(api, true)
    const mentionMachineLabelsById = useMachineLabels(mentionMachines)
    // Same fallbacks as share picker / SessionList search.
    const resolveMentionMachineLabel = useCallback((machineId: string | null) => {
        if (machineId && mentionMachineLabelsById[machineId]) {
            return mentionMachineLabelsById[machineId]
        }
        if (machineId) {
            return machineId.slice(0, 8)
        }
        return t('machine.unknown')
    }, [mentionMachineLabelsById, t])

    const fileSuggestions = useMemo(() => createDeferredSuggestions(), [api, sessionId, agentType])

    const getAutocompleteSuggestions = useCallback(async (query: string, context: SuggestionRequestContext) => {
        if (query.startsWith('@')) {
            const search = query.slice(1)
            // v1: plain-text expansion (same grammar as Copy reference) — #1213.
            // v2: segmented rich composer with inline session tokens — #1215.
            // Match via sessionMatchesQuery (share/sidebar).
            const sessionHits = buildSessionMentionSuggestions({
                sessions: allSessions,
                query: search,
                excludeId: sessionId,
                resolveMachineLabel: resolveMentionMachineLabel,
                inactiveCollapsed: mentionInactiveCollapsed,
                inactiveLabel: t('richComposer.inactiveSessions'),
                toggleInactive: () => setMentionInactiveCollapsed(!mentionInactiveCollapsed),
            })

            if ((agentType === 'codex' || agentType === 'copilot') && api && sessionId) {
                return fileSuggestions(JSON.stringify([sessionId, agentType, search]), sessionHits, async () => {
                    const response = await api.searchSessionFiles(
                        sessionId,
                        buildFileMentionSearchQuery(search),
                        50,
                        context.signal
                    )
                    if (!response.success) throw new Error(response.error ?? 'File search failed')
                    const fileHits: Suggestion[] = []
                    if (response.files) {
                        for (const file of response.files) {
                            // Codex App Server expects @"path"; Copilot CLI uses @path (relative preferred).
                            const mentionText = agentType === 'copilot'
                                ? `@${file.fullPath}`
                                : `@"${file.fullPath.replace(/(["\\])/g, '\\$1')}"`
                            fileHits.push({
                                key: mentionText,
                                text: mentionText,
                                label: `@${file.fileName}`,
                                description: file.filePath || file.fullPath,
                            })
                        }
                    }
                    return fileHits
                }, context)
            }
            return sessionHits
        }
        if (query.startsWith('$')) {
            const skills = await getSkillSuggestions(query)
            return skills.map((suggestion) => ({ ...suggestion, group: 'skills' }))
        }
        if (query.startsWith('/')) {
            const term = query.slice(1).toLowerCase()
            const [commands, skills] = await Promise.all([
                getSlashSuggestions(query),
                getSkillSuggestions(`$${query.slice(1)}`),
            ])
            const commandItems = commands.map((suggestion) => ({ ...suggestion, group: 'commands' }))
            const commandNames = new Set(
                commands.map((suggestion) => stripSuggestionPrefix(suggestion.text || suggestion.label).toLowerCase())
            )
            const skillItems = skills
                .filter((suggestion) => {
                    const name = stripSuggestionPrefix(suggestion.text || suggestion.label).toLowerCase()
                    return !commandNames.has(name)
                })
                .map((suggestion) => ({ ...suggestion, group: 'skills' }))
            // Group order is fixed (commands → skills); only the default keyboard
            // highlight follows the best unified score across both groups.
            return markBestUnifiedSuggestion([...commandItems, ...skillItems], term)
        }
        return await getSlashSuggestions(query)
    }, [
        agentType,
        fileSuggestions,
        api,
        sessionId,
        allSessions,
        mentionInactiveCollapsed,
        setMentionInactiveCollapsed,
        t,
        resolveMentionMachineLabel,
        getSkillSuggestions,
        getSlashSuggestions,
    ])

    const refreshSelectedSession = useCallback(async () => {
        await Promise.all([
            refetchSession(),
            refetchMessages(),
        ])
    }, [refetchMessages, refetchSession])

    const handleInitialOutlineConsumed = useCallback(() => {
        navigate({
            to: '/sessions/$sessionId',
            params: { sessionId },
            replace: true,
            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
        })
    }, [navigate, sessionId])

    const handleInitialPendingRequestConsumed = useCallback(() => {
        navigate({
            to: '/sessions/$sessionId',
            params: { sessionId },
            replace: true,
            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
        })
    }, [navigate, sessionId])

    const handleInitialMessageConsumed = useCallback(() => {
        if (messageId) {
            consumeMessageTarget()
        }
        navigate({
            to: '/sessions/$sessionId',
            params: { sessionId },
            replace: true,
            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
        })
    }, [consumeMessageTarget, messageId, navigate, sessionId])

    const handleSearchTargetDismissed = useCallback(() => {
        clearConsumedMessageTarget()
        navigate({
            to: '/sessions/$sessionId',
            params: { sessionId },
            replace: true,
            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
        })
    }, [clearConsumedMessageTarget, navigate, sessionId])

    if (!session) {
        if (sessionError) {
            return (
                <div className="flex h-full flex-col items-center justify-center gap-3 p-4 text-center">
                    <div className="text-sm font-medium text-[var(--app-fg)]">{t('session.pageError.title')}</div>
                    <div className="max-w-md text-xs text-[var(--app-hint)]">{sessionError}</div>
                    <div className="flex gap-2">
                        <button
                            type="button"
                            onClick={() => navigate({ to: '/sessions', replace: true })}
                            className="rounded-md border border-[var(--app-border)] px-3 py-1.5 text-sm text-[var(--app-fg)] hover:bg-[var(--app-secondary-bg)]"
                        >
                            {t('share.backToSessions')}
                        </button>
                        <button
                            type="button"
                            onClick={() => { void refetchSession() }}
                            className="rounded-md bg-[var(--app-button)] px-3 py-1.5 text-sm text-[var(--app-button-text)]"
                        >
                            {t('button.retry')}
                        </button>
                    </div>
                </div>
            )
        }
        return (
            <div className="flex-1 flex items-center justify-center p-4">
                <LoadingState label={t('loading.session')} className="text-sm" />
            </div>
        )
    }

    return (
        <Suspense fallback={<SessionChatFallback />}>
            <SessionChat
                checkingSession={checkingSession}
                readThroughRevision={readThroughRevision}
                api={api}
                titleSuggestionAvailable={titleSuggestionAvailable}
                session={session}
                cursorChatOnDisk={cursorChatStoreStatus?.onDisk}
                reopenDisabledReason={cursorReopenDisabledReason}
                reopenHint={cursorReopenUnverifiedHint}
                messages={messages}
                messagesWarning={messagesWarning}
                messagesPageLoadError={messagesPageLoadError}
                messagesLoadStatus={messagesLoadStatus}
                onRetryLoad={retryLoadMessages}
                hasMoreMessages={messagesHasMore}
                hasMoreNewerMessages={messagesHasMoreNewer}
                isSyncingTail={messagesSyncingTail}
                isCatchingUpFromCache={messagesCatchingUpFromCache}
                cachedTailFirstFrame={messagesCachedTailFirstFrame}
                isLoadingMoreMessages={messagesLoadingMore}
                isSending={isSending}
                composerLocked={isComposerLocked}
                viewMode={messagesViewMode}
                messagesVersion={messagesVersion}
                historyVersion={historyVersion}
                tailRevision={tailRevision}
                onBack={goBack}
                onRefresh={refreshSelectedSession}
                onLoadMore={loadMoreMessages}
                onLoadNewer={handleLoadNewerMessages}
                onCancelLoadMore={cancelLoadMoreMessages}
                onSend={sendMessage}
                resolveSessionIdForUpload={resolveSessionIdForUpload}
                onUploadSessionResolved={handleSessionResolved}
                resolveSessionIdForVoice={resolveVoiceSessionId}
                onVoiceSessionResolved={handleVoiceSessionResolved}
                onViewModeChange={setViewMode}
                onJumpToTail={jumpToTail}
                onRetryMessage={retryMessage}
                onCancelSending={cancelSending}
                autocompleteSuggestions={getAutocompleteSuggestions}
                availableSlashCommands={slashCommands}
                sendError={sendError}
                onClearSendError={clearSendError}
                onSuppressSendErrorRestore={suppressSendErrorRestore}
                // A composer that holds a draft cannot take a rejected message back: it stays in the
                // thread as a failed row, to be retried (which asks for the session to be reopened) or edited.
                onSendErrorNotRestored={(error) => {
                    if (error.localId) keepFailedSend(error.localId)
                }}
                // The composer holds the text it was handed: the outbox need not carry the send any more.
                onSendErrorRestored={(error) => {
                    if (error.localId) restoredHandedSend(error.localId)
                }}
                onSendBlocked={tellRefused}
                initialOutlineOpen={outline}
                onInitialOutlineConsumed={handleInitialOutlineConsumed}
                initialTargetMessageId={hasCompleteInitialMessageTarget ? effectiveInitialMessageId : undefined}
                initialTargetMessageQuery={hasCompleteInitialMessageTarget ? effectiveInitialMessageQuery : undefined}
                searchRequestId={searchRequestId}
                initialPendingRequestId={pendingRequestId}
                onInitialPendingRequestConsumed={handleInitialPendingRequestConsumed}
                onLoadMessageContext={loadMessageContextForSession}
                onInitialTargetConsumed={handleInitialMessageConsumed}
                onSearchTargetDismissed={handleSearchTargetDismissed}
                onAbortRestore={handleAbortRestore}
            />
        </Suspense>
    )
}
