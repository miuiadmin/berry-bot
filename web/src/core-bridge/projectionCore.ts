/**
 * Pure projections: Berry Protocol v1 camelCase wire shapes → the minimal
 * legacy Web models consumed by the old `web/` shell.
 *
 * This module intentionally has no imports (no React, no stores, no old
 * `client.ts`, no zod): every input is a plain JSON value and unknown /
 * missing fields are tolerated. Field mappings follow
 * `文档/技术调研/Berry-旧Web改造-W1桥接设计.md` §4 and
 * `rust/crates/berry-client-core/src/view.rs` + `berry-protocol/src/records.rs`.
 */

// ---------------------------------------------------------------------------
// New-protocol wire types (all optional: parsed JSON may be partial / hostile)
// ---------------------------------------------------------------------------

export interface EventCursor {
    epoch: number
    seq: number
}

export interface SessionStatusLineSegmentLike {
    kind?: string
    count?: number | null
    total?: number | null
    severity?: string | null
    code?: string | null
    params?: Record<string, unknown> | null
}

export interface SessionStatusSummaryLike {
    activity?: string
    phase?: string | null
    foregroundRunning?: boolean
    backgroundRunning?: number
    backgroundWaiting?: number
    subagentsRunning?: number
    subagentsWaiting?: number
    workflowsRunning?: number
    permissionsPending?: number
    questionsPending?: number
    goalActive?: boolean
    goalProgress?: { current?: number; total?: number; unit?: string } | null
    tasksCompleted?: number
    tasksTotal?: number
    scheduledActive?: number
    contextPercent?: number | null
    activeNoticeSeverity?: string | null
    line?: SessionStatusLineSegmentLike[]
}

export interface SessionStatusActivityItemLike {
    id?: string
    kind?: string
    title?: string
    command?: string | null
    cwd?: string | null
    status?: string
    phase?: string
    awaited?: boolean
    needsUserAction?: boolean
    startedAt?: number | null
    settledAt?: number | null
    exitCode?: number | null
    outputPath?: string | null
    progress?: unknown
    model?: string | null
    tokens?: number | null
    provenance?: string | null
}

export interface SessionStatusLike {
    summary?: SessionStatusSummaryLike
    turn?: Record<string, unknown> | null
    goal?: Record<string, unknown> | null
    plan?: Record<string, unknown> | null
    items?: SessionStatusActivityItemLike[]
    background?: unknown[]
    subagents?: unknown[]
    workflows?: unknown[]
    waiting?: {
        permissions?: unknown[]
        questions?: unknown[]
        promptWait?: { waiting?: boolean; reason?: string | null; since?: number | null } | null
    } | null
    activeNotices?: Array<{ noticeId?: string; code?: string; severity?: string; lifecycle?: string; message?: string | null; title?: string | null }>
    scheduledTasks?: Array<{ taskId?: string; title?: string | null; status?: string | null; nextRunAt?: number | null }>
    updatedAt?: number
}

export interface SessionDtoLike {
    id?: string
    namespace?: string
    machineId?: string | null
    /** The hub's verdict on whether the session can take a prompt now. */
    availability?: unknown
    tag?: string | null
    agent?: string | null
    model?: string | null
    cwd?: string | null
    status?: string | null
    title?: string | null
    titleLocked?: boolean
    pinned?: boolean
    pinnedAt?: number | null
    unreadCount?: number | null
    lastReadSeq?: number | null
    permissionMode?: string | null
    interactionMode?: string | null
    epoch?: number
    lastSeq?: number
    createdAt?: number
    updatedAt?: number
    lastEventAt?: number | null
    metadata?: Record<string, unknown> | null
    statusSummary?: SessionStatusSummaryLike | null
}

/**
 * What the hub states about a session right now: `ready`, or `unavailable`
 * with the one thing that keeps it from taking a prompt — `session_archived`,
 * `no_machine`, `machine_offline` or `agent_unsupported`.
 */
export interface SessionAvailability {
    state: string
    reason: string | null
}

