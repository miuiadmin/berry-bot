import {type CopilotAgentMode} from '@berry/protocol'

import {ComposerPrimitive} from '@assistant-ui/react'

import {type FocusEvent as ReactFocusEvent, type FormEvent as ReactFormEvent, useCallback, useEffect, useId, useMemo, useRef, useState} from 'react'

import {useNarrowViewport} from '@/hooks/useNarrowViewport'

import {isDictateHotkeyBlockedTarget, shouldInvokeComposerDictateShortcut} from '@/lib/composerDictateShortcut'

import {formatChatShortcut, isChatShortcutEvent, isGlobalChatShortcutInScope, matchesChatShortcut} from '@/lib/chatShortcuts'

import {resolveComposerPlaceholderKey} from '@/lib/composerSegments'

import {RichComposerInput} from '@/components/AssistantChat/RichComposerInput'

import {FueCallout, FueDot} from '@/components/Fue'

import type {CodexCollaborationMode, PermissionMode} from '@/types/api'

import type {Suggestion} from '@/hooks/useActiveSuggestions'

import {applySuggestion} from '@/utils/applySuggestion'

import {supportsEffort, supportsModelChange, PI_THINKING_LEVEL_LABELS} from '@berry/protocol'

import type {PiThinkingLevel} from '@berry/protocol'

import {SuggestionMenu, type SuggestionSection} from '@/components/AssistantChat/composer/SuggestionMenu'

import {getPendingRequestDetail, getPendingRequestEntries, getPendingRequestStatusText} from '@/lib/pendingRequests'

import {markSkillUsed} from '@/lib/recent-skills'

import {addSelectedAttachments} from '@/lib/attachmentSelection'

import {EMPTY_SESSION_TASK_DRAFTS, ScheduleTimePicker} from '@/components/AssistantChat/ScheduleTimePicker'

import {ComposerAddMenu} from './composer/ComposerAddMenu'

import {ComposerSendButton} from './composer/ComposerSendButton'

import {ContextUsageButton} from './composer/ContextUsagePopover'

import {ModeMenu} from './composer/ModeMenu'

import {ModelPickerPopover} from './composer/ModelPickerPopover'

import {ChevronDownIcon} from '@/components/z/icons'

import {SortableComposerAttachments} from '@/components/AssistantChat/SortableComposerAttachments'

import {ComposerParkingContext} from '@/components/AssistantChat/composerParkingContext'

import {getCursorReasoningOptions} from '@/lib/cursorModelOptions'

import {getHighestThinkingLevel, isThinkingLevelSupported} from './piThinkingLevelOptions'

import {highestEffortLevel} from '@berry/protocol'

import {getNextEffortOption, resolveVisibleModelEffortSelectedValue} from './HappyComposerHelpers'

