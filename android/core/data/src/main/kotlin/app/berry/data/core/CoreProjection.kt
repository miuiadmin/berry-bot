package app.berry.data.core

import app.berry.protocol.wire.AgentState
import app.berry.protocol.wire.AgentStateCompletedRequest
import app.berry.protocol.wire.AgentStatePermissionOption
import app.berry.protocol.wire.AgentStateRequest
import app.berry.protocol.wire.BerryJson
import app.berry.protocol.wire.ConversationHistoryCapabilities
import app.berry.protocol.wire.GithubPrExternalRef
import app.berry.protocol.wire.LastModelError
import app.berry.protocol.wire.MetadataSummary
import app.berry.protocol.wire.PendingRequest
import app.berry.protocol.wire.PromptWait
import app.berry.protocol.wire.Session
import app.berry.protocol.wire.SessionCapabilities
import app.berry.protocol.wire.SessionMetadata
import app.berry.protocol.wire.SessionReadState
import app.berry.protocol.wire.SessionSummary
import app.berry.protocol.wire.SessionSummaryMetadata
import app.berry.protocol.wire.SummaryText
import app.berry.protocol.wire.TodoItem
import app.berry.protocol.wire.TodoProgress
import app.berry.protocol.wire.WorktreeMetadata
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

/**
 * Projection of the Rust Berry Core state (`SessionDto` + `SessionView` JSON,
 * see `berry-client-core`) into the legacy wire models the Android UI renders
 * (`app.berry.protocol.wire.SessionSummary` / `Session`).
 *
 * This is the Kotlin twin of the web core-bridge projection
 * (`web/src/core-bridge/projectionCore.ts` + `projectionSession.ts`,
 * `projectSessionSummary` / `projectSession` / `projectAgentState`), so both
 * clients project the core's answer the same way: the hub decides `active`
 * (`availability`), the view's `activeTurn` decides `thinking`, pending
 * permissions/questions keep the core's request ids and tool names, and the
 * metadata is the core's metadata with the derived defaults the old clients
 * read (`path`, `host`, `lifecycleState`, `capabilities`).
 *
 * Inputs are plain JSON objects: the core's `SessionDto` / `SessionView` wire
 * shapes (`camelCase`). Missing or malformed fields fall back exactly like the
 * web projection (no throw on garbage).
 */
object CoreProjection {
    /** Resolved permission/question records for a session (the bridge keeps them from resolved events). */
    data class ResolvedRecord(
        val requestId: String? = null,
        val toolCallId: String? = null,
        val title: String? = null,
        val input: JsonElement? = null,
        val payload: JsonElement? = null,
        val options: JsonArray? = null,
        val optionId: String? = null,
        val resolution: String? = null,
        val timestamp: Long? = null,
        val reason: String? = null,
        val prompt: String? = null,
        val fields: JsonElement? = null,
        val answers: JsonElement? = null,
    )

    data class ResolvedLog(
        val permissions: Map<String, ResolvedRecord> = emptyMap(),
        val questions: Map<String, ResolvedRecord> = emptyMap(),
    )

    /**
     * Context for a projection: what the bridge knows that the DTO/view alone
     * do not carry.
     */
    data class ProjectionContext(
        val now: Long = 0,
        /** When each pending request was first seen locally (request id → epoch ms). */
        val pendingSeenAt: Map<String, Long> = emptyMap(),
        /** Requests the session already resolved (kept by the bridge from resolved events). */
        val resolved: ResolvedLog? = null,
        /** Online machine ids; only consulted when the DTO has no `availability`. */
        val onlineMachineIds: Set<String>? = null,
    )

    // -----------------------------------------------------------------------
    // Normalised inputs
    // -----------------------------------------------------------------------

    data class Availability(val state: String, val reason: String?)

    data class NormalizedSessionDto(
        val id: String,
        val namespace: String,
        val machineId: String?,
        val availability: Availability?,
        val tag: String?,
        val agent: String?,
        val model: String?,
        val cwd: String?,
        val status: String?,
        val title: String?,
        val titleLocked: Boolean,
        val pinned: Boolean,
        val pinnedAt: Long?,
        val globalPinned: Boolean,
        val unreadCount: Long?,
        val lastReadSeq: Long?,
        val manualUnread: Boolean,
        val readStateVersion: Long?,
        val permissionMode: String?,
        val interactionMode: String?,
        val epoch: Long,
        val lastSeq: Long,
        val createdAt: Long,
        val updatedAt: Long,
        val lastEventAt: Long?,
        val lastUserMessageAt: Long?,
        val metadata: JsonObject?,
        val activeTaskCount: Long?,
        val nextTaskRunAt: Long?,
        val thinking: Boolean?,
        val activeTurnId: String?,
        val activeTurnStatus: String?,
        val activeTurnStartedAt: Long?,
        val transcriptSeq: Long?,
    )

    data class NormalizedSessionView(
        val sessionId: String,
        val epoch: Long,
        val lastSeq: Long,
        val title: String?,
        val state: String?,
        val mode: JsonObject?,
        val needsResync: Boolean,
        val resyncReason: String?,
        val messages: List<JsonObject>,
        val streams: List<JsonObject>,
        val tools: List<JsonObject>,
        val pendingPermissions: List<JsonObject>,
        val questions: List<JsonObject>,
        val plan: JsonObject?,
        val background: List<JsonObject>,
        val usage: JsonObject?,
        val activeTurn: JsonObject?,
        val waiting: JsonObject?,
    )

    // -----------------------------------------------------------------------
    // JSON helpers (tolerant: wrong types read as absent, like the web)
    // -----------------------------------------------------------------------