export interface NormalizedSessionDto {
    id: string
    namespace: string
    machineId: string | null
    /** `null` when the hub stated nothing (a hub that predates the field). */
    availability: SessionAvailability | null
    tag: string | null
    agent: string | null
    model: string | null
    cwd: string | null
    status: string | null
    title: string | null
    titleLocked: boolean
    pinned: boolean
    pinnedAt: number | null
    /** Global pin, kept in metadata (`globalPinned`) on the Rust hub. */
    globalPinned?: boolean
    unreadCount: number | null
    lastReadSeq: number | null
    /** Per-caller "mark unread" choice (cleared by marking read). */
    manualUnread?: boolean
    /** Monotonic read-state version from the hub. */
    readStateVersion?: number | null
    permissionMode: string | null
    interactionMode: string | null
    epoch: number
    lastSeq: number
    createdAt: number
    updatedAt: number
    lastEventAt: number | null
    /** The user's latest prompt time: the list's ordering clock (absent before any input). */
    lastUserMessageAt: number | null
    metadata: Record<string, unknown> | null
    /** The session's active tasks and when the earliest is due (`null` when the hub stated nothing). */
    activeTaskCount: number | null
    nextTaskRunAt: number | null
    /** Whether a turn is running (or a dispatched prompt waits for the runner). */
    thinking?: boolean
    activeTurnId?: string | null
    activeTurnStatus?: string | null
    activeTurnStartedAt?: number | null
    statusSummary?: SessionStatusSummaryLike | null
    /** Set by the bridge, not the hub: the journal seq of the latest transcript change it has seen in the
     *  session's current epoch (`null` when it has seen none). Events that only change a session's status — a
     *  turn ending, a prompt settling — leave it alone, so they are not new reading. */
    transcriptSeq?: number | null
}

export interface SessionListItem {
    id: string
    namespace: string
    title: string | null
    status: string | null
    epoch: number
    lastSeq: number
    pinned: boolean
    pinnedAt: number | null
    unreadCount: number
    lastReadSeq: number | null
    permissionMode: string | null
    interactionMode: string | null
    tag: string | null
    machineId: string | null
    agent: string | null
    model: string | null
    cwd: string | null
    titleLocked: boolean
    createdAt: number
    updatedAt: number
    lastEventAt: number | null
}

export interface ToolCallRecordLike {
    callId?: string
    nativeCallId?: string | null
    name?: string | null
    nativeName?: string | null
    title?: string | null
    kind?: string
    status?: string
    scope?: string | null
    input?: unknown
    output?: unknown
    changes?: unknown[]
    progress?: unknown
    exitCode?: number | null
    error?: string | null
}

export interface PermissionOptionLike {
    optionId?: string
    name?: string
    kind?: string
}

export interface PermissionRequestLike {
    requestId?: string
    sessionId?: string
    turnId?: string
    toolCallId?: string | null
    /** `approval` | `question` | `plan` | `mode` | `elicitation` */
    kind?: string | null
    title?: string | null
    description?: string | null
    input?: unknown
    options?: PermissionOptionLike[]
    outlivesTurn?: boolean | null
}

export interface QuestionRecordLike {
    requestId?: string
    sessionId?: string
    turnId?: string
    toolCallId?: string | null
    prompt?: string | null
    fields?: unknown
}

export interface TimelineMessageLike {
    id?: string
    role?: string
    kind?: string
    text?: string
    turnId?: string | null
    seq?: number | null
    timestamp?: number | null
    streamId?: string | null
    localId?: string | null
    origin?: string | null
}

export interface StreamBufferLike {
    streamId?: string
    kind?: string
    text?: string
    revision?: number
    offset?: number
    itemId?: string | null
    turnId?: string | null
    needsResync?: boolean
    seq?: number | null
}

export interface TurnStateLike {
    turnId?: string
    startedAt?: number | null
    endedAt?: number | null
    outcome?: string | null
    stopReason?: string | null
    status?: string | null
    model?: string | null
}

export interface PlanEntryLike {
    id?: string | null
    content?: string
    status?: string | null
    priority?: string | null
    activeForm?: string | null
}

export interface PlanRecordLike {
    planId?: string
    kind?: string | null
    status?: string | null
    entries?: PlanEntryLike[] | null
    markdown?: string | null
    source?: string | null
}

export interface BackgroundTaskRecordLike {
    taskId?: string
    kind?: string
    label?: string | null
    description?: string | null
    command?: string | null
    status?: string
    startedAt?: number | null
    settledAt?: number | null
}

export interface PromptStateLike {
    key?: string
    clientMessageId?: string | null
    localId?: string | null
    text?: string | null
    status?: string
    reason?: string | null
    verdict?: string | null
    timestamp?: number | null
    seq?: number | null
}

export interface SessionModeInfoLike {
    mode?: string | null
    permissionMode?: string | null
    interactionMode?: string | null
}

export interface PromptWaitLike {
    waiting?: boolean
    reason?: string | null
    since?: number | null
    machineBusy?: number | null
    machineCapacity?: number | null
    sessionId?: string | null
    timestamp?: number | null
    seq?: number | null
}

export interface UsageLike {
    model?: string | null
    inputTokens?: number
    outputTokens?: number
    totalTokens?: number | null
    [key: string]: unknown
}

