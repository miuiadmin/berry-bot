package app.berry.next

import org.json.JSONArray
import org.json.JSONObject

// UI projections of the JSON returned by the Rust core:
//   * listSessionsJson  -> SessionListResponse { sessions: [SessionDto] }
//   * listMachinesJson  -> MachineListResponse  { machines: [MachineDto] }
//   * createSessionJson -> SessionDto (created session)
//   * sessionViewJson   -> berry-client-core::view::SessionView (camelCase)
// Parsed with Android's built-in org.json; unknown fields are ignored.

data class SessionSummary(
    val id: String,
    val title: String?,
    val tag: String?,
    val agent: String?,
    val model: String?,
    val status: String?,
    val permissionMode: String? = null,
    val interactionMode: String? = null,
    val machineId: String? = null,
    val cwd: String? = null,
) {
    val displayTitle: String
        get() = title?.takeIf { it.isNotBlank() } ?: tag?.takeIf { it.isNotBlank() } ?: id

    val subtitle: String?
        get() = listOfNotNull(agent, model, status)
            .filter { it.isNotBlank() }
            .takeIf { it.isNotEmpty() }
            ?.joinToString(" · ")
}

data class ChatMessage(val id: String, val role: String, val kind: String, val text: String)

data class StreamChunk(val streamId: String, val kind: String, val text: String)

data class ToolCall(
    val callId: String,
    val title: String,
    val status: String,
    val input: String?,
    val output: String?,
    val error: String?,
)

data class PermissionOption(val optionId: String, val name: String, val kind: String) {
    val displayName: String get() = name.ifBlank { optionId }
    val isAllow: Boolean get() = kind.startsWith("allow")
}

data class PermissionRequest(
    val requestId: String,
    val title: String,
    val description: String?,
    val input: String?,
    val options: List<PermissionOption>,
)

data class QuestionRequest(val requestId: String, val prompt: String, val toolCallId: String?)

// Session mode (`SessionView.mode` / `SessionDto.permissionMode|interactionMode`).
data class SessionMode(
    val mode: String? = null,
    val permissionMode: String? = null,
    val interactionMode: String? = null,
)

data class GoalInfo(
    val goalId: String = "",
    val objective: String,
    val status: String = "active",
    val tokensUsed: Long? = null,
    val tokenBudget: Long? = null,
    val iterations: Long? = null,
    val timeUsedSeconds: Long? = null,
    val confidence: String? = null,
    val origin: String? = null,
    val lastReason: String? = null,
) {
    val progressText: String
        get() = buildList {
            add(status)
            val used = tokensUsed
            val budget = tokenBudget
            if (used != null) {
                add(if (budget != null) "$used/$budget tok" else "$used tok")
            } else if (budget != null) {
                add("budget $budget tok")
            }
            iterations?.let { add("$it iters") }
            timeUsedSeconds?.let { add("${it}s") }
            confidence?.let { add("confidence $it") }
            origin?.let { add("origin $it") }
        }.joinToString(" · ")
}

data class GoalCommandInfo(
    val action: String,
    val objective: String? = null,
    val executedLocally: Boolean? = null,
    val timestamp: Long? = null,
    val seq: Long? = null,
)

data class PlanEntryInfo(
    val content: String,
    val status: String? = null,
    val priority: String? = null,
)

data class PlanInfo(
    val planId: String = "",
    val kind: String? = null,
    val status: String? = null,
    val entries: List<PlanEntryInfo> = emptyList(),
    val markdown: String? = null,
) {
    /** True while the plan is an actionable proposal (mirrors hub acceptance). */
    val isPendingProposed: Boolean
        get() {
            if (kind != null && kind != "proposed_plan") return false
            val value = status?.lowercase().orEmpty()
            return value.isEmpty() || value == "pending" || value == "proposed"
        }

    val entryLines: List<String>
        get() = entries.map { "[${it.status ?: "pending"}] ${it.content}" }
}

data class WorkflowPhaseInfo(
    val index: Int,
    val title: String,
    val detail: String? = null,
    val status: String? = null,
)

data class WorkflowAgentInfo(
    val index: Int,
    val label: String,
    val phaseIndex: Int? = null,
    val state: String? = null,
    val agentId: String? = null,
    val model: String? = null,
    val tokens: Long? = null,
    val toolCalls: Long? = null,
    val durationMs: Long? = null,
    val error: String? = null,
)