    private fun JsonObject.str(key: String): String? =
        (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content

    private fun JsonObject.nonEmpty(key: String): String? =
        str(key)?.trim()?.takeIf { it.isNotEmpty() }

    private fun JsonObject.num(key: String): Long? = (this[key] as? JsonPrimitive)?.let { primitive ->
        if (primitive.isString) return null
        primitive.longOrNull ?: primitive.content.toDoubleOrNull()?.let { d ->
            if (d.isFinite() && d == kotlin.math.floor(d) && kotlin.math.abs(d) < 9.0e18) d.toLong() else null
        }
    }

    private fun JsonObject.bool(key: String): Boolean? =
        (this[key] as? JsonPrimitive)?.takeIf { !it.isString }?.booleanOrNull

    private fun JsonObject.obj(key: String): JsonObject? = this[key] as? JsonObject

    private fun JsonObject.objects(key: String): List<JsonObject> =
        (this[key] as? JsonArray)?.mapNotNull { it as? JsonObject } ?: emptyList()

    private fun JsonObject.array(key: String): JsonArray? = this[key] as? JsonArray

    private fun jsonObjectOrNull(value: JsonElement?): JsonObject? = value as? JsonObject

    private fun jsonArrayOrNull(value: JsonElement?): JsonArray? = value as? JsonArray

    private fun stringOrNull(value: JsonElement?): String? =
        (value as? JsonPrimitive)?.takeIf { it.isString }?.content

    private fun longOrNull(value: JsonElement?): Long? =
        (value as? JsonPrimitive)?.let { primitive ->
            if (primitive.isString) null
            else primitive.longOrNull ?: primitive.content.toDoubleOrNull()?.takeIf { it.isFinite() }?.toLong()
        }

    // -----------------------------------------------------------------------
    // Normalisation
    // -----------------------------------------------------------------------

    fun normalizeAvailability(value: JsonElement?): Availability? {
        val record = jsonObjectOrNull(value) ?: return null
        return Availability(state = record.nonEmpty("state") ?: "unknown", reason = record.nonEmpty("reason"))
    }

    fun normalizeSessionDto(raw: JsonObject?, fallbackView: JsonObject? = null): NormalizedSessionDto {
        val source = raw ?: JsonObject(emptyMap())
        val view = fallbackView ?: JsonObject(emptyMap())
        val metadata = source.obj("metadata")
        val viewLastSeq = view.num("lastSeq")
        val viewEpoch = view.num("epoch")
        val title = source.str("title")
        val fallbackTitle = view.str("title")
        return NormalizedSessionDto(
            id = source.str("id") ?: view.str("sessionId") ?: "",
            namespace = source.str("namespace") ?: "default",
            machineId = source.str("machineId"),
            availability = normalizeAvailability(source["availability"]),
            tag = source.str("tag"),
            agent = source.str("agent"),
            model = source.str("model"),
            cwd = source.str("cwd"),
            status = source.str("status"),
            title = title ?: fallbackTitle,
            titleLocked = source.bool("titleLocked") ?: false,
            pinned = source.bool("pinned") ?: false,
            pinnedAt = source.num("pinnedAt"),
            globalPinned = metadata?.bool("globalPinned") == true,
            unreadCount = source.num("unreadCount"),
            lastReadSeq = source.num("lastReadSeq"),
            manualUnread = source.bool("manualUnread") ?: false,
            readStateVersion = source.num("readStateVersion"),
            permissionMode = source.str("permissionMode"),
            interactionMode = source.str("interactionMode"),
            epoch = source.num("epoch") ?: viewEpoch ?: 0,
            lastSeq = source.num("lastSeq") ?: viewLastSeq ?: 0,
            createdAt = source.num("createdAt") ?: 0,
            updatedAt = source.num("updatedAt") ?: 0,
            lastEventAt = source.num("lastEventAt"),
            lastUserMessageAt = source.num("lastUserMessageAt"),
            metadata = metadata,
            activeTaskCount = source.num("activeTaskCount"),
            nextTaskRunAt = source.num("nextTaskRunAt"),
            thinking = source.bool("thinking"),
            activeTurnId = source.str("activeTurnId"),
            activeTurnStatus = source.str("activeTurnStatus"),
            activeTurnStartedAt = source.num("activeTurnStartedAt"),
            transcriptSeq = source.num("transcriptSeq"),
        )
    }

    fun normalizeSessionView(raw: JsonObject?): NormalizedSessionView? {
        if (raw == null) return null
        return NormalizedSessionView(
            sessionId = raw.str("sessionId") ?: "",
            epoch = raw.num("epoch") ?: 0,
            lastSeq = raw.num("lastSeq") ?: 0,
            title = raw.str("title"),
            state = raw.str("state"),
            mode = raw.obj("mode"),
            needsResync = raw.bool("needsResync") ?: false,
            resyncReason = raw.str("resyncReason"),
            messages = raw.objects("messages"),
            streams = raw.objects("streams"),
            tools = raw.objects("tools"),
            pendingPermissions = raw.objects("pendingPermissions"),
            questions = raw.objects("questions"),
            plan = raw.obj("plan"),
            background = raw.objects("background"),
            usage = raw.obj("usage"),
            activeTurn = raw.obj("activeTurn"),
            waiting = raw.obj("waiting"),
        )
    }

    // -----------------------------------------------------------------------
    // Constants
    // -----------------------------------------------------------------------

    private val PERMISSION_MODES = setOf(
        "default", "acceptEdits", "auto", "bypassPermissions", "plan", "ask", "debug",
        "autoReview", "read-only", "safe-yolo", "yolo", "request-review", "always-proceed",
    )
    private val CODEX_COLLABORATION_MODES = setOf("default", "plan")
    private val INPUT_REQUEST_TOOLS = setOf(
        "AskUserQuestion", "ask_user_question", "CursorAskQuestion", "cursor_ask_question",
        "ExitPlanMode", "exit_plan_mode", "request_user_input",
    )
    private val ACTIVE_BACKGROUND_STATUSES = setOf("running", "monitoring", "waiting", "blocked")
    private val OPEN_TOOL_STATUSES = setOf("pending", "in_progress", "awaiting_approval")
    private const val PENDING_REQUEST_SUMMARY_CAP = 5
    private const val DEFAULT_SUMMARY_PROMPT = "请填写"

    private val AGENT_SESSION_ID_FIELD_BY_FLAVOR = mapOf(
        "claude" to "claudeSessionId",
        "codex" to "codexSessionId",
        "gemini" to "geminiSessionId",
        "opencode" to "opencodeSessionId",
        "grok" to "grokSessionId",
        "agy" to "agySessionId",
        "cursor" to "cursorSessionId",
        "kimi" to "kimiSessionId",
        "copilot" to "copilotSessionId",
        "pi" to "piSessionId",
        "dsh" to "dshSessionId",
        "hermes" to "hermesSessionId",
        "berry" to "berrySessionId",
    )

    private val AGENT_SESSION_ID_FALLBACK_FIELDS = listOf(
        "codexSessionId", "claudeSessionId", "geminiSessionId", "opencodeSessionId",
        "grokSessionId", "agySessionId", "cursorSessionId", "kimiSessionId",
        "copilotSessionId", "dshSessionId", "piSessionId",
    )

    // -----------------------------------------------------------------------
    // Shared derived values
    // -----------------------------------------------------------------------

    data class TurnInfo(val turnId: String?, val startedAt: Long?, val status: String?)

    fun resolveActiveTurn(dto: NormalizedSessionDto, view: NormalizedSessionView?): TurnInfo? {
        val dispatchedNotStarted = dto.thinking == true && dto.activeTurnId.isNullOrEmpty()
        if (view != null && !dispatchedNotStarted && view.epoch == dto.epoch && view.lastSeq > dto.lastSeq) {
            return view.activeTurn?.let(::turnInfo)
        }
        if (dto.thinking == false) return null
        if (dto.thinking == true) {
            val fromView = view?.activeTurn?.let(::turnInfo)
            return fromView ?: TurnInfo(
                turnId = dto.activeTurnId,
                startedAt = dto.activeTurnStartedAt,
                status = dto.activeTurnStatus ?: "running",
            )
        }
        return view?.activeTurn?.let(::turnInfo)
    }

    private fun turnInfo(turn: JsonObject): TurnInfo =
        TurnInfo(turnId = turn.str("turnId"), startedAt = turn.num("startedAt"), status = turn.str("status"))

    fun activeBackgroundCount(view: NormalizedSessionView?): Int {
        view ?: return 0
        return view.background.count { task -> task.str("status") in ACTIVE_BACKGROUND_STATUSES }
    }

    fun derivedToolWork(view: NormalizedSessionView?): Boolean {
        view ?: return false
        return view.tools.any { tool -> tool.str("status") in OPEN_TOOL_STATUSES }
    }

    private fun computePromptWait(dto: NormalizedSessionDto, view: NormalizedSessionView?): PromptWait? {
        val waiting = view?.waiting ?: return null
        if (waiting.bool("waiting") == false) return null
        val reason = waiting.nonEmpty("reason") ?: if (view.activeTurn != null) "agent_turn" else "agent_offline"
        val since = waiting.num("since") ?: waiting.num("timestamp") ?: dto.updatedAt
        return PromptWait(
            reason = reason,
            since = since,
            turnStartedAt = waiting.num("turnStartedAt"),
            lastProgressAt = waiting.num("lastProgressAt"),
            attempts = waiting.num("attempts")?.toInt(),
            machineBusy = waiting.num("machineBusy")?.toInt(),
            machineCapacity = waiting.num("machineCapacity")?.toInt(),
        )
    }

    private fun readStateOf(dto: NormalizedSessionDto): SessionReadState {
        val readSeq = dto.lastReadSeq ?: 0
        val version = dto.readStateVersion ?: readSeq
        return SessionReadState(readRevision = readSeq, manualUnread = dto.manualUnread, version = version)
    }

    private fun contentRevisionOf(dto: NormalizedSessionDto, view: NormalizedSessionView?): Long {
        val head = maxOf(view?.lastSeq ?: 0, dto.lastSeq)
        val seen = dto.transcriptSeq
        return if (seen != null && seen >= 0) minOf(head, seen) else head
    }

    private fun resolvedModel(dto: NormalizedSessionDto, view: NormalizedSessionView?): String? {
        dto.model?.let { return it }
        return view?.usage?.str("model")
    }

    private fun computeTodoProgressFromView(view: NormalizedSessionView?): TodoProgress? {
        val entries = view?.plan?.objects("entries") ?: return null
        if (entries.isEmpty()) return null
        val completed = entries.count { it.str("status") == "completed" }
        return TodoProgress(completed = completed, total = entries.size)
    }

    private fun projectTodos(view: NormalizedSessionView?): List<TodoItem>? {
        val plan = view?.plan ?: return null
        val entries = plan.objects("entries")
        if (entries.isEmpty()) return null
        return entries.map { entry ->
            val rawStatus = entry.str("status")
            val status = if (rawStatus == "in_progress" || rawStatus == "completed" || rawStatus == "pending") rawStatus else "pending"
            val rawPriority = entry.str("priority")
            val priority = if (rawPriority == "high" || rawPriority == "medium" || rawPriority == "low") rawPriority else "medium"
            TodoItem(
                content = entry.str("content") ?: "",
                status = status,
                priority = priority,
                id = entry.str("id") ?: "",
                activeForm = entry.str("activeForm"),
            )
        }
    }

    private fun legacyActive(
        dto: NormalizedSessionDto,
        thinking: Boolean,
        waiting: Boolean,
        pendingRequestsCount: Int,
        ctx: ProjectionContext,
    ): Boolean {
        if (dto.status == "archived") return false
        dto.availability?.let { return it.state == "ready" }
        val machineId = dto.machineId
        val machineAttached = dto.status == "active" && !machineId.isNullOrEmpty() &&
            (ctx.onlineMachineIds == null || ctx.onlineMachineIds.contains(machineId))
        return thinking || waiting || pendingRequestsCount > 0 || machineAttached
    }

    private fun sessionEfforts(metadata: JsonObject?): Pair<String?, String?> {
        fun named(key: String): String? = metadata?.str(key)?.trim()?.takeIf { it.isNotEmpty() }
        val reasoning = named("modelReasoningEffort") ?: named("effort")
        val effort = named("effort") ?: named("modelReasoningEffort")
        return reasoning to effort
    }

    // -----------------------------------------------------------------------
    // Metadata
    // -----------------------------------------------------------------------

    private fun decodeMetadata(metadata: JsonObject?): SessionMetadata? {
        metadata ?: return null
        // The wire model requires `summary.updatedAt`; the core metadata may
        // carry a summary without it — default it so the rest still decodes.
        val summary = metadata["summary"] as? JsonObject
        val patched = buildMap {
            putAll(metadata)
            // The wire model requires path/host; the core's metadata may omit them.
            if (!metadata.containsKey("path")) put("path", JsonPrimitive(""))
            if (!metadata.containsKey("host")) put("host", JsonPrimitive(""))
            if (summary != null && summary["updatedAt"] == null) {
                put("summary", JsonObject(summary + ("updatedAt" to JsonPrimitive(0))))
            }
        }
        return runCatching { BerryJson.decodeFromJsonElement<SessionMetadata>(JsonObject(patched)) }.getOrNull()
    }

    private fun defaultConversationHistory(caps: JsonObject?): ConversationHistoryCapabilities {
        val raw = caps?.obj("conversationHistory")
        return if (raw != null) {
            runCatching { BerryJson.decodeFromJsonElement<ConversationHistoryCapabilities>(raw) }
                .getOrNull()
                ?.let { decoded ->
                    ConversationHistoryCapabilities(
                        forkCurrent = decoded.forkCurrent ?: true,
                        forkAtMessage = decoded.forkAtMessage ?: true,
                        rewindToMessage = decoded.rewindToMessage ?: true,
                        forkLatestCompleted = decoded.forkLatestCompleted ?: true,
                        deleteMessage = decoded.deleteMessage,
                    )
                } ?: ConversationHistoryCapabilities(true, true, true, true, null)
        } else {
            ConversationHistoryCapabilities(true, true, true, true, null)
        }
    }

    private fun projectMetadataNormalized(dto: NormalizedSessionDto, view: NormalizedSessionView?): SessionMetadata {
        val raw = decodeMetadata(dto.metadata)
        val base = dto.metadata
        val path = dto.cwd?.takeIf { it.trim().isNotEmpty() } ?: base?.str("path") ?: ""
        val host = base?.str("host") ?: ""
        val name = dto.title ?: base?.str("name")
        val machineId = dto.machineId ?: base?.str("machineId")
        val flavor = dto.agent ?: base?.str("flavor")
        val lifecycleState = when {
            dto.status == "archived" -> "archived"
            resolveActiveTurn(dto, view) != null -> "running"
            else -> "idle"
        }
        val rawCaps = base?.obj("capabilities")
        val capabilities = SessionCapabilities(
            concurrentClients = rawCaps?.bool("concurrentClients") ?: true,
            terminal = rawCaps?.bool("terminal"),
            conversationHistory = defaultConversationHistory(rawCaps),
        )
        return (raw ?: SessionMetadata(path = path, host = host)).copy(
            path = path,
            host = host,
            name = name ?: raw?.name,
            titleLocked = dto.titleLocked,
            machineId = machineId ?: raw?.machineId,
            flavor = flavor ?: raw?.flavor,
            lifecycleState = lifecycleState,
            capabilities = capabilities,
        )
    }

    private fun projectSummaryMetadata(dto: NormalizedSessionDto, view: NormalizedSessionView?): SessionSummaryMetadata {
        val metadata = projectMetadataNormalized(dto, view)
        val flavor = metadata.flavor
        var agentSessionId: String? = null
        if (flavor != null) {
            val field = AGENT_SESSION_ID_FIELD_BY_FLAVOR[flavor]
            if (field != null) {
                agentSessionId = rawFieldString(dto.metadata, field)?.nonBlank()
            }
        }
        if (agentSessionId == null) {
            for (field in AGENT_SESSION_ID_FALLBACK_FIELDS) {
                val value = rawFieldString(dto.metadata, field)?.nonBlank()
                if (value != null) {
                    agentSessionId = value
                    break
                }
            }
        }
        val summary = metadata.summary?.let { SummaryText(it.text) }
        val conversationHistory = metadata.capabilities?.conversationHistory
        val lastModelError = dto.metadata?.obj("lastModelError")?.let { raw ->
            runCatching { BerryJson.decodeFromJsonElement<LastModelError>(raw) }.getOrNull()
        }
        val externalRefs = dto.metadata?.array("externalRefs")?.let { array ->
            runCatching { BerryJson.decodeFromJsonElement<List<GithubPrExternalRef>>(array) }.getOrNull()
        }
        val worktree = metadata.worktree ?: dto.metadata?.obj("worktree")?.let { raw ->
            runCatching { BerryJson.decodeFromJsonElement<WorktreeMetadata>(raw) }.getOrNull()
        }
        val codexImportedAt: Long? = when {
            dto.metadata?.containsKey("codexImportedAt") == true -> dto.metadata.num("codexImportedAt")
            else -> dto.metadata?.num("importedAt")
        }
        return SessionSummaryMetadata(
            name = metadata.name,
            titleLocked = metadata.titleLocked,
            path = metadata.path,
            machineId = metadata.machineId,
            summary = summary,
            promptTitle = metadata.promptTitle ?: dto.metadata?.str("promptTitle"),
            flavor = flavor,
            worktree = worktree,
            agentSessionId = agentSessionId,
            lifecycleState = metadata.lifecycleState,
            berryMcpUrl = metadata.berryMcpUrl ?: dto.metadata?.str("berryMcpUrl"),
            codexImportedAt = codexImportedAt,
            lastModelError = lastModelError,
            externalRefs = externalRefs,
            supersededBySessionId = dto.metadata?.str("supersededBySessionId"),
            conversationHistory = conversationHistory,
        )
    }

    private fun rawFieldString(metadata: JsonObject?, field: String): String? = metadata?.str(field)

    private fun String.nonBlank(): String? = trim().takeIf { it.isNotEmpty() }

    // -----------------------------------------------------------------------
    // Pending permissions / questions
    // -----------------------------------------------------------------------

    private data class PendingProjection(
        val requests: Map<String, AgentStateRequest>,
        val completedRequests: Map<String, AgentStateCompletedRequest>,
        val pendingPermissions: List<AgentStateRequestWithId>,
        val pendingQuestions: List<AgentStateRequestWithId>,
        val pendingRequests: List<PendingRequest>,
        val pendingRequestKinds: List<String>,
        val pendingRequestsCount: Int,
    )

    data class AgentStateRequestWithId(
        val id: String,
        val request: AgentStateRequest,
        val title: String? = null,
        val description: String? = null,
    )

    private fun resolveToolName(tools: List<JsonObject>, toolCallId: String?, title: String?, input: JsonElement?): String {
        if (!toolCallId.isNullOrEmpty()) {
            val tool = tools.firstOrNull { entry ->
                (entry.str("callId") != null && entry.str("callId") == toolCallId) ||
                    (entry.str("nativeCallId") != null && entry.str("nativeCallId") == toolCallId)
            }
            if (tool != null) {
                val fromTool = tool.nonEmpty("name") ?: tool.nonEmpty("title") ?: tool.nonEmpty("nativeName") ?: tool.nonEmpty("kind")
                if (fromTool != null) return fromTool
            }
        }
        title?.nonBlank()?.let { return it }
        (input as? JsonObject)?.let { inputObject ->
            val inputTool = (inputObject.nonEmpty("tool") ?: inputObject.nonEmpty("toolName"))
            if (inputTool != null) return inputTool
        }
        return "Tool"
    }

    private fun projectOptions(raw: JsonElement?): List<AgentStatePermissionOption>? {
        val array = raw as? JsonArray ?: return null
        val options = array.mapNotNull { element ->
            val entry = element as? JsonObject ?: return@mapNotNull null
            val optionId = entry.str("optionId") ?: return@mapNotNull null
            AgentStatePermissionOption(
                optionId = optionId,
                name = entry.str("name"),
                kind = entry.str("kind"),
            )
        }
        return options.takeIf { it.isNotEmpty() }
    }

    private fun emptyQuestionResult(prompt: String?): JsonObject {
        val question = prompt ?: DEFAULT_SUMMARY_PROMPT
        return buildJsonObject {
            put("questions", buildJsonArray {
                add(buildJsonObject {
                    put("header", JsonNull)
                    put("question", question)
                    put("options", buildJsonArray {})
                    put("multiSelect", false)
                    put("allowFreeText", true)
                })
            })
        }
    }

    private fun normalizeQuestionField(entry: JsonObject): JsonObject? {
        val question = (entry.str("question") ?: entry.str("prompt") ?: entry.str("label") ?: entry.str("text") ?: "").trim()
        val headerRaw = (entry.str("header") ?: "").trim()
        val multiSelect = entry.bool("multiSelect") ?: entry.bool("multi_select") ?: false
        val allowFreeText = entry.bool("allowFreeText") ?: true
        val options = buildJsonArray {
            val rawOptions = entry["options"] as? JsonArray
            rawOptions?.forEach { rawOption ->
                when (rawOption) {
                    is JsonPrimitive -> if (rawOption.isString) {
                        val label = rawOption.content.trim()
                        if (label.isNotEmpty()) add(buildJsonObject {
                            put("label", label)
                            put("description", JsonNull)
                        })
                    }
                    is JsonObject -> {
                        val label = (rawOption.str("label") ?: rawOption.str("name") ?: rawOption.str("title") ?: rawOption.str("value") ?: "").trim()
                        if (label.isEmpty()) return@forEach
                        val descriptionRaw = rawOption.str("description") ?: rawOption.str("detail")
                        val id = rawOption.str("id") ?: rawOption.str("value")
                        add(buildJsonObject {
                            put("label", label)
                            put("description", descriptionRaw?.trim())
                            if (!id.isNullOrEmpty()) put("id", id)
                        })
                    }
                    else -> {}
                }
            }
        }
        if (question.isEmpty() && options.isEmpty()) return null
        return buildJsonObject {
            put("header", headerRaw.takeIf { it.isNotEmpty() })
            put("question", question)
            put("options", options)
            put("multiSelect", multiSelect)
            put("allowFreeText", allowFreeText)
            entry.str("id")?.let { if (it.isNotEmpty()) put("id", it) }
        }
    }

    private fun optionsFromEnumSchema(items: JsonArray): JsonArray = buildJsonArray {
        items.forEach { item ->
            when (item) {
                is JsonPrimitive -> {
                    val label = item.content
                    if (label.isNotEmpty()) add(buildJsonObject {
                        put("label", label)
                        put("description", JsonNull)
                        put("id", label)
                    })
                }
                is JsonObject -> {
                    val constValue: JsonElement? = item["const"] ?: item["value"]
                        ?: (item["enum"] as? JsonArray)?.firstOrNull()
                    val constLabel = when (constValue) {
                        is JsonPrimitive -> constValue.content
                        else -> null
                    }
                    val label = (item.str("title") ?: item.str("label") ?: constLabel ?: "").trim()
                    if (label.isEmpty()) return@forEach
                    add(buildJsonObject {
                        put("label", label)
                        put("description", item.str("description")?.trim())
                        if (constLabel != null) put("id", constLabel)
                    })
                }
                else -> {}
            }
        }
    }

    private fun normalizeQuestionFields(fields: JsonElement?, prompt: String?): JsonObject {
        val safePrompt = prompt?.trim()?.takeIf { it.isNotEmpty() }
        val fieldsObject = fields as? JsonObject
        if (fieldsObject != null && fieldsObject["questions"] is JsonArray) {
            val questions = buildJsonArray {
                (fieldsObject["questions"] as JsonArray).forEach { entry ->
                    val normalized = (entry as? JsonObject)?.let(::normalizeQuestionField)
                    if (normalized != null) add(normalized)
                }
            }
            if (questions.isNotEmpty()) {
                return buildJsonObject {
                    put("questions", questions)
                    if (safePrompt != null) put("prompt", safePrompt)
                }
            }
        }
        if (fieldsObject != null && (
                fieldsObject["properties"] is JsonObject ||
                    fieldsObject.str("type") == "object" ||
                    fieldsObject["required"] is JsonArray
                )
        ) {
            val properties = (fieldsObject["properties"] as? JsonObject) ?: JsonObject(emptyMap())
            val questions = buildJsonArray {
                properties.forEach { (name, rawProp) ->
                    val prop = rawProp as? JsonObject ?: JsonObject(emptyMap())
                    val enumList = prop["enum"] as? JsonArray
                        ?: prop["oneOf"] as? JsonArray
                        ?: prop["anyOf"] as? JsonArray
                    val items = prop["items"] as? JsonObject
                    val itemEnum = items?.let { it["enum"] as? JsonArray ?: it["oneOf"] as? JsonArray ?: it["anyOf"] as? JsonArray }
                    val sourceOptions = enumList ?: itemEnum
                    val options = sourceOptions?.let(::optionsFromEnumSchema) ?: buildJsonArray {}
                    val question = (prop.str("title") ?: prop.str("description") ?: name).trim().ifEmpty { name }
                    val header = prop.str("header")
                    val isArray = prop.str("type") == "array"
                    add(buildJsonObject {
                        put("id", name)
                        put("header", header?.trim())
                        put("question", question)
                        put("options", options)
                        put("multiSelect", isArray)
                        put("allowFreeText", options.isEmpty())
                    })
                }
            }
            if (questions.isNotEmpty()) {
                return buildJsonObject {
                    put("questions", questions)
                    put("__rawFields", fieldsObject)
                    if (safePrompt != null) put("prompt", safePrompt)
                }
            }
        }
        val fallback = emptyQuestionResult(safePrompt)
        return buildJsonObject {
            put("questions", fallback["questions"]!!)
            if (safePrompt != null) put("prompt", safePrompt)
            if (fields != null && fields !is JsonNull) put("__rawFields", fields)
        }
    }

    private fun buildCompletedRequests(
        dto: NormalizedSessionDto,
        view: NormalizedSessionView?,
        ctx: ProjectionContext,
        tools: List<JsonObject>,
    ): Map<String, AgentStateCompletedRequest> {
        val resolved = ctx.resolved ?: return emptyMap()
        val completed = LinkedHashMap<String, AgentStateCompletedRequest>()
        resolved.permissions.forEach { (key, entry) ->
            val requestId = (entry.requestId?.nonBlank()) ?: key
            if (requestId.isEmpty()) return@forEach
            val options = entry.options
            val optionId = entry.optionId
            val matchedOption = if (optionId != null && options != null) {
                options.firstOrNull { (it as? JsonObject)?.str("optionId") == optionId } as? JsonObject
            } else null
            val optionKind = matchedOption?.str("kind")
            val cancelled = entry.resolution == "cancelled"
            val status = when {
                cancelled -> "canceled"
                optionKind == "allow_always" || optionKind == "allow_once" -> "approved"
                optionKind != null && optionKind.startsWith("reject") -> "denied"
                else -> "resolved"
            }
            val decision = when {
                cancelled -> "abort"
                optionKind == "allow_always" -> "approved_for_session"
                optionKind == "allow_once" -> "approved"
                optionKind != null && optionKind.startsWith("reject") -> "denied"
                else -> null
            }
            val toolCallId = entry.toolCallId
            val tool = resolveToolName(tools, toolCallId, entry.title, entry.input)
            val seenAt = ctx.pendingSeenAt[requestId]
            val optionsMapped = projectOptions(options)
            completed[requestId] = AgentStateCompletedRequest(
                tool = tool,
                arguments = entry.input ?: entry.payload ?: JsonObject(emptyMap()),
                createdAt = seenAt ?: 0,
                toolCallId = toolCallId,
                completedAt = entry.timestamp ?: dto.updatedAt,
                status = status,
                reason = entry.reason,
                decision = decision,
                options = optionsMapped,
            )
        }
        resolved.questions.forEach { (key, entry) ->
            val requestId = (entry.requestId?.nonBlank()) ?: key
            if (requestId.isEmpty()) return@forEach
            val toolCallId = entry.toolCallId
            val tool = resolveToolName(tools, toolCallId, entry.title, entry.input).let { if (it == "Tool") "AskUserQuestion" else it }
            val seenAt = ctx.pendingSeenAt[requestId]
            val cancelled = entry.resolution == "cancelled"
            val arguments = normalizeQuestionFields(entry.fields, entry.prompt)
            completed[requestId] = AgentStateCompletedRequest(
                tool = tool,
                arguments = arguments,
                createdAt = seenAt ?: 0,
                toolCallId = toolCallId,
                completedAt = entry.timestamp ?: dto.updatedAt,
                status = if (cancelled) "canceled" else "resolved",
                reason = entry.reason,
                answers = entry.answers,
            )
        }
        return completed
    }

    private fun buildPendingProjection(
        dto: NormalizedSessionDto,
        view: NormalizedSessionView?,
        ctx: ProjectionContext,
    ): PendingProjection {
        val tools = view?.tools ?: emptyList()
        val requests = LinkedHashMap<String, AgentStateRequest>()
        val pendingPermissions = ArrayList<AgentStateRequestWithId>()
        val pendingQuestions = ArrayList<AgentStateRequestWithId>()
        val pendingList = ArrayList<PendingRequest>()
        val kinds = LinkedHashSet<String>()

        view?.pendingPermissions?.forEachIndexed { index, record ->
            val requestId = record.nonEmpty("requestId") ?: "permission-$index"
            val toolCallId = record.str("toolCallId")
            val tool = resolveToolName(tools, toolCallId, record.str("title"), record["input"])
            val createdAt = ctx.pendingSeenAt[requestId] ?: dto.updatedAt
            val options = projectOptions(record["options"])
            val args: JsonElement = record["input"]?.takeIf { it !is JsonNull }
                ?: record["description"]?.takeIf { it !is JsonNull }
                ?: JsonObject(emptyMap())
            val requestRecord = AgentStateRequest(
                tool = tool,
                arguments = args,
                createdAt = createdAt,
                toolCallId = toolCallId,
                options = options,
            )
            requests[requestId] = requestRecord
            pendingPermissions.add(
                AgentStateRequestWithId(
                    id = requestId,
                    request = requestRecord,
                    title = record.str("title"),
                    description = record.str("description"),
                )
            )
            val kind = if (tool in INPUT_REQUEST_TOOLS) "input" else "permission"
            kinds.add(kind)
            pendingList.add(PendingRequest(id = requestId, kind = kind, tool = tool, since = createdAt))
        }

        view?.questions?.forEachIndexed { index, record ->
            val requestId = record.nonEmpty("requestId") ?: "question-$index"
            val toolCallId = record.str("toolCallId")
            val resolvedTool = resolveToolName(tools, toolCallId, null, null)
            val tool = if (resolvedTool == "Tool") "AskUserQuestion" else resolvedTool
            val createdAt = ctx.pendingSeenAt[requestId] ?: dto.updatedAt
            val arguments = normalizeQuestionFields(record["fields"], record.str("prompt"))
            val requestRecord = AgentStateRequest(
                tool = tool,
                arguments = arguments,
                createdAt = createdAt,
                toolCallId = toolCallId,
                options = null,
            )
            requests[requestId] = requestRecord
            pendingQuestions.add(AgentStateRequestWithId(id = requestId, request = requestRecord))
            kinds.add("input")
            pendingList.add(PendingRequest(id = requestId, kind = "input", tool = tool, since = createdAt))
        }

        pendingList.sortWith(compareBy<PendingRequest> { it.since }.thenBy { it.id })
        val pendingRequests = pendingList.take(PENDING_REQUEST_SUMMARY_CAP)
        val pendingRequestKinds = if (kinds.contains("permission") && kinds.contains("input")) {
            listOf("permission", "input")
        } else {
            kinds.toList()
        }
        return PendingProjection(
            requests = requests,
            completedRequests = buildCompletedRequests(dto, view, ctx, tools),
            pendingPermissions = pendingPermissions,
            pendingQuestions = pendingQuestions,
            pendingRequests = pendingRequests,
            pendingRequestKinds = pendingRequestKinds,
            pendingRequestsCount = pendingList.size,
        )
    }

    private fun projectAgentStateNormalized(
        dto: NormalizedSessionDto,
        view: NormalizedSessionView?,
        ctx: ProjectionContext,
    ): AgentState {
        val pending = buildPendingProjection(dto, view, ctx)
        val metadata = projectMetadataNormalized(dto, view)
        val startingRaw = metadata.startingMode
        val startingMode = if (startingRaw == "local" || startingRaw == "remote" || startingRaw == "pty") startingRaw else null
        val plan = view?.plan
        val codexPlanProposalId = if (plan != null &&
            plan.str("kind") == "proposed_plan" &&
            plan.str("status") == "proposed"
        ) {
            plan.str("planId")?.takeIf { it.isNotEmpty() }
        } else null
        return AgentState(
            controlledByUser = false,
            codexPlanProposalId = codexPlanProposalId,
            steeringActive = null,
            startingMode = startingMode,
            requests = pending.requests,
            completedRequests = pending.completedRequests,
        )
    }

    // -----------------------------------------------------------------------
    // Projections: SessionSummary / Session
    // -----------------------------------------------------------------------

    private fun agentStateVersionOf(dto: NormalizedSessionDto, view: NormalizedSessionView?): Long =
        view?.lastSeq ?: dto.lastSeq

    fun projectSessionSummary(
        rawDto: JsonObject?,
        rawView: JsonObject? = null,
        ctx: ProjectionContext = ProjectionContext(),
    ): SessionSummary {
        val view = normalizeSessionView(rawView)
        val dto = normalizeSessionDto(rawDto, rawView)
        return projectSessionSummaryNormalized(dto, view, ctx)
    }

    private fun projectSessionSummaryNormalized(
        dto: NormalizedSessionDto,
        view: NormalizedSessionView?,
        ctx: ProjectionContext,
    ): SessionSummary {
        val pending = buildPendingProjection(dto, view, ctx)
        val activeTurn = resolveActiveTurn(dto, view)
        val activeTurnStartedAt = activeTurn?.startedAt
        val thinking = activeTurn != null
        val active = legacyActive(dto, thinking, view?.waiting?.bool("waiting") == true, pending.pendingRequestsCount, ctx)
        val updatedAt = dto.lastEventAt ?: dto.updatedAt
        val metadata = projectSummaryMetadata(dto, view)
        val (reasoning, effort) = sessionEfforts(dto.metadata)
        return SessionSummary(
            id = dto.id,
            active = active,
            thinking = thinking,
            activeAt = activeTurnStartedAt ?: updatedAt,
            updatedAt = updatedAt,
            createdAt = dto.createdAt,
            lastUserMessageAt = dto.lastUserMessageAt,
            hasConversationContent = dto.lastSeq > 0 || (view?.messages?.isNotEmpty() == true),
            pinned = dto.pinned,
            globalPinned = dto.globalPinned,
            metadata = metadata,
            metadataVersion = dto.updatedAt,
            agentStateVersion = agentStateVersionOf(dto, view),
            todosUpdatedAt = 0,
            todoProgress = computeTodoProgressFromView(view),
            pendingRequestsCount = pending.pendingRequestsCount,
            pendingRequestKinds = pending.pendingRequestKinds,
            pendingRequests = pending.pendingRequests,
            backgroundTaskCount = activeBackgroundCount(view),
            derivedToolWork = derivedToolWork(view),
            promptWait = computePromptWait(dto, view),
            futureScheduledMessageCount = (dto.activeTaskCount ?: 0).toInt(),
            nextScheduledAt = dto.nextTaskRunAt,
            activeTaskCount = (dto.activeTaskCount ?: 0).toInt(),
            nextTaskRunAt = dto.nextTaskRunAt,
            attachedJob = null,
            attachedJobUpdatedAt = 0,
            model = resolvedModel(dto, view),
            modelReasoningEffort = reasoning,
            effort = effort,
            contentRevision = contentRevisionOf(dto, view),
            readState = readStateOf(dto),
        )
    }

    fun projectSession(
        rawDto: JsonObject?,
        rawView: JsonObject? = null,
        ctx: ProjectionContext = ProjectionContext(),
    ): Session {
        val view = normalizeSessionView(rawView)
        val dto = normalizeSessionDto(rawDto, rawView)
        return projectSessionNormalized(dto, view, ctx)
    }

    private fun projectSessionNormalized(
        dto: NormalizedSessionDto,
        view: NormalizedSessionView?,
        ctx: ProjectionContext,
    ): Session {
        val pending = buildPendingProjection(dto, view, ctx)
        val activeTurn = resolveActiveTurn(dto, view)
        val activeTurnStartedAt = activeTurn?.startedAt
        val thinking = activeTurn != null
        val active = legacyActive(dto, thinking, view?.waiting?.bool("waiting") == true, pending.pendingRequestsCount, ctx)
        val updatedAt = dto.lastEventAt ?: dto.updatedAt
        val metadata = projectMetadataNormalized(dto, view)
        val metadataRecord = dto.metadata
        val agentState = projectAgentStateNormalized(dto, view, ctx)

        val rawPermissionMode = dto.permissionMode ?: view?.mode?.str("permissionMode")
        val permissionMode = rawPermissionMode?.takeIf { it in PERMISSION_MODES }
        val rawInteraction = dto.interactionMode ?: view?.mode?.str("interactionMode")
        val collaborationMode = rawInteraction?.takeIf { it in CODEX_COLLABORATION_MODES }
        val (reasoning, effort) = sessionEfforts(metadataRecord)

        return Session(
            hasConversationContent = dto.lastSeq > 0 || (view?.messages?.isNotEmpty() == true),
            id = dto.id,
            namespace = dto.namespace,
            seq = contentRevisionOf(dto, view),
            createdAt = dto.createdAt,
            updatedAt = updatedAt,
            lastUserMessageAt = dto.lastUserMessageAt,
            pinned = dto.pinned,
            globalPinned = dto.globalPinned,
            active = active,
            activeAt = activeTurnStartedAt ?: updatedAt,
            metadata = metadata,
            metadataVersion = dto.updatedAt,
            agentState = agentState,
            agentStateVersion = agentStateVersionOf(dto, view),
            thinking = thinking,
            thinkingAt = activeTurnStartedAt ?: 0,
            activeTurnStartedAt = activeTurnStartedAt,
            backgroundTaskCount = activeBackgroundCount(view),
            derivedToolWork = derivedToolWork(view),
            promptWait = computePromptWait(dto, view),
            todos = projectTodos(view),
            teamState = null,
            todosUpdatedAt = 0,
            model = resolvedModel(dto, view),
            modelReasoningEffort = reasoning,
            effort = effort,
            serviceTier = metadataRecord?.str("serviceTier"),
            permissionMode = permissionMode,
            collaborationMode = collaborationMode,
            copilotAgentMode = null,
            contentRevision = contentRevisionOf(dto, view),
            prunedBeforeSeq = metadataRecord?.num("prunedBeforeSeq"),
            readState = readStateOf(dto),
        )
    }

    /** The full [AgentState] of a session (`projectAgentState`). */
    fun projectAgentState(
        rawDto: JsonObject?,
        rawView: JsonObject? = null,
        ctx: ProjectionContext = ProjectionContext(),
    ): AgentState {
        val view = normalizeSessionView(rawView)
        val dto = normalizeSessionDto(rawDto, rawView)
        return projectAgentStateNormalized(dto, view, ctx)
    }
}