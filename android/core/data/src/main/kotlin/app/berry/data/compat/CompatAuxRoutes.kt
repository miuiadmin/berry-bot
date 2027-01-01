package app.berry.data.compat

import app.berry.data.core.CoreProjection
import app.berry.protocol.catalog.AgentFlavor
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

// ---------------------------------------------------------------------------
// Session tasks (routes-tasks.ts twin)
// ---------------------------------------------------------------------------

private fun isOneShotTask(task: JsonObject): Boolean = task.text("kind") == "once" || task.bool("oneShot") == true

private fun legacyTask(raw: JsonObject): JsonObject {
    val itemsRaw = raw.array("items") ?: return raw
    val items = itemsRaw.map { item -> (item as? JsonObject) ?: buildJsonObject { put("text", (item as? JsonPrimitive)?.content ?: item.toString()) } }
    val totalRuns: JsonElement = when {
        raw.text("kind") == "queue" -> JsonPrimitive(items.size)
        raw.long("maxRuns") != null -> JsonPrimitive(raw.long("maxRuns")!!)
        else -> JsonNull
    }
    return JsonObject(LinkedHashMap(raw).apply {
        put("items", JsonArray(items))
        put("totalRuns", totalRuns)
    })
}

private fun legacyAnswer(result: JsonElement?): JsonElement {
    val obj = result as? JsonObject ?: return result ?: JsonObject(emptyMap())
    obj.array("tasks")?.let { tasks ->
        val shaped = tasks.mapNotNull { it as? JsonObject }.map(::legacyTask)
        return JsonObject(LinkedHashMap(obj).apply {
            put("tasks", JsonArray(shaped.filter { !(isOneShotTask(it) && it.text("state") == "active") }))
        })
    }
    obj.obj("task")?.let { task ->
        return JsonObject(LinkedHashMap(obj).apply { put("task", legacyTask(task)) })
    }
    return obj
}

private fun hubTaskBody(body: JsonObject): JsonObject {
    val items = body.array("items") ?: return body
    val shaped = items.map { item ->
        val record = item as? JsonObject
        if (record != null && record.text("text") != null) JsonPrimitive(record.text("text")!!) else item
    }
    return JsonObject(LinkedHashMap(body).apply { put("items", JsonArray(shaped)) })
}

private suspend fun CompatContext.passTask(
    method: String,
    path: String,
    body: JsonObject? = null,
    query: Map<String, String?> = emptyMap(),
): CompatResponse {
    val raw = v1(method, path, query, body?.let(::hubTaskBody))
    return okBody(legacyAnswer(raw))
}

internal val taskRoutes: List<CompatRoute> = listOf(
    CompatRoute("GET", Regex("^/api/sessions/([^/]+)/tasks$"), "listSessionTasks") { ctx ->
        ctx.passTask("GET", "/api/v1/sessions/${enc(ctx.param(2))}/tasks")
    },
    CompatRoute("POST", Regex("^/api/sessions/([^/]+)/tasks$"), "createSessionTask") { ctx ->
        ctx.passTask("POST", "/api/v1/sessions/${enc(ctx.param(2))}/tasks", ctx.bodyObject())
    },
    CompatRoute("GET", Regex("^/api/sessions/([^/]+)/tasks/history$"), "listSessionTaskRuns") { ctx ->
        val limit = ctx.queryParam("limit")
        ctx.passTask(
            "GET",
            "/api/v1/sessions/${enc(ctx.param(2))}/tasks/history",
            query = if (limit == null) emptyMap() else mapOf("limit" to limit),
        )
    },
    CompatRoute("PATCH", Regex("^/api/sessions/([^/]+)/tasks/([^/]+)$"), "updateSessionTask") { ctx ->
        ctx.passTask("PATCH", "/api/v1/sessions/${enc(ctx.param(2))}/tasks/${enc(ctx.param(4))}", ctx.bodyObject())
    },
    CompatRoute("DELETE", Regex("^/api/sessions/([^/]+)/tasks/([^/]+)$"), "deleteSessionTask") { ctx ->
        ctx.passTask("DELETE", "/api/v1/sessions/${enc(ctx.param(2))}/tasks/${enc(ctx.param(4))}")
    },
    CompatRoute("POST", Regex("^/api/sessions/([^/]+)/tasks/([^/]+)/run$"), "runSessionTask") { ctx ->
        ctx.passTask("POST", "/api/v1/sessions/${enc(ctx.param(2))}/tasks/${enc(ctx.param(4))}/run")
    },
)

// ---------------------------------------------------------------------------
// Skills, slash commands, directory, files, git (routes-machine.ts twin)
// ---------------------------------------------------------------------------

private fun machineRefusal(error: CompatException, extra: JsonObject = JsonObject(emptyMap())): CompatResponse =
    okObject(
        buildJsonObject {
            put("success", false)
            put("error", error.message)
            put("code", error.code)
            extra.forEach { (key, value) -> put(key, value) }
        },
    )

private fun cannotAsk(error: CompatException): Boolean =
    error.code == "method_not_found" || error.code == "runner_unavailable" || error.code == "timeout"

private fun machineNothingFound(error: CompatException, empty: JsonObject): CompatResponse =
    if (cannotAsk(error)) okObject(buildJsonObject { put("success", true); empty.forEach { (k, v) -> put(k, v) } })
    else machineRefusal(error)

private fun directoryEntries(raw: List<JsonObject>, includeHidden: Boolean): JsonArray = buildJsonArray {
    for (entry in raw) {
        val name = entry.text("name") ?: continue
        if (!includeHidden && name.startsWith(".")) continue
        add(
            buildJsonObject {
                put("name", name)
                put("type", if (entry.bool("isDir") == true) "directory" else "file")
                entry.long("size")?.let { put("size", it) }
                entry.long("modifiedAt")?.let { put("modified", it) }
                if (entry.bool("isGitRepo") == true) put("isGitRepo", true)
            },
        )
    }
}

