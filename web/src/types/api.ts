import type {
    CodexCollaborationMode,
    CopilotAgentMode,
    DecryptedMessage as ProtocolDecryptedMessage,
    Machine,
    Metadata,
    RunnerState,
    Session,
    SessionSummary,
    SyncEvent as ProtocolSyncEvent,
    WorktreeMetadata
} from '@berry/protocol/types'

export type {
    AgyModelsResponse,
    AbortChunkedUploadResponse,
    AgentAvailabilityResponse,
    AgentAvailabilityEntry,
    AgentQuotaAccount,
    AgentQuotaBucket,
    AgentQuotasResponse,
    AgyModelSummary,
    InitChunkedUploadRequest,
    InitChunkedUploadResponse,
    UploadChunkResponse,
    UploadErrorCode,
    CodexModelsResponse,
    CodexModelSummary,
    CommandResponse,
    CursorModelsResponse,
    CursorModelSummary,
    CursorChatStoreStatus,
    DeleteUploadResponse,
    DirectoryEntry,
    DshModelsResponse,
    HermesModelsResponse,
    AcpCatalogModelSummary,
    DshModelSummary,
    DshReasoningEffortOption,
    FileReadResponse,
    GitCommandResponse,
    GrokModelsResponse,
    GrokModelSummary,
    KimiModelsResponse,
    KimiModelSummary,
    CopilotModelsResponse,
    CopilotModelSummary,
    GrokReasoningEffortResponse,
    CopilotReasoningEffortResponse,
    KimiReasoningEffortResponse,
    GrokReasoningEffortOption,
    ListDirectoryResponse,
    MachineDirectoryEntry,
    MachineListDirectoryResponse,
    MachinePathsExistsResponse,
    AuthResponse,
    ClaudeModelSummary,
    ClaudeModelsResponse,
    MachinesResponse,
    MessageContextResponse,
    MessagesResponse,
    OpencodeModelsResponse,
    OpencodeModelSummary,
    OpencodeModelVariantsResponse,
    PathExistsResponse,
    PiModelSummary,
    PiModelsResponse,
    PiThinkingLevelMap,
    SlashCommand,
    SlashCommandsResponse,
    SessionResponse,
    SessionContentMatch,
    SessionContentMatchesResponse,
    SessionTitleSuggestionResponse,
    ScratchlistSessionIdsResponse,
    SessionsResponse,
    SessionContentSearchResponse,
    SpawnResponse,
    HubUpgradeRequest,
    HubUpgradeStatus,
    HubUpgradePhase,
    DbPruneDryRunResponse,
    DbPrunePolicy,
    DbPruneRunRequest,
    DbPruneSessionPlan,
    DbPruneStats,
    DbPruneStatus,
    DshForkErrorCode,
    SessionHistoryRetention,
    UpgradeMode,
    UpgradeRunnerRequest,
    UpgradeRunnerResponse,
    UploadFileResponse,
    UsageMachineQuotasEntry,
    UsageQuotasResponse
} from '@berry/protocol/apiTypes'

export type {
    AgentState,
    AttachmentMetadata,
    BackgroundTask,
    CodexCollaborationMode,
    ExternalRef,
    GithubPrChecks,
    GithubPrExternalRef,
    GithubPrMerge,
    GithubPrOpenState,
    CopilotAgentMode,
    Metadata,
    PermissionMode,
    Machine,
    MachineHealth,
    PendingRequest,
    PendingRequestKind,
    RunnerState,
    Session,
    SessionPatch,
    SessionSummary,
    SessionSummaryMetadata,
    TeamMember,
    TeamMessage,
    TeamState,
    TeamTask,
    ThreadGoal,
    ThreadGoalStatus,
    TodoItem,
    WorktreeMetadata
} from '@berry/protocol/types'

export type {
    BerrySessionExport,
    BerrySessionExportResponse,
    BerrySessionExportWarning
} from '@berry/protocol/sessionExport'

export type { ForkBoundary, ForkPreviewResponse } from '@berry/protocol/forkBoundary'

export type SessionMetadataSummary = {
    path: string
    host: string
    version?: string
    name?: string
    os?: string
    summary?: { text: string; updatedAt: number }
    machineId?: string
    tools?: string[]
    flavor?: string | null
    startingMode?: 'local' | 'remote' | 'pty' | null
    capabilities?: {
        terminal?: boolean
        conversationHistory?: {
            forkCurrent?: boolean
            forkAtMessage?: boolean
            rewindToMessage?: boolean
        }
    }
    conversationBranch?: NonNullable<Session['metadata']>['conversationBranch']
    conversationHistoryPoints?: Record<string, true>
    conversationHistoryIndexes?: Record<string, number>
    conversationHistoryTurns?: Record<string, string>
    conversationHistoryEntryIds?: Record<string, string>
    claudeRewind?: Metadata['claudeRewind']
    conversationHistoryDiverged?: boolean
    worktree?: WorktreeMetadata
}

export type BuildStamp = {
    version: string
    buildNumber?: number
    gitSha?: string
    builtAt?: string
    channel?: string
    target?: string
}