data class WorkflowInfo(
    val workflowId: String,
    val name: String? = null,
    val description: String? = null,
    val status: String = "unknown",
    val background: Boolean? = null,
    val jobId: String? = null,
    val phases: List<WorkflowPhaseInfo> = emptyList(),
    val agents: List<WorkflowAgentInfo> = emptyList(),
    val returnValue: String? = null,
    val error: String? = null,
) {
    val displayName: String get() = name?.takeIf { it.isNotBlank() } ?: workflowId.ifBlank { "?" }
}

data class BackgroundTaskInfo(
    val taskId: String,
    val kind: String = "unknown",
    val label: String? = null,
    val description: String? = null,
    val command: String? = null,
    val status: String = "unknown",
    val awaited: Boolean? = null,
    val needsUserAction: Boolean? = null,
    val exitCode: Long? = null,
    val outputPath: String? = null,
) {
    val displayLabel: String get() = label?.takeIf { it.isNotBlank() } ?: taskId.ifBlank { "(task)" }
}

data class SubagentInfo(
    val agentId: String,
    val parentAgentId: String? = null,
    val origin: String? = null,
    val title: String? = null,
    val agentType: String? = null,
    val model: String? = null,
    val status: String = "unknown",
    val result: String? = null,
    val error: String? = null,
    val tokens: Long? = null,
) {
    val displayName: String get() = title?.takeIf { it.isNotBlank() } ?: agentId.ifBlank { "(agent)" }
}

data class ErrorRetryInfo(
    val attempt: Int? = null,
    val maxAttempts: Int? = null,
    val retryAfterMs: Long? = null,
    val message: String? = null,
)

data class ErrorInfo(
    val kind: String = "error",
    val message: String = "",
    val code: String? = null,
    val retryable: Boolean? = null,
    val resolved: Boolean = false,
    val retry: ErrorRetryInfo? = null,
    val timestamp: Long? = null,
)

data class NoticeInfo(
    val id: String = "",
    val severity: String? = null,
    val title: String? = null,
    val description: String? = null,
    val message: String? = null,
    val timestamp: Long? = null,
)

data class CompactionInfo(
    val id: String = "",
    val status: String = "unknown",
    val trigger: String? = null,
    val summary: String? = null,
    val tokensBefore: Long? = null,
    val tokensAfter: Long? = null,
    val error: String? = null,
    val timestamp: Long? = null,
)

data class SessionView(
    val sessionId: String,
    val title: String?,
    val state: String? = null,
    val mode: SessionMode? = null,
    val needsResync: Boolean,
    val resyncReason: String?,
    val messages: List<ChatMessage>,
    val streams: List<StreamChunk>,
    val tools: List<ToolCall>,
    val pendingPermissions: List<PermissionRequest>,
    val questions: List<QuestionRequest>,
    val goal: GoalInfo?,
    val goalCommands: List<GoalCommandInfo> = emptyList(),
    val plan: PlanInfo?,
    val workflows: List<WorkflowInfo> = emptyList(),
    val background: List<BackgroundTaskInfo> = emptyList(),
    val subagents: List<SubagentInfo> = emptyList(),
    val errors: List<ErrorInfo> = emptyList(),
    val notices: List<NoticeInfo> = emptyList(),
    val compactions: List<CompactionInfo> = emptyList(),
    val usageLine: String?,
    val isTurnActive: Boolean,
)

data class SetSessionModeResult(
    val session: SessionSummary? = null,
    val mode: SessionMode? = null,
    val dispatched: Boolean = false,
)

fun parseSessionList(json: String): List<SessionSummary> {
    val root = JSONObject(json)
    return root.optJSONArray("sessions").objects().map(::parseSessionSummary)
}

internal fun parseSessionSummary(o: JSONObject): SessionSummary = SessionSummary(
    id = o.optString("id"),
    title = o.nullableString("title"),
    tag = o.nullableString("tag"),
    agent = o.nullableString("agent"),
    model = o.nullableString("model"),
    status = o.nullableString("status"),
    permissionMode = o.nullableString("permissionMode"),
    interactionMode = o.nullableString("interactionMode"),
    machineId = o.nullableString("machineId"),
    cwd = o.nullableString("cwd"),
)