private fun fileItems(paths: List<JsonElement>, cwd: String?): JsonArray {
    val root = cwd?.let { if (it.endsWith("/")) it else "$it/" }
    return buildJsonArray {
        for (element in paths) {
            val fullPath = asString(element) ?: continue
            val filePath = if (root != null && fullPath.startsWith(root)) fullPath.removePrefix(root) else fullPath
            add(
                buildJsonObject {
                    put("fileName", fullPath.substringAfterLast('/'))
                    put("filePath", filePath)
                    put("fullPath", fullPath)
                    put("fileType", "file")
                },
            )
        }
    }
}

private suspend fun CompatContext.gitOutput(tail: String, query: Map<String, String?>): CompatResponse {
    return try {
        val raw = v1("GET", "/api/v1/sessions/${enc(param(2))}/$tail", query) as? JsonObject
        val git = raw?.obj("git") ?: JsonObject(emptyMap())
        okObject(
            buildJsonObject {
                put("success", true)
                put("stdout", git.text("output") ?: "")
                put("stderr", "")
                put("exitCode", 0)
            },
        )
    } catch (error: CompatException) {
        if (error.status == 401) throw error
        if (cannotAsk(error)) {
            return okObject(
                buildJsonObject {
                    put("success", true)
                    put("stdout", "")
                    put("stderr", "")
                    put("exitCode", 0)
                },
            )
        }
        okObject(
            buildJsonObject {
                put("success", false)
                put("stdout", "")
                put("stderr", error.message)
                put("exitCode", if (error.code == "local_not_a_repository") 128 else 1)
            },
        )
    }
}

