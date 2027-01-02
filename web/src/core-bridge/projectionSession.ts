import { ACTIVE_BACKGROUND_STATUSES, resolveActiveTurn, CODEX_COLLABORATION_MODES, OPEN_TOOL_STATUSES, PENDING_REQUEST_SUMMARY_CAP, PERMISSION_MODES, asBoolean, asNumber, asRecord, asString, classifyKind, getSeenAt, isRecord, nonEmptyString, normalizeSessionDto, normalizeSessionView, projectMetadataNormalized, projectSummaryMetadata, safeJsonStringify } from './projectionCore'
import type { CoreSessionViewModel, LegacyAgentState, LegacyAgentStateCompletedRequest, LegacyAgentStatePermissionOption, LegacyAgentStateRequest, LegacyAskQuestion, LegacyAskQuestionOption, LegacyBackgroundTask, LegacyMessageItem, LegacyPendingRequest, LegacyPermissionItem, LegacyQuestionArguments, LegacyQuestionItem, LegacyReadState, LegacySession, LegacySessionStatus, LegacySessionSummary, LegacyTodoItem, LegacyToolItem, NormalizedSessionDto, NormalizedSessionView, PendingRequestKind, PermissionOptionLike, ProjectionContext, ResolvedRecordLike, SessionListItem, ToolCallRecordLike, TurnStateLike } from './projectionCore'

// ---------------------------------------------------------------------------

export function resolveToolName(
    tools: ToolCallRecordLike[],
    toolCallId: string | null | undefined,
    title: string | null | undefined,
    input: unknown
): string {
    if (toolCallId) {
        const tool = tools.find((entry) =>
            (typeof entry.callId === 'string' && entry.callId === toolCallId)
            || (typeof entry.nativeCallId === 'string' && entry.nativeCallId === toolCallId)
        )
        if (tool) {
            const fromTool = nonEmptyString(tool.name) ?? nonEmptyString(tool.title) ?? nonEmptyString(tool.nativeName) ?? nonEmptyString(tool.kind)
            if (fromTool) return fromTool
        }
    }
    const fromTitle = nonEmptyString(title)
    if (fromTitle) return fromTitle
    if (isRecord(input)) {
        const inputTool = nonEmptyString(input.tool) ?? nonEmptyString(input.toolName)
        if (inputTool) return inputTool
    }
    return 'Tool'
}

export function projectOptions(raw: unknown): LegacyAgentStatePermissionOption[] | undefined {
    if (!Array.isArray(raw)) return undefined
    const options: LegacyAgentStatePermissionOption[] = []
    for (const entry of raw) {
        if (!isRecord(entry)) continue
        const optionId = asString(entry.optionId)
        if (!optionId) continue
        const option: LegacyAgentStatePermissionOption = { optionId }
        const name = asString(entry.name)
        if (name !== null) option.name = name
        const kind = asString(entry.kind)
        if (kind !== null) option.kind = kind
        options.push(option)
    }
    return options.length > 0 ? options : undefined
}

export function emptyQuestionResult(prompt: string | null): { questions: LegacyAskQuestion[]; prompt?: string } {
    const question = prompt ?? '请填写'
    return { questions: [{ header: null, question, options: [], multiSelect: false, allowFreeText: true }] }
}

export function normalizeQuestionField(entry: unknown, index: number): LegacyAskQuestion | null {
    if (!isRecord(entry)) return null
    const question = (asString(entry.question) ?? asString(entry.prompt) ?? asString(entry.label) ?? asString(entry.text) ?? '').trim()
    const headerRaw = (asString(entry.header) ?? '').trim()
    const multiSelect = asBoolean(entry.multiSelect) ?? asBoolean(entry.multi_select) ?? false
    const allowFreeTextRaw = asBoolean(entry.allowFreeText)
    const allowFreeText = allowFreeTextRaw === null ? true : allowFreeTextRaw
    const options: LegacyAskQuestionOption[] = []
    if (Array.isArray(entry.options)) {
        for (const rawOption of entry.options) {
            if (typeof rawOption === 'string') {
                const label = rawOption.trim()
                if (label) options.push({ label, description: null })
                continue
            }
            if (!isRecord(rawOption)) continue
            const label = (asString(rawOption.label) ?? asString(rawOption.name) ?? asString(rawOption.title) ?? asString(rawOption.value) ?? '').trim()
            if (!label) continue
            const descriptionRaw = asString(rawOption.description) ?? asString(rawOption.detail)
            const option: LegacyAskQuestionOption = { label, description: descriptionRaw ? descriptionRaw.trim() : null }
            const id = asString(rawOption.id) ?? (typeof rawOption.value === 'string' ? rawOption.value : null)
            if (id) option.id = id
            options.push(option)
        }
    }
    if (!question && options.length === 0) return null
    const normalized: LegacyAskQuestion = {
        header: headerRaw.length > 0 ? headerRaw : null,
        question,
        options,
        multiSelect,
        allowFreeText
    }
    const id = asString(entry.id)
    if (id) normalized.id = id
    return normalized
}

export function optionsFromEnumSchema(items: unknown[]): LegacyAskQuestionOption[] {
    const options: LegacyAskQuestionOption[] = []
    for (const item of items) {
        if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') {
            const label = String(item)
            if (label) options.push({ label, description: null, id: label })
            continue
        }
        if (!isRecord(item)) continue
        const constValue = item.const ?? item.value ?? (Array.isArray(item.enum) ? item.enum[0] : undefined)
        const label = (asString(item.title) ?? asString(item.label) ?? (constValue === undefined || constValue === null ? null : String(constValue)) ?? '').trim()
        if (!label) continue
        const description = asString(item.description)
        const option: LegacyAskQuestionOption = { label, description: description ? description.trim() : null }
        if (constValue !== undefined && constValue !== null) option.id = String(constValue)
        options.push(option)
    }
    return options
}

/**
 * Convert the three real `QuestionRecord.fields` shapes (Codex/Cursor
 * `{questions:[...]}`, ACP elicitation JSON Schema, or anything unknown) into
 * the legacy `AskUserQuestion` input shape the old footer parses.
 */
export function normalizeQuestionFields(fields: unknown, prompt?: string | null): LegacyQuestionArguments {
    const safePrompt = typeof prompt === 'string' && prompt.trim().length > 0 ? prompt : undefined
    if (isRecord(fields) && Array.isArray(fields.questions)) {
        const questions: LegacyAskQuestion[] = []
        fields.questions.forEach((entry, index) => {
            const normalized = normalizeQuestionField(entry, index)
            if (normalized) questions.push(normalized)
        })
        if (questions.length > 0) {
            return safePrompt ? { questions, prompt: safePrompt } : { questions }
        }
    }
    if (isRecord(fields) && (isRecord(fields.properties) || fields.type === 'object' || Array.isArray(fields.required))) {
        const properties = isRecord(fields.properties) ? fields.properties : {}
        const questions: LegacyAskQuestion[] = []
        for (const [name, rawProp] of Object.entries(properties)) {
            const prop = isRecord(rawProp) ? rawProp : {}
            const enumList = Array.isArray(prop.enum)
                ? prop.enum
                : Array.isArray(prop.oneOf)
                    ? prop.oneOf
                    : Array.isArray(prop.anyOf)
                        ? prop.anyOf
                        : null
            const items = isRecord(prop.items) ? prop.items : null
            const itemEnum = items
                ? (Array.isArray(items.enum) ? items.enum : Array.isArray(items.oneOf) ? items.oneOf : Array.isArray(items.anyOf) ? items.anyOf : null)
                : null
            const sourceOptions = enumList ?? itemEnum
            const options = sourceOptions ? optionsFromEnumSchema(sourceOptions) : []
            const question = (asString(prop.title) ?? asString(prop.description) ?? name).trim() || name
            const header = asString(prop.header)
            const isArray = prop.type === 'array'
            questions.push({
                id: name,
                header: header ? header.trim() : null,
                question,
                options,
                multiSelect: isArray,
                allowFreeText: options.length === 0
            })
        }
        if (questions.length > 0) {
            const result: LegacyQuestionArguments = { questions, __rawFields: fields }
            if (safePrompt) result.prompt = safePrompt
            return result
        }
    }
    const fallback = emptyQuestionResult(safePrompt ?? null)
    const result: LegacyQuestionArguments = { questions: fallback.questions }
    if (safePrompt) result.prompt = safePrompt
    if (fields !== undefined && fields !== null) result.__rawFields = fields
    return result
}