export function useHappyComposerView(ctx: any) {
    const {
        abortDisabled, active, agentFlavor, agentState, api, attachmentOrderRef, attachments, availableSlashCommands, activeWord, hasMessages, contextInputTokens, contextCacheCreation,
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
        autocompleteSuggestions, handleUserEdit, handleApplySuggestion, inputState, setInputState,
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
        settingsSection, shortcuts, showContinueHint,
        showSettings, showSwitchButton, showTerminalButton, shownModelOptions, suggestions,
        suggestionStatus, suggestionError, suggestionSections: suggestionSectionsRaw, dismissSuggestions,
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

            // Every flavor opens the model popup; provider-qualified models (Pi,
            // Cursor variants) need the list rather than a blind cycle.
            if (matchesChatShortcut(event, shortcuts.model) && !modelEffortControlsDisabled) {
                event.preventDefault()
                handleModelPopoverOpenChange(!showSettings)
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
    }, [onModelChange, agentFlavor, selectedPiModel, model, modelOptions, selectedModelBase])
    const effortValueLabel = useMemo(() => {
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
    }, [showModelReasoningEffortSettings, modelReasoningEffort, codexReasoningEffortOptions, t, onEffortChange, agentFlavor, selectedPiModel, effort, claudeEffortOptions, availableEffortOptions])

    const handleAddMenuAttachFiles = useCallback(async (files: readonly File[]) => {
        const composer = api.composer()
        await addSelectedAttachments((file) => composer.addAttachment(file), files)
    }, [api])

    type AddMenuSources = { skills: Suggestion[]; files: Suggestion[]; sessions: Suggestion[] }
    const [addMenuSources, setAddMenuSources] = useState<AddMenuSources>({ skills: [], files: [], sessions: [] })
    const addMenuSourcesAbortRef = useRef<AbortController | null>(null)
    const addMenuSelectionRef = useRef<{ text: string; selection: { start: number; end: number } }>({
        text: inputState.text,
        selection: inputState.selection,
    })
    useEffect(() => () => addMenuSourcesAbortRef.current?.abort(), [])

    const loadAddMenuSources = useCallback(async () => {
        addMenuSourcesAbortRef.current?.abort()
        const controller = new AbortController()
        addMenuSourcesAbortRef.current = controller
        const handler = autocompleteSuggestions as ((query: string, context: { publish: (s: Suggestion[]) => void; signal: AbortSignal }) => Promise<Suggestion[]>) | undefined
        if (!handler) return
        const emptyPublish = () => {}
        try {
            const [skillHits, mentionHits] = await Promise.all([
                handler('$', { publish: emptyPublish, signal: controller.signal }),
                handler('@', { publish: emptyPublish, signal: controller.signal }),
            ])
            if (controller.signal.aborted) return
            const skills = (skillHits ?? []).filter((s) => !s.action).slice(0, 8)
            const mentions = (mentionHits ?? []).filter((s) => !s.action)
            const sessions = mentions.filter((s) => s.sessionMention).slice(0, 8)
            let files = mentions.filter((s) => !s.sessionMention && s.text.startsWith('@')).slice(0, 8)
            if (files.length === 0 && api && sessionId) {
                try {
                    const response = await api.searchSessionFiles(sessionId, '', 8, controller.signal)
                    if (controller.signal.aborted) return
                    if (response.success && response.files) {
                        files = response.files.map((file: { fullPath: string; fileName: string; filePath?: string }) => {
                            const mentionText = agentFlavor === 'copilot'
                                ? `@${file.fullPath}`
                                : agentFlavor === 'codex'
                                    ? `@"${file.fullPath.replace(/(["\\])/g, '\\$1')}"`
                                    : `@${file.fullPath}`
                            return {
                                key: mentionText,
                                text: mentionText,
                                label: `@${file.fileName}`,
                                description: file.filePath || file.fullPath,
                            }
                        })
                    }
                } catch {
                    // File listing is an optional + menu section.
                }
            }
            if (controller.signal.aborted) return
            setAddMenuSources({ skills, files, sessions })
        } catch {
            // Suggestion sources are optional; keep whatever sections loaded.
        }
    }, [agentFlavor, api, autocompleteSuggestions, sessionId])

    const handleAddMenuSelectSuggestion = useCallback((suggestion: Suggestion) => {
        const snapshot = addMenuSelectionRef.current
        const prefixes = ['@', '/', '$']
        handleUserEdit()
        if (suggestion.text.startsWith('$')) {
            markSkillUsed(suggestion.text.slice(1))
        }
        if (richMentionsEnabled && richInputRef.current) {
            richInputRef.current.setSelection(snapshot.selection)
            if (suggestion.sessionMention) {
                richInputRef.current.insertSessionMention(suggestion.sessionMention, prefixes)
            } else {
                richInputRef.current.applyPlainSuggestion(suggestion.text, prefixes)
            }
            setTimeout(() => {
                richInputRef.current?.focus()
            }, 0)
            haptic('light')
            return
        }
        const result = applySuggestion(snapshot.text, snapshot.selection, suggestion.text, prefixes, true)
        api.composer().setText(result.text)
        setInputState({
            text: result.text,
            selection: { start: result.cursorPosition, end: result.cursorPosition },
        })
        setTimeout(() => {
            const el = textareaRef.current
            if (!el) return
            el.setSelectionRange(result.cursorPosition, result.cursorPosition)
            try {
                el.focus({ preventScroll: true })
            } catch {
                el.focus()
            }
        }, 0)
        haptic('light')
    }, [api, haptic, handleUserEdit, richMentionsEnabled, setInputState])

    const [addMenuOpen, setAddMenuOpen] = useState(false)
    const [modeMenuOpen, setModeMenuOpen] = useState(false)
    const [contextOpen, setContextOpen] = useState(false)
    const [schedulePickerOpen, setSchedulePickerOpen] = useState(false)
    const [taskDrafts, setTaskDrafts] = useState(EMPTY_SESSION_TASK_DRAFTS)
    const plusButtonRef = useRef<HTMLButtonElement>(null)
    const modeButtonRef = useRef<HTMLButtonElement>(null)
    const contextButtonRef = useRef<HTMLButtonElement>(null)

    const handleAddMenuOpenChange = useCallback((next: boolean) => {
        if (next) {
            addMenuSelectionRef.current = { text: inputState.text, selection: inputState.selection }
            setModeMenuOpen(false)
            setContextOpen(false)
            if (showSettings) dismissSettings()
            void loadAddMenuSources()
        } else {
            addMenuSourcesAbortRef.current?.abort()
        }
        setAddMenuOpen(next)
    }, [dismissSettings, inputState, loadAddMenuSources, showSettings])

    const handleModeMenuOpenChange = useCallback((next: boolean) => {
        if (next) {
            setAddMenuOpen(false)
            setContextOpen(false)
            if (showSettings) dismissSettings()
        }
        setModeMenuOpen(next)
    }, [dismissSettings, showSettings])

    const handleContextOpenChange = useCallback((next: boolean) => {
        if (next) {
            setAddMenuOpen(false)
            setModeMenuOpen(false)
            if (showSettings) dismissSettings()
        }
        setContextOpen(next)
    }, [dismissSettings, showSettings])

    const handleModelPopoverOpenChange = useCallback((next: boolean) => {
        if (next) {
            setAddMenuOpen(false)
            setModeMenuOpen(false)
            setContextOpen(false)
            if (!showSettings) handleSettingsToggle('model')
        } else if (showSettings) {
            dismissSettings()
        }
    }, [dismissSettings, handleSettingsToggle, showSettings])

    const closeAllComposerMenus = useCallback(() => {
        setAddMenuOpen(false)
        setModeMenuOpen(false)
        setContextOpen(false)
        if (showSettings) dismissSettings()
    }, [dismissSettings, showSettings])
    const commandNames = useMemo(
        () => new Set((availableSlashCommands ?? []).map((command: { name: string }) => command.name)),
        [availableSlashCommands]
    )
    const canInsertCommand = useCallback(
        (name: string) => commandNames.has(name) && composerText.trim().length === 0 && (name !== 'goal' || !hasMessages),
        [commandNames, composerText, hasMessages]
    )
    const insertSlashCommand = useCallback((name: string) => {
        const command = `/${name}`
        if (richMentionsEnabled && richInputRef.current) {
            richInputRef.current.applyPlainSuggestion(command, ['/'])
        } else {
            api.composer().setText(command)
        }
        setTimeout(() => {
            if (richMentionsEnabled) richInputRef.current?.focus()
            else textareaRef.current?.focus()
        }, 0)
        haptic('light')
    }, [api, haptic, richMentionsEnabled])

    const insertTriggerPrefix = useCallback((prefix: '@' | '/' | '$') => {
        const snapshot = addMenuSelectionRef.current
        if (richMentionsEnabled && richInputRef.current) {
            richInputRef.current.setSelection(snapshot.selection)
            richInputRef.current.applyPlainSuggestion(prefix, [])
            setTimeout(() => richInputRef.current?.focus(), 0)
            return
        }
        const result = applySuggestion(snapshot.text, snapshot.selection, prefix, [], false)
        api.composer().setText(result.text)
        setInputState({
            text: result.text,
            selection: { start: result.cursorPosition, end: result.cursorPosition },
        })
        setTimeout(() => {
            const el = textareaRef.current
            if (!el) return
            el.setSelectionRange(result.cursorPosition, result.cursorPosition)
            try {
                el.focus({ preventScroll: true })
            } catch {
                el.focus()
            }
        }, 0)
    }, [api, richMentionsEnabled, setInputState])

    // A model / effort choice inside the open popup keeps the popup open so
    // the slider and list stay reachable; the old sheet closed on every pick.
    const applyModelSelect = useCallback((value: string | null) => {
        if (!onModelChange || configurationControlsDisabled) return
        const variants = value && value !== 'auto' && resolveModelVariantsForBase
            ? resolveModelVariantsForBase(value)
            : []
        const multiVariantBase = selectedModelBase !== undefined
            && value !== null
            && value !== 'auto'
            && !value.includes('[')
            && variants.length > 1
        if (multiVariantBase) {
            setCursorDrillDownBase(value)
            setCursorDrillDownDefaultVariant(variants[0]?.value ?? null)
            onModelChange(value)
            haptic('light')
            return
        }
        if (selectedModelBase === undefined && value === (model ?? null)) return
        onModelChange(value)
        haptic('light')
    }, [configurationControlsDisabled, haptic, model, onModelChange, resolveModelVariantsForBase, selectedModelBase, setCursorDrillDownBase, setCursorDrillDownDefaultVariant])

    const applyPiModelSelect = useCallback((provider: string, modelId: string) => {
        if (!onModelChange || configurationControlsDisabled) return
        if (piSelectedModel?.provider === provider && piSelectedModel?.modelId === modelId) return
        onModelChange({ provider, modelId })
        haptic('light')
    }, [configurationControlsDisabled, haptic, onModelChange, piSelectedModel])

    const applyReasoningEffort = useCallback((value: string | null) => {
        if (!onModelReasoningEffortChange || controlsDisabled) return
        if ((value ?? null) === (modelReasoningEffort ?? null)) return
        effortDefaultedRef.current = true
        onModelReasoningEffortChange(value)
        haptic('light')
    }, [controlsDisabled, haptic, modelReasoningEffort, onModelReasoningEffortChange])

    const applyEffort = useCallback((value: string | null) => {
        if (!onEffortChange || configurationControlsDisabled) return
        if ((value ?? null) === (effort ?? null)) return
        effortDefaultedRef.current = true
        onEffortChange(value)
        haptic('light')
    }, [configurationControlsDisabled, effort, haptic, onEffortChange])

    const applyModelEffort = useCallback((value: string | null) => {
        const handler = onModelEffortChange ?? onModelChange
        if (!handler || controlsDisabled) return
        if (modelEffortOptions && value === resolveVisibleModelEffortSelectedValue({
            options: modelEffortOptions,
            selectedModelVariant,
            cursorDrillDownDefaultVariant,
            model,
        })) return
        handler(value)
        haptic('light')
    }, [controlsDisabled, cursorDrillDownDefaultVariant, haptic, model, modelEffortOptions, onModelChange, onModelEffortChange, selectedModelVariant])

    const applyServiceTier = useCallback((value: string) => {
        if (!onServiceTierChange || controlsDisabled) return
        onServiceTierChange(value)
        haptic('light')
    }, [controlsDisabled, haptic, onServiceTierChange])

    const pickerEffort = useMemo(() => {
        if (showModelReasoningEffortSettings) {
            return {
                options: codexReasoningEffortOptions.map((option: { value: string | null; label: string }) => ({
                    value: option.value,
                    label: option.label,
                })),
                value: modelReasoningEffort ?? null,
                disabled: controlsDisabled,
                onChange: applyReasoningEffort,
            }
        }
        if (showEffortSettings) {
            const value = agentFlavor === 'pi' && !effort
                ? (getHighestThinkingLevel(selectedPiModel?.thinkingLevelMap) ?? null)
                : (effort ?? null)
            return {
                options: claudeEffortOptions.map((option: { value: string | null; label: string }) => ({
                    value: option.value,
                    label: option.label,
                })),
                value,
                disabled: modelEffortControlsDisabled,
                onChange: applyEffort,
            }
        }
        if (showModelEffortSettings && visibleModelEffortOptions && visibleModelEffortOptions.length > 0) {
            return {
                options: visibleModelEffortOptions.map((option: { value: string | null; label: string }) => ({
                    value: option.value,
                    label: option.label,
                })),
                value: resolveVisibleModelEffortSelectedValue({
                    options: visibleModelEffortOptions,
                    selectedModelVariant,
                    cursorDrillDownDefaultVariant,
                    model,
                }),
                disabled: controlsDisabled,
                onChange: applyModelEffort,
            }
        }
        return null
    }, [
        agentFlavor, applyEffort, applyModelEffort, applyReasoningEffort, claudeEffortOptions,
        codexReasoningEffortOptions, controlsDisabled, cursorDrillDownDefaultVariant, effort,
        model, modelEffortControlsDisabled, modelReasoningEffort, selectedModelVariant,
        selectedPiModel, showEffortSettings, showModelEffortSettings, showModelReasoningEffortSettings,
        visibleModelEffortOptions,
    ])

    const pickerFast = useMemo(() => {
        if (!showFastModeSettings || !onServiceTierChange) return null
        return {
            value: displayedServiceTier,
            options: fastModeOptions,
            onChange: applyServiceTier,
        }
    }, [applyServiceTier, displayedServiceTier, fastModeOptions, onServiceTierChange, showFastModeSettings])

    const showModelTrigger = Boolean(
        showModelSettings
        || showModelEffortSettings
        || showModelReasoningEffortSettings
        || showEffortSettings
        || showFastModeSettings
        || cursorVariantDrillDownActive
    )
    const pickerShortcutHint = shortcuts.effort
        ? formatChatShortcut(shortcuts.effort)
        : (shortcuts.effortDecrease && shortcuts.effortIncrease ? `${formatChatShortcut(shortcuts.effortDecrease)} / ${formatChatShortcut(shortcuts.effortIncrease)}` : null)

    const shellClassName = isExpanded
        ? `z-[60] flex min-h-0 min-w-0 w-full max-w-full flex-col bg-[var(--app-bg)] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] ${bottomPaddingClass} max-sm:fixed max-sm:inset-x-0 max-sm:top-0 max-sm:h-[var(--tg-viewport-stable-height,var(--app-viewport-height,100dvh))] max-sm:pt-[calc(0.5rem+env(safe-area-inset-top))] sm:absolute sm:inset-0 sm:pt-2`
        : `min-w-0 w-full max-w-full bg-transparent pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] ${bottomPaddingClass} pt-2`
    const innerClassName = isExpanded
        ? 'mx-auto flex min-h-0 min-w-0 w-full max-w-content flex-1 flex-col'
        : 'mx-auto min-w-0 w-full max-w-content'
    const rootClassName = isExpanded
        ? 'relative flex min-h-0 min-w-0 w-full flex-1 flex-col'
        : 'relative min-w-0 w-full'
    const editorClassName = isExpanded
        ? 'h-full min-h-[1.5rem] min-w-0 w-full flex-1 overflow-y-auto berry-hide-scrollbar whitespace-pre-wrap break-words bg-transparent text-mobile-input-safe leading-snug text-[var(--app-fg)] focus:outline-none sm:text-base'
        : 'max-h-[7.5rem] min-h-[1.5rem] min-w-0 w-full flex-1 overflow-y-auto berry-hide-scrollbar whitespace-pre-wrap break-words bg-transparent text-mobile-input-safe leading-snug text-[var(--app-fg)] focus:outline-none sm:text-base'

    const suggestionPrefix = typeof activeWord === 'string' && activeWord.length > 0 ? activeWord[0] : null
    const suggestionFooter = activeWord && activeWord.length <= 1
        ? suggestionPrefix === '/'
            ? t('composer.suggest.searchCommands')
            : suggestionPrefix === '$'
                ? t('composer.suggest.searchSkills')
                : suggestionPrefix === '@'
                    ? t('composer.suggest.searchMentions')
                    : null
        : null
    const suggestionGroupLabels = {
        commands: t('composer.suggest.groupCommands'),
        skills: t('composer.suggest.groupSkills'),
    }
    const pendingRequests = useMemo(
        () => getPendingRequestEntries(agentState?.requests),
        [agentState?.requests]
    )
    const pendingStatusText = useMemo(
        () => getPendingRequestStatusText(pendingRequests, t as any),
        [pendingRequests, t]
    )
    const pendingFirstId = pendingRequests[0]?.id
    const pendingFirstDetail = useMemo(
        () => (pendingRequests[0] ? getPendingRequestDetail(pendingRequests[0]) : null),
        [pendingRequests]
    )
    const pendingPromptLabel = pendingRequests.length > 0
        ? [
            pendingStatusText,
            pendingFirstDetail?.text,
            pendingRequests.length > 1 ? t('misc.moreQuestions', { count: pendingRequests.length - 1 }) : null,
        ].filter(Boolean).join(' · ')
        : ''

    const suggestionStatusResolved = (suggestionStatus ?? 'idle') as 'idle' | 'loading' | 'ready' | 'error'
    const suggestionSections = useMemo<SuggestionSection[]>(() => {
        const sections = (suggestionSectionsRaw ?? []) as SuggestionSection[]
        return sections.map((section) => ({
            ...section,
            title: section.title ?? (suggestionPrefix === '/'
                ? section.id === 'commands'
                    ? t('composer.suggest.groupCommands')
                    : section.id === 'skills'
                        ? t('composer.suggest.groupSkills')
                        : undefined
                : undefined),
        }))
    }, [suggestionSectionsRaw, suggestionPrefix, t])
    const suggestionLoading = suggestionStatusResolved === 'loading'
    const suggestionErrorText = suggestionStatusResolved === 'error'
        ? (typeof suggestionError === 'string' && suggestionError.length > 0 ? suggestionError : t('composer.suggest.error'))
        : null
    const suggestionEmpty = suggestionStatusResolved === 'ready'
        && suggestions.length === 0
        && typeof activeWord === 'string'
        && activeWord.length > 1
    const showSuggestionPanel = suggestions.length > 0
        || suggestionLoading
        || suggestionErrorText !== null
        || suggestionEmpty

    const suggestionIdBase = useId()
    const suggestionListId = `composer-suggestions-${suggestionIdBase.replace(/:/g, '')}`
    const activeSuggestionOptionId = showSuggestionPanel && selectedIndex >= 0
        ? `${suggestionListId}-option-${selectedIndex}`
        : undefined
    const composerRootRef = useRef<HTMLDivElement>(null)

    // Dismiss when clicking outside the composer (panel + input live inside this
    // root). Row clicks never reach here, and rows preventDefault on mousedown so
    // selecting a row keeps textarea focus.
    useEffect(() => {
        if (!showSuggestionPanel) return
        const handlePointerDown = (event: PointerEvent) => {
            const root = composerRootRef.current
            if (root && event.target instanceof Node && root.contains(event.target)) return
            dismissSuggestions?.()
        }
        document.addEventListener('pointerdown', handlePointerDown, true)
        return () => document.removeEventListener('pointerdown', handlePointerDown, true)
    }, [showSuggestionPanel, dismissSuggestions])

    const handleComposerBlur = useCallback((event: ReactFocusEvent<HTMLDivElement>) => {
        const next = event.relatedTarget
        if (next instanceof Node && composerRootRef.current?.contains(next)) return
        if (showSuggestionPanel) dismissSuggestions?.()
    }, [showSuggestionPanel, dismissSuggestions])

    return (
        <ComposerParkingContext.Provider value={isParkingScratchlist}>
        <div className={shellClassName} data-testid="composer-shell" data-expanded={isExpanded || undefined}>
            <div className={innerClassName} ref={composerRootRef} onBlurCapture={handleComposerBlur}>
                <ComposerPrimitive.Root className={rootClassName} onSubmit={handleSubmit}>
                    {showSuggestionPanel ? (
                        <div className={`absolute z-10 w-full ${isExpanded ? 'bottom-12 mb-2' : 'bottom-[100%] mb-2'}`}>
                            <SuggestionMenu
                                id={suggestionListId}
                                sections={suggestionSections}
                                selectedIndex={selectedIndex}
                                onSelect={(index) => handleSuggestionSelect(index)}
                                footerHint={suggestionFooter}
                                ariaLabel={t('composer.suggest.ariaLabel')}
                                loading={suggestionLoading}
                                loadingMessage={t('composer.suggest.loading')}
                                error={suggestionErrorText}
                                empty={suggestionEmpty}
                                emptyMessage={t('composer.suggest.empty')}
                            />
                        </div>
                    ) : null}

                    {dictationActive && dictation.partialTranscript ? (
                        <div
                            role="status"
                            aria-live="polite"
                            className="berry-hide-scrollbar mb-2 max-h-20 overflow-y-auto rounded-md bg-[var(--app-subtle-bg)] px-3 py-2 text-sm text-[var(--app-fg)]"
                        >
                            {dictation.partialTranscript}
                        </div>
                    ) : null}

                    {dictationActive && dictation.error ? (
                        <div role="alert" className="mb-2 rounded-md bg-[var(--app-subtle-bg)] px-3 py-2 text-sm text-red-600">
                            {dictation.error}
                        </div>
                    ) : null}

                    {resuming || effectiveVoiceStatus === 'connecting' ? (
                        <div
                            data-testid="composer-activity"
                            className="mb-1 flex min-w-0 items-center gap-2 px-2 text-xs text-[var(--app-hint)]"
                        >
                            {effectiveVoiceStatus === 'connecting'
                                ? t('voice.connecting')
                                : t('misc.resuming')}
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

                    {pendingRequests.length > 0 && onPendingRequestClick && pendingStatusText ? (
                        <button
                            type="button"
                            data-testid="composer-pending-prompt"
                            aria-label={pendingPromptLabel}
                            title={pendingPromptLabel}
                            onClick={() => {
                                if (pendingFirstId) onPendingRequestClick(pendingFirstId)
                            }}
                            className="mb-2 flex min-h-9 w-full min-w-0 items-center gap-2 rounded-xl border border-[var(--z-border)] bg-[var(--z-menu)] px-3 py-2 text-left text-ui-sm text-[var(--z-fg)] shadow-xs transition-colors hover:bg-[var(--z-hover)]"
                        >
                            <span
                                aria-hidden="true"
                                className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-[var(--app-badge-warning-text)]"
                            />
                            <span className="min-w-0 flex-1 truncate">{pendingPromptLabel}</span>
                            <span aria-hidden="true" className="shrink-0 text-base text-[var(--z-fg-subtle)]">›</span>
                        </button>
                    ) : null}

                    <div className={`relative flex min-w-0 w-full max-w-full flex-col ${isExpanded ? 'min-h-0 flex-1' : ''}`}>
                        {isExpanded ? (
                            <button
                                type="button"
                                data-testid="composer-collapse-button"
                                aria-label={t('composer.collapse')}
                                title={t('composer.collapse')}
                                onClick={handleExpandedToggle}
                                className="absolute right-2 top-2 z-10 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--z-fg-subtle)] transition-colors hover:bg-[var(--z-hover)] hover:text-[var(--z-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--z-ring)]"
                            >
                                <ChevronDownIcon className="h-4 w-4" />
                            </button>
                        ) : null}
                    <div
                        className={`flex min-w-0 w-full max-w-full flex-col overflow-hidden rounded-2xl border-[0.5px] border-[var(--z-input-border)] bg-[var(--z-input)] shadow-[var(--z-shadow-composer)] transition-colors hover:border-[var(--z-input-border-hover)] focus-within:border-[var(--z-input-border-hover)] ${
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
                                    isExpanded ? 'berry-hide-scrollbar max-h-[35%] shrink-0 overflow-y-auto' : ''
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
                                                hasMessages,
                                                running: thinking,
                                                busy: resuming || !attachmentsReady,
                                                compact: isNarrowViewport,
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
                                        aria-activedescendant={activeSuggestionOptionId}
                                        aria-controls={showSuggestionPanel ? suggestionListId : undefined}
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
                                                hasMessages,
                                                running: thinking,
                                                busy: resuming || !attachmentsReady,
                                                compact: isNarrowViewport,
                                            }))}
                                            disabled={controlsDisabled}
                                            className="berry-hide-scrollbar h-full min-h-0 min-w-0 w-full flex-1 resize-none overflow-y-auto bg-transparent text-mobile-input-safe leading-snug text-[var(--app-fg)] placeholder-[var(--app-hint)] focus:outline-none sm:text-base disabled:cursor-not-allowed disabled:opacity-50"
                                        />
                                    </ComposerPrimitive.Input>
                                ) : (
                                    <ComposerPrimitive.Input
                                        ref={textareaRef}
                                        aria-activedescendant={activeSuggestionOptionId}
                                        aria-controls={showSuggestionPanel ? suggestionListId : undefined}
                                        autoFocus={!controlsDisabled && !isTouch}
                                        placeholder={t(resolveComposerPlaceholderKey({
                                            richMentionsEnabled: false,
                                            showContinueHint,
                                            hasMessages,
                                            running: thinking,
                                            busy: resuming || !attachmentsReady,
                                            compact: isNarrowViewport,
                                        }))}
                                        disabled={controlsDisabled}
                                        maxRows={5}
                                        submitOnEnter={false}
                                        cancelOnEscape={false}
                                        onChange={handleChange}
                                        onSelect={handleSelect}
                                        onKeyDown={handleKeyDown}
                                        onPaste={handlePaste}
                                        className="min-w-0 w-full flex-1 resize-none bg-transparent text-mobile-input-safe leading-snug text-[var(--app-fg)] placeholder-[var(--app-hint)] focus:outline-none sm:text-base disabled:cursor-not-allowed disabled:opacity-50"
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

                            <div className="flex min-w-0 items-center gap-1 px-1.5 pb-1.5 pt-0.5" data-testid="composer-toolbar-items" data-pending-schedule={JSON.stringify(pendingSchedule)}>
                                <ComposerAddMenu
                                    open={addMenuOpen}
                                    onOpenChange={handleAddMenuOpenChange}
                                    triggerRef={plusButtonRef}
                                    controlsDisabled={controlsDisabled}
                                    isTouch={isTouch}
                                    hasSchedule={pendingSchedule != null}
                                    hasAttachments={hasAttachments}
                                    attachmentsEnabled={props.attachmentsEnabled !== false}
                                    onAttachFiles={handleAddMenuAttachFiles}
                                    canInsertCommand={canInsertCommand}
                                    onInsertCommand={insertSlashCommand}
                                    onOpenSchedule={() => setSchedulePickerOpen(true)}
                                    hasSessionTasks={Boolean(props.createSessionTask)}
                                    onClearSchedule={onUserClearSchedule}
                                    scratchlistMode={props.scratchlistMode}
                                    onScratchlistToggle={props.onScratchlistToggle}
                                    showTerminal={showTerminalButton}
                                    terminalDisabled={terminalDisabled}
                                    onTerminal={onTerminal}
                                    voiceEnabled={voiceEnabled}
                                    voiceStatus={effectiveVoiceStatus}
                                    onVoiceToggle={effectiveVoiceToggle}
                                    voiceMicMuted={dictationActive ? false : voiceMicMuted}
                                    onVoiceMicToggle={dictationActive ? undefined : onVoiceMicToggle}
                                    dictationEnabled={dictationActive}
                                    expanded={isExpanded}
                                    onExpandedToggle={handleExpandedToggle}
                                    onRequestPrefix={insertTriggerPrefix}
                                    skills={addMenuSources.skills}
                                    files={addMenuSources.files}
                                    sessions={addMenuSources.sessions}
                                    onSelectSuggestion={handleAddMenuSelectSuggestion}
                                />
                                <ModeMenu
                                    open={modeMenuOpen}
                                    onOpenChange={handleModeMenuOpenChange}
                                    triggerRef={modeButtonRef}
                                    controlsDisabled={controlsDisabled}
                                    agentFlavor={agentFlavor}
                                    showPermissionSettings={showPermissionSettings}
                                    permissionMode={permissionMode}
                                    permissionModeOptions={permissionModeOptions}
                                    permissionModes={permissionModes}
                                    onPermissionChange={handlePermissionChange}
                                    showCollaborationSettings={showCollaborationSettings}
                                    collaborationMode={collaborationMode}
                                    collaborationModeOptions={collaborationModeOptions}
                                    onCollaborationChange={handleCollaborationChange}
                                    showCopilotAgentModeSettings={showCopilotAgentModeSettings}
                                    copilotAgentMode={copilotAgentMode}
                                    copilotAgentModeOptions={copilotAgentModeOptions}
                                    onCopilotAgentModeChange={handleCopilotAgentModeChange}
                                />
                                <div className="ml-auto flex min-w-0 items-center gap-1.5">
                                    <ContextUsageButton
                                        open={contextOpen}
                                        onOpenChange={handleContextOpenChange}
                                        triggerRef={contextButtonRef}
                                        api={props.api}
                                        machineId={machineId}
                                        agentFlavor={agentFlavor}
                                        contextSize={contextSize}
                                        contextWindow={contextWindow}
                                        contextCacheRead={contextCacheRead}
                                        contextInputTokens={contextInputTokens}
                                        contextCacheCreation={contextCacheCreation}
                                        contextModel={contextModel}
                                        model={model}
                                    />
                                    <ModelPickerPopover
                                        open={showSettings}
                                        onOpenChange={handleModelPopoverOpenChange}
                                        triggerRef={modelValueButtonRef}
                                        showTrigger={showModelTrigger}
                                        compact={isNarrowViewport}
                                        pending={props.modelChangePending === true}
                                        disabled={modelEffortControlsDisabled}
                                        hasSelectedModel={Boolean(modelValueLabel)}
                                        modelLabel={modelValueLabel ?? null}
                                        effortLabel={effortValueLabel ?? null}
                                        shortcutHint={pickerShortcutHint}
                                        agentFlavor={agentFlavor}
                                        modelOptions={modelOptions}
                                        shownModelOptions={shownModelOptions}
                                        modelFilter={modelFilter}
                                        onModelFilterChange={setModelFilter}
                                        filteringModels={filteringModels}
                                        modelListIsLong={modelListIsLong}
                                        currentModelGateway={currentModelGateway}
                                        foldGatewaysByDefault={foldGatewaysByDefault}
                                        gatewaysClosed={gatewaysClosed}
                                        gatewaysOpened={gatewaysOpened}
                                        unfoldedModelGroups={unfoldedModelGroups}
                                        setUnfoldedModelGroups={setUnfoldedModelGroups}
                                        toggleGateway={toggleGateway}
                                        unreachableGroups={unreachableGroups}
                                        modelListSizes={modelList.sizes}
                                        selectedModelBase={selectedModelBase}
                                        selectedModelVariant={selectedModelVariant}
                                        model={model}
                                        onSelectModel={applyModelSelect}
                                        piModelGroups={piModelGroups}
                                        piSelectedModel={piSelectedModel}
                                        onSelectPiModel={applyPiModelSelect}
                                        cursorVariantDrillDownActive={cursorVariantDrillDownActive}
                                        cursorDrillDownBase={cursorDrillDownBase}
                                        cursorVariantOptions={visibleModelEffortOptions ?? []}
                                        cursorVariantSelectedValue={resolveVisibleModelEffortSelectedValue({
                                            options: visibleModelEffortOptions,
                                            selectedModelVariant,
                                            cursorDrillDownDefaultVariant,
                                            model,
                                        })}
                                        cursorVariantDrillDownDefaultVariant={cursorDrillDownDefaultVariant}
                                        onSelectCursorVariant={applyModelEffort}
                                        onCursorBack={clearCursorDrillDown}
                                        onShowMoreModels={onShowMoreModels}
                                        effort={pickerEffort}
                                        fast={pickerFast}
                                    />
                                    <ComposerSendButton
                                        canSend={canSend}
                                        controlsDisabled={controlsDisabled}
                                        isAborting={isAborting}
                                        abortDisabled={abortDisabled}
                                        voiceStatus={effectiveVoiceStatus}
                                        voiceEnabled={voiceEnabled}
                                        scratchlistMode={props.scratchlistMode}
                                        pendingSchedule={pendingSchedule != null}
                                        dictationActive={dictationActive}
                                        dictationCanDirectSend={dictationCanDirectSend}
                                        onSend={handleSend}
                                        onAbort={handleAbort}
                                        onVoiceToggle={effectiveVoiceToggle}
                                    />
                                </div>
                            </div>
                            {schedulePickerOpen ? (
                                <ScheduleTimePicker
                                    anchorRef={plusButtonRef}
                                    onSchedule={(pending) => {
                                        handleUserSchedule(pending)
                                        setSchedulePickerOpen(false)
                                    }}
                                    onClose={() => setSchedulePickerOpen(false)}
                                    pendingSchedule={pendingSchedule}
                                    tasks={props.createSessionTask ? {
                                        composerDraft: composerText,
                                        createTask: props.createSessionTask,
                                        consumeComposerDraft: (text) => {
                                            if (api.composer().getState().text === text) setComposerText('')
                                        },
                                        drafts: taskDrafts,
                                        onDraftsChange: setTaskDrafts,
                                        permissionMode,
                                        history: props.api && props.sessionId ? { api: props.api, sessionId: props.sessionId } : undefined,
                                    } : undefined}
                                />
                            ) : null}
                        </div>
                    </div>
                    </div>
                </ComposerPrimitive.Root>
            </div>
        </div>
        </ComposerParkingContext.Provider>
    )
}