internal val machineFileRoutes: List<CompatRoute> = listOf(
    CompatRoute("GET", Regex("^/api/sessions/([^/]+)/skills$"), "getSkills") { ctx ->
        try {
            val raw = ctx.v1("GET", "/api/v1/sessions/${enc(ctx.param(2))}/skills") as? JsonObject
            val skills = raw?.objects("skills").orEmpty().mapNotNull { skill ->
                val name = skill.text("name") ?: return@mapNotNull null
                if (name.isEmpty()) return@mapNotNull null
                buildJsonObject {
                    put("name", name)
                    skill.nonEmpty("description")?.let { put("description", it) }
                }
            }
            okObject(
                buildJsonObject {
                    put("success", true)
                    put("skills", JsonArray(skills))
                },
            )
        } catch (error: CompatException) {
            if (error.status == 401) throw error
            machineNothingFound(error, buildJsonObject { put("skills", JsonArray(emptyList())) })
        }
    },
    CompatRoute("GET", Regex("^/api/sessions/([^/]+)/slash-commands$"), "getSlashCommands") { ctx ->
        try {
            val raw = ctx.v1("GET", "/api/v1/sessions/${enc(ctx.param(2))}/slash-commands") as? JsonObject
            val commands = raw?.objects("commands").orEmpty().mapNotNull { command ->
                val name = command.text("name") ?: return@mapNotNull null
                if (name.isEmpty()) return@mapNotNull null
                buildJsonObject {
                    put("name", name)
                    command.nonEmpty("description")?.let { put("description", it) }
                    val source = command.text("source")
                    put("source", if (source in listOf("user", "plugin", "project")) source!! else "project")
                    command.nonEmpty("content")?.let { put("content", it) }
                    command.nonEmpty("pluginName")?.let { put("pluginName", it) }
                }
            }
            okObject(
                buildJsonObject {
                    put("success", true)
                    put("commands", JsonArray(commands))
                },
            )
        } catch (error: CompatException) {
            if (error.status == 401) throw error
            machineNothingFound(error, buildJsonObject { put("commands", JsonArray(emptyList())) })
        }
    },
    CompatRoute("GET", Regex("^/api/sessions/([^/]+)/directory$"), "listSessionDirectory") { ctx ->
        val path = ctx.queryParam("path")
        try {
            val raw = ctx.v1(
                "GET",
                "/api/v1/sessions/${enc(ctx.param(2))}/directory",
                if (path.isNullOrEmpty()) emptyMap() else mapOf("path" to path),
            ) as? JsonObject
            okObject(
                buildJsonObject {
                    put("success", true)
                    put("entries", directoryEntries(raw?.objects("entries").orEmpty(), true))
                },
            )
        } catch (error: CompatException) {
            if (error.status == 401) throw error
            machineNothingFound(error, buildJsonObject { put("entries", JsonArray(emptyList())) })
        }
    },
    CompatRoute("GET", Regex("^/api/sessions/([^/]+)/files$"), "searchSessionFiles") { ctx ->
        val sessionId = ctx.param(2)
        val query = LinkedHashMap<String, String?>()
        ctx.queryParam("query")?.takeIf { it.isNotEmpty() }?.let { query["query"] = it }
        ctx.queryParam("limit")?.takeIf { it.isNotEmpty() }?.let { query["limit"] = it }
        try {
            val raw = ctx.v1("GET", "/api/v1/sessions/${enc(sessionId)}/files", query) as? JsonObject
            val cwd = runCatching { ctx.sessionDto(sessionId).text("cwd") }.getOrNull()
            okObject(
                buildJsonObject {
                    put("success", true)
                    put("files", fileItems(raw?.array("paths")?.toList().orEmpty(), cwd))
                    put("pathSearch", true)
                },
            )
        } catch (error: CompatException) {
            if (error.status == 401) throw error
            machineNothingFound(
                error,
                buildJsonObject {
                    put("files", JsonArray(emptyList()))
                    put("pathSearch", true)
                },
            )
        }
    },
    CompatRoute("GET", Regex("^/api/sessions/([^/]+)/file$"), "readSessionFile") { ctx ->
        val path = ctx.queryParam("path") ?: ""
        if (path.isEmpty()) {
            return@CompatRoute okObject(
                buildJsonObject {
                    put("success", false)
                    put("error", "path is required")
                    put("code", "invalid_request")
                },
            )
        }
        try {
            val raw = ctx.v1("GET", "/api/v1/sessions/${enc(ctx.param(2))}/file", mapOf("path" to path)) as? JsonObject
            val file = raw?.obj("file")
                ?: return@CompatRoute okObject(
                    buildJsonObject {
                        put("success", false)
                        put("error", "The machine answered without a file")
                        put("code", "invalid_answer")
                    },
                )
            if (file.text("encoding") == "base64") {
                return@CompatRoute okObject(
                    buildJsonObject {
                        put("success", false)
                        put("error", "The file is not text")
                        put("code", "binary_file")
                    },
                )
            }
            val content = file.text("content") ?: ""
            okObject(
                buildJsonObject {
                    put("success", true)
                    put("content", content)
                    put("size", file.long("size") ?: content.length.toLong())
                    file.long("modifiedAt")?.let { put("modified", it) }
                    if (file.bool("truncated") == true) put("truncated", true)
                },
            )
        } catch (error: CompatException) {
            if (error.status == 401) throw error
            machineRefusal(error)
        }
    },
    CompatRoute("GET", Regex("^/api/sessions/([^/]+)/git-status$"), "getGitStatus") { ctx ->
        ctx.gitOutput("git", emptyMap())
    },
    CompatRoute("GET", Regex("^/api/sessions/([^/]+)/git-diff-numstat$"), "getGitDiffNumstat") { ctx ->
        ctx.gitOutput("git/numstat", mapOf("staged" to if (ctx.queryParam("staged") == "true") "true" else "false"))
    },
    CompatRoute("GET", Regex("^/api/sessions/([^/]+)/git-diff-file$"), "getGitDiffFile") { ctx ->
        val path = ctx.queryParam("path") ?: ""
        if (path.isEmpty()) {
            return@CompatRoute okObject(
                buildJsonObject {
                    put("success", false)
                    put("stdout", "")
                    put("stderr", "path is required")
                    put("exitCode", 2)
                },
            )
        }
        val query = LinkedHashMap<String, String?>()
        query["path"] = path
        ctx.queryParam("staged")?.takeIf { it == "true" || it == "false" }?.let { query["staged"] = it }
        try {
            val raw = ctx.v1("GET", "/api/v1/sessions/${enc(ctx.param(2))}/git/diff", query) as? JsonObject
            val git = raw?.obj("git") ?: JsonObject(emptyMap())
            okObject(
                buildJsonObject {
                    put("success", true)
                    put("stdout", git.text("diff") ?: "")
                    put("stderr", "")
                    put("exitCode", 0)
                },
            )
        } catch (error: CompatException) {
            if (error.status == 401) throw error
            machineNothingFound(
                error,
                buildJsonObject {
                    put("stdout", "")
                    put("stderr", "")
                    put("exitCode", 0)
                },
            )
        }
    },
    CompatRoute("POST", Regex("^/api/machines/([^/]+)/list-directory$"), "listMachineDirectory") { ctx ->
        val body = ctx.bodyObject()
        val path = body.text("path")?.trim()?.takeIf { it.isNotEmpty() } ?: "~"
        val includeHidden = body.bool("includeHidden") == true
        try {
            val raw = ctx.v1("GET", "/api/v1/machines/${enc(ctx.param(2))}/directory", mapOf("path" to path)) as? JsonObject
            okObject(
                buildJsonObject {
                    put("success", true)
                    put("entries", directoryEntries(raw?.objects("entries").orEmpty(), includeHidden))
                },
            )
        } catch (error: CompatException) {
            if (error.status == 401) throw error
            machineNothingFound(error, buildJsonObject { put("entries", JsonArray(emptyList())) })
        }
    },
    CompatRoute("POST", Regex("^/api/machines/([^/]+)/paths/exists$"), "checkMachinePathsExists") { ctx ->
        val body = ctx.bodyObject()
        val paths = (body.array("paths") ?: JsonArray(emptyList()))
            .mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString && p.content.isNotEmpty() }?.content }
            .take(1000)
        val exists = LinkedHashMap<String, Boolean>()
        for (path in paths) {
            try {
                val raw = ctx.v1(
                    "GET",
                    "/api/v1/machines/${enc(ctx.param(2))}/paths/exists",
                    mapOf("path" to path),
                ) as? JsonObject
                exists[path] = raw?.bool("exists") == true
            } catch (error: CompatException) {
                if (error.status == 401) throw error
                exists[path] = false
            }
        }
        okObject(buildJsonObject { exists.forEach { (key, value) -> put(key, JsonPrimitive(value)) } })
    },
)

// ---------------------------------------------------------------------------
// Search (routes-search.ts twin)
// ---------------------------------------------------------------------------

private fun truncationLooksLikely(snippet: String): Boolean =
    snippet.length >= 200 || snippet.endsWith("…") || snippet.endsWith("...")

private fun mapHitToMatch(raw: JsonObject): JsonObject = buildJsonObject {
    val snippet = raw.text("snippet") ?: ""
    val role = raw.text("role")?.lowercase() == "user"
    put("messageId", raw.text("messageId") ?: "")
    put("role", if (role) "user" else "assistant")
    put("seq", raw.long("seq") ?: 0L)
    put("createdAt", raw.long("createdAt") ?: 0L)
    put("snippet", snippet)
    put("truncated", truncationLooksLikely(snippet))
}