export interface PendingProjection {
    requests: Record<string, LegacyAgentStateRequest>
    completedRequests: Record<string, LegacyAgentStateCompletedRequest>
    pendingPermissions: LegacyPermissionItem[]
    pendingQuestions: LegacyQuestionItem[]
    pendingRequests: LegacyPendingRequest[]
    pendingRequestKinds: PendingRequestKind[]
    pendingRequestsCount: number
}

export function buildCompletedRequests(
    dto: NormalizedSessionDto,
    view: NormalizedSessionView | null,
    ctx: ProjectionContext | undefined,
    tools: ToolCallRecordLike[]
): Record<string, LegacyAgentStateCompletedRequest> {
    const completed: Record<string, LegacyAgentStateCompletedRequest> = {}
    const resolved = ctx?.resolved
    if (!resolved) return completed

    const permissionsEntries: Array<[string, ResolvedRecordLike]> = []
    const permissionSource = resolved.permissions
    if (permissionSource instanceof Map) {
        for (const [key, value] of permissionSource.entries()) permissionsEntries.push([key, value])
    } else if (permissionSource) {
        for (const [key, value] of Object.entries(permissionSource)) permissionsEntries.push([key, value])
    }
    for (const [key, entry] of permissionsEntries) {
        if (!isRecord(entry)) continue
        const requestId = nonEmptyString(entry.requestId) ?? key
        if (!requestId) continue
        const options = Array.isArray(entry.options) ? (entry.options as PermissionOptionLike[]) : undefined
        const optionId = asString(entry.optionId)
        const matchedOption = optionId && options ? options.find((option) => isRecord(option) && option.optionId === optionId) : undefined
        const optionKind = isRecord(matchedOption) ? asString(matchedOption.kind) : null
        const cancelled = entry.resolution === 'cancelled'
        let status: LegacyAgentStateCompletedRequest['status'] = 'resolved'
        if (cancelled) status = 'canceled'
        else if (optionKind === 'allow_always' || optionKind === 'allow_once') status = 'approved'
        else if (optionKind && optionKind.startsWith('reject')) status = 'denied'
        let decision: LegacyAgentStateCompletedRequest['decision']
        if (cancelled) decision = 'abort'
        else if (optionKind === 'allow_always') decision = 'approved_for_session'
        else if (optionKind === 'allow_once') decision = 'approved'
        else if (optionKind && optionKind.startsWith('reject')) decision = 'denied'

        const toolCallId = asString(entry.toolCallId) ?? undefined
        const tool = resolveToolName(tools, toolCallId, asString(entry.title), entry.input)
        const seenAt = getSeenAt(ctx, requestId)
        const record: LegacyAgentStateCompletedRequest = {
            tool,
            arguments: entry.input !== undefined && entry.input !== null
                ? entry.input
                : (entry.payload !== undefined ? entry.payload : {}),
            createdAt: seenAt ?? 0,
            completedAt: asNumber(entry.timestamp) ?? dto.updatedAt ?? 0,
            status
        }
        if (toolCallId) record.toolCallId = toolCallId
        const reason = asString(entry.reason)
        if (reason) record.reason = reason
        if (decision) record.decision = decision
        if (options) {
            const mapped = projectOptions(options)
            if (mapped) record.options = mapped
        }
        completed[requestId] = record
    }

    const questionEntries: Array<[string, ResolvedRecordLike]> = []
    const questionSource = resolved.questions
    if (questionSource instanceof Map) {
        for (const [key, value] of questionSource.entries()) questionEntries.push([key, value])
    } else if (questionSource) {
        for (const [key, value] of Object.entries(questionSource)) questionEntries.push([key, value])
    }
    for (const [key, entry] of questionEntries) {
        if (!isRecord(entry)) continue
        const requestId = nonEmptyString(entry.requestId) ?? key
        if (!requestId) continue
        const toolCallId = asString(entry.toolCallId) ?? undefined
        const tool = resolveToolName(tools, toolCallId, asString(entry.title), entry.input)
        const seenAt = getSeenAt(ctx, requestId)
        const cancelled = entry.resolution === 'cancelled'
        const record: LegacyAgentStateCompletedRequest = {
            tool: tool === 'Tool' ? 'AskUserQuestion' : tool,
            arguments: { questions: normalizeQuestionFields(entry.fields, asString(entry.prompt)).questions },
            createdAt: seenAt ?? 0,
            completedAt: asNumber(entry.timestamp) ?? dto.updatedAt ?? 0,
            status: cancelled ? 'canceled' : 'resolved'
        }
        if (toolCallId) record.toolCallId = toolCallId
        const reason = asString(entry.reason)
        if (reason) record.reason = reason
        if (entry.answers !== undefined) record.answers = entry.answers
        completed[requestId] = record
    }
    return completed
}

export function buildPendingProjection(dto: NormalizedSessionDto, view: NormalizedSessionView | null, ctx?: ProjectionContext): PendingProjection {
    const tools = view?.tools ?? []
    const requests: Record<string, LegacyAgentStateRequest> = {}
    const pendingPermissions: LegacyPermissionItem[] = []
    const pendingQuestions: LegacyQuestionItem[] = []
    const pendingList: LegacyPendingRequest[] = []
    const kinds = new Set<PendingRequestKind>()

    const rawPermissions = view?.pendingPermissions ?? []
    rawPermissions.forEach((record, index) => {
        if (!isRecord(record)) return
        const requestId = nonEmptyString(record.requestId) ?? `permission-${index}`
        const toolCallId = asString(record.toolCallId) ?? undefined
        const tool = resolveToolName(tools, toolCallId, asString(record.title), record.input)
        const seenAt = getSeenAt(ctx, requestId)
        const createdAt = seenAt ?? dto.updatedAt
        const options = projectOptions(record.options)
        const args = record.input !== undefined && record.input !== null
            ? record.input
            : (record.description !== undefined && record.description !== null ? record.description : {})
        const requestRecord: LegacyAgentStateRequest = {
            tool,
            arguments: args,
            createdAt
        }
        if (toolCallId) requestRecord.toolCallId = toolCallId
        if (options) requestRecord.options = options
        requests[requestId] = requestRecord
        const permissionItem: LegacyPermissionItem = { ...requestRecord, id: requestId }
        if (typeof record.title === 'string') permissionItem.title = record.title
        if (typeof record.description === 'string') permissionItem.description = record.description
        pendingPermissions.push(permissionItem)

        const kind = classifyKind(tool)
        kinds.add(kind)
        pendingList.push({ id: requestId, kind, tool, since: createdAt })
    })

    const rawQuestions = view?.questions ?? []
    rawQuestions.forEach((record, index) => {
        if (!isRecord(record)) return
        const requestId = nonEmptyString(record.requestId) ?? `question-${index}`
        const toolCallId = asString(record.toolCallId) ?? undefined
        const resolvedTool = resolveToolName(tools, toolCallId, null, null)
        const tool = resolvedTool === 'Tool' ? 'AskUserQuestion' : resolvedTool
        const seenAt = getSeenAt(ctx, requestId)
        const createdAt = seenAt ?? dto.updatedAt
        const normalizedQuestions = normalizeQuestionFields(record.fields, asString(record.prompt))
        const argumentsObj: LegacyQuestionArguments = { questions: normalizedQuestions.questions }
        if (normalizedQuestions.prompt !== undefined) argumentsObj.prompt = normalizedQuestions.prompt
        if (normalizedQuestions.__rawFields !== undefined) argumentsObj.__rawFields = normalizedQuestions.__rawFields

        const requestRecord: LegacyAgentStateRequest = {
            tool,
            arguments: argumentsObj,
            createdAt
        }
        if (toolCallId) requestRecord.toolCallId = toolCallId
        requests[requestId] = requestRecord
        pendingQuestions.push({ ...requestRecord, id: requestId })

        kinds.add('input')
        pendingList.push({ id: requestId, kind: 'input', tool, since: createdAt })
    })

    pendingList.sort((a, b) => {
        if (a.since !== b.since) return a.since - b.since
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    })
    const pendingRequests = pendingList.slice(0, PENDING_REQUEST_SUMMARY_CAP)
    const pendingRequestKinds: PendingRequestKind[] = kinds.has('permission') && kinds.has('input')
        ? ['permission', 'input']
        : Array.from(kinds)

    return {
        requests,
        completedRequests: buildCompletedRequests(dto, view, ctx, tools),
        pendingPermissions,
        pendingQuestions,
        pendingRequests,
        pendingRequestKinds,
        pendingRequestsCount: pendingList.length
    }
}

