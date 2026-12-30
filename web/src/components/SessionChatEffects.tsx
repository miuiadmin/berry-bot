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
import { AbortRestoreConsumer, AgentTerminalView, ScratchlistDrawerHost, VoiceBackendSession, applyGlobalSelectAll, applyModelChangeWithReasoningRollback, buildAgyComposerModelOptions, buildGoalStateMessages, isScratchlistHotkeyBlockedTarget, isScratchlistToggleHotkey, isUninvokedScheduledMessage, mergeStagedAttachmentsInOrder, opencodeEffortOptionsInvalidationKey, resolveEffortForModelChange, resolveLatestCompletedBoundaryIdForView, resolvePiContextWindow, shouldAutoClearPendingSchedule, shouldClearReasoningEffortForModelChange, shouldRouteToScratchlist, type BoundaryProjection, type CompletedBoundaryMemory, type PendingRequestNavigation, type PendingRequestTarget, type SessionChatProps, type SessionModelSelection } from './SessionChatHelpers'

export function useSessionChatEffects(ctx: any) {
    const {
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
    } = ctx

    const handleToggleInputTranslation = useCallback(() => {
        void inputTranslationToggle().catch((error: unknown) => {
            addToast?.({
                title: t('dialog.error.default'),
                body: error instanceof Error ? error.message : t('dialog.error.default'),
                sessionId: props.session.id,
                url: `/sessions/${props.session.id}`
            })
        })
    }, [addToast, inputTranslationToggle, props.session.id, t])
    // A running session discovers its models over its own connection (kimi
    // provider list --json), so this works without a background runner;
    // switching itself still goes through the existing ACP setModel path.
    const kimiModelsState = useKimiModelsForSession({
        api: props.api,
        sessionId: props.session.id,
        enabled: agentFlavor === 'kimi' && props.session.active
    })
    const kimiEffortOptions = useKimiReasoningEffortOptions({
        api: props.api,
        sessionId: props.session.id,
        model: props.session.model,
        enabled: agentFlavor === 'kimi' && props.session.active && !controlledByUser
    })
    const kimiModelOptions = useMemo(() => (
        agentFlavor === 'kimi' && kimiModelsState.availableModels.length > 0
            ? buildKimiSessionModelOptions(kimiModelsState.availableModels)
            : undefined
    ), [agentFlavor, kimiModelsState.availableModels])
    // dsh exposes its catalog through ACP config options (Zed-style grouped
    // provider/model tuples flattened server-side into opaque value strings);
    // switching rides the generic session config rail like kimi/agy.
    const [modelCatalogDialogOpen, setModelCatalogDialogOpen] = useState(false)
    const sessionModelSourceId = props.session.metadata?.modelSourceId ?? null
    // Ticking models is the hub owner's; anyone else gets the list as it is, without the way into it.
    const appToken = useContext(AppContext)?.token
    const canEditCatalog = Boolean(appToken) && getNamespaceFromToken(appToken ?? '') === 'default'
    const dshModelsState = useDshModelsForSession({
        api: props.api,
        sessionId: props.session.id,
        enabled: agentFlavor === 'dsh' && props.session.active
    })
    const dshModelOptions = useMemo(() => (
        agentFlavor === 'dsh'
            ? buildDshCatalogPickerOptions({
                models: dshModelsState.availableModels,
                catalogRevision: dshModelsState.catalogRevision,
                currentModel: props.session.model,
                currentSourceId: sessionModelSourceId,
                showMoreLabel: canEditCatalog && dshModelsState.catalogRevision !== undefined ? t('composer.modelPicker.showMore') : undefined,
                formatUnavailableReason: (reason) => formatModelUnavailableReason(t, reason),
            })
            : undefined
    ), [agentFlavor, dshModelsState.availableModels, dshModelsState.catalogRevision, props.session.model, sessionModelSourceId, canEditCatalog, t])
    // dsh advertises its `reasoning_effort` config option (category
    // thought_level) through the session catalog. `effortOptions` is
    // undefined while discovery is pending or on a runner that predates the
    // field (the static off/low/high/max presets stand in) and an EMPTY list
    // once the catalog says the current model has no thought levels (the
    // picker hides, like opencode).
    const dshReasoningEffortOptions = useMemo(
        () => agentFlavor === 'dsh'
            ? (dshModelsState.effortOptions === undefined
                ? getDshReasoningEffortSourceOptions()
                : dshModelsState.effortOptions.map((option) => ({ value: option.value, name: option.name })))
            : undefined,
        [agentFlavor, dshModelsState.effortOptions]
    )
    // hermes advertises the same option with the fuller fixed set
    // (none/minimal/low/medium/high/xhigh/max/ultra + 'default' = Provider
    // default); the composer maps 'default' onto its null "Default" entry.
    const hermesReasoningEffortOptions = useMemo(
        () => agentFlavor === 'hermes' ? getHermesReasoningEffortSourceOptions() : undefined,
        [agentFlavor]
    )
    // hermes rides the same rail: catalogs arrive through the session's
    // ACP config options (ListHermesModels RPC). Berry has no runtime model
    // face at all (its only lever is the spawn-time BERRY_AGENT_MODEL env,
    // owned by the CLI agent), so no picker is offered for it.
    const hermesModelsState = useHermesModelsForSession({
        api: props.api,
        sessionId: props.session.id,
        enabled: agentFlavor === 'hermes' && props.session.active
    })
    const hermesModelOptions = useMemo(() => (
        agentFlavor === 'hermes' && hermesModelsState.availableModels.length > 0
            ? [
                { value: null, label: 'Default' },
                ...hermesModelsState.availableModels.map((model) => ({
                    value: model.modelId,
                    label: model.name ?? model.modelId
                }))
            ]
            : undefined
    ), [agentFlavor, hermesModelsState.availableModels])
    // zcode rides the same rail as hermes: its catalog is session-scoped
    // (ListZcodeModels over the session's ACP config options; opaque
    // `providerId\modelId` values sent back verbatim).
    const zcodeModelsState = useZcodeModelsForSession({
        api: props.api,
        sessionId: props.session.id,
        enabled: agentFlavor === 'zcode' && props.session.active
    })
    const zcodeModelOptions = useMemo(() => (
        agentFlavor === 'zcode' && zcodeModelsState.availableModels.length > 0
            ? [
                { value: null, label: 'Default' },
                ...zcodeModelsState.availableModels.map((model) => ({
                    value: model.modelId,
                    label: model.name ?? model.modelId
                }))
            ]
            : undefined
    ), [agentFlavor, zcodeModelsState.availableModels])
    const machineCursorModelsState = useCursorModelsForMachine({
        api: props.api,
        machineId: sessionMachineId,
        enabled: agentFlavor === 'cursor' && props.session.active && Boolean(sessionMachineId)
    })
    const sessionCliModelSkus = useMemo(() => (
        mergeCursorCliModelSkus(
            machineCursorModelsState.cliModelSkus,
            cursorModelsState.cliModelSkus
        )
    ), [cursorModelsState.cliModelSkus, machineCursorModelsState.cliModelSkus])
    const cursorPicker = useMemo(() => {
        if (agentFlavor !== 'cursor') {
            return null
        }

        return buildSessionCursorPickerState({
            sessionModels: cursorModelsState.availableModels,
            machineModels: machineCursorModelsState.availableModels,
            cliModelSkus: sessionCliModelSkus,
            sessionModel: props.session.model,
            sessionCurrentModelId: cursorModelsState.currentModelId
        })
    }, [
        agentFlavor,
        cursorModelsState.availableModels,
        cursorModelsState.currentModelId,
        machineCursorModelsState.availableModels,
        sessionCliModelSkus,
        props.session.model
    ])
    const agyModelsState = useAgyModels({
        api: props.api,
        machineId: sessionMachineId,
        enabled: agentFlavor === 'agy' && props.session.active && Boolean(sessionMachineId)
    })
    // Options only: the composer has no surface for a catalog warning, so a
    // machine whose sign-in has lapsed shows its last known list here and New
    // Session is where that gets explained.
    const agyModelOptions = useMemo(() => (
        agentFlavor === 'agy'
            ? buildAgyComposerModelOptions(agyModelsState.availableModels)
            : undefined
    ), [agentFlavor, agyModelsState.availableModels])
    const agyChoices = useMemo(() => getAgyModelChoices(
        agyModelsState.availableModels.length > 0
            ? agyModelsState.availableModels
            : AGY_MODEL_PRESETS.map((modelId) => ({ modelId, name: AGY_MODEL_LABELS[modelId] }))
    ), [agyModelsState.availableModels])
    const agySelection = splitAgyModelSelection(props.session.model)
    const agySelectedChoice = agyChoices.find((choice) => choice.modelId === props.session.model)
        ?? agyChoices.find((choice) => choice.modelId === agySelection.model)
    const agyCurrentModel = agySelectedChoice?.modelId ?? props.session.model
    const agyCurrentEffort = agySelectedChoice?.supportedEfforts.length
        ? props.session.effort ?? agySelection.effort
        : null
    const agyEffortOptions = agySelectedChoice?.supportedEfforts.map((level) => ({
        value: level,
        name: level === 'xhigh' ? 'XHigh' : level.charAt(0).toUpperCase() + level.slice(1)
    })) ?? []
    const claudeModelsState = useClaudeModels({
        api: props.api,
        machineId: sessionMachineId,
        enabled: agentFlavor === 'claude' && props.session.active && Boolean(sessionMachineId)
    })
    // Until the catalog arrives (or on a runner without discovery) this stays
    // undefined and the composer keeps its built-in Claude presets.
    const claudeModelOptions = useMemo(() => (
        agentFlavor === 'claude' && claudeModelsState.availableModels.length > 0
            ? buildClaudeCatalogPickerOptions({
                models: claudeModelsState.availableModels,
                catalogRevision: claudeModelsState.catalogRevision,
                currentModel: props.session.model,
                currentSourceId: sessionModelSourceId,
                otherModelsLabel: t('misc.otherModels'),
                showMoreLabel: canEditCatalog && claudeModelsState.catalogRevision !== undefined ? t('composer.modelPicker.showMore') : undefined,
                formatUnavailableReason: (reason) => formatModelUnavailableReason(t, reason),
            })
            : undefined
    ), [agentFlavor, claudeModelsState.availableModels, claudeModelsState.catalogRevision, props.session.model, sessionModelSourceId, canEditCatalog, t])
    // Which gateway a catalog source id names, as far as this session's model rows say (each row
    // carries its gateway's name): for the fallback notice. A gateway with no row here stays unnamed.
    const modelNoticeGatewayNameOf = useMemo(() => {
        const rows = agentFlavor === 'dsh' ? dshModelsState.availableModels : claudeModelsState.availableModels
        const names = new Map<string, string>()
        for (const row of rows) {
            if (row.sourceId && row.sourceName && !names.has(row.sourceId)) names.set(row.sourceId, row.sourceName)
        }
        return (sourceId: string): string | null => names.get(sourceId) ?? null
    }, [agentFlavor, claudeModelsState.availableModels, dshModelsState.availableModels])
    // Levels the current Claude model accepts; undefined when unknown (no
    // catalog, or a model it does not list), which keeps every level.
    const claudeCurrentModelValue = claudeModelOptions?.find((option) => option.isCurrent && !option.isMoreRow)?.value
        ?? props.session.model
        ?? null
    const claudeEffortOptions = useMemo(() => (
        getClaudeEffortLevelsForModel(claudeCurrentModelValue, claudeModelsState.availableModels)
            ?.map((level) => ({ value: level }))
    ), [claudeCurrentModelValue, claudeModelsState.availableModels])
    const piModelsState = usePiModels({
        api: props.api,
        sessionId: props.session.id,
        enabled: agentFlavor === 'pi' && props.session.active
    })
    // Fallback to cached models from metadata when session is inactive
    const piMetadata = props.session.metadata as Record<string, unknown> | null
    const piCachedModels = piMetadata?.piAvailableModels as PiModelSummary[] | undefined ?? []
    // Provider-qualified selected model — disambiguates when two providers
    // share a modelId (hub persists this alongside the legacy modelId string).
    const piSelectedModel = piMetadata?.piSelectedModel as { provider: string; modelId: string } | null | undefined
    const piModels = agentFlavor === 'pi' ? (piModelsState.availableModels.length > 0 ? piModelsState.availableModels : piCachedModels) : undefined
    const piContextWindow = useMemo(() => {
        if (agentFlavor !== 'pi' || !props.session.model) return undefined
        return resolvePiContextWindow(piModels, piSelectedModel, props.session.model)
    }, [agentFlavor, piModels, piSelectedModel, props.session.model])
    const cursorCatalogReadinessArgs = useMemo(() => ({
        sessionLoading: cursorModelsState.isLoading,
        machineLoading: machineCursorModelsState.isLoading,
        hasMachineId: Boolean(sessionMachineId),
        sessionError: cursorModelsState.error,
        machineError: machineCursorModelsState.error,
        mergedSkus: sessionCliModelSkus,
        picker: cursorPicker
    }), [
        cursorModelsState.isLoading,
        cursorModelsState.error,
        machineCursorModelsState.isLoading,
        machineCursorModelsState.error,
        sessionMachineId,
        sessionCliModelSkus,
        cursorPicker
    ])
    const cursorCatalogAwaitingSkus = useMemo(
        () => isSessionCursorCatalogAwaitingSkus(cursorCatalogReadinessArgs),
        [cursorCatalogReadinessArgs]
    )
    const [cursorSkuAwaitingSince, setCursorSkuAwaitingSince] = useState<number | null>(null)
    const [cursorCatalogNowMs, setCursorCatalogNowMs] = useState(() => Date.now())
    useEffect(() => {
        if (cursorCatalogAwaitingSkus) {
            setCursorSkuAwaitingSince((previous) => previous ?? Date.now())
            const timer = setTimeout(
                () => setCursorCatalogNowMs(Date.now()),
                SESSION_CURSOR_CATALOG_SKU_TIMEOUT_MS
            )
            return () => clearTimeout(timer)
        }
        setCursorSkuAwaitingSince(null)
        setCursorCatalogNowMs(Date.now())
        return undefined
    }, [cursorCatalogAwaitingSkus])
    const cursorCatalogPending = isSessionCursorCatalogPendingWithTimeout({
        ...cursorCatalogReadinessArgs,
        awaitingStartedAtMs: cursorSkuAwaitingSince,
        nowMs: cursorCatalogNowMs
    })

    useEffect(() => {
        if (agentFlavor !== 'cursor' || !cursorPicker) {
            lastSyncedCursorModelRef.current = undefined
            return
        }
        const sessionModel = props.session.model ?? null
        const baseFromSession = sessionModel
            ? resolveCursorBaseFromWire(sessionModel, cursorPicker.catalog)
            : 'auto'
        if (lastSyncedCursorModelRef.current === sessionModel) {
            if (!sessionModel) {
                return
            }
            setCursorSelectedBase((prev: any) => (prev === 'auto' ? baseFromSession : prev))
            return
        }
        lastSyncedCursorModelRef.current = sessionModel
        setCursorSelectedBase(baseFromSession)
    }, [agentFlavor, props.session.model, cursorPicker])

    const cursorSelectedBaseValue = useMemo(() => (
        agentFlavor === 'cursor' && cursorPicker
            ? resolveSessionCursorBaseSelectValue(cursorPicker, cursorSelectedBase)
            : undefined
    ), [agentFlavor, cursorPicker, cursorSelectedBase])

    const resolveCursorVariantsForBase = useCallback((baseKey: string) => {
        if (!cursorPicker) {
            return []
        }
        return buildCursorEffortPickerOptionsWithDefaultFirst(baseKey, cursorPicker.catalog)
    }, [cursorPicker])

    const cursorModelEffortOptions = useMemo(() => {
        if (agentFlavor !== 'cursor' || !cursorPicker) {
            return undefined
        }
        if (cursorPicker.mode !== 'dual') {
            return cursorPicker.effortOptions
        }
        const baseKey = cursorSelectedBaseValue && cursorSelectedBaseValue !== 'auto'
            ? cursorSelectedBaseValue
            : cursorPicker.baseKey
        if (!baseKey || baseKey === 'auto') {
            return undefined
        }
        return buildCursorEffortPickerOptionsWithDefaultFirst(baseKey, cursorPicker.catalog)
    }, [agentFlavor, cursorPicker, cursorSelectedBaseValue])

    const cursorVariantSelectValue = useMemo(() => (
        agentFlavor === 'cursor' && cursorModelEffortOptions
            ? resolveSessionCursorVariantSelectValue(props.session.model, cursorModelEffortOptions)
            : null
    ), [agentFlavor, cursorModelEffortOptions, props.session.model])
    const {
        switchSession,
        setPermissionMode,
        setCollaborationMode,
        setCopilotAgentMode,
        setModel,
        setModelReasoningEffort,
        setEffort,
        setServiceTier
    } = useSessionActions(
        props.api,
        props.session.id,
        agentFlavor,
        codexCollaborationModeSupported
    )

    const handleAcknowledgeModelError = useCallback(async () => {
        const eventId = props.session.metadata?.lastModelError?.eventId
        if (typeof eventId !== 'string' || eventId.length === 0) {
            props.onRefresh()
            return
        }
        await props.api.acknowledgeModelError(props.session.id, eventId).catch(() => {})
        props.onRefresh()
    }, [props.api, props.session.id, props.session.metadata?.lastModelError?.eventId, props.onRefresh])

    const [isBridgingModelError, setIsBridgingModelError] = useState(false)
    const [pendingBridgeEventId, setPendingBridgeEventId] = useState<string | null>(null)
    const [bridgeFailure, setBridgeFailure] = useState<{ eventId: string; reason: string } | null>(null)
    const currentModelError = props.session.metadata?.lastModelError
    const bridgePending = isBridgeSettling(props.session.metadata, pendingBridgeEventId)

    useEffect(() => {
        if (pendingBridgeEventId && !shouldKeepPendingBridge(props.session.active, bridgePending)) {
            setPendingBridgeEventId(null)
        }
    }, [props.session.active, pendingBridgeEventId, bridgePending])

    const handleBridgeModelError = useCallback(async () => {
        if (isBridgingModelError || bridgePending) {
            return
        }
        const eventId = currentModelError?.eventId
        if (typeof eventId !== 'string' || eventId.length === 0) {
            props.onRefresh()
            return
        }
        setIsBridgingModelError(true)
        setBridgeFailure(null)
        try {
            const result = await props.api.bridgeModelError(props.session.id, eventId)
            if (result.ok) {
                setPendingBridgeEventId(eventId)
            } else {
                setBridgeFailure({ eventId, reason: result.reason ?? 'not_bridgeable' })
            }
            props.onRefresh()
        } catch (error) {
            const message = error instanceof Error ? error.message : 'bridge_failed'
            setBridgeFailure({ eventId, reason: message })
            console.warn('[SessionChat] model error bridge failed:', error)
        } finally {
            setIsBridgingModelError(false)
        }
    }, [
        isBridgingModelError,
        bridgePending,
        currentModelError?.eventId,
        props.api,
        props.session.id,
        props.onRefresh
    ])

    // Voice assistant integration
    const voice = useVoiceOptional()
    const [voiceBackendReady, setVoiceBackendReady] = useState(false)

    // Register session store for voice client tools
    useEffect(() => {
        registerSessionStore({
            getSession: async (sessionId: string) => {
                if (sessionId === props.session.id) {
                    return props.session as unknown as { agentState?: { requests?: Record<string, unknown> } }
                }
                try {
                    const res = await props.api.getSession(sessionId)
                    return res.session as unknown as { agentState?: { requests?: Record<string, unknown> } }
                } catch {
                    return null
                }
            },
            sendMessage: async (sessionId: string, message: string) => {
                if (sessionId === props.session.id) {
                    const accepted = await props.onSend(message)
                    if (!accepted) {
                        throw new Error('Message was not accepted')
                    }
                } else {
                    await sendVoiceMessage(props.api, sessionId, message)
                }
            },
            approvePermission: async (sessionId: string, requestId: string) => {
                await props.api.approvePermission(sessionId, requestId)
                if (sessionId === props.session.id) {
                    props.onRefresh()
                }
            },
            denyPermission: async (sessionId: string, requestId: string) => {
                await props.api.denyPermission(sessionId, requestId)
                if (sessionId === props.session.id) {
                    props.onRefresh()
                }
            }
        })
    }, [props.session, props.api, props.onSend, props.onRefresh])

    useEffect(() => {
        registerVoiceHooksStore(
            (sessionId) => (sessionId === props.session.id ? props.session : null),
            (sessionId) => (sessionId === props.session.id ? props.messages : [])
        )
    }, [props.session, props.messages])

    // Track and report new messages to voice assistant
    // Note: voiceHooks internally checks isVoiceSessionStarted() so we don't need to check voice.status here
    const prevMessagesRef = useRef<DecryptedMessage[]>([])

    useEffect(() => {
        const prevIds = new Set(prevMessagesRef.current.map(m => m.id))
        const newMessages = props.messages.filter((m: any) => !prevIds.has(m.id))

        if (newMessages.length > 0) {
            voiceHooks.onMessages(props.session.id, newMessages)
        }

        prevMessagesRef.current = props.messages
    }, [props.messages, props.session.id])

    // Report ready event when thinking stops
    // Note: voiceHooks internally checks isVoiceSessionStarted() so we don't need to check voice.status here
    const prevThinkingRef = useRef(props.session.thinking)

    useEffect(() => {
        // Detect transition: thinking → not thinking
        if (prevThinkingRef.current && !props.session.thinking) {
            voiceHooks.onReady(props.session.id)
        }

        prevThinkingRef.current = props.session.thinking
    }, [props.session.thinking, props.session.id])

    // Report permission requests to voice assistant
    // Note: voiceHooks internally checks isVoiceSessionStarted() so we don't need to check voice.status here
    const prevRequestIdsRef = useRef<Set<string>>(new Set())

    useEffect(() => {
        const requests = props.session.agentState?.requests ?? {}
        const currentIds = new Set(Object.keys(requests))

        for (const [requestId, request] of Object.entries(requests)) {
            if (!prevRequestIdsRef.current.has(requestId)) {
                voiceHooks.onPermissionRequested(
                    props.session.id,
                    requestId,
                    (request as { tool?: string }).tool ?? 'unknown',
                    (request as { arguments?: unknown }).arguments
                )
            }
        }

        prevRequestIdsRef.current = currentIds
    }, [props.session.agentState?.requests, props.session.id])

    const handleVoiceToggle = useCallback(async () => {
        if (!voice) return
        if (voice.status === 'connected' || voice.status === 'connecting') {
            await voice.stopVoice()
        } else {
            await voice.startVoice(props.session.id)
        }
    }, [voice, props.session.id])

    const handleVoiceMicToggle = useCallback(() => {
        if (!voice) return
        voice.toggleMic()
    }, [voice])

    // Track session id to clear caches when it changes
    const prevSessionIdRef = useRef<string | null>(null)

    useEffect(() => {
        normalizedCacheRef.current.clear()
        blocksByIdRef.current.clear()
        tailAppendReduceRef.current = null
        visibleGroupsRef.current = []
        setOutlineOpen(false)
    }, [props.session.id])

    // The thread holds what the agent already has. A user message it does not have yet is not a
    // thread message: HappyThread draws those after the thread, in the same list, from the moment
    // they leave the composer (see PendingUserMessages). The `isQueuedForInvocation` predicate is
    // shared with the window store, so the two views never disagree about which rows those are.
    const visibleMessages = useMemo(
        () => props.messages.filter((m: any) => !isQueuedForInvocation(m)),
        [props.messages]
    )

    const normalizedMessages: NormalizedMessage[] = useMemo(() => {
        const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now()
        // Clear caches immediately when session changes (before useEffect runs)
        if (prevSessionIdRef.current !== null && prevSessionIdRef.current !== props.session.id) {
            normalizedCacheRef.current.clear()
            blocksByIdRef.current.clear()
            tailAppendReduceRef.current = null
            visibleGroupsRef.current = []
        }
        prevSessionIdRef.current = props.session.id

        const cache = normalizedCacheRef.current
        const normalized: NormalizedMessage[] = []
        const seen = new Set<string>()
        for (const message of visibleMessages) {
            if (seen.has(message.id)) {
                continue
            }
            seen.add(message.id)
            const cached = cache.get(message.id)
            if (cached && cached.source === message) {
                if (cached.normalized) normalized.push(cached.normalized)
                continue
            }
            const next = normalizeDecryptedMessage(message)
            cache.set(message.id, { source: message, normalized: next })
            if (next) normalized.push(next)
        }
        for (const id of cache.keys()) {
            if (!seen.has(id)) {
                cache.delete(id)
            }
        }
        recordSlowOperation('chat_normalize', startedAt, {
            rows: visibleMessages.length,
            out: normalized.length,
        })
        return normalized
    }, [visibleMessages])

    const goalStateSourceMessages = useMemo(
        () => buildGoalStateMessages(props.messages),
        [props.messages]
    )

    const normalizedGoalStateMessages: NormalizedMessage[] = useMemo(() => {
        const normalized: NormalizedMessage[] = []
        for (const message of goalStateSourceMessages) {
            const next = normalizeDecryptedMessage(message)
            if (next) normalized.push(next)
        }
        return normalized
    }, [goalStateSourceMessages])

    // Streaming appends only a few rows to the windowed transcript, yet a full
    // reduceChatBlocks pass is O(n) over the whole window. The tail-append
    // wrapper reuses the previous reduction for the unchanged prefix whenever
    // the update is provably append-only (identity-preserved prefix, no
    // backward-attaching tool results / stream snapshots / sidechains); any
    // other signal falls back to the exact full reduction. A navigation
    // target change leaves the fast path too (it can synthesize a block that
    // predates the loaded window).
    const reduced = useMemo(() => {
        const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now()
        const outcome = reduceChatBlocksWithTailAppend(tailAppendReduceRef.current, {
            sessionId: props.session.id,
            normalized: normalizedMessages,
            agentState: props.session.agentState,
            goalStateMessages: normalizedGoalStateMessages,
            pendingRequestTargetId: livePendingRequestId ?? undefined
        })
        tailAppendReduceRef.current = outcome.state
        recordSlowOperation('chat_reduce', startedAt, {
            blocks: outcome.result.blocks.length,
            normalized: normalizedMessages.length,
        })
        return outcome.result
    }, [normalizedMessages, normalizedGoalStateMessages, props.session.agentState, props.session.id, livePendingRequestId])
    const reconciled = useMemo(
        () => reconcileChatBlocks(reduced.blocks, blocksByIdRef.current),
        [reduced.blocks]
    )
    // What is parked in the queue: sent, and the agent has not taken it. Read here for the stop's
    // notice (how many, and sending them), which is drawn outside the rows' own actions.
    const parked = useParked(props.session.id)
    const parkedRef = useRef(parked)
    parkedRef.current = parked
    // The rows' actions are made inside their provider (below); the notice's "send" is pressed outside it.
    const queuedActionsRef = useRef<QueuedMessageActions | null>(null)
    // Whether the conversation could be picked up again were its process ended now: only then may a
    // stop end it (the session is offline until its next message, and that message resumes it).
    const canEndProcess = inactiveSessionCanResume(
        { ...props.session, active: false },
        props.messages.length,
        props.cursorChatOnDisk
    )
    const stop = useStopSession({
        api: props.api,
        sessionId: props.session.id,
        // Only the session's own turn: a child agent left over from an earlier
        // turn kept Stop enabled while the hub had nothing to cancel, and the
        // stop's force timer then killed the next prompt (2026-12-29).
        running: props.session.thinking,
        canKill: canEndProcess,
        parkedCount: parked.rows.length,
        // The hub took the abort: what it holds for the session is read again.
        onAborted: () => props.onRefresh(),
        sendParked: async () => {
            const rows = parkedRef.current.rows
            if (rows.length === 0) return
            if (!props.session.active) {
                // The session is offline (it was ended): resuming it replays its queue to the agent.
                await props.resolveSessionIdForUpload?.(props.session.id)
                return
            }
            await queuedActionsRef.current?.deliverRows(rows)
        },
    })
    useEffect(() => {
        noteStopped(props.session.id, stop.parkedAtOnce)
    }, [props.session.id, stop.parkedAtOnce])

    useEffect(() => {
        blocksByIdRef.current = reconciled.byId
    }, [reconciled.byId])

    // A search jump can target any message, so show the full thread while a
    // search target is active and restore the concise view once dismissed.
    const conciseViewActive = conciseChatMode
        && !pendingMessageTarget
        && !(props.initialTargetMessageId && props.initialTargetMessageQuery)
    const threadBlocks = useMemo(
        () => conciseViewActive ? filterConciseChatBlocks(reconciled.blocks) : reconciled.blocks,
        [conciseViewActive, reconciled.blocks]
    )

    const visibleBlocks = useMemo(
        () => buildVisibleChatBlocks(threadBlocks, {
            hasMoreMessages: props.hasMoreMessages,
            previousGroups: visibleGroupsRef.current,
            previousGroupingMode: visibleGroupsModeRef.current,
            groupingMode: toolGroupingMode,
            codexExplorationCollapsed
        }),
        [threadBlocks, props.hasMoreMessages, toolGroupingMode, codexExplorationCollapsed]
    )

    // Fork-current must compare against assistant-ui message ids (`kind:id`),
    // not raw hub message ids — MessageActions receive the rendered card id,
    // and adjacent assistant blocks join under the first block's id.
    //
    // Calculate the boundary from the tail window, then remember it while the
    // operator reads history. Otherwise changing viewMode to `history` hides
    // a valid current Fork action, and loading older pages can make the last
    // visible historical message look like the current fork boundary.
    const currentTailBoundaryId = useMemo(() => {
        if (props.viewMode !== 'tail') return null
        return findLatestCompletedBoundaryId(
            visibleBlocks,
            props.session.thinking,
            props.session.activeTurnStartedAt ?? null
        )
    }, [props.viewMode, props.session.activeTurnStartedAt, props.session.thinking, visibleBlocks])

    useEffect(() => {
        if (props.viewMode !== 'tail') return
        setRememberedTailBoundary((previous: any) => (
            previous?.id === currentTailBoundaryId && previous.tailRevision === props.tailRevision
                && previous.sessionId === props.session.id && previous.canonicalBlocks === reconciled.blocks
                && previous.visibleBlocks === visibleBlocks
                ? previous
                : { id: currentTailBoundaryId, tailRevision: props.tailRevision, sessionId: props.session.id,
                    canonicalBlocks: reconciled.blocks, visibleBlocks }
        ))
    }, [currentTailBoundaryId, props.tailRevision, props.viewMode, props.session.id, reconciled.blocks, visibleBlocks])

    const latestCompletedBoundaryId = resolveLatestCompletedBoundaryIdForView(
        props.viewMode,
        currentTailBoundaryId,
        rememberedTailBoundary,
        props.tailRevision,
        { sessionId: props.session.id, canonicalBlocks: reconciled.blocks, visibleBlocks,
            isRunning: props.session.thinking }
    )

    // DSH anchors are derived from the canonical thread (old wrappers persist
    // no conversationHistoryPoints): invoked user localIds with at least one
    // completed round before them. Assistant rows map to the next user localId
    // through the same resolver, so a fork keeps the complete prior round and
    // cuts before the next user message. An assistant run whose following user
    // row is not loaded gets no guessed anchor.
    const dshHistoryPoints = useMemo(
        () => dshForkMachine ? deriveDshHistoryPoints(reconciled.blocks, {
            hasMoreMessages: props.hasMoreMessages,
            previousGroups: visibleGroupsRef.current,
            previousGroupingMode: visibleGroupsModeRef.current,
            groupingMode: toolGroupingMode,
            codexExplorationCollapsed
        }) : null,
        [dshForkMachine, reconciled.blocks, props.hasMoreMessages, toolGroupingMode, codexExplorationCollapsed]
    )
    const threadMetadata = useMemo<SessionMetadataSummary | null>(() => {
        const metadata = props.session.metadata
        if (!dshForkMachine || !metadata) return metadata ?? null
        return {
            ...metadata,
            capabilities: {
                ...metadata.capabilities,
                // Historical message fork only: no current fork, no rewind.
                conversationHistory: { forkAtMessage: true },
            },
            conversationHistoryPoints: dshHistoryPoints ?? undefined,
        }
    }, [dshForkMachine, dshHistoryPoints, props.session.metadata])

    const assistantForkPoints = useMemo(
        // Resolve against the canonical thread: concise filtering hides
        // compact-summary/system/CLI boundaries and would bridge an
        // assistant fork point across them.
        () => resolveAssistantForkPointsForCanonicalBlocks(reconciled.blocks, {
            hasMoreMessages: props.hasMoreMessages,
            previousGroups: visibleGroupsRef.current,
            previousGroupingMode: visibleGroupsModeRef.current,
            groupingMode: toolGroupingMode,
            codexExplorationCollapsed
        }, threadMetadata?.conversationHistoryPoints),
        [reconciled.blocks, props.hasMoreMessages, toolGroupingMode, codexExplorationCollapsed,
            threadMetadata?.conversationHistoryPoints]
    )
    const isLatestCompletedBoundary = useCallback((messageId: string) => {
        return latestCompletedBoundaryId === messageId
    }, [latestCompletedBoundaryId])

    useEffect(() => {
        visibleGroupsModeRef.current = toolGroupingMode
        visibleGroupsRef.current = visibleBlocks.filter(isToolGroupBlock)
    }, [toolGroupingMode, visibleBlocks])

    // "N new messages" counts rendered blocks, not raw messages: a subagent run
    // is dozens of sidechain messages but a single Task card, and a tool_use +
    // tool_result pair is one card.
    const unseenCount = useUnseenBlockCount(props.viewMode, visibleBlocks)

    const outlineItems = useMemo(
        () => buildConversationOutline(reconciled.blocks),
        [reconciled.blocks]
    )

    /**
     * Says of a setting that the hub did not confirm its change: the hub's reason when it gave one, and
     * otherwise what the page says of a request it stopped waiting for or that could not be sent — with a
     * way to ask again. The session is asked for as well: a change whose answer was lost may have been made,
     * and the picker is to show the model and the effort the session has. `ownWords` lets the caller say a
     * refusal in the page's words instead of the hub's, when it has words for that refusal.
     */
    const reportChangeNotConfirmed = useCallback((error: unknown, tryAgain: () => Promise<unknown>, ownWords?: (error: unknown) => string | null) => {
        addToast?.({
            title: t('session.configChange.unconfirmed'),
            body: ownWords?.(error) ?? requestFailureMessage(error, t('dialog.error.default'), t),
            action: {
                label: t('button.retry'),
                onClick: () => {
                    void tryAgain().catch((againError: unknown) => reportChangeNotConfirmed(againError, tryAgain, ownWords))
                },
            },
            sessionId: props.session.id,
            url: `/sessions/${props.session.id}`,
        })
        props.onRefresh()
    }, [addToast, props.onRefresh, props.session.id, t])

    // Permission mode change handler
    return useSessionChatView({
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
    })
}