/** One runner machine from `GET /api/v1/machines` (`MachineDto`). */
data class MachineInfo(
    val id: String,
    val namespace: String? = null,
    val name: String? = null,
    val runnerVersion: String? = null,
    val onlineState: String = "offline",
    val lastSeenAt: Long? = null,
) {
    val isOnline: Boolean get() = onlineState.equals("online", ignoreCase = true)

    val displayName: String get() = name?.takeIf { it.isNotBlank() } ?: id

    /** Label for the machine picker: name/id · state · runner version. */
    val dropdownLabel: String
        get() = buildList {
            add(displayName)
            if (!name.isNullOrBlank() && name != id) add(id)
            add(onlineState.ifBlank { "unknown" })
            runnerVersion?.takeIf { it.isNotBlank() }?.let { add("v$it") }
        }.joinToString(" · ")
}

/** Parse `listMachinesJson()` (`MachineListResponse`: `{machines: [MachineDto]}`). */
fun parseMachineList(json: String): List<MachineInfo> {
    val root = JSONObject(json)
    return root.optJSONArray("machines").objects().mapNotNull { m ->
        val id = m.optString("id")
        if (id.isBlank()) {
            null
        } else {
            MachineInfo(
                id = id,
                namespace = m.nullableString("namespace"),
                name = m.nullableString("name"),
                runnerVersion = m.nullableString("runnerVersion"),
                onlineState = m.nullableString("onlineState") ?: "offline",
                lastSeenAt = m.nullableLong("lastSeenAt"),
            )
        }
    }
}

/**
 * Parse `createSessionJson()` — a bare `SessionDto` (also accepts a
 * `{session: {...}}` envelope). Returns `null` when no session id is present.
 */
fun parseCreatedSession(json: String): SessionSummary? {
    val root = runCatching { JSONObject(json) }.getOrNull() ?: return null
    val o = root.optJSONObject("session") ?: root
    val id = o.optString("id")
    if (id.isBlank()) return null
    return parseSessionSummary(o)
}

/** `SetSessionModeResponse` JSON (`{session, mode, dispatched, commandId}`). */
fun parseSetSessionModeResponse(json: String): SetSessionModeResult {
    val o = runCatching { JSONObject(json) }.getOrNull()
    return SetSessionModeResult(
        session = o?.optJSONObject("session")?.let(::parseSessionSummary),
        mode = parseModeJson(o?.optJSONObject("mode")),
        dispatched = o?.optBoolean("dispatched", false) == true,
    )
}

internal fun parseModeJson(json: JSONObject?): SessionMode? {
    if (json == null) return null
    val info = SessionMode(
        mode = json.nullableString("mode"),
        permissionMode = json.nullableString("permissionMode"),
        interactionMode = json.nullableString("interactionMode"),
    )
    return info.takeUnless {
        it.mode == null && it.permissionMode == null && it.interactionMode == null
    }
}

internal fun parseGoalJson(json: JSONObject?): GoalInfo? {
    if (json == null) return null
    val objective = json.optString("objective")
    if (objective.isBlank()) return null
    return GoalInfo(
        goalId = json.optString("goalId"),
        objective = objective,
        status = json.optString("status", "active"),
        tokensUsed = json.nullableLong("tokensUsed"),
        tokenBudget = json.nullableLong("tokenBudget"),
        iterations = json.nullableLong("iterations"),
        timeUsedSeconds = json.nullableLong("timeUsedSeconds"),
        confidence = json.nullableString("confidence"),
        origin = json.nullableString("origin"),
        lastReason = json.nullableString("lastReason"),
    )
}

internal fun parsePlanJson(json: JSONObject?): PlanInfo? {
    if (json == null) return null
    val entries = json.optJSONArray("entries").objects().mapNotNull { e ->
        val content = e.optString("content")
        if (content.isBlank()) null else PlanEntryInfo(
            content = content,
            status = e.nullableString("status"),
            priority = e.nullableString("priority"),
        )
    }
    return PlanInfo(
        planId = json.optString("planId"),
        kind = json.nullableString("kind"),
        status = json.nullableString("status"),
        entries = entries,
        markdown = json.nullableString("markdown"),
    )
}