export function projectAgentState(rawDto: unknown, rawView?: unknown, ctx?: ProjectionContext): LegacyAgentState {
    const view = normalizeSessionView(rawView)
    const dto = normalizeSessionDto(rawDto, view)
    return projectAgentStateNormalized(dto, view, ctx)
}

export function projectAgentStateNormalized(dto: NormalizedSessionDto, view: NormalizedSessionView | null, ctx?: ProjectionContext): LegacyAgentState {
    const pending = buildPendingProjection(dto, view, ctx)
    const metadata = projectMetadataNormalized(dto, view)
    const startingRaw = metadata.startingMode
    const startingMode = startingRaw === 'local' || startingRaw === 'remote' || startingRaw === 'pty' ? startingRaw : null
    const plan = view?.plan ?? null
    const codexPlanProposalId = plan && plan.kind === 'proposed_plan' && plan.status === 'proposed' && typeof plan.planId === 'string' && plan.planId
        ? plan.planId
        : null
    return {
        controlledByUser: false,
        codexPlanProposalId,
        steeringActive: null,
        startingMode,
        requests: pending.requests,
        completedRequests: pending.completedRequests
    }
}

// ---------------------------------------------------------------------------
// Shared derived values
// ---------------------------------------------------------------------------

export function activeBackgroundCount(view: NormalizedSessionView | null): number {
    if (!view) return 0
    let count = 0
    for (const task of view.background) {
        if (isRecord(task) && typeof task.status === 'string' && ACTIVE_BACKGROUND_STATUSES.has(task.status)) count += 1
    }
    return count
}

export function derivedToolWork(view: NormalizedSessionView | null): boolean {
    if (!view) return false
    return view.tools.some((tool) => isRecord(tool) && typeof tool.status === 'string' && OPEN_TOOL_STATUSES.has(tool.status))
}

export function computePromptWait(dto: NormalizedSessionDto, view: NormalizedSessionView | null): { reason: string; since: number } | null {
    const waiting = view?.waiting
    if (!isRecord(waiting) || waiting.waiting === false) return null
    const reason = nonEmptyString(waiting.reason) ?? (view?.activeTurn ? 'agent_turn' : 'agent_offline')
    const since = asNumber(waiting.since) ?? asNumber(waiting.timestamp) ?? dto.updatedAt
    return { reason, since }
}

/** The hub's list/detail DTO carries the live turn so a session can show its
 *  working spinner without loading its snapshot. Explicit `thinking: false`
 *  wins over a stale cached view; an absent field (older hub) falls back to the
 *  view.
 *
 *  Whichever read further says whether a turn is open. A view that applied
 *  events past the DTO's `lastSeq` (same epoch) knows of a `turn.started` or
 *  `turn.ended` the DTO predates: a list row read just before a prompt was
 *  dispatched must not turn the spinner off again the moment the turn begins.
 *  A dispatched prompt whose turn has not started yet (`thinking: true`, no
 *  turn id) is kept whatever the view read since — its `turn.started` is the
 *  very next event. */
export function readStateOf(dto: NormalizedSessionDto): LegacyReadState {
    const readSeq = dto.lastReadSeq ?? 0
    const version = typeof dto.readStateVersion === 'number' && Number.isFinite(dto.readStateVersion)
        ? dto.readStateVersion
        // Older hubs that state no version: the read sequence itself, never an
        // epoch-sized counter the server's authoritative versions can never
        // reach (it poisoned the persisted last-seen version).
        : readSeq
    return { readRevision: readSeq, manualUnread: dto.manualUnread === true, version }
}

export function contentRevisionOf(dto: NormalizedSessionDto, view: NormalizedSessionView | null): number {
    // Both carry the session's seq watermark. wasm `applySnapshotStateJson`
    // does not seat lastSeq, and a fresh list DTO may know a newer seq than a
    // cached view (or vice versa after live events), so keep the larger one.
    const viewSeq = view?.lastSeq ?? 0
    const head = viewSeq > dto.lastSeq ? viewSeq : dto.lastSeq
    // Reading is owed for transcript changes only: once the bridge has seen
    // one, the session's revision is that row's seq, and the status events
    // that follow it (a turn ending, a prompt settling) leave a session read
    // to its last row read.
    const seen = dto.transcriptSeq
    return typeof seen === 'number' && Number.isFinite(seen) && seen >= 0 ? Math.min(head, seen) : head
}

export function resolvedModel(dto: NormalizedSessionDto, view: NormalizedSessionView | null): string | null {
    if (typeof dto.model === 'string') return dto.model
    const usageModel = view?.usage?.model
    return typeof usageModel === 'string' ? usageModel : null
}

export function computeTodoProgressFromView(view: NormalizedSessionView | null): { completed: number; total: number } | null {
    const entries = view?.plan?.entries
    if (!Array.isArray(entries) || entries.length === 0) return null
    let completed = 0
    for (const entry of entries) {
        if (isRecord(entry) && entry.status === 'completed') completed += 1
    }
    return { completed, total: entries.length }
}

export function projectTodos(view: NormalizedSessionView | null): LegacyTodoItem[] | undefined {
    const plan = view?.plan
    if (!plan) return undefined
    const entries = plan.entries
    if (!Array.isArray(entries) || entries.length === 0) return undefined
    if (plan.kind && plan.kind !== 'todo_list' && plan.kind !== 'proposed_plan') {
        // Unknown plan kinds are tolerated: still expose entries as todos.
    }
    return entries.filter(isRecord).map((entry) => {
        const rawStatus = asString(entry.status)
        const status: LegacyTodoItem['status'] = rawStatus === 'in_progress' || rawStatus === 'completed' || rawStatus === 'pending'
            ? rawStatus
            : 'pending'
        const rawPriority = asString(entry.priority)
        const priority: LegacyTodoItem['priority'] = rawPriority === 'high' || rawPriority === 'medium' || rawPriority === 'low'
            ? rawPriority
            : 'medium'
        const item: LegacyTodoItem = {
            content: asString(entry.content) ?? '',
            status,
            priority,
            id: asString(entry.id) ?? ''
        }
        const activeForm = asString(entry.activeForm)
        if (activeForm) item.activeForm = activeForm
        return item
    })
}

export function projectBackgroundTasks(view: NormalizedSessionView | null): LegacyBackgroundTask[] {
    if (!view) return []
    return view.background.filter(isRecord).map((task) => {
        const kind = asString(task.kind) ?? 'unknown'
        return {
            id: asString(task.taskId) ?? '',
            type: kind,
            description: nonEmptyString(task.label) ?? nonEmptyString(task.description) ?? nonEmptyString(task.command) ?? kind
        }
    })
}

// ---------------------------------------------------------------------------
// Session summary / session projections

// ---------------------------------------------------------------------------

/**
 * Legacy `active`: the session is attached to a runner that can take a
 * prompt now.
 *
 * The hub decides this — its runner is connected, offers the session's agent
 * and the session is not archived — and states it in `availability`. That
 * verdict is final when present: a turn the view still shows as running does
 * not make a session reachable whose runner has gone. Without the field (a
 * hub that predates it) it is inferred as before: a running turn, a pending
 * request or a wait mean attached, and so does an active session's machine id
 * when it is in the online set — or whenever no set is known.
 */
function legacyActive(
    dto: NormalizedSessionDto,
    thinking: boolean,
    waiting: boolean,
    pendingRequestsCount: number,
    ctx?: ProjectionContext
): boolean {
    if (dto.status === 'archived') return false
    if (dto.availability) return dto.availability.state === 'ready'
    const machineAttached = dto.status === 'active' && Boolean(dto.machineId)
        && (!ctx?.onlineMachineIds || ctx.onlineMachineIds.has(dto.machineId!))
    return thinking || waiting || pendingRequestsCount > 0 || machineAttached
}