private suspend fun CompatContext.summariesById(ids: List<String>): Map<String, app.berry.protocol.wire.SessionSummary> {
    val out = HashMap<String, app.berry.protocol.wire.SessionSummary>()
    if (ids.isEmpty()) return out
    val now = host.now()
    val wanted = ids.toSet()
    runCatching { listSummaries(500) }.getOrNull()?.forEach { if (it.id in wanted) out[it.id] = it }
    for (id in ids) {
        if (out.containsKey(id)) continue
        try {
            val dto = sessionDto(id)
            val view = viewOf(id)
            val ctx = CoreProjection.ProjectionContext(now = now, onlineMachineIds = host.cachedOnlineMachineIds())
            out[id] = CoreProjection.projectSessionSummary(dto, view, ctx)
        } catch (_: Exception) {
        }
    }
    return out
}

private suspend fun handleContentSearch(ctx: CompatContext): CompatResponse {
    val body = if (ctx.method == "POST") ctx.bodyObjectOrEmpty() else JsonObject(emptyMap())
    val rawQuery = if (ctx.method == "POST") body.text("query") else ctx.queryParam("query")
    val query = rawQuery?.trim() ?: ""
    if (query.isEmpty()) throw badRequest("invalid_query", "query must be a non-empty search query")
    val requestedLimit = (if (ctx.method == "POST") body.long("limit") else numericParam(ctx.queryParam("limit")))?.toInt() ?: 50
    val hubLimit = requestedLimit.coerceIn(1, 100)
    var sessionFilter: Set<String>? = null
    if (ctx.method == "POST" && body.contains("sessionIds")) {
        val ids = body.stringList("sessionIds").map { it.trim() }.filter { it.isNotEmpty() }
        sessionFilter = ids.toSet()
        if (sessionFilter.isEmpty()) {
            return okObject(
                buildJsonObject {
                    put("results", JsonArray(emptyList()))
                    put("hasPotentiallyIncompleteResults", false)
                },
            )
        }
    }
    val hubQuery = LinkedHashMap<String, String?>()
    hubQuery["q"] = query
    hubQuery["limit"] = hubLimit.toString()
    if (sessionFilter != null && sessionFilter.size == 1) hubQuery["sessionId"] = sessionFilter.first()
    val raw = ctx.v1("GET", "/api/v1/search", hubQuery) as? JsonObject
    val rawHits = raw?.objects("messages").orEmpty()
    val filtered = if (sessionFilter != null) rawHits.filter { it.text("sessionId") in sessionFilter } else rawHits
    val sessionIds = filtered.mapNotNull { it.nonEmpty("sessionId") }.distinct()
    val summaries = ctx.summariesById(sessionIds)
    data class ResultRow(val session: app.berry.protocol.wire.SessionSummary, val match: JsonObject)
    val results = ArrayList<ResultRow>()
    for (hit in filtered) {
        val sessionId = hit.text("sessionId") ?: continue
        val session = summaries[sessionId] ?: continue
        val match = mapHitToMatch(hit)
        if (match.text("messageId").isNullOrEmpty()) continue
        results.add(ResultRow(session, match))
    }
    results.sortWith(
        compareByDescending<ResultRow> { it.session.updatedAt }
            .thenByDescending { it.match.long("seq") ?: 0L }
            .thenByDescending { it.match.long("createdAt") ?: 0L }
            .thenBy { it.session.id },
    )
    val clamped = requestedLimit > 100 && rawHits.size >= 100
    val multiScope = sessionFilter != null && sessionFilter.size > 1
    return okObject(
        buildJsonObject {
            put(
                "results",
                JsonArray(
                    results.take(maxOf(1, requestedLimit)).map { row ->
                        buildJsonObject {
                            put("session", encodeSummary(row.session))
                            put("match", row.match)
                        }
                    },
                ),
            )
            put("hasPotentiallyIncompleteResults", clamped || multiScope)
        },
    )
}

internal val searchRoutes: List<CompatRoute> = listOf(
    CompatRoute("GET", Regex("^/api/sessions/content-search$"), "searchSessionContentGet") { ctx -> handleContentSearch(ctx) },
    CompatRoute("POST", Regex("^/api/sessions/content-search$"), "searchSessionContentPost") { ctx -> handleContentSearch(ctx) },
    CompatRoute("GET", Regex("^/api/sessions/([^/]+)/content-search$"), "searchSessionContentMatches") { ctx ->
        val sessionId = ctx.param(2)
        val query = ctx.queryParam("query")?.trim() ?: ""
        if (query.isEmpty()) throw badRequest("invalid_query", "query must be a non-empty search query")
        val requestedLimit = numericParam(ctx.queryParam("limit"))?.toInt() ?: 500
        val hubLimit = requestedLimit.coerceIn(1, 100)
        val raw = ctx.v1(
            "GET",
            "/api/v1/sessions/${enc(sessionId)}/messages/search",
            mapOf("q" to query, "limit" to hubLimit.toString()),
        ) as? JsonObject
        val matches = raw?.objects("messages").orEmpty().map(::mapHitToMatch).filter { !it.text("messageId").isNullOrEmpty() }
        okObject(
            buildJsonObject {
                put("matches", JsonArray(matches))
                put("total", matches.size)
                put("hasPotentiallyIncompleteResults", requestedLimit > 100 && matches.size >= 100)
            },
        )
    },
)

// ---------------------------------------------------------------------------
// Per-flavor model directories (routes-sessions.ts twin)
// ---------------------------------------------------------------------------