export type ApiVersionInfo = {
    apiVersion: number
    protocolVersion: number
    eventSchemaVersion: number
}

export type HubHealthResponse = {
    status: string
    apiVersion?: number
    protocolVersion: number
    /**
     * The build this hub is, when the one who installed it said so
     * (`BERRY_BUILD_TAG`): the hub's binary and the page it serves are one file,
     * so this is also the page's version. `null` when nothing set it — the answer
     * to "which build is live" then still needs the file's hash (2026-12-11
     * audit, D8/D4).
     */
    version?: string | null
    /** Short build label echoed by Rust hub `/health` (e.g. git short SHA). */
    build?: string
    /** Structured compile-time build identity for the hub (`2.2-W0-10` / P9). */
    hub?: BuildStamp
    /** Structured API & protocol contract versions served by the hub. */
    api?: ApiVersionInfo
    capabilities?: {
        workGraph?: boolean
        titleSuggestion?: boolean
        /** Calls between runners: a runner of a build that opens a relay socket looks here before it does. */
        modelRelay?: boolean
        timelineRead?: number
        /** History/catch-up/context ranges over `POST /sessions/:id/timeline/query`, independent of `timelineRead`. */
        timelineRange?: number
        /** Batched provisional previews over `POST /sessions/previews`. */
        previewBatch?: number
        /** Saved-tail change verdicts over `POST /sync/check`. */
        changeCheck?: number
    }
}

export type MessageStatus = 'queued' | 'sending' | 'sent' | 'failed'

export type DecryptedMessage = ProtocolDecryptedMessage & {
    status?: MessageStatus
    originalText?: string
    invokedAt?: number | null
    /**
     * Client-only: user force-dismissed an indeterminate queued row while the
     * hub still reported busy. Hidden from the thread's waiting rows and the
     * pending panel, but retained so a later messages-consumed SSE can mark it
     * sent in the thread.
     */
    queueDismissed?: boolean
}

export type FileSearchItem = {
    fileName: string
    filePath: string
    fullPath: string
    fileType: 'file' | 'folder'
    size?: number
    modified?: number
}

export type FileSearchResponse = {
    success: boolean
    files?: FileSearchItem[]
    error?: string
    pathSearch?: boolean
}

export type GitFileStatus = {
    fileName: string
    filePath: string
    fullPath: string
    status: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'conflicted'
    isStaged: boolean
    linesAdded: number
    linesRemoved: number
    oldPath?: string
}

export type GitStatusFiles = {
    stagedFiles: GitFileStatus[]
    unstagedFiles: GitFileStatus[]
    branch: string | null
    totalStaged: number
    totalUnstaged: number
}

export type SkillSummary = {
    name: string
    description?: string
}

export type SkillsResponse = {
    success: boolean
    skills?: SkillSummary[]
    error?: string
}

export type PushSubscriptionKeys = {
    p256dh: string
    auth: string
}

export type PushSubscriptionPayload = {
    endpoint: string
    keys: PushSubscriptionKeys
}

export type PushUnsubscribePayload = {
    endpoint: string
}

export type PushVapidPublicKeyResponse = {
    publicKey: string
}

export type CodexDesktopScriptResponse = {
    success: boolean
    message?: string
    pid?: number
    command?: string
    script?: string
    cwd?: string
    output?: string
    error?: string
    codexDesktopRunning?: boolean
    codexClientAvailable?: boolean
    // 中文注释：多选导入时返回实际处理完成的 Codex 会话数量，用于前端提示本次导入条数。
    syncedCount?: number
    // 中文注释：这里存放本次导入对应的 Codex thread ID 列表，方便日志和排查 direct import 结果。
    sessionIds?: string[]
    berrySessionIds?: string[]
}

export type CodexLocalSessionSummary = {
    id: string
    title: string
    lastUserMessage?: string | null
    cwd?: string | null
    file: string
    modifiedAt: number
    originator?: string | null
    cliVersion?: string | null
    source?: string | null
    threadSource?: string | null
    forkedFromId?: string | null
}

export type CodexLocalSessionsResponse = {
    success: true
    sessions: CodexLocalSessionSummary[]
    machineId?: string
} | {
    success: false
    error: string
    sessions: []
    machineId?: string
}

export type PiLocalSessionSummary = {
    id: string
    title: string
    lastUserMessage?: string | null
    cwd?: string | null
    file: string
    modifiedAt: number
    model?: string | null
    thinkingLevel?: string | null
    leafEntryId?: string | null
    messageCount: number
    berrySessionId?: string
    importState?: 'importing' | 'complete' | 'failed' | 'diverged'
}

export type PiLocalSessionsResponse = {
    success: true
    sessions: PiLocalSessionSummary[]
    machineId: string
} | {
    success: false
    error: string
    sessions: []
    machineId?: string
}

export type PiImportResult = {
    piSessionId: string
    berrySessionId?: string
    action?: 'created' | 'updated' | 'unchanged'
    appended?: number
    error?: { code: string; message: string }
}