export function projectSessionListItem(raw: unknown): SessionListItem {
    const dto = normalizeSessionDto(raw)
    return {
        id: dto.id,
        namespace: dto.namespace,
        title: dto.title,
        status: dto.status,
        epoch: dto.epoch,
        lastSeq: dto.lastSeq,
        pinned: dto.pinned,
        pinnedAt: dto.pinnedAt,
        unreadCount: dto.unreadCount ?? 0,
        lastReadSeq: dto.lastReadSeq,
        permissionMode: dto.permissionMode,
        interactionMode: dto.interactionMode,
        tag: dto.tag,
        machineId: dto.machineId,
        agent: dto.agent,
        model: dto.model,
        cwd: dto.cwd,
        titleLocked: dto.titleLocked,
        createdAt: dto.createdAt,
        updatedAt: dto.updatedAt,
        lastEventAt: dto.lastEventAt
    }
}

export function projectSessionSummary(rawDto: unknown, rawView?: unknown, ctx?: ProjectionContext): LegacySessionSummary {
    const view = normalizeSessionView(rawView)
    const dto = normalizeSessionDto(rawDto, view)
    return projectSessionSummaryNormalized(dto, view, ctx)
}

/**
 * The seq of the state `agentState` (pending requests / completed answers)
 * was projected from: the local core view's seq when there is one. The hub
 * DTO's `lastSeq` can run ahead of the local view — e.g. a REST session read
 * racing a live `question.resolved` — and stamping the stale pending state
 * with the higher DTO seq made the old web's strictly-greater version gate
 * drop the resolved patch that followed, leaving the question card stuck for
 * good (2026-12-30). Without a view, fall back to the DTO.
 */
function agentStateVersionOf(dto: NormalizedSessionDto, view: NormalizedSessionView | null): number {
    return view?.lastSeq ?? dto.lastSeq
}

function projectSessionSummaryNormalized(dto: NormalizedSessionDto, view: NormalizedSessionView | null, ctx?: ProjectionContext): LegacySessionSummary {
    const pending = buildPendingProjection(dto, view, ctx)
    const statusSummary = dto.statusSummary ?? view?.status?.summary ?? null
    // Berry 2.1 (`WB-P4`): for unopened sessions (`view === null`), fall back
    // to Hub's persisted `statusSummary` counters so pending approval/question
    // badges show in the session list before the user opens the session.
    const summaryPermCount = typeof statusSummary?.permissionsPending === 'number' ? statusSummary.permissionsPending : 0
    const summaryQuestionCount = typeof statusSummary?.questionsPending === 'number' ? statusSummary.questionsPending : 0
    const pendingRequestsCount = pending.pendingRequestsCount > 0
        ? pending.pendingRequestsCount
        : (view === null ? summaryPermCount + summaryQuestionCount : 0)
    const pendingRequestKinds = pending.pendingRequestKinds.length > 0
        ? pending.pendingRequestKinds
        : (view === null
            ? [
                ...(summaryPermCount > 0 ? ['permission' as const] : []),
                ...(summaryQuestionCount > 0 ? ['input' as const] : [])
            ]
            : [])
    const activeTurn = resolveActiveTurn(dto, view)
    const activeTurnStartedAt = activeTurn ? asNumber(activeTurn.startedAt) : null
    const thinking = activeTurn !== null
    // Legacy `active` means the session is attached to a live runner, not
    // only "a turn is currently running": the old header shows an offline
    // label and the composer warns when it is false. Rust sessions carry the
    // assigned machine id (null for migrated read-only history).
    const active = legacyActive(dto, thinking, view?.waiting?.waiting === true, pendingRequestsCount, ctx)
    const updatedAt = dto.lastEventAt ?? dto.updatedAt
    const metadata = projectSummaryMetadata(dto, view)
    const promptWait = computePromptWait(dto, view)
    const readState = readStateOf(dto)
    const metadataRecord = dto.metadata ?? {}

    return {
        contentRevision: contentRevisionOf(dto, view),
        readState,
        hasConversationContent: (dto.lastSeq > 0) || ((view?.messages.length ?? 0) > 0),
        id: dto.id,
        active,
        thinking,
        activeAt: activeTurnStartedAt ?? updatedAt,
        activeTurnStartedAt,
        updatedAt,
        createdAt: dto.createdAt,
        lastUserMessageAt: dto.lastUserMessageAt ?? undefined,
        pinned: dto.pinned,
        globalPinned: dto.globalPinned === true,
        metadata,
        metadataVersion: dto.updatedAt,
        agentStateVersion: agentStateVersionOf(dto, view),
        todosUpdatedAt: 0,
        todoProgress: computeTodoProgressFromView(view),
        pendingRequestsCount,
        pendingRequestKinds,
        pendingRequests: pending.pendingRequests,
        backgroundTaskCount: statusSummary?.backgroundRunning ?? activeBackgroundCount(view),
        derivedToolWork: derivedToolWork(view),
        futureScheduledMessageCount: dto.activeTaskCount ?? 0,
        nextScheduledAt: dto.nextTaskRunAt ?? null,
        // The session's active tasks (loop and queue tasks), from the hub.
        activeTaskCount: dto.activeTaskCount ?? 0,
        nextTaskRunAt: dto.nextTaskRunAt ?? null,
        promptWait,
        attachedJob: null,
        attachedJobUpdatedAt: 0,
        model: resolvedModel(dto, view),
        ...sessionEfforts(metadataRecord),
        statusSummary
    }
}

/**
 * The level a session runs its model at, under the two names the old Web knows
 * it by. The hub keeps one value (`modelReasoningEffort`; `effort` on a session
 * made with that name), and each flavor's picker reads the name it always read
 * — Claude's `effort`, Codex's and dsh's `modelReasoningEffort`. Read from one
 * name only, a level chosen on a Claude session was stored and never shown:
 * the picker stood on "default" whatever was picked.
 */
export function sessionEfforts(metadata: Record<string, unknown>): { modelReasoningEffort: string | null; effort: string | null } {
    const named = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null)
    const reasoning = named(metadata.modelReasoningEffort) ?? named(metadata.effort)
    const effort = named(metadata.effort) ?? named(metadata.modelReasoningEffort)
    return { modelReasoningEffort: reasoning, effort }
}

export function projectSession(rawDto: unknown, rawView?: unknown, ctx?: ProjectionContext): LegacySession {
    const view = normalizeSessionView(rawView)
    const dto = normalizeSessionDto(rawDto, view)
    return projectSessionNormalized(dto, view, ctx)
}

