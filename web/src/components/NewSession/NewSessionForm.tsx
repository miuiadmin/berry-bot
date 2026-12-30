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

import { useNewSessionActions } from './NewSessionActions'
export function useNewSessionForm(ctx: any) {
    const {
        addRecentPath, addToast, agent, agentAvailability, agentOptions, agyEffortOptions,
        agyModelChoices, agyModelPickedByUserRef, agyModelsState, agySelectedChoice,
        agySelectedModel, availableAgents, checkPathsExists, checkSpawn, chosenModelOutOfReach,
        claudeEffortOptions, claudeImport, claudeModelOptions, claudeModelsState, codexImportError,
        codexImportMachineId, codexImportSessions, codexModelOptions, codexModelsState,
        codexReasoningEffortOptions, codexSupportedReasoningEfforts, collaborationMode,
        copilotAgentMode, copilotModelOptions, copilotModelsState, createInFlightRef,
        cursorBaseSelectValue, cursorEffortSelectValue, cursorImport, cursorModelPickersDisabled,
        cursorModelsState, cursorModelsUnavailable, cursorPicker, cursorSelectedBase,
        cursorVariantOptions, cursorVariantSelectOptions, deferredDirectory,
        deferredDirectoryExists, directory, directoryCreationConfirmed, dshEffortOptions, dshImport,
        dshModelOptions, dshModelsState, dshSelectedModel, duplicateSessionGroups, editedAgentRef,
        editedModelRef, editedPermissionRef, effort, effortOptionsForDefault, effortPickedByUserRef,
        error, getRecentPaths, grokEffortOptions, grokModelOptions, grokModelsState,
        grokPermissionMode, haptic, hubDefaultsPending, hubModelsRef, hubPermissionModeRef,
        isBulkImportingClaudeSessions, isBulkImportingCodexSessions, isBulkImportingCursorSessions,
        isBulkImportingDshSessions, isBulkImportingOpencodeSessions, isBulkImportingPiSessions,
        isClaudeImportDialogOpen, isCodexImportDialogOpen, isCreating, isCursorImportDialogOpen,
        isDirectoryFocused, isDshImportDialogOpen, isDuplicateMergeConfirmOpen, isFormDisabled,
        isImportingClaudeSession, isImportingCodexSession, isImportingCursorSession,
        isImportingDshSession, isImportingOpencodeSession, isImportingPiSession,
        isLoadingCodexImportSessions, isMergingDuplicateSessions, isOpencodeImportDialogOpen,
        isPending, isPiImportDialogOpen, isRestartingCodexDesktop, kimiModelOptions,
        kimiModelsState, legacyYoloBridge, machineId, model, modelReasoningEffort,
        nativePermissionMode, opencodeCatalogPending, opencodeImport, opencodeModelsState,
        opencodeSelectedModel, opencodeVariantOptions, otherSpawns, outsideWorkspaceRoots,
        pathExistence, pendingCursorBaseRef, pendingDuplicateBerrySessionIds,
        pendingDuplicateSessionIds, pendingSpawn, piImport, piModelOptions, piModelsState,
        piSelectedModel, preserveRestoredDraftRef, props, queryClient,
        reasoningEffortPickedByUserRef, recentPaths, refetchSessions, runnerSpawnError,
        selectedAgentAvailable, selectedClaudeImportSessionId, selectedCodexImportSessionId,
        selectedCursorImportSessionId, selectedDshImportSessionId, selectedOpencodeImportSessionId,
        selectedPiImportSessionId, serviceTier, sessionType, sessions, setAgent,
        setAgySelectedModel, setCodexImportError, setCodexImportMachineId, setCodexImportSessions,
        setCollaborationMode, setCopilotAgentMode, setCursorSelectedBase, setDirectory,
        setDirectoryCreationConfirmed, setDshSelectedModel, setDuplicateSessionGroups, setEffort,
        setError, setGrokPermissionMode, setIsBulkImportingClaudeSessions,
        setIsBulkImportingCodexSessions, setIsBulkImportingCursorSessions,
        setIsBulkImportingDshSessions, setIsBulkImportingOpencodeSessions,
        setIsBulkImportingPiSessions, setIsClaudeImportDialogOpen, setIsCodexImportDialogOpen,
        setIsCreating, setIsCursorImportDialogOpen, setIsDirectoryFocused, setIsDshImportDialogOpen,
        setIsDuplicateMergeConfirmOpen, setIsImportingClaudeSession, setIsImportingCodexSession,
        setIsImportingCursorSession, setIsImportingDshSession, setIsImportingOpencodeSession,
        setIsImportingPiSession, setIsLoadingCodexImportSessions, setIsMergingDuplicateSessions,
        setIsOpencodeImportDialogOpen, setIsPiImportDialogOpen, setIsRestartingCodexDesktop,
        setLastUsedMachineId, setMachineId, setModel, setModelReasoningEffort,
        setNativePermissionMode, setOpencodeSelectedModel, setPendingDuplicateBerrySessionIds,
        setPendingDuplicateSessionIds, setSelectedClaudeImportSessionId,
        setSelectedCodexImportSessionId, setSelectedCursorImportSessionId,
        setSelectedDshImportSessionId, setSelectedOpencodeImportSessionId,
        setSelectedPiImportSessionId, setServiceTier, setSessionType, setSuppressSuggestions,
        setWorktreeName, setYoloMode, showCodexFastMode, showCursorVariantPicker, spawnError,
        spawnSession, startNewIntent, storageError, suppressSuggestions, t, trimmedDirectory,
        verifiedPaths, worktreeInputRef, worktreeName, yoloMode, zh
    } = ctx

    const usesNativeSelect = usesNativePermissionSelect(agent)
    const usesSharedPermissionMode = usesSharedPermissionModeState(agent)

    useEffect(() => {
        if (!machineId || preserveRestoredDraftRef.current) {
            return
        }

        const savedLaunch = loadPreferredLaunchSettings(machineId, agent)
        const preferred = resolvePreferredLaunchSettings(
            agent,
            savedLaunch,
            legacyYoloBridge?.agent === agent ? legacyYoloBridge.enabled : null,
            hubPermissionModeRef.current
        )

        const hubModel = hubModelsRef.current?.[agent]?.trim()
        // Explicit saved `auto` is native Default — do not replace with hub model.
        // Absent saved model may still inherit the hub flavor model.
        const nextModel = agent === 'opencode'
            ? 'auto'
            : savedLaunch?.model !== undefined
                ? preferred.model
                : (hubModel || preferred.model)
        setModel(nextModel)
        setCursorSelectedBase(
            preferred.cursorSelectedBase !== 'auto'
                ? preferred.cursorSelectedBase
                : savedLaunch?.cursorSelectedBase !== undefined
                    ? preferred.cursorSelectedBase
                    : (agent === 'cursor' && hubModel ? hubModel : preferred.cursorSelectedBase)
        )
        setEffort(preferred.effort)
        setModelReasoningEffort(preferred.modelReasoningEffort)
        setServiceTier(agent === 'codex' ? preferred.serviceTier ?? 'standard' : 'standard')
        if (usesSharedPermissionMode) {
            setNativePermissionMode(preferred.permissionMode ?? resolvePermissionModeForFlavor('default', agent))
        }
        if (agent === 'grok' && !editedPermissionRef.current) {
            const hubMode = hubPermissionModeRef.current
            if (
                hubMode === 'default'
                || hubMode === 'auto'
                || hubMode === 'plan'
                || hubMode === 'bypassPermissions'
            ) {
                setGrokPermissionMode(hubMode)
            } else if (hubMode && isYoloStylePermissionMode(hubMode)) {
                setGrokPermissionMode('bypassPermissions')
            }
        }
        // Flavor-specific selectors own the spawn model for OpenCode / AGY.
        // Prefer a concrete saved model, else hub, else native Default (null).
        if (agent === 'opencode') {
            if (savedLaunch?.model !== undefined && savedLaunch.model !== 'auto') {
                setOpencodeSelectedModel(savedLaunch.model)
            } else if (savedLaunch?.model === 'auto') {
                setOpencodeSelectedModel(null)
            } else {
                setOpencodeSelectedModel(hubModel || null)
            }
        } else {
            setOpencodeSelectedModel(null)
        }
        agyModelPickedByUserRef.current = false
        if (agent === 'agy') {
            if (savedLaunch?.model !== undefined && savedLaunch.model !== 'auto') {
                setAgySelectedModel(savedLaunch.model)
            } else if (savedLaunch?.model === 'auto') {
                setAgySelectedModel(null)
            } else {
                setAgySelectedModel(hubModel || null)
            }
        } else {
            setAgySelectedModel(null)
        }
        // Validate restored DSH models against the selected machine's catalog.
        setDshSelectedModel(
            agent === 'dsh' && nextModel !== 'auto' ? nextModel : null
        )
    }, [agent, legacyYoloBridge, machineId, usesSharedPermissionMode])

    useEffect(() => {
        if (
            agent !== 'grok'
            || deferredDirectoryExists !== true
            || grokModelsState.isLoading
            || grokModelsState.error
        ) {
            return
        }
        if (
            model !== 'auto'
            && !grokModelsState.availableModels.some((candidate: any) => candidate.modelId === model)
        ) {
            setModel('auto')
        }
        if (
            effort !== 'auto'
            && !grokEffortOptions.some((option: any) => option.value === effort)
        ) {
            setEffort('auto')
        }
    }, [
        agent,
        deferredDirectoryExists,
        effort,
        grokEffortOptions,
        grokModelsState.availableModels,
        grokModelsState.error,
        grokModelsState.isLoading,
        model
    ])
    useEffect(() => {
        if (
            agent === 'copilot'
            && deferredDirectoryExists === true
            && !copilotModelsState.isLoading
            && !copilotModelsState.error
            && model !== 'auto'
            && !copilotModelsState.availableModels.some((candidate: any) => candidate.modelId === model)
        ) {
            setModel('auto')
        }
    }, [
        agent,
        copilotModelsState.availableModels,
        copilotModelsState.error,
        copilotModelsState.isLoading,
        deferredDirectoryExists,
        model
    ])
    useEffect(() => {
        if (
            agent === 'kimi'
            && deferredDirectoryExists === true
            && !kimiModelsState.isLoading
            && !kimiModelsState.error
            && model !== 'auto'
            && !kimiModelsState.availableModels.some((candidate: any) => candidate.modelId === model)
        ) {
            setModel('auto')
        }
    }, [
        agent,
        kimiModelsState.availableModels,
        kimiModelsState.error,
        kimiModelsState.isLoading,
        deferredDirectoryExists,
        model
    ])

    const currentDirectoryExists = trimmedDirectory ? pathExistence[trimmedDirectory] : undefined
    const directoryOutsideWorkspaceRoots = trimmedDirectory
        ? outsideWorkspaceRoots.has(trimmedDirectory)
        : false
    const needsDirectoryCreationWarning = !directoryOutsideWorkspaceRoots
        && sessionType === 'simple'
        && trimmedDirectory !== ''
        && currentDirectoryExists === false
    const missingWorktreeDirectory = !directoryOutsideWorkspaceRoots
        && sessionType === 'worktree'
        && trimmedDirectory !== ''
        && currentDirectoryExists === false
    const directoryStatusMessage = directoryOutsideWorkspaceRoots
        ? t('newSession.directoryOutsideWorkspaceRoots')
        : missingWorktreeDirectory
        ? t('session.directoryMissingWorktree')
        : needsDirectoryCreationWarning
            ? (
                directoryCreationConfirmed
                    ? t('session.directoryMissingSimpleConfirm')
                    : t('session.directoryMissingSimple')
            )
            : null
    const directoryStatusTone = directoryOutsideWorkspaceRoots || missingWorktreeDirectory
        ? 'error'
        : needsDirectoryCreationWarning
            ? 'warning'
            : null
    const createLabel = needsDirectoryCreationWarning && directoryCreationConfirmed
        ? t('session.createAndCreateDirectory')
        : undefined

    useEffect(() => {
        setDirectoryCreationConfirmed(false)
    }, [machineId, sessionType, trimmedDirectory])

    const getSuggestions = useCallback(async (query: string): Promise<Suggestion[]> => {
        const lowered = query.toLowerCase()
        return verifiedPaths
            .filter((path: any) => path.toLowerCase().includes(lowered))
            .slice(0, 8)
            .map((path: any) => ({
                key: path,
                text: path,
                label: path
            }))
    }, [verifiedPaths])

    const activeQuery = (!isDirectoryFocused || suppressSuggestions) ? null : directory

    const [suggestions, selectedIndex, moveUp, moveDown, clearSuggestions] = useActiveSuggestions(
        activeQuery,
        getSuggestions,
        { allowEmptyQuery: true, autoSelectFirst: false }
    )



    const handleArchiveCodexImportSession = useCallback(async (session: CodexLocalSessionSummary) => {
        if (!props.api) return
        const result = await props.api.archiveCodexSession(session.id, codexImportMachineId ?? machineId)
        if (!result.success) {
            throw new Error(result.error)
        }
        setCodexImportSessions((current: any) => current.filter((item: any) => item.id !== session.id))
        if (selectedCodexImportSessionId === session.id) {
            setSelectedCodexImportSessionId(null)
        }
    }, [codexImportMachineId, machineId, props.api, selectedCodexImportSessionId])

    const loadCodexImportSessions = useCallback(async () => {
        if (agent !== 'codex' || !machineId) return
        setIsLoadingCodexImportSessions(true)
        setCodexImportError(null)
        try {
            const result = await props.api.getCodexSessions(trimmedDirectory || null, machineId)
            setCodexImportSessions(result.sessions)
            setCodexImportMachineId(result.machineId ?? machineId)
            setSelectedCodexImportSessionId((current: any) => current && result.sessions.some((session: any) => session.id === current) ? current : null)
        } catch (e) {
            setCodexImportSessions([])
            setCodexImportMachineId(null)
            setSelectedCodexImportSessionId(null)
            setCodexImportError(apiErrorMessage(e, t('codexSync.failed.body')))
        } finally {
            setIsLoadingCodexImportSessions(false)
        }
    }, [agent, machineId, props.api, trimmedDirectory, t])

    // Keep the inline selection consistent with the loaded session list:
    // a refresh that drops or errors clears the stale pick.
    useEffect(() => {
        setSelectedPiImportSessionId((current: any) => current && piImport.sessions.some((session: any) => session.id === current) ? current : null)
    }, [piImport.sessions])

    const formatPiImportError = useCallback((code?: string, message?: string): string => {
        if (code === 'transcript_diverged') return t('piImport.error.diverged')
        if (code === 'already_in_berry') return t('piImport.error.alreadyImported')
        if (code === 'session_active') return t('piImport.error.active')
        return message?.trim() || t('piImport.failed.body')
    }, [t])

    // Keep the inline selection consistent with the loaded session list:
    // a refresh that drops or errors clears the stale pick.
    useEffect(() => {
        setSelectedOpencodeImportSessionId((current: any) => current && opencodeImport.sessions.some((session: any) => session.id === current) ? current : null)
    }, [opencodeImport.sessions])

    useEffect(() => {
        setSelectedDshImportSessionId((current: any) => current && dshImport.sessions.some((session: any) => session.id === current) ? current : null)
    }, [dshImport.sessions])

    // Keep the inline selection consistent with the loaded session list:
    // a refresh that drops or errors clears the stale pick.
    useEffect(() => {
        setSelectedClaudeImportSessionId((current: any) => current && claudeImport.sessions.some((session: any) => session.id === current) ? current : null)
    }, [claudeImport.sessions])

    useEffect(() => {
        setSelectedCursorImportSessionId((current: any) => current && cursorImport.sessions.some((session: any) => session.id === current) ? current : null)
    }, [cursorImport.sessions])

    const formatClaudeImportError = useCallback((code?: string, message?: string): string => {
        if (code === 'transcript_diverged') return t('claudeImport.error.diverged')
        if (code === 'already_in_berry') return t('claudeImport.error.alreadyImported')
        if (code === 'session_active') return t('claudeImport.error.active')
        return message?.trim() || t('claudeImport.failed.body')
    }, [t])

    const formatCursorImportError = useCallback((code?: string, message?: string): string => {
        if (!code) return message?.trim() || t('cursorImport.failed.body')
        const key = `cursorImport.error.${code}` as const
        const localized = t(key)
        if (localized !== key) return localized
        return message?.trim() || t('cursorImport.failed.body')
    }, [t])

    const formatOpencodeImportError = useCallback((code?: string, message?: string): string => {
        if (code === 'transcript_diverged') return t('opencodeSync.error.diverged')
        if (code === 'already_in_berry') return t('opencodeSync.error.alreadyImported')
        if (code === 'session_active') return t('opencodeSync.error.active')
        return message?.trim() || t('opencodeSync.failed.body')
    }, [t])

    const formatDshImportError = useCallback((code?: string, message?: string): string => {
        const detail = message?.trim() || ''
        if (code === 'transcript_diverged') return t('dshSync.error.diverged')
        // The runner reports these per session, with the size or decode reason.
        if (code === 'transcript_too_large') return t('dshSync.error.tooLarge', { detail })
        if (code === 'transcript_unreadable') return t('dshSync.error.unreadable', { detail })
        if (code === 'already_in_berry') return t('dshSync.error.alreadyImported')
        if (code === 'session_active') return t('dshSync.error.active')
        return detail || t('dshSync.failed.body')
    }, [t])

    const normalizeCodexScriptError = useCallback((message: string | null | undefined, fallback: string): string => {
        const raw = (message ?? '').trim()
        if (!raw) return fallback
        if (/执行超时|timed\s*out|timeout/i.test(raw)) return t('codexSync.error.timeout')
        if (/当前会话仍处于活跃状态，请等待会话结束后重试|Active Berry Bot process already has this Codex thread/i.test(raw)) {
            return t('codexSync.error.active')
        }
        if (/未安装\/找不到codex客户端|unable to find codex launcher|找不到.*codex/i.test(raw)) {
            return t('codexSync.restart.failed.notFound')
        }
        return raw
    }, [t])

    const formatCodexImportFailure = useCallback((reason: string): string => {
        if (
            reason === t('codexSync.error.timeout')
            || reason === t('codexSync.error.active')
            || reason === t('codexSync.restart.failed.notFound')
        ) {
            return reason
        }
        return t('codexSync.failed.bodyWithReason', { reason })
    }, [t])

    const handleRestartCodexDesktop = useCallback(async () => {
        setIsRestartingCodexDesktop(true)
        try {
            const status = await props.api.getCodexDesktopStatus()
            if (!status.codexClientAvailable) throw new Error(t('codexSync.restart.failed.notFound'))

            const result = await props.api.restartCodexDesktop()
            if (!result.success) {
                throw new Error(normalizeCodexScriptError(result.error, t('codexSync.restart.failed.body')))
            }
            addToast({
                title: t('codexSync.restart.started.title'),
                body: t('codexSync.restart.started.body'),
                sessionId: '',
                url: ''
            })
        } catch (restartError) {
            addToast({
                title: t('codexSync.restart.failed.title'),
                body: normalizeCodexScriptError(
                    restartError instanceof Error ? restartError.message : null,
                    t('codexSync.restart.failed.body')
                ),
                sessionId: '',
                url: ''
            })
        } finally {
            setIsRestartingCodexDesktop(false)
        }
    }, [addToast, normalizeCodexScriptError, props.api, t])

    const closeDuplicateMergeDialog = useCallback(() => {
        setIsDuplicateMergeConfirmOpen(false)
        setPendingDuplicateSessionIds([])
        setPendingDuplicateBerrySessionIds([])
        setDuplicateSessionGroups([])
    }, [])

    const handleBulkImportCodexSessions = useCallback(async (sessionIds: string[]) => {
        if (isBulkImportingCodexSessions || isLoadingCodexImportSessions) return

        setIsBulkImportingCodexSessions(true)
        try {
            const result = await props.api.syncCodexSession({
                sessionIds,
                cwd: trimmedDirectory || null,
                machineId: codexImportMachineId ?? machineId
            })
            if (!result.success) {
                throw new Error(normalizeCodexScriptError(result.error, t('codexSync.failed.body')))
            }

            markCodexSessionsImported(sessionIds)
            setSelectedCodexImportSessionId((current: any) =>
                clearBatchImportedCodexSelection(current, sessionIds)
            )
            setIsCodexImportDialogOpen(false)
            addToast({
                title: t('codexSync.success.title'),
                body: t('codexSync.success.body', { n: result.syncedCount ?? sessionIds.length }),
                sessionId: '',
                url: ''
            })
            await refetchSessions()

            closeDuplicateMergeDialog()
            setPendingDuplicateBerrySessionIds(result.berrySessionIds ?? [])
            try {
                const duplicateResult = await props.api.getCodexDuplicateSessions({ sessionIds })
                if (!duplicateResult.success) {
                    throw new Error(normalizeCodexScriptError(
                        duplicateResult.error,
                        t('codexSync.duplicates.detect.failed.body')
                    ))
                }
                if (duplicateResult.duplicates.length > 0) {
                    setPendingDuplicateSessionIds(sessionIds)
                    setPendingDuplicateBerrySessionIds(result.berrySessionIds ?? [])
                    setDuplicateSessionGroups(duplicateResult.duplicates)
                    setIsDuplicateMergeConfirmOpen(true)
                }
            } catch (duplicateError) {
                addToast({
                    title: t('codexSync.duplicates.detect.failed.title'),
                    body: normalizeCodexScriptError(
                        duplicateError instanceof Error ? duplicateError.message : null,
                        t('codexSync.duplicates.detect.failed.body')
                    ),
                    sessionId: '',
                    url: ''
                })
            }
        } catch (importError) {
            const reason = normalizeCodexScriptError(
                importError instanceof Error ? importError.message : null,
                t('dialog.error.default')
            )
            addToast({
                title: t('codexSync.failed.title'),
                body: formatCodexImportFailure(reason),
                sessionId: '',
                url: ''
            })
        } finally {
            setIsBulkImportingCodexSessions(false)
        }
    }, [
        addToast,
        closeDuplicateMergeDialog,
        codexImportMachineId,
        formatCodexImportFailure,
        isBulkImportingCodexSessions,
        isLoadingCodexImportSessions,
        machineId,
        normalizeCodexScriptError,
        props.api,
        refetchSessions,
        t,
        trimmedDirectory
    ])

    const handleMergeDuplicateSessions = useCallback(async () => {
        if (isMergingDuplicateSessions || pendingDuplicateSessionIds.length === 0) return

        setIsMergingDuplicateSessions(true)
        try {
            const result = await props.api.mergeCodexDuplicateSessions({ sessionIds: pendingDuplicateSessionIds })
            if (!result.success) {
                throw new Error(normalizeCodexScriptError(result.error, t('codexSync.duplicates.merge.failed.body')))
            }
            addToast({
                title: t('codexSync.duplicates.merge.success.title'),
                body: t('codexSync.duplicates.merge.success.body'),
                sessionId: '',
                url: ''
            })
            const redirectSessionId = resolveCodexImportRedirectSessionId(
                result.merged,
                pendingDuplicateBerrySessionIds
            )
            closeDuplicateMergeDialog()
            await refetchSessions()
            if (redirectSessionId) props.onSuccess(redirectSessionId)
        } catch (mergeError) {
            addToast({
                title: t('codexSync.duplicates.merge.failed.title'),
                body: normalizeCodexScriptError(
                    mergeError instanceof Error ? mergeError.message : null,
                    t('codexSync.duplicates.merge.failed.body')
                ),
                sessionId: '',
                url: ''
            })
            throw mergeError
        } finally {
            setIsMergingDuplicateSessions(false)
        }
    }, [
        addToast,
        closeDuplicateMergeDialog,
        isMergingDuplicateSessions,
        normalizeCodexScriptError,
        pendingDuplicateBerrySessionIds,
        pendingDuplicateSessionIds,
        props.api,
        props.onSuccess,
        refetchSessions,
        t
    ])

    const handleBulkImportPiSessions = useCallback(async (sessionIds: string[]) => {
        if (isBulkImportingPiSessions || piImport.isLoading) return
        setIsBulkImportingPiSessions(true)
        try {
            const result = await props.api.importPiSessions({
                sessionIds,
                cwd: trimmedDirectory || null,
                machineId: piImport.machineId ?? machineId
            })
            const importedCount = result.results.filter((item: any) => item.berrySessionId && !item.error).length
            const failed = result.results.filter((item: any) => item.error)
            if (importedCount > 0) {
                addToast({
                    title: t('piImport.success.title'),
                    body: t('piImport.success.body', { n: importedCount }),
                    sessionId: '',
                    url: ''
                })
                await refetchSessions()
                await piImport.refresh()
            }
            if (failed.length > 0) {
                const first = failed[0]!.error!
                addToast({
                    title: t('piImport.failed.title'),
                    body: t('piImport.failed.partial', {
                        failed: failed.length,
                        reason: formatPiImportError(first.code, first.message)
                    }),
                    sessionId: '',
                    url: ''
                })
                return
            }
            setIsPiImportDialogOpen(false)
            setSelectedPiImportSessionId(null)
        } catch (importError) {
            addToast({
                title: t('piImport.failed.title'),
                body: apiErrorMessage(importError, t('piImport.failed.body')),
                sessionId: '',
                url: ''
            })
        } finally {
            setIsBulkImportingPiSessions(false)
        }
    }, [
        addToast,
        formatPiImportError,
        isBulkImportingPiSessions,
        machineId,
        piImport.isLoading,
        piImport.machineId,
        piImport.refresh,
        props.api,
        refetchSessions,
        t,
        trimmedDirectory
    ])

    const handleBulkImportOpencodeSessions = useCallback(async (sessionIds: string[]) => {
        if (isBulkImportingOpencodeSessions || opencodeImport.isLoading) return
        setIsBulkImportingOpencodeSessions(true)
        try {
            const result = await props.api.importOpencodeSessions({
                sessionIds,
                cwd: trimmedDirectory || null,
                machineId: opencodeImport.machineId ?? machineId
            })
            const importedCount = result.results.filter((item: any) => item.berrySessionId && !item.error && (item.action === 'created' || (item.appended ?? 0) > 0)).length
            const failed = result.results.filter((item: any) => item.error)
            if (importedCount > 0) {
                addToast({
                    title: t('opencodeSync.success.title'),
                    body: t('opencodeSync.success.body', { n: importedCount }),
                    sessionId: '',
                    url: ''
                })
                await refetchSessions()
                await opencodeImport.refresh()
            }
            if (failed.length > 0) {
                const first = failed[0]!.error!
                addToast({
                    title: t('opencodeSync.failed.title'),
                    body: t('opencodeSync.failed.partial', {
                        failed: failed.length,
                        reason: formatOpencodeImportError(first.code, first.message)
                    }),
                    sessionId: '',
                    url: ''
                })
                return
            }
            setIsOpencodeImportDialogOpen(false)
            setSelectedOpencodeImportSessionId(null)
        } catch (importError) {
            addToast({
                title: t('opencodeSync.failed.title'),
                body: apiErrorMessage(importError, t('opencodeSync.failed.body')),
                sessionId: '',
                url: ''
            })
        } finally {
            setIsBulkImportingOpencodeSessions(false)
        }
    }, [
        addToast,
        formatOpencodeImportError,
        isBulkImportingOpencodeSessions,
        machineId,
        opencodeImport.isLoading,
        opencodeImport.machineId,
        opencodeImport.refresh,
        props.api,
        refetchSessions,
        t,
        trimmedDirectory
    ])

    const handleBulkImportDshSessions = useCallback(async (sessionIds: string[]) => {
        if (isBulkImportingDshSessions || dshImport.isLoading) return
        setIsBulkImportingDshSessions(true)
        try {
            const result = await props.api.importDshSessions({
                sessionIds,
                cwd: trimmedDirectory || null,
                machineId: dshImport.machineId ?? machineId
            })
            const importedCount = result.results.filter((item: any) => item.berrySessionId && !item.error && (item.action === 'created' || (item.appended ?? 0) > 0)).length
            const failed = result.results.filter((item: any) => item.error)
            if (importedCount > 0) {
                addToast({
                    title: t('dshSync.success.title'),
                    body: t('dshSync.success.body', { n: importedCount }),
                    sessionId: '',
                    url: ''
                })
                await refetchSessions()
                await dshImport.refresh()
            }
            if (failed.length > 0) {
                const first = failed[0]!.error!
                addToast({
                    title: t('dshSync.failed.title'),
                    body: t('dshSync.failed.partial', {
                        failed: failed.length,
                        reason: formatDshImportError(first.code, first.message)
                    }),
                    sessionId: '',
                    url: ''
                })
                return
            }
            setIsDshImportDialogOpen(false)
            setSelectedDshImportSessionId(null)
        } catch (importError) {
            addToast({
                title: t('dshSync.failed.title'),
                body: apiErrorMessage(importError, t('dshSync.failed.body')),
                sessionId: '',
                url: ''
            })
        } finally {
            setIsBulkImportingDshSessions(false)
        }
    }, [
        addToast,
        dshImport.isLoading,
        dshImport.machineId,
        dshImport.refresh,
        formatDshImportError,
        isBulkImportingDshSessions,
        machineId,
        props.api,
        refetchSessions,
        t,
        trimmedDirectory
    ])

    const handleBulkImportClaudeSessions = useCallback(async (sessionIds: string[]) => {
        if (isBulkImportingClaudeSessions || claudeImport.isLoading) return
        setIsBulkImportingClaudeSessions(true)
        try {
            const result = await props.api.importClaudeSessions({
                sessionIds,
                cwd: trimmedDirectory || null,
                machineId: claudeImport.machineId ?? machineId
            })
            const importedCount = result.results.filter((item: any) => item.berrySessionId && !item.error && (item.action === 'created' || (item.appended ?? 0) > 0)).length
            const failed = result.results.filter((item: any) => item.error)
            if (importedCount > 0) {
                addToast({
                    title: t('claudeImport.success.title'),
                    body: t('claudeImport.success.body', { n: importedCount }),
                    sessionId: '',
                    url: ''
                })
                await refetchSessions()
                await claudeImport.refresh()
            }
            if (failed.length > 0) {
                const first = failed[0]!.error!
                addToast({
                    title: t('claudeImport.failed.title'),
                    body: t('claudeImport.failed.partial', {
                        failed: failed.length,
                        reason: formatClaudeImportError(first.code, first.message)
                    }),
                    sessionId: '',
                    url: ''
                })
                return
            }
            setIsClaudeImportDialogOpen(false)
            setSelectedClaudeImportSessionId(null)
        } catch (importError) {
            addToast({
                title: t('claudeImport.failed.title'),
                body: apiErrorMessage(importError, t('claudeImport.failed.body')),
                sessionId: '',
                url: ''
            })
        } finally {
            setIsBulkImportingClaudeSessions(false)
        }
    }, [
        addToast,
        claudeImport.isLoading,
        claudeImport.machineId,
        claudeImport.refresh,
        formatClaudeImportError,
        isBulkImportingClaudeSessions,
        machineId,
        props.api,
        refetchSessions,
        t,
        trimmedDirectory
    ])

    return useNewSessionActions({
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
    })
}