private val CATALOG_AGENTS = setOf("claude", "dsh", "codex", "cursor", "opencode", "pi", "berry", "hermes", "zcode")
private const val FLAVOR_PATTERN = "agy|berry|claude|codex|copilot|cursor|dsh|gemini|grok|hermes|kimi|opencode|pi|zcode"

private fun modelEfforts(model: JsonObject): List<String> = model.stringList("reasoningEffortOptions").filter { it.isNotEmpty() }

private fun modelName(model: JsonObject, id: String): String = model.nonEmpty("name") ?: id

private fun catalogAccess(model: JsonObject): JsonObject = buildJsonObject {
    val available = model.bool("available") ?: true
    put("available", available)
    model.nonEmpty("sourceId")?.let { put("sourceId", it) }
    model.nonEmpty("sourceName")?.let { put("sourceName", it) }
    if (!available) put("unavailableReason", model.text("unavailableReason") ?: "unavailable")
    if (model.bool("isCurrent") == true) put("isCurrent", true)
}

private fun projectModelList(flavor: String, models: List<JsonObject>, updatedAt: Long?, extras: JsonObject): JsonObject {
    val valid = models.filter { !it.text("id").isNullOrEmpty() && it.bool("deprecated") != true }
    return buildJsonObject {
        put("success", true)
        when (flavor) {
            "claude" -> {
                if (updatedAt != null) put("catalogRevision", updatedAt)
                val rows = valid.map { model ->
                    val id = model.text("id")!!
                    val efforts = modelEfforts(model)
                    buildJsonObject {
                        put("value", id)
                        put("displayName", modelName(model, id))
                        catalogAccess(model).forEach { (k, v) -> put(k, v) }
                        if (efforts.isNotEmpty()) put("effortLevels", JsonArray(efforts.map(::JsonPrimitive)))
                    }
                }
                put("availableModels", JsonArray(rows))
            }
            "codex" -> {
                val rows = valid.mapIndexed { index, model ->
                    val id = model.text("id")!!
                    val efforts = modelEfforts(model)
                    buildJsonObject {
                        put("id", id)
                        put("displayName", modelName(model, id))
                        put("isDefault", index == 0)
                        val defaultEffort = model.nonEmpty("defaultReasoningEffort")
                            ?: (if ("medium" in efforts) "medium" else efforts.firstOrNull())
                        put("defaultReasoningEffort", defaultEffort?.let { JsonPrimitive(it) } ?: JsonNull)
                        if (efforts.isNotEmpty()) put("supportedReasoningEfforts", JsonArray(efforts.map(::JsonPrimitive)))
                    }
                }
                put("models", JsonArray(rows))
            }
            "dsh" -> {
                val rows = valid.map { model ->
                    val id = model.text("id")!!
                    val efforts = modelEfforts(model)
                    buildJsonObject {
                        put("modelId", id)
                        put("name", modelName(model, id))
                        catalogAccess(model).forEach { (k, v) -> put(k, v) }
                        if (efforts.isNotEmpty()) {
                            put("reasoningEfforts", buildJsonArray { efforts.forEach { add(buildJsonObject { put("value", it) }) } })
                        }
                    }
                }
                if (updatedAt != null) put("catalogRevision", updatedAt)
                put("availableModels", JsonArray(rows))
                val current = rows.firstOrNull { it.bool("isCurrent") == true }
                put("currentModelId", current?.text("modelId")?.let(::JsonPrimitive) ?: JsonNull)
                put("effortOptions", current?.array("reasoningEfforts") ?: JsonArray(emptyList()))
                put("currentEffortId", extras.nonEmpty("currentEffortId")?.let(::JsonPrimitive) ?: JsonNull)
            }
            "opencode", "cursor" -> {
                val rows = valid.map { model ->
                    val id = model.text("id")!!
                    buildJsonObject { put("modelId", id); put("name", modelName(model, id)) }
                }
                put("availableModels", JsonArray(rows))
                put("cliModelSkus", JsonArray(emptyList()))
                put("currentModelId", JsonNull)
                if (flavor == "cursor") put("parameterized", false)
            }
            "grok" -> {
                val rows = valid.map { model ->
                    val id = model.text("id")!!
                    val efforts = modelEfforts(model)
                    buildJsonObject {
                        put("modelId", id)
                        put("name", modelName(model, id))
                        if (efforts.isNotEmpty()) {
                            put("reasoningEfforts", buildJsonArray { efforts.forEach { add(buildJsonObject { put("value", it) }) } })
                        }
                    }
                }
                put("availableModels", JsonArray(rows))
                put("currentModelId", JsonNull)
            }
            "kimi" -> {
                val rows = valid.map { model ->
                    val id = model.text("id")!!
                    buildJsonObject {
                        put("modelId", id)
                        put("name", modelName(model, id))
                        model.nonEmpty("provider")?.let { put("provider", it) }
                    }
                }
                put("availableModels", JsonArray(rows))
                put("currentModelId", JsonNull)
            }
            "pi" -> {
                val rows = valid.map { model ->
                    val id = model.text("id")!!
                    val efforts = modelEfforts(model)
                    buildJsonObject {
                        put("provider", model.nonEmpty("provider") ?: "catalog")
                        put("modelId", id)
                        put("name", modelName(model, id))
                        model.long("contextWindow")?.let { put("contextWindow", it) }
                        put("reasoning", efforts.isNotEmpty())
                    }
                }
                put("availableModels", JsonArray(rows))
                put("currentModelId", JsonNull)
            }
            else -> {
                val rows = valid.map { model ->
                    val id = model.text("id")!!
                    buildJsonObject { put("modelId", id); put("name", modelName(model, id)) }
                }
                put("availableModels", JsonArray(rows))
                put("currentModelId", JsonNull)
            }
        }
    }
}