function projectSessionNormalized(dto: NormalizedSessionDto, view: NormalizedSessionView | null, ctx?: ProjectionContext): LegacySession {
    const pending = buildPendingProjection(dto, view, ctx)
    const pendingRequestsCount = pending.pendingRequestsCount
    const activeTurn = resolveActiveTurn(dto, view)
    const activeTurnStartedAt = activeTurn ? asNumber(activeTurn.startedAt) : null
    const thinking = activeTurn !== null
    const active = legacyActive(dto, thinking, view?.waiting?.waiting === true, pendingRequestsCount, ctx)
    const updatedAt = dto.lastEventAt ?? dto.updatedAt
    const metadata = projectMetadataNormalized(dto, view)
    const statusSummary = dto.statusSummary ?? view?.status?.summary ?? null
    const metadataRecord = dto.metadata ?? {}
    const agentState = projectAgentStateNormalized(dto, view, ctx)

    const rawPermissionMode = dto.permissionMode ?? view?.mode?.permissionMode ?? null
    const permissionMode = rawPermissionMode && PERMISSION_MODES.has(rawPermissionMode) ? rawPermissionMode : undefined
    const rawInteraction = dto.interactionMode ?? view?.mode?.interactionMode ?? null
    const collaborationMode = rawInteraction && CODEX_COLLABORATION_MODES.has(rawInteraction) ? rawInteraction as 'default' | 'plan' : undefined

    const session: LegacySession = {
        contentRevision: contentRevisionOf(dto, view),
        readState: readStateOf(dto),
        lastUserMessageAt: dto.lastUserMessageAt ?? undefined,
        hasConversationContent: (dto.lastSeq > 0) || ((view?.messages.length ?? 0) > 0),
        id: dto.id,
        namespace: dto.namespace,
        seq: contentRevisionOf(dto, view),
        createdAt: dto.createdAt,
        updatedAt,
        pinned: dto.pinned,
        globalPinned: dto.globalPinned === true,
        active,
        activeAt: activeTurnStartedAt ?? updatedAt,
        metadata,
        metadataVersion: dto.updatedAt,
        agentState,
        agentStateVersion: agentStateVersionOf(dto, view),
        thinking,
        thinkingAt: activeTurnStartedAt ?? 0,
        activeTurnStartedAt,
        backgroundTaskCount: statusSummary?.backgroundRunning ?? activeBackgroundCount(view),
        backgroundTasks: projectBackgroundTasks(view),
        derivedToolWork: derivedToolWork(view),
        promptWait: computePromptWait(dto, view),
        model: resolvedModel(dto, view),
        ...sessionEfforts(metadataRecord),
        serviceTier: typeof metadataRecord.serviceTier === 'string' ? metadataRecord.serviceTier : null,
        todosUpdatedAt: 0
    }
    if (permissionMode) session.permissionMode = permissionMode
    if (collaborationMode) session.collaborationMode = collaborationMode
    // Prefer the derived view status, but keep the hub summary fallback when
    // the view carries no summary (e.g. wasm notice/status shell variants).
    const viewHasSummary = Boolean(view?.status?.summary && Object.keys(view.status.summary as object).length > 0)
    const status = viewHasSummary
        ? view?.status
        : statusSummary
            ? { ...(view?.status ?? {}), summary: statusSummary }
            : view?.status ?? null
    if (status) session.status = status
    const todos = projectTodos(view)
    if (todos) session.todos = todos
    const prunedBeforeSeq = metadata.prunedBeforeSeq
    if (typeof prunedBeforeSeq === 'number' && Number.isFinite(prunedBeforeSeq)) session.prunedBeforeSeq = prunedBeforeSeq
    return session
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

export function projectTool(raw: unknown): LegacyToolItem {
    const record = asRecord(raw) ?? {}
    const callId = asString(record.callId) ?? ''
    const name = nonEmptyString(record.name) ?? nonEmptyString(record.nativeName) ?? nonEmptyString(record.title) ?? nonEmptyString(record.kind) ?? 'Tool'
    return {
        id: callId,
        callId,
        toolCallId: callId,
        nativeCallId: asString(record.nativeCallId),
        name,
        title: asString(record.title),
        kind: asString(record.kind) ?? 'other',
        status: asString(record.status) ?? 'pending',
        scope: asString(record.scope),
        input: record.input ?? null,
        output: record.output ?? null,
        error: asString(record.error),
        exitCode: asNumber(record.exitCode)
    }
}

export function projectTools(rawView?: unknown): LegacyToolItem[] {
    const view = normalizeSessionView(rawView)
    if (!view) return []
    return view.tools.map(projectTool)
}

const TERMINAL_TOOL_STATUSES: ReadonlySet<string> = new Set([
    'completed',
    'failed',
    'cancelled',
    'interrupted',
    'unverifiable'
])

function legacyToolName(tool: ToolCallRecordLike): string {
    return nonEmptyString(tool.name)
        ?? nonEmptyString(tool.nativeName)
        ?? nonEmptyString(tool.title)
        ?? nonEmptyString(tool.kind)
        ?? 'Tool'
}

function toolCallEnvelope(callId: string, name: string, input: unknown): Record<string, unknown> {
    return {
        role: 'agent',
        content: {
            type: 'output',
            data: {
                type: 'assistant',
                uuid: callId,
                message: {
                    role: 'assistant',
                    content: [{ type: 'tool_use', id: callId, name, input }]
                }
            }
        }
    }
}

function toolResultEnvelope(callId: string, content: unknown, isError: boolean): Record<string, unknown> {
    return {
        role: 'agent',
        content: {
            type: 'output',
            data: {
                type: 'user',
                uuid: callId,
                message: {
                    role: 'user',
                    content: [{ type: 'tool_result', tool_use_id: callId, content, is_error: isError }]
                }
            }
        }
    }
}

function toolResultPayload(tool: ToolCallRecordLike, status: string): { content: unknown; isError: boolean } | null {
    const output = tool.output
    const error = nonEmptyString(tool.error)
    const hasOutput = output !== undefined && output !== null
    if (status === 'failed') {
        return { content: error ?? (hasOutput ? output : 'Tool failed'), isError: true }
    }
    const terminal = TERMINAL_TOOL_STATUSES.has(status)
    if (!terminal) return null
    if (status === 'completed') {
        return { content: hasOutput ? output : (error ?? ''), isError: false }
    }
    // cancelled / interrupted / unverifiable
    return { content: hasOutput ? output : (error ?? status), isError: false }
}

/** Synthetic legacy `tool_use` row for a new-protocol ToolCallRecord. */
export function projectToolCallMessage(rawTool: unknown, createdAt: number): LegacyMessageItem | null {
    if (!isRecord(rawTool)) return null
    const tool = rawTool as ToolCallRecordLike
    const callId = nonEmptyString(tool.callId)
    if (!callId) return null
    const name = legacyToolName(tool)
    const input = tool.input === undefined || tool.input === null ? {} : tool.input
    const id = `tool-call:${callId}`
    return {
        id,
        seq: null,
        localId: null,
        content: toolCallEnvelope(callId, name, input),
        createdAt,
        invokedAt: null,
        role: 'assistant',
        text: null
    }
}

/** The row id of a line the runner kept in the conversation (a notice with `inTranscript`):
 *  `notice:<epoch>:<seq>` — the id the hub's timeline gives the same line, so a live notice and the page
 *  seat one row. Without a journal position the event's own id stands in. */
export function noticeLineId(epoch: number | null, seq: number | null, eventId: unknown): string {
    if (epoch !== null && seq !== null) return `notice:${Math.trunc(epoch)}:${Math.trunc(seq)}`
    const own = nonEmptyString(eventId)
    return own ? `notice:${own}` : `notice:unknown`
}

/** A line the runner said itself and kept in the conversation — a turn still open and silent, a turn that
 *  ended without a text reply — as the row the old launchers' own lines were: an agent event line. */
export function projectNoticeLine(id: string, createdAt: number, message: string): LegacyMessageItem {
    return {
        id,
        seq: null,
        localId: null,
        content: { role: 'agent', content: { type: 'event', data: { type: 'message', message } } },
        createdAt,
        invokedAt: null,
        role: 'assistant',
        text: null
    }
}

/** Synthetic legacy `tool_result` row once a ToolCallRecord reaches a terminal state. */
export function projectToolResultMessage(rawTool: unknown, createdAt: number): LegacyMessageItem | null {
    if (!isRecord(rawTool)) return null
    const tool = rawTool as ToolCallRecordLike
    const callId = nonEmptyString(tool.callId)
    if (!callId) return null
    const status = nonEmptyString(tool.status) ?? 'pending'
    const result = toolResultPayload(tool, status)
    if (!result) return null
    const id = `tool-result:${callId}`
    return {
        id,
        seq: null,
        localId: null,
        content: toolResultEnvelope(callId, result.content, result.isError),
        createdAt,
        invokedAt: createdAt,
        role: 'assistant',
        text: null
    }
}

/**
 * The images a tool returned, each as the `generated-image` message the old
 * Web shows inline where the result row is. The hub keeps such an image as a
 * file and the call's result names it (`source.type === 'file'`); a block
 * that still carries bytes is not one the page can show by id. One row per
 * call and image, so the same picture read twice is shown twice. The row sits
 * a millisecond after the result it belongs to: the old window orders rows of
 * one moment by id, and `image:` would come before `tool-result:`.
 *
 * `payloadType` is the old Web's agent-message envelope type (its
 * `AGENT_MESSAGE_PAYLOAD_TYPE`): the image branch of its normalizer reads
 * only that one. This module keeps no imports, so the caller names it.
 */
export function projectToolImages(rawTool: unknown, resultAt: number, payloadType: string): LegacyMessageItem[] {
    if (!isRecord(rawTool)) return []
    const callId = nonEmptyString((rawTool as ToolCallRecordLike).callId)
    if (!callId || !Array.isArray((rawTool as ToolCallRecordLike).output)) return []
    const toolName = nonEmptyString((rawTool as ToolCallRecordLike).name) ?? ''
    const rows: LegacyMessageItem[] = []
    for (const block of (rawTool as ToolCallRecordLike).output as unknown[]) {
        if (!isRecord(block) || block.type !== 'image' || !isRecord(block.source) || block.source.type !== 'file') continue
        const source = block.source as Record<string, unknown>
        const imageId = nonEmptyString(source.file_id) ?? nonEmptyString(block.image_id) ?? nonEmptyString(block.imageId)
        if (!imageId) continue
        const fileName = nonEmptyString(block.file_name) ?? nonEmptyString(block.fileName) ?? imageId
        rows.push({
            id: `image:${callId}:${imageId}`,
            seq: null,
            localId: null,
            content: {
                role: 'agent',
                content: {
                    type: payloadType,
                    data: {
                        type: 'generated-image',
                        imageId,
                        id: imageId,
                        fileName,
                        mimeType: nonEmptyString(source.media_type) ?? nonEmptyString(source.mediaType),
                        source: { ingress: 'tool_result', toolCallId: callId, ...(toolName ? { toolName } : {}) }
                    }
                },
                meta: { sentFrom: 'cli' }
            },
            createdAt: resultAt + 1,
            invokedAt: null,
            role: 'assistant',
            text: null
        })
    }
    return rows
}

/**
 * An image or media artifact an assistant announced (`artifact.image`) as
 * the `generated-image` message the old Web shows inline. The hub keeps an
 * inline image as a file of the session and the event names it
 * (`imageId` = `file_img…`), which in core mode the page fetches from the
 * hub's file endpoint. One row per image id, so a live event and the
 * snapshot replay of the same artifact are one row. `payloadType` is the
 * old Web's agent-message envelope type; this module keeps no imports.
 */
export function projectArtifactImage(
    rawImage: unknown,
    payloadType: string
): { id: string; content: Record<string, unknown> } | null {
    if (!isRecord(rawImage)) return null
    const imageId = nonEmptyString(rawImage.imageId) ?? nonEmptyString(rawImage.image_id)
    if (!imageId) return null
    const fileName = nonEmptyString(rawImage.fileName) ?? nonEmptyString(rawImage.file_name) ?? imageId
    const mimeType = nonEmptyString(rawImage.mimeType) ?? nonEmptyString(rawImage.mime_type)
    const data: Record<string, unknown> = {
        type: 'generated-image',
        imageId,
        id: imageId,
        fileName
    }
    if (mimeType) data.mimeType = mimeType
    return {
        id: `image:${imageId}`,
        content: {
            role: 'agent',
            content: { type: payloadType, data },
            meta: { sentFrom: 'cli' }
        }
    }
}

/**
 * A downloadable file artifact delivered by an agent (`artifact.file`, P10) as
 * a `delivered-file` message rendered as a native FileCard in Web.
 */
export function projectArtifactFile(
    rawFile: unknown,
    payloadType: string
): { id: string; content: Record<string, unknown> } | null {
    if (!isRecord(rawFile)) return null
    const fileId = nonEmptyString(rawFile.fileId) ?? nonEmptyString(rawFile.file_id)
    if (!fileId) return null
    const fileName = nonEmptyString(rawFile.filename) ?? nonEmptyString(rawFile.fileName) ?? nonEmptyString(rawFile.file_name) ?? fileId
    const mimeType = nonEmptyString(rawFile.mimeType) ?? nonEmptyString(rawFile.mime_type) ?? 'application/octet-stream'
    const size = typeof rawFile.size === 'number' && Number.isFinite(rawFile.size) ? Math.max(0, Math.trunc(rawFile.size)) : 0
    const title = nonEmptyString(rawFile.title)
    const caption = nonEmptyString(rawFile.caption)
    const sha256 = nonEmptyString(rawFile.sha256)
    const expiresAt = typeof rawFile.expiresAt === 'number'
        ? rawFile.expiresAt
        : (typeof rawFile.expires_at === 'number' ? rawFile.expires_at : null)
    const displayMode = nonEmptyString(rawFile.displayMode) ?? nonEmptyString(rawFile.display_mode)
    const width = typeof rawFile.width === 'number' && Number.isFinite(rawFile.width) && rawFile.width > 0
        ? Math.trunc(rawFile.width)
        : null
    const height = typeof rawFile.height === 'number' && Number.isFinite(rawFile.height) && rawFile.height > 0
        ? Math.trunc(rawFile.height)
        : null
    const rawDuration = rawFile.durationMs ?? rawFile.duration_ms
    const durationMs = typeof rawDuration === 'number' && Number.isFinite(rawDuration) && rawDuration > 0
        ? Math.trunc(rawDuration)
        : null
    const posterFileId = nonEmptyString(rawFile.posterFileId) ?? nonEmptyString(rawFile.poster_file_id)
    const data: Record<string, unknown> = {
        type: 'delivered-file',
        fileId,
        id: fileId,
        fileName,
        mimeType,
        size,
    }
    if (title) data.title = title
    if (caption) data.caption = caption
    if (sha256) data.sha256 = sha256
    if (expiresAt !== null) data.expiresAt = expiresAt
    if (displayMode) data.displayMode = displayMode
    if (width !== null) data.width = width
    if (height !== null) data.height = height
    if (durationMs !== null) data.durationMs = durationMs
    if (posterFileId) data.posterFileId = posterFileId
    return {
        id: `file:${fileId}`,
        content: {
            role: 'agent',
            content: { type: payloadType, data },
            meta: { sentFrom: 'cli' }
        }
    }
}

/**
 * Both synthetic legacy messages for one ToolCallRecord (the call row always,
 * the result row only once it is terminal). Order is call → result.
 */
export function projectToolMessages(rawTool: unknown, createdAt: number): LegacyMessageItem[] {
    const call = projectToolCallMessage(rawTool, createdAt)
    if (!call) return []
    const result = projectToolResultMessage(rawTool, createdAt)
    return result ? [call, result] : [call]
}

/**
 * Map a new-protocol GoalRecord (camelCase wire) onto the old Web's
 * `ThreadGoal` shape (`snake`/camel status vocabulary included).
 */
export function projectThreadGoal(rawGoal: unknown): Record<string, unknown> | null {
    if (!isRecord(rawGoal)) return null
    const goalId = nonEmptyString(rawGoal.goalId) ?? nonEmptyString(rawGoal.goal_id)
    const objective = asString(rawGoal.objective)
    if (!goalId && !objective) return null
    const rawStatus = asString(rawGoal.status) ?? 'active'
    const statusAliases: Record<string, string> = {
        active: 'active',
        paused: 'paused',
        blocked: 'blocked',
        complete: 'complete',
        completed: 'complete',
        usage_limited: 'usageLimited',
        usageLimited: 'usageLimited',
        budget_limited: 'budgetLimited',
        budgetLimited: 'budgetLimited'
    }
    const status = statusAliases[rawStatus] ?? rawStatus
    const goal: Record<string, unknown> = {
        threadId: nonEmptyString(rawGoal.threadId) ?? nonEmptyString(rawGoal.thread_id) ?? goalId ?? '',
        objective: objective ?? '',
        status
    }
    const tokenBudget = asNumber(rawGoal.tokenBudget ?? rawGoal.token_budget)
    if (tokenBudget !== null) goal.tokenBudget = tokenBudget
    const tokensUsed = asNumber(rawGoal.tokensUsed ?? rawGoal.tokens_used)
    goal.tokensUsed = tokensUsed ?? 0
    const timeUsed = asNumber(rawGoal.timeUsedSeconds ?? rawGoal.time_used_seconds)
    goal.timeUsedSeconds = timeUsed ?? 0
    goal.createdAt = asNumber(rawGoal.createdAt ?? rawGoal.created_at) ?? 0
    goal.updatedAt = asNumber(rawGoal.updatedAt ?? rawGoal.updated_at) ?? 0
    return goal
}

// ---------------------------------------------------------------------------
// Messages (REST MessageDto + Core TimelineMessage)
// ---------------------------------------------------------------------------

function normalizeRole(rawRole: unknown): 'user' | 'assistant' | 'system' {
    if (typeof rawRole !== 'string') return 'assistant'
    const lowered = rawRole.toLowerCase()
    if (lowered === 'user') return 'user'
    if (lowered === 'system') return 'system'
    return 'assistant'
}

function userEnvelope(text: string, attachments: unknown): Record<string, unknown> {
    const content: Record<string, unknown> = { type: 'text', text }
    if (Array.isArray(attachments) && attachments.length > 0) {
        const mapped: Record<string, unknown>[] = []
        for (const item of attachments) {
            if (!isRecord(item)) continue
            if (typeof item.id === 'string') {
                const mimeType = asString(item.mimeType) ?? asString(item.mime) ?? 'application/octet-stream'
                const attachment: Record<string, unknown> = {
                    id: item.id,
                    filename: asString(item.filename) ?? '',
                    mimeType,
                    size: asNumber(item.size) ?? 0,
                    path: asString(item.path) ?? item.id
                }
                if (typeof item.previewUrl === 'string') attachment.previewUrl = item.previewUrl
                if (typeof item.hasPreview === 'boolean') attachment.hasPreview = item.hasPreview
                else if (!attachment.previewUrl && mimeType.toLowerCase().startsWith('image/')) attachment.hasPreview = true
                mapped.push(attachment)
                continue
            }
            const fileId = nonEmptyString(item.fileId)
            if (!fileId) continue
            const mimeType = asString(item.mime) ?? asString(item.mimeType) ?? 'application/octet-stream'
            mapped.push({
                id: fileId,
                filename: asString(item.filename) ?? '',
                mimeType,
                size: asNumber(item.size) ?? 0,
                path: fileId,
                ...(mimeType.toLowerCase().startsWith('image/') ? { hasPreview: true } : {})
            })
        }
        if (mapped.length > 0) content.attachments = mapped
    }
    return { role: 'user', content }
}

function assistantEnvelope(text: string, extra?: { streamId?: string | null; reasoning?: boolean }): Record<string, unknown> {
    const block: Record<string, unknown> = extra?.reasoning
        ? { type: 'thinking', thinking: text }
        : { type: 'text', text }
    const data: Record<string, unknown> = {
        type: 'assistant',
        message: { role: 'assistant', content: [block] }
    }
    if (extra?.streamId) data.streamId = extra.streamId
    return { role: 'agent', content: { type: 'output', data } }
}

function systemEnvelope(text: string): Record<string, unknown> {
    return { role: 'agent', content: { type: 'event', data: { type: 'message', message: text } } }
}

function wrapByRole(role: 'user' | 'assistant' | 'system', text: string, attachments?: unknown): Record<string, unknown> {
    if (role === 'user') return userEnvelope(text, attachments)
    if (role === 'system') return systemEnvelope(text)
    return assistantEnvelope(text)
}

function findTextInValue(value: unknown, depth: number = 0): string | null {
    if (depth > 6) return null
    if (typeof value === 'string') return value
    if (Array.isArray(value)) {
        const parts: string[] = []
        for (const block of value) {
            if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
                parts.push(block.text)
                continue
            }
            if (isRecord(block) && block.type === 'thinking' && typeof block.thinking === 'string') {
                parts.push(block.thinking)
                continue
            }
            const nested = findTextInValue(block, depth + 1)
            if (nested !== null) parts.push(nested)
        }
        return parts.length > 0 ? parts.join('') : null
    }
    if (!isRecord(value)) return null
    if (value.type === 'text' && typeof value.text === 'string') return value.text
    if (value.type === 'thinking' && typeof value.thinking === 'string') return value.thinking
    if (typeof value.message === 'string') return value.message
    for (const key of ['content', 'message', 'data', 'payload'] as const) {
        if (key in value) {
            const nested = findTextInValue(value[key], depth + 1)
            if (nested !== null) return nested
        }
    }
    return null
}

