import { ToolSemanticsProvider } from '@/components/ToolCard/ToolSemanticsProvider'
import { useSessionFilesPanel } from '@/components/SessionFilesPanel'
import { BranchConversationDialog } from '@/components/BranchConversationDialog'
import { Suspense, lazy, memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { Link, useNavigate } from '@tanstack/react-router'
import { useIsMutating, useQueryClient } from '@tanstack/react-query'
import { isCoreModeEnabled } from '@/core-bridge/config'
import { PRESERVE_SESSION_SIDEBAR_SCROLL } from '@/lib/sessionNavigation'
import { AssistantRuntimeProvider, useAui, useAuiState } from '@assistant-ui/react'
import { DragDropZone } from '@/components/AssistantChat/DragDropZone'
import { ApiError, type ApiClient } from '@/api/client'
import { requestFailureMessage } from '@/lib/requestFailure'
import type {
    AgyModelSummary,
    AttachmentMetadata,
    ClaudeModelSummary,
    CodexCollaborationMode,
    CodexModelSummary,
    CopilotAgentMode,
    DecryptedMessage,
    PermissionMode,
    Session,
    SessionMetadataSummary,
    PiModelSummary,
    SlashCommand
} from '@/types/api'
import type { ChatBlock, NormalizedMessage } from '@/chat/types'
import type { SuggestionHandler, Suggestion } from '@/hooks/useActiveSuggestions'
import { normalizeDecryptedMessage } from '@/chat/normalize'
import { reduceChatBlocksWithTailAppend, type TailAppendReduceState } from '@/chat/reducerTailAppend'
import { reconcileChatBlocks } from '@/chat/reconcile'
import { buildConversationOutline } from '@/chat/outline'
import { buildVisibleChatBlocks, isToolGroupBlock, type ToolGroupBlock, type VisibleChatBlock, visibleBlockRole } from '@/chat/toolGroups'
import { filterConciseChatBlocks } from '@/chat/conciseView'
import { getAssistantResponseGroups, hasUnambiguousResponseOwner, responseBlockKey, responseBlockIdentity, responseGroupIdentity } from '@/chat/responseGroups'
import { useUnseenBlockCount } from '@/hooks/useUnseenBlockCount'
import { useRenderTiming } from '@/hooks/useRenderTiming'
import { useCodexExplorationCollapse } from '@/hooks/useCodexExplorationCollapse'
import { isQueuedForInvocation } from '@/lib/messages'
import { recordSlowOperation } from '@/lib/webDiagnostics'
import { sendVoiceMessage } from '@/lib/dictationSend'
import { inactiveSessionBannerKey, inactiveSessionCanResume, isResumeInFlight } from '@/lib/sessionResume'
import { noteStopped, useParked } from '@/lib/parked-messages'
import { useStopSession } from '@/hooks/useStopSession'
import { getDshReasoningEffortSourceOptions, getHermesReasoningEffortSourceOptions } from '@/components/AssistantChat/codexReasoningEffortOptions'
import {
    getCodexModelReasoningEfforts,
    resolveCodexModel,
    supportsCodexReasoningEffort
} from '@/lib/codexModelCapabilities'
import { createSerialAsyncQueue } from '@/lib/serialAsyncQueue'
import { HappyComposer, type ComposerSendError } from '@/components/AssistantChat/HappyComposer'
import {
    isDictateHotkeyBlockedTarget,
    isDictateToggleHotkey,
} from '@/lib/composerDictateShortcut'
import { codexModelAdvertisesFastTier, getEffectiveCodexServiceTier } from '@/components/AssistantChat/codexFastMode'
import type { PendingSchedule } from '@/components/AssistantChat/ScheduleTimePicker'
import { resolvePendingSchedule } from '@/components/AssistantChat/ScheduleTimePicker'
import { HappyThread } from '@/components/AssistantChat/HappyThread'
import { QueuedMessageActionsProvider, useOptionalQueuedMessageActions, type QueuedMessageActions } from '@/components/AssistantChat/queuedMessageActions'
import { PendingPanelHost } from '@/components/AssistantChat/PendingPanel'
import { AsyncQuestionsPanel } from '@/components/AssistantChat/AsyncQuestionsPanel'
import { isAsyncRequestUserInput } from '@/components/ToolCard/requestUserInput'
import { getPendingRequestNavigationTarget } from '@/lib/pendingRequests'
import { ScratchlistDrawer } from '@/components/AssistantChat/ScratchlistPanel'
import { BotLedgerSheet } from '@/components/Bots/BotLedgerSheet'
import { BotLedgerBar } from '@/components/Bots/BotLedgerBar'
import { useChatShortcuts } from '@/hooks/useChatShortcuts'
import { DEFAULT_CHAT_SHORTCUTS, isChatShortcutEvent, isGlobalChatShortcutInScope, matchesChatShortcut } from '@/lib/chatShortcuts'
import { useHubScratchlist } from '@/lib/use-hub-scratchlist'
import { useSessions } from '@/hooks/queries/useSessions'
import { useMachines } from '@/hooks/queries/useMachines'
import { deriveDshHistoryPoints, isDshHistoricalForkMachine } from '@/lib/dshFork'
import { useBots } from '@/hooks/queries/useBots'
import { getSessionTitle } from '@/lib/sessionTitle'
import { formatSessionMentionTooltip } from '@/lib/sessionReference'
import { classifySessionAttention, getSessionAttentionLabelKey } from '@/lib/sessionAttention'
import { getSessionLastSeenAt } from '@/lib/sessionLastSeen'
import { formatRelativeTime } from '@/lib/relativeTime'
import { ScratchlistMigrationBanner } from '@/components/AssistantChat/ScratchlistMigrationBanner'
import { assignThreadMessageIds, findLatestCompletedBoundaryId, useHappyRuntime } from '@/lib/assistant-runtime'
import { resolveAssistantForkPointsForCanonicalBlocks } from '@/lib/assistant-fork-points'
import {
    getRestoredComposerSendIntent,
    resolveMessageDeliveryMode,
    type ComposerSendIntent,
} from '@/lib/messageDelivery'
import type { MessageDeliveryMode } from '@berry/protocol'
import { hasActiveSteeringTurn, usesModelReasoningEffort } from '@berry/protocol'
import { AGY_MODEL_LABELS, AGY_MODEL_PRESETS, getAgyModelChoices, splitAgyModelSelection, getClaudeEffortLevelsForModel, resolveClaudeEffortForModel } from '@berry/protocol'
import { buildClaudeCatalogPickerOptions, buildDshCatalogPickerOptions } from '@/components/AssistantChat/modelOptions'
import { ModelCatalogDialog } from '@/components/AssistantChat/ModelCatalogDialog'
import { ModelFallbackNotice } from '@/components/ModelFallbackNotice'
import { formatModelUnavailableReason, modelSwitchRefusalMessage } from '@/lib/modelCatalogLabels'
import { AppContext } from '@/lib/app-context'
import { getNamespaceFromToken } from '@/components/settings/SettingsNav'
import { createAttachmentAdapter } from '@/lib/attachmentAdapter'
import { rewindMessageWindow, type MessageWindowLoadStatus, type OlderLoadOutcome, type PageLoadError } from '@/lib/message-window-store'
import { ShareSeedConsumer } from '@/components/ShareSeedConsumer'
import {
    createScratchlistAttachmentAdapter,
    type ScratchlistAttachmentAdapter,
} from '@/lib/scratchlistAttachmentAdapter'
import {
    attachmentsNeedScratchlistMigration,
    finalizeMigratedScratchlistParkCleanup,
    prepareScratchlistParkAttachments,
    rehydrateScratchlistAttachmentsToComposer,
    stageScratchlistAttachmentsForComposeSend,
    type PendingParkAttachment,
    type ScratchlistParkResult,
} from '@/lib/scratchlistAttachmentFlow'
import type { ScratchlistEntry } from '@/lib/scratchlist'
import { isHubScratchlistAttachmentPath } from '@berry/protocol'
import {
    type AttachmentDraftInput,
} from '@/lib/composer-attachment-drafts'
import { useTranslation } from '@/lib/use-translation'
import { useOptionalAddToast } from '@/lib/toast-context'
import { useSessionInputTranslation } from '@/hooks/useSessionInputTranslation'
import type { SendMessageAcceptance } from '@/hooks/mutations/useSendMessage'
import { useSessionTaskMutations, useSessionTasks } from '@/hooks/queries/useSessionTasks'
import type { CreateSessionTaskRequest } from '@berry/protocol'
import { handoffComposerDraft, transferComposerDraftThenNavigate } from '@/lib/composer-draft-transfer'
import { SessionHeader } from '@/components/SessionHeader'
import { CursorMigrationBanner } from '@/components/CursorMigrationBanner'
import { ModelErrorBanner, hasActiveModelError, isBridgeSettling, shouldKeepPendingBridge, visibleBridgeFailureReason } from '@/components/ModelErrorBanner'
import { TeamPanel } from '@/components/TeamPanel'
import { SessionStatusPanel } from '@/components/SessionStatusPanel'
import { usePlatform } from '@/hooks/usePlatform'
import { getToolCardDisplayPresentation, useToolCardDisplayMode } from '@/hooks/useToolCardDisplayMode'
import { useConciseChatMode } from '@/hooks/useConciseChatMode'
import { sessionReopenMutationKey, useSessionActions } from '@/hooks/mutations/useSessionActions'
import { useAgentProfile } from '@/hooks/queries/useAgentProfile'
import { useCodexModels } from '@/hooks/queries/useCodexModels'
import { useCursorModels } from '@/hooks/queries/useCursorModels'
import { useCursorModelsForMachine } from '@/hooks/queries/useCursorModelsForMachine'
import { useAgyModels } from '@/hooks/queries/useAgyModels'
import { useClaudeModels } from '@/hooks/queries/useClaudeModels'
import {
    mergeCursorCliModelSkus,
    resolveCursorBaseFromWire
} from '@/lib/cursorPickerState'
import {
    buildSessionCursorPickerState,
    isSessionCursorCatalogAwaitingSkus,
    isSessionCursorCatalogPendingWithTimeout,
    SESSION_CURSOR_CATALOG_SKU_TIMEOUT_MS,
    resolveSessionCursorBaseSelectValue,
    resolveSessionCursorModelChange,
    resolveSessionCursorVariantSelectValue
} from '@/lib/sessionChatCursorModel'
import { buildCursorEffortPickerOptionsWithDefaultFirst } from '@/lib/cursorModelOptions'
import { useOpencodeModels } from '@/hooks/queries/useOpencodeModels'
import { useGrokModels } from '@/hooks/queries/useGrokModels'
import { useCopilotModels } from '@/hooks/queries/useCopilotModels'
import { useCopilotReasoningEffortOptions } from '@/hooks/queries/useCopilotReasoningEffortOptions'
import { useKimiModelsForSession } from '@/hooks/queries/useKimiModelsForSession'
import { useKimiReasoningEffortOptions } from '@/hooks/queries/useKimiReasoningEffortOptions'
import { useDshModelsForSession } from '@/hooks/queries/useDshModels'
import { useHermesModelsForSession, useZcodeModelsForSession } from '@/hooks/queries/useAcpSessionModels'
import { buildKimiSessionModelOptions } from '@/components/NewSession/grokModels'
import { useGrokReasoningEffortOptions } from '@/hooks/queries/useGrokReasoningEffortOptions'
import { usePiModels } from '@/hooks/queries/usePiModels'
import { useOpencodeReasoningEffortOptions } from '@/hooks/queries/useOpencodeReasoningEffortOptions'
import { queryKeys } from '@/lib/query-keys'
import { useVoiceOptional } from '@/lib/voice-context'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { ForkPreviewDialog } from '@/components/AssistantChat/ForkPreviewDialog'
import { useForkFlow } from '@/hooks/useForkFlow'
import { registerSessionStore } from '@/realtime/realtimeClientTools'
import { registerVoiceHooksStore, voiceHooks } from '@/realtime/hooks/voiceHooks'
import { isRemoteTerminalSupported } from '@/utils/terminalSupport'
import { useAutoVerifyDelivery } from '@/hooks/mutations/useAutoVerifyDelivery'

// Code splitting: the agent terminal (xterm vendor ~417KB raw) and the voice
// backend chain (ElevenLabs/Gemini/Qwen SDKs) only load when actually used.
// Both render nothing until activated, so a null Suspense fallback keeps the
// chat layout untouched while the chunk streams in.
import { useSessionChatView } from './SessionChatView'
import { useSessionChatEffects } from './SessionChatEffects'
export * from './SessionChatHelpers'
import {
    AbortRestoreConsumer, AgentTerminalView, ScratchlistDrawerHost, VoiceBackendSession,
    applyGlobalSelectAll, applyModelChangeWithReasoningRollback, buildAgyComposerModelOptions,
    buildGoalStateMessages, isScratchlistHotkeyBlockedTarget, isScratchlistToggleHotkey,
    isUninvokedScheduledMessage, mergeStagedAttachmentsInOrder, opencodeEffortOptionsInvalidationKey,
    resolveEffortForModelChange, resolveLatestCompletedBoundaryIdForView, resolvePiContextWindow,
    shouldAutoClearPendingSchedule, shouldClearReasoningEffortForModelChange, shouldRouteToScratchlist,
    type BoundaryProjection, type CompletedBoundaryMemory, type PendingRequestNavigation,
    type PendingRequestTarget, type SessionChatProps, type SessionModelSelection,
} from './SessionChatHelpers'

export function SessionChat(props: SessionChatProps) {
    return <SessionChatInner key={props.session.id} {...props} />
}

/**
 * Hands the session's queued-row actions, which are made inside their provider,
 * to the view that holds the provider and draws the notice of a stop: its
 * "send" is pressed outside the rows.
 */
export function QueuedActionsBridge(props: { capture: (actions: QueuedMessageActions | null) => void }) {
    const actions = useOptionalQueuedMessageActions()
    const { capture } = props
    useEffect(() => {
        capture(actions)
    }, [actions, capture])
    return null
}

// memo: SessionPage re-renders on every message-window store notification
// (each tail-sync step); the chat only re-renders when one of its props actually
// changed. Message rows are shielded separately by the stable chat context.
const SessionChatInner = memo(function SessionChatInner(props: SessionChatProps) {
    // 发送结果未知的行自己问 hub（只读的 verify-delivery），不再等人点「检查送达」。
    useAutoVerifyDelivery(props.api, props.session.id)
    useRenderTiming(
        'session_chat_render',
        `${props.session.id}\u0000${props.messagesVersion}\u0000${props.historyVersion}\u0000${props.messages.length}\u0000${props.session.thinking}`,
        () => ({
            rows: props.messages.length,
            thinking: props.session.thinking === true,
            mounted: typeof document !== 'undefined'
                ? document.querySelectorAll('.happy-thread-messages > [id]').length
                : undefined,
        }),
    )
    const { haptic } = usePlatform()
    const { t } = useTranslation()
    const { codexExplorationCollapsed } = useCodexExplorationCollapse()
    const navigate = useNavigate()
    const { toolCardDisplayMode } = useToolCardDisplayMode()
    const { conciseChatMode, setConciseChatMode } = useConciseChatMode()
    const { groupingMode: toolGroupingMode } = getToolCardDisplayPresentation(toolCardDisplayMode)
    const [historyActionPending, setHistoryActionPending] = useState(false)
    const [branchPoint, setBranchPoint] = useState<{ messageLocalId?: string; messageId?: string } | null>(null)
    const [rewindForkFallback, setRewindForkFallback] = useState<string | null>(null)
    // DSH historical fork entry, hidden for this session visit after the hub
    // answered 404 (old hub without the routes, or the session is gone): no
    // legacy fallback, no probing — it comes back on the next session open.
    const [dshForkHidden, setDshForkHidden] = useState(false)
    // Old DSH wrappers persist no conversationHistory capability or points;
    // the entry opens live from the flavor + native id + the same machine
    // being online with the dsh-historical-fork-v1 capability.
    const dshSession = props.session.metadata?.flavor === 'dsh'
    const { machines } = useMachines(props.api, dshSession)
    const dshForkMachine = dshSession && !dshForkHidden
        && isDshHistoricalForkMachine(props.session.metadata, machines)
    const forkFlow = useForkFlow({
        session: props.session,
        api: props.api,
        historicalOnly: dshForkMachine,
        onFeatureUnavailable: () => { setDshForkHidden(true) },
        onForked: (childSessionId) => {
            void navigate({
                to: '/sessions/$sessionId',
                params: { sessionId: childSessionId },
                ...PRESERVE_SESSION_SIDEBAR_SCROLL,
            })
        },
        onRewound: async (messageLocalId) => {
            // Apply the deterministic local part immediately so the removed
            // suffix cannot flash back while the authoritative refresh runs.
            rewindMessageWindow(props.session.id, messageLocalId)
            await props.onRefresh()
            // Force the same tail behavior as a successful send after the
            // refreshed message window has been committed.
            setForceScrollToken((token) => token + 1)
        },
        onRewindForkSafeFallback: (messageLocalId) => {
            setRewindForkFallback(messageLocalId)
        }
    })

    // `forkFlow` is a fresh object every render (it carries loading/preview state);
    // the openers are stable callbacks, so depending on them keeps these handlers —
    // and with them the thread's chat context — stable across sync re-renders.
    const { openFork, openRewind } = forkFlow
    const onForkConversation = useCallback(async (messageLocalId?: string) => {
        openFork(messageLocalId)
    }, [openFork])

    const onRewindConversation = useCallback(async (messageLocalId: string) => {
        openRewind(messageLocalId)
    }, [openRewind])

    const onRewindForkFallback = useCallback(() => {
        if (!rewindForkFallback) return
        const localId = rewindForkFallback
        setRewindForkFallback(null)
        openFork(localId)
    }, [openFork, rewindForkFallback])
    const sessionInactive = !props.session.active
    // A reopen or a resume of this session is in flight (keyed like the
    // archive, so it shows here whoever started it). The interface treats the
    // click as done: the stopped notice goes at once and a floating banner says
    // what is happening until the hub answers.
    const reopenMutationPending = useIsMutating({ mutationKey: sessionReopenMutationKey(props.session.id), exact: true }) > 0
    // The hub's own marker counts too: a page that reloaded has no mutation of its own to look at, and the row is what
    // says a resume is under way (web `isResumeInFlight`).
    const restoring = reopenMutationPending || isResumeInFlight(props.session.metadata)
    const inactiveCanResume = inactiveSessionCanResume(
        props.session,
        props.messages.length,
        props.cursorChatOnDisk
    )
    const inactiveBanner = inactiveSessionBannerKey(props.session, Boolean(props.checkingSession), inactiveCanResume)
    const terminalSupported = isRemoteTerminalSupported(props.session.metadata)
    // Offer the agent terminal only for an ACTIVE PTY session: a 'remote'/SDK
    // session has no agent PTY, and an archived/inactive one has no live PTY (and
    // no buffer once the runner exits), so its terminal would just be an empty,
    // misleadingly "connected" view. Matches the composer terminal button, which
    // is likewise gated on `session.active`.
    const canViewAgentTerminal =
        props.session.metadata?.startingMode === 'pty' && props.session.active
    const normalizedCacheRef = useRef<Map<string, { source: DecryptedMessage; normalized: NormalizedMessage | null }>>(new Map())
    const focusComposerRef = useRef<(() => void) | null>(null)
    // Stable identities for two thread props, so the chat context the message rows
    // read does not change on every SessionChat render.
    const handleContinuePlan = useCallback(() => focusComposerRef.current?.(), [])
    const handleBranchConversation = useCallback((messageLocalId?: string, messageId?: string) => {
        setBranchPoint({ messageLocalId, messageId })
    }, [])
    const blocksByIdRef = useRef<Map<string, ChatBlock>>(new Map())
    // Incremental state for the tail-append fast path of the block reducer;
    // reset together with the other caches whenever the session changes.
    const tailAppendReduceRef = useRef<TailAppendReduceState | null>(null)
    const visibleGroupsRef = useRef<ToolGroupBlock[]>([])
    const visibleGroupsModeRef = useRef(toolGroupingMode)
    const [rememberedTailBoundary, setRememberedTailBoundary] = useState<CompletedBoundaryMemory | null>(null)
    const [forceScrollToken, setForceScrollToken] = useState(0)
    const uploadDraftSnapshotRef = useRef<{ text: string; attachments: AttachmentDraftInput[] }>({
        text: '',
        attachments: [],
    })
    const [outlineOpen, setOutlineOpen] = useState(props.initialOutlineOpen ?? false)
    // The pending panel (scheduled sends and tasks) is open. It opens over the same place as the
    // outline, so the two are never open at once.
    const [pendingOpen, setPendingOpen] = useState(false)
    const [terminalVisible, setTerminalVisible] = useState(false)
    // The ledger is only offered on a bot's home chat: the bot whose
    // `homeChatSessionId` is this session. One list query, shared with the sidebar.
    const { bots: homeBots } = useBots(props.api)
    const homeBot = useMemo(
        () => homeBots.find((candidate) => candidate.homeChatSessionId === props.session.id && candidate.state !== 'archived') ?? null,
        [homeBots, props.session.id]
    )
    const [ledgerOpen, setLedgerOpen] = useState(false)
    const openLedgerSession = useCallback((sessionId: string, requestId?: string) => {
        void navigate({
            to: '/sessions/$sessionId',
            params: { sessionId },
            ...(requestId ? { search: { pendingRequestId: requestId } } : {}),
            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
        })
    }, [navigate])
    // The terminal chunk + xterm instance only mount on first open; afterwards
    // the view stays mounted (hidden) so toggling keeps scrollback and the
    // PTY subscription, matching the pre-splitting behavior.
    const [terminalMounted, setTerminalMounted] = useState(false)
    useEffect(() => {
        if (terminalVisible) setTerminalMounted(true)
    }, [terminalVisible])
    const pendingRequestSequenceRef = useRef(0)
    const [pendingRequestNavigation, setPendingRequestNavigation] = useState<PendingRequestNavigation | null>(() =>
        props.initialPendingRequestId
            ? { requestId: props.initialPendingRequestId, version: 1, fromRoute: true }
            : null
    )
    const [livePendingRequestId, setLivePendingRequestId] = useState<string | null>(props.initialPendingRequestId ?? null)
    const [pendingMessageTarget, setPendingMessageTarget] = useState<PendingRequestTarget | null>(null)
    const [pendingAsyncTarget, setPendingAsyncTarget] = useState<PendingRequestNavigation | null>(null)
    useEffect(() => {
        if (!props.initialOutlineOpen) {
            return
        }
        setPendingOpen(false)
        setOutlineOpen(true)
        props.onInitialOutlineConsumed?.()
    }, [props.initialOutlineOpen, props.onInitialOutlineConsumed])

    useEffect(() => {
        if (!props.initialPendingRequestId) return
        setLivePendingRequestId(props.initialPendingRequestId)
        pendingRequestSequenceRef.current += 1
        setPendingRequestNavigation({
            requestId: props.initialPendingRequestId,
            version: pendingRequestSequenceRef.current,
            fromRoute: true,
        })
    }, [props.initialPendingRequestId])

    const consumePendingRequestNavigation = useCallback((fromRoute: boolean) => {
        setPendingRequestNavigation(null)
        setPendingMessageTarget(null)
        setPendingAsyncTarget(null)
        if (fromRoute) props.onInitialPendingRequestConsumed?.()
    }, [props.onInitialPendingRequestConsumed])

    const locatePendingRequest = useCallback((requestId: string) => {
        setLivePendingRequestId(requestId)
        pendingRequestSequenceRef.current += 1
        setPendingRequestNavigation({
            requestId,
            version: pendingRequestSequenceRef.current,
            fromRoute: false,
        })
    }, [])

    const consumeMessagePendingRequestTarget = useCallback(() => {
        if (!pendingMessageTarget) return
        const fromRoute = pendingMessageTarget.fromRoute
        consumePendingRequestNavigation(fromRoute)
        if (fromRoute || props.initialTargetMessageId) {
            props.onInitialTargetConsumed?.()
            if (!fromRoute) props.onSearchTargetDismissed?.()
        }
    }, [
        consumePendingRequestNavigation,
        pendingMessageTarget,
        props.initialTargetMessageId,
        props.onInitialTargetConsumed,
        props.onSearchTargetDismissed,
    ])

    const dismissMessagePendingRequestTarget = useCallback(() => {
        if (pendingMessageTarget) consumePendingRequestNavigation(pendingMessageTarget.fromRoute)
        props.onSearchTargetDismissed?.()
    }, [consumePendingRequestNavigation, pendingMessageTarget, props.onSearchTargetDismissed])

    const consumeAsyncPendingRequestTarget = useCallback(() => {
        if (pendingAsyncTarget) consumePendingRequestNavigation(pendingAsyncTarget.fromRoute)
    }, [consumePendingRequestNavigation, pendingAsyncTarget])

    useEffect(() => {
        if (!pendingRequestNavigation) return
        const request = props.session.agentState?.requests?.[pendingRequestNavigation.requestId]
        if (!request) {
            setLivePendingRequestId(null)
            consumePendingRequestNavigation(pendingRequestNavigation.fromRoute)
            return
        }
        const target = getPendingRequestNavigationTarget(
            pendingRequestNavigation.requestId,
            request,
            isAsyncRequestUserInput(request.tool, request.arguments)
        )
        if (target.kind === 'async') {
            setPendingMessageTarget(null)
            setPendingAsyncTarget(pendingRequestNavigation)
            return
        }
        setPendingAsyncTarget(null)
        setPendingMessageTarget({
            messageId: target.messageId,
            version: pendingRequestNavigation.version,
            fromRoute: pendingRequestNavigation.fromRoute,
        })
    }, [consumePendingRequestNavigation, pendingRequestNavigation, props.session.agentState?.requests])
    useEffect(() => {
        if (livePendingRequestId && !props.session.agentState?.requests?.[livePendingRequestId]) {
            setLivePendingRequestId(null)
        }
    }, [livePendingRequestId, props.session.agentState?.requests])
    const [cursorSelectedBase, setCursorSelectedBase] = useState('auto')
    // Serialize Cursor setModel RPCs so drill-down default apply cannot finish
    // after a later explicit variant click and overwrite it.
    const enqueueCursorModelApply = useMemo(() => createSerialAsyncQueue(), [])
    const lastSyncedCursorModelRef = useRef<string | null | undefined>(undefined)
    const scratchlist = useHubScratchlist(props.session.id, props.api)
    const queryClient = useQueryClient()
    const { sessions: allSessions } = useSessions(props.api)
    const resolveSessionMentionTooltip = useCallback((id: string, title: string) => {
        const hit = allSessions.find((s) => s.id === id) ?? null
        if (!hit) {
            return {
                model: formatSessionMentionTooltip(null, title, id),
                session: null,
            }
        }
        const attention = classifySessionAttention(hit, {
            selected: false,
            lastSeenAt: getSessionLastSeenAt(hit.id),
        })
        const attentionLabel = attention
            ? t(getSessionAttentionLabelKey(attention))
            : null
        return {
            model: formatSessionMentionTooltip(
                {
                    id: hit.id,
                    title: getSessionTitle(hit),
                    active: hit.active,
                    lifecycleState: hit.metadata?.lifecycleState ?? null,
                    path: hit.metadata?.path ?? null,
                    worktreePath: hit.metadata?.worktree?.worktreePath ?? null,
                    relativeTime: formatRelativeTime(hit.updatedAt, t),
                    thinking: hit.thinking,
                    attentionLabel,
                },
                title,
                id
            ),
            session: hit,
        }
    }, [allSessions, t])
    const [scratchlistMode, setScratchlistMode] = useState(false)
    const [isScratchlistParking, setIsScratchlistParking] = useState(false)
    // Mode resets across sessions implicitly: SessionChat is keyed by
    // session.id at the public-export boundary, so a session switch
    // remounts SessionChatInner from scratch and `scratchlistMode`
    // initializes to false again. (Previous effect-based reset was
    // racy on first paint - see public-export comment for context.)
    const handleScratchlistToggle = useCallback(() => {
        if (isScratchlistParking) return
        setScratchlistMode((m) => !m)
    }, [isScratchlistParking])
    const dictateHotkeyRef = useRef<(() => void) | null>(null)
    const { scratchlist: scratchlistShortcut, dictation: dictationShortcut } = useChatShortcuts()
    // Keep the binding active when the drawer is closed and unmounted.
    useEffect(() => {
        const onKeyDown = (e: globalThis.KeyboardEvent) => {
            if (isScratchlistParking) return
            if (!isChatShortcutEvent(e) || !isScratchlistToggleHotkey(e, scratchlistShortcut)) return
            if (!isGlobalChatShortcutInScope(e)) return
            if (isScratchlistHotkeyBlockedTarget(e.target)) return
            e.preventDefault()
            setScratchlistMode((m) => !m)
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
    }, [isScratchlistParking, scratchlistShortcut])
    /**
     * The voice shortcut toggles composer
     * dictation (Settings → Voice mode: dictation) or voice assistant,
     * using the same effective toggle as the mic / dictate buttons in
     * HappyComposer. Skipped for dialog / single-line input targets;
     * rich composer input is allowed (see isDictateHotkeyBlockedTarget).
     */
    useEffect(() => {
        const onKeyDown = (e: globalThis.KeyboardEvent) => {
            if (!isChatShortcutEvent(e) || !isDictateToggleHotkey(e, dictationShortcut)) return
            if (!isGlobalChatShortcutInScope(e)) return
            if (isDictateHotkeyBlockedTarget(e.target)) return
            const invoke = dictateHotkeyRef.current
            if (!invoke) return
            e.preventDefault()
            invoke()
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
    }, [dictationShortcut])
    /**
     * Global select-all takeover: see applyGlobalSelectAll. Bound at
     * window scope because the broken case is focus on the page body /
     * message thread, which never routes keydown through the composer or
     * the thread viewport.
     */
    useEffect(() => {
        window.addEventListener('keydown', applyGlobalSelectAll)
        return () => window.removeEventListener('keydown', applyGlobalSelectAll)
    }, [])
    /**
     * onSend wrapper: when scratchlist mode is on AND the submission is
     * not scheduled, route to scratchlist (text and/or hub attachments).
     *
     * The composer (HappyComposer) uses the boolean return value to
     * decide whether to clear text/attachments/schedule, so we resolve
     * true on a successful add - the operator's text gets cleared and
     * they can keep adding entries while sticky-mode is on. If add()
     * returns false (empty after trim, at-cap), we resolve false so
     * the composer keeps its text and the operator can fix it.
     *
     * Chat-path chips attached before scratchlist mode are migrated in
     * the scratchlist attachment adapter's send() (#1226). If any
     * non-hub path still reaches this wrapper, fail closed — never park
     * text-only and clear chips.
     */
    // Stable handle so HappyComposer can release parked chips without
    // deleting hub blobs when clearAttachments() calls adapter.remove().
    const scratchlistAdapterRef = useRef<ScratchlistAttachmentAdapter | null>(null)

    /**
     * Park from a live composer snapshot *before* assistant-ui's
     * `composer.send()` empties text/chips. Returning false leaves the
     * composer intact for retry (at-cap / hub error).
     */
    const onParkScratchlist = useCallback(
        async (
            text: string,
            pending: readonly PendingParkAttachment[],
        ): Promise<ScratchlistParkResult> => {
            let prepared
            try {
                prepared = await prepareScratchlistParkAttachments(
                    props.api,
                    props.session.id,
                    pending,
                )
            } catch {
                return false
            }
            let aborted = false
            const abort = async () => {
                if (aborted) return
                aborted = true
                await finalizeMigratedScratchlistParkCleanup(
                    props.api,
                    props.session.id,
                    prepared,
                    false,
                )
            }
            return {
                abort,
                commit: async () => {
                    const accepted = await scratchlist.add(text, prepared)
                    if (!accepted) {
                        await abort()
                        return false
                    }
                    return true
                },
                beforeClear: async () => {
                    await finalizeMigratedScratchlistParkCleanup(
                        props.api,
                        props.session.id,
                        prepared,
                        true,
                    )
                    scratchlistAdapterRef.current?.releaseWithoutDelete(
                        pending.map((chip) => chip.id),
                    )
                },
            }
        },
        [props.api, props.session.id, scratchlist],
    )

    const onSendForComposer = useCallback(
        async (
            text: string,
            attachments?: AttachmentMetadata[],
            scheduledAt?: number | null,
            deliveryMode: MessageDeliveryMode = 'queue',
        ): Promise<{ attemptId: string | null } | false> => {
            if (
                scratchlistMode
                && scheduledAt == null
                && attachmentsNeedScratchlistMigration(attachments)
            ) {
                return false
            }
            if (shouldRouteToScratchlist(scratchlistMode, attachments, scheduledAt)) {
                // Legacy path if something still calls composer.send() while
                // scratchlist mode is on. Prefer onParkScratchlist (clears
                // only after accept).
                const accepted = await scratchlist.add(text, attachments)
                await finalizeMigratedScratchlistParkCleanup(
                    props.api,
                    props.session.id,
                    attachments,
                    accepted,
                )
                return accepted ? { attemptId: null } : false
            }
            // If the user uploaded while scratchlist mode was on, then toggled
            // it off before send, pending items still carry hub paths. Stage
            // those through the normal CLI upload dir before chat send.
            const list = attachments ?? []
            const hubItems = list.filter((att) => isHubScratchlistAttachmentPath(att.path))
            if (hubItems.length > 0) {
                const staged = await stageScratchlistAttachmentsForComposeSend(
                    props.api,
                    props.session.id,
                    hubItems,
                )
                const ordered = mergeStagedAttachmentsInOrder(list, staged)
                const accepted = await props.onSend(
                    text,
                    ordered,
                    scheduledAt,
                    deliveryMode,
                )
                if (accepted) {
                    // Hub blobs were copied into the normal upload dir; drop the
                    // scratchlist copies so they stop counting against the session cap.
                    await Promise.allSettled(
                        hubItems.map((att) => props.api.deleteScratchlistAttachment(props.session.id, att.id))
                    )
                }
                return accepted
            }
            // `/clear` and `/new` start the conversation over on the hub's side:
            // where the hub owns the session for every client at once (said by
            // its capability, and always so on the Rust hub, whose `clear` the
            // bridge reaches without one). Anywhere else the agent's own CLI
            // reads the command.
            const hubOwnsTheConversation = props.session.metadata?.capabilities?.concurrentClients === true || isCoreModeEnabled()
            if (!scratchlistMode && scheduledAt == null && !attachments?.length
                && hubOwnsTheConversation && /^\/(clear|new)\s*$/.test(text.trim())) {
                const result = await props.api.clearConversation(props.session.id)
                await navigate({ to: '/sessions/$sessionId', params: { sessionId: result.sessionId }, ...PRESERVE_SESSION_SIDEBAR_SCROLL })
                return { attemptId: null }
            }
            return props.onSend(text, attachments, scheduledAt, deliveryMode)
        },
        [props.onSend, props.api, props.session.id, props.session.metadata?.capabilities?.concurrentClients, navigate, scratchlist, scratchlistMode],
    )
    const agentFlavor = props.session.metadata?.flavor ?? null
    const controlledByUser = props.session.agentState?.controlledByUser === true && !props.session.metadata?.capabilities?.concurrentClients
    // Profile hints can hide an existing control, never enable it on their own.
    const profile = useAgentProfile(props.api, props.session.id, agentFlavor ?? 'claude', props.session.active, controlledByUser)
    const supportsModelReasoningEffort = usesModelReasoningEffort(agentFlavor) && profile?.reasoningEffort !== false
    // The effort-options query is keyed by session only, so a stale option
    // list from the previous model would survive a switch. Reset when the
    // session model changes. `session.model` is updated by the hub at REST-ack
    // time, ahead of the CLI's inline ACP switch — the invalidation alone
    // would refetch the old model's options, and the hook's pending-switch
    // polling (currentModelId mismatch) is what actually converges the picker.
    // The key is built inside the effect: computing it during render yields a
    // fresh array every render, and putting that in the deps would invalidate
    // on every streaming re-render.
    const sessionModel = props.session.model
    const sessionId = props.session.id
    useEffect(() => {
        const effortInvalidationKey = opencodeEffortOptionsInvalidationKey(agentFlavor, sessionId)
        if (!effortInvalidationKey || sessionModel === undefined) return
        void queryClient.resetQueries({ queryKey: effortInvalidationKey, exact: true })
    }, [agentFlavor, sessionId, sessionModel, queryClient])
    // Gate for the per-message branch action (see the HappyThread prop below).
    const canBranchConversation = Boolean(props.session.metadata?.machineId)
        && (!props.session.active || !controlledByUser)
        && ['claude', 'codex'].includes(props.session.metadata?.flavor ?? 'claude')
    const codexCollaborationModeSupported = agentFlavor === 'codex' && !controlledByUser
    const codexModelsState = useCodexModels({
        api: props.api,
        sessionId: props.session.id,
        machineId: props.session.metadata?.machineId ?? null,
        preferSession: props.session.metadata?.capabilities?.concurrentClients === true,
        enabled: agentFlavor === 'codex' && props.session.active && !controlledByUser
    })
    const effectiveCodexServiceTier = agentFlavor === 'codex'
        ? getEffectiveCodexServiceTier(
            props.session.serviceTier,
            props.session.model,
            codexModelsState.models
        )
        : undefined
    const codexModelOptions = useMemo(() => {
        if (agentFlavor !== 'codex') {
            return undefined
        }

        const options: Array<{ value: string | null; label: string }> = []
        for (const codexModel of codexModelsState.models) {
            options.push({
                value: codexModel.id,
                label: codexModel.displayName
            })
        }
        return options
    }, [agentFlavor, codexModelsState.models])
    const codexSupportedReasoningEfforts = useMemo(
        () => agentFlavor === 'codex'
            ? getCodexModelReasoningEfforts(codexModelsState.models, props.session.model)
            : undefined,
        [agentFlavor, codexModelsState.models, props.session.model]
    )
    const codexReasoningEffortOptions = useMemo(
        () => codexSupportedReasoningEfforts?.map((value) => ({ value })),
        [codexSupportedReasoningEfforts]
    )
    const opencodeModelsState = useOpencodeModels({
        api: props.api,
        sessionId: props.session.id,
        enabled: agentFlavor === 'opencode' && props.session.active
    })
    const opencodeReasoningEffortState = useOpencodeReasoningEffortOptions({
        api: props.api,
        sessionId: props.session.id,
        enabled: agentFlavor === 'opencode' && props.session.active,
        sessionModel: props.session.model
    })
    const opencodeModelOptions = useMemo(() => {
        if (agentFlavor !== 'opencode') {
            return undefined
        }

        return opencodeModelsState.availableModels.map((opencodeModel) => ({
            value: opencodeModel.modelId,
            label: opencodeModel.name ?? opencodeModel.modelId
        }))
    }, [agentFlavor, opencodeModelsState.availableModels])
    const grokModelsState = useGrokModels({
        api: props.api,
        sessionId: props.session.id,
        enabled: agentFlavor === 'grok' && props.session.active && !controlledByUser
    })
    const grokEffortState = useGrokReasoningEffortOptions({
        api: props.api,
        sessionId: props.session.id,
        enabled: agentFlavor === 'grok' && props.session.active && !controlledByUser
    })
    const grokModelOptions = useMemo(() => (
        agentFlavor === 'grok'
            ? [
                { value: null, label: 'Default' },
                ...grokModelsState.availableModels.map((model) => ({
                    value: model.modelId,
                    label: model.name ?? model.modelId
                }))
            ]
            : undefined
    ), [agentFlavor, grokModelsState.availableModels])
    const copilotModelsState = useCopilotModels({
        api: props.api,
        sessionId: props.session.id,
        enabled: agentFlavor === 'copilot' && props.session.active && !controlledByUser
    })
    const copilotEffortOptions = useCopilotReasoningEffortOptions({
        api: props.api,
        sessionId: props.session.id,
        model: props.session.model,
        enabled: agentFlavor === 'copilot' && props.session.active && !controlledByUser
    })
    const copilotModelOptions = useMemo(() => (
        agentFlavor === 'copilot'
            ? [
                { value: null, label: 'Auto' },
                ...copilotModelsState.availableModels
                    .filter((model) => model.modelId !== 'auto')
                    .map((model) => ({
                        value: model.modelId,
                        label: model.name ?? model.modelId
                    }))
            ]
            : undefined
    ), [agentFlavor, copilotModelsState.availableModels])
    const cursorModelsState = useCursorModels({
        api: props.api,
        sessionId: props.session.id,
        enabled: agentFlavor === 'cursor' && props.session.active
    })
    const sessionMachineId = props.session.metadata?.machineId ?? null
    const addToast = useOptionalAddToast()
    const inputTranslation = useSessionInputTranslation(props.api, props.session)
    const inputTranslationToggle = inputTranslation.toggle
    return useSessionChatEffects({
        addToast, agentFlavor, blocksByIdRef, branchPoint, canBranchConversation,
        canViewAgentTerminal, codexCollaborationModeSupported, codexExplorationCollapsed,
        codexModelOptions, codexModelsState, codexReasoningEffortOptions, conciseChatMode,
        consumeAsyncPendingRequestTarget, consumeMessagePendingRequestTarget, controlledByUser,
        copilotEffortOptions, copilotModelOptions, cursorModelsState, cursorSelectedBase,
        dictateHotkeyRef, dismissMessagePendingRequestTarget, dshForkMachine,
        effectiveCodexServiceTier, enqueueCursorModelApply, focusComposerRef, forceScrollToken,
        forkFlow, grokEffortState, grokModelOptions, grokModelsState, handleBranchConversation,
        handleContinuePlan, handleScratchlistToggle, haptic, historyActionPending, homeBot,
        inactiveBanner, inactiveCanResume, inputTranslation, inputTranslationToggle,
        isScratchlistParking, lastSyncedCursorModelRef, ledgerOpen, livePendingRequestId,
        locatePendingRequest, navigate, normalizedCacheRef, onForkConversation, onParkScratchlist,
        onRewindConversation, onRewindForkFallback, onSendForComposer, openLedgerSession,
        opencodeModelOptions, opencodeReasoningEffortState, outlineOpen, pendingAsyncTarget,
        pendingMessageTarget, pendingOpen, profile, props, queryClient, rememberedTailBoundary,
        resolveSessionMentionTooltip, restoring, rewindForkFallback, scratchlist,
        scratchlistAdapterRef, scratchlistMode, sessionId, sessionInactive, sessionMachineId,
        sessionModel, setBranchPoint, setConciseChatMode, setCursorSelectedBase,
        setForceScrollToken, setHistoryActionPending, setIsScratchlistParking, setLedgerOpen,
        setOutlineOpen, setPendingOpen, setRememberedTailBoundary, setRewindForkFallback,
        setScratchlistMode, setTerminalVisible, supportsModelReasoningEffort, t,
        tailAppendReduceRef, terminalMounted, terminalSupported, terminalVisible, toolGroupingMode,
        uploadDraftSnapshotRef, visibleGroupsModeRef, visibleGroupsRef
    })
})
