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
import { useNewSessionForm } from './NewSessionForm'
export function NewSession(props: {
    api: ApiClient
    machines: Machine[]
    isLoading?: boolean
    shareTransferId?: string
    onSuccess: (sessionId: string, originalTransferId?: string | null) => void
    onCancel: () => void
    onChooseFolder?: (args: { machineId: string | null; directory: string }) => void
    initialDirectory?: string
    initialMachineId?: string
}) {
    const { haptic } = usePlatform()
    const { t, locale } = useTranslation()
    const zh = locale === 'zh-CN'
    const { addToast } = useToast()
    const queryClient = useQueryClient()
    const { spawnSession, isPending, error: spawnError, pendingSpawn, otherSpawns = [], checkSpawn, startNewIntent, storageError } = useSpawnSession(props.api, props.shareTransferId)
    const { sessions, refetch: refetchSessions } = useSessions(props.api)
    const { getRecentPaths, addRecentPath, getLastUsedMachineId, setLastUsedMachineId } = useRecentPaths()
    const hubSettingsQuery = useQuery({
        queryKey: queryKeys.hubSettings,
        queryFn: async ({ signal }) => props.api.getHubSettings({ signal }),
        staleTime: 30_000,
        retry: false
    })
    const hubPeerSpawnDefaults = hubSettingsQuery.data?.peerSpawnDefaults
    // Block Create until hub peerSpawnDefaults settle once. Fresh browsers would
    // otherwise POST mount defaults (claude + default) before seeding and bypass a
    // restrictive hub config. Errors unlock Create with local/sticky defaults.
    const hubDefaultsPending = hubSettingsQuery.isPending
    const seededFromHubRef = useRef(false)
    // Snapshot sticky localStorage keys before the mount effect persists the
    // agent. Only explicit toggle edits persist a Yolo preference; mounting or
    // seeding hub defaults must not manufacture a legacy migration candidate.
    const [initialStickyPreferences] = useState(() => {
        try {
            return {
                hasStickyAgent: localStorage.getItem('berry:newSession:agent') !== null,
                hasStickyYolo: localStorage.getItem('berry:newSession:yolo') !== null
            }
        } catch {
            return { hasStickyAgent: false, hasStickyYolo: false }
        }
    })
    // Hub permission mode for preferred-launch restore — read via ref so a
    // late getHubSettings resolve does not re-run the effect and wipe edits.
    const hubPermissionModeRef = useRef(hubPeerSpawnDefaults?.permissionMode)
    hubPermissionModeRef.current = hubPeerSpawnDefaults?.permissionMode
    const hubModelsRef = useRef(hubPeerSpawnDefaults?.models)
    hubModelsRef.current = hubPeerSpawnDefaults?.models

    const [machineId, setMachineId] = useState<string | null>(props.initialMachineId ?? null)
    const [directory, setDirectory] = useState(props.initialDirectory ?? '')
    const [suppressSuggestions, setSuppressSuggestions] = useState(false)
    const [isDirectoryFocused, setIsDirectoryFocused] = useState(false)
    const [agent, setAgent] = useState<AgentType>(loadPreferredAgent)
    // Snapshot a saved Berry Bot YOLO toggle for bridge flavors (incl. Cursor after
    // native-select move). null = no sticky key; true/false = migrate into native mode.
    const [legacyYoloBridge] = useState(() => {
        if (!hasSavedPreferredYoloMode()) {
            return null
        }
        return {
            agent: loadPreferredAgent(),
            enabled: loadPreferredYoloMode()
        }
    })
    const [model, setModel] = useState('auto')
    const editedPermissionRef = useRef(false)
    const editedAgentRef = useRef(false)
    const editedModelRef = useRef(false)
    const [cursorSelectedBase, setCursorSelectedBase] = useState('auto')
    const pendingCursorBaseRef = useRef<string | null>(null)
    const [effort, setEffort] = useState<LaunchEffort>('auto')
    const [modelReasoningEffort, setModelReasoningEffort] = useState<CodexReasoningEffort>('default')
    // 用户亲手选过档位之后才停下「补默认档」——此前不选就是「不传」，等于把强度交给 agent 自己的默认，
    // 多数模型是中等甚至关闭思考（2026-12-19 用户要求：默认必须最高档）。
    const effortPickedByUserRef = useRef(false)
    const reasoningEffortPickedByUserRef = useRef(false)
    const [opencodeSelectedModel, setOpencodeSelectedModel] = useState<string | null | undefined>(undefined)
    const [serviceTier, setServiceTier] = useState<NewSessionServiceTier>('standard')
    const [collaborationMode, setCollaborationMode] = useState<CodexCollaborationMode>('default')
    const [copilotAgentMode, setCopilotAgentMode] = useState<CopilotAgentMode>('interactive')
    const [yoloMode, setYoloMode] = useState(loadPreferredYoloMode)
    const [nativePermissionMode, setNativePermissionMode] = useState<PermissionMode>('default')
    const [grokPermissionMode, setGrokPermissionMode] = useState<PermissionModeOf<typeof Flavors.grok>>('default')
    const [sessionType, setSessionType] = useState<SessionType>('simple')
    const [worktreeName, setWorktreeName] = useState('')
    const [directoryCreationConfirmed, setDirectoryCreationConfirmed] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const [codexImportSessions, setCodexImportSessions] = useState<CodexLocalSessionSummary[]>([])
    const [selectedCodexImportSessionId, setSelectedCodexImportSessionId] = useState<string | null>(null)
    const [codexImportMachineId, setCodexImportMachineId] = useState<string | null>(null)
    const [isLoadingCodexImportSessions, setIsLoadingCodexImportSessions] = useState(false)
    const [codexImportError, setCodexImportError] = useState<string | null>(null)
    const [isImportingCodexSession, setIsImportingCodexSession] = useState(false)
    const [isCodexImportDialogOpen, setIsCodexImportDialogOpen] = useState(false)
    const piImportApiAdapter = useMemo<LocalSessionImportApi>(() => ({
        getLocalSessions: (_flavor, cwd, adapterMachineId) => props.api.getPiSessions(cwd ?? null, adapterMachineId ?? null),
        importLocalSessions: (_flavor, payload) => props.api.importPiSessions(payload)
    }), [props.api])
    const piImport = useLocalSessionImport({
        api: piImportApiAdapter,
        flavor: 'pi',
        directory,
        machineId,
        auto: false
    })
    const [selectedPiImportSessionId, setSelectedPiImportSessionId] = useState<string | null>(null)
    const [isImportingPiSession, setIsImportingPiSession] = useState(false)
    const [isBulkImportingPiSessions, setIsBulkImportingPiSessions] = useState(false)
    const [isPiImportDialogOpen, setIsPiImportDialogOpen] = useState(false)
    const opencodeImportApiAdapter = useMemo<LocalSessionImportApi>(() => ({
        getLocalSessions: (_flavor, cwd, adapterMachineId) => props.api.getOpencodeSessions(cwd ?? null, adapterMachineId ?? null),
        importLocalSessions: (_flavor, payload) => props.api.importOpencodeSessions(payload)
    }), [props.api])
    const opencodeImport = useLocalSessionImport({
        api: opencodeImportApiAdapter,
        flavor: 'opencode',
        directory,
        machineId,
        auto: false
    })
    const [selectedOpencodeImportSessionId, setSelectedOpencodeImportSessionId] = useState<string | null>(null)
    const [isImportingOpencodeSession, setIsImportingOpencodeSession] = useState(false)
    const [isBulkImportingOpencodeSessions, setIsBulkImportingOpencodeSessions] = useState(false)
    const [isOpencodeImportDialogOpen, setIsOpencodeImportDialogOpen] = useState(false)
    const dshImportApiAdapter = useMemo<LocalSessionImportApi>(() => ({
        getLocalSessions: (_flavor, cwd, adapterMachineId) => props.api.getDshSessions(cwd ?? null, adapterMachineId ?? null),
        importLocalSessions: (_flavor, payload) => props.api.importDshSessions(payload)
    }), [props.api])
    const dshImport = useLocalSessionImport({
        api: dshImportApiAdapter,
        flavor: 'dsh',
        directory,
        machineId,
        auto: false
    })
    const [selectedDshImportSessionId, setSelectedDshImportSessionId] = useState<string | null>(null)
    const [isImportingDshSession, setIsImportingDshSession] = useState(false)
    const [isBulkImportingDshSessions, setIsBulkImportingDshSessions] = useState(false)
    const [isDshImportDialogOpen, setIsDshImportDialogOpen] = useState(false)
    const claudeImportApiAdapter = useMemo<LocalSessionImportApi>(() => ({
        getLocalSessions: (_flavor, cwd, adapterMachineId) => props.api.getClaudeSessions(cwd ?? null, adapterMachineId ?? null),
        importLocalSessions: (_flavor, payload) => props.api.importClaudeSessions(payload)
    }), [props.api])
    const claudeImport = useLocalSessionImport({
        api: claudeImportApiAdapter,
        flavor: 'claude',
        directory,
        machineId,
        auto: false
    })
    const [selectedClaudeImportSessionId, setSelectedClaudeImportSessionId] = useState<string | null>(null)
    const [isImportingClaudeSession, setIsImportingClaudeSession] = useState(false)
    const [isBulkImportingClaudeSessions, setIsBulkImportingClaudeSessions] = useState(false)
    const [isClaudeImportDialogOpen, setIsClaudeImportDialogOpen] = useState(false)
    const cursorImportApiAdapter = useMemo<LocalSessionImportApi>(() => ({
        getLocalSessions: (_flavor, cwd, adapterMachineId) => props.api.getCursorSessions(cwd ?? null, adapterMachineId ?? null),
        importLocalSessions: (_flavor, payload) => props.api.importCursorSessions(payload)
    }), [props.api])
    const cursorImport = useLocalSessionImport({
        api: cursorImportApiAdapter,
        flavor: 'cursor',
        directory,
        machineId,
        auto: false
    })
    const [selectedCursorImportSessionId, setSelectedCursorImportSessionId] = useState<string | null>(null)
    const [isImportingCursorSession, setIsImportingCursorSession] = useState(false)
    const [isBulkImportingCursorSessions, setIsBulkImportingCursorSessions] = useState(false)
    const [isCursorImportDialogOpen, setIsCursorImportDialogOpen] = useState(false)
    const [isCreating, setIsCreating] = useState(false)
    const createInFlightRef = useRef(false)
    const [isBulkImportingCodexSessions, setIsBulkImportingCodexSessions] = useState(false)
    const [isRestartingCodexDesktop, setIsRestartingCodexDesktop] = useState(false)
    const [pendingDuplicateSessionIds, setPendingDuplicateSessionIds] = useState<string[]>([])
    const [pendingDuplicateBerrySessionIds, setPendingDuplicateBerrySessionIds] = useState<string[]>([])
    const [duplicateSessionGroups, setDuplicateSessionGroups] = useState<CodexDuplicateSessionGroup[]>([])
    const [isDuplicateMergeConfirmOpen, setIsDuplicateMergeConfirmOpen] = useState(false)
    const [isMergingDuplicateSessions, setIsMergingDuplicateSessions] = useState(false)
    const isFormDisabled = Boolean(
        isCreating
        || isPending
        || props.isLoading
        || isImportingCodexSession
        || isBulkImportingCodexSessions
        || isImportingPiSession
        || isBulkImportingPiSessions
        || isImportingOpencodeSession
        || isBulkImportingOpencodeSessions
        || isImportingClaudeSession
        || isBulkImportingClaudeSessions
        || isImportingDshSession
        || isBulkImportingDshSessions
        || isImportingCursorSession
        || isBulkImportingCursorSessions
    )
    const worktreeInputRef = useRef<HTMLInputElement>(null)
    const preserveRestoredDraftRef = useRef(false)

    useEffect(() => {
        if (sessionType === 'worktree') {
            worktreeInputRef.current?.focus()
        }
    }, [sessionType])

    useEffect(() => {
        if (preserveRestoredDraftRef.current) {
            return
        }
        setEffort('auto')
        setModelReasoningEffort('default')
        setGrokPermissionMode('default')
        setNativePermissionMode(resolvePermissionModeForFlavor('default', agent))
        setServiceTier('standard')
        setCollaborationMode('default')
        setCopilotAgentMode('interactive')
        if (agent !== 'cursor') {
            setModel('auto')
            setCursorSelectedBase('auto')
        }
    }, [agent])

    useEffect(() => {
        savePreferredAgent(agent)
    }, [agent])

    useEffect(() => {
        if (agent !== 'codex') {
            setSelectedCodexImportSessionId(null)
            setCodexImportSessions([])
            setCodexImportMachineId(null)
            setCodexImportError(null)
        }
    }, [agent])

    useEffect(() => {
        if (props.initialDirectory !== undefined) {
            setDirectory(props.initialDirectory)
        }
    }, [props.initialDirectory])

    useEffect(() => {
        if (props.initialMachineId !== undefined) {
            setMachineId(props.initialMachineId)
        }
    }, [props.initialMachineId])

    const restoredFromBrowseRef = useRef(false)
    useEffect(() => {
        if (restoredFromBrowseRef.current) {
            return
        }
        if (!shouldRestoreNewSessionFormDraft({
            initialDirectory: props.initialDirectory,
            initialMachineId: props.initialMachineId
        })) {
            return
        }
        const draft = loadNewSessionFormDraft()
        if (!draft) {
            return
        }
        const targetMachineId = props.initialMachineId ?? machineId
        if (!newSessionDraftMatchesMachine(draft, targetMachineId)) {
            clearNewSessionFormDraft()
            return
        }
        restoredFromBrowseRef.current = true
        preserveRestoredDraftRef.current = true
        setAgent(draft.agent)
        setModel(draft.model)
        setCursorSelectedBase(draft.cursorSelectedBase)
        setEffort(draft.effort)
        setModelReasoningEffort(draft.modelReasoningEffort)
        setOpencodeSelectedModel(
            draft.agent === 'opencode' && draft.model !== 'auto' ? draft.model : null
        )
        agyModelPickedByUserRef.current = false
        setAgySelectedModel(
            draft.agent === 'agy' && draft.model !== 'auto' ? draft.model : null
        )
        setDshSelectedModel(
            draft.agent === 'dsh' && draft.model !== 'auto' ? draft.model : null
        )
        setServiceTier(draft.serviceTier)
        setCollaborationMode(draft.collaborationMode)
        setCopilotAgentMode(draft.copilotAgentMode)
        setYoloMode(draft.yoloMode)
        setNativePermissionMode(draft.nativePermissionMode)
        setGrokPermissionMode(draft.grokPermissionMode)
        setSessionType(draft.sessionType)
        setWorktreeName(draft.worktreeName)
        clearNewSessionFormDraft()
    }, [
        props.initialDirectory,
        props.initialMachineId,
        machineId
    ])

    // Seed from hub peerSpawnDefaults once (Settings → General).
    // Sticky New Session localStorage agent wins when present (last-used UI);
    // peer spawn / machine spawn always resolve hub server-side.
    // Browse-draft restore wins; explicit form edits after seed are not overwritten.
    // A sticky agent must not suppress hub defaults for unset permission/model.
    useEffect(() => {
        if (seededFromHubRef.current || restoredFromBrowseRef.current || !hubPeerSpawnDefaults) {
            return
        }
        seededFromHubRef.current = true
        const seeded = seedNewSessionFromPeerSpawnDefaults(hubPeerSpawnDefaults)
        const { hasStickyAgent, hasStickyYolo } = initialStickyPreferences
        // If the operator already edited permission/Yolo/model, do not swap the
        // agent — agent-change effects would wipe the restrictive choice.
        const applyHubAgent = !hasStickyAgent
            && !editedAgentRef.current
            && !editedPermissionRef.current
            && !editedModelRef.current
        if (applyHubAgent) {
            setAgent(seeded.agent)
        }
        const targetAgent: AgentType = applyHubAgent ? seeded.agent : agent
        const remappedPermission = resolvePermissionModeForFlavor(
            hubPeerSpawnDefaults.permissionMode,
            targetAgent
        )
        const savedLaunch = machineId
            ? loadPreferredLaunchSettings(machineId, targetAgent)
            : null
        if (!editedPermissionRef.current && !savedLaunch?.permissionMode) {
            const migrationMode = getYoloToggleMigrationMode(targetAgent)
            if (
                legacyYoloBridge?.agent === targetAgent
                && usesSharedPermissionModeState(targetAgent)
                && migrationMode !== null
            ) {
                const bridged = legacyYoloBridge.enabled
                    ? migrationMode
                    : resolvePermissionModeForFlavor('default', targetAgent)
                if (bridged) {
                    setNativePermissionMode(bridged)
                }
            } else if (usesSharedPermissionModeState(targetAgent)) {
                setNativePermissionMode(remappedPermission)
            } else if (targetAgent === 'grok') {
                if (
                    remappedPermission === 'default'
                    || remappedPermission === 'auto'
                    || remappedPermission === 'plan'
                    || remappedPermission === 'bypassPermissions'
                ) {
                    setGrokPermissionMode(remappedPermission)
                } else if (isYoloStylePermissionMode(remappedPermission)) {
                    setGrokPermissionMode('bypassPermissions')
                }
            }
        }
        const hubModelForTarget = hubPeerSpawnDefaults.models[targetAgent]?.trim()
        if (!editedModelRef.current && !savedLaunch?.model && hubModelForTarget) {
            if (targetAgent === 'opencode') {
                setOpencodeSelectedModel(hubModelForTarget)
            } else if (targetAgent === 'agy') {
                setAgySelectedModel(hubModelForTarget)
            } else if (targetAgent === 'dsh') {
                setDshSelectedModel(hubModelForTarget)
            } else {
                setModel(hubModelForTarget)
                if (targetAgent === 'cursor') {
                    setCursorSelectedBase(hubModelForTarget)
                }
            }
        }
        if (!hasStickyYolo && !editedPermissionRef.current) {
            setYoloMode(isYoloStylePermissionMode(remappedPermission))
        }
    }, [agent, hubPeerSpawnDefaults, initialStickyPreferences, legacyYoloBridge, machineId])

    useEffect(() => {
        if (props.machines.length === 0) return
        if (machineId && props.machines.find((m) => m.id === machineId)) return

        const lastUsed = getLastUsedMachineId()
        const foundLast = lastUsed ? props.machines.find((m) => m.id === lastUsed) : null

        if (foundLast) {
            setMachineId(foundLast.id)
            if (!props.initialDirectory) {
                const paths = getRecentPaths(foundLast.id)
                if (paths[0]) setDirectory(paths[0])
            }
        } else if (props.machines[0]) {
            setMachineId(props.machines[0].id)
        }
    }, [props.machines, machineId, getLastUsedMachineId, getRecentPaths, props.initialDirectory])

    const selectedMachine = useMemo(
        () => (machineId ? props.machines.find((machine) => machine.id === machineId) ?? null : null),
        [machineId, props.machines]
    )
    const agentAvailability = useAgentAvailability({
        api: props.api,
        machineId,
    })
    const agentOptions = useMemo<AgentAvailabilityEntry[]>(() => {
        if (!machineId || agentAvailability.isLoading || agentAvailability.error) return []

        const availabilityByAgent = new Map(
            agentAvailability.agents.map((entry) => [entry.agent, entry])
        )
        return CREATABLE_AGENT_FLAVORS
            .map((agentFlavor) => availabilityByAgent.get(agentFlavor) ?? {
                agent: agentFlavor,
                available: false,
                reason: 'not_found' as const,
            })
    }, [agentAvailability.agents, agentAvailability.error, agentAvailability.isLoading, machineId])
    const availableAgents = useMemo(
        () => agentOptions
            .filter((entry) => entry.available)
            .map((entry) => entry.agent as AgentType),
        [agentOptions]
    )
    const selectedAgentAvailable = availableAgents.includes(agent)

    useEffect(() => {
        if (agentAvailability.isLoading || agentAvailability.error || availableAgents.length === 0) return
        if (availableAgents.includes(agent)) return
        preserveRestoredDraftRef.current = false
        setAgent(availableAgents[0]!)
    }, [agent, agentAvailability.error, agentAvailability.isLoading, availableAgents])
    const codexModelsState = useCodexModels({
        api: props.api,
        machineId,
        enabled: agent === 'codex' && Boolean(machineId)
    })
    const [agySelectedModel, setAgySelectedModel] = useState<string | null>(null)
    // Whether the AGY model on screen is one the user picked here, as opposed to
    // one restored from a draft or a saved preference. A restored model that the
    // machine does not advertise is dropped (it may never have been runnable on
    // this machine); one the user just picked is kept, because the catalog can
    // change under an open form while they are looking at it.
    const agyModelPickedByUserRef = useRef(false)
    const [dshSelectedModel, setDshSelectedModel] = useState<string | null>(null)
    const runnerSpawnError = useMemo(
        () => formatRunnerSpawnError(selectedMachine),
        [selectedMachine]
    )
    const codexModelOptions = useMemo(() => {
        const options = [{ value: 'auto', label: 'Default' }]
        for (const codexModel of codexModelsState.models) {
            options.push({
                value: codexModel.id,
                label: codexModel.displayName
            })
        }
        if (model !== 'auto' && !options.some((option) => option.value === model)) {
            options.splice(1, 0, { value: model, label: model })
        }
        return options
    }, [codexModelsState.models, model])
    const codexSupportedReasoningEfforts = useMemo(
        () => getCodexModelReasoningEfforts(codexModelsState.models, model),
        [codexModelsState.models, model]
    )
    const codexReasoningEffortOptions = useMemo(
        () => codexSupportedReasoningEfforts?.map((value) => ({ value })),
        [codexSupportedReasoningEfforts]
    )

    useEffect(() => {
        if (
            agent !== 'codex'
            || modelReasoningEffort === 'default'
            || !codexSupportedReasoningEfforts
            || codexSupportedReasoningEfforts.includes(modelReasoningEffort)
        ) {
            return
        }
        setModelReasoningEffort('default')
    }, [agent, codexSupportedReasoningEfforts, modelReasoningEffort])


    useEffect(() => {
        if (
            agent !== 'codex'
            || model === 'auto'
            || codexModelsState.isLoading
            || codexModelsState.error
        ) {
            return
        }
        if (!codexModelsState.models.some((candidate) => candidate.id === model)) {
            setModel('auto')
        }
    }, [agent, codexModelsState.error, codexModelsState.isLoading, codexModelsState.models, model])
    const showCodexFastMode = agent === 'codex'
        && !codexModelsState.error
        && codexModelAdvertisesFastTier(model === 'auto' ? null : model, codexModelsState.models)

    useEffect(() => {
        // Wait for the Codex model catalog to settle before clearing Fast;
        // otherwise Browse → remount restores serviceTier: 'fast' and this
        // effect would wipe it while models are still loading.
        if (agent === 'codex' && codexModelsState.isLoading) {
            return
        }
        if (!showCodexFastMode && serviceTier !== 'standard') {
            setServiceTier('standard')
        }
    }, [agent, codexModelsState.isLoading, showCodexFastMode, serviceTier])
    const cursorModelsState = useCursorModelsForMachine({
        api: props.api,
        machineId,
        enabled: agent === 'cursor' && Boolean(machineId)
    })
    const cursorPicker = useMemo(
        () => buildNewSessionCursorPickerState(
            cursorModelsState.availableModels,
            model,
            cursorModelsState.cliModelSkus
        ),
        [cursorModelsState.availableModels, cursorModelsState.cliModelSkus, model]
    )
    const availableCursorCatalog = useMemo(
        () => buildNewSessionCursorModelCatalog(
            cursorModelsState.availableModels,
            'auto',
            cursorModelsState.cliModelSkus
        ),
        [cursorModelsState.availableModels, cursorModelsState.cliModelSkus]
    )

    useEffect(() => {
        if (
            agent !== 'cursor'
            || cursorModelsState.isLoading
            || cursorModelsState.error
        ) {
            return
        }
        if (model !== 'auto' && !availableCursorCatalog.wireToBase.has(model)) {
            setModel('auto')
            setCursorSelectedBase('auto')
            return
        }
        if (
            cursorSelectedBase !== 'auto'
            && !availableCursorCatalog.variantsByBase.has(cursorSelectedBase)
        ) {
            setCursorSelectedBase('auto')
        }
    }, [
        agent,
        availableCursorCatalog,
        cursorModelsState.error,
        cursorModelsState.isLoading,
        cursorSelectedBase,
        model
    ])

    const cursorBaseSelectValue = useMemo(
        () => resolveNewSessionCursorBaseSelectValue(cursorPicker, cursorSelectedBase),
        [cursorPicker, cursorSelectedBase]
    )

    const cursorVariantOptions = useMemo(() => {
        if (cursorPicker.mode !== 'dual') {
            return cursorPicker.effortOptions
        }
        const baseKey = cursorBaseSelectValue !== 'auto'
            ? cursorBaseSelectValue
            : cursorPicker.baseKey
        return buildCursorEffortPickerOptions(resolveCursorVariantOptions(baseKey ?? null, cursorPicker.catalog))
    }, [cursorPicker, cursorBaseSelectValue])

    const cursorVariantSelectOptions = useMemo(() => {
        if (cursorVariantOptions.length === 0) {
            return []
        }
        return [
            { value: 'auto', label: t('newSession.model.selectVariant') },
            ...cursorVariantOptions
        ]
    }, [cursorVariantOptions, t])

    const cursorEffortSelectValue = useMemo(
        () => resolveNewSessionCursorEffortSelectValue(model, cursorVariantOptions),
        [model, cursorVariantOptions]
    )

    useEffect(() => {
        if (agent !== 'cursor' || cursorModelsState.isLoading) {
            return
        }
        if (model === 'auto' && cursorSelectedBase !== 'auto') {
            return
        }
        if (model === 'auto') {
            return
        }
        const base = resolveCursorBaseFromWire(model, cursorPicker.catalog)
        if (cursorSelectedBase === base) {
            return
        }
        setCursorSelectedBase(base)
    }, [
        agent,
        model,
        cursorModelsState.isLoading,
        cursorPicker.catalog,
        cursorSelectedBase
    ])

    const showCursorVariantPicker = cursorPicker.mode === 'dual' && cursorVariantOptions.length > 1

    useEffect(() => {
        if (agent !== 'cursor' || cursorModelsState.isLoading) {
            return
        }
        const pendingBase = pendingCursorBaseRef.current
        if (!pendingBase) {
            return
        }
        if (cursorPicker.catalog.variantsByBase.size === 0) {
            return
        }
        pendingCursorBaseRef.current = null
        if (pendingBase === 'auto') {
            setModel('auto')
            return
        }
        setModel(resolveWireIdForBaseChange(pendingBase, cursorPicker.catalog, model) ?? 'auto')
    }, [
        agent,
        cursorModelsState.isLoading,
        cursorPicker.catalog,
        model
    ])
    const cursorModelPickersDisabled = isFormDisabled
        || Boolean(cursorModelsState.error)
        || cursorModelsState.isLoading
        || !machineId
    const cursorModelsUnavailable = shouldShowCursorModelsUnavailable({
        agent,
        isLoading: cursorModelsState.isLoading,
        error: cursorModelsState.error,
        availableModels: cursorModelsState.availableModels
    })

    const recentPaths = useMemo(
        () => getRecentPaths(machineId),
        [getRecentPaths, machineId]
    )

    const trimmedDirectory = directory.trim()
    const deferredDirectory = useDeferredValue(trimmedDirectory)
    const allPaths = useDirectorySuggestions(machineId, sessions, recentPaths)

    const pathsToCheck = useMemo(
        () => Array.from(new Set([
            ...(deferredDirectory ? [deferredDirectory] : []),
            ...allPaths
        ])).slice(0, 1000),
        [allPaths, deferredDirectory]
    )

    const { pathExistence, outsideWorkspaceRoots, checkPathsExists } = useMachinePathsExists(
        props.api,
        machineId,
        pathsToCheck
    )

    const verifiedPaths = useMemo(
        () => allPaths.filter((path) => pathExistence[path]),
        [allPaths, pathExistence]
    )

    const deferredDirectoryExists = deferredDirectory
        ? pathExistence[deferredDirectory]
        : undefined
    const opencodeModelsState = useOpencodeModelsForCwd({
        api: props.api,
        machineId,
        cwd: deferredDirectory,
        // Gate on positive existence: typing partial paths must not spawn an
        // expensive `opencode acp` probe for a non-existent cwd while the
        // existence check is in flight.
        enabled: shouldEnableOpencodeModelDiscovery({
            agent,
            machineId,
            cwd: deferredDirectory,
            cwdExists: deferredDirectoryExists,
        })
    })
    const opencodeVariantsState = useOpencodeModelVariants({
        api: props.api,
        machineId,
        cwd: deferredDirectory || null,
        enabled: shouldEnableOpencodeModelDiscovery({
            agent,
            machineId,
            cwd: deferredDirectory,
            cwdExists: deferredDirectoryExists,
        })
    })
    // OpenCode model option values are provider-qualified (`provider/model`),
    // matching the variant catalog keys from the OpenCode server `/provider`
    // endpoint. undefined = not applicable / no selection; null = loading or
    // failed (static fallback); [] = catalog loaded and the selected model
    // has no variants (hide the field — matches mid-session behavior).
    const opencodeVariantOptions = useMemo(() => {
        if (agent !== 'opencode' || !machineId) {
            return undefined
        }
        const effectiveModelId = !opencodeSelectedModel || opencodeSelectedModel === 'auto'
            ? opencodeModelsState.currentModelId
            : opencodeSelectedModel
        if (!effectiveModelId) {
            return null
        }
        if (opencodeVariantsState.isLoading || opencodeVariantsState.error || !opencodeVariantsState.variants) {
            return null
        }
        return opencodeVariantsState.variants[effectiveModelId] ?? []
        // Primitive/state-slice deps: the hook returns a fresh object per render,
        // and a per-render options array would retrigger the reset effect below.
    }, [agent, machineId, opencodeSelectedModel, opencodeModelsState.currentModelId, opencodeVariantsState.variants, opencodeVariantsState.isLoading, opencodeVariantsState.error])
    const opencodeCatalogPending = agent === 'opencode'
        && deferredDirectory !== ''
        && (
            deferredDirectoryExists === undefined
            || (deferredDirectoryExists === true
                && (opencodeModelsState.isLoading || opencodeVariantsState.isLoading))
        )

    useEffect(() => {
        if (
            agent !== 'opencode'
            || modelReasoningEffort === 'default'
            || opencodeCatalogPending
        ) {
            return
        }
        const dynamicVariants = opencodeVariantOptions ?? null
        if (!isOpencodeReasoningEffortValid(modelReasoningEffort, dynamicVariants)) {
            setModelReasoningEffort('default')
        }
    }, [agent, modelReasoningEffort, opencodeVariantOptions, opencodeCatalogPending])
    const grokModelsState = useGrokModelsForCwd({
        api: props.api,
        machineId,
        cwd: deferredDirectory,
        enabled: shouldEnableGrokModelDiscovery({
            agent,
            machineId,
            cwd: deferredDirectory,
            cwdExists: deferredDirectoryExists,
        })
    })
    const copilotModelsState = useCopilotModelsForCwd({
        api: props.api,
        machineId,
        cwd: deferredDirectory,
        enabled: agent === 'copilot' && deferredDirectoryExists === true
    })
    const kimiModelsState = useKimiModelsForCwd({
        api: props.api,
        machineId,
        cwd: deferredDirectory,
        enabled: shouldEnableKimiModelDiscovery({
            agent,
            machineId,
            cwd: deferredDirectory,
            cwdExists: deferredDirectoryExists,
        })
    })
    const kimiModelOptions = useMemo(
        () => buildKimiModelOptions(kimiModelsState.availableModels),
        [kimiModelsState.availableModels]
    )
    const copilotModelOptions = useMemo(
        () => [
            { value: 'auto', label: 'Auto' },
            ...copilotModelsState.availableModels
                .filter((candidate) => candidate.modelId !== 'auto')
                .map((candidate) => ({
                    value: candidate.modelId,
                    label: candidate.name ?? candidate.modelId
                }))
        ],
        [copilotModelsState.availableModels]
    )
    const grokModelOptions = useMemo(
        () => buildGrokModelOptions(grokModelsState.availableModels),
        [grokModelsState.availableModels]
    )
    const grokEffortOptions = useMemo(
        () => buildGrokEffortOptions(
            grokModelsState.availableModels,
            model,
            grokModelsState.currentModelId
        ),
        [grokModelsState.availableModels, grokModelsState.currentModelId, model]
    )
    useEffect(() => {
        if (
            agent === 'grok'
            && grokPermissionMode === 'auto'
            && grokModelsState.autoPermissionModeSupported === false
        ) {
            setGrokPermissionMode('default')
        }
    }, [agent, grokPermissionMode, grokModelsState.autoPermissionModeSupported])
    const agyModelsState = useAgyModels({
        api: props.api,
        machineId,
        enabled: agent === 'agy' && Boolean(machineId)
    })
    const agyModelChoices = useMemo(
        () => getAgyModelChoices(agyModelsState.availableModels),
        [agyModelsState.availableModels]
    )
    const agySelectedChoice = agyModelChoices.find((choice) => choice.modelId === agySelectedModel)
    const agyEffortOptions = agySelectedChoice?.supportedEfforts.map((level) => ({
        value: level,
        label: level === 'xhigh' ? 'XHigh' : level.charAt(0).toUpperCase() + level.slice(1)
    })) ?? []
    /**
     * 「没选过档位就用最高档」时，grok / agy 的选项表来自机器目录。
     * 目录还没读到时不给默认（否则会在「模型/档位还没回来」时先塞一个值，再被校验清回 auto）。
     */
    const effortOptionsForDefault = agent === 'grok'
        ? (grokModelsState.availableModels.length > 0 ? grokEffortOptions : [])
        : agent === 'agy'
            ? (agyModelChoices.length > 0 ? agyEffortOptions : [])
            : []
    const dshModelsState = useDshModelsForMachine({
        api: props.api,
        machineId,
        enabled: agent === 'dsh' && Boolean(machineId)
    })
    const piModelsState = usePiModelsForMachine({
        api: props.api,
        machineId,
        enabled: agent === 'pi' && Boolean(machineId)
    })
    const claudeModelsState = useClaudeModels({
        api: props.api,
        machineId,
        enabled: agent === 'claude' && Boolean(machineId)
    })
    const claudeModelOptions = useMemo(() => (
        agent === 'claude'
            ? getClaudeLaunchModelOptions(
                claudeModelsState.availableModels,
                model,
                t('newSession.claudeModel.notListed'),
                t('misc.otherModels'),
                {
                    catalogRevision: claudeModelsState.catalogRevision,
                    formatUnavailableReason: (reason) => formatModelUnavailableReason(t, reason),
                }
            )
            : undefined
    ), [agent, claudeModelsState.availableModels, claudeModelsState.catalogRevision, model, t])
    const dshModelOptions = useMemo(() => {
        const fromCatalog = dshModelsState.catalogRevision !== undefined
        const rows = dshModelsState.availableModels.map((entry) => ({
            value: entry.modelId,
            label: entry.name ?? entry.modelId,
            ...(fromCatalog && entry.sourceName ? { group: entry.sourceName } : {}),
            ...(fromCatalog && entry.available === false ? {
                disabled: true,
                disabledReason: formatModelUnavailableReason(t, entry.unavailableReason),
            } : {}),
        }))
        // A remembered model of the list while the list cannot answer (its runner is away, or the answer is on its
        // way): a row of its own after Default, named by the pair's model, so the field shows what Create will send.
        // A select reads its first row for a selection no row has; without this one it read "Default" for a create
        // that went out with the pair. Once the list answers, its own row takes over, or the choice is put back to
        // Default (the effect below).
        const chosen = dshSelectedModel ?? 'auto'
        const listNotAnswering = dshModelsState.isLoading || Boolean(dshModelsState.error)
        const ownRow = chosen !== 'auto' && listNotAnswering && !rows.some((row) => row.value === chosen)
            ? [{ value: chosen, label: parseDshModelValue(chosen)?.modelId ?? chosen }]
            : []
        return [{ value: 'auto', label: 'Default' }, ...ownRow, ...rows]
    }, [dshModelsState.availableModels, dshModelsState.catalogRevision, dshModelsState.isLoading, dshModelsState.error, dshSelectedModel, t])
    // Why the row of the chosen model (Claude or dsh) says it cannot be used where the session would start: the
    // machine holding its gateway's key is away, its Berry Bot is too old. Creating would only be refused (409), so the
    // form says it and Create waits for another model.
    const chosenModelOutOfReach = agent === 'claude'
        ? claudeModelOptions?.find((option) => option.value === model)?.disabledReason
        : agent === 'dsh'
            ? dshModelOptions.find((option) => option.value === (dshSelectedModel ?? 'auto'))?.disabledReason
            : undefined
    const claudeEffortOptions = useMemo(() => {
        const levels = getClaudeEffortLevelsForModel(model === 'auto' ? null : model, claudeModelsState.availableModels)
        return levels
            ? getClaudeComposerEffortOptions(effort, levels).map((option) => ({ value: option.value ?? 'auto', label: option.label }))
            : undefined
    }, [claudeModelsState.availableModels, model, effort])
    // However the model got here (picked, restored from a preference or a
    // draft, or the catalog arriving after it), an effort that model does not
    // offer is dropped. Only the Claude catalog carries effort levels, so other
    // agents keep their effort.
    useEffect(() => {
        const nextEffort = resolveClaudeEffortForModel(
            effort === 'auto' ? null : effort,
            model === 'auto' ? null : model,
            claudeModelsState.availableModels
        )
        if ((nextEffort ?? 'auto') !== effort) {
            setEffort('auto')
        }
    }, [claudeModelsState.availableModels, model, effort])

    // Pi models are grouped by provider (optionSource: 'machine' in the agent
    // config descriptor). Option values are provider-qualified
    // (`provider/modelId`) so two providers sharing a modelId stay distinct;
    // the CLI startup match resolves the qualified id before applying set_model.
    const piModelOptions = useMemo(() => {
        const groups = groupModelsByProvider(piModelsState.availableModels)
        return [
            { value: 'auto', label: 'Default' },
            ...groups.flatMap((group) => group.models.map((model) => ({
                value: `${model.provider || 'unknown'}/${model.modelId}`,
                label: model.name ?? model.modelId,
                group: group.label,
            }))),
        ]
    }, [piModelsState.availableModels])
    const piSelectedModel = useMemo(() => {
        if (agent !== 'pi' || model === 'auto') return null
        const slash = model.indexOf('/')
        if (slash > 0) {
            const provider = model.slice(0, slash)
            const modelId = model.slice(slash + 1)
            return piModelsState.availableModels.find(
                (candidate) => candidate.provider === provider && candidate.modelId === modelId
            ) ?? null
        }
        return piModelsState.availableModels.find((candidate) => candidate.modelId === model) ?? null
    }, [agent, model, piModelsState.availableModels])
    useEffect(() => {
        // A non-reasoning Pi model must not carry a stale launch effort (the
        // CLI would reject it and fall back to Pi's default), and a level the
        // selected model's thinkingLevelMap marks unsupported must not survive
        // a model switch (mirrors the HappyComposer effort reconciliation).
        if (agent !== 'pi' || effort === 'auto') {
            return
        }
        if (piSelectedModel?.reasoning === false) {
            setEffort('auto')
            return
        }
        // Reset a level the current selection cannot offer, so a level the
        // field no longer renders can never be submitted. This covers:
        //   - a resolved model whose map excludes the level;
        //   - the Default selection (model === 'auto', no map, hides xhigh/max);
        //   - a failed catalog request, where a restored explicit model stays
        //     unresolved for good and creation is not blocked (only loading
        //     gates it), so waiting for a map that will never arrive would let
        //     the hidden level through.
        // While a concrete model is still resolving (no error yet) do not
        // reset — the map may still prove a restored xhigh/max valid.
        const piSelectionSettled = model === 'auto'
            || Boolean(piSelectedModel)
            || Boolean(piModelsState.error)
        if (
            piSelectionSettled
            && !isThinkingLevelSupported(effort, piSelectedModel?.thinkingLevelMap)
        ) {
            setEffort('auto')
        }
    }, [agent, model, piSelectedModel, piModelsState.error, effort])
    useEffect(() => {
        // Reconcile a restored Pi selection with the live machine catalog
        // (mirrors the Codex/Grok/Copilot validation effects). A model that
        // left the catalog must not stay in state: the native select would
        // visually fall back to Default while Create still sends the stale id.
        if (
            agent !== 'pi'
            || piModelsState.isLoading
            || piModelsState.error
            || model === 'auto'
        ) {
            return
        }
        if (!piModelOptions.some((option) => option.value === model)) {
            setModel('auto')
            setEffort('auto')
        }
    }, [agent, model, piModelOptions, piModelsState.error, piModelsState.isLoading])
    useEffect(() => {
        if (preserveRestoredDraftRef.current) {
            return
        }
        // Reset selection when agent / machine changes. The default is "Default"
        // (null → no --model → agy uses its own default); we intentionally do NOT
        // auto-pick the first model, so the user's explicit "Default" choice
        // sticks instead of snapping to the first option.
        agyModelPickedByUserRef.current = false
        setAgySelectedModel(null)
        setDshSelectedModel(null)
    }, [agent, machineId])

    useEffect(() => {
        if (
            agent !== 'dsh'
            || dshModelsState.isLoading
            || dshModelsState.error
            || dshSelectedModel === null
        ) {
            return
        }
        // The list changed under the open form: drop a pick it no longer has (a stale pair would be refused).
        // A pick whose row is there but cannot be used just now stays where the owner left it: its row is greyed,
        // Create waits, and the selector says why (as for Claude).
        if (!dshModelsState.availableModels.some((candidate) => candidate.modelId === dshSelectedModel)) {
            setDshSelectedModel(null)
        }
    }, [
        agent,
        dshModelsState.availableModels,
        dshModelsState.error,
        dshModelsState.isLoading,
        dshSelectedModel
    ])
    // DSH reasoning-effort options ride the selected model's catalog entry
    // (per-model `reasoningEfforts` captured by the machine probe). No
    // options for the selected model = hide the field (no static fallback,
    // no "Default" entry — the ACP option never carries one).
    const dshEffortOptions = useMemo(() => {
        if (agent !== 'dsh' || dshSelectedModel === null) return undefined
        const selected = dshModelsState.availableModels.find(
            (candidate) => candidate.modelId === dshSelectedModel
        )
        const efforts = selected?.reasoningEfforts
        if (!efforts || efforts.length === 0) return undefined
        return efforts.map((effort) => ({
            value: effort.value,
            label: effort.name ?? effort.value
        }))
    }, [agent, dshSelectedModel, dshModelsState.availableModels])
    useEffect(() => {
        if (
            agent !== 'dsh'
            || modelReasoningEffort === 'default'
            || !dshEffortOptions
        ) {
            return
        }
        // Selected model changed under a picked effort it no longer exposes:
        // drop the pick so spawn carries no stale value.
        if (!dshEffortOptions.some((option) => option.value === modelReasoningEffort)) {
            setModelReasoningEffort('default')
        }
    }, [agent, dshEffortOptions, modelReasoningEffort])

    // Codex / dsh：没选过档位（`default`）时补最高档，理由同上。
    useEffect(() => {
        if (reasoningEffortPickedByUserRef.current) return
        if (modelReasoningEffort !== 'default') return
        if (!usesSessionModelReasoningEffort(agent)) return
        const options = agent === 'codex'
            ? codexSupportedReasoningEfforts
            : agent === 'dsh'
                ? (dshEffortOptions?.map((option) => option.value) ?? null)
                : null
        const highest = highestEffortLevel(options ?? null)
        if (highest) setModelReasoningEffort(highest)
    }, [agent, codexSupportedReasoningEfforts, dshEffortOptions, modelReasoningEffort])
    // 没有选过档位时补最高档：Claude 取该模型支持的最高一档，其余 agent 取各自选项表的最后一档。
    useEffect(() => {
        if (effortPickedByUserRef.current) return
        // 只在「没选过」时补：恢复的记忆/草稿里已经有的档位一律照留。
        if (effort !== 'auto') return
        if (agent === 'claude') {
            const levels = getClaudeEffortLevelsForModel(model === 'auto' ? null : model, claudeModelsState.availableModels)
            const highest = highestClaudeEffort(levels)
            if (highest) setEffort(highest)
            return
        }
        if (agent === 'pi') {
            if (!piSelectedModel || piSelectedModel.reasoning === false) return
            const highest = getHighestThinkingLevel(piSelectedModel.thinkingLevelMap)
            if (highest) setEffort(highest)
            return
        }
        const highest = highestEffortLevel(effortOptionsForDefault.map((option) => option.value))
        if (highest) setEffort(highest)
    }, [agent, model, claudeModelsState.availableModels, effort, piSelectedModel, effortOptionsForDefault])

    useEffect(() => {
        if (agent !== 'agy' || agyModelsState.isLoading || agyModelsState.error
            || agyModelsState.availableModels.length === 0) return
        if (agySelectedModel === null) {
            if (effort !== 'auto') setEffort('auto')
            return
        }
        const selection = splitAgyModelSelection(agySelectedModel)
        const choice = agyModelChoices.find((candidate) => candidate.modelId === agySelectedModel)
            ?? agyModelChoices.find((candidate) => candidate.modelId === selection.model)
        if (!choice) {
            if (!agyModelPickedByUserRef.current) {
                setAgySelectedModel(null)
                setEffort('auto')
            }
            return
        }
        if (choice.modelId !== agySelectedModel) setAgySelectedModel(choice.modelId)
        const nextEffort = effort === 'auto' && choice.modelId !== agySelectedModel
            ? selection.effort ?? 'auto'
            : effort
        setEffort(choice.supportedEfforts.some((level) => level === nextEffort) ? nextEffort : 'auto')
    }, [agent, agyModelsState.availableModels, agyModelsState.error, agyModelsState.isLoading,
        agyModelChoices, agySelectedModel, effort])

    useEffect(() => {
        // Restore a remembered model when it is still advertised for this cwd;
        // otherwise auto-pick the backend default.
        if (
            agent !== 'opencode'
            || deferredDirectoryExists !== true
            || opencodeModelsState.isLoading
            || opencodeModelsState.error
        ) {
            return
        }
        // null = explicit "Default" choice (or a restored Default preference) —
        // never overwrite it with a concrete model. Only `undefined` (no choice
        // made yet) triggers initialization.
        if (opencodeSelectedModel === null) {
            return
        }
        if (
            opencodeSelectedModel !== undefined
            && opencodeModelsState.availableModels.some(
                (candidate) => candidate.modelId === opencodeSelectedModel
            )
        ) {
            return
        }
        const rememberedModel = machineId
            ? loadPreferredLaunchSettings(machineId, 'opencode')?.model
            : null
        const rememberedModelAvailable = rememberedModel
            && rememberedModel !== 'auto'
            && opencodeModelsState.availableModels.some(
                (candidate) => candidate.modelId === rememberedModel
            )
        const fallback = (rememberedModelAvailable ? rememberedModel : null)
            ?? opencodeModelsState.currentModelId
            ?? opencodeModelsState.availableModels[0]?.modelId
            ?? null
        setOpencodeSelectedModel(fallback)
    }, [
        agent,
        deferredDirectoryExists,
        opencodeModelsState.availableModels,
        opencodeModelsState.currentModelId,
        opencodeModelsState.error,
        opencodeModelsState.isLoading,
        opencodeSelectedModel,
        machineId
    ])
    useEffect(() => {
        // Reset selection when agent / machine / directory changes; new probe = new defaults.
        // `undefined` = uninitialized (probe again); `null` = explicit Default choice.
        if (preserveRestoredDraftRef.current) {
            return
        }
        setOpencodeSelectedModel(undefined)
    }, [agent, machineId, deferredDirectory])

    return useNewSessionForm({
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
    })
}