function extractTextFromRoleWrapped(value: unknown): string | null {
    if (!isRecord(value)) return null
    return findTextInValue(value.content)
}

function extractTextFromLegacyRaw(raw: unknown): string | null {
    if (typeof raw === 'string') return raw
    if (isRecord(raw)) {
        if (typeof raw.content === 'string') return raw.content
        const direct = extractTextFromRoleWrapped(raw)
        if (direct !== null) return direct
        if (isRecord(raw.data)) {
            const fromData = extractTextFromRoleWrapped(raw.data.message)
            if (fromData !== null) return fromData
        }
        if (isRecord(raw.payload)) {
            const fromPayload = extractTextFromRoleWrapped(raw.payload.message)
            if (fromPayload !== null) return fromPayload
        }
    }
    return null
}

function isRoleWrappedRecord(value: unknown): value is Record<string, unknown> & { role: string; content: unknown } {
    return isRecord(value) && typeof value.role === 'string' && 'content' in value
}

/**
 * The old Web normalizer (`normalizeDecryptedMessage`) only accepts the
 * role names `user` / `agent` / `system`; legacy DB rows occasionally carry
 * `assistant` in the wrapper. Rewrite that alias (recursively through
 * `message` / `data` / `payload` envelopes, the same shapes the old
 * `unwrapRoleWrappedRecordEnvelope` understands) without cloning untouched
 * records (object identity is asserted by existing tests).
 */