export interface SessionViewLike {
    sessionId?: string
    epoch?: number
    cursor?: EventCursor | null
    lastSeq?: number
    title?: string | null
    state?: string | null
    mode?: SessionModeInfoLike | null
    needsResync?: boolean
    resyncReason?: string | null
    messages?: TimelineMessageLike[]
    streams?: StreamBufferLike[]
    tools?: ToolCallRecordLike[]
    pendingPermissions?: PermissionRequestLike[]
    questions?: QuestionRecordLike[]
    plan?: PlanRecordLike | null
    goal?: unknown
    goalCommands?: unknown[]
    workflows?: unknown[]
    background?: BackgroundTaskRecordLike[]
    subagents?: unknown[]
    usage?: UsageLike | null
    usageRoundSummaries?: unknown[]
    rateLimit?: unknown
    activeTurn?: TurnStateLike | null
    turns?: TurnStateLike[]
    errors?: unknown[]
    notices?: unknown[]
    compactions?: unknown[]
    prompts?: PromptStateLike[]
    waiting?: PromptWaitLike | null
    images?: unknown[]
    diffs?: unknown[]
    status?: SessionStatusLike | null
}

export interface NormalizedSessionView {
    sessionId: string
    epoch: number
    cursor: EventCursor | null
    lastSeq: number
    title: string | null
    state: string | null
    mode: SessionModeInfoLike | null
    needsResync: boolean
    resyncReason: string | null
    messages: TimelineMessageLike[]
    streams: StreamBufferLike[]
    tools: ToolCallRecordLike[]
    pendingPermissions: PermissionRequestLike[]
    questions: QuestionRecordLike[]
    plan: PlanRecordLike | null
    goal: unknown
    goalCommands: unknown[]
    workflows: unknown[]
    background: BackgroundTaskRecordLike[]
    subagents: unknown[]
    usage: UsageLike | null
    usageRoundSummaries: unknown[]
    rateLimit: unknown
    activeTurn: TurnStateLike | null
    turns: TurnStateLike[]
    errors: unknown[]
    notices: unknown[]
    compactions: unknown[]
    prompts: PromptStateLike[]
    waiting: PromptWaitLike | null
    images: unknown[]
    diffs: unknown[]
    files?: unknown[]
    status?: SessionStatusLike | null
}

export interface MessageDtoLike {
    id?: string
    sessionId?: string
    seq?: number
    localId?: string | null
    role?: string | null
    content?: unknown
    createdAt?: number
    invokedAt?: number | null
    deliveryState?: string
}

export interface SnapshotStateLike {
    [key: string]: unknown
}

export interface SnapshotResponseLike {
    session?: SessionDtoLike
    cursor?: EventCursor
    recentEvents?: unknown[]
    state?: SnapshotStateLike | null
}

export interface SessionListResponseLike {
    sessions?: SessionDtoLike[]
    nextCursor?: string | null
}

export interface CommandResponseLike {
    commandId?: string
    state?: string
    error?: string | null
}

export interface HealthResponseLike {
    status?: string
    version?: string
    protocolVersion?: number
    apiVersion?: number
    dbOk?: boolean
}

// ---------------------------------------------------------------------------
// Legacy (old Web) minimal models
// ---------------------------------------------------------------------------

export type PendingRequestKind = 'permission' | 'input'

export interface LegacyReadState {
    readRevision: number
    manualUnread: boolean
    version: number
}

export interface LegacySessionSummaryMetadata {
    name?: string
    titleLocked?: boolean
    path: string
    machineId?: string
    summary?: { text: string }
    promptTitle?: string
    flavor?: string | null
    worktree?: unknown
    agentSessionId?: string
    codexImportedAt?: number | null
    lifecycleState?: string
    externalRefs?: unknown
    conversationHistory?: unknown
    berryMcpUrl?: string
    lastModelError?: unknown
}

export interface LegacyPendingRequest {
    id: string
    kind: PendingRequestKind
    tool: string
    since: number
}

export interface LegacySessionSummary {
    contentRevision: number
    readState: LegacyReadState
    hasConversationContent: boolean
    id: string
    active: boolean
    thinking: boolean
    activeAt: number
    activeTurnStartedAt?: number | null
    updatedAt: number
    createdAt: number
    lastUserMessageAt?: number
    pinned: boolean
    globalPinned: boolean
    metadata: LegacySessionSummaryMetadata
    metadataVersion: number
    agentStateVersion: number
    todosUpdatedAt: number
    todoProgress: { completed: number; total: number } | null
    pendingRequestsCount: number
    pendingRequestKinds: PendingRequestKind[]
    pendingRequests: LegacyPendingRequest[]
    backgroundTaskCount: number
    derivedToolWork: boolean
    futureScheduledMessageCount: number
    nextScheduledAt: number | null
    activeTaskCount: number
    nextTaskRunAt: number | null
    promptWait: { reason: string; since: number } | null
    attachedJob: null
    attachedJobUpdatedAt: number
    model: string | null
    modelReasoningEffort: string | null
    effort: string | null
    statusSummary?: SessionStatusSummaryLike | null
}