export type PiImportSessionsResponse = {
    success: boolean
    results: PiImportResult[]
    machineId?: string
    error?: string
}

export type ClaudeLocalSessionSummary = {
    id: string
    title: string
    lastUserMessage?: string | null
    cwd?: string | null
    file: string
    modifiedAt: number
    messageCount?: number
    berrySessionId?: string
}

export type ClaudeLocalSessionsResponse = {
    success: true
    sessions: ClaudeLocalSessionSummary[]
    machineId: string
} | {
    success: false
    error: string
    sessions: []
    machineId?: string
}

export type ClaudeImportResult = {
    claudeSessionId: string
    berrySessionId?: string
    action?: 'created' | 'updated' | 'unchanged'
    appended?: number
    error?: { code: string; message: string }
}

export type ClaudeImportSessionsResponse = {
    success: boolean
    results: ClaudeImportResult[]
    machineId?: string
    error?: string
}

export type CursorLocalSessionSummary = {
    id: string
    title: string
    lastUserMessage?: string | null
    cwd?: string | null
    file: string
    modifiedAt: number
    messageCount?: number
    berrySessionId?: string
    sourceFormat?: string | null
    sizeBytes?: number | null
}

export type CursorLocalSessionsResponse = {
    success: true
    sessions: CursorLocalSessionSummary[]
    machineId: string
} | {
    success: false
    error: string
    sessions: []
    machineId?: string
}

export type CursorImportResult = {
    cursorSessionId: string
    berrySessionId?: string
    action?: 'created' | 'updated' | 'unchanged'
    appended?: number
    error?: { code: string; message: string }
}

export type CursorImportSessionsResponse = {
    success: boolean
    results: CursorImportResult[]
    machineId?: string
    error?: string
}

export type OpencodeLocalSessionSummary = {
    id: string
    title: string
    lastUserMessage?: string | null
    cwd?: string | null
    file: string
    modifiedAt: number
    berrySessionId?: string
}

export type OpencodeLocalSessionsResponse = {
    success: true
    sessions: OpencodeLocalSessionSummary[]
    machineId: string
} | {
    success: false
    error: string
    sessions: []
    machineId?: string
}

export type OpencodeImportResult = {
    opencodeSessionId: string
    berrySessionId?: string
    action?: 'created' | 'updated' | 'unchanged'
    appended?: number
    error?: { code: string; message: string }
}

export type OpencodeImportSessionsResponse = {
    success: boolean
    results: OpencodeImportResult[]
    machineId?: string
    error?: string
}

/** One DSH session as the hub LISTS it: display extras are flattened and
 *  `launch` is stripped (hub createLocalSessionRoutes). */
export type DshLocalSessionSummary = {
    id: string
    title: string
    lastUserMessage?: string | null
    cwd?: string | null
    file: string
    modifiedAt: number
    /** Turns the native session ran. */
    turns?: number | null
    /** Readable model id (parsed from the opaque picker value). */
    model?: string | null
    berrySessionId?: string
}

export type DshLocalSessionsResponse = {
    success: true
    sessions: DshLocalSessionSummary[]
    machineId: string
} | {
    success: false
    error: string
    sessions: []
    machineId?: string
}

export type DshImportResult = {
    dshSessionId: string
    berrySessionId?: string
    action?: 'created' | 'updated' | 'unchanged'
    appended?: number
    error?: { code: string; message: string }
}

export type DshImportSessionsResponse = {
    success: boolean
    results: DshImportResult[]
    machineId?: string
    error?: string
}


export type CodexArchiveSessionResponse = {
    success: true
    archivedPath: string
    machineId?: string
} | {
    success: false
    error: string
    machineId?: string
}

export type CodexDesktopSyncRequest = {
    // 中文注释：前端弹窗直接提交 Codex thread ID，后端会按这些 transcript 直接导入到 Berry Bot。
    sessionIds: string[]
    cwd?: string | null
    machineId?: string | null
    model?: string | null
    modelReasoningEffort?: string | null
    serviceTier?: string | null
    collaborationMode?: CodexCollaborationMode
    yolo?: boolean
}

export type CodexDesktopStatusResponse = {
    success: true
    codexDesktopRunning: boolean
    codexClientAvailable: boolean
}

export type CodexDuplicateSessionGroup = {
    codexSessionId: string
    berrySessionIds: string[]
    canonicalSessionId?: string
    removedSessionIds?: string[]
}

export type CodexDuplicateSessionsResponse = {
    success: true
    // 中文注释：这里只返回本次选中导入的 codexSessionId 中检测出来的重复会话，不包含未勾选的其它会话。
    duplicates: CodexDuplicateSessionGroup[]
} | {
    success: false
    error: string
}

export type CodexMergeDuplicateSessionsResponse = {
    success: true
    merged: CodexDuplicateSessionGroup[]
    mergedCount: number
} | {
    success: false
    error: string
}

export type VisibilityPayload = {
    subscriptionId: string
    visibility: 'visible' | 'hidden'
}

export type SyncEvent = ProtocolSyncEvent
