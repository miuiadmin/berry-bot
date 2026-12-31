import { QueuedActionsBridge } from './SessionChatHelpers'
import { ToolSemanticsProvider } from '@/components/ToolCard/ToolSemanticsProvider'
import { useSessionFilesPanel } from '@/components/SessionFilesPanel'
import { BranchConversationDialog } from '@/components/BranchConversationDialog'
import { Suspense, lazy, memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { Link, useNavigate } from '@tanstack/react-router'
import { useIsMutating, useQueryClient } from '@tanstack/react-query'
import { isCoreModeEnabled } from '@/core-bridge/config'
import { PRESERVE_SESSION_SIDEBAR_SCROLL } from '@/lib/sessionNavigation'
import { resolveSessionStatus } from '@/lib/legacySessionStatus'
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
import { summarizeFileChanges } from '@/components/ToolCard/zcodeToolPresentation'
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
import { encodeBase64 } from '@/lib/utils'
import { CursorMigrationBanner } from '@/components/CursorMigrationBanner'
import { ModelErrorBanner, hasActiveModelError, isBridgeSettling, shouldKeepPendingBridge, visibleBridgeFailureReason } from '@/components/ModelErrorBanner'
import { TeamPanel } from '@/components/TeamPanel'
import { SessionStatusPanel } from '@/components/SessionStatusPanel'
import { NoticeCard } from '@/components/NoticeCard'
import { AlertTriangleIcon } from '@/components/ToolCard/icons'
import { InfoIcon } from '@/components/icons'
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
import { FloatingComposerLayer } from './AssistantChat/composer/FloatingComposerLayer'
import { useAutoVerifyDelivery } from '@/hooks/mutations/useAutoVerifyDelivery'

// Code splitting: the agent terminal (xterm vendor ~417KB raw) and the voice
// backend chain (ElevenLabs/Gemini/Qwen SDKs) only load when actually used.
// Both render nothing until activated, so a null Suspense fallback keeps the
// chat layout untouched while the chunk streams in.
import { AbortRestoreConsumer, AgentTerminalView, ScratchlistDrawerHost, VoiceBackendSession, applyModelChangeWithReasoningRollback, mergeStagedAttachmentsInOrder, resolveEffortForModelChange, shouldAutoClearPendingSchedule, shouldClearReasoningEffortForModelChange, shouldRouteToScratchlist, type SessionModelSelection } from './SessionChatHelpers'

export function useSessionChatView(ctx: any) {
    const {
        agentFlavor, agyChoices, agyCurrentEffort, agyCurrentModel, agyEffortOptions,
        agyModelOptions, assistantForkPoints, branchPoint, bridgeFailure, bridgePending,
        canBranchConversation, canEditCatalog, canViewAgentTerminal, claudeEffortOptions,
        claudeModelOptions, claudeModelsState, codexCollaborationModeSupported, codexModelOptions,
        codexModelsState, codexReasoningEffortOptions, conciseChatMode, conciseViewActive,
        consumeAsyncPendingRequestTarget, consumeMessagePendingRequestTarget, controlledByUser,
        copilotEffortOptions, copilotModelOptions, currentModelError, cursorCatalogPending,
        cursorModelEffortOptions, cursorModelsState, cursorPicker, cursorSelectedBase,
        cursorSelectedBaseValue, cursorVariantSelectValue, dictateHotkeyRef,
        dismissMessagePendingRequestTarget, dshForkMachine, dshModelOptions, dshModelsState,
        dshReasoningEffortOptions, effectiveCodexServiceTier, enqueueCursorModelApply,
        focusComposerRef, forceScrollToken, forkFlow, grokEffortState, grokModelOptions,
        grokModelsState, handleAcknowledgeModelError, handleBranchConversation,
        handleBridgeModelError, handleContinuePlan, handleScratchlistToggle,
        handleToggleInputTranslation, handleVoiceMicToggle, handleVoiceToggle, haptic,
        hermesModelOptions, hermesReasoningEffortOptions, historyActionPending, homeBot,
        inactiveBanner, inactiveCanResume, inputTranslation, isBridgingModelError,
        isLatestCompletedBoundary, isScratchlistParking, kimiEffortOptions, kimiModelOptions,
        ledgerOpen, locatePendingRequest, modelCatalogDialogOpen, modelNoticeGatewayNameOf,
        navigate, normalizedMessages, onForkConversation, onParkScratchlist, onRewindConversation,
        onRewindForkFallback, onSendForComposer, openLedgerSession, opencodeModelOptions,
        opencodeReasoningEffortState, outlineItems, outlineOpen, pendingAsyncTarget,
        pendingMessageTarget, pendingOpen, piContextWindow, piModels, piModelsState,
        piSelectedModel, profile, props, queryClient, queuedActionsRef, reduced,
        reportChangeNotConfirmed, resolveCursorVariantsForBase, resolveSessionMentionTooltip,
        restoring, rewindForkFallback, scratchlist, scratchlistAdapterRef, scratchlistMode,
        sessionId, sessionInactive, sessionMachineId, sessionModel, setBranchPoint,
        setCollaborationMode, setConciseChatMode, setCopilotAgentMode, setCursorSelectedBase,
        setEffort, setForceScrollToken, setHistoryActionPending, setIsScratchlistParking,
        setLedgerOpen, setModel, setModelCatalogDialogOpen, setModelReasoningEffort, setOutlineOpen,
        setPendingBridgeEventId, setPendingOpen, setPermissionMode, setRewindForkFallback,
        setScratchlistMode, setServiceTier, setTerminalVisible, setVoiceBackendReady, stop,
        supportsModelReasoningEffort, switchSession, t, terminalMounted, terminalSupported,
        terminalVisible, threadMetadata, unseenCount, uploadDraftSnapshotRef, visibleBlocks,
        visibleMessages, voice, voiceBackendReady, zcodeModelOptions
    } = ctx

    const chatFlowRef = useRef<HTMLDivElement>(null)

    const handlePermissionModeChange = useCallback(async (mode: PermissionMode) => {
        try {
            await setPermissionMode(mode)
            haptic.notification('success')
            props.onRefresh()
        } catch (e) {
            haptic.notification('error')
            console.error('Failed to set permission mode:', e)
            reportChangeNotConfirmed(e, () => setPermissionMode(mode).then(() => props.onRefresh()))
        }
    }, [setPermissionMode, props.onRefresh, haptic, reportChangeNotConfirmed])

    const handleCollaborationModeChange = useCallback(async (mode: CodexCollaborationMode) => {
        try {
            await setCollaborationMode(mode)
            haptic.notification('success')
            props.onRefresh()
        } catch (e) {
            haptic.notification('error')
            console.error('Failed to set collaboration mode:', e)
            reportChangeNotConfirmed(e, () => setCollaborationMode(mode).then(() => props.onRefresh()))
        }
    }, [setCollaborationMode, props.onRefresh, haptic, reportChangeNotConfirmed])

    const handleCopilotAgentModeChange = useCallback(async (mode: CopilotAgentMode) => {
        try {
            await setCopilotAgentMode(mode)
            haptic.notification('success')
            props.onRefresh()
        } catch (e) {
            haptic.notification('error')
            console.error('Failed to set Copilot agent mode:', e)
            reportChangeNotConfirmed(e, () => setCopilotAgentMode(mode).then(() => props.onRefresh()))
        }
    }, [setCopilotAgentMode, props.onRefresh, haptic, reportChangeNotConfirmed])

    // Model mode change handler
    const applyModelChange = useCallback(async (model: SessionModelSelection) => {
        const previousModelReasoningEffort = props.session.modelReasoningEffort
        const shouldClearReasoningEffort = shouldClearReasoningEffortForModelChange({
            agentFlavor,
            previousModelReasoningEffort,
            codexModels: codexModelsState.models,
            model
        })
        // Sent in the same request so the session never runs the new model
        // with an effort it does not offer.
        const agyNextChoice = agentFlavor === 'agy' && typeof model === 'string'
            ? agyChoices.find((choice: any) => choice.modelId === model)
            : undefined
        const effortChange = agentFlavor === 'agy'
            ? { effort: agyNextChoice?.supportedEfforts.some((level: any) => level === agyCurrentEffort)
                ? agyCurrentEffort
                : null }
            : resolveEffortForModelChange({
                currentEffort: props.session.effort ?? null,
                model,
                claudeModels: claudeModelsState.availableModels
            })

        try {
            await applyModelChangeWithReasoningRollback({
                model,
                previousModelReasoningEffort,
                shouldClearReasoningEffort,
                setModel: (nextModel) => setModel(nextModel, effortChange),
                setModelReasoningEffort
            })
            haptic.notification('success')
            props.onRefresh()
            if (agentFlavor === 'dsh') {
                void queryClient.invalidateQueries({ queryKey: queryKeys.sessionDshModels(props.session.id) })
            }
        } catch (e) {
            haptic.notification('error')
            console.error('Failed to set model:', e)
            // A model the hub says this machine cannot use is said in the page's words, not the hub's.
            reportChangeNotConfirmed(e, () => applyModelChange(model), (error: any) => modelSwitchRefusalMessage(t, error))
        }
    }, [
        agentFlavor,
        codexModelsState.models,
        claudeModelsState.availableModels,
        agyChoices,
        agyCurrentEffort,
        props.session.effort,
        props.session.id,
        props.session.modelReasoningEffort,
        queryClient,
        setModelReasoningEffort,
        setModel,
        props.onRefresh,
        haptic,
        reportChangeNotConfirmed
    ])
    const handleModelChange = useCallback((model: SessionModelSelection) => applyModelChange(model), [applyModelChange])

    const handleCursorBaseModelChange = useCallback(async (baseKey: string | null) => {
        if (!cursorPicker) {
            await enqueueCursorModelApply(() => handleModelChange(baseKey))
            return
        }
        const plan = resolveSessionCursorModelChange({
            picker: cursorPicker,
            sessionModel: props.session.model,
            cursorSelectedBase,
            kind: cursorPicker.mode === 'flat' ? 'flat' : 'base',
            value: baseKey
        })
        if (!plan.ok) {
            return
        }
        setCursorSelectedBase(plan.nextSelectedBase)
        if (plan.shouldApply) {
            await enqueueCursorModelApply(() => handleModelChange(plan.wireId))
        }
    }, [cursorPicker, cursorSelectedBase, enqueueCursorModelApply, handleModelChange, props.session.model])

    const handleCursorEffortChange = useCallback(async (wireId: string | null) => {
        if (!cursorPicker) {
            await enqueueCursorModelApply(() => handleModelChange(wireId))
            return
        }
        const plan = resolveSessionCursorModelChange({
            picker: cursorPicker,
            sessionModel: props.session.model,
            cursorSelectedBase,
            kind: 'effort',
            value: wireId
        })
        if (!plan.ok) {
            console.error(plan.reason)
            return
        }
        setCursorSelectedBase(plan.nextSelectedBase)
        await enqueueCursorModelApply(() => handleModelChange(plan.wireId))
    }, [cursorPicker, cursorSelectedBase, enqueueCursorModelApply, handleModelChange, props.session.model])

    const handleModelReasoningEffortChange = useCallback(async (modelReasoningEffort: string | null) => {
        try {
            await setModelReasoningEffort(modelReasoningEffort)
            haptic.notification('success')
            props.onRefresh()
        } catch (e) {
            haptic.notification('error')
            console.error('Failed to set model reasoning effort:', e)
            reportChangeNotConfirmed(e, () => setModelReasoningEffort(modelReasoningEffort).then(() => props.onRefresh()))
        }
    }, [setModelReasoningEffort, props.onRefresh, haptic, reportChangeNotConfirmed])

    const handleEffortChange = useCallback(async (effort: string | null) => {
        try {
            if (agentFlavor === 'agy') {
                await setModel(agyCurrentModel, { effort })
            } else {
                await setEffort(effort)
            }
            haptic.notification('success')
            props.onRefresh()
        } catch (e) {
            haptic.notification('error')
            console.error('Failed to set effort:', e)
            reportChangeNotConfirmed(e, () => (
                agentFlavor === 'agy' ? setModel(agyCurrentModel, { effort }) : setEffort(effort)
            ).then(() => props.onRefresh()))
        }
    }, [agentFlavor, agyCurrentModel, setModel, setEffort, props.onRefresh, haptic, reportChangeNotConfirmed])

    const handleServiceTierChange = useCallback(async (serviceTier: string | null) => {
        try {
            await setServiceTier(serviceTier)
            haptic.notification('success')
            props.onRefresh()
        } catch (e) {
            haptic.notification('error')
            console.error('Failed to set service tier:', e)
            reportChangeNotConfirmed(e, () => setServiceTier(serviceTier).then(() => props.onRefresh()))
        }
    }, [setServiceTier, props.onRefresh, haptic, reportChangeNotConfirmed])

    // Abort handler. The stop is its own to run (useStopSession): the notice is up at once, and
    // what follows the stop is not this handler's to await.
    const handleAbort = useCallback(async () => {
        // Abort cancels pending/in-flight Bridge without recovered/failed/superseded
        // metadata, and the session stays active — drop the local latch so Bridge
        // is not stuck as "Bridging…" until remount.
        setPendingBridgeEventId(null)
        // Nothing of the session's own to stop: a child agent alone is not a turn
        // the hub can cancel, and arming the stop's force timer here would fire
        // into whatever the person sends next.
        if (!props.session.thinking) return
        stop.stop()
    }, [props.session.thinking, stop.stop])

    // Switch to remote handler
    const handleSwitchToRemote = useCallback(async () => {
        await switchSession()
        props.onRefresh()
    }, [switchSession, props.onRefresh])

    const filesPanel = useSessionFilesPanel()
    const filesPanelOpen = filesPanel?.open ?? false
    const closeFilesPanel = filesPanel?.close
    const handleToggleFiles = useCallback(() => {
        if (filesPanelOpen && closeFilesPanel) {
            closeFilesPanel()
            return
        }
        navigate({
            to: '/sessions/$sessionId/files',
            params: { sessionId: props.session.id },
            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
        })
    }, [closeFilesPanel, filesPanelOpen, navigate, props.session.id])

    const handleOpenSessionFile = useCallback((path: string, mode: 'diff' | 'file') => {
        const search = mode === 'file'
            ? { path: encodeBase64(path), origin: 'chat' as const }
            : { path: encodeBase64(path) }
        navigate({
            to: '/sessions/$sessionId/file',
            params: { sessionId: props.session.id },
            search,
            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
        })
    }, [navigate, props.session.id])

    const handleToggleOutline = useCallback(() => {
        setPendingOpen(false)
        setOutlineOpen((open: any) => !open)
    }, [])

    const handlePendingOpenChange = useCallback((open: boolean) => {
        if (open) setOutlineOpen(false)
        setPendingOpen(open)
    }, [])

    const handleViewTerminal = useCallback(() => {
        navigate({
            to: '/sessions/$sessionId/terminal',
            params: { sessionId: props.session.id },
            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
        })
    }, [navigate, props.session.id])

    // Scheduled message state — lifted here so useHappyRuntime can read the ref.
    //
    // pendingSchedule holds what the user selected (preset or absolute ms).
    // The ref is read at send time; resolvePendingSchedule converts it to an
    // absolute epoch-ms using Date.now() at that moment (send-time base for presets).
    const [pendingSchedule, setPendingSchedule] = useState<PendingSchedule | null>(null)
    const [pendingScheduleRevision, setPendingScheduleRevision] = useState(0)
    const updatePendingSchedule = useCallback((next: PendingSchedule | null) => {
        setPendingSchedule(next)
        setPendingScheduleRevision((revision) => revision + 1)
    }, [])
    const pendingScheduleRef = useRef<PendingSchedule | null>(null)
    // Keep render ref in sync so onNew can snapshot at send time
    pendingScheduleRef.current = pendingSchedule
    // Repeat / queue tasks come from the clock panel. The panel's form shows a
    // rejected create itself; an accepted one appears in the task bar. A hub
    // without the task routes answers the task list with 404, and then the
    // panel keeps to scheduled send instead of offering modes that cannot work.
    const { createTask: createSessionTask } = useSessionTaskMutations(props.api, props.session.id)
    const { unsupported: sessionTasksUnsupported } = useSessionTasks(props.api, props.session.id)
    const createSessionTaskFromComposer = sessionTasksUnsupported
        ? undefined
        : async (request: CreateSessionTaskRequest): Promise<void> => {
            await createSessionTask.mutateAsync(request)
        }
    // The single, shared intent ref travels HappyComposer -> useHappyRuntime
    // -> handleSend. The runtime consumes and resets it in the same submit
    // turn, so explicit or retry-safe queue intents never stick to later
    // ordinary sends.
    const pendingSendIntentRef = useRef<ComposerSendIntent>('default')
    const attachmentOrderRef = useRef<string[]>([])
    const restoredSendErrorIdRef = useRef<number | null>(null)

    useEffect(() => {
        const error = props.sendError
        if (!error) {
            restoredSendErrorIdRef.current = null
            return
        }
        if (restoredSendErrorIdRef.current === error.id) return
        // A retry cannot carry the original Pi streaming generation. Preserve
        // queue, but deliberately downgrade a failed turn-scoped steer to the
        // Berry Bot queue so a later active turn is never steered by stale text.
        pendingSendIntentRef.current = getRestoredComposerSendIntent(error.deliveryMode)
        restoredSendErrorIdRef.current = error.id
    }, [props.sendError])

    const handleClearSendError = useCallback(() => {
        pendingSendIntentRef.current = 'default'
        props.onClearSendError?.()
    }, [props.onClearSendError])

    // Auto-clear absolute-type pendingSchedule when the chosen time expires so
    // the composer clock button doesn't stay active past the scheduled instant.
    // Preset-type schedules are relative so they don't expire until send — the
    // shouldAutoClearPendingSchedule predicate is the single source of truth so
    // adding a new PendingSchedule variant only needs to update that helper.
    useEffect(() => {
        if (!shouldAutoClearPendingSchedule(pendingSchedule)) return
        // Narrowed to 'absolute' by the predicate above.
        const ms = (pendingSchedule as Extract<PendingSchedule, { type: 'absolute' }>).ms
        const remaining = ms - Date.now()
        if (remaining <= 0) {
            updatePendingSchedule(null)
            return
        }
        const timer = setTimeout(() => updatePendingSchedule(null), remaining)
        return () => clearTimeout(timer)
    }, [pendingSchedule, updatePendingSchedule])

    const handleSend = useCallback(async (
        text: string,
        attachments?: AttachmentMetadata[],
        scheduledAt?: number | null,
        intent: ComposerSendIntent = 'default',
    ) => {
        // Route through the scratchlist-aware wrapper. When scratchlistMode
        // is on AND the payload is pure text, this turns into
        // addScratchlistEntry; otherwise it goes to props.onSend (the chat
        // send path). The wrapper resolves true on success either way so
        // the composer-clear is shared, but the schedule-clear / scroll
        // dance below must gate on the actual route taken (not just
        // scratchlistMode), or a scheduled chat send made while the
        // scratchlist toggle is on will leave pendingSchedule sticky and
        // the next normal send would reuse the same schedule. (Per
        // upstream review on PR #798: [Major] "Clear accepted scheduled
        // chat sends after scratchlist fallback".)
        const routedToScratchlist = shouldRouteToScratchlist(scratchlistMode, attachments, scheduledAt)
        const deliveryMode = resolveMessageDeliveryMode({
            agentFlavor,
            // Do not use assistant-ui's broader `isRunning` here: a
            // child-agent run is not the Pi main session's steer target.
            isSessionThinking: props.session.thinking,
            intent,
            scheduledAt,
            routesToScratchlist: routedToScratchlist,
        })
        const accepted = await onSendForComposer(text, attachments, scheduledAt, deliveryMode)
        if (!accepted) return
        // A stop still pending (its force timer, a resend) was for what was
        // running before this message; it must not land on the turn it starts.
        stop.release()
        if (!routedToScratchlist) {
            // Clear pendingSchedule only after the mutation is actually
            // accepted - covers both pre-mutation guards AND async
            // inactive-session resume failure. SessionChat is the single
            // owner of schedule clear (HappyComposer no longer clears on
            // its own send path). Schedule clear / forced scroll only
            // matter for chat sends; scratchlist adds don't have a
            // schedule and shouldn't move the chat viewport.
            updatePendingSchedule(null)
            setForceScrollToken((token: any) => token + 1)
        }
    }, [agentFlavor, onSendForComposer, props.session.thinking, scratchlistMode, updatePendingSchedule, stop.release])

    const attachmentAdapter = useMemo(() => {
        if (props.session.active && scratchlistMode) {
            const adapter = createScratchlistAttachmentAdapter(props.api, props.session.id)
            scratchlistAdapterRef.current = adapter
            return adapter
        }
        scratchlistAdapterRef.current = null
        if (props.session.active) {
            return createAttachmentAdapter(props.api, props.session.id)
        }
        // Only offer attachments on inactive sessions that can actually resume;
        // otherwise file picks become stuck error attachments that cannot send.
        if (!inactiveCanResume || !props.resolveSessionIdForUpload) {
            return undefined
        }
        // Keep one resume promise for every generator created by this adapter
        // instance. Preview generation can outlive navigation; a remount clears
        // the router cache, so a second file must reuse this closure's promise
        // instead of starting a fresh resume against the retired source id.
        let uploadResolution: Promise<string> | undefined
        const resolveUploadSession = () => {
            uploadResolution ??= props.resolveSessionIdForUpload!(props.session.id).catch((error: any) => {
                uploadResolution = undefined
                throw error
            })
            return uploadResolution
        }
        return createAttachmentAdapter(
            props.api,
            props.session.id,
            resolveUploadSession as () => Promise<string>,
            async (resolvedSessionId, pending) => {
                // Include the in-flight file and coalesce multi-file drops into
                // one transfer + navigation before the source composer unmounts.
                // isCancelled is sampled at save time so a mid-handoff remove
                // still drops the file (and any prior inactive persist of it).
                await handoffComposerDraft(
                    props.session.id,
                    resolvedSessionId,
                    pending,
                    async (targetSessionId) => {
                        props.onUploadSessionResolved?.(targetSessionId)
                    },
                )
            },
        )
    }, [props.api, props.session.id, props.session.active, props.resolveSessionIdForUpload, scratchlistMode, inactiveCanResume])


    const latestFileChanges = useMemo(() => {
        const lastUserIndex = visibleBlocks.reduce((latest: number, block: VisibleChatBlock, index: number) => block.kind === 'user-text' ? index : latest, -1)
        const latestBlocks = visibleBlocks.slice(lastUserIndex + 1)
        const summary = summarizeFileChanges(latestBlocks)
        return summary.files > 0 ? summary : null
    }, [visibleBlocks])

    const runtime = useHappyRuntime({
        session: props.session,
        blocks: visibleBlocks,
        messagesVersion: props.messagesVersion,
        historyVersion: props.historyVersion,
        viewMode: props.viewMode,
        isSyncingTail: props.isSyncingTail,
        isLoadingMore: props.isLoadingMoreMessages,
        isSending: props.composerLocked ?? props.isSending,
        // Only the session's authoritative turn state drives thread running
        // (`Thinking` indicator, Stop button, and history-action lock): a
        // stale child-agent card left in the window cache must not pin them on.
        isRunning: props.session.thinking,
        onSendMessage: handleSend,
        attachmentOrderRef,
        onAbort: handleAbort,
        attachmentAdapter,
        allowSendWhenInactive: true,
        pendingScheduleRef,
        pendingSendIntentRef,
    })

    return (
        // With the bot ledger open on desktop (sm: up) the chat column makes room for it: its width
        // (440px, see BotLedgerSheet) plus a gap, so the header's buttons and the composer's send key
        // reflow into the remaining width instead of sitting under the sheet. Below sm: the ledger
        // is a full-screen modal and nothing is padded.
        <div className={`flex h-full min-h-0 min-w-0 w-full max-w-full flex-col overflow-x-hidden${homeBot && ledgerOpen ? ' sm:pr-[452px]' : ''}`}>
            <SessionHeader
                session={props.session}
                fileChanges={latestFileChanges}
                serviceTier={effectiveCodexServiceTier}
                onBack={props.onBack}
                onToggleFiles={props.session.metadata?.path ? handleToggleFiles : undefined}
                filesActive={filesPanelOpen}
                onToggleOutline={handleToggleOutline}
                outlineActive={outlineOpen}
                onToggleLedger={homeBot ? () => setLedgerOpen((open: any) => !open) : undefined}
                ledgerActive={ledgerOpen}
                ledgerBadge={homeBot?.counts.needsYou ?? 0}
                onToggleConciseView={() => setConciseChatMode(!conciseChatMode)}
                conciseViewActive={conciseChatMode}
                onToggleTerminal={canViewAgentTerminal ? () => setTerminalVisible((v: any) => !v) : undefined}
                terminalActive={terminalVisible}
                api={props.api}
                titleSuggestionAvailable={props.titleSuggestionAvailable}
                canReopen={inactiveCanResume}
                reopenDisabledReason={props.reopenDisabledReason}
                reopenHint={props.reopenHint}
                onSessionDeleted={props.onBack}
                onSessionReopened={async (newSessionId) => {
                    await transferComposerDraftThenNavigate(
                        props.session.id,
                        newSessionId,
                        () => navigate({
                            to: '/sessions/$sessionId',
                            params: { sessionId: newSessionId },
                            replace: true,
                            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
                        }),
                    )
                }}
            />

            <CursorMigrationBanner metadata={props.session.metadata} />

            {/* When the hub could not start the session on its planned model: which one it runs on, and why. */}
            <ModelFallbackNotice metadata={props.session.metadata} gatewayNameOf={modelNoticeGatewayNameOf} />

            {homeBot ? (
                <>
                    <BotLedgerBar bot={homeBot} active={ledgerOpen} onToggle={() => setLedgerOpen((open: any) => !open)} />
                    <BotLedgerSheet
                        api={props.api}
                        botId={homeBot.id}
                        isOpen={ledgerOpen}
                        onOpenChange={setLedgerOpen}
                        onOpenSession={openLedgerSession}
                    />
                </>
            ) : null}

            {resolveSessionStatus(props.session) ? (
                <SessionStatusPanel
                    status={resolveSessionStatus(props.session)}
                    onAckNotice={props.api.ackNotice ? (noticeId) => props.api.ackNotice(noticeId) : undefined}
                />
            ) : null}

            <ModelErrorBanner
                metadata={props.session.metadata}
                onDismiss={handleAcknowledgeModelError}
                onBridge={agentFlavor === 'cursor' && props.session.active
                    ? handleBridgeModelError
                    : undefined}
                isBridging={isBridgingModelError || bridgePending}
                bridgeErrorReason={visibleBridgeFailureReason(bridgeFailure, currentModelError?.eventId)}
            />

            <div className="flex flex-col min-h-0 min-w-0 w-full max-w-full flex-1">
            {props.session.teamState && (
                <TeamPanel teamState={props.session.teamState} />
            )}

            {inactiveBanner && !restoring ? (
                <NoticeCard
                    inline
                    className="px-3 pt-3"
                    testId="inactive-session-banner"
                    tone="info"
                    icon={<InfoIcon className="h-4 w-4" />}
                    title={t(inactiveBanner)}
                />
            ) : null}

            <ToolSemanticsProvider api={props.api}>
            <AssistantRuntimeProvider runtime={runtime}>
            {/* What can still be done with a message the agent does not have yet, shared by the
                thread's waiting bubble and the pending panel's rows. It reads the composer,
                so it sits inside the runtime. */}
            <QueuedMessageActionsProvider
                api={props.api}
                sessionId={props.session.id}
                pendingSchedule={pendingSchedule}
                pendingScheduleRevision={pendingScheduleRevision}
                onEdit={({ pendingSchedule: restored }) => {
                    // Restore the schedule so the clock button re-activates
                    updatePendingSchedule(restored)
                    // The text is in the composer now: the user is done with the panel for the moment.
                    setPendingOpen(false)
                }}
                deliveryActive={props.session.active && props.session.thinking}
                canSteer={profile?.steer !== false && props.session.active && props.session.thinking
                    && hasActiveSteeringTurn(props.session)
                    && !controlledByUser}
                sharedNative={props.session.metadata?.capabilities?.concurrentClients === true}
                sessionOffline={!props.session.active}
                // What a waiting prompt waits for, as the hub says of this session; kept current by `prompt-wait-changed`.
                promptWait={props.session.promptWait}
                sessionVersion={props.session.metadata?.version}
                resumeSession={props.resolveSessionIdForUpload}
                compactionPendingMessageIds={agentFlavor === 'codex' && props.session.active
                    && props.session.agentState?.steeringActive === true
                    ? props.session.agentState.codexCompactionPendingMessageIds ?? undefined : undefined}
                onCancelSending={props.onCancelSending}
            >
                <QueuedActionsBridge capture={(actions) => { queuedActionsRef.current = actions }} />
                <ShareSeedConsumer sessionId={props.session.id} sessionActive={props.session.active} />
                {forkFlow.preview ? (
                    <ForkPreviewDialog
                        isOpen
                        view={forkFlow.preview.view}
                        prefixMayHaveMore={props.hasMoreMessages || forkFlow.preview.view.prefixTruncated}
                        stale={forkFlow.stale}
                        loading={forkFlow.loading}
                        dshHistorical={dshForkMachine}
                        onCancel={forkFlow.closePreview}
                        onConfirm={forkFlow.confirmPreview}
                    />
                ) : null}
                {forkFlow.legacyFallback && forkFlow.legacyRequest?.intent !== 'rewind' ? (
                    <ConfirmDialog
                        isOpen
                        onClose={() => { if (!forkFlow.confirming) forkFlow.closePreview() }}
                        title={t('message.fork.confirmTitle')}
                        description={t('message.fork.confirmDescription')}
                        confirmLabel={t('message.fork')}
                        confirmingLabel={t('message.fork.confirming')}
                        isPending={forkFlow.confirming}
                        centerTitle
                        onConfirm={forkFlow.confirmLegacy}
                    />
                ) : null}
                {forkFlow.legacyFallback && forkFlow.legacyRequest?.intent === 'rewind' ? (
                    <ConfirmDialog
                        isOpen
                        onClose={() => { if (!forkFlow.confirming) forkFlow.closePreview() }}
                        title={t('message.rewind.confirmTitle')}
                        description={t('message.rewind.confirmDescription')}
                        confirmLabel={t('message.rewind')}
                        confirmingLabel={t('message.rewind.confirming')}
                        isPending={forkFlow.confirming}
                        destructive
                        centerTitle
                        onConfirm={forkFlow.confirmLegacy}
                    />
                ) : null}
                {forkFlow.errorMessage && !forkFlow.preview ? (
                    <ConfirmDialog
                        isOpen
                        onClose={forkFlow.closePreview}
                        title={forkFlow.errorIntent === 'rewind' ? t('message.rewind.confirmTitle') : t('message.fork.confirmTitle')}
                        description={forkFlow.errorMessage}
                        confirmLabel={forkFlow.errorWasConnectFailure ? t('button.retry') : t('dialog.reopen.dismiss')}
                        confirmingLabel={forkFlow.errorWasConnectFailure ? t('button.retry') : t('dialog.reopen.dismiss')}
                        isPending={forkFlow.loading}
                        hideCancel
                        keepOpenAfterConfirm={forkFlow.errorWasConnectFailure}
                        centerTitle
                        onConfirm={async () => {
                            if (forkFlow.errorWasConnectFailure) forkFlow.retryPreview()
                            else forkFlow.closePreview()
                        }}
                    />
                ) : null}
                <AbortRestoreConsumer messages={normalizedMessages} onAbortRestore={props.onAbortRestore ?? (() => {})} />
                <DragDropZone disabled={(!props.session.active && !inactiveCanResume) || props.isSending || pendingSchedule != null || isScratchlistParking}>
                    <div ref={chatFlowRef} className="relative flex min-h-0 flex-1 flex-col">
                      {/* The pending panel opens over the terminal and the thread alike, and stops at the composer. */}
                      <div className="relative flex min-h-0 min-w-0 w-full max-w-full flex-1 flex-col">
                        {canViewAgentTerminal && terminalMounted && (
                            // SessionChatInner is keyed by session.id, so switching sessions remounts this subtree.
                            <Suspense fallback={null}>
                                <AgentTerminalView
                                    sessionId={props.session.id}
                                    visible={terminalVisible}
                                    className={terminalVisible ? 'flex-1 min-h-0 min-w-0 w-full max-w-full' : 'hidden'}
                                />
                            </Suspense>
                        )}
                        <div className={(terminalVisible && canViewAgentTerminal) ? 'hidden' : 'flex min-h-0 min-w-0 w-full max-w-full flex-1 flex-col'}>

                    {props.session.metadata?.conversationBranch ? (
                        <NoticeCard
                            inline
                            className="px-3 pt-3"
                            testId="conversation-branch-notice"
                            tone="info"
                            icon={<InfoIcon className="h-4 w-4" />}
                            title={(
                                <span className="break-words">
                                    <Link to="/sessions/$sessionId" params={{ sessionId: props.session.metadata.conversationBranch.sourceSessionId }} className="underline">
                                        {t('branch.source')}
                                    </Link>{' · '}{t('branch.filesNotice')}
                                </span>
                            )}
                        >
                            {props.session.metadata.conversationBranch.state !== 'started'
                                ? <p role="status">{t('branch.uncertain')}</p> : null}
                        </NoticeCard>
                    ) : null}
                    {branchPoint && props.session.metadata?.machineId ? <BranchConversationDialog
                        api={props.api}
                        machineId={props.session.metadata.machineId}
                        sourceAgent={props.session.metadata.flavor ?? 'claude'}
                        messageLocalId={branchPoint.messageLocalId}
                        messageId={branchPoint.messageId}
                        onClose={() => setBranchPoint(null)}
                        onSubmit={async options => {
                            setHistoryActionPending(true)
                            try {
                                const result = await props.api.branchConversation(props.session.id, options)
                                await navigate({ to: '/sessions/$sessionId', params: { sessionId: result.sessionId }, ...PRESERVE_SESSION_SIDEBAR_SCROLL })
                                setBranchPoint(null)
                            } finally { setHistoryActionPending(false) }
                        }}
                    /> : null}
                    <HappyThread
                        // Key with prefix: different components under the same session
                        // (thread, scratchlist, composer) must have distinct keys to avoid
                        // React reconciliation issues when switching sessions rapidly.
                        // Without prefixes, React may reuse the wrong component's DOM/localStorage.
                        key={`thread-${props.session.id}`}
                        restoring={restoring}
                        api={props.api}
                        session={props.session}
                        serviceTier={effectiveCodexServiceTier}
                        sessionId={props.session.id}
                        metadata={threadMetadata}
                        disabled={sessionInactive}
                        allowInactiveFork={sessionInactive && props.session.metadata?.flavor === 'codex'
                            && Boolean(props.session.metadata?.codexSessionId && props.session.metadata?.machineId)}
                        dshHistoricalFork={dshForkMachine}
                        onRefresh={props.onRefresh}
                        onRetryMessage={props.onRetryMessage}
                        onContinuePlan={handleContinuePlan}
                        historyActionPending={forkFlow.loading || historyActionPending}
                        onBranchConversation={canBranchConversation ? handleBranchConversation : undefined}
                        onForkConversation={controlledByUser && !sessionInactive ? undefined : onForkConversation}
                        onRewindConversation={controlledByUser ? undefined : onRewindConversation}
                        openSessionFile={handleOpenSessionFile}
                        isLatestCompletedBoundary={isLatestCompletedBoundary}
                        assistantForkPoints={assistantForkPoints}
                        onViewModeChange={props.onViewModeChange}
                        onJumpToTail={props.onJumpToTail}
                        readThroughRevision={!terminalVisible && props.viewMode === 'tail' ? props.readThroughRevision : undefined}
                        isSyncingTail={props.isSyncingTail}
                        isCatchingUpFromCache={props.isCatchingUpFromCache}
                        cachedTailFirstFrame={props.cachedTailFirstFrame}
                        messagesWarning={props.messagesWarning}
                        pageLoadError={props.messagesPageLoadError}
                        loadStatus={props.messagesLoadStatus}
                        onRetryLoad={props.onRetryLoad}
                        hasMoreMessages={props.hasMoreMessages}
                        hasMoreNewerMessages={props.hasMoreNewerMessages}
                        isLoadingMoreMessages={props.isLoadingMoreMessages}
                        onLoadMore={props.onLoadMore}
                        onLoadNewer={props.onLoadNewer}
                        onCancelLoadMore={props.onCancelLoadMore}
                        unseenCount={unseenCount}
                        rawMessagesCount={visibleMessages.length}
                        normalizedMessagesCount={normalizedMessages.length}
                        messagesVersion={props.messagesVersion}
                        historyVersion={props.historyVersion}
                        forceScrollToken={forceScrollToken}
                        outlineOpen={outlineOpen}
                        outlineItems={outlineItems}
                        onOutlineOpenChange={setOutlineOpen}
                        initialTargetMessageId={pendingMessageTarget?.messageId ?? props.initialTargetMessageId}
                        initialTargetMessageQuery={pendingMessageTarget ? undefined : props.initialTargetMessageQuery}
                        targetHighlightKind={pendingMessageTarget ? 'pending-request' : 'search'}
                        searchRequestId={(props.searchRequestId ?? 0) + (pendingMessageTarget?.version ?? 0)}
                        onLoadMessageContext={props.onLoadMessageContext}
                        onInitialTargetConsumed={pendingMessageTarget
                            ? consumeMessagePendingRequestTarget
                            : props.onInitialTargetConsumed}
                        onSearchTargetDismissed={pendingMessageTarget
                            ? dismissMessagePendingRequestTarget
                            : props.onSearchTargetDismissed}
                    />
                    </div>
                        <PendingPanelHost
                            api={props.api}
                            sessionId={props.session.id}
                            agentBusy={props.session.thinking}
                            open={pendingOpen}
                            onOpenChange={handlePendingOpenChange}
                        />
                      </div>

                    {/* A panel open over the conversation takes the composer's place on a phone. */}
                    <FloatingComposerLayer containerRef={chatFlowRef} hidden={outlineOpen || pendingOpen}>
                        {codexCollaborationModeSupported && codexModelsState.error ? (
                            <NoticeCard
                                inline
                                className="px-3 pb-2"
                                testId="codex-models-load-failed"
                                tone="warning"
                                icon={<AlertTriangleIcon className="h-4 w-4" />}
                                title={`${t('session.codexModelsLoadFailed')}: ${codexModelsState.error}`}
                            />
                        ) : null}

                        {/*
                         * tiann/hapi#893: one-time banner shown on first
                         * v2-load when localStorage entries got migrated to
                         * the hub. Sits above the drawer so the operator
                         * sees it whether or not the drawer is open.
                         * Auto-renders nothing unless `migrationStatus ===
                         * 'completed'`.
                         */}
                        <ScratchlistMigrationBanner
                            migrationStatus={scratchlist.migrationStatus}
                            onDismiss={scratchlist.dismissMigrationBanner}
                        />

                        <div className="px-3">
                            <AsyncQuestionsPanel
                                key={`questions-${props.session.id}`}
                                api={props.api}
                                sessionId={props.session.id}
                                requests={props.session.agentState?.requests}
                                disabled={sessionInactive}
                                onRefresh={props.onRefresh}
                                targetRequestId={pendingAsyncTarget?.requestId}
                                targetVersion={pendingAsyncTarget?.version}
                                onTargetConsumed={consumeAsyncPendingRequestTarget}
                            />
                            {/*
                             * Scratchlist drawer - composer-controlled. Only
                             * mounted when the operator clicks the notepad icon
                             * in the composer toolbar. State lives in the
                             * useScratchlist hook above (so the toolbar counter
                             * and the drawer share one source of truth).
                             */}
                            {scratchlistMode ? (
                                <ScratchlistDrawerHost
                                    sessionId={props.session.id}
                                    api={props.api}
                                    entries={scratchlist.entries}
                                    onMove={scratchlist.move}
                                    onDelete={scratchlist.remove}
                                    onSend={props.onSend}
                                    onExitScratchlistMode={() => setScratchlistMode(false)}
                                    disabled={props.isSending || isScratchlistParking}
                                />
                            ) : null}
                        </div>

                        <HappyComposer
                        focusInputRef={focusComposerRef}
                        key={`composer-${props.session.id}`}
                        sessionId={props.session.id}
                        canRestoreAttachments={props.session.active}
                        isAborting={stop.busy}
                        attachmentsEnabled={attachmentAdapter !== undefined}
                        onUploadDraftSnapshot={(text, attachments) => {
                            uploadDraftSnapshotRef.current = { text, attachments }
                        }}
                        attachmentOrderRef={attachmentOrderRef}
                        resolveSessionMentionTooltip={resolveSessionMentionTooltip}
                        disabled={props.composerLocked ?? props.isSending}
                        pendingSchedule={pendingSchedule}
                        onSchedule={updatePendingSchedule}
                        onClearSchedule={() => updatePendingSchedule(null)}
                        createSessionTask={createSessionTaskFromComposer}
                        api={props.api}
                        permissionMode={props.session.permissionMode}
                        collaborationMode={codexCollaborationModeSupported ? props.session.collaborationMode : undefined}
                        copilotAgentMode={agentFlavor === 'copilot' ? props.session.copilotAgentMode : undefined}
                        model={agentFlavor === 'agy'
                            ? agyCurrentModel
                            : agentFlavor === 'zcode'
                                // zcode's reset value is 'default' (the bridge's
                                // config-option default); normalize it onto the
                                // composer's null "Default" entry so the picker
                                // highlights the reset row instead of nothing.
                                ? (props.session.model?.trim().toLowerCase() === 'default'
                                    ? null
                                    : props.session.model ?? null)
                                : props.session.model}
                        modelReasoningEffort={agentFlavor === 'codex' || agentFlavor === 'opencode'
                            ? props.session.modelReasoningEffort
                            : agentFlavor === 'dsh'
                                // dsh has no provider-default level: while Berry Bot
                                // stores none, show what the agent really runs with.
                                ? (props.session.modelReasoningEffort?.trim()
                                    || dshModelsState.currentEffortId?.trim()
                                    || null)
                                : agentFlavor === 'hermes'
                                    // hermes's reset value is 'default' (Provider
                                    // default); normalize it onto the null "Default"
                                    // entry the same way.
                                    ? (props.session.modelReasoningEffort?.trim().toLowerCase() === 'default'
                                        ? null
                                        : props.session.modelReasoningEffort?.trim() || null)
                                    : undefined}
                        defaultModelReasoningEffort={agentFlavor === 'codex'
                            ? resolveCodexModel(codexModelsState.models, props.session.model)?.defaultReasoningEffort
                            : undefined}
                        effort={agentFlavor === 'agy' ? agyCurrentEffort : props.session.effort}
                        effortExplicit={(props.session.metadata as Record<string, unknown> | undefined)?.effortExplicit === true}
                        agentFlavor={agentFlavor}
                        machineId={sessionMachineId}
                        inputTranslation={inputTranslation.visible ? {
                            enabled: inputTranslation.enabled,
                            fromDefault: inputTranslation.fromDefault,
                            pending: inputTranslation.pending,
                            onToggle: handleToggleInputTranslation
                        } : undefined}
                        availableModelOptions={
                            agentFlavor === 'codex'
                                ? codexModelOptions
                                : agentFlavor === 'cursor'
                                    ? (
                                        cursorCatalogPending
                                        || !cursorPicker
                                        || cursorPicker.modelOptions.length === 0
                                            ? undefined
                                            : cursorPicker.modelOptions
                                    )
                                    : agentFlavor === 'opencode'
                                        ? opencodeModelOptions
                                        : agentFlavor === 'grok'
                                            ? grokModelOptions
                                        : agentFlavor === 'copilot'
                                            ? copilotModelOptions
                                            : agentFlavor === 'kimi'
                                                ? kimiModelOptions
                                            : agentFlavor === 'agy'
                                                ? agyModelOptions
                                            : agentFlavor === 'dsh'
                                                ? dshModelOptions
                                            : agentFlavor === 'hermes'
                                                ? hermesModelOptions
                                            : agentFlavor === 'zcode'
                                                ? zcodeModelOptions
                                        // Berry intentionally has no runtime
                                        // model options (no ACP config-option
                                        // face; spawn-time BERRY_AGENT_MODEL is
                                        // the only lever), so it falls through
                                        // to claudeModelOptions, which is
                                        // undefined for berry and keeps the
                                        // composer's model picker hidden.
                                        // Pi gets its provider-qualified model list from the piModels prop;
                                        // feeding piModelOptions here would make the generic Ctrl/Cmd+M
                                        // cycler (getNextModelForFlavor) post a bare modelId string,
                                        // which loses the provider and can pick the wrong cached
                                        // match or throw in runPi. undefined makes the shortcut a no-op
                                        // so Pi model changes go through the settings sheet only;
                                        // claudeModelOptions is undefined for every non-Claude flavor.
                                        : claudeModelOptions
                        }
                        piModels={piModels}
                        piSelectedModel={agentFlavor === 'pi' ? piSelectedModel : undefined}
                        onShowMoreModels={
                            canEditCatalog
                            && ((agentFlavor === 'claude' && claudeModelsState.catalogRevision !== undefined)
                                || (agentFlavor === 'dsh' && dshModelsState.catalogRevision !== undefined))
                                ? () => setModelCatalogDialogOpen(true)
                                : undefined
                        }
                        availableModelReasoningEffortOptions={
                            agentFlavor === 'codex'
                                ? codexReasoningEffortOptions
                                : agentFlavor === 'opencode' && opencodeReasoningEffortState.options.length > 0
                                    ? opencodeReasoningEffortState.options
                                    : agentFlavor === 'dsh'
                                        ? dshReasoningEffortOptions
                                        : agentFlavor === 'hermes'
                                            ? hermesReasoningEffortOptions
                                            : undefined
                        }
                        availableEffortOptions={
                            agentFlavor === 'agy'
                                ? agyEffortOptions
                                : agentFlavor === 'grok' && grokEffortState.options.length > 0
                                ? grokEffortState.options
                                : agentFlavor === 'copilot'
                                ? copilotEffortOptions
                                : agentFlavor === 'kimi'
                                ? kimiEffortOptions
                                : claudeEffortOptions
                        }
                        active={props.session.active}
                        resuming={restoring}
                        allowSendWhenInactive
                        resolveSessionIdForVoice={props.resolveSessionIdForVoice}
                        onVoiceSessionResolved={props.onVoiceSessionResolved}
                        onResumeStoredDraft={() => handleSend('', undefined, null)}
                        thinking={props.session.thinking}
                        hasMessages={visibleMessages.length > 0 || normalizedMessages.length > 0}
                        agentState={props.session.agentState}
                        onPendingRequestClick={locatePendingRequest}
                        contextSize={reduced.latestUsage?.contextSize}
                        contextCacheRead={reduced.latestUsage?.cacheRead}
                        contextInputTokens={reduced.latestUsage?.inputTokens}
                        contextCacheCreation={reduced.latestUsage?.cacheCreation}
                        contextWindow={reduced.latestUsage?.contextWindow ?? piContextWindow}
                        contextModel={reduced.latestUsage?.model ?? props.session.model}
                        controlledByUser={controlledByUser}
                        onCollaborationModeChange={
                            codexCollaborationModeSupported && props.session.active && !controlledByUser
                                ? handleCollaborationModeChange
                                : undefined
                        }
                        onCopilotAgentModeChange={
                            agentFlavor === 'copilot' && props.session.active && !controlledByUser
                                ? handleCopilotAgentModeChange
                                : undefined
                        }
                        onPermissionModeChange={
                            agentFlavor === 'copilot' && controlledByUser
                                ? undefined
                                : handlePermissionModeChange
                        }
                        selectedModelBase={
                            agentFlavor === 'cursor' && cursorPicker
                                ? cursorSelectedBaseValue
                                : undefined
                        }
                        selectedModelVariant={
                            agentFlavor === 'cursor' && !cursorCatalogPending
                                ? cursorVariantSelectValue
                                : undefined
                        }
                        modelEffortOptions={
                            agentFlavor === 'cursor'
                                && !cursorCatalogPending
                                && cursorPicker?.mode === 'dual'
                                && cursorModelEffortOptions
                                && cursorModelEffortOptions.length > 1
                                ? cursorModelEffortOptions
                                : undefined
                        }
                        resolveModelVariantsForBase={
                            agentFlavor === 'cursor' && cursorPicker?.mode === 'dual'
                                ? resolveCursorVariantsForBase
                                : undefined
                        }
                        onModelChange={
                            profile?.modelChange === false ? undefined : agentFlavor === 'codex'
                                ? (props.session.active && !controlledByUser && !codexModelsState.error ? handleModelChange : undefined)
                                : agentFlavor === 'cursor'
                                    ? (props.session.active
                                        && !controlledByUser
                                        && !cursorCatalogPending
                                        && !cursorModelsState.error
                                        && cursorPicker
                                        && cursorPicker.modelOptions.length > 0
                                        ? ((model) => handleCursorBaseModelChange(typeof model === 'string' ? model : model?.modelId ?? null))
                                        : undefined)
                                    : agentFlavor === 'pi'
                                        ? (props.session.active && !piModelsState.error ? handleModelChange : undefined)
                                        : agentFlavor === 'grok'
                                            ? (props.session.active && !controlledByUser && !grokModelsState.error
                                                ? handleModelChange
                                                : undefined)
                                        : agentFlavor === 'copilot'
                                            ? (props.session.active && !controlledByUser
                                                ? handleModelChange
                                                : undefined)
                                        : handleModelChange
                        }
                        onModelEffortChange={
                            profile?.modelChange !== false && agentFlavor === 'cursor'
                                && props.session.active
                                && !controlledByUser
                                && !cursorCatalogPending
                                && !cursorModelsState.error
                                ? handleCursorEffortChange
                                : undefined
                        }
                        onModelReasoningEffortChange={
                            supportsModelReasoningEffort
                                && props.session.active
                                && !controlledByUser
                                && (agentFlavor !== 'opencode' || opencodeReasoningEffortState.options.length > 0)
                                ? handleModelReasoningEffortChange
                                : undefined
                        }
                        onEffortChange={
                            profile?.effort === false ? undefined : agentFlavor === 'agy'
                                ? (props.session.active && !controlledByUser && agyEffortOptions.length > 0
                                    ? handleEffortChange
                                    : undefined)
                                : agentFlavor === 'grok'
                                ? (props.session.active && !controlledByUser && grokEffortState.options.length > 0
                                    ? handleEffortChange
                                    : undefined)
                                : agentFlavor === 'copilot'
                                ? (props.session.active && !controlledByUser && copilotEffortOptions.length > 0
                                    ? handleEffortChange
                                    : undefined)
                                : agentFlavor === 'kimi'
                                ? (props.session.active && !controlledByUser && kimiEffortOptions.length > 0
                                    ? handleEffortChange
                                    : undefined)
                                : handleEffortChange
                        }
                        serviceTier={effectiveCodexServiceTier}
                        onServiceTierChange={
                            agentFlavor === 'codex'
                                && props.session.active
                                && !controlledByUser
                                && !codexModelsState.error
                                && codexModelAdvertisesFastTier(props.session.model, codexModelsState.models)
                                ? handleServiceTierChange
                                : undefined
                        }
                        onSwitchToRemote={handleSwitchToRemote}
                        onTerminal={props.session.active && terminalSupported ? handleViewTerminal : undefined}
                        terminalUnsupported={props.session.active && !terminalSupported}
                        autocompleteSuggestions={props.autocompleteSuggestions}
                        availableSlashCommands={props.availableSlashCommands}
                        voiceStatus={voice?.status}
                        voiceMicMuted={voice?.micMuted}
                        onVoiceToggle={voice && voiceBackendReady ? handleVoiceToggle : undefined}
                        onVoiceMicToggle={voice && voiceBackendReady ? handleVoiceMicToggle : undefined}
                        voiceTranscriptionApi={props.api}
                        scratchlistMode={scratchlistMode}
                        scratchlistCount={scratchlist.entries.length}
                        onScratchlistToggle={handleScratchlistToggle}
                        onParkScratchlist={onParkScratchlist}
                        onScratchlistParkingChange={setIsScratchlistParking}
                        dictateHotkeyRef={dictateHotkeyRef}
                        sendError={props.sendError ?? null}
                        onClearSendError={handleClearSendError}
                        onSuppressSendErrorRestore={props.onSuppressSendErrorRestore}
                        onSendErrorNotRestored={props.onSendErrorNotRestored}
                        onSendErrorRestored={props.onSendErrorRestored}
                        onSendRefused={props.onSendBlocked}
                        pendingSendIntentRef={pendingSendIntentRef}
                        />
                    </FloatingComposerLayer>
                    </div>
                </DragDropZone>
            </QueuedMessageActionsProvider>
            </AssistantRuntimeProvider>
            </ToolSemanticsProvider>
            </div>

            {/* Voice session component - renders nothing but initializes voice backend */}
            {voice && (
                <Suspense fallback={null}>
                    <VoiceBackendSession
                        api={props.api}
                        micMuted={voice.micMuted}
                        onStatusChange={voice.setStatus}
                        onReadyChange={setVoiceBackendReady}
                    />
                </Suspense>
            )}

            <ConfirmDialog
                isOpen={rewindForkFallback !== null}
                onClose={() => setRewindForkFallback(null)}
                title={t('message.rewind.fallbackTitle')}
                description={t('message.rewind.fallbackDescription')}
                confirmLabel={t('message.rewind.fallbackFork')}
                confirmingLabel={t('message.rewind.fallbackForking')}
                isPending={false}
                onConfirm={async () => onRewindForkFallback()}
            />

            {canEditCatalog && (agentFlavor === 'claude' || agentFlavor === 'dsh') ? (
                <ModelCatalogDialog
                    open={modelCatalogDialogOpen}
                    onOpenChange={setModelCatalogDialogOpen}
                    api={props.api}
                    agent={agentFlavor}
                    machineId={sessionMachineId}
                />
            ) : null}
        </div>
    )
}
