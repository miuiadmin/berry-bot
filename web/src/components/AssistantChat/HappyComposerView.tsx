import {
    getCodexCollaborationModeOptions,
    getCopilotAgentModeOptions,
    getPermissionModeOptionsForFlavor,
    type CopilotAgentMode
} from '@berry/protocol'
import { ComposerPrimitive, useAui, useAuiState } from '@assistant-ui/react'
import { flushTapSync } from '@assistant-ui/tap'
import {
    type ChangeEvent as ReactChangeEvent,
    type ClipboardEvent as ReactClipboardEvent,
    type FormEvent as ReactFormEvent,
    type KeyboardEvent as ReactKeyboardEvent,
    type MutableRefObject,
    type SyntheticEvent as ReactSyntheticEvent,
    Fragment,
    useCallback,
    useEffect,
    useImperativeHandle,
    useMemo,
    useRef,
    useState, useSyncExternalStore } from 'react'
import { useNarrowViewport } from '@/hooks/useNarrowViewport'
import { isDictateHotkeyBlockedTarget, shouldInvokeComposerDictateShortcut } from '@/lib/composerDictateShortcut'
import { useChatShortcuts } from '@/hooks/useChatShortcuts'
import { formatChatShortcut, isChatShortcutEvent, isGlobalChatShortcutInScope, matchesChatShortcut } from '@/lib/chatShortcuts'
import { isRichComposerMentionsEnabled, resolveComposerPlaceholderKey } from '@/lib/composerSegments'
import { dictationDirectSendEligible, sendVoiceMessage } from '@/lib/dictationSend'
import { outboxIsFull, subscribeSendOutbox } from '@/lib/sendOutbox'
import type { SessionMentionResolveResult } from '@/components/AssistantChat/RichComposerInput'
import {
    RichComposerInput,
    type RichComposerInputHandle,
} from '@/components/AssistantChat/RichComposerInput'
import { useFue } from '@/lib/use-fue'
import { FueCallout, FueDot } from '@/components/Fue'
import type { AgentState, CodexCollaborationMode, PermissionMode, PiModelSummary } from '@/types/api'
import type { SuggestionHandler, Suggestion } from '@/hooks/useActiveSuggestions'
import type { ConversationStatus } from '@/realtime/types'
import { useActiveWord } from '@/hooks/useActiveWord'
import { useActiveSuggestions } from '@/hooks/useActiveSuggestions'
import { applySuggestion } from '@/utils/applySuggestion'
import { usePlatform } from '@/hooks/usePlatform'
import { usePWAInstall } from '@/hooks/usePWAInstall'
import { supportsEffort, supportsModelChange, usesModelReasoningEffort, PI_THINKING_LEVEL_LABELS } from '@berry/protocol'
import type { PiThinkingLevel } from '@berry/protocol'
import { markSkillUsed } from '@/lib/recent-skills'
import { useComposerDraft } from '@/hooks/useComposerDraft'
import type { AttachmentDraftInput } from '@/lib/composer-attachment-drafts'
import { persistInactiveComposerAttachments, setComposerDraftSnapshot, updateComposerDraftTextSnapshot, attachmentDraftRevision, resetInactiveComposerAttachmentVisibility } from '@/lib/composer-draft-transfer'
import { useComposerEnterBehavior } from '@/hooks/useComposerEnterBehavior'
import { FloatingOverlay } from '@/components/ChatInput/FloatingOverlay'
import { Autocomplete } from '@/components/ChatInput/Autocomplete'
import { StatusBar, type StatusBarInputTranslation } from '@/components/AssistantChat/StatusBar'
import { ComposerStatusCapsules } from '@/components/AssistantChat/ComposerStatusCapsules'
import {
    ComposerButtons,
    UnifiedButton,
    isComposerPrimaryFillHeight,
} from '@/components/AssistantChat/ComposerButtons'
import type { PendingSchedule } from '@/components/AssistantChat/ScheduleTimePicker'
import { SortableComposerAttachments } from '@/components/AssistantChat/SortableComposerAttachments'
import { ComposerParkingContext } from '@/components/AssistantChat/composerParkingContext'
import type { ScratchlistParkResult } from '@/lib/scratchlistAttachmentFlow'
import { getCursorReasoningOptions } from '@/lib/cursorModelOptions'
import { useTranslation } from '@/lib/use-translation'
import { filterModelOptions, getModelOptionsForFlavor, getNextModelForFlavor, unreachableModelGroups } from './modelOptions'
import type { ModelOption } from './modelOptions'
import { getClaudeComposerEffortOptions } from './claudeEffortOptions'
import { getCodexComposerReasoningEffortOptions } from './codexReasoningEffortOptions'
import { getDisplayedCodexServiceTier } from './codexFastMode'
import { getPiThinkingLevelOptions, getHighestThinkingLevel, isThinkingLevelSupported } from './piThinkingLevelOptions'
import { groupModelsByProvider } from './piModelGroups'
import type { ApiClient } from '@/api/client'
import { useVoiceInputPreferences } from '@/hooks/useVoiceInputPreferences'
import { useDictation } from '@/hooks/useDictation'
import { resolveMessageDeliveryMode, type ComposerSendIntent } from '@/lib/messageDelivery'
import type { CreateSessionTaskRequest, MessageDeliveryMode } from '@berry/protocol'
import { moveAttachmentId, orderItemsById, reconcileAttachmentOrder, replaceAttachmentId, type AttachmentDropPosition } from '@/lib/attachmentOrder'
import type { AttachmentRetryHandler } from './AttachmentItem'
import { highestEffortLevel } from '@berry/protocol'

import { ModelEffortSettingsSection, getNextEffortOption, resolveVisibleModelEffortSelectedValue } from './HappyComposerHelpers'