internal val flavorRoutes: List<CompatRoute> = listOf(
    CompatRoute(
        "GET",
        Regex("^/api/(machines|sessions)/([^/]+)/($FLAVOR_PATTERN)-(model-variants|reasoning-effort-options|models)$"),
        "getFlavorModels",
    ) { ctx ->
        val kind = ctx.param(1)
        val id = ctx.param(2)
        val combined = ctx.param(3)
        val section = when {
            combined.endsWith("-reasoning-effort-options") -> "reasoning-effort-options"
            combined.endsWith("-model-variants") -> "model-variants"
            else -> "models"
        }
        val flavor = combined.removeSuffix("-$section")
        if (section == "model-variants") {
            return@CompatRoute okObject(buildJsonObject { put("success", true); put("variants", JsonObject(emptyMap())) })
        }
        if (section == "reasoning-effort-options") {
            return@CompatRoute okObject(
                buildJsonObject {
                    put("success", true)
                    put("options", JsonArray(emptyList()))
                    put("currentValue", JsonNull)
                    put("currentModelId", JsonNull)
                    put("targetModelId", JsonNull)
                },
            )
        }
        val query = LinkedHashMap<String, String?>()
        query["agent"] = flavor
        if (flavor in CATALOG_AGENTS) {
            if (kind == "sessions") query["session"] = id else query["machine"] = id
        }
        val raw = runCatching { ctx.v1("GET", "/api/v1/models", query) as? JsonObject }.getOrNull()
        val models = raw?.objects("models").orEmpty()
        val updatedAt = raw?.long("updatedAt")
        val extras = JsonObject(mapOf("currentEffortId" to (raw?.get("currentEffortId") ?: JsonNull)))
        okObject(projectModelList(flavor, models, updatedAt, extras))
    },
)

// ---------------------------------------------------------------------------
// Machines: list, spawn, availability, rename, maintenance (routes-sessions /
// routes-settings twins)
// ---------------------------------------------------------------------------

private val spawnReceiptsHosts = java.util.WeakHashMap<CompatHost, MutableMap<String, String>>()

private fun spawnReceipts(host: CompatHost): MutableMap<String, String> =
    synchronized(spawnReceiptsHosts) { spawnReceiptsHosts.getOrPut(host) { HashMap() } }

private suspend fun handleSpawn(ctx: CompatContext, machineId: String): CompatResponse {
    val body = ctx.bodyObject()
    val directory = body.text("directory")?.trim() ?: ""
    if (directory.isEmpty()) throw badRequest("invalid_request", "directory must be a non-empty string")
    val agent = body.text("agent")?.trim()?.takeIf { it.isNotEmpty() }
    val modelRaw = body["model"]
    val model: String? = when {
        modelRaw is JsonPrimitive && modelRaw.isString -> modelRaw.content.trim().takeIf { it.isNotEmpty() && it != "auto" }
        modelRaw is JsonObject -> (modelRaw.text("modelId") ?: modelRaw.text("model") ?: modelRaw.text("value"))
            ?.trim()?.takeIf { it.isNotEmpty() && it != "auto" }
        else -> null
    }
    val requestId = body.text("requestId")?.trim()?.takeIf { it.isNotEmpty() }
    val sessionId = requestId?.takeIf { Regex("^[A-Za-z0-9_.:-]{1,64}$").matches(it) }
    val metadata = LinkedHashMap<String, JsonElement>()
    agent?.let { metadata["flavor"] = JsonPrimitive(it) }
    body.text("effort")?.trim()?.takeIf { it.isNotEmpty() }?.let { metadata["effort"] = JsonPrimitive(it) }
    body.text("modelReasoningEffort")?.trim()?.takeIf { it.isNotEmpty() }?.let { metadata["modelReasoningEffort"] = JsonPrimitive(it) }
    body.text("permissionMode")?.trim()?.takeIf { it.isNotEmpty() }?.let { metadata["permissionMode"] = JsonPrimitive(it) }
    body.text("sessionType")?.trim()?.takeIf { it.isNotEmpty() }?.let { metadata["sessionType"] = JsonPrimitive(it) }
    body.text("worktreeName")?.trim()?.takeIf { it.isNotEmpty() }?.let { metadata["worktreeName"] = JsonPrimitive(it) }
    body.text("serviceTier")?.trim()?.takeIf { it.isNotEmpty() }?.let { metadata["serviceTier"] = JsonPrimitive(it) }
    if (body.bool("yolo") == true) metadata["yolo"] = JsonPrimitive(true)
    var cwd = directory
    if (body.text("sessionType") == "worktree" && agent != "cursor") {
        runCatching {
            val worktreeName = body.text("worktreeName")?.trim()
            val wt = ctx.v1(
                "POST",
                "/api/v1/machines/${enc(machineId)}/worktree",
                body = buildJsonObject {
                    put("directory", directory)
                    if (!worktreeName.isNullOrEmpty()) put("name", worktreeName)
                },
            ) as? JsonObject
            val worktreePath = wt?.text("worktreePath")
            if (!worktreePath.isNullOrEmpty()) {
                cwd = worktreePath
                metadata["worktree"] = buildJsonObject {
                    put("basePath", wt.nonEmpty("basePath") ?: directory)
                    put("branch", wt.nonEmpty("branch")?.let(::JsonPrimitive) ?: JsonNull)
                    put("name", (worktreeName?.takeIf { it.isNotEmpty() } ?: wt.nonEmpty("branch"))?.let(::JsonPrimitive) ?: JsonNull)
                    put("worktreePath", worktreePath)
                    put("createdAt", ctx.host.now())
                }
            }
        }.onFailure { error ->
            if (error is CompatException && error.status == 401) throw error
        }
    }
    val payload = buildJsonObject {
        put("machineId", machineId)
        put("cwd", cwd)
        ctx.host.namespace()?.takeIf { it.isNotEmpty() }?.let { put("namespace", it) }
        agent?.let { put("agent", it) }
        model?.let { put("model", it) }
        sessionId?.let { put("sessionId", it) }
        if (metadata.isNotEmpty()) put("metadata", JsonObject(metadata))
    }
    return try {
        val raw = ctx.v1("POST", "/api/v1/sessions", body = payload)
        val sessionRaw = (raw as? JsonObject)?.obj("session") ?: raw as? JsonObject
        val id = sessionRaw?.text("id") ?: ""
        if (id.isEmpty()) throw CompatException(502, "invalid_create_response", "Hub did not return a session id")
        ctx.host.rememberSessionDto(id, sessionRaw!!)
        requestId?.let { spawnReceipts(ctx.host)[it] = id }
        okObject(
            buildJsonObject {
                put("type", "success")
                put("sessionId", id)
            },
        )
    } catch (error: CompatException) {
        if (error.status == 401) throw error
        if (error.status >= 400) {
            okObject(
                buildJsonObject {
                    put("type", "error")
                    put("message", error.message)
                    put("code", error.code.ifEmpty { "spawn_failed" })
                },
            )
        } else {
            throw error
        }
    }
}

