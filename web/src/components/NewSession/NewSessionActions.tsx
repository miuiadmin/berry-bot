import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import { apiErrorMessage } from '@/api/client'
import type { CodexDuplicateSessionGroup, CodexLocalSessionSummary, Machine, OpencodeLocalSessionSummary, PiLocalSessionSummary } from '@/types/api'
import { highestClaudeEffort, highestEffortLevel } from '@berry/protocol'
import { CREATABLE_AGENT_FLAVORS, getYoloToggleMigrationMode, usesNativePermissionSelect, usesSharedPermissionModeState, usesSessionModelReasoningEffort, getAgyModelChoices, splitAgyModelSelection, getClaudeEffortLevelsForModel, resolveClaudeEffortForModel, parseDshModelValue } from '@berry/protocol'
import type { AgentAvailabilityEntry, CodexCollaborationMode, PermissionModeOf, Flavors, PermissionMode, CopilotAgentMode } from '@berry/protocol'
import { codexModelAdvertisesFastTier } from '@/components/AssistantChat/codexFastMode'
import { usePlatform } from '@/hooks/usePlatform'
import { useMachinePathsExists } from '@/hooks/useMachinePathsExists'
import type { PendingSpawn } from '@/api/spawnRecovery'
import { useSpawnSession } from '@/hooks/mutations/useSpawnSession'
import { useCodexModels } from '@/hooks/queries/useCodexModels'
import { useCursorModelsForMachine } from '@/hooks/queries/useCursorModelsForMachine'
import { useAgyModels } from '@/hooks/queries/useAgyModels'
import { useClaudeModels } from '@/hooks/queries/useClaudeModels'
import { getClaudeLaunchModelOptions } from '@/components/AssistantChat/modelOptions'
import { formatModelUnavailableReason, modelSwitchRefusalMessage } from '@/lib/modelCatalogLabels'
import { getClaudeComposerEffortOptions } from '@/components/AssistantChat/claudeEffortOptions'
import { useDshModelsForMachine } from '@/hooks/queries/useDshModels'
import { useOpencodeModelsForCwd } from '@/hooks/queries/useOpencodeModelsForCwd'
import { useOpencodeModelVariants } from '@/hooks/queries/useOpencodeModelVariants'
import { useGrokModelsForCwd } from '@/hooks/queries/useGrokModelsForCwd'
import { useCopilotModelsForCwd } from '@/hooks/queries/useCopilotModelsForCwd'
import { useKimiModelsForCwd } from '@/hooks/queries/useKimiModelsForCwd'
import { usePiModelsForMachine } from '@/hooks/queries/usePiModelsForMachine'
import { useAgentAvailability } from '@/hooks/queries/useAgentAvailability'
import { useSessions } from '@/hooks/queries/useSessions'
import { useActiveSuggestions, type Suggestion } from '@/hooks/useActiveSuggestions'
import { useDirectorySuggestions } from '@/hooks/useDirectorySuggestions'
import { useRecentPaths } from '@/hooks/useRecentPaths'
import { useTranslation } from '@/lib/use-translation'
import { queryKeys } from '@/lib/query-keys'
import { getCodexModelReasoningEfforts } from '@/lib/codexModelCapabilities'
import {
    buildNewSessionCursorModelCatalog,
    buildNewSessionCursorPickerState,
    isCursorEffortWireAllowed,
    resolveCursorBaseFromWire,
    resolveNewSessionCursorBaseSelectValue,
    resolveNewSessionCursorEffortSelectValue,
    resolveWireIdForBaseChange,
    shouldShowCursorModelsUnavailable
} from './newSessionCursorModels'
import { buildCursorEffortPickerOptions, resolveCursorVariantOptions } from '@/lib/cursorModelOptions'
import {
    clearNewSessionFormDraft,
    loadNewSessionFormDraft,
    newSessionDraftMatchesMachine,
    saveNewSessionFormDraft,
    shouldRestoreNewSessionFormDraft
} from './newSessionFormDraft'
import { isOpencodeReasoningEffortValid } from './types'
import type { AgentType, LaunchEffort, CodexReasoningEffort, NewSessionServiceTier, SessionType } from './types'
import { ActionButtons } from './ActionButtons'
import { AgentSelector } from './AgentSelector'
import { CollaborationModeSelector } from './CollaborationModeSelector'
import { CodexImportActions } from './CodexImportActions'
import { PiImportActions } from './PiImportActions'
import { OpencodeImportActions } from './OpencodeImportActions'
import { DshImportActions } from './DshImportActions'
import { ClaudeImportActions } from './ClaudeImportActions'
import { CursorImportActions } from './CursorImportActions'
import { clearBatchImportedCodexSelection, resolveCodexImportRedirectSessionId } from './codexImportMerge'
import { AgyModelSelector } from './AgyModelSelector'
import { DirectorySection } from './DirectorySection'
import { CopilotAgentModeSelector } from './CopilotAgentModeSelector'
import { FastModeSelector } from './FastModeSelector'
import { MachineSelector } from './MachineSelector'
import { ModelSelector } from './ModelSelector'
import { OpencodeModelSelector } from './OpencodeModelSelector'
import { EffortField } from './EffortField'
import { shouldEnableOpencodeModelDiscovery } from './opencodeModelsGate'
import { buildGrokEffortOptions, buildGrokModelOptions, shouldEnableGrokModelDiscovery } from './grokModels'
import { buildKimiModelOptions, shouldEnableKimiModelDiscovery } from './grokModels'
import { groupModelsByProvider } from '@/components/AssistantChat/piModelGroups'
import { isThinkingLevelSupported } from '@/components/AssistantChat/piThinkingLevelOptions'
import {
    loadPreferredAgent,
    loadPreferredLaunchSettings,
    loadPreferredYoloMode,
    hasSavedPreferredYoloMode,
    resolvePreferredLaunchSettings,
    savePreferredAgent,
    savePreferredLaunchSettings,
    savePreferredYoloMode,
    seedNewSessionFromPeerSpawnDefaults,
    isYoloStylePermissionMode,
} from './preferences'
import { resolvePermissionModeForFlavor } from '@berry/protocol/peerSpawnDefaults'
import { SessionTypeSelector } from './SessionTypeSelector'
import { PermissionField } from './PermissionField'
import { CodexSessionSyncDialog } from '@/components/CodexSessionSyncDialog'
import { PiSessionImportDialog } from '@/components/PiSessionImportDialog'
import { OpencodeSessionImportDialog } from '@/components/OpencodeSessionImportDialog'
import { DshSessionImportDialog } from '@/components/DshSessionImportDialog'
import { ClaudeSessionImportDialog } from '@/components/ClaudeSessionImportDialog'
import { CursorSessionImportDialog } from '@/components/CursorSessionImportDialog'
import { useLocalSessionImport } from '@/hooks/useLocalSessionImport'
import type { LocalSessionImportApi, LocalSessionListItem } from '@/lib/localSessionImport'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { formatRunnerSpawnError } from '../../utils/formatRunnerSpawnError'
import { markCodexSessionsImported } from '@/lib/codexImportedSessions'
import { useToast } from '@/lib/toast-context'
import { getHighestThinkingLevel } from '@/components/AssistantChat/piThinkingLevelOptions'