export interface LegacyAgentStatePermissionOption {
    optionId: string
    name?: string
    kind?: string
}

export interface LegacyAgentStateRequest {
    tool: string
    toolCallId?: string
    arguments: unknown
    createdAt: number | null
    options?: LegacyAgentStatePermissionOption[]
}

export interface LegacyAgentStateCompletedRequest {
    tool: string
    toolCallId?: string
    arguments?: unknown
    createdAt?: number | null
    completedAt?: number | null
    status: 'canceled' | 'denied' | 'approved' | 'resolved'
    reason?: string
    mode?: string
    decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort'
    allowTools?: string[]
    options?: LegacyAgentStatePermissionOption[]
    answers?: unknown
}

export interface LegacyAgentState {
    controlledByUser: boolean
    codexPlanProposalId: string | null
    steeringActive: boolean | null
    startingMode: 'local' | 'remote' | 'pty' | null
    requests: Record<string, LegacyAgentStateRequest>
    completedRequests: Record<string, LegacyAgentStateCompletedRequest>
}

export interface LegacySessionMetadata extends LegacySessionSummaryMetadata {
    host: string
    [key: string]: unknown
}

export interface LegacyTodoItem {
    content: string
    status: 'pending' | 'in_progress' | 'completed'
    priority: 'high' | 'medium' | 'low'
    id: string
    activeForm?: string
}

export interface LegacyBackgroundTask {
    id: string
    type: string
    description: string
}

export interface LegacySession {
    contentRevision: number
    prunedBeforeSeq?: number
    readState: LegacyReadState
    lastUserMessageAt?: number
    hasConversationContent: boolean
    id: string
    namespace: string
    seq: number
    createdAt: number
    updatedAt: number
    pinned: boolean
    globalPinned: boolean
    active: boolean
    activeAt: number
    metadata: LegacySessionMetadata
    metadataVersion: number
    agentState: LegacyAgentState
    agentStateVersion: number
    thinking: boolean
    thinkingAt: number
    activeTurnStartedAt: number | null
    backgroundTaskCount: number
    backgroundTasks: LegacyBackgroundTask[]
    derivedToolWork: boolean
    promptWait: { reason: string; since: number } | null
    todos?: LegacyTodoItem[]
    model: string | null
    modelReasoningEffort: string | null
    effort: string | null
    serviceTier: string | null
    permissionMode?: string
    collaborationMode?: 'default' | 'plan'
    todosUpdatedAt: number
    status?: SessionStatusLike | null
}

export interface LegacyMessageItem {
    id: string
    seq: number | null
    localId: string | null
    content: unknown
    createdAt: number
    invokedAt: number | null
    /** On a user row that is a scheduled send still waiting for its time: when it is to go out. */
    scheduledAt?: number | null
    status?: 'queued' | 'sending' | 'sent' | 'failed'
    deliveryState?: 'indeterminate'
    /** With `deliveryState: 'indeterminate'`: what the hub could establish. */
    deliveryVerdict?: 'unknown' | 'absent' | 'lost'
    /** Convenience summary derived from the role-wrapped envelope. */
    role: 'user' | 'assistant' | 'system'
    text: string | null
    /** On a row the bridge hands over as it arrives: the journal seq of the event that produced it. The old
     *  Web takes a rendered row's revision as reading, so a chat followed at its tail stays read. */
    contentRevision?: number
}

/** Alias used by W0/W1 docs ("MessageItem"). */
export type MessageItem = LegacyMessageItem

export interface LegacyToolItem {
    id: string
    callId: string
    toolCallId: string
    nativeCallId: string | null
    name: string
    title: string | null
    kind: string
    status: string
    scope: string | null
    input: unknown
    output: unknown
    error: string | null
    exitCode: number | null
}

export interface LegacyPermissionItem extends LegacyAgentStateRequest {
    id: string
    title?: string | null
    description?: string | null
}

export interface LegacyAskQuestionOption {
    id?: string
    label: string
    description: string | null
}

export interface LegacyAskQuestion {
    id?: string
    header: string | null
    question: string
    options: LegacyAskQuestionOption[]
    multiSelect: boolean
    allowFreeText: boolean
}

export interface LegacyQuestionArguments {
    questions: LegacyAskQuestion[]
    prompt?: string
    __rawFields?: unknown
}

export interface LegacyQuestionItem extends LegacyAgentStateRequest {
    id: string
}