internal val machineRoutes: List<CompatRoute> = listOf(
    CompatRoute("GET", Regex("^/api/machines$"), "getMachines") { ctx ->
        okObject(buildJsonObject { put("machines", JsonArray(ctx.listMachines())) })
    },
    CompatRoute("POST", Regex("^/api/machines/([^/]+)/spawn$"), "spawnSession") { ctx ->
        handleSpawn(ctx, ctx.param(2))
    },
    CompatRoute("GET", Regex("^/api/machines/([^/]+)/spawn/([^/]+)$"), "getSpawnReceipt") { ctx ->
        val sessionId = spawnReceipts(ctx.host)[ctx.param(4)]
        if (sessionId != null) {
            okObject(buildJsonObject { put("type", "success"); put("sessionId", sessionId) })
        } else {
            okObject(
                buildJsonObject {
                    put("type", "error")
                    put("message", "No session creation receipt is available in core mode; check the session list.")
                    put("code", "spawn_receipt_unavailable")
                },
            )
        }
    },
    CompatRoute("GET", Regex("^/api/machines/([^/]+)/agent-availability$"), "getMachineAgentAvailability") { ctx ->
        val raw = ctx.v1("GET", "/api/v1/machines/${enc(ctx.param(2))}") as? JsonObject
        val machine = raw?.obj("machine") ?: raw
        val advertised = machine?.obj("capabilities")?.stringList("agents").orEmpty().filter { it.isNotEmpty() }
        val agents = if (advertised.isNotEmpty()) advertised else AgentFlavor.CREATABLE.map { it.id }
        okObject(
            buildJsonObject {
                put(
                    "agents",
                    JsonArray(
                        agents.map { agent ->
                            buildJsonObject {
                                put("agent", agent)
                                put("available", true)
                            }
                        },
                    ),
                )
            },
        )
    },
    CompatRoute("PATCH", Regex("^/api/machines/([^/]+)$"), "renameMachine") { ctx ->
        val body = ctx.bodyObject()
        val name = body.text("displayName") ?: body.text("name") ?: ""
        ctx.v1("PATCH", "/api/v1/machines/${enc(ctx.param(2))}", body = buildJsonObject { put("name", name) })
        okTrue()
    },
    CompatRoute("GET", Regex("^/api/machines/([^/]+)/recovery$"), "getMachineRecovery") { ctx ->
        val res = runCatching {
            ctx.v1("GET", "/api/v1/machines/${enc(ctx.param(2))}/recovery") as? JsonObject
        }.getOrNull()
        okObject(buildJsonObject { put("items", res?.array("items") ?: JsonArray(emptyList())) })
    },
    CompatRoute("PUT", Regex("^/api/machines/([^/]+)/recovery$"), "getMachineRecoveryPut") { ctx ->
        val res = runCatching {
            ctx.v1("GET", "/api/v1/machines/${enc(ctx.param(2))}/recovery") as? JsonObject
        }.getOrNull()
        okObject(buildJsonObject { put("items", res?.array("items") ?: JsonArray(emptyList())) })
    },
    CompatRoute("GET", Regex("^/api/machines/attended-upgrade$"), "getAttendedUpgrades") { ctx ->
        val version = runCatching { (ctx.v1("GET", "/health") as? JsonObject)?.text("version")?.trim() }.getOrNull()
        okObject(
            buildJsonObject {
                put("targetVersion", version?.takeIf { it.isNotEmpty() } ?: "core")
                put("machines", JsonArray(emptyList()))
            },
        )
    },
    CompatRoute("GET", Regex("^/api/machines/([^/]+)/agent-quotas$"), "getMachineAgentQuotas") { ctx ->
        okObject(
            buildJsonObject {
                put("accounts", JsonArray(emptyList()))
                put("fetchedAt", ctx.host.now())
            },
        )
    },
    CompatRoute("GET", Regex("^/api/usage/quotas$"), "getUsageQuotas") { ctx ->
        okObject(
            buildJsonObject {
                put("machines", JsonArray(emptyList()))
                put("updatedAt", ctx.host.now())
            },
        )
    },
    CompatRoute("GET", Regex("^/api/storage/sqlite$"), "getSqliteStorageUsage") {
        okObject(
            buildJsonObject {
                put("path", "mysql://berry (core mode; SQLite storage metrics are unavailable)")
                put("databaseBytes", 0)
                put("walBytes", 0)
                put("shmBytes", 0)
                put("totalBytes", 0)
            },
        )
    },
    CompatRoute("POST", Regex("^/api/machines/([^/]+)/restart-runner$"), "restartMachineRunner") { ctx ->
        val raw = ctx.v1("POST", "/api/v1/machines/${enc(ctx.param(2))}/restart-runner", body = buildJsonObject {})
        okBody(raw)
    },
    CompatRoute("POST", Regex("^/api/machines/([^/]+)/upgrade-runner$"), "upgradeMachineRunner") { ctx ->
        val raw = ctx.v1("POST", "/api/v1/machines/${enc(ctx.param(2))}/upgrade-runner", body = ctx.bodyObject())
        okBody(raw)
    },
    CompatRoute("GET", Regex("^/api/usage/summary$"), "getUsageSummary") { ctx ->
        handleUsageSummary(ctx)
    },
)