function normalizeLegacyRoleEnvelope(value: unknown): unknown {
    if (!isRecord(value)) return value
    let changed = false
    const out: Record<string, unknown> = { ...value }
    if (typeof out.role === 'string' && out.role === 'assistant') {
        out.role = 'agent'
        changed = true
    }
    for (const key of ['message', 'data', 'payload'] as const) {
        const nested = out[key]
        if (!isRecord(nested)) continue
        const normalized = normalizeLegacyRoleEnvelope(nested)
        if (normalized !== nested) {
            out[key] = normalized
            changed = true
        }
    }
    return changed ? out : value
}

const LEGACY_RAW_CONTENT_FAMILIES = new Set(['output', 'codex', 'event'])

function normalizeLegacyRaw(raw: unknown): unknown {
    const normalized = normalizeLegacyRoleEnvelope(raw)
    if (isRoleWrappedRecord(normalized)) return normalized
    // Some raw fallbacks were stored without the outer role wrapper; the old
    // normalizer needs one to hand the payload to normalizeAgentRecord.
    if (isRecord(normalized) && typeof normalized.type === 'string' && LEGACY_RAW_CONTENT_FAMILIES.has(normalized.type)) {
        return { role: 'agent', content: normalized }
    }
    return normalized
}

function projectMessageContent(rawContent: unknown, rawRole: unknown): { role: 'user' | 'assistant' | 'system'; content: unknown; text: string | null } {
    // Hub REST rows wrap imported legacy records as `{type:"legacy", raw:<old record>}`;
    // pass the old record through (normalising only the `assistant` role
    // alias) so the old normalizer reads it.
    if (isRecord(rawContent) && rawContent.type === 'legacy' && 'raw' in rawContent) {
        const raw = normalizeLegacyRaw(rawContent.raw)
        const role = isRoleWrappedRecord(raw) ? normalizeRole(raw.role) : normalizeRole(rawRole)
        return { role, content: raw, text: extractTextFromLegacyRaw(raw) }
    }
    // Already a legacy role-wrapped envelope → keep as-is (role alias
    // normalised, object identity preserved otherwise).
    if (isRoleWrappedRecord(rawContent)) {
        const normalized = normalizeLegacyRoleEnvelope(rawContent)
        const role = normalizeRole((normalized as { role: string }).role)
        return { role, content: normalized, text: extractTextFromRoleWrapped(normalized) }
    }
    const role = normalizeRole(rawRole)
    if (typeof rawContent === 'string') {
        return { role, content: wrapByRole(role, rawContent), text: rawContent }
    }
    if (isRecord(rawContent) && rawContent.type === 'text' && typeof rawContent.text === 'string') {
        return { role, content: wrapByRole(role, rawContent.text, rawContent.attachments), text: rawContent.text }
    }
    if (isRecord(rawContent) && typeof rawContent.text === 'string') {
        return { role, content: wrapByRole(role, rawContent.text), text: rawContent.text }
    }
    const text = rawContent === undefined || rawContent === null ? '' : safeJsonStringify(rawContent)
    return { role, content: wrapByRole(role, text), text }
}

