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





export function useNewSessionView(ctx: any) {
    const {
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
    } = ctx

    return (
        <div className="flex flex-col divide-y divide-[var(--app-divider)] [&>div]:pr-[10px] lg:[&>div]:pr-3">
            {storageError ? (
                <div role="alert" className="p-3 text-sm text-red-600">
                    {zh ? '读取新建记录失败，请检查浏览器存储。' : 'Cannot read session creation history. Check browser storage.'}
                </div>
            ) : pendingSpawn && !isCreating ? (
                <div role="status" className="space-y-2 p-3 text-sm">
                    <p>{zh ? '上次新建结果尚未确认。请先核验，另起新建可能会重复启动。' : 'Previous creation unconfirmed. Check first; starting another session may launch a duplicate.'}</p>
                    <p className="break-all">{pendingSpawn.machineId} · {pendingSpawn.requestId}</p>
                    <button type="button" className="mr-4 underline" disabled={isPending} onClick={() => handleCheckSpawn(pendingSpawn)}>
                        {zh ? '核验原结果' : 'Check original result'}
                    </button>
                    <button type="button" className="underline" disabled={isPending} onClick={() => {
                        try {
                            startNewIntent(pendingSpawn)
                            setError(null)
                        } catch (e) {
                            setError(apiErrorMessage(e, 'Session record unavailable'))
                        }
                    }}>
                        {zh ? '放弃核验，另起新建' : 'Stop checking and prepare a new session'}
                    </button>
                </div>
            ) : null}
            {!isCreating && otherSpawns.map((original: any) => (
                <div key={original.requestId} className="space-y-2 p-3 text-sm">
                    <p>{zh ? '其他未确认的新建记录（核验仅打开原会话）' : 'Other unconfirmed creation (opens only the original session)'}</p>
                    <p className="break-all">{original.machineId} · {original.requestId}</p>
                    <button type="button" className="underline" disabled={isPending} onClick={() => handleCheckSpawn(original)}>
                        {zh ? '核验原结果' : 'Check original result'}
                    </button>
                </div>
            ))}
            <MachineSelector
                machines={props.machines}
                machineId={machineId}
                isLoading={props.isLoading}
                isDisabled={isFormDisabled}
                onChange={handleMachineChange}
            />
            {runnerSpawnError ? (
                <div className="px-3 py-2 text-xs text-red-600">
                    Runner last spawn error: {runnerSpawnError}
                </div>
            ) : null}
            <DirectorySection
                directory={directory}
                suggestions={suggestions}
                selectedIndex={selectedIndex}
                isDisabled={isFormDisabled}
                recentPaths={recentPaths}
                statusMessage={directoryStatusMessage}
                statusTone={directoryStatusTone}
                onDirectoryChange={handleDirectoryChange}
                onDirectoryFocus={handleDirectoryFocus}
                onDirectoryBlur={handleDirectoryBlur}
                onDirectoryKeyDown={handleDirectoryKeyDown}
                onSuggestionSelect={handleSuggestionSelect}
                onPathClick={handlePathClick}
                onChooseFolder={props.onChooseFolder ? handleChooseFolderClick : undefined}
            />
            <SessionTypeSelector
                sessionType={sessionType}
                worktreeName={worktreeName}
                worktreeInputRef={worktreeInputRef}
                isDisabled={isFormDisabled}
                onSessionTypeChange={setSessionType}
                onWorktreeNameChange={setWorktreeName}
            />
            <AgentSelector
                agent={agent}
                agents={agentOptions}
                isDisabled={isFormDisabled || agentAvailability.isLoading || Boolean(agentAvailability.error)}
                onAgentChange={handleAgentChange}
            />
            {agentAvailability.isLoading ? (
                <div className="px-3 py-2 text-xs text-[var(--app-hint)]">
                    {t('newSession.agentAvailabilityLoading')}
                </div>
            ) : agentAvailability.error ? (
                <div className="flex items-center justify-between gap-3 px-3 py-2 text-xs text-red-600">
                    <span>
                        {agentAvailability.upgradeRequired
                            ? t('newSession.runnerUpgradeRequired')
                            : t('newSession.agentAvailabilityFailed')}
                    </span>
                    <button type="button" className="underline" onClick={agentAvailability.refetch}>
                        {t('button.retry')}
                    </button>
                </div>
            ) : machineId && availableAgents.length === 0 ? (
                <div className="px-3 py-2 text-xs text-red-600">
                    {t('newSession.noAvailableAgents')}
                </div>
            ) : null}
            {agent === 'codex' ? (
                <CodexImportActions
                    selectedSession={selectedCodexImportSession}
                    isLoading={isLoadingCodexImportSessions}
                    isDisabled={isFormDisabled}
                    error={codexImportError}
                    onChooseHistory={() => {
                        setIsCodexImportDialogOpen(true)
                        void loadCodexImportSessions()
                    }}
                    onClear={() => setSelectedCodexImportSessionId(null)}
                />
            ) : null}
            {agent === 'pi' ? (
                <PiImportActions
                    selectedSession={selectedPiImportSession}
                    isLoading={piImport.isLoading}
                    isDisabled={isFormDisabled}
                    error={piImport.error}
                    onChooseHistory={() => {
                        setIsPiImportDialogOpen(true)
                        void piImport.refresh()
                    }}
                    onClear={() => setSelectedPiImportSessionId(null)}
                />
            ) : null}
            {agent === 'opencode' ? (
                <OpencodeImportActions
                    selectedSession={selectedOpencodeImportSession}
                    isLoading={opencodeImport.isLoading}
                    isDisabled={isFormDisabled}
                    error={opencodeImport.error}
                    onChooseHistory={() => {
                        setIsOpencodeImportDialogOpen(true)
                        void opencodeImport.refresh()
                    }}
                    onClear={() => setSelectedOpencodeImportSessionId(null)}
                />
            ) : null}
            {agent === 'dsh' ? (
                <DshImportActions
                    selectedSession={selectedDshImportSession}
                    isLoading={dshImport.isLoading}
                    isDisabled={isFormDisabled}
                    error={dshImport.error}
                    onChooseHistory={() => {
                        setIsDshImportDialogOpen(true)
                        void dshImport.refresh()
                    }}
                    onClear={() => setSelectedDshImportSessionId(null)}
                />
            ) : null}
            {agent === 'claude' ? (
                <ClaudeImportActions
                    selectedSession={selectedClaudeImportSession}
                    isLoading={claudeImport.isLoading}
                    isDisabled={isFormDisabled}
                    error={claudeImport.error}
                    onChooseHistory={() => {
                        setIsClaudeImportDialogOpen(true)
                        void claudeImport.refresh()
                    }}
                    onClear={() => setSelectedClaudeImportSessionId(null)}
                />
            ) : null}
            {agent === 'cursor' ? (
                <CursorImportActions
                    selectedSession={selectedCursorImportSession}
                    isLoading={cursorImport.isLoading}
                    isDisabled={isFormDisabled}
                    error={cursorImport.error}
                    onChooseHistory={() => {
                        setIsCursorImportDialogOpen(true)
                        void cursorImport.refresh()
                    }}
                    onClear={() => setSelectedCursorImportSessionId(null)}
                />
            ) : null}
            {agent === 'dsh' ? (
                <ModelSelector
                    agent={agent}
                    model={dshSelectedModel ?? 'auto'}
                    options={dshModelOptions}
                    isDisabled={isFormDisabled}
                    isLoading={dshModelsState.isLoading}
                    error={chosenModelOutOfReach
                        ? t('newSession.model.outOfReach', { reason: chosenModelOutOfReach })
                        : dshModelsState.error
                            ? `${t('newSession.model.loadFailed')}: ${dshModelsState.error}`
                            : null}
                    onModelChange={(value) => {
                        editedModelRef.current = true
                        setDshSelectedModel(value === 'auto' ? null : value)
                    }}
                />
            ) : agent === 'agy' ? (
                <AgyModelSelector
                    machineId={machineId}
                    isLoading={agyModelsState.isLoading}
                    error={agyModelsState.error}
                    warning={agyModelsState.warning}
                    isFetching={agyModelsState.isFetching}
                    availableModels={agyModelChoices}
                    selectedModel={agySelectedModel}
                    onModelChange={(modelId) => {
                        editedModelRef.current = true
                        agyModelPickedByUserRef.current = modelId !== null
                        setAgySelectedModel(modelId)
                        const levels = agyModelChoices.find((choice: any) => choice.modelId === modelId)?.supportedEfforts ?? []
                        if (!levels.some((level: any) => level === effort)) setEffort('auto')
                    }}
                    onRetry={agyModelsState.refetch}
                />
            ) : agent === 'opencode' ? (
                <OpencodeModelSelector
                    cwd={deferredDirectory}
                    machineId={machineId}
                    isLoading={opencodeModelsState.isLoading}
                    error={opencodeModelsState.error}
                    availableModels={opencodeModelsState.availableModels}
                    currentModelId={opencodeModelsState.currentModelId}
                    selectedModel={opencodeSelectedModel}
                    onModelChange={(modelId) => {
                        editedModelRef.current = true
                        setOpencodeSelectedModel(modelId)
                    }}
                    onRetry={opencodeModelsState.refetch}
                />
            ) : (
                agent === 'cursor' ? (
                    <>
                        <ModelSelector
                            agent={agent}
                            model={cursorPicker.mode === 'dual' ? cursorBaseSelectValue : model}
                            options={cursorPicker.modelOptions}
                            isDisabled={cursorModelPickersDisabled}
                            isLoading={cursorModelsState.isLoading}
                            error={cursorModelsState.error
                                ? `${t('newSession.model.loadFailed')}: ${cursorModelsState.error}`
                                : null}
                            onModelChange={(value) => {
                                if (cursorPicker.mode === 'dual') {
                                    handleCursorBaseChange(value)
                                    return
                                }
                                editedModelRef.current = true
                                setModel(value)
                                setCursorSelectedBase(
                                    value === 'auto' ? 'auto' : resolveCursorBaseFromWire(value, cursorPicker.catalog)
                                )
                            }}
                        />
                        {showCursorVariantPicker ? (
                            <ModelSelector
                                agent={agent}
                                model={cursorEffortSelectValue}
                                label={t('misc.variant')}
                                options={cursorVariantSelectOptions}
                                isDisabled={cursorModelPickersDisabled}
                                isLoading={cursorModelsState.isLoading}
                                onModelChange={handleCursorEffortChange}
                            />
                        ) : null}
                        {cursorModelsUnavailable ? (
                            <div className="px-3 pb-3 text-xs text-[var(--app-hint)]">
                                {t('newSession.model.cursorUnavailable')}
                            </div>
                        ) : null}
                    </>
                ) : (
                    <ModelSelector
                        agent={agent}
                        model={model}
                        options={
                            agent === 'codex'
                                ? codexModelOptions
                                : agent === 'grok'
                                    ? grokModelOptions
                                    : agent === 'copilot'
                                        ? copilotModelOptions
                                        : agent === 'kimi'
                                            ? kimiModelOptions
                                            : agent === 'pi'
                                                ? (showPiLaunchConfig ? piModelOptions : undefined)
                                        : claudeModelOptions
                        }
                        isDisabled={
                            isFormDisabled
                            || (agent === 'codex' && Boolean(codexModelsState.error))
                            || (agent === 'grok' && Boolean(grokModelsState.error))
                            || (agent === 'copilot' && Boolean(copilotModelsState.error))
                            || (agent === 'kimi' && Boolean(kimiModelsState.error))
                            || (agent === 'pi' && Boolean(piModelsState.error))
                        }
                        isLoading={(agent === 'codex' && codexModelsState.isLoading)
                            || (agent === 'grok' && grokModelsState.isLoading)
                            || (agent === 'copilot' && copilotModelsState.isLoading)
                            || (agent === 'kimi' && kimiModelsState.isLoading)
                            || (agent === 'pi' && piModelsState.isLoading)}
                        error={chosenModelOutOfReach
                            ? t('newSession.model.outOfReach', { reason: chosenModelOutOfReach })
                            : agent === 'codex' && codexModelsState.error
                            ? `${t('newSession.model.loadFailed')}: ${codexModelsState.error}`
                            : agent === 'grok' && grokModelsState.error
                                ? `${t('newSession.model.loadFailed')}: ${grokModelsState.error}`
                                : agent === 'copilot' && copilotModelsState.error
                                    ? `${t('newSession.model.loadFailed')}: ${copilotModelsState.error}`
                                    : agent === 'kimi' && kimiModelsState.error
                                        ? `${t('newSession.model.loadFailed')}: ${kimiModelsState.error}`
                                        : agent === 'pi' && piModelsState.error
                                            ? `${t('newSession.model.loadFailed')}: ${piModelsState.error}`
                                    : null}
                        onModelChange={(value) => {
                            editedModelRef.current = true
                            setModel(value)
                        }}
                    />
                )
            )}
            {showPiLaunchConfig ? (
                <EffortField
                    agent={agent}
                    effort={effort}
                    onEffortChange={(value) => {
                        effortPickedByUserRef.current = true
                        setEffort(value)
                    }}
                    reasoningEffort={modelReasoningEffort}
                    onReasoningEffortChange={(value) => {
                        reasoningEffortPickedByUserRef.current = true
                        setModelReasoningEffort(value)
                    }}
                    isDisabled={isFormDisabled || (agent === 'codex' && codexModelsState.isLoading)}
                    grokOptions={agent === 'grok' ? grokEffortOptions : undefined}
                    agyOptions={agyEffortOptions}
                    claudeOptions={claudeEffortOptions}
                    codexReasoningOptions={agent === 'codex' ? codexReasoningEffortOptions : undefined}
                    dshOptions={agent === 'dsh' ? dshEffortOptions : undefined}
                    opencodeVariantOptions={agent === 'opencode' ? opencodeVariantOptions : undefined}
                    piSelectedModel={agent === 'pi' ? piSelectedModel : null}
                />
            ) : null}
            <PermissionField
                agent={agent}
                nativeValue={agent === 'grok' ? grokPermissionMode : nativePermissionMode}
                yoloMode={yoloMode}
                autoPermissionModeSupported={agent === 'grok' ? grokModelsState.autoPermissionModeSupported : null}
                isDisabled={isFormDisabled}
                onNativeChange={(mode) => {
                    editedPermissionRef.current = true
                    if (agent === 'grok') {
                        setGrokPermissionMode(mode as PermissionModeOf<typeof Flavors.grok>)
                    } else {
                        setNativePermissionMode(mode)
                    }
                }}
                onYoloToggle={(value) => {
                    editedPermissionRef.current = true
                    setYoloMode(value)
                    savePreferredYoloMode(value)
                }}
            />
            <CollaborationModeSelector
                agent={agent}
                value={collaborationMode}
                isDisabled={isFormDisabled}
                onChange={setCollaborationMode}
            />
            <CopilotAgentModeSelector
                agent={agent}
                value={copilotAgentMode}
                isDisabled={isFormDisabled}
                onChange={setCopilotAgentMode}
            />
            <FastModeSelector
                visible={showCodexFastMode}
                value={serviceTier}
                isDisabled={isFormDisabled}
                onChange={setServiceTier}
            />

            {(error ?? spawnError) ? (
                <div className="px-3 py-2 text-sm text-red-600">
                    {error ?? spawnError}
                </div>
            ) : null}

            <ActionButtons
isPending={isCreating || isPending || isImportingCodexSession || isImportingPiSession || isImportingOpencodeSession || isImportingClaudeSession || isImportingDshSession || isImportingCursorSession}
                canCreate={canCreate && !pendingSpawn && !storageError}
                isDisabled={isFormDisabled}
                createLabel={createLabel}
                onCancel={props.onCancel}
                onCreate={handleCreate}
            />
            <CodexSessionSyncDialog
                isOpen={isCodexImportDialogOpen}
                onClose={() => setIsCodexImportDialogOpen(false)}
                sessions={codexImportSessions}
                currentCodexSessionId={selectedCodexImportSessionId}
                currentWorkDirectory={trimmedDirectory}
                selectionMode="multiple"
                onConfirm={async (sessionIds) => {
                    if (sessionIds.length === 1) {
                        const session = codexImportSessions.find((candidate: any) => candidate.id === sessionIds[0])
                        if (session) {
                            handleSelectCodexImportSession(session)
                            setIsCodexImportDialogOpen(false)
                        }
                        return
                    }
                    await handleBulkImportCodexSessions(sessionIds)
                }}
                onRestartCodexDesktop={handleRestartCodexDesktop}
                onArchiveSession={handleArchiveCodexImportSession}
                isPending={isBulkImportingCodexSessions}
                isRestartingCodexDesktop={isRestartingCodexDesktop}
                isLoading={isLoadingCodexImportSessions}
            />
            <PiSessionImportDialog
                isOpen={isPiImportDialogOpen}
                onClose={() => setIsPiImportDialogOpen(false)}
                sessions={piImport.sessions}
                currentSessionId={selectedPiImportSessionId}
                currentWorkDirectory={trimmedDirectory}
                onConfirm={async (sessionIds) => {
                    if (sessionIds.length === 1) {
                        const session = piImport.sessions.find((candidate: any) => candidate.id === sessionIds[0])
                        if (session) {
                            handleSelectPiImportSession(session)
                            setIsPiImportDialogOpen(false)
                        }
                        return
                    }
                    await handleBulkImportPiSessions(sessionIds)
                }}
                isPending={isBulkImportingPiSessions}
                isLoading={piImport.isLoading}
            />
            <OpencodeSessionImportDialog
                isOpen={isOpencodeImportDialogOpen}
                onClose={() => setIsOpencodeImportDialogOpen(false)}
                sessions={opencodeImport.sessions}
                currentSessionId={selectedOpencodeImportSessionId}
                currentWorkDirectory={trimmedDirectory}
                onConfirm={async (sessionIds) => {
                    if (sessionIds.length === 1) {
                        const session = opencodeImport.sessions.find((candidate: any) => candidate.id === sessionIds[0])
                        if (session) {
                            handleSelectOpencodeImportSession(session)
                            setIsOpencodeImportDialogOpen(false)
                        }
                        return
                    }
                    await handleBulkImportOpencodeSessions(sessionIds)
                }}
                isPending={isBulkImportingOpencodeSessions}
                isLoading={opencodeImport.isLoading}
            />
            <DshSessionImportDialog
                isOpen={isDshImportDialogOpen}
                onClose={() => setIsDshImportDialogOpen(false)}
                sessions={dshImport.sessions}
                currentSessionId={selectedDshImportSessionId}
                currentWorkDirectory={trimmedDirectory}
                onConfirm={async (sessionIds) => {
                    if (sessionIds.length === 1) {
                        const session = dshImport.sessions.find((candidate: any) => candidate.id === sessionIds[0])
                        if (session) {
                            handleSelectDshImportSession(session)
                            setIsDshImportDialogOpen(false)
                        }
                        return
                    }
                    await handleBulkImportDshSessions(sessionIds)
                }}
                isPending={isBulkImportingDshSessions}
                isLoading={dshImport.isLoading}
            />
            <ClaudeSessionImportDialog
                isOpen={isClaudeImportDialogOpen}
                onClose={() => setIsClaudeImportDialogOpen(false)}
                sessions={claudeImport.sessions}
                currentSessionId={selectedClaudeImportSessionId}
                currentWorkDirectory={trimmedDirectory}
                onConfirm={async (sessionIds) => {
                    if (sessionIds.length === 1) {
                        const session = claudeImport.sessions.find((candidate: any) => candidate.id === sessionIds[0])
                        if (session) {
                            handleSelectClaudeImportSession(session)
                            setIsClaudeImportDialogOpen(false)
                        }
                        return
                    }
                    await handleBulkImportClaudeSessions(sessionIds)
                }}
                isPending={isBulkImportingClaudeSessions}
                isLoading={claudeImport.isLoading}
            />
            <CursorSessionImportDialog
                isOpen={isCursorImportDialogOpen}
                onClose={() => setIsCursorImportDialogOpen(false)}
                sessions={cursorImport.sessions}
                currentSessionId={selectedCursorImportSessionId}
                currentWorkDirectory={trimmedDirectory}
                onConfirm={async (sessionIds) => {
                    if (sessionIds.length === 1) {
                        const session = cursorImport.sessions.find((candidate: any) => candidate.id === sessionIds[0])
                        if (session) {
                            handleSelectCursorImportSession(session)
                            setIsCursorImportDialogOpen(false)
                        }
                        return
                    }
                    await handleBulkImportCursorSessions(sessionIds)
                }}
                isPending={isBulkImportingCursorSessions}
                isLoading={cursorImport.isLoading}
            />
            <ConfirmDialog
                isOpen={isDuplicateMergeConfirmOpen && duplicateSessionGroups.length > 0}
                onClose={closeDuplicateMergeDialog}
                title={t('codexSync.duplicates.confirm.title')}
                description={t('codexSync.duplicates.confirm.description')}
                confirmLabel={t('codexSync.duplicates.confirm.confirm')}
                confirmingLabel={t('codexSync.duplicates.confirm.confirming')}
                onConfirm={handleMergeDuplicateSessions}
                isPending={isMergingDuplicateSessions}
                centerTitle
            />
        </div>
    )
}