fun parseSessionView(json: String): SessionView {
    val o = JSONObject(json)

    val messages = o.optJSONArray("messages").objects().map { m ->
        ChatMessage(
            id = m.optString("id"),
            role = m.optString("role", "assistant"),
            kind = m.optString("kind", "message"),
            text = m.optString("text"),
        )
    }

    val streams = o.optJSONArray("streams").objects().map { s ->
        StreamChunk(
            streamId = s.optString("streamId"),
            kind = s.optString("kind", "text"),
            text = s.optString("text"),
        )
    }

    val tools = o.optJSONArray("tools").objects().map { t ->
        ToolCall(
            callId = t.optString("callId"),
            title = t.nullableString("title") ?: t.nullableString("name") ?: t.optString("callId"),
            status = t.optString("status", "pending"),
            input = t.opt("input")?.takeUnless { it == JSONObject.NULL }?.toString(),
            output = t.opt("output")?.takeUnless { it == JSONObject.NULL }?.toString(),
            error = t.nullableString("error"),
        )
    }

    val permissions = o.optJSONArray("pendingPermissions").objects().map { p ->
        PermissionRequest(
            requestId = p.optString("requestId"),
            title = p.nullableString("title") ?: p.nullableString("kind") ?: "需要授权",
            description = p.nullableString("description"),
            input = p.opt("input")?.takeUnless { it == JSONObject.NULL }?.toString(),
            options = p.optJSONArray("options").objects().map { opt ->
                PermissionOption(
                    optionId = opt.optString("optionId"),
                    name = opt.optString("name"),
                    kind = opt.optString("kind"),
                )
            },
        )
    }

    val questions = o.optJSONArray("questions").objects().map { q ->
        QuestionRequest(
            requestId = q.optString("requestId"),
            prompt = q.nullableString("prompt") ?: "agent 需要你的回答",
            toolCallId = q.nullableString("toolCallId"),
        )
    }

    val goal = parseGoalJson(o.optJSONObject("goal"))

    val goalCommands = o.optJSONArray("goalCommands").objects().map { c ->
        GoalCommandInfo(
            action = c.optString("action"),
            objective = c.nullableString("objective"),
            executedLocally = c.nullableBoolean("executedLocally"),
            timestamp = c.nullableLong("timestamp"),
            seq = c.nullableLong("seq"),
        )
    }

    val plan = parsePlanJson(o.optJSONObject("plan"))

    val workflows = o.optJSONArray("workflows").objects().map { w ->
        val phases = w.optJSONArray("phases").objects().map { p ->
            WorkflowPhaseInfo(
                index = p.optInt("index"),
                title = p.optString("title"),
                detail = p.nullableString("detail"),
                status = p.nullableString("status"),
            )
        }
        val agents = w.optJSONArray("agents").objects().map { a ->
            WorkflowAgentInfo(
                index = a.optInt("index"),
                label = a.optString("label"),
                phaseIndex = a.nullableInt("phaseIndex"),
                state = a.nullableString("state"),
                agentId = a.nullableString("agentId"),
                model = a.nullableString("model"),
                tokens = a.nullableLong("tokens"),
                toolCalls = a.nullableLong("toolCalls"),
                durationMs = a.nullableLong("durationMs"),
                error = a.nullableString("error"),
            )
        }
        WorkflowInfo(
            workflowId = w.optString("workflowId"),
            name = w.nullableString("name"),
            description = w.nullableString("description"),
            status = w.optString("status", "unknown"),
            background = w.nullableBoolean("background"),
            jobId = w.nullableString("jobId"),
            phases = phases,
            agents = agents,
            returnValue = w.nullableString("returnValue"),
            error = w.nullableString("error"),
        )
    }

    val background = o.optJSONArray("background").objects().map { b ->
        BackgroundTaskInfo(
            taskId = b.optString("taskId"),
            kind = b.optString("kind", "unknown"),
            label = b.nullableString("label"),
            description = b.nullableString("description"),
            command = b.nullableString("command"),
            status = b.optString("status", "unknown"),
            awaited = b.nullableBoolean("awaited"),
            needsUserAction = b.nullableBoolean("needsUserAction"),
            exitCode = b.nullableLong("exitCode"),
            outputPath = b.nullableString("outputPath"),
        )
    }

    val subagents = o.optJSONArray("subagents").objects().map { a ->
        SubagentInfo(
            agentId = a.optString("agentId"),
            parentAgentId = a.nullableString("parentAgentId"),
            origin = a.nullableString("origin"),
            title = a.nullableString("title"),
            agentType = a.nullableString("agentType"),
            model = a.nullableString("model"),
            status = a.optString("status", "unknown"),
            result = a.nullableString("result"),
            error = a.nullableString("error"),
            tokens = a.nullableLong("tokens"),
        )
    }

    val errors = o.optJSONArray("errors").objects().map { e ->
        val err = e.optJSONObject("error")
        val retry = e.optJSONObject("retry")?.let { r ->
            ErrorRetryInfo(
                attempt = r.nullableInt("attempt"),
                maxAttempts = r.nullableInt("maxAttempts"),
                retryAfterMs = r.nullableLong("retryAfterMs"),
                message = r.nullableString("message"),
            )
        }
        ErrorInfo(
            kind = err?.optString("kind", "error") ?: "error",
            message = err?.optString("message").orEmpty(),
            code = err?.nullableString("code"),
            retryable = err?.nullableBoolean("retryable"),
            resolved = e.optBoolean("resolved", false),
            retry = retry,
            timestamp = e.nullableLong("timestamp"),
        )
    }

    val notices = o.optJSONArray("notices").objects().map { n ->
        NoticeInfo(
            id = n.optString("id"),
            severity = n.nullableString("severity"),
            title = n.nullableString("title"),
            description = n.nullableString("description"),
            message = n.nullableString("message"),
            timestamp = n.nullableLong("timestamp"),
        )
    }

    val compactions = o.optJSONArray("compactions").objects().map { c ->
        CompactionInfo(
            id = c.optString("id"),
            status = c.optString("status", "unknown"),
            trigger = c.nullableString("trigger"),
            summary = c.nullableString("summary"),
            tokensBefore = c.nullableLong("tokensBefore"),
            tokensAfter = c.nullableLong("tokensAfter"),
            error = c.nullableString("error"),
            timestamp = c.nullableLong("timestamp"),
        )
    }

    val usageLine = o.optJSONObject("usage")?.let { u ->
        val bits = mutableListOf("in ${u.optLong("inputTokens")}", "out ${u.optLong("outputTokens")}")
        u.nullableLong("totalTokens")?.let { bits += "total $it" }
        u.nullableLong("contextTokens")?.let { ctx ->
            val window = u.nullableLong("contextWindow")
            bits += if (window != null) "ctx $ctx/$window" else "ctx $ctx"
        }
        u.nullableString("model")?.let { bits += it }
        bits.joinToString(" · ")
    }

    return SessionView(
        sessionId = o.optString("sessionId"),
        title = o.nullableString("title"),
        state = o.nullableString("state"),
        mode = parseModeJson(o.optJSONObject("mode")),
        needsResync = o.optBoolean("needsResync", false),
        resyncReason = o.nullableString("resyncReason"),
        messages = messages,
        streams = streams,
        tools = tools,
        pendingPermissions = permissions,
        questions = questions,
        goal = goal,
        goalCommands = goalCommands,
        plan = plan,
        workflows = workflows,
        background = background,
        subagents = subagents,
        errors = errors,
        notices = notices,
        compactions = compactions,
        usageLine = usageLine,
        isTurnActive = o.has("activeTurn") && !o.isNull("activeTurn"),
    )
}

internal fun JSONArray?.objects(): List<JSONObject> {
    if (this == null) return emptyList()
    val out = ArrayList<JSONObject>(length())
    for (i in 0 until length()) {
        optJSONObject(i)?.let { out += it }
    }
    return out
}

internal fun JSONObject.nullableString(key: String): String? {
    if (!has(key) || isNull(key)) return null
    return optString(key).ifEmpty { null }
}

internal fun JSONObject.nullableLong(key: String): Long? {
    if (!has(key) || isNull(key)) return null
    return optLong(key)
}

internal fun JSONObject.nullableInt(key: String): Int? {
    if (!has(key) || isNull(key)) return null
    return optInt(key)
}

internal fun JSONObject.nullableBoolean(key: String): Boolean? {
    if (!has(key) || isNull(key)) return null
    return optBoolean(key)
}