export interface LegacySessionStatus {
    sessionId: string
    active: boolean
    thinking: boolean
    needsResync: boolean
    resyncReason: string | null
    epoch: number
    lastSeq: number
    activeTurnId: string | null
    activeTurnStatus: string | null
    pendingPermissionCount: number
    pendingQuestionCount: number
    pendingRequestsCount: number
    backgroundTaskCount: number
    derivedToolWork: boolean
    streamCount: number
    permissionMode: string | null
    interactionMode: string | null
    state: string | null
}

export interface CoreSessionViewModel {
    sessionId: string
    raw: NormalizedSessionView
    summary: LegacySessionSummary
    session: LegacySession
    messages: LegacyMessageItem[]
    tools: LegacyToolItem[]
    permissions: LegacyPermissionItem[]
    questions: LegacyQuestionItem[]
    agentState: LegacyAgentState
    status: LegacySessionStatus
}

// ---------------------------------------------------------------------------
// Projection context (bridge-maintained logs; purely optional)
// ---------------------------------------------------------------------------

export interface ResolvedRecordLike {
    requestId?: string
    /** `resolved` | `cancelled` */
    resolution?: string
    optionId?: string | null
    outcome?: string | null
    reason?: string | null
    answers?: unknown
    /** Resolved payload for permission records that carried no input at request time. */
    payload?: unknown
    timestamp?: number | null
    toolCallId?: string | null
    title?: string | null
    input?: unknown
    options?: PermissionOptionLike[]
    prompt?: string | null
    fields?: unknown
    tool?: string | null
}

export interface ResolvedLogContainer {
    permissions?: ReadonlyMap<string, ResolvedRecordLike> | Readonly<Record<string, ResolvedRecordLike>>
    questions?: ReadonlyMap<string, ResolvedRecordLike> | Readonly<Record<string, ResolvedRecordLike>>
}

export interface ProjectionContext {
    now?: number
    pendingSeenAt?: ReadonlyMap<string, number> | Readonly<Record<string, number>>
    resolved?: ResolvedLogContainer
    /** Online machine ids for the current caller. Used only for a session
     * whose DTO states no `availability` (a hub that predates the field): an
     * active session whose machine is in the set is taken as attached. */
    onlineMachineIds?: ReadonlySet<string>
}

// ---------------------------------------------------------------------------
// Small tolerant helpers
// ---------------------------------------------------------------------------

export const PERMISSION_MODES: ReadonlySet<string> = new Set([
    'default',
    'acceptEdits',
    'auto',
    'bypassPermissions',
    'plan',
    'ask',
    'debug',
    'autoReview',
    'read-only',
    'safe-yolo',
    'yolo',
    'request-review',
    'always-proceed'
])

export const CODEX_COLLABORATION_MODES: ReadonlySet<string> = new Set(['default', 'plan'])

export const INPUT_REQUEST_TOOLS: ReadonlySet<string> = new Set([
    'AskUserQuestion',
    'ask_user_question',
    'CursorAskQuestion',
    'cursor_ask_question',
    'ExitPlanMode',
    'exit_plan_mode',
    'request_user_input'
])

export const ACTIVE_BACKGROUND_STATUSES: ReadonlySet<string> = new Set([
    'running',
    'monitoring',
    'waiting',
    'blocked'
])

export const OPEN_TOOL_STATUSES: ReadonlySet<string> = new Set([
    'pending',
    'in_progress',
    'awaiting_approval'
])

export const PENDING_REQUEST_SUMMARY_CAP = 5

export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function asString(value: unknown): string | null {
    return typeof value === 'string' ? value : null
}

export function nonEmptyString(value: unknown): string | null {
    if (typeof value !== 'string') return null
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : null
}

export function asNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function asBoolean(value: unknown): boolean | null {
    return typeof value === 'boolean' ? value : null
}

export function asRecord(value: unknown): Record<string, unknown> | null {
    return isRecord(value) ? value : null
}

export function asRecords<T>(value: unknown): T[] {
    if (!Array.isArray(value)) return []
    return value.filter(isRecord) as unknown as T[]
}

export function safeJsonStringify(value: unknown): string {
    try {
        const text = JSON.stringify(value)
        return text === undefined ? String(value) : text
    } catch {
        return String(value)
    }
}

export function classifyKind(tool: string): PendingRequestKind {
    return INPUT_REQUEST_TOOLS.has(tool) ? 'input' : 'permission'
}

// ---------------------------------------------------------------------------
// Normalisation
// ---------------------------------------------------------------------------

export function normalizeCursor(value: unknown): EventCursor | null {
    if (!isRecord(value)) return null
    const epoch = asNumber(value.epoch)
    const seq = asNumber(value.seq)
    if (epoch === null || seq === null) return null
    return { epoch, seq }
}