import { useNewSessionView } from './NewSessionView'


export function useNewSessionActions(ctx: any) {
    const {
        addRecentPath, addToast, agent, agentAvailability, agentOptions, agyEffortOptions,
        agyModelChoices, agyModelPickedByUserRef, agyModelsState, agySelectedChoice,
        agySelectedModel, availableAgents, checkPathsExists, checkSpawn, chosenModelOutOfReach,
        claudeEffortOptions, claudeImport, claudeModelOptions, claudeModelsState, clearSuggestions,
        closeDuplicateMergeDialog, codexImportError, codexImportMachineId, codexImportSessions,
        codexModelOptions, codexModelsState, codexReasoningEffortOptions,
        codexSupportedReasoningEfforts, collaborationMode, copilotAgentMode, copilotModelOptions,
        copilotModelsState, createInFlightRef, createLabel, cursorBaseSelectValue,
        cursorEffortSelectValue, cursorImport, cursorModelPickersDisabled, cursorModelsState,
        cursorModelsUnavailable, cursorPicker, cursorSelectedBase, cursorVariantOptions,
        cursorVariantSelectOptions, deferredDirectory, deferredDirectoryExists, directory,
        directoryCreationConfirmed, directoryOutsideWorkspaceRoots, directoryStatusMessage,
        directoryStatusTone, dshEffortOptions, dshImport, dshModelOptions, dshModelsState,
        dshSelectedModel, duplicateSessionGroups, editedAgentRef, editedModelRef,
        editedPermissionRef, effort, effortOptionsForDefault, effortPickedByUserRef, error,
        formatClaudeImportError, formatCursorImportError, formatDshImportError,
        formatOpencodeImportError, formatPiImportError, getRecentPaths, grokEffortOptions,
        grokModelOptions, grokModelsState, grokPermissionMode, handleArchiveCodexImportSession,
        handleBulkImportClaudeSessions, handleBulkImportCodexSessions, handleBulkImportDshSessions,
        handleBulkImportOpencodeSessions, handleBulkImportPiSessions, handleMergeDuplicateSessions,
        handleRestartCodexDesktop, haptic, hubDefaultsPending, isBulkImportingClaudeSessions,
        isBulkImportingCodexSessions, isBulkImportingCursorSessions, isBulkImportingDshSessions,
        isBulkImportingOpencodeSessions, isBulkImportingPiSessions, isClaudeImportDialogOpen,
        isCodexImportDialogOpen, isCreating, isCursorImportDialogOpen, isDshImportDialogOpen,
        isDuplicateMergeConfirmOpen, isFormDisabled, isImportingClaudeSession,
        isImportingCodexSession, isImportingCursorSession, isImportingDshSession,
        isImportingOpencodeSession, isImportingPiSession, isLoadingCodexImportSessions,
        isMergingDuplicateSessions, isOpencodeImportDialogOpen, isPending, isPiImportDialogOpen,
        isRestartingCodexDesktop, kimiModelOptions, kimiModelsState, loadCodexImportSessions,
        machineId, missingWorktreeDirectory, model, modelReasoningEffort, moveDown, moveUp,
        nativePermissionMode, opencodeCatalogPending, opencodeImport, opencodeModelsState,
        opencodeSelectedModel, opencodeVariantOptions, otherSpawns, outsideWorkspaceRoots,
        pendingCursorBaseRef, pendingSpawn, piImport, piModelOptions, piModelsState,
        piSelectedModel, preserveRestoredDraftRef, props, queryClient,
        reasoningEffortPickedByUserRef, recentPaths, refetchSessions, runnerSpawnError,
        selectedAgentAvailable, selectedClaudeImportSessionId, selectedCodexImportSessionId,
        selectedCursorImportSessionId, selectedDshImportSessionId, selectedIndex,
        selectedOpencodeImportSessionId, selectedPiImportSessionId, serviceTier, sessionType,
        sessions, setAgent, setAgySelectedModel, setCodexImportMachineId, setCodexImportSessions,
        setCollaborationMode, setCopilotAgentMode, setCursorSelectedBase, setDirectory,
        setDirectoryCreationConfirmed, setDshSelectedModel, setEffort, setError,
        setGrokPermissionMode, setIsBulkImportingCursorSessions, setIsClaudeImportDialogOpen,
        setIsCodexImportDialogOpen, setIsCreating, setIsCursorImportDialogOpen,
        setIsDirectoryFocused, setIsDshImportDialogOpen, setIsImportingClaudeSession,
        setIsImportingCodexSession, setIsImportingCursorSession, setIsImportingDshSession,
        setIsImportingOpencodeSession, setIsImportingPiSession, setIsOpencodeImportDialogOpen,
        setIsPiImportDialogOpen, setLastUsedMachineId, setMachineId, setModel,
        setModelReasoningEffort, setNativePermissionMode, setOpencodeSelectedModel,
        setSelectedClaudeImportSessionId, setSelectedCodexImportSessionId,
        setSelectedCursorImportSessionId, setSelectedDshImportSessionId,
        setSelectedOpencodeImportSessionId, setSelectedPiImportSessionId, setServiceTier,
        setSessionType, setSuppressSuggestions, setWorktreeName, setYoloMode, showCodexFastMode,
        showCursorVariantPicker, spawnError, spawnSession, startNewIntent, storageError,
        suggestions, t, trimmedDirectory, usesNativeSelect, usesSharedPermissionMode,
        worktreeInputRef, worktreeName, yoloMode, zh
    } = ctx

    const handleBulkImportCursorSessions = useCallback(async (sessionIds: string[]) => {
        if (isBulkImportingCursorSessions || cursorImport.isLoading) return
        setIsBulkImportingCursorSessions(true)
        try {
            const result = await props.api.importCursorSessions({
                sessionIds,
                cwd: trimmedDirectory || null,
                machineId: cursorImport.machineId ?? machineId
            })
            const importedCount = result.results.filter((item: any) => item.berrySessionId && !item.error && item.action === 'created').length
            const failed = result.results.filter((item: any) => item.error)
            if (importedCount > 0) {
                addToast({
                    title: t('cursorImport.success.title'),
                    body: t('cursorImport.success.body', { n: importedCount }),
                    sessionId: '',
                    url: ''
                })
                await refetchSessions()
                await cursorImport.refresh()
            }
            if (failed.length > 0) {
                const first = failed[0]!.error!
                addToast({
                    title: t('cursorImport.failed.title'),
                    body: t('cursorImport.failed.partial', {
                        failed: failed.length,
                        reason: formatCursorImportError(first.code, first.message)
                    }),
                    sessionId: '',
                    url: ''
                })
                return
            }
            setIsCursorImportDialogOpen(false)
            setSelectedCursorImportSessionId(null)
        } catch (importError) {
            addToast({
                title: t('cursorImport.failed.title'),
                body: apiErrorMessage(importError, t('cursorImport.failed.body')),
                sessionId: '',
                url: ''
            })
        } finally {
            setIsBulkImportingCursorSessions(false)
        }
    }, [
        addToast,
        cursorImport.isLoading,
        cursorImport.machineId,
        cursorImport.refresh,
        formatCursorImportError,
        isBulkImportingCursorSessions,
        machineId,
        props.api,
        refetchSessions,
        t,
        trimmedDirectory
    ])

    const selectedCodexImportSession = useMemo(
        () => codexImportSessions.find((session: any) => session.id === selectedCodexImportSessionId) ?? null,
        [codexImportSessions, selectedCodexImportSessionId]
    )
    const selectedPiImportSession = useMemo(
        () => piImport.sessions.find((session: any) => session.id === selectedPiImportSessionId) ?? null,
        [piImport.sessions, selectedPiImportSessionId]
    )
    const selectedOpencodeImportSession = useMemo(
        () => opencodeImport.sessions.find((session: any) => session.id === selectedOpencodeImportSessionId) ?? null,
        [opencodeImport.sessions, selectedOpencodeImportSessionId]
    )
    const selectedDshImportSession = useMemo(
        () => dshImport.sessions.find((session: any) => session.id === selectedDshImportSessionId) ?? null,
        [dshImport.sessions, selectedDshImportSessionId]
    )
    const selectedClaudeImportSession = useMemo(
        () => claudeImport.sessions.find((session: any) => session.id === selectedClaudeImportSessionId) ?? null,
        [claudeImport.sessions, selectedClaudeImportSessionId]
    )
    const selectedCursorImportSession = useMemo(
        () => cursorImport.sessions.find((session: any) => session.id === selectedCursorImportSessionId) ?? null,
        [cursorImport.sessions, selectedCursorImportSessionId]
    )
    // Pi history import reopens the native session as-is; the launch-only
    // model/effort controls would silently not apply, so hide them.
    const showPiLaunchConfig = agent !== 'pi' || !selectedPiImportSession

    const handleAgentChange = useCallback((newAgent: AgentType) => {
        preserveRestoredDraftRef.current = false
        editedAgentRef.current = true
        setAgent(newAgent)
    }, [])

    const handleMachineChange = useCallback((newMachineId: string) => {
        preserveRestoredDraftRef.current = false
        setMachineId(newMachineId)
        setModel('auto')
        setCursorSelectedBase('auto')
        setSelectedCodexImportSessionId(null)
        setCodexImportSessions([])
        setCodexImportMachineId(null)
        setSelectedPiImportSessionId(null)
        setSelectedOpencodeImportSessionId(null)
        setSelectedClaudeImportSessionId(null)
        const paths = getRecentPaths(newMachineId)
        if (paths[0]) {
            setDirectory(paths[0])
        } else {
            setDirectory('')
        }
    }, [getRecentPaths])

    const handleCursorBaseChange = useCallback((baseKey: string) => {
        editedModelRef.current = true
        if (baseKey === 'auto') {
            pendingCursorBaseRef.current = null
            setCursorSelectedBase('auto')
            setModel('auto')
            return
        }
        setCursorSelectedBase(baseKey)
        if (cursorModelsState.isLoading || cursorPicker.catalog.variantsByBase.size === 0) {
            pendingCursorBaseRef.current = baseKey
            return
        }
        pendingCursorBaseRef.current = null
        setModel(resolveWireIdForBaseChange(baseKey, cursorPicker.catalog, model) ?? 'auto')
    }, [cursorModelsState.isLoading, cursorPicker.catalog, model])

    const handleCursorEffortChange = useCallback((wireId: string) => {
        if (wireId === 'auto') {
            setModel('auto')
            return
        }
        const baseKey = cursorSelectedBase !== 'auto'
            ? cursorSelectedBase
            : cursorPicker.baseKey
        if (baseKey && !isCursorEffortWireAllowed(wireId, cursorPicker.catalog, baseKey)) {
            return
        }
        setModel(wireId)
    }, [cursorPicker.catalog, cursorPicker.baseKey, cursorSelectedBase])

    const handleChooseFolderClick = useCallback(() => {
        if (!props.onChooseFolder) {
            return
        }
        saveNewSessionFormDraft({
            agent,
            model: agent === 'agy'
                ? (agySelectedModel ?? 'auto')
                : agent === 'dsh'
                    ? (dshSelectedModel ?? 'auto')
                    : agent === 'opencode'
                    ? (opencodeSelectedModel ?? 'auto')
                    : model,
            cursorSelectedBase,
            machineId,
            effort,
            modelReasoningEffort,
            serviceTier,
            collaborationMode,
            copilotAgentMode,
            yoloMode,
            nativePermissionMode,
            grokPermissionMode,
            sessionType,
            worktreeName
        })
        props.onChooseFolder({ machineId, directory: trimmedDirectory })
    }, [
        props.onChooseFolder,
        agent,
        model,
        opencodeSelectedModel,
        agySelectedModel,
        dshSelectedModel,
        cursorSelectedBase,
        machineId,
        effort,
        modelReasoningEffort,
        serviceTier,
        collaborationMode,
        copilotAgentMode,
        yoloMode,
        nativePermissionMode,
        grokPermissionMode,
        sessionType,
        worktreeName,
        trimmedDirectory
    ])

    const handleSelectCodexImportSession = useCallback((session: CodexLocalSessionSummary) => {
        setSelectedCodexImportSessionId(session.id)
        if (session.cwd?.trim()) {
            setDirectory(session.cwd.trim())
        }
    }, [])

    const handleSelectPiImportSession = useCallback((session: LocalSessionListItem) => {
        setSelectedPiImportSessionId(session.id)
        if (session.cwd?.trim()) setDirectory(session.cwd.trim())
    }, [])

    const handleSelectOpencodeImportSession = useCallback((session: LocalSessionListItem) => {
        setSelectedOpencodeImportSessionId(session.id)
        if (session.cwd?.trim()) setDirectory(session.cwd.trim())
    }, [])

    const handleSelectDshImportSession = useCallback((session: LocalSessionListItem) => {
        setSelectedDshImportSessionId(session.id)
        if (session.cwd?.trim()) setDirectory(session.cwd.trim())
    }, [])

    const handleSelectClaudeImportSession = useCallback((session: LocalSessionListItem) => {
        setSelectedClaudeImportSessionId(session.id)
        if (session.cwd?.trim()) setDirectory(session.cwd.trim())
    }, [])

    const handleSelectCursorImportSession = useCallback((session: LocalSessionListItem) => {
        setSelectedCursorImportSessionId(session.id)
        if (session.cwd?.trim()) setDirectory(session.cwd.trim())
    }, [])

    const handlePathClick = useCallback((path: string) => {
        setDirectory(path)
    }, [])

    const handleSuggestionSelect = useCallback((index: number) => {
        const suggestion = suggestions[index]
        if (suggestion) {
            setDirectory(suggestion.text)
            clearSuggestions()
            setSuppressSuggestions(true)
        }
    }, [suggestions, clearSuggestions])

    const handleDirectoryChange = useCallback((value: string) => {
        setSuppressSuggestions(false)
        setDirectory(value)
    }, [])

    const handleDirectoryFocus = useCallback(() => {
        setSuppressSuggestions(false)
        setIsDirectoryFocused(true)
    }, [])

    const handleDirectoryBlur = useCallback(() => {
        setIsDirectoryFocused(false)
    }, [])

    const handleDirectoryKeyDown = useCallback((event: ReactKeyboardEvent<HTMLInputElement>) => {
        if (suggestions.length === 0) return

        if (event.key === 'ArrowUp') {
            event.preventDefault()
            moveUp()
        }

        if (event.key === 'ArrowDown') {
            event.preventDefault()
            moveDown()
        }

        if (event.key === 'Enter' || event.key === 'Tab') {
            if (selectedIndex >= 0) {
                event.preventDefault()
                handleSuggestionSelect(selectedIndex)
            }
        }

        if (event.key === 'Escape') {
            clearSuggestions()
        }
    }, [suggestions, selectedIndex, moveUp, moveDown, clearSuggestions, handleSuggestionSelect])

    async function handleCheckSpawn(original: PendingSpawn) {
        if (createInFlightRef.current) return
        createInFlightRef.current = true
        setError(null)
        try {
            const result = await checkSpawn(original)
            // The restored form may describe another device or directory. Never
            // persist those choices as settings for the recovered session.
            if (result.type === 'success') props.onSuccess(result.sessionId, original.shareTransferId ?? null)
            else setError(result.message)
        } catch (e) {
            setError(apiErrorMessage(e, 'Session creation result unknown'))
        } finally {
            createInFlightRef.current = false
        }
    }

    async function handleCreate() {
        if (pendingSpawn || storageError || !machineId || !trimmedDirectory || createInFlightRef.current) return
        if (hubDefaultsPending) return

        createInFlightRef.current = true
        setIsCreating(true)
        setError(null)
        try {
            if (!selectedAgentAvailable) {
                haptic.notification('error')
                setError(t('newSession.agentUnavailable'))
                return
            }
            const existsResult = await checkPathsExists([trimmedDirectory])
            if (existsResult.outsideWorkspaceRoots?.includes(trimmedDirectory)) {
                haptic.notification('error')
                setError(t('newSession.directoryOutsideWorkspaceRoots'))
                return
            }
            const directoryExists = existsResult.exists[trimmedDirectory]

            if (sessionType === 'worktree' && directoryExists === false) {
                haptic.notification('error')
                setError(t('session.directoryMissingWorktree'))
                return
            }

            if (sessionType === 'simple' && directoryExists === false && !directoryCreationConfirmed) {
                setDirectoryCreationConfirmed(true)
                return
            }

            if (
                agent === 'cursor'
                && cursorPicker.mode === 'dual'
                && cursorBaseSelectValue !== 'auto'
                && cursorVariantOptions.length > 1
                && !cursorVariantOptions.some((option: any) => option.value === model)
            ) {
                haptic.notification('error')
                setError(t('newSession.model.selectVariant'))
                return
            }

            const resolvedModel = agent === 'opencode'
                ? (opencodeSelectedModel ?? undefined)
                : agent === 'agy'
                    ? (agySelectedModel ?? undefined)
                    : agent === 'dsh'
                        ? (dshSelectedModel ?? undefined)
                        : agent === 'cursor'
                        ? (model === 'auto' || !model ? 'auto' : model)
                        : (model !== 'auto' ? model : undefined)
            // 没选过档位就按最高档创建（不是「不传」）：忘了选不该等于悄悄关掉思考。
            const fallbackEffort = agent === 'claude'
                ? highestClaudeEffort(getClaudeEffortLevelsForModel(model === 'auto' ? null : model, claudeModelsState.availableModels)) ?? undefined
                : agent === 'pi'
                    ? (piSelectedModel && piSelectedModel.reasoning !== false
                        ? getHighestThinkingLevel(piSelectedModel.thinkingLevelMap) ?? undefined
                        : undefined)
                    : highestEffortLevel(effortOptionsForDefault.map((option: any) => option.value)) ?? undefined
            const resolvedEffort = (agent === 'claude' || agent === 'grok' || agent === 'pi'
                || (agent === 'agy' && agySelectedModel !== null
                    && (!agySelectedChoice || agySelectedChoice.supportedEfforts.some((level: any) => level === effort)))) && effort !== 'auto'
                ? effort
                : fallbackEffort
            const resolvedModelReasoningEffort = usesSessionModelReasoningEffort(agent) && modelReasoningEffort !== 'default'
                ? modelReasoningEffort
                : (agent === 'dsh' && modelReasoningEffort !== 'default' && dshEffortOptions?.some((option: any) => option.value === modelReasoningEffort)
                    ? modelReasoningEffort
                    : highestEffortLevel(
                        agent === 'codex'
                            ? codexSupportedReasoningEfforts
                            : agent === 'dsh'
                                ? dshEffortOptions?.map((option: any) => option.value) ?? null
                                : null
                    ) ?? undefined)
            const preferredLaunchSettings = {
                model: agent === 'agy'
                    ? (agySelectedModel ?? 'auto')
                    : agent === 'dsh'
                        ? (dshSelectedModel ?? 'auto')
                        : agent === 'opencode'
                        ? (opencodeSelectedModel ?? 'auto')
                        : model,
                cursorSelectedBase,
                effort,
                modelReasoningEffort,
                ...(agent === 'codex' && showCodexFastMode ? { serviceTier } : {}),
                ...(usesSharedPermissionMode ? { permissionMode: nativePermissionMode } : {})
            }
            const resolvedServiceTier = agent === 'codex' && showCodexFastMode
                ? serviceTier
                : undefined
            const resolvedCollaborationMode = agent === 'codex' && collaborationMode !== 'default'
                ? collaborationMode
                : undefined

            if (agent === 'codex' && selectedCodexImportSession) {
                setIsImportingCodexSession(true)
                const result = await props.api.syncCodexSession({
                    sessionIds: [selectedCodexImportSession.id],
                    cwd: selectedCodexImportSession.cwd ?? trimmedDirectory,
                    machineId: codexImportMachineId ?? machineId,
                    model: resolvedModel ?? null,
                    modelReasoningEffort: resolvedModelReasoningEffort ?? null,
                    serviceTier: resolvedServiceTier,
                    collaborationMode: resolvedCollaborationMode ?? 'default',
                    yolo: nativePermissionMode === 'yolo'
                })
                if (result.success) {
                    const importedSessionId = result.berrySessionIds?.[0]
                    if (!importedSessionId) {
                        throw new Error('Imported session id missing')
                    }
                    // 中文注释：Codex transcript 导入只会创建 Berry Bot 记录，不会自动启动 agent。
                    // 这里立刻 resume，避免进入会话页时先看到离线，等首条消息才触发启动。
                    const resumedSessionId = await props.api.resumeSession(
                        importedSessionId,
                        nativePermissionMode !== 'default'
                            ? { permissionMode: nativePermissionMode }
                            : undefined
                    )
                    haptic.notification('success')
                    markCodexSessionsImported([selectedCodexImportSession.id])
                    savePreferredLaunchSettings(machineId, agent, preferredLaunchSettings)
                    clearNewSessionFormDraft()
                    setLastUsedMachineId(machineId)
                    addRecentPath(machineId, trimmedDirectory)
                    props.onSuccess(resumedSessionId)
                    return
                }
                setIsImportingCodexSession(false)
                haptic.notification('error')
                setError(result.error || result.message || t('codexSync.failed.body'))
                return
            }

            if (agent === 'pi' && selectedPiImportSession) {
                setIsImportingPiSession(true)
                const result = await props.api.importPiSessions({
                    sessionIds: [selectedPiImportSession.id],
                    cwd: selectedPiImportSession.cwd ?? trimmedDirectory,
                    machineId: piImport.machineId ?? machineId
                })
                const imported = result.results.find((item: any) => item.piSessionId === selectedPiImportSession.id)
                if (imported?.error) {
                    setIsImportingPiSession(false)
                    haptic.notification('error')
                    setError(formatPiImportError(imported.error.code, imported.error.message))
                    return
                }
                if (!imported?.berrySessionId) throw new Error(result.error || t('piImport.failed.body'))
                const reopened = await props.api.reopenSession(imported.berrySessionId)
                haptic.notification('success')
                savePreferredLaunchSettings(machineId, agent, preferredLaunchSettings)
                clearNewSessionFormDraft()
                setLastUsedMachineId(machineId)
                addRecentPath(machineId, trimmedDirectory)
                props.onSuccess(reopened.sessionId)
                return
            }

            if (agent === 'dsh' && selectedDshImportSession) {
                setIsImportingDshSession(true)
                const result = await props.api.importDshSessions({
                    sessionIds: [selectedDshImportSession.id],
                    cwd: selectedDshImportSession.cwd ?? trimmedDirectory,
                    machineId: dshImport.machineId ?? machineId,
                    model: resolvedModel ?? null,
                    // Only name the effort when one was picked: an unset
                    // level must stay unset (the session adopts the level
                    // the agent runs with when it starts).
                    ...(resolvedModelReasoningEffort ? { modelReasoningEffort: resolvedModelReasoningEffort } : {}),
                    permissionMode: nativePermissionMode
                })
                const imported = result.results.find((item: any) => item.dshSessionId === selectedDshImportSession.id)
                if (imported?.error) {
                    setIsImportingDshSession(false)
                    haptic.notification('error')
                    setError(formatDshImportError(imported.error.code, imported.error.message))
                    return
                }
                if (!imported?.berrySessionId) throw new Error(result.error || t('dshSync.failed.body'))
                const reopened = await props.api.reopenSession(imported.berrySessionId)
                haptic.notification('success')
                savePreferredLaunchSettings(machineId, agent, preferredLaunchSettings)
                clearNewSessionFormDraft()
                setLastUsedMachineId(machineId)
                addRecentPath(machineId, trimmedDirectory)
                props.onSuccess(reopened.sessionId)
                return
            }

            if (agent === 'opencode' && selectedOpencodeImportSession) {
                setIsImportingOpencodeSession(true)
                const result = await props.api.importOpencodeSessions({
                    sessionIds: [selectedOpencodeImportSession.id],
                    cwd: selectedOpencodeImportSession.cwd ?? trimmedDirectory,
                    machineId: opencodeImport.machineId ?? machineId,
                    model: resolvedModel ?? null,
                    modelReasoningEffort: resolvedModelReasoningEffort ?? null,
                    permissionMode: nativePermissionMode
                })
                const imported = result.results.find((item: any) => item.opencodeSessionId === selectedOpencodeImportSession.id)
                if (imported?.error) {
                    setIsImportingOpencodeSession(false)
                    haptic.notification('error')
                    setError(formatOpencodeImportError(imported.error.code, imported.error.message))
                    return
                }
                if (!imported?.berrySessionId) throw new Error(result.error || t('opencodeSync.failed.body'))
                const reopened = await props.api.reopenSession(imported.berrySessionId)
                haptic.notification('success')
                savePreferredLaunchSettings(machineId, agent, preferredLaunchSettings)
                clearNewSessionFormDraft()
                setLastUsedMachineId(machineId)
                addRecentPath(machineId, trimmedDirectory)
                props.onSuccess(reopened.sessionId)
                return
            }

            if (agent === 'claude' && selectedClaudeImportSession) {
                setIsImportingClaudeSession(true)
                // The reopen launches with the persisted session config, so the
                // form's selections go through the import first.
                const result = await props.api.importClaudeSessions({
                    sessionIds: [selectedClaudeImportSession.id],
                    cwd: selectedClaudeImportSession.cwd ?? trimmedDirectory,
                    machineId: claudeImport.machineId ?? machineId,
                    model: resolvedModel ?? null,
                    effort: resolvedEffort ?? null,
                    permissionMode: nativePermissionMode
                })
                const imported = result.results.find((item: any) => item.claudeSessionId === selectedClaudeImportSession.id)
                if (imported?.error) {
                    setIsImportingClaudeSession(false)
                    haptic.notification('error')
                    setError(formatClaudeImportError(imported.error.code, imported.error.message))
                    return
                }
                if (!imported?.berrySessionId) throw new Error(result.error || t('claudeImport.failed.body'))
                const reopened = await props.api.reopenSession(imported.berrySessionId)
                haptic.notification('success')
                savePreferredLaunchSettings(machineId, agent, preferredLaunchSettings)
                clearNewSessionFormDraft()
                setLastUsedMachineId(machineId)
                addRecentPath(machineId, trimmedDirectory)
                props.onSuccess(reopened.sessionId)
                return
            }

            if (agent === 'cursor' && selectedCursorImportSession) {
                setIsImportingCursorSession(true)
                const result = await props.api.importCursorSessions({
                    sessionIds: [selectedCursorImportSession.id],
                    cwd: selectedCursorImportSession.cwd ?? trimmedDirectory,
                    machineId: cursorImport.machineId ?? machineId
                })
                const imported = result.results.find((item: any) => item.cursorSessionId === selectedCursorImportSession.id)
                if (imported?.error) {
                    setIsImportingCursorSession(false)
                    haptic.notification('error')
                    setError(formatCursorImportError(imported.error.code, imported.error.message))
                    return
                }
                if (!imported?.berrySessionId) throw new Error(result.error || t('cursorImport.failed.body'))
                const reopened = await props.api.reopenSession(imported.berrySessionId)
                haptic.notification('success')
                savePreferredLaunchSettings(machineId, agent, preferredLaunchSettings)
                clearNewSessionFormDraft()
                setLastUsedMachineId(machineId)
                addRecentPath(machineId, trimmedDirectory)
                props.onSuccess(reopened.sessionId)
                return
            }

            const result = await spawnSession({
                machineId,
                directory: trimmedDirectory,
                agent,
                model: resolvedModel,
                effort: resolvedEffort,
                modelReasoningEffort: resolvedModelReasoningEffort,
                yolo: usesNativeSelect ? undefined : yoloMode,
                permissionMode: agent === 'grok'
                    ? grokPermissionMode
                    : usesSharedPermissionMode
                        ? nativePermissionMode
                        : undefined,
                sessionType,
                worktreeName: sessionType === 'worktree' ? (worktreeName.trim() || undefined) : undefined,
                serviceTier: resolvedServiceTier,
                collaborationMode: resolvedCollaborationMode,
                copilotAgentMode: agent === 'copilot' ? copilotAgentMode : undefined,
            })


            if (result.type === 'success') {
                haptic.notification('success')
                savePreferredLaunchSettings(machineId, agent, preferredLaunchSettings)
                clearNewSessionFormDraft()
                setLastUsedMachineId(machineId)
                addRecentPath(machineId, trimmedDirectory)
                props.onSuccess(result.sessionId)
                return
            }

            haptic.notification('error')
            setError(result.message)
        } catch (e) {
            setIsImportingCodexSession(false)
            setIsImportingPiSession(false)
            setIsImportingOpencodeSession(false)
            setIsImportingClaudeSession(false)
            setIsImportingDshSession(false)
            setIsImportingCursorSession(false)
            haptic.notification('error')
            // A model the machine cannot use now: the hub names why (the machine holding the gateway's key is away, its Berry Bot is too old, …).
            // The form drew its list before that was so; read the list again, so the row says it.
            const refusal = modelSwitchRefusalMessage(t, e)
            if (refusal !== null) {
                void queryClient.invalidateQueries({ queryKey: agent === 'dsh' ? queryKeys.machineDshModels(machineId) : queryKeys.machineClaudeModels(machineId) })
            }
            setError(refusal ?? apiErrorMessage(e, 'Failed to create session'))
        } finally {
            createInFlightRef.current = false
            setIsCreating(false)
        }
    }

    const isLaunchPreferenceValidationPending =
        (agent === 'codex'
            && (model !== 'auto' || modelReasoningEffort !== 'default')
            && codexModelsState.isLoading)
        || (agent === 'agy'
            && agySelectedModel !== null
            && agyModelsState.isLoading)
        || (agent === 'dsh'
            && dshSelectedModel !== null
            && dshModelsState.isLoading)
        || (agent === 'cursor'
            && (model !== 'auto' || cursorSelectedBase !== 'auto')
            && cursorModelsState.isLoading)
        || (agent === 'grok'
            && deferredDirectory !== ''
            && (model !== 'auto' || effort !== 'auto')
            && (
                deferredDirectoryExists === undefined
                || (deferredDirectoryExists === true && grokModelsState.isLoading)
            ))
        || (agent === 'opencode'
            && deferredDirectory !== ''
            && opencodeSelectedModel !== null
            && (
                deferredDirectoryExists === undefined
                || (deferredDirectoryExists === true && opencodeModelsState.isLoading)
            ))
        || (opencodeCatalogPending && modelReasoningEffort !== 'default')
        || (agent === 'copilot'
            && model !== 'auto'
            && (
                deferredDirectoryExists === undefined
                || (deferredDirectoryExists === true && copilotModelsState.isLoading)
            ))
        || (agent === 'kimi'
            && deferredDirectory !== ''
            && model !== 'auto'
            && (
                deferredDirectoryExists === undefined
                || (deferredDirectoryExists === true && kimiModelsState.isLoading)
            ))
        || (agent === 'pi'
            && model !== 'auto'
            && piModelsState.isLoading)
    const fastModeSelectionPending = agent === 'codex'
        && serviceTier === 'fast'
        && codexModelsState.isLoading
    const canCreate = Boolean(
        machineId
        && trimmedDirectory
        && !isFormDisabled
        && !missingWorktreeDirectory
        && !directoryOutsideWorkspaceRoots
        && !agentAvailability.isLoading
        && !agentAvailability.error
        && selectedAgentAvailable
        && !isLaunchPreferenceValidationPending
        && !fastModeSelectionPending
        && !hubDefaultsPending
        && chosenModelOutOfReach === undefined
    )

    return useNewSessionView({
        agent, agentAvailability, agentOptions, agyEffortOptions, agyModelChoices,
        agyModelPickedByUserRef, agyModelsState, agySelectedModel, availableAgents, canCreate,
        chosenModelOutOfReach, claudeEffortOptions, claudeImport, claudeModelOptions,
        closeDuplicateMergeDialog, codexImportError, codexImportSessions, codexModelOptions,
        codexModelsState, codexReasoningEffortOptions, collaborationMode, copilotAgentMode,
        copilotModelOptions, copilotModelsState, createLabel, cursorBaseSelectValue,
        cursorEffortSelectValue, cursorImport, cursorModelPickersDisabled, cursorModelsState,
        cursorModelsUnavailable, cursorPicker, cursorVariantSelectOptions, deferredDirectory,
        directory, directoryStatusMessage, directoryStatusTone, dshEffortOptions, dshImport,
        dshModelOptions, dshModelsState, dshSelectedModel, duplicateSessionGroups, editedModelRef,
        editedPermissionRef, effort, effortPickedByUserRef, error, grokEffortOptions,
        grokModelOptions, grokModelsState, grokPermissionMode, handleAgentChange,
        handleArchiveCodexImportSession, handleBulkImportClaudeSessions,
        handleBulkImportCodexSessions, handleBulkImportCursorSessions, handleBulkImportDshSessions,
        handleBulkImportOpencodeSessions, handleBulkImportPiSessions, handleCheckSpawn,
        handleChooseFolderClick, handleCreate, handleCursorBaseChange, handleCursorEffortChange,
        handleDirectoryBlur, handleDirectoryChange, handleDirectoryFocus, handleDirectoryKeyDown,
        handleMachineChange, handleMergeDuplicateSessions, handlePathClick,
        handleRestartCodexDesktop, handleSelectClaudeImportSession, handleSelectCodexImportSession,
        handleSelectCursorImportSession, handleSelectDshImportSession,
        handleSelectOpencodeImportSession, handleSelectPiImportSession, handleSuggestionSelect,
        isBulkImportingClaudeSessions, isBulkImportingCodexSessions, isBulkImportingCursorSessions,
        isBulkImportingDshSessions, isBulkImportingOpencodeSessions, isBulkImportingPiSessions,
        isClaudeImportDialogOpen, isCodexImportDialogOpen, isCreating, isCursorImportDialogOpen,
        isDshImportDialogOpen, isDuplicateMergeConfirmOpen, isFormDisabled,
        isImportingClaudeSession, isImportingCodexSession, isImportingCursorSession,
        isImportingDshSession, isImportingOpencodeSession, isImportingPiSession,
        isLoadingCodexImportSessions, isMergingDuplicateSessions, isOpencodeImportDialogOpen,
        isPending, isPiImportDialogOpen, isRestartingCodexDesktop, kimiModelOptions,
        kimiModelsState, loadCodexImportSessions, machineId, model, modelReasoningEffort,
        nativePermissionMode, opencodeImport, opencodeModelsState, opencodeSelectedModel,
        opencodeVariantOptions, otherSpawns, pendingSpawn, piImport, piModelOptions, piModelsState,
        piSelectedModel, props, reasoningEffortPickedByUserRef, recentPaths, runnerSpawnError,
        selectedClaudeImportSession, selectedClaudeImportSessionId, selectedCodexImportSession,
        selectedCodexImportSessionId, selectedCursorImportSession, selectedCursorImportSessionId,
        selectedDshImportSession, selectedDshImportSessionId, selectedIndex,
        selectedOpencodeImportSession, selectedOpencodeImportSessionId, selectedPiImportSession,
        selectedPiImportSessionId, serviceTier, sessionType, sessions, setAgySelectedModel,
        setCollaborationMode, setCopilotAgentMode, setCursorSelectedBase, setDshSelectedModel,
        setEffort, setError, setGrokPermissionMode, setIsClaudeImportDialogOpen,
        setIsCodexImportDialogOpen, setIsCursorImportDialogOpen, setIsDshImportDialogOpen,
        setIsOpencodeImportDialogOpen, setIsPiImportDialogOpen, setModel, setModelReasoningEffort,
        setNativePermissionMode, setOpencodeSelectedModel, setSelectedClaudeImportSessionId,
        setSelectedCodexImportSessionId, setSelectedCursorImportSessionId,
        setSelectedDshImportSessionId, setSelectedOpencodeImportSessionId,
        setSelectedPiImportSessionId, setServiceTier, setSessionType, setWorktreeName, setYoloMode,
        showCodexFastMode, showCursorVariantPicker, showPiLaunchConfig, spawnError, startNewIntent,
        storageError, suggestions, t, trimmedDirectory, worktreeInputRef, worktreeName, yoloMode, zh
    })
}