export function projectMessageRow(raw: unknown, ctx?: ProjectionContext): LegacyMessageItem {
    const row = asRecord(raw) ?? {}
    const projected = projectMessageContent(row.content, row.role)
    const id = nonEmptyString(row.id) ?? asString(row.localId) ?? `message:${String(asNumber(row.seq) ?? 0)}`
    const rawLocalId = asString(row.localId)
    const deliveryState = asString(row.deliveryState)
    const createdAt = asNumber(row.createdAt) ?? ctx?.now ?? 0
    // The old Web classifies `id === localId` rows as still-optimistic and
    // `invokedAt === null` user rows as waiting for pickup (they render in the
    // pending area as "checking whether it ran", never in the timeline). The
    // Rust hub reuses the client message id as the persisted row id, so a user
    // row the agent took is projected as a settled server row: keep the row id,
    // drop the colliding optimistic `localId`, and place it at `invokedAt`.
    // Taken is `invokedAt` (the hub notes it when the runner starts the turn on
    // the prompt) or an imported row's own `invoked` state.
    const rowInvokedAt = asNumber(row.invokedAt) ?? null
    const taken = rowInvokedAt !== null || deliveryState === 'invoked'
    // A prompt handed to the runner is shown as sent from when it was made:
    // until the hub has noted the turn's start, that is all it can say.
    const handedOver = deliveryState === 'dispatched' || deliveryState === 'sent'
    const delivered = projected.role === 'user' && (taken || handedOver)
    const localId = delivered && rawLocalId === id ? null : rawLocalId
    const invokedAt = rowInvokedAt ?? (delivered ? createdAt : null)
    const item: LegacyMessageItem = {
        id,
        seq: asNumber(row.seq),
        localId,
        content: projected.content,
        createdAt,
        invokedAt,
        role: projected.role,
        text: projected.text
    }
    if (delivered) item.status = 'sent'
    else if (deliveryState === 'queued') item.status = 'queued'
    else if (deliveryState === 'sending') item.status = 'sending'
    else if (deliveryState === 'failed' || deliveryState === 'cancelled') item.status = 'failed'
    // The hub could not settle the prompt (`lost`: it will never run here; a
    // row the old hub could not verify comes across as it was). The old Web
    // keeps such a row unresolved, with the verdict to offer a resend or a
    // discard — never as waiting or as sent. A row the agent took is settled
    // whatever state it was left in: the turn's start is the fact.
    if (!taken && UNRESOLVED_DELIVERY.has(deliveryState ?? '')) {
        item.deliveryState = 'indeterminate'
        const verdict = UNRESOLVED_DELIVERY.get(deliveryState ?? '')
        if (verdict) item.deliveryVerdict = verdict
    }
    return item
}

/** The old hub's unsettled delivery states, and what a page is told about them (`indeterminate` says nothing more). */
export const UNRESOLVED_DELIVERY: ReadonlyMap<string, 'unknown' | 'absent' | 'lost' | undefined> = new Map([
    ['indeterminate', undefined],
    ['unverified', 'unknown'],
    ['absent', 'absent'],
    ['lost', 'lost']
])

export function projectMessages(rawRows: unknown, ctx?: ProjectionContext): LegacyMessageItem[] {
    if (!Array.isArray(rawRows)) return []
    // A prompt the hub gave up on is no row of the conversation: the old hub
    // deleted a cancelled one, and the page takes it out on `message-cancelled`.
    // Served again it would come back for good as a failed send under every
    // reload — the thing a person already skipped, asking to be skipped again.
    // The hub keeps the row as its record; the conversation does not show it.
    const rows = rawRows.filter(row => isRecord(row) && asString(row.deliveryState) !== 'cancelled')
    // W1.6: keep authored server page order when the hub already returns it,
    // but stable-sort by the legacy timeline position (createdAt, then seq,
    // then id) so a page whose seq space and createdAt disagree still lands in
    // the order the old message-window expects. Rows missing both keep their
    // relative order (index fallback).
    const keyed = rows.map((row, index) => ({
        index,
        message: projectMessageRow(row, ctx),
        at: typeof row.createdAt === 'number' && Number.isFinite(row.createdAt) ? row.createdAt : null,
        seq: typeof row.seq === 'number' && Number.isFinite(row.seq) ? row.seq : null
    }))
    keyed.sort((left, right) => {
        const leftKeyed = left.at !== null || left.seq !== null
        const rightKeyed = right.at !== null || right.seq !== null
        if (!leftKeyed && !rightKeyed) return left.index - right.index
        if (leftKeyed && !rightKeyed) return -1
        if (!leftKeyed && rightKeyed) return 1
        if (left.at !== null && right.at !== null && left.at !== right.at) return left.at - right.at
        if (left.seq !== null && right.seq !== null && left.seq !== right.seq) return left.seq - right.seq
        if (left.at !== null && right.at === null) return -1
        if (left.at === null && right.at !== null) return 1
        if (left.message.id !== right.message.id) return left.message.id < right.message.id ? -1 : 1
        return left.index - right.index
    })
    return keyed.map((entry) => entry.message)
}

export function projectCoreMessage(raw: unknown, ctx?: ProjectionContext): LegacyMessageItem {
    const message = asRecord(raw) ?? {}
    const role = normalizeRole(message.role)
    const kind = asString(message.kind)
    const text = asString(message.text) ?? ''
    const streamId = asString(message.streamId)
    const localId = asString(message.localId)
    const id = nonEmptyString(message.id) ?? localId ?? streamId ?? `core-message:${String(asNumber(message.seq) ?? 0)}`
    let content: unknown
    if (role === 'user') content = userEnvelope(text, undefined)
    else if (role === 'system') content = systemEnvelope(text)
    else content = assistantEnvelope(text, { streamId, reasoning: kind === 'thinking' })
    return {
        id,
        seq: asNumber(message.seq),
        localId,
        content,
        createdAt: asNumber(message.timestamp) ?? ctx?.now ?? 0,
        invokedAt: null,
        role,
        text
    }
}

export function projectViewMessages(rawView?: unknown, ctx?: ProjectionContext): LegacyMessageItem[] {
    const view = normalizeSessionView(rawView)
    if (!view) return []
    return view.messages.map((message) => projectCoreMessage(message, ctx))
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

export function projectSessionStatus(rawDto: unknown, rawView?: unknown, ctx?: ProjectionContext): LegacySessionStatus {
    const view = normalizeSessionView(rawView)
    const dto = normalizeSessionDto(rawDto, view)
    return projectSessionStatusNormalized(dto, view, ctx)
}

function projectSessionStatusNormalized(dto: NormalizedSessionDto, view: NormalizedSessionView | null, ctx?: ProjectionContext): LegacySessionStatus {
    const pending = buildPendingProjection(dto, view)
    const activeTurn = resolveActiveTurn(dto, view)
    const thinking = activeTurn !== null
    const active = legacyActive(dto, thinking, view?.waiting?.waiting === true, pending.pendingRequestsCount, ctx)
    const rawPermissionMode = dto.permissionMode ?? view?.mode?.permissionMode ?? null
    const rawInteractionMode = dto.interactionMode ?? view?.mode?.interactionMode ?? null
    return {
        sessionId: dto.id,
        active,
        thinking,
        needsResync: view?.needsResync ?? false,
        resyncReason: view?.resyncReason ?? null,
        epoch: Math.max(view?.epoch ?? 0, dto.epoch),
        lastSeq: Math.max(view?.lastSeq ?? 0, dto.lastSeq),
        activeTurnId: activeTurn ? (asString(activeTurn.turnId) ?? null) : null,
        activeTurnStatus: activeTurn ? (asString(activeTurn.status) ?? null) : null,
        pendingPermissionCount: pending.pendingPermissions.length,
        pendingQuestionCount: pending.pendingQuestions.length,
        pendingRequestsCount: pending.pendingRequestsCount,
        backgroundTaskCount: activeBackgroundCount(view),
        derivedToolWork: derivedToolWork(view),
        streamCount: view?.streams.length ?? 0,
        permissionMode: rawPermissionMode,
        interactionMode: rawInteractionMode,
        state: view?.state ?? null
    }
}

// ---------------------------------------------------------------------------
// Composite view projection
// ---------------------------------------------------------------------------

export function projectSessionView(rawView: unknown, rawDto?: unknown, ctx?: ProjectionContext): CoreSessionViewModel | null {
    const view = normalizeSessionView(rawView)
    if (!view) return null
    const dto = rawDto === undefined || rawDto === null
        ? normalizeSessionDto({
            id: view.sessionId,
            title: view.title,
            epoch: view.epoch,
            lastSeq: view.lastSeq
        }, view)
        : normalizeSessionDto(rawDto, view)
    const pending = buildPendingProjection(dto, view, ctx)
    const summary = projectSessionSummaryNormalized(dto, view, ctx)
    const session = projectSessionNormalized(dto, view, ctx)

    return {
        sessionId: dto.id || view.sessionId,
        raw: view,
        summary,
        session,
        messages: projectViewMessages(view, ctx),
        tools: view.tools.map(projectTool),
        permissions: pending.pendingPermissions,
        questions: pending.pendingQuestions,
        agentState: session.agentState,
        status: projectSessionStatusNormalized(dto, view, ctx)
    }
}