export function normalizeSessionDto(raw: unknown, fallbackView?: NormalizedSessionView | SessionViewLike | null): NormalizedSessionDto {
    const source = asRecord(raw) ?? {}
    const view = fallbackView && isRecord(fallbackView) ? (fallbackView as unknown as Record<string, unknown>) : {}
    const metadata = asRecord(source.metadata)
    const viewLastSeq = asNumber(view.lastSeq)
    const viewEpoch = asNumber(view.epoch)
    const titleRaw = source.title
    const title = typeof titleRaw === 'string' ? titleRaw : null
    const fallbackTitle = typeof view.title === 'string' ? view.title : null
    const createdAt = asNumber(source.createdAt) ?? 0
    const updatedAt = asNumber(source.updatedAt) ?? 0
    return {
        id: asString(source.id) ?? asString(view.sessionId) ?? '',
        namespace: asString(source.namespace) ?? 'default',
        machineId: asString(source.machineId),
        availability: normalizeAvailability(source.availability),
        tag: asString(source.tag),
        agent: asString(source.agent),
        model: asString(source.model),
        cwd: asString(source.cwd),
        status: asString(source.status),
        title: title ?? fallbackTitle,
        titleLocked: asBoolean(source.titleLocked) ?? false,
        pinned: asBoolean(source.pinned) ?? false,
        pinnedAt: asNumber(source.pinnedAt),
        globalPinned: metadata?.globalPinned === true,
        unreadCount: asNumber(source.unreadCount),
        lastReadSeq: asNumber(source.lastReadSeq),
        manualUnread: asBoolean(source.manualUnread) ?? false,
        readStateVersion: asNumber(source.readStateVersion),
        permissionMode: asString(source.permissionMode),
        interactionMode: asString(source.interactionMode),
        epoch: asNumber(source.epoch) ?? viewEpoch ?? 0,
        lastSeq: asNumber(source.lastSeq) ?? viewLastSeq ?? 0,
        createdAt,
        updatedAt,
        lastEventAt: asNumber(source.lastEventAt),
        lastUserMessageAt: asNumber(source.lastUserMessageAt),
        metadata: metadata ? { ...metadata } : null,
        activeTaskCount: asNumber(source.activeTaskCount),
        nextTaskRunAt: asNumber(source.nextTaskRunAt),
        thinking: typeof source.thinking === 'boolean' ? source.thinking : undefined,
        activeTurnId: asString(source.activeTurnId),
        activeTurnStatus: asString(source.activeTurnStatus),
        activeTurnStartedAt: asNumber(source.activeTurnStartedAt),
        statusSummary: asRecord(source.statusSummary) ? source.statusSummary as unknown as SessionStatusSummaryLike : null,
        transcriptSeq: asNumber(source.transcriptSeq)
    }
}

/** `null` unless the hub stated an availability object; an object without a
 *  usable `state` is kept as `unknown`, which is not `ready`. */
export function normalizeAvailability(value: unknown): SessionAvailability | null {
    if (!isRecord(value)) return null
    return { state: nonEmptyString(value.state) ?? 'unknown', reason: nonEmptyString(value.reason) }
}

export function normalizeSessionView(raw: unknown): NormalizedSessionView | null {
    if (!isRecord(raw)) return null
    const src = raw
    return {
        sessionId: asString(src.sessionId) ?? '',
        epoch: asNumber(src.epoch) ?? 0,
        cursor: normalizeCursor(src.cursor),
        lastSeq: asNumber(src.lastSeq) ?? 0,
        title: asString(src.title),
        state: asString(src.state),
        mode: asRecord(src.mode) as unknown as SessionModeInfoLike | null,
        needsResync: asBoolean(src.needsResync) ?? false,
        resyncReason: asString(src.resyncReason),
        messages: asRecords<TimelineMessageLike>(src.messages),
        streams: asRecords<StreamBufferLike>(src.streams),
        tools: asRecords<ToolCallRecordLike>(src.tools),
        pendingPermissions: asRecords<PermissionRequestLike>(src.pendingPermissions),
        questions: asRecords<QuestionRecordLike>(src.questions),
        plan: asRecord(src.plan) as unknown as PlanRecordLike | null,
        goal: src.goal,
        goalCommands: Array.isArray(src.goalCommands) ? src.goalCommands : [],
        workflows: Array.isArray(src.workflows) ? src.workflows : [],
        background: asRecords<BackgroundTaskRecordLike>(src.background),
        subagents: Array.isArray(src.subagents) ? src.subagents : [],
        usage: asRecord(src.usage) as unknown as UsageLike | null,
        usageRoundSummaries: Array.isArray(src.usageRoundSummaries) ? src.usageRoundSummaries : [],
        rateLimit: src.rateLimit,
        activeTurn: asRecord(src.activeTurn) as unknown as TurnStateLike | null,
        turns: asRecords<TurnStateLike>(src.turns),
        errors: Array.isArray(src.errors) ? src.errors : [],
        notices: Array.isArray(src.notices) ? src.notices : [],
        compactions: Array.isArray(src.compactions) ? src.compactions : [],
        prompts: asRecords<PromptStateLike>(src.prompts),
        waiting: asRecord(src.waiting) as unknown as PromptWaitLike | null,
        images: Array.isArray(src.images) ? src.images : [],
        diffs: Array.isArray(src.diffs) ? src.diffs : [],
        files: Array.isArray(src.files) ? src.files : [],
        status: asRecord(src.status) ? src.status as unknown as SessionStatusLike : null
    }
}