export function useHappyComposerView(ctx: any) {
    const {
        abortDisabled, active, agentFlavor, agentState, api, attachmentOrderRef, attachments,
        attachmentsReady, availableEffortOptions, availableModelOptions,
        availableModelReasoningEffortOptions, blocksScheduling, bottomPaddingClass, canSend,
        claudeEffortOptions, clearCursorDrillDown, codexReasoningEffortOptions, collaborationMode,
        collaborationModeOptions, composerText, configurationControlsDisabled, contextCacheRead,
        contextModel, contextSize, contextWindow, controlsDisabled, copilotAgentMode,
        copilotAgentModeOptions, currentModelGateway, cursorDrillDownBase,
        cursorDrillDownDefaultVariant, cursorVariantDrillDownActive, defaultModelReasoningEffort,
        dictation, dictationActive, dictationCanDirectSend, disabled, dismissRichComposerFue,
        dismissSettings, dismissSettingsWithFocus, displayedServiceTier, effectiveVoiceStatus,
        effectiveVoiceToggle, effort, effortExplicit, effortValueButtonRef, engageRichComposerFue,
        filteringModels, foldGatewaysByDefault, gatewaysClosed, gatewaysOpened, handleAbort,
        handleAttachmentReorder, handleAttachmentRetry, handleChange, handleExpandedToggle,
        handleKeyDown, handlePaste, handleRichEdit, handleRichMirrorChange, handleRichValueChange,
        handleSelect, handleSend, handleSuggestionSelect, handleSwitch, handleUserSchedule, haptic,
        hasAttachments, inputTranslation, isAborting, isExpanded, isParkingScratchlist, isSwitching,
        isTouch, machineId, model, modelEffortOptions, modelFilter, modelList, modelListIsLong,
        modelOptions, modelReasoningEffort, modelValueButtonRef, onCollaborationModeChange,
        onCopilotAgentModeChange, onEffortChange, onModelChange, onModelEffortChange,
        onModelReasoningEffortChange, onPendingRequestClick, onPermissionModeChange,
        onServiceTierChange, onShowMoreModels, onTerminal, onUserClearSchedule, onVoiceMicToggle,
        onVoiceToggle, orderedAttachmentIds, pendingSchedule, permissionMode, permissionModeOptions,
        permissionModes, piModelGroups, piModels, piSelectedModel, props,
        resolveModelVariantsForBase, resolveSessionMentionTooltip, resuming,
        retryingAttachmentIdsRef, richComposerFueAnchorRef, richComposerFueStatus, richInputRef,
        richMentionsEnabled, selectedIndex, selectedModelBase, selectedModelVariant,
        selectedPiModel, sendError, serviceTier, sessionId, setComposerText, setCursorDrillDownBase,
        setCursorDrillDownDefaultVariant, setGatewaysClosed, setGatewaysOpened, setModelFilter,
        setSettingsSection, setShowContinueHint, setShowSettings, setUnfoldedModelGroups,
        settingsButtonRef, settingsOverlayRef, settingsSection, shortcuts, showContinueHint,
        showSettings, showSwitchButton, showTerminalButton, shownModelOptions, suggestions,
        switchDisabled, t, terminalDisabled, terminalLabel, textareaRef, thinking, toggleGateway,
        unfoldedModelGroups, unreachableGroups, visibleModelEffortOptions, voiceLabel,
        voiceMicMuted, voiceStatus
    } = ctx

    const handleSettingsToggle = useCallback((section: 'model' | 'effort' | null = null) => {
        haptic('light')
        if (showSettings && section !== settingsSection) {
            // Open with a different anchor: switch sections, keep the sheet up.
            setSettingsSection(section)
            return
        }
        if (showSettings) {
            setCursorDrillDownBase(null)
            setCursorDrillDownDefaultVariant(null)
            setShowSettings(false)
            setSettingsSection(null)
            return
        }
        setSettingsSection(section)
        // Each opening starts from the whole list.
        setModelFilter('')
        setGatewaysOpened(new Set())
        setGatewaysClosed(new Set())
        setShowSettings(true)
    }, [haptic, showSettings, settingsSection])

    const handleModelChange = useCallback((nextModel: { provider: string; modelId: string } | string | null) => {
        if (!onModelChange || configurationControlsDisabled) return
        onModelChange(nextModel)
        dismissSettings()
        haptic('light')
    }, [onModelChange, configurationControlsDisabled, haptic, dismissSettings])

    const handleCursorModelRowClick = useCallback((nextModel: string | null) => {
        if (!onModelChange || controlsDisabled) return

        const variants = nextModel && nextModel !== 'auto' && resolveModelVariantsForBase
            ? resolveModelVariantsForBase(nextModel)
            : []

        const isMultiVariantBasePick = selectedModelBase !== undefined
            && nextModel !== null
            && nextModel !== 'auto'
            && !nextModel.includes('[')
            && variants.length > 1

        if (isMultiVariantBasePick) {
            setCursorDrillDownBase(nextModel)
            setCursorDrillDownDefaultVariant(variants[0]?.value ?? null)
            onModelChange(nextModel)
            haptic('light')
            return
        }

        onModelChange(nextModel)
        dismissSettings()
        haptic('light')
    }, [
        onModelChange,
        controlsDisabled,
        resolveModelVariantsForBase,
        selectedModelBase,
        haptic,
        dismissSettings
    ])

    const handleModelEffortChange = useCallback((nextWireId: string | null) => {
        const handler = onModelEffortChange ?? onModelChange
        if (!handler || controlsDisabled) return
        handler(nextWireId)
        dismissSettings()
        haptic('light')
    }, [onModelEffortChange, onModelChange, controlsDisabled, haptic, dismissSettings])

    useEffect(() => {
        if (!showSettings) return

        const handlePointerDown = (event: PointerEvent) => {
            const target = event.target
            if (!(target instanceof Node)) return
            if (settingsOverlayRef.current?.contains(target)) return
            if (settingsButtonRef.current?.contains(target)) return
            if (modelValueButtonRef.current?.contains(target)) return
            if (effortValueButtonRef.current?.contains(target)) return
            dismissSettings()
        }

        const handleEscape = (event: KeyboardEvent) => {
            // Child inputs and dialogs handle Escape first. The first-use
            // callout also keeps priority over settings and running turns.
            if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || richComposerFueStatus === 'engaging') return
            if (document.querySelector('[role="dialog"]')) return
            event.preventDefault()
            dismissSettingsWithFocus()
        }
        document.addEventListener('pointerdown', handlePointerDown, true)
        window.addEventListener('keydown', handleEscape)
        return () => {
            document.removeEventListener('pointerdown', handlePointerDown, true)
            window.removeEventListener('keydown', handleEscape)
        }
    }, [dismissSettings, dismissSettingsWithFocus, showSettings, richComposerFueStatus])

    const handleSubmit = useCallback((event?: ReactFormEvent<HTMLFormElement>) => {
        event?.preventDefault()
        if (!attachmentsReady) {
            return
        }
        setShowContinueHint(false)
    }, [attachmentsReady])

    const handlePermissionChange = useCallback((mode: PermissionMode) => {
        if (!onPermissionModeChange || controlsDisabled) return
        onPermissionModeChange(mode)
        dismissSettings()
        haptic('light')
    }, [onPermissionModeChange, controlsDisabled, haptic, dismissSettings])

    const handleCollaborationChange = useCallback((mode: CodexCollaborationMode) => {
        if (!onCollaborationModeChange || controlsDisabled) return
        onCollaborationModeChange(mode)
        dismissSettings()
        haptic('light')
    }, [onCollaborationModeChange, controlsDisabled, haptic, dismissSettings])

    const handleCopilotAgentModeChange = useCallback((mode: CopilotAgentMode) => {
        if (!onCopilotAgentModeChange || controlsDisabled) return
        onCopilotAgentModeChange(mode)
        dismissSettings()
        haptic('light')
    }, [onCopilotAgentModeChange, controlsDisabled, haptic, dismissSettings])

    const handleModelReasoningEffortChange = useCallback((nextModelReasoningEffort: string | null) => {
        if (!onModelReasoningEffortChange || controlsDisabled) return
        effortDefaultedRef.current = true
        onModelReasoningEffortChange(nextModelReasoningEffort)
        dismissSettings()
        haptic('light')
    }, [onModelReasoningEffortChange, controlsDisabled, haptic, dismissSettings])

    const handleEffortChange = useCallback((nextEffort: string | null) => {
        if (!onEffortChange || configurationControlsDisabled) return
        effortDefaultedRef.current = true
        onEffortChange(nextEffort)
        dismissSettings()
        haptic('light')
    }, [onEffortChange, configurationControlsDisabled, haptic, dismissSettings])

    const handleServiceTierChange = useCallback((nextServiceTier: string | null) => {
        if (!onServiceTierChange || controlsDisabled) return
        onServiceTierChange(nextServiceTier)
        dismissSettings()
        haptic('light')
    }, [onServiceTierChange, controlsDisabled, haptic, dismissSettings])

    // 'standard' (not null) is the explicit Fast-off choice so it persists
    // distinctly from an untouched/account-default session.
    const fastModeOptions: Array<{ value: string; label: string }> = useMemo(() => [
        { value: 'standard', label: t('misc.fastModeStandard') },
        { value: 'fast', label: t('misc.fastModeFast') }
    ], [t])

    const showCollaborationSettings = Boolean(onCollaborationModeChange && collaborationModeOptions.length > 0)
    const showCopilotAgentModeSettings = Boolean(onCopilotAgentModeChange && copilotAgentModeOptions.length > 0)
    const showPermissionSettings = Boolean(onPermissionModeChange && permissionModeOptions.length > 0)
    const showModelSettings = agentFlavor === 'pi'
        // Pi models only come from the dynamic piModels catalog; never fall
        // back to the generic synthesized modelOptions rows (they would post a
        // bare model id the Pi runner cannot resolve to a provider).
        ? Boolean(onModelChange && piModelGroups)
        : Boolean(onModelChange && supportsModelChange(agentFlavor) && modelOptions.length > 0)
        && !cursorVariantDrillDownActive
    const showModelEffortSettings = cursorVariantDrillDownActive
        ? Boolean((onModelEffortChange ?? onModelChange) && visibleModelEffortOptions && visibleModelEffortOptions.length > 0)
        : Boolean(
            (onModelEffortChange ?? onModelChange)
            && modelEffortOptions
            && modelEffortOptions.length > 1
        )
    const showModelReasoningEffortSettings = Boolean(onModelReasoningEffortChange && codexReasoningEffortOptions.length > 0)
    // For Pi: hide effort while the selected model is unresolved (catalog
    // still loading/failed) or explicitly has reasoning: false — the generic
    // fallback levels would mutate a set_thinking_level the model may reject.
    const piEffortUnavailable = agentFlavor === 'pi'
        && (!selectedPiModel || selectedPiModel.reasoning === false)
    const showEffortSettings = Boolean(onEffortChange && supportsEffort(agentFlavor) && !piEffortUnavailable
        && (agentFlavor !== 'agy' || availableEffortOptions?.length))
    // 会话没有档位（新建时没选、旧会话、CLI 起的会话）时补最高档：忘了选不该等于悄悄关掉思考。
    // 用户在这个输入框里亲手选过一次之后就不再插手（可以明确选回 Default）。
    const effortDefaultedRef = useRef(false)
    useEffect(() => {
        if (effortDefaultedRef.current || effortExplicit) return
        if (showModelReasoningEffortSettings) {
            if (modelReasoningEffort) { effortDefaultedRef.current = true; return }
            const highest = highestEffortLevel(availableModelReasoningEffortOptions?.map((option: any) => option.value))
            if (!highest || !onModelReasoningEffortChange || controlsDisabled) return
            effortDefaultedRef.current = true
            onModelReasoningEffortChange(highest)
            return
        }
        if (!showEffortSettings || effort) {
            if (effort) effortDefaultedRef.current = true
            return
        }
        const highest = agentFlavor === 'pi'
            ? getHighestThinkingLevel(selectedPiModel?.thinkingLevelMap)
            : highestEffortLevel(claudeEffortOptions.map((option: any) => option.value).filter((value: any): value is string => Boolean(value)))
        if (!highest || !onEffortChange || configurationControlsDisabled) return
        effortDefaultedRef.current = true
        onEffortChange(highest)
    }, [agentFlavor, effort, modelReasoningEffort, effortExplicit, showModelReasoningEffortSettings, showEffortSettings,
        availableModelReasoningEffortOptions, claudeEffortOptions, selectedPiModel, onEffortChange,
        onModelReasoningEffortChange, controlsDisabled, configurationControlsDisabled])
    const showFastModeSettings = Boolean(onServiceTierChange)
    const showModelAreaSettings = showModelSettings || showModelEffortSettings || showModelReasoningEffortSettings || showEffortSettings
    const showOtherSettings = showFastModeSettings || showCollaborationSettings || showCopilotAgentModeSettings
    const showSettingsButton = Boolean(
        showCollaborationSettings
        || showCopilotAgentModeSettings
        || showPermissionSettings
        || showModelSettings
        || showModelEffortSettings
        || showModelReasoningEffortSettings
        || showEffortSettings
        || showFastModeSettings
    )
    const showAbortButton = true
    const voiceEnabled = Boolean(effectiveVoiceToggle)
    const routesToScratchlist = (props.scratchlistMode ?? false) && pendingSchedule == null
    const primaryFillHeight = isComposerPrimaryFillHeight({
        canSend,
        voiceEnabled,
        voiceStatus: effectiveVoiceStatus,
        routesToScratchlist,
        expanded: isExpanded,
    })

    const invokeDictateHotkey = useCallback(() => {
        if (!shouldInvokeComposerDictateShortcut({
            controlsDisabled,
            voiceEnabled,
            dictationActive,
            voiceStatus: effectiveVoiceStatus,
            canSend,
            routesToScratchlist,
        })) {
            return
        }
        effectiveVoiceToggle?.()
    }, [
        controlsDisabled,
        voiceEnabled,
        dictationActive,
        effectiveVoiceStatus,
        canSend,
        routesToScratchlist,
        effectiveVoiceToggle,
    ])

    useEffect(() => {
        const ref = props.dictateHotkeyRef
        if (!ref) return
        ref.current = invokeDictateHotkey
        return () => {
            ref.current = null
        }
    }, [props.dictateHotkeyRef, invokeDictateHotkey])

    // Generic model/effort value buttons. The current value label doubles as
    // the button caption; clicking opens the settings sheet. Hidden on narrow
    // viewports where only the settings button remains.
    const isNarrowViewport = useNarrowViewport()
    // Model and effort stay live mid-turn for every flavor, as they did for Pi
    // (#1442): a turn can run for half an hour with thread.isDisabled set the
    // whole time, and the level a reader picks meanwhile is what the next turn
    // runs with — the hub states it with every prompt. Locked by the generic
    // disable rule, the controls answered nothing for exactly as long as the
    // sessions people watch are busy.
    const modelEffortControlsDisabled = configurationControlsDisabled

    useEffect(() => {
        const handleGlobalKeyDown = (event: KeyboardEvent) => {
            if (!isChatShortcutEvent(event) || !isGlobalChatShortcutInScope(event)
                || isDictateHotkeyBlockedTarget(event.target)) return

            if (matchesChatShortcut(event, shortcuts.planMode)) {
                if (controlsDisabled) return
                if (showCollaborationSettings) {
                    event.preventDefault()
                    handleCollaborationChange(collaborationMode === 'plan' ? 'default' : 'plan')
                } else if (showCopilotAgentModeSettings) {
                    event.preventDefault()
                    handleCopilotAgentModeChange(copilotAgentMode === 'plan' ? 'interactive' : 'plan')
                } else if (showPermissionSettings && permissionModes.includes('plan')) {
                    const nextMode = permissionMode === 'plan' ? permissionModes.find((mode: any) => mode !== 'plan') : 'plan'
                    if (!nextMode) return
                    event.preventDefault()
                    handlePermissionChange(nextMode)
                }
                return
            }

            // Pi requires provider-qualified IDs. Its model picker handles that selection.
            if (matchesChatShortcut(event, shortcuts.model) && agentFlavor !== 'pi'
                && onModelChange && supportsModelChange(agentFlavor)) {
                event.preventDefault()
                onModelChange(getNextModelForFlavor(agentFlavor, model, availableModelOptions))
                haptic('light')
                return
            }
            if (modelEffortControlsDisabled) return
            const effortAction = matchesChatShortcut(event, shortcuts.effort) ? 'cycle'
                : matchesChatShortcut(event, shortcuts.effortDecrease) ? 'decrease'
                    : matchesChatShortcut(event, shortcuts.effortIncrease) ? 'increase' : null
            if (!effortAction) return

            const changeEffort = <T extends { value: string | null }>(
                options: readonly T[], current: string | null | undefined, apply: (value: T['value']) => void,
            ) => {
                const next = getNextEffortOption(options, current, effortAction)
                if (!next) return
                event.preventDefault()
                if (next.value !== current) apply(next.value)
            }

            if (showModelReasoningEffortSettings) {
                // Codex cycles through concrete levels, starting at the reported default when unset.
                const options = agentFlavor === 'codex'
                    ? codexReasoningEffortOptions.filter((option: any) => option.value !== null)
                    : codexReasoningEffortOptions
                const current = effortAction === 'cycle' && agentFlavor !== 'codex'
                    ? modelReasoningEffort
                    : modelReasoningEffort ?? defaultModelReasoningEffort
                changeEffort(options, current, handleModelReasoningEffortChange)
            } else if (showEffortSettings) {
                const current = agentFlavor === 'pi' && !effort
                    ? getHighestThinkingLevel(selectedPiModel?.thinkingLevelMap)
                    : effort
                changeEffort(claudeEffortOptions, current, handleEffortChange)
            } else if (showModelEffortSettings && modelEffortOptions) {
                const current = resolveVisibleModelEffortSelectedValue({ options: modelEffortOptions, selectedModelVariant, model })
                const options = agentFlavor === 'cursor'
                    ? getCursorReasoningOptions(modelEffortOptions, current)
                    : modelEffortOptions
                changeEffort(options, current, handleModelEffortChange)
            }
        }

        window.addEventListener('keydown', handleGlobalKeyDown)
        return () => window.removeEventListener('keydown', handleGlobalKeyDown)
    }, [shortcuts, agentFlavor, onModelChange, model, availableModelOptions, haptic, modelEffortControlsDisabled,
        controlsDisabled, showCollaborationSettings, collaborationMode, handleCollaborationChange,
        showCopilotAgentModeSettings, copilotAgentMode, handleCopilotAgentModeChange,
        showPermissionSettings, permissionModes, permissionMode, handlePermissionChange,
        showModelReasoningEffortSettings, codexReasoningEffortOptions, modelReasoningEffort, defaultModelReasoningEffort, handleModelReasoningEffortChange,
        showEffortSettings, effort, selectedPiModel, claudeEffortOptions, handleEffortChange,
        showModelEffortSettings, modelEffortOptions, selectedModelVariant, handleModelEffortChange])
    const modelValueLabel = useMemo(() => {
        if (isNarrowViewport) return undefined
        if (!onModelChange || !supportsModelChange(agentFlavor)) return undefined
        // Pi models come from the dynamic piModels catalog; show the
        // provider-qualified selection name. No button until the catalog
        // resolves: a bare session model id has no provider and the sheet
        // would have no Model section to open anyway.
        if (agentFlavor === 'pi') {
            if (!selectedPiModel) return undefined
            return selectedPiModel.name ?? selectedPiModel.modelId
        }
        if (modelOptions.length === 0) return undefined
        const rawKey = selectedModelBase !== undefined ? selectedModelBase : model
        const normalizedKey = agentFlavor === 'cursor'
            ? (!rawKey || rawKey === 'auto' || rawKey === 'default' || rawKey === 'default[]' ? 'auto' : rawKey)
            : (!rawKey || rawKey === 'auto' || rawKey === 'default' ? null : rawKey)
        const byValue = modelOptions.find((candidate: any) => !candidate.isMoreRow && candidate.value === normalizedKey)
        if (byValue) return byValue.label
        // A session whose model is not a value of the list stands on the row the list marks.
        const currentFlagOption = modelOptions.find((candidate: any) => candidate.isCurrent && !candidate.isMoreRow)
        if (currentFlagOption) return currentFlagOption.label
        return rawKey ?? undefined
    }, [isNarrowViewport, onModelChange, agentFlavor, selectedPiModel, model, modelOptions, selectedModelBase])
    const effortValueLabel = useMemo(() => {
        if (isNarrowViewport) return undefined
        if (showModelReasoningEffortSettings) {
            if (!modelReasoningEffort) return t('composer.effortDefault')
            const option = codexReasoningEffortOptions.find((candidate: any) => candidate.value === modelReasoningEffort)
            return option?.label ?? modelReasoningEffort
        }
        if (!onEffortChange || !supportsEffort(agentFlavor)) return undefined
        if (agentFlavor === 'agy' && !availableEffortOptions?.length) return undefined
        // Pi: without a resolved catalog entry there is no capability map to
        // derive levels from; hide the button until the selected model is known.
        if (agentFlavor === 'pi') {
            if (!selectedPiModel || selectedPiModel.reasoning === false) return undefined
            const effectiveLevel = effort && isThinkingLevelSupported(effort, selectedPiModel?.thinkingLevelMap)
                ? effort
                : getHighestThinkingLevel(selectedPiModel?.thinkingLevelMap)
            return effectiveLevel
                ? (PI_THINKING_LEVEL_LABELS[effectiveLevel as PiThinkingLevel] ?? effectiveLevel)
                : undefined
        }
        if (!effort) return t('composer.effortDefault')
        const option = claudeEffortOptions.find((candidate: any) => candidate.value === effort)
        return option?.label ?? effort
    }, [isNarrowViewport, showModelReasoningEffortSettings, modelReasoningEffort, codexReasoningEffortOptions, t, onEffortChange, agentFlavor, selectedPiModel, effort, claudeEffortOptions, availableEffortOptions])

    // Wrapper for DOM onClick consumers: never leak the MouseEvent into the
    // `section` parameter (the gear must always open the full sheet).
    const handleGearToggle = useCallback(() => {
        handleSettingsToggle(null)
    }, [handleSettingsToggle])

    const handleModelValueToggle = useCallback(() => {
        if (modelEffortControlsDisabled) return
        handleSettingsToggle('model')
    }, [modelEffortControlsDisabled, handleSettingsToggle])

    const handleEffortValueToggle = useCallback(() => {
        if (modelEffortControlsDisabled) return
        handleSettingsToggle('effort')
    }, [modelEffortControlsDisabled, handleSettingsToggle])

    const overlayPositionClass = isExpanded
        ? 'absolute z-10 bottom-12 mb-2'
        : 'absolute z-10 bottom-[100%] mb-2'

    const overlays = useMemo(() => {
        // Unified settings sheet for every flavor (Pi included).
        // Anchored open (settingsSection): a model/effort value button expands
        // only its own area; the gear (null) expands the full sheet.
        const sheetModelAreaOn = settingsSection !== 'effort'
        const sheetEffortAreaOn = settingsSection !== 'model'
        const sheetOthersOn = settingsSection === null
        const sheetModelSettings = showModelSettings && sheetModelAreaOn
        const sheetModelEffortSettings = showModelEffortSettings && sheetModelAreaOn
        const sheetModelReasoningEffortSettings = showModelReasoningEffortSettings && sheetEffortAreaOn
        const sheetEffortSettings = showEffortSettings && sheetEffortAreaOn
        const sheetPermissionSettings = showPermissionSettings && sheetOthersOn
        const sheetFastModeSettings = showFastModeSettings && (sheetOthersOn || settingsSection === 'model')
        const sheetCollaborationSettings = showCollaborationSettings && sheetOthersOn
        const sheetCopilotAgentModeSettings = showCopilotAgentModeSettings && sheetOthersOn
        const sheetModelAreaSettings = sheetModelSettings || sheetModelEffortSettings || sheetModelReasoningEffortSettings || sheetEffortSettings
        const sheetOtherSettings = sheetFastModeSettings || sheetCollaborationSettings || sheetCopilotAgentModeSettings
    // The sheet with a model list takes most of the window's height, so that several gateways are seen at once;
    // in a strip of 320 pixels only the first one was, and the rest looked as if they were not there.
    const sheetMaxHeight = sheetModelSettings ? Math.max(320, Math.min(760, Math.round(window.innerHeight * 0.72))) : 320
        if (showSettings && (sheetCollaborationSettings || sheetCopilotAgentModeSettings || sheetPermissionSettings || sheetModelSettings || sheetModelEffortSettings || sheetModelReasoningEffortSettings || sheetEffortSettings || sheetFastModeSettings)) {
            return (
                <div ref={settingsOverlayRef} className={`${overlayPositionClass} w-full`}>
                    <FloatingOverlay maxHeight={sheetMaxHeight}>
                        {sheetModelSettings ? (
                            <div className="py-2">
                                <div className="px-3 pb-1 text-xs font-semibold text-[var(--app-hint)]">
                                    {t('misc.model')}
                                </div>
                                {modelListIsLong && agentFlavor !== 'pi' ? (
                                    <div className="px-3 pb-2">
                                        <input
                                            type="text"
                                            value={modelFilter}
                                            data-testid="model-picker-filter"
                                            aria-label={t('composer.modelPicker.filterPlaceholder')}
                                            placeholder={t('composer.modelPicker.filterPlaceholder')}
                                            onChange={(event) => setModelFilter(event.target.value)}
                                            // Keys typed here belong to the filter, not to the composer or its shortcuts.
                                            onKeyDown={(event) => event.stopPropagation()}
                                            className="w-full rounded-lg border border-[var(--app-divider)] bg-[var(--app-bg)] px-2.5 py-1.5 text-sm text-[var(--app-fg)] placeholder:text-[var(--app-hint)] focus:border-[var(--app-link)] focus:outline-none"
                                        />
                                    </div>
                                ) : null}
                                {agentFlavor === 'pi'
                                    ? piModelGroups?.map((group: any) => (
                                        <div key={group.provider}>
                                            <div className="px-3 pt-2 pb-0.5 text-xs font-medium text-[var(--app-hint)]">
                                                {group.label}
                                            </div>
                                            {group.models.map((piModel: any) => {
                                                const piRowSelected = piSelectedModel
                                                    ? piSelectedModel.provider === piModel.provider
                                                        && piSelectedModel.modelId === piModel.modelId
                                                    : model === piModel.modelId
                                                return (
                                                <button
                                                    key={`${piModel.provider}:${piModel.modelId}`}
                                                    type="button"
                                                    disabled={modelEffortControlsDisabled}
                                                    className={`flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors ${
                                                        modelEffortControlsDisabled
                                                            ? 'cursor-not-allowed opacity-50'
                                                            : 'cursor-pointer hover:bg-[var(--app-secondary-bg)]'
                                                    }`}
                                                    onClick={() => handleModelChange({ provider: piModel.provider, modelId: piModel.modelId })}
                                                    onMouseDown={(e) => e.preventDefault()}
                                                >
                                                    <div
                                                        className={`flex h-4 w-4 items-center justify-center rounded-full border-2 ${
                                                            piRowSelected
                                                                ? 'border-[var(--app-link)]'
                                                                : 'border-[var(--app-hint)]'
                                                    }`}
                                                    >
                                                        {piRowSelected && (
                                                            <div className="h-2 w-2 rounded-full bg-[var(--app-link)]" />
                                                        )}
                                                    </div>
                                                    <span className={piRowSelected ? 'text-[var(--app-link)]' : ''}>
                                                        {piModel.name ?? piModel.modelId}
                                                    </span>
                                                </button>
                                                )
                                            })}
                                        </div>
                                    ))
                                    : shownModelOptions.map((option: any, index: any) => {
                                        // The row whose value the session names; when none does (a model
                                        // that is not a value of the list), the row the list marks.
                                        const byValue = modelOptions.some((candidate: any) => !candidate.isMoreRow && candidate.value === model)
                                        const isSelected = selectedModelBase !== undefined
                                            ? selectedModelBase === option.value
                                            : byValue
                                                ? model === option.value
                                                : option.isCurrent === true
                                        const startsGroup = option.group !== undefined
                                            && option.group !== shownModelOptions[index - 1]?.group
                                        const groupName = option.group
                                        const folded = groupName !== undefined ? unreachableGroups.get(groupName) : undefined
                                        // Folded to its name: closed by hand, or by default on a long list unless opened by hand.
                                        // The gateway the session is on is never folded by default, and nothing is while a filter is typed.
                                        const gatewayFolded = groupName !== undefined && modelListIsLong && !filteringModels
                                            && (gatewaysClosed.has(groupName)
                                                || (foldGatewaysByDefault && groupName !== currentModelGateway && !gatewaysOpened.has(groupName)))
                                        // A gateway that cannot be reached has its own folding (by its name, which says why).
                                        const hiddenByFold = (groupName !== undefined && folded !== undefined && !unfoldedModelGroups.has(groupName))
                                            || (folded === undefined && gatewayFolded)
                                        // A model the session's machine cannot reach is listed but
                                        // greyed out, with the reason beside it; "Show more models…"
                                        // opens the catalog instead of switching.
                                        const rowDisabled = modelEffortControlsDisabled || option.disabled === true
                                        const isMoreRow = option.isMoreRow === true
                                        return (
                                        <Fragment key={isMoreRow ? '__show_more__' : `${option.group ?? ''}:${option.value ?? 'auto'}`}>
                                        {startsGroup && folded ? (
                                            <button
                                                type="button"
                                                aria-expanded={!hiddenByFold}
                                                className="sticky top-0 z-10 flex w-full items-center justify-between gap-2 bg-[var(--app-bg)] px-3 pt-2 pb-0.5 text-left text-xs font-medium text-[var(--app-hint)] hover:text-[var(--app-fg)]"
                                                onClick={() => setUnfoldedModelGroups((current: any) => {
                                                    const next = new Set(current)
                                                    if (next.has(groupName!)) next.delete(groupName!)
                                                    else next.add(groupName!)
                                                    return next
                                                })}
                                                onMouseDown={(e) => e.preventDefault()}
                                            >
                                                <span className="truncate">{groupName}</span>
                                                <span className="flex shrink-0 items-center gap-1">
                                                    {/* What every greyed row of the group says ("that machine is offline"), else that the gateway cannot be reached; and how many models are under it. */}
                                                    <span>
                                                        {folded.reason
                                                            ? t('composer.modelPicker.groupUnreachableReason', { reason: folded.reason, count: folded.count })
                                                            : t('composer.modelPicker.groupUnreachable', { count: folded.count })}
                                                    </span>
                                                    <svg
                                                        aria-hidden="true"
                                                        viewBox="0 0 16 16"
                                                        className={`h-3.5 w-3.5 transition-transform ${hiddenByFold ? '' : 'rotate-90'}`}
                                                        fill="none"
                                                        stroke="currentColor"
                                                        strokeWidth="1.5"
                                                        strokeLinecap="round"
                                                        strokeLinejoin="round"
                                                    >
                                                        <path d="M6 4l4 4-4 4" />
                                                    </svg>
                                                </span>
                                            </button>
                                        ) : startsGroup ? (
                                            modelListIsLong ? (
                                                <button
                                                    type="button"
                                                    aria-expanded={!hiddenByFold}
                                                    data-testid="model-picker-gateway"
                                                    className="sticky top-0 z-10 flex w-full items-center justify-between gap-2 bg-[var(--app-bg)] px-3 pt-2 pb-0.5 text-left text-xs font-medium text-[var(--app-hint)] hover:text-[var(--app-fg)]"
                                                    onClick={() => toggleGateway(groupName!, Boolean(hiddenByFold))}
                                                    onMouseDown={(e) => e.preventDefault()}
                                                >
                                                    <span className="flex min-w-0 items-center gap-2">
                                                        <span className="truncate">{groupName}</span>
                                                        {/* How many models are under the name, so that a folded gateway says what it holds. */}
                                                        <span className="shrink-0 font-normal">
                                                            {t('composer.modelPicker.gatewayModels', { count: modelList.sizes.get(groupName ?? '') ?? 0 })}
                                                        </span>
                                                    </span>
                                                    <svg
                                                        aria-hidden="true"
                                                        viewBox="0 0 16 16"
                                                        className={`h-3.5 w-3.5 shrink-0 transition-transform ${hiddenByFold ? '' : 'rotate-90'}`}
                                                        fill="none"
                                                        stroke="currentColor"
                                                        strokeWidth="1.5"
                                                        strokeLinecap="round"
                                                        strokeLinejoin="round"
                                                    >
                                                        <path d="M6 4l4 4-4 4" />
                                                    </svg>
                                                </button>
                                            ) : (
                                                <div className="px-3 pt-2 pb-0.5 text-xs font-medium text-[var(--app-hint)]">
                                                    {option.group}
                                                </div>
                                            )
                                        ) : null}
                                        {hiddenByFold ? null : (
                                        <button
                                            type="button"
                                            disabled={rowDisabled}
                                            title={option.disabledReason}
                                            aria-disabled={option.disabled === true || undefined}
                                            data-is-more-row={isMoreRow || undefined}
                                            className={`flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors ${
                                                rowDisabled
                                                    ? 'cursor-not-allowed opacity-50'
                                                    : 'cursor-pointer hover:bg-[var(--app-secondary-bg)]'
                                            } ${isMoreRow ? 'sticky bottom-0 border-t border-[var(--app-divider)] bg-[var(--app-bg)]' : ''}`}
                                            onClick={() => {
                                                if (option.disabled === true) return
                                                if (isMoreRow) {
                                                    // The sheet gives way to the catalog dialog; without one it stays open.
                                                    if (onShowMoreModels) {
                                                        setShowSettings(false)
                                                        onShowMoreModels()
                                                    }
                                                    return
                                                }
                                                if (resolveModelVariantsForBase) {
                                                    handleCursorModelRowClick(option.value)
                                                } else {
                                                    handleModelChange(option.value)
                                                }
                                            }}
                                            onMouseDown={(e) => e.preventDefault()}
                                        >
                                            {isMoreRow ? (
                                                <span className="text-[var(--app-link)]">{option.label}</span>
                                            ) : (
                                                <>
                                                    <div
                                                        className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border-2 ${
                                                            isSelected
                                                                ? 'border-[var(--app-link)]'
                                                                : 'border-[var(--app-hint)]'
                                                        }`}
                                                    >
                                                        {isSelected && (
                                                            <div className="h-2 w-2 rounded-full bg-[var(--app-link)]" />
                                                        )}
                                                    </div>
                                                    <span className={`min-w-0 flex-1 ${isSelected ? 'text-[var(--app-link)]' : ''}`}>
                                                        {option.label}
                                                    </span>
                                                    {option.disabledReason ? (
                                                        <span className="shrink-0 text-xs text-[var(--app-hint)]">{option.disabledReason}</span>
                                                    ) : null}
                                                </>
                                            )}
                                        </button>
                                        )}
                                        </Fragment>
                                        )
                                    })}
                                {filteringModels && !shownModelOptions.some((option: any) => !option.isMoreRow) ? (
                                    <div data-testid="model-picker-filter-empty" className="px-3 py-3 text-sm text-[var(--app-hint)]">
                                        {t('composer.modelPicker.filterEmpty')}
                                    </div>
                                ) : null}
                            </div>
                        ) : null}

                        {sheetModelSettings && sheetModelEffortSettings ? (
                            <div className="mx-3 h-px bg-[var(--app-divider)]" />
                        ) : null}

                        {sheetModelEffortSettings ? (
                            <ModelEffortSettingsSection
                                agentFlavor={agentFlavor}
                                options={[...(visibleModelEffortOptions ?? [])]}
                                selectedValue={resolveVisibleModelEffortSelectedValue({
                                    options: visibleModelEffortOptions,
                                    selectedModelVariant,
                                    cursorDrillDownDefaultVariant,
                                    model
                                })}
                                controlsDisabled={controlsDisabled}
                                onChange={handleModelEffortChange}
                                title={cursorVariantDrillDownActive && cursorDrillDownBase
                                    ? cursorDrillDownBase
                                    : undefined}
                                onBack={cursorVariantDrillDownActive ? clearCursorDrillDown : undefined}
                            />
                        ) : null}

                        {(sheetModelSettings || sheetModelEffortSettings) && sheetModelReasoningEffortSettings ? (
                            <div className="mx-3 h-px bg-[var(--app-divider)]" />
                        ) : null}

                        {sheetModelReasoningEffortSettings ? (
                            <div className="py-2">
                                <div className="px-3 pb-1 text-xs font-semibold text-[var(--app-hint)]">
                                    {t('misc.effort')}
                                </div>
                                {codexReasoningEffortOptions.map((option: any) => (
                                    <button
                                        key={option.value ?? 'default'}
                                        type="button"
                                        disabled={controlsDisabled}
                                        className={`flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors ${
                                            controlsDisabled
                                                ? 'cursor-not-allowed opacity-50'
                                                : 'cursor-pointer hover:bg-[var(--app-secondary-bg)]'
                                        }`}
                                        onClick={() => handleModelReasoningEffortChange(option.value)}
                                        onMouseDown={(e) => e.preventDefault()}
                                    >
                                        <div
                                            className={`flex h-4 w-4 items-center justify-center rounded-full border-2 ${
                                                modelReasoningEffort === option.value
                                                    ? 'border-[var(--app-link)]'
                                                    : 'border-[var(--app-hint)]'
                                            }`}
                                        >
                                            {modelReasoningEffort === option.value && (
                                                <div className="h-2 w-2 rounded-full bg-[var(--app-link)]" />
                                            )}
                                        </div>
                                        <span className={modelReasoningEffort === option.value ? 'text-[var(--app-link)]' : ''}>
                                            {option.label}
                                        </span>
                                    </button>
                                ))}
                            </div>
                        ) : null}

                        {sheetModelReasoningEffortSettings && sheetEffortSettings ? (
                            <div className="mx-3 h-px bg-[var(--app-divider)]" />
                        ) : null}

                        {sheetEffortSettings ? (
                            <div className="py-2">
                                <div className="px-3 pb-1 text-xs font-semibold text-[var(--app-hint)]">
                                    {t('misc.effort')}
                                </div>
                                {claudeEffortOptions.map((option: any) => (
                                    <button
                                        key={option.value ?? 'auto'}
                                        type="button"
                                        disabled={modelEffortControlsDisabled}
                                        className={`flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors ${
                                            modelEffortControlsDisabled
                                                ? 'cursor-not-allowed opacity-50'
                                                : 'cursor-pointer hover:bg-[var(--app-secondary-bg)]'
                                        }`}
                                        onClick={() => handleEffortChange(
                                            agentFlavor === 'pi' && effort === option.value ? null : option.value
                                        )}
                                        onMouseDown={(e) => e.preventDefault()}
                                    >
                                        <div
                                            className={`flex h-4 w-4 items-center justify-center rounded-full border-2 ${
                                                effort === option.value
                                                    ? 'border-[var(--app-link)]'
                                                    : 'border-[var(--app-hint)]'
                                            }`}
                                        >
                                            {effort === option.value && (
                                                <div className="h-2 w-2 rounded-full bg-[var(--app-link)]" />
                                            )}
                                        </div>
                                        <span className={effort === option.value ? 'text-[var(--app-link)]' : ''}>
                                            {option.label}
                                        </span>
                                    </button>
                                ))}
                            </div>
                        ) : null}

                        {sheetModelAreaSettings && sheetPermissionSettings ? (
                            <div className="mx-3 h-px bg-[var(--app-divider)]" />
                        ) : null}

                        {sheetPermissionSettings ? (
                            <div className="py-2">
                                <div className="px-3 pb-1 text-xs font-semibold text-[var(--app-hint)]">
                                    {t('misc.permissionMode')}
                                </div>
                                {permissionModeOptions.map((option: any) => (
                                    <button
                                        key={option.mode}
                                        type="button"
                                        disabled={controlsDisabled}
                                        className={`flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors ${
                                            controlsDisabled
                                                ? 'cursor-not-allowed opacity-50'
                                                : 'cursor-pointer hover:bg-[var(--app-secondary-bg)]'
                                        }`}
                                        onClick={() => handlePermissionChange(option.mode)}
                                        onMouseDown={(e) => e.preventDefault()}
                                    >
                                        <div
                                            className={`flex h-4 w-4 items-center justify-center rounded-full border-2 ${
                                                permissionMode === option.mode
                                                    ? 'border-[var(--app-link)]'
                                                    : 'border-[var(--app-hint)]'
                                            }`}
                                        >
                                            {permissionMode === option.mode && (
                                                <div className="h-2 w-2 rounded-full bg-[var(--app-link)]" />
                                            )}
                                        </div>
                                        <span className={permissionMode === option.mode ? 'text-[var(--app-link)]' : ''}>
                                            {option.label}
                                        </span>
                                    </button>
                                ))}
                            </div>
                        ) : null}

                        {(sheetPermissionSettings || sheetModelAreaSettings) && sheetOtherSettings ? (
                            <div className="mx-3 h-px bg-[var(--app-divider)]" />
                        ) : null}

                        {sheetFastModeSettings ? (
                            <div className="py-2">
                                <div className="px-3 pb-1 text-xs font-semibold text-[var(--app-hint)]">
                                    {t('misc.fastMode')}
                                </div>
                                {fastModeOptions.map((option) => (
                                    <button
                                        key={option.value ?? 'standard'}
                                        type="button"
                                        disabled={controlsDisabled}
                                        className={`flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors ${
                                            controlsDisabled
                                                ? 'cursor-not-allowed opacity-50'
                                                : 'cursor-pointer hover:bg-[var(--app-secondary-bg)]'
                                        }`}
                                        onClick={() => handleServiceTierChange(option.value)}
                                        onMouseDown={(e) => e.preventDefault()}
                                    >
                                        <div
                                            className={`flex h-4 w-4 items-center justify-center rounded-full border-2 ${
                                                displayedServiceTier === option.value
                                                    ? 'border-[var(--app-link)]'
                                                    : 'border-[var(--app-hint)]'
                                            }`}
                                        >
                                            {displayedServiceTier === option.value && (
                                                <div className="h-2 w-2 rounded-full bg-[var(--app-link)]" />
                                            )}
                                        </div>
                                        <span className={displayedServiceTier === option.value ? 'text-[var(--app-link)]' : ''}>
                                            {option.label}
                                        </span>
                                    </button>
                                ))}
                            </div>
                        ) : null}

                        {sheetFastModeSettings && (sheetCollaborationSettings || sheetCopilotAgentModeSettings) ? (
                            <div className="mx-3 h-px bg-[var(--app-divider)]" />
                        ) : null}

                        {sheetCollaborationSettings ? (
                            <div className="py-2">
                                <div className="px-3 pb-1 text-xs font-semibold text-[var(--app-hint)]">
                                    {t('misc.collaborationMode')}
                                </div>
                                {collaborationModeOptions.map((option: any) => (
                                    <button
                                        key={option.mode}
                                        type="button"
                                        disabled={controlsDisabled}
                                        className={`flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors ${
                                            controlsDisabled
                                                ? 'cursor-not-allowed opacity-50'
                                                : 'cursor-pointer hover:bg-[var(--app-secondary-bg)]'
                                        }`}
                                        onClick={() => handleCollaborationChange(option.mode)}
                                        onMouseDown={(e) => e.preventDefault()}
                                    >
                                        <div
                                            className={`flex h-4 w-4 items-center justify-center rounded-full border-2 ${
                                                collaborationMode === option.mode
                                                    ? 'border-[var(--app-link)]'
                                                    : 'border-[var(--app-hint)]'
                                            }`}
                                        >
                                            {collaborationMode === option.mode && (
                                                <div className="h-2 w-2 rounded-full bg-[var(--app-link)]" />
                                            )}
                                        </div>
                                        <span className={collaborationMode === option.mode ? 'text-[var(--app-link)]' : ''}>
                                            {option.label}
                                        </span>
                                    </button>
                                ))}
                            </div>
                        ) : null}

                        {sheetCopilotAgentModeSettings ? (
                            <div className="py-2">
                                <div className="px-3 pb-1 text-xs font-semibold text-[var(--app-hint)]">
                                    {t('misc.copilotAgentMode')}
                                </div>
                                {copilotAgentModeOptions.map((option: any) => (
                                    <button
                                        key={option.mode}
                                        type="button"
                                        disabled={controlsDisabled}
                                        className={`flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors ${
                                            controlsDisabled
                                                ? 'cursor-not-allowed opacity-50'
                                                : 'cursor-pointer hover:bg-[var(--app-secondary-bg)]'
                                        }`}
                                        onClick={() => handleCopilotAgentModeChange(option.mode)}
                                        onMouseDown={(e) => e.preventDefault()}
                                    >
                                        <div
                                            className={`flex h-4 w-4 items-center justify-center rounded-full border-2 ${
                                                copilotAgentMode === option.mode
                                                    ? 'border-[var(--app-link)]'
                                                    : 'border-[var(--app-hint)]'
                                            }`}
                                        >
                                            {copilotAgentMode === option.mode && (
                                                <div className="h-2 w-2 rounded-full bg-[var(--app-link)]" />
                                            )}
                                        </div>
                                        <span className={copilotAgentMode === option.mode ? 'text-[var(--app-link)]' : ''}>
                                            {option.label}
                                        </span>
                                    </button>
                                ))}
                            </div>
                        ) : null}

                    </FloatingOverlay>
                </div>
            )
        }

        if (suggestions.length > 0) {
            return (
                <div className={`${overlayPositionClass} w-full`}>
                    <FloatingOverlay>
                        <Autocomplete
                            suggestions={suggestions}
                            selectedIndex={selectedIndex}
                            onSelect={(index) => handleSuggestionSelect(index)}
                        />
                    </FloatingOverlay>
                </div>
            )
        }

        return null
    }, [
        showSettings,
        settingsSection,
        agentFlavor,
        piModels,
        piSelectedModel,
        selectedPiModel,
        showCollaborationSettings,
        showCopilotAgentModeSettings,
        showPermissionSettings,
        showModelSettings,
        showModelEffortSettings,
        visibleModelEffortOptions,
        cursorVariantDrillDownActive,
        cursorDrillDownBase,
        cursorDrillDownDefaultVariant,
        modelEffortOptions,
        piModelGroups,
        selectedModelBase,
        selectedModelVariant,
        showModelReasoningEffortSettings,
        showEffortSettings,
        modelEffortControlsDisabled,
        showFastModeSettings,
        agentFlavor,
        modelOptions,
        codexReasoningEffortOptions,
        claudeEffortOptions,
        fastModeOptions,
        suggestions,
        selectedIndex,
        controlsDisabled,
        collaborationMode,
        permissionMode,
        model,
        modelReasoningEffort,
        effort,
        displayedServiceTier,
        collaborationModeOptions,
        copilotAgentModeOptions,
        permissionModeOptions,
        handleCollaborationChange,
        handleCopilotAgentModeChange,
        copilotAgentMode,
        handlePermissionChange,
        handleModelChange,
        handleCursorModelRowClick,
        handleModelEffortChange,
        handleModelReasoningEffortChange,
        handleEffortChange,
        handleServiceTierChange,
        clearCursorDrillDown,
        resolveModelVariantsForBase,
        handleSuggestionSelect,
        overlayPositionClass,
        onShowMoreModels,
        t
    ])

    const shellClassName = isExpanded
        ? `z-[60] flex min-h-0 min-w-0 w-full max-w-full flex-col bg-[var(--app-bg)] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] ${bottomPaddingClass} max-sm:fixed max-sm:inset-x-0 max-sm:top-0 max-sm:h-[var(--tg-viewport-stable-height,var(--app-viewport-height,100dvh))] max-sm:pt-[calc(0.5rem+env(safe-area-inset-top))] sm:absolute sm:inset-0 sm:pt-2`
        : `min-w-0 w-full max-w-full bg-[var(--app-bg)] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] ${bottomPaddingClass} pt-2`
    const innerClassName = isExpanded
        ? 'mx-auto flex min-h-0 min-w-0 w-full max-w-content flex-1 flex-col'
        : 'mx-auto min-w-0 w-full max-w-content'
    const rootClassName = isExpanded
        ? 'relative flex min-h-0 min-w-0 w-full flex-1 flex-col'
        : 'relative min-w-0 w-full'
    const editorClassName = isExpanded
        ? 'h-full min-h-[1.5rem] min-w-0 w-full flex-1 overflow-y-auto whitespace-pre-wrap break-words bg-transparent text-base leading-snug text-[var(--app-fg)] focus:outline-none'
        : 'max-h-[7.5rem] min-h-[1.5rem] min-w-0 w-full flex-1 overflow-y-auto whitespace-pre-wrap break-words bg-transparent text-base leading-snug text-[var(--app-fg)] focus:outline-none'

    return (
        <ComposerParkingContext.Provider value={isParkingScratchlist}>
        <div className={shellClassName} data-testid="composer-shell" data-expanded={isExpanded || undefined}>
            <div className={innerClassName}>
                <ComposerPrimitive.Root className={rootClassName} onSubmit={handleSubmit}>
                    {overlays}

                    <ComposerStatusCapsules
                        todos={props.composerTodos}
                        fileChanges={props.composerFileChanges}
                    />

                    <StatusBar
                        active={active}
                        resuming={resuming}
                        machineId={machineId}
                        thinking={thinking}
                        agentState={agentState}
                        onPendingRequestClick={onPendingRequestClick}
                        inputTranslation={inputTranslation}
                        contextSize={contextSize}
                        contextCacheRead={contextCacheRead}
                        contextWindow={contextWindow}
                        contextModel={contextModel}
                        model={model}
                        modelReasoningEffort={modelReasoningEffort}
                        effort={effort}
                        serviceTier={serviceTier}
                        permissionMode={permissionMode}
                        collaborationMode={collaborationMode}
                        copilotAgentMode={copilotAgentMode}
                        agentFlavor={agentFlavor}
                        voiceStatus={effectiveVoiceStatus}
                    />

                    {dictationActive && dictation.partialTranscript ? (
                        <div
                            role="status"
                            aria-live="polite"
                            className="mb-2 max-h-20 overflow-y-auto rounded-md bg-[var(--app-subtle-bg)] px-3 py-2 text-sm text-[var(--app-fg)]"
                        >
                            {dictation.partialTranscript}
                        </div>
                    ) : null}

                    {dictationActive && dictation.error ? (
                        <div role="alert" className="mb-2 rounded-md bg-[var(--app-subtle-bg)] px-3 py-2 text-sm text-red-600">
                            {dictation.error}
                        </div>
                    ) : null}

                    {sendError ? (
                        <div
                            role="alert"
                            data-testid="composer-send-error"
                            className="mb-2 flex items-center justify-between gap-3 rounded-md bg-[var(--app-subtle-bg)] px-3 py-2 text-sm text-red-600"
                        >
                            <span className="flex-1">{sendError.message}</span>
                            {sendError.action ? (
                                <button
                                    type="button"
                                    data-testid="composer-send-error-action"
                                    onClick={sendError.action.onClick}
                                    disabled={sendError.action.pending}
                                    className="shrink-0 rounded-md border border-red-300 px-2 py-1 text-xs font-medium text-red-700 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-60"
                                >
                                    {sendError.action.label}
                                </button>
                            ) : null}
                        </div>
                    ) : null}

                    <div
                        className={`flex min-w-0 w-full max-w-full overflow-hidden rounded-[20px] bg-[var(--app-secondary-bg)] ${
                            isExpanded ? 'min-h-0 flex-1' : ''
                        } ${
                            sendError ? 'ring-1 ring-red-500' : ''
                        }`}
                        data-testid="composer-card"
                    >
                        <div className={`flex min-w-0 flex-1 flex-col ${
                            isExpanded ? 'min-h-0' : ''
                        }`}>
                            {attachments.length > 0 ? (
                                <div className={`flex flex-wrap gap-2 px-4 pt-3 ${
                                    isExpanded ? 'max-h-[35%] shrink-0 overflow-y-auto' : ''
                                }`}>
                                    <SortableComposerAttachments
                                        attachments={attachments}
                                        orderedAttachmentIds={orderedAttachmentIds}
                                        disabled={controlsDisabled}
                                        onReorder={handleAttachmentReorder}
                                        attachmentOrderRef={attachmentOrderRef}
                                        retryingAttachmentIdsRef={retryingAttachmentIdsRef}
                                        onRetry={handleAttachmentRetry}
                                    />
                                </div>
                            ) : null}

                            <div data-composer-shortcut-input className={`flex min-w-0 w-full px-4 py-3 ${
                                isExpanded ? 'min-h-0 flex-1 items-stretch' : 'items-center'
                            }`}>
                                {richMentionsEnabled ? (
                                    <div
                                        ref={richComposerFueAnchorRef}
                                        className="relative flex min-w-0 flex-1"
                                        data-testid="rich-composer-fue-anchor"
                                    >
                                        <RichComposerInput
                                            ref={richInputRef}
                                            value={composerText}
                                            autoFocus={!controlsDisabled && !isTouch}
                                            placeholder={t(resolveComposerPlaceholderKey({
                                                richMentionsEnabled: true,
                                                showContinueHint,
                                            }))}
                                            disabled={controlsDisabled}
                                            onValueChange={handleRichValueChange}
                                            onMirrorChange={handleRichMirrorChange}
                                            onKeyDown={handleKeyDown}
                                            onPaste={handlePaste}
                                            onFocus={() => engageRichComposerFue()}
                                            resolveSessionMentionTooltip={resolveSessionMentionTooltip}
                                            onEdit={handleRichEdit}
                                            className={editorClassName}
                                        />
                                        {richComposerFueStatus !== 'acknowledged' ? (
                                            <FueDot
                                                pulsing={richComposerFueStatus === 'unseen'}
                                                ariaLabel={t('fue.newFeatureDot')}
                                            />
                                        ) : null}
                                    </div>
                                ) : isExpanded ? (
                                    <ComposerPrimitive.Input
                                        asChild
                                        ref={textareaRef}
                                        autoFocus={!controlsDisabled && !isTouch}
                                        submitOnEnter={false}
                                        cancelOnEscape={false}
                                        onChange={handleChange}
                                        onSelect={handleSelect}
                                        onKeyDown={handleKeyDown}
                                        onPaste={handlePaste}
                                    >
                                        <textarea
                                            placeholder={t(resolveComposerPlaceholderKey({
                                                richMentionsEnabled: false,
                                                showContinueHint,
                                            }))}
                                            disabled={controlsDisabled}
                                            className="h-full min-h-0 min-w-0 w-full flex-1 resize-none overflow-y-auto bg-transparent text-base leading-snug text-[var(--app-fg)] placeholder-[var(--app-hint)] focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
                                        />
                                    </ComposerPrimitive.Input>
                                ) : (
                                    <ComposerPrimitive.Input
                                        ref={textareaRef}
                                        autoFocus={!controlsDisabled && !isTouch}
                                        placeholder={t(resolveComposerPlaceholderKey({
                                            richMentionsEnabled: false,
                                            showContinueHint,
                                        }))}
                                        disabled={controlsDisabled}
                                        maxRows={5}
                                        submitOnEnter={false}
                                        cancelOnEscape={false}
                                        onChange={handleChange}
                                        onSelect={handleSelect}
                                        onKeyDown={handleKeyDown}
                                        onPaste={handlePaste}
                                        className="min-w-0 w-full flex-1 resize-none bg-transparent text-base leading-snug text-[var(--app-fg)] placeholder-[var(--app-hint)] focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
                                    />
                                )}
                            </div>
                            {richMentionsEnabled && richComposerFueStatus === 'engaging' ? (
                                <FueCallout
                                    title={t('richComposer.fueTitle')}
                                    body={t('richComposer.fueBody')}
                                    onDismiss={dismissRichComposerFue}
                                    dismissLabel={t('fue.gotIt')}
                                    closeAriaLabel={t('fue.closeAriaLabel')}
                                    anchorRef={richComposerFueAnchorRef}
                                    width={288}
                                />
                            ) : null}

                            <ComposerButtons
                                canSend={canSend}
                                controlsDisabled={controlsDisabled}
                                showSettingsButton={showSettingsButton}
                                settingsButtonRef={settingsButtonRef}
                                settingsDisabled={modelEffortControlsDisabled}
                                modelValueButtonRef={modelValueButtonRef}
                                effortValueButtonRef={effortValueButtonRef}
                                onSettingsToggle={handleGearToggle}
                                expanded={isExpanded}
                                onExpandedToggle={handleExpandedToggle}
                                showTerminalButton={showTerminalButton}
                                terminalDisabled={terminalDisabled}
                                terminalLabel={terminalLabel}
                                onTerminal={onTerminal ?? (() => {})}
                                showAbortButton={showAbortButton}
                                abortDisabled={abortDisabled}
                                isAborting={isAborting}
                                onAbort={handleAbort}
                                showSwitchButton={showSwitchButton}
                                switchDisabled={switchDisabled}
                                isSwitching={isSwitching}
                                onSwitch={handleSwitch}
                                voiceEnabled={voiceEnabled}
                                dictationEnabled={dictationActive}
                                dictationCanDirectSend={dictationCanDirectSend}
                                voiceStatus={effectiveVoiceStatus}
                                voiceLabel={voiceLabel}
                                voiceMicMuted={dictationActive ? false : voiceMicMuted}
                                onVoiceToggle={effectiveVoiceToggle ?? (() => {})}
                                onVoiceMicToggle={dictationActive ? undefined : onVoiceMicToggle}
                                onSend={handleSend}
                                pendingSchedule={pendingSchedule}
                                onSchedule={handleUserSchedule}
                                onClearSchedule={onUserClearSchedule}
                                sessionTasks={props.createSessionTask ? {
                                    createTask: props.createSessionTask,
                                    composerDraft: composerText,
                                    // Only the text that became the task; anything typed since is a new message.
                                    onComposerDraftConsumed: (text) => {
                                        if (api.composer().getState().text === text) setComposerText('')
                                    },
                                    // A task's prompts run with the session's permission mode; the forms warn where it does not ask first.
                                    permissionMode,
                                    history: props.api && props.sessionId ? { api: props.api, sessionId: props.sessionId } : undefined
                                } : undefined}
                                hasAttachments={blocksScheduling}
                                attachmentsEnabled={props.attachmentsEnabled}
                                modelValueLabel={modelValueLabel}
                                modelValueDisabled={modelEffortControlsDisabled}
                                modelValueOpen={showSettings && settingsSection !== 'effort'}
                                onModelValueToggle={handleModelValueToggle}
                                fastModeEnabled={displayedServiceTier === 'fast'}
                                onFastModeToggle={onServiceTierChange
                                    ? () => handleServiceTierChange(displayedServiceTier === 'fast' ? 'standard' : 'fast')
                                    : undefined}
                                effortValueLabel={effortValueLabel}
                                effortValueDisabled={modelEffortControlsDisabled}
                                effortValueOpen={showSettings && settingsSection !== 'model'}
                                onEffortValueToggle={handleEffortValueToggle}
                                scratchlistMode={props.scratchlistMode}
                                scratchlistCount={props.scratchlistCount}
                                scratchlistShortcut={shortcuts.scratchlist}
                                onScratchlistToggle={props.onScratchlistToggle}
                                omitPrimaryButton
                            />
                        </div>
                        {/* Collapsed card: fill-height primary (empty → voice; draft → Send). Expanded: compact. */}
                        <div
                            className={
                                primaryFillHeight
                                    ? 'flex shrink-0 self-stretch items-stretch'
                                    : 'flex shrink-0 items-end self-stretch py-3 pr-3'
                            }
                        >
                            <UnifiedButton
                                canSend={canSend}
                                voiceStatus={effectiveVoiceStatus}
                                voiceEnabled={voiceEnabled}
                                dictationEnabled={dictationActive}
                                dictationCanDirectSend={dictationCanDirectSend}
                                controlsDisabled={controlsDisabled}
                                onSend={handleSend}
                                onVoiceToggle={effectiveVoiceToggle ?? (() => {})}
                                voiceLabel={voiceLabel}
                                fillHeight={primaryFillHeight}
                                routesToScratchlist={routesToScratchlist}
                            />
                        </div>
                    </div>
                </ComposerPrimitive.Root>
            </div>
        </div>
        </ComposerParkingContext.Provider>
    )
}