private suspend fun handleUsageSummary(ctx: CompatContext): CompatResponse {
    val range = ctx.queryParam("range")?.trim()?.takeIf { it == "30d" || it == "all" } ?: "7d"
    val now = ctx.host.now()
    val day = 24L * 60 * 60 * 1000
    val from: Long? = when (range) {
        "30d" -> now - 30 * day
        "all" -> null
        else -> now - 7 * day
    }
    val query = LinkedHashMap<String, String?>()
    from?.let { query["from"] = it.toString() }
    query["to"] = now.toString()
    ctx.host.namespace()?.takeIf { it.isNotEmpty() }?.let { query["namespace"] = it }
    val source = ctx.v1("GET", "/api/v1/usage", query) as? JsonObject ?: JsonObject(emptyMap())
    fun num(v: JsonElement?): Long = asLong(v) ?: 0L
    fun uncached(input: Long, cacheRead: Long, cacheCreation: Long): Long = maxOf(0L, input - cacheRead - cacheCreation)
    val input = num(source["inputTokens"])
    val output = num(source["outputTokens"])
    val cacheRead = num(source["cacheReadTokens"])
    val cacheCreation = num(source["cacheCreationTokens"])
    val total = num(source["totalTokens"]).takeIf { it != 0L } ?: (input + output)
    val events = num(source["events"])
    val byModel = source.objects("byModel").map { row ->
        val mInput = num(row["inputTokens"])
        val mCacheRead = num(row["cacheReadTokens"])
        val mCacheCreation = num(row["cacheCreationTokens"])
        buildJsonObject {
            put("key", row.text("model") ?: "unknown")
            put("inputTokens", mInput)
            put("outputTokens", num(row["outputTokens"]))
            put("cacheReadTokens", mCacheRead)
            put("cacheCreationTokens", mCacheCreation)
            put("totalTokens", num(row["totalTokens"]).takeIf { it != 0L } ?: (mInput + num(row["outputTokens"])))
            put("uncachedTokens", uncached(mInput, mCacheRead, mCacheCreation))
            put("requests", num(row["events"]))
        }
    }
    val byAgent = source.objects("byAgent").map { row ->
        val aInput = num(row["inputTokens"])
        val aCacheRead = num(row["cacheReadTokens"])
        val aCacheCreation = num(row["cacheCreationTokens"])
        buildJsonObject {
            put("key", row.text("agent") ?: "unknown")
            put("inputTokens", aInput)
            put("outputTokens", num(row["outputTokens"]))
            put("cacheReadTokens", aCacheRead)
            put("cacheCreationTokens", aCacheCreation)
            put("totalTokens", num(row["totalTokens"]).takeIf { it != 0L } ?: (aInput + num(row["outputTokens"])))
            put("uncachedTokens", uncached(aInput, aCacheRead, aCacheCreation))
            put("requests", num(row["events"]))
            put("sessions", num(row["sessions"]))
        }
    }
    val daily = source.objects("daily").map { row ->
        val dInput = num(row["inputTokens"])
        val dCacheRead = num(row["cacheReadTokens"])
        val dCacheCreation = num(row["cacheCreationTokens"])
        buildJsonObject {
            put("date", row.text("date") ?: "")
            put("inputTokens", dInput)
            put("outputTokens", num(row["outputTokens"]))
            put("cacheReadTokens", dCacheRead)
            put("cacheCreationTokens", dCacheCreation)
            put("totalTokens", num(row["totalTokens"]).takeIf { it != 0L } ?: (dInput + num(row["outputTokens"])))
            put("uncachedTokens", uncached(dInput, dCacheRead, dCacheCreation))
            put("requests", num(row["events"]))
            put("sessions", num(row["sessions"]))
        }
    }
    return okObject(
        buildJsonObject {
            put(
                "range",
                buildJsonObject {
                    put("from", from?.let(::JsonPrimitive) ?: JsonNull)
                    put("to", now)
                },
            )
            put(
                "totals",
                buildJsonObject {
                    put("inputTokens", input)
                    put("outputTokens", output)
                    put("cacheReadTokens", cacheRead)
                    put("cacheCreationTokens", cacheCreation)
                    put("totalTokens", total)
                    put("uncachedTokens", uncached(input, cacheRead, cacheCreation))
                    put("requests", num(source["requests"]).takeIf { it != 0L } ?: events)
                    put("sessions", num(source["sessions"]))
                },
            )
            put("daily", JsonArray(daily))
            put("byAgent", JsonArray(byAgent))
            put("byModel", JsonArray(byModel))
            put("updatedAt", source.long("lastTimestamp") ?: now)
        },
    )
}