// ---------------------------------------------------------------------------
// Context lookup helpers
// ---------------------------------------------------------------------------

export function mapLookup<T>(container: ReadonlyMap<string, T> | Readonly<Record<string, T>> | undefined, key: string): T | undefined {
    if (!container) return undefined
    if (container instanceof Map) return container.get(key) as T | undefined
    const record = container as Readonly<Record<string, T>>
    return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined
}

export function getSeenAt(ctx: ProjectionContext | undefined, id: string): number | undefined {
    const raw = ctx?.pendingSeenAt
    if (!raw) return undefined
    if (raw instanceof Map) {
        const value = raw.get(id)
        return typeof value === 'number' && Number.isFinite(value) ? value : undefined
    }
    const value = (raw as Readonly<Record<string, number>>)[id]
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

// ---------------------------------------------------------------------------
// Metadata projection
// ---------------------------------------------------------------------------

export const AGENT_SESSION_ID_FIELD_BY_FLAVOR: Record<string, string> = {
    claude: 'claudeSessionId',
    codex: 'codexSessionId',
    gemini: 'geminiSessionId',
    opencode: 'opencodeSessionId',
    grok: 'grokSessionId',
    agy: 'agySessionId',
    cursor: 'cursorSessionId',
    kimi: 'kimiSessionId',
    copilot: 'copilotSessionId',
    pi: 'piSessionId',
    dsh: 'dshSessionId',
    hermes: 'hermesSessionId',
    berry: 'berrySessionId'
}

export function projectMetadataNormalized(dto: NormalizedSessionDto, view: NormalizedSessionView | null): LegacySessionMetadata {
    const base: Record<string, unknown> = dto.metadata ? { ...dto.metadata } : {}
    const path = nonEmptyString(dto.cwd) ?? asString(base.path) ?? ''
    const host = asString(base.host) ?? ''
    const name = dto.title ?? (typeof base.name === 'string' ? base.name : undefined)
    const titleLocked = dto.titleLocked
    const machineId = dto.machineId ?? (typeof base.machineId === 'string' ? base.machineId : undefined)
    const flavor = dto.agent ?? (typeof base.flavor === 'string' ? base.flavor : null)
    const lifecycleState = dto.status === 'archived' ? 'archived' : (resolveActiveTurn(dto, view) ? 'running' : 'idle')
    // Berry 2.1 (`WB-P3` P1 & `WB-P6`): every Rust Hub session supports
    // epoch-based fork/rewind via /fork & /rewind and concurrent multi-client
    // observation. Synthesize defaults unless metadata explicitly overrides them.
    const rawCaps = isRecord(base.capabilities) ? base.capabilities : {}
    const defaultConvHistory = {
        supported: true,
        forkCurrent: true,
        forkAtMessage: true,
        rewindToMessage: true,
        forkLatestCompleted: true
    }
    const capabilities: Record<string, unknown> = {
        ...rawCaps,
        concurrentClients: typeof rawCaps.concurrentClients === 'boolean' ? rawCaps.concurrentClients : true,
        conversationHistory: isRecord(rawCaps.conversationHistory)
            ? { ...defaultConvHistory, ...rawCaps.conversationHistory }
            : defaultConvHistory
    }

    const result: LegacySessionMetadata = {
        ...base,
        path,
        host,
        titleLocked,
        lifecycleState,
        lifecycleStateSince: dto.updatedAt,
        capabilities
    }
    if (name !== undefined) result.name = name
    if (machineId !== undefined) result.machineId = machineId
    result.flavor = flavor
    return result
}

export function projectMetadata(rawDto: unknown, rawView?: unknown): LegacySessionMetadata {
    const view = normalizeSessionView(rawView)
    const dto = normalizeSessionDto(rawDto, view)
    return projectMetadataNormalized(dto, view)
}

export function projectSummaryMetadata(dto: NormalizedSessionDto, view: NormalizedSessionView | null): LegacySessionSummaryMetadata {
    const metadata = projectMetadataNormalized(dto, view)
    const flavor = typeof metadata.flavor === 'string' ? metadata.flavor : null
    let agentSessionId: string | undefined
    if (flavor && AGENT_SESSION_ID_FIELD_BY_FLAVOR[flavor]) {
        const value = nonEmptyString(metadata[AGENT_SESSION_ID_FIELD_BY_FLAVOR[flavor]])
        if (value) agentSessionId = value
    }
    if (!agentSessionId) {
        for (const field of ['codexSessionId', 'claudeSessionId', 'geminiSessionId', 'opencodeSessionId', 'grokSessionId', 'agySessionId', 'cursorSessionId', 'kimiSessionId', 'copilotSessionId', 'dshSessionId', 'piSessionId']) {
            const value = nonEmptyString(metadata[field])
            if (value) {
                agentSessionId = value
                break
            }
        }
    }
    const rawSummary = metadata.summary
    const summary = isRecord(rawSummary) && typeof rawSummary.text === 'string' ? { text: rawSummary.text } : undefined
    const capabilities = metadata.capabilities
    const conversationHistory = isRecord(capabilities) && isRecord(capabilities.conversationHistory)
        ? capabilities.conversationHistory
        : {
            supported: true,
            forkCurrent: true,
            forkAtMessage: true,
            rewindToMessage: true,
            forkLatestCompleted: true
        }

    let lastModelError: unknown
    if (isRecord(metadata.lastModelError)) {
        const { lastUserMessage: _omit, ...rest } = metadata.lastModelError
        void _omit
        lastModelError = rest
    }

    const out: LegacySessionSummaryMetadata = {
        path: metadata.path,
        titleLocked: metadata.titleLocked,
        flavor
    }
    if (typeof metadata.name === 'string') out.name = metadata.name
    if (typeof metadata.machineId === 'string') out.machineId = metadata.machineId
    if (summary) out.summary = summary
    if (typeof metadata.promptTitle === 'string') out.promptTitle = metadata.promptTitle
    if (metadata.worktree !== undefined) out.worktree = metadata.worktree
    if (agentSessionId) out.agentSessionId = agentSessionId
    if (typeof metadata.codexImportedAt === 'number' || metadata.codexImportedAt === null) out.codexImportedAt = metadata.codexImportedAt as number | null
    else if (typeof metadata.importedAt === 'number') out.codexImportedAt = metadata.importedAt
    if (typeof metadata.lifecycleState === 'string') out.lifecycleState = metadata.lifecycleState
    if (metadata.externalRefs !== undefined) out.externalRefs = metadata.externalRefs
    if (conversationHistory) out.conversationHistory = conversationHistory
    if (typeof metadata.berryMcpUrl === 'string') out.berryMcpUrl = metadata.berryMcpUrl
    if (lastModelError !== undefined) out.lastModelError = lastModelError
    return out
}

// ---------------------------------------------------------------------------
// Pending permissions / questions

function positiveStart(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

/**
 * A view turn's `startedAt` can be later than the hub's: a `turn.updated`
 * observed before any `turn.started` seeds the row with its own timestamp, and
 * a re-hydrated view can carry a turn whose start was never stamped. For the
 * same turn the earlier positive start is the real one; without this the
 * working clock jumps forward (or restarts at zero when neither is present)
 * after a reload.
 */
function withAuthoritativeStart(viewTurn: TurnStateLike, dto: NormalizedSessionDto): TurnStateLike {
    const hubStart = positiveStart(dto.activeTurnStartedAt)
    const viewStart = positiveStart(viewTurn.startedAt)
    const sameTurn = !dto.activeTurnId || !viewTurn.turnId || dto.activeTurnId === viewTurn.turnId
    const startedAt = sameTurn
        ? (viewStart !== null && hubStart !== null ? Math.min(viewStart, hubStart) : (viewStart ?? hubStart))
        : viewStart
    if (startedAt === viewTurn.startedAt) return viewTurn
    return { ...viewTurn, startedAt }
}

export function resolveActiveTurn(dto: NormalizedSessionDto, view: NormalizedSessionView | null): TurnStateLike | null {
    const dispatchedNotStarted = dto.thinking === true && !dto.activeTurnId
    if (view && !dispatchedNotStarted && view.epoch === dto.epoch && view.lastSeq > dto.lastSeq) {
        return view.activeTurn ? withAuthoritativeStart(view.activeTurn, dto) : null
    }
    if (dto.thinking === false) return null
    if (dto.thinking === true) {
        if (view?.activeTurn) return withAuthoritativeStart(view.activeTurn, dto)
        return {
            turnId: dto.activeTurnId ?? undefined,
            startedAt: dto.activeTurnStartedAt ?? null,
            status: dto.activeTurnStatus ?? 'running'
        }
    }
    return view?.activeTurn ?? null
}
