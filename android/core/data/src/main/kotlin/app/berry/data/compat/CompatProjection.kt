package app.berry.data.compat

import app.berry.data.core.CoreMessageProjection
import app.berry.data.core.CoreProjection
import app.berry.protocol.chat.AGENT_MESSAGE_PAYLOAD_TYPE
import app.berry.protocol.catalog.AgentFlavor
import app.berry.protocol.wire.DEFAULT_PR_CHIP_DISPLAY
import app.berry.protocol.wire.PrChipDisplayProfile
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Projections shared by the legacy→v1 compat routes: the Kotlin port of the
 * pure parts of web's `core-bridge/facadeHelpers.ts` and
 * `projectionSession.ts` (health, features, machines, hub settings overlay,
 * the hub timeline → legacy message rows with synthetic tool/reasoning/notice
 * rows).
 */
object CompatProjection {
    // -------------------------------------------------------------- health --

    fun projectHealth(raw: JsonObject): JsonObject = buildJsonObject {
        put("status", raw.text("status") ?: "ok")
        put("protocolVersion", raw.long("protocolVersion") ?: 0)
        raw.long("apiVersion")?.let { put("apiVersion", it) }
        val version = raw["version"]
        if (version is JsonPrimitive) {
            if (version.isString) put("version", version.content) else put("version", version.content)
        }
        (raw["capabilities"] as? JsonObject)?.let { put("capabilities", it) }
    }

    // ------------------------------------------------------------ features --

    private fun featureEnabled(raw: JsonObject?, name: String): Boolean =
        raw?.objects("features")?.any { it.text("name") == name && it.bool("enabled") == true } == true

    fun projectFeatures(raw: JsonObject?): JsonObject = buildJsonObject {
        val enabled = featureEnabled(raw, "githubProxy") || featureEnabled(raw, "githubPrAwareness")
        put(
            "githubPrAwareness",
            buildJsonObject {
                put("enabled", enabled)
                put("source", "default")
            },
        )
        put("prChipDisplay", Json.encodeToJsonElement(PrChipDisplayProfile.serializer(), DEFAULT_PR_CHIP_DISPLAY))
        put("inputTranslation", buildJsonObject { put("available", false) })
        put("telemetry", false)
        put("telemetryLevel", 0)
    }

    // -------------------------------------------------───────────── machines --

    fun projectMachine(record: JsonObject, appVersion: String, now: Long): JsonObject {
        val id = record.text("id") ?: ""
        val namespace = record.text("namespace") ?: "default"
        val name = record.text("name")?.takeIf { it.isNotEmpty() }
        val createdAt = record.long("createdAt") ?: 0L
        val updatedAt = record.long("updatedAt") ?: createdAt
        val lastSeenAt = record.long("lastSeenAt")
        val online = record.text("onlineState") == "online"
        val runnerVersion = record.text("runnerVersion") ?: ""
        val capabilities = record.obj("capabilities")
        val buildLabel = capabilities?.text("buildLabel")?.trim().orEmpty()
        val capabilityVersion = capabilities?.text("cliVersion")?.trim().orEmpty()
        val cliVersion = capabilityVersion
            .ifEmpty { if (buildLabel.isNotEmpty() && appVersion.isNotBlank()) appVersion.trim() else "" }
            .ifEmpty { runnerVersion }
            .ifEmpty { buildLabel }
        val platform = record.text("platform")?.takeIf { it.isNotEmpty() }
            ?: capabilities?.text("platform")?.takeIf { it.isNotEmpty() }
            ?: "unknown"
        val runnerBuildRecord = record.obj("runnerBuild")
        val buildSha = runnerBuildRecord?.text("sha256")?.takeIf { it.isNotEmpty() }
        val metadataBuild = buildLabel.ifEmpty {
            runnerBuildRecord?.text("version")?.takeIf { it.isNotEmpty() }
                ?: buildSha?.take(8).orEmpty()
        }
        val healthRecord = record.obj("health")
            ?: capabilities?.obj("hostHealth")
        val metadata = buildJsonObject {
            put("host", name ?: id)
            put("platform", platform)
            put("happyCliVersion", cliVersion)
            if (metadataBuild.isNotEmpty()) put("runnerBuild", metadataBuild)
            record.text("slot")?.takeIf { it.isNotEmpty() }?.let { put("slot", it) }
            record.long("generation")?.let { put("generation", it) }
            record.text("role")?.takeIf { it.isNotEmpty() }?.let { put("role", it) }
            if (name != null) put("displayName", name)
            val workspaceRoots = capabilities?.stringList("workspaceRoots").orEmpty()
                .map { it.trim() }.filter { it.isNotEmpty() }
            if (workspaceRoots.isNotEmpty()) {
                put("workspaceRoots", buildJsonArray { workspaceRoots.forEach { add(JsonPrimitive(it)) } })
            }
            (capabilities?.get("hostHealth") as? JsonObject)?.let { put("hostHealth", it) }
            if (record["capabilities"] is JsonArray) {
                val caps = record.stringList("capabilities")
                if (caps.isNotEmpty()) put("capabilities", JsonArray(caps.map(::JsonPrimitive)))
            } else if (record["capabilities"] is JsonObject) {
                val caps = mutableListOf("agent-availability", "cursor-chat-store-status")
                if (!capabilities?.text("buildSha256").isNullOrEmpty()) caps.add("upgrade-runner")
                put("capabilities", JsonArray(caps.map(::JsonPrimitive)))
            }
        }
        val runnerState: JsonElement = if (online) {
            buildJsonObject {
                put("status", "running")
                capabilities?.long("pid")?.let { put("pid", it) }
                capabilities?.long("startedAt")?.let { put("startedAt", it) }
                capabilities?.obj("upgrade")?.let { put("upgrade", it) }
                put("capabilities", capabilities ?: JsonObject(emptyMap()))
            }
        } else {
            kotlinx.serialization.json.JsonNull
        }
        return buildJsonObject {
            put("id", id)
            put("namespace", namespace)
            put("seq", 0)
            put("createdAt", createdAt)
            put("updatedAt", updatedAt)
            put("active", online)
            put("activeAt", lastSeenAt ?: updatedAt)
            put("metadata", metadata)
            put("metadataVersion", updatedAt)
            put("runnerState", runnerState)
            put("runnerStateVersion", updatedAt)
            if (healthRecord != null) put("health", healthRecord)
            if (runnerBuildRecord != null) put("runnerBuild", runnerBuildRecord)
            record.obj("lease")?.let { put("lease", it) }
            record.bool("draining")?.let { put("draining", it) }
            record.long("drainingUntil")?.let { put("drainingUntil", it) }
        }
    }

    /**
     * The legacy hub-settings shape over the Rust hub's whitelist: stock
     * defaults, a per-host in-memory overlay for legacy-only flags, and the
     * values the hub owns (`peerSpawnDefaults`, `telemetryEnabled`,
     * `featureFlags`). Port of `routes-settings.ts` `handleGet/PutHubSettings`.
     */
    class HubSettingsOverlay {
        var sessionSummaryContract: Boolean? = null
        var sessionSummaryInChat: Boolean? = null
        var autoTitlePerTurn: Boolean? = null
        var disablePeerTools: Boolean? = null
        var peerToolsBotsOnly: Boolean? = null
        var autoBridgeTransientModelErrors: Boolean? = null
        var translateInputByDefault: Boolean? = null
        var agentQuotaAutoRefresh: Boolean? = null
        var agentAutoUpgrade: Boolean? = null
        var telemetryLevel: Int? = null
        var peerSpawnDefaults: JsonObject? = null

        fun project(): JsonObject = buildJsonObject {
            put("sessionSummaryContract", sessionSummaryContract ?: false)
            put("sessionSummaryInChat", sessionSummaryInChat ?: false)
            put("autoTitlePerTurn", autoTitlePerTurn ?: false)
            put("disablePeerTools", disablePeerTools ?: false)
            put("peerToolsBotsOnly", peerToolsBotsOnly ?: false)
            put("autoBridgeTransientModelErrors", autoBridgeTransientModelErrors ?: false)
            put("translateInputByDefault", translateInputByDefault ?: false)
            put("agentQuotaAutoRefresh", agentQuotaAutoRefresh ?: true)
            put("agentAutoUpgrade", agentAutoUpgrade ?: true)
            val level = telemetryLevel ?: 0
            put("telemetryLevel", level)
            put("telemetryLevelSource", if (telemetryLevel != null) "file" else "default")
            put("peerSpawnDefaults", peerSpawnDefaults ?: stockPeerSpawnDefaults())
        }

        fun applyHub(hub: JsonObject?) {
            hub ?: return
            val stored = hub.obj("peerSpawnDefaults")
            if (stored != null && stored.text("agent") != null && stored.text("permissionMode") != null) {
                peerSpawnDefaults = mergePeerSpawnDefaults(stockPeerSpawnDefaults(), stored)
            }
            val telemetry = hub.bool("telemetryEnabled")
            if (telemetry != null && telemetryLevel == null) {
                telemetryLevel = if (telemetry) 1 else 0
            }
            val flags = hub.obj("featureFlags")
            if (flags != null) {
                booleanOrNull(flags, "sessionSummaryContract")?.let { sessionSummaryContract = it }
                booleanOrNull(flags, "sessionSummaryInChat")?.let { sessionSummaryInChat = it }
                booleanOrNull(flags, "autoTitlePerTurn")?.let { autoTitlePerTurn = it }
                booleanOrNull(flags, "disablePeerTools")?.let { disablePeerTools = it }
                booleanOrNull(flags, "peerToolsBotsOnly")?.let { peerToolsBotsOnly = it }
                booleanOrNull(flags, "autoBridgeTransientModelErrors")?.let { autoBridgeTransientModelErrors = it }
                booleanOrNull(flags, "translateInputByDefault")?.let { translateInputByDefault = it }
                booleanOrNull(flags, "agentQuotaAutoRefresh")?.let { agentQuotaAutoRefresh = it }
                booleanOrNull(flags, "agentAutoUpgrade")?.let { agentAutoUpgrade = it }
            }
        }

        /**
         * Apply a PUT body: overlay gets every recognised field, [hubPatch]
         * keeps only what the Rust hub accepts. Returns false when nothing
         * recognised was sent (400 invalid_request, like web).
         */
        fun applyPut(body: JsonObject): Pair<Boolean, JsonObject> {
            var changed = false
            val hubPatch = buildJsonObject {
                val mut = LinkedHashMap<String, JsonElement>()
                for (key in BOOLEAN_KEYS) {
                    val value = body.bool(key) ?: continue
                    when (key) {
                        "sessionSummaryContract" -> sessionSummaryContract = value
                        "sessionSummaryInChat" -> sessionSummaryInChat = value
                        "autoTitlePerTurn" -> autoTitlePerTurn = value
                        "disablePeerTools" -> disablePeerTools = value
                        "peerToolsBotsOnly" -> peerToolsBotsOnly = value
                        "autoBridgeTransientModelErrors" -> autoBridgeTransientModelErrors = value
                        "translateInputByDefault" -> translateInputByDefault = value
                        "agentQuotaAutoRefresh" -> agentQuotaAutoRefresh = value
                        "agentAutoUpgrade" -> agentAutoUpgrade = value
                    }
                    mut[key] = JsonPrimitive(value)
                    changed = true
                }
                val level = body.long("telemetryLevel")
                if (level != null && level in 0L..3L && body.long("telemetryLevel") == level) {
                    val raw = body["telemetryLevel"]
                    if (raw is JsonPrimitive && raw.isString.not()) {
                        telemetryLevel = level.toInt()
                        mut["telemetryEnabled"] = JsonPrimitive(level > 0)
                        changed = true
                    }
                }
                val defaults = body.obj("peerSpawnDefaults")
                if (body["peerSpawnDefaults"] != null) {
                    val merged = mergePeerSpawnDefaults(peerSpawnDefaults ?: stockPeerSpawnDefaults(), defaults)
                    peerSpawnDefaults = merged
                    mut["peerSpawnDefaults"] = merged
                    changed = true
                }
                mut.forEach { (key, value) -> put(key, value) }
            }
            return changed to hubPatch
        }

        companion object {
            private val BOOLEAN_KEYS = listOf(
                "sessionSummaryContract",
                "sessionSummaryInChat",
                "autoTitlePerTurn",
                "disablePeerTools",
                "peerToolsBotsOnly",
                "autoBridgeTransientModelErrors",
                "translateInputByDefault",
                "agentQuotaAutoRefresh",
                "agentAutoUpgrade",
            )

            private fun booleanOrNull(obj: JsonObject, key: String): Boolean? = obj.bool(key)

            private val CREATABLE: Set<String> = AgentFlavor.CREATABLE.map { it.id }.toSet()

            fun stockPeerSpawnDefaults(): JsonObject = buildJsonObject {
                put("agent", "claude")
                put("permissionMode", "yolo")
                put("models", buildJsonObject { put("claude", "sonnet") })
            }

            fun mergePeerSpawnDefaults(previous: JsonObject, patch: JsonObject?): JsonObject {
                patch ?: return previous
                val requested = patch.text("agent")?.trim()?.takeIf { it.isNotEmpty() }
                val agent = requested?.takeIf { it in CREATABLE } ?: previous.text("agent") ?: "claude"
                val permissionMode = patch.text("permissionMode")?.trim()?.takeIf { it.isNotEmpty() }
                    ?: previous.text("permissionMode") ?: "yolo"
                val models = LinkedHashMap<String, String>()
                previous.obj("models")?.forEach { (key, value) ->
                    (value as? JsonPrimitive)?.takeIf { it.isString && it.content.isNotBlank() }?.let { models[key] = it.content }
                }
                patch.obj("models")?.forEach { (key, value) ->
                    val raw = (value as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return@forEach
                    val trimmed = raw.trim()
                    if (trimmed.isEmpty()) models.remove(key) else models[key] = trimmed
                }
                return buildJsonObject {
                    put("agent", agent)
                    put("permissionMode", permissionMode)
                    put("models", buildJsonObject { models.forEach { (key, value) -> put(key, value) } })
                }
            }
        }
    }

    // ----------------------------------------------------------- timeline --

    data class LegacyTimelineRows(
        val messageRows: List<JsonObject>,
        val extraRows: List<JsonObject>,
        val rowHashes: Map<String, String>,
    )

    fun legacyRowsFromTimeline(rows: List<JsonObject>): LegacyTimelineRows {
        val messageRows = ArrayList<JsonObject>()
        val extraRows = ArrayList<JsonObject>()
        val rowHashes = HashMap<String, String>()
        for (item in rows) {
            val kind = item.text("kind") ?: continue
            when (kind) {
                "message" -> {
                    val id = item.text("id") ?: continue
                    messageRows.add(JsonObject(item.filterKeys { it != "kind" }))
                    rowHashes[id] = hashString(item.toString())
                }
                "toolCall" -> {
                    val startedAt = item.long("startedAt") ?: continue
                    val tool = item.obj("tool") ?: continue
                    val callId = item.nonEmpty("callId") ?: tool.nonEmpty("callId") ?: continue
                    val row = projectToolCallMessage(tool, callId, startedAt) ?: continue
                    extraRows.add(row)
                    rowHashes[row.text("id") ?: ""] = hashString(row.toString())
                }
                "toolResult" -> {
                    val completedAt = item.long("completedAt") ?: continue
                    val tool = item.obj("tool") ?: continue
                    val callId = item.nonEmpty("callId") ?: tool.nonEmpty("callId") ?: continue
                    val result = projectToolResultMessage(tool, callId, completedAt)
                    if (result != null) {
                        extraRows.add(result)
                        rowHashes[result.text("id") ?: ""] = hashString(result.toString())
                    }
                    for (image in projectToolImages(tool, completedAt, AGENT_MESSAGE_PAYLOAD_TYPE)) {
                        extraRows.add(image)
                        rowHashes[image.text("id") ?: ""] = hashString(image.toString())
                    }
                }
                "reasoning" -> {
                    val id = item.text("id") ?: continue
                    val startedAt = item.long("startedAt") ?: continue
                    val row = buildJsonObject {
                        put("id", "live-stream:$id")
                        put("seq", kotlinx.serialization.json.JsonNull)
                        put("localId", kotlinx.serialization.json.JsonNull)
                        put("createdAt", startedAt)
                        put(
                            "content",
                            buildJsonObject {
                                put("role", "agent")
                                put(
                                    "content",
                                    buildJsonObject {
                                        put("type", AGENT_MESSAGE_PAYLOAD_TYPE)
                                        put(
                                            "data",
                                            buildJsonObject {
                                                put("type", "reasoning")
                                                put("id", id)
                                                put("message", item.text("text") ?: "")
                                            },
                                        )
                                    },
                                )
                                put("meta", buildJsonObject { put("sentFrom", "cli") })
                            },
                        )
                        put("invokedAt", kotlinx.serialization.json.JsonNull)
                        put("role", "assistant")
                        put("text", kotlinx.serialization.json.JsonNull)
                    }
                    extraRows.add(row)
                    rowHashes["live-stream:$id"] = hashString(row.toString())
                }
                "notice" -> {
                    val id = item.text("id") ?: continue
                    val at = item.long("at") ?: continue
                    val message = item.text("message") ?: continue
                    val row = projectNoticeLine(id, at, message)
                    extraRows.add(row)
                    rowHashes[id] = hashString(row.toString())
                }
                "artifactFile" -> {
                    val at = item.long("at") ?: continue
                    val seq = item.long("seq")
                    val row = projectArtifactFile(item, at, seq) ?: continue
                    val id = row.text("id") ?: continue
                    extraRows.add(row)
                    rowHashes[id] = hashString(row.toString())
                }
            }
        }
        return LegacyTimelineRows(messageRows, extraRows, rowHashes)
    }

    /**
     * Project a Hub `artifact.file` / timeline `artifactFile` payload onto the
     * native `generated-image` media block so Android renders inline images,
     * animated GIFs, native MP4/WebM videos (`GeneratedVideoPlayer`), and
     * downloadable/shareable arbitrary files (`GeneratedFileActions`) directly
     * from `/api/v1/files/{fileId}/content?inline=1` (P11 / `2.2-W2-07`).
     */
    fun projectArtifactFile(item: JsonObject, createdAt: Long, seq: Long? = null): JsonObject? {
        val fileId = item.nonEmpty("fileId")
            ?: item.nonEmpty("file_id")
            ?: item.nonEmpty("imageId")
            ?: return null
        val fileName = item.nonEmpty("filename")
            ?: item.nonEmpty("fileName")
            ?: item.nonEmpty("file_name")
            ?: fileId
        val mimeType = item.nonEmpty("mimeType")
            ?: item.nonEmpty("mime_type")
            ?: "application/octet-stream"
        val title = item.nonEmpty("title")
        val caption = item.nonEmpty("caption")
        val displayName = title ?: fileName
        return buildJsonObject {
            put("id", "file:$fileId")
            if (seq != null) put("seq", seq) else put("seq", kotlinx.serialization.json.JsonNull)
            put("localId", kotlinx.serialization.json.JsonNull)
            put(
                "content",
                buildJsonObject {
                    put("role", "agent")
                    put(
                        "content",
                        buildJsonObject {
                            put("type", AGENT_MESSAGE_PAYLOAD_TYPE)
                            put(
                                "data",
                                buildJsonObject {
                                    put("type", "generated-image")
                                    put("imageId", fileId)
                                    put("id", fileId)
                                    put("fileName", displayName)
                                    put("mimeType", mimeType)
                                    if (caption != null) put("caption", caption)
                                    put(
                                        "source",
                                        buildJsonObject {
                                            put("ingress", "artifact_file")
                                            put("fileName", fileName)
                                        },
                                    )
                                },
                            )
                        },
                    )
                    put("meta", buildJsonObject { put("sentFrom", "cli") })
                },
            )
            put("createdAt", createdAt)
            put("invokedAt", kotlinx.serialization.json.JsonNull)
            put("role", "assistant")
            put("text", kotlinx.serialization.json.JsonNull)
        }
    }

    private fun legacyToolName(tool: JsonObject): String =
        tool.nonEmpty("name")
            ?: tool.nonEmpty("nativeName")
            ?: tool.nonEmpty("title")
            ?: tool.nonEmpty("kind")
            ?: "Tool"

    private fun toolCallEnvelope(callId: String, name: String, input: JsonElement?): JsonObject = buildJsonObject {
        put("role", "agent")
        put(
            "content",
            buildJsonObject {
                put("type", "output")
                put(
                    "data",
                    buildJsonObject {
                        put("type", "assistant")
                        put("uuid", callId)
                        put(
                            "message",
                            buildJsonObject {
                                put("role", "assistant")
                                put(
                                    "content",
                                    buildJsonArray {
                                        add(
                                            buildJsonObject {
                                                put("type", "tool_use")
                                                put("id", callId)
                                                put("name", name)
                                                put("input", input ?: JsonObject(emptyMap()))
                                            },
                                        )
                                    },
                                )
                            },
                        )
                    },
                )
            },
        )
    }

    private fun toolResultEnvelope(callId: String, content: JsonElement?, isError: Boolean): JsonObject = buildJsonObject {
        put("role", "agent")
        put(
            "content",
            buildJsonObject {
                put("type", "output")
                put(
                    "data",
                    buildJsonObject {
                        put("type", "user")
                        put("uuid", callId)
                        put(
                            "message",
                            buildJsonObject {
                                put("role", "user")
                                put(
                                    "content",
                                    buildJsonArray {
                                        add(
                                            buildJsonObject {
                                                put("type", "tool_result")
                                                put("tool_use_id", callId)
                                                put("content", content ?: JsonPrimitive(""))
                                                put("is_error", isError)
                                            },
                                        )
                                    },
                                )
                            },
                        )
                    },
                )
            },
        )
    }

    private val TERMINAL_TOOL_STATUSES = setOf("completed", "failed", "cancelled", "interrupted", "unverifiable")

    fun projectToolCallMessage(tool: JsonObject, callId: String, createdAt: Long): JsonObject? {
        val name = legacyToolName(tool)
        val input = tool["input"]?.takeIf { it !is kotlinx.serialization.json.JsonNull } ?: JsonObject(emptyMap())
        return buildJsonObject {
            put("id", "tool-call:$callId")
            put("seq", kotlinx.serialization.json.JsonNull)
            put("localId", kotlinx.serialization.json.JsonNull)
            put("content", toolCallEnvelope(callId, name, input))
            put("createdAt", createdAt)
            put("invokedAt", kotlinx.serialization.json.JsonNull)
            put("role", "assistant")
            put("text", kotlinx.serialization.json.JsonNull)
        }
    }

    fun projectToolResultMessage(tool: JsonObject, callId: String, createdAt: Long): JsonObject? {
        val status = tool.nonEmpty("status") ?: "pending"
        val output = tool["output"]?.takeIf { it !is kotlinx.serialization.json.JsonNull }
        val error = tool.nonEmpty("error")
        val payload: Pair<JsonElement?, Boolean> = when {
            status == "failed" -> (error?.let(::JsonPrimitive) ?: output ?: JsonPrimitive("Tool failed")) to true
            !TERMINAL_TOOL_STATUSES.contains(status) -> return null
            status == "completed" -> (output ?: JsonPrimitive(error ?: "")) to false
            else -> (output ?: JsonPrimitive(error ?: status)) to false
        }
        return buildJsonObject {
            put("id", "tool-result:$callId")
            put("seq", kotlinx.serialization.json.JsonNull)
            put("localId", kotlinx.serialization.json.JsonNull)
            put("content", toolResultEnvelope(callId, payload.first, payload.second))
            put("createdAt", createdAt)
            put("invokedAt", createdAt)
            put("role", "assistant")
            put("text", kotlinx.serialization.json.JsonNull)
        }
    }

    fun projectToolImages(tool: JsonObject, resultAt: Long, payloadType: String): List<JsonObject> {
        val callId = tool.nonEmpty("callId") ?: return emptyList()
        val output = tool.array("output") ?: return emptyList()
        val toolName = tool.nonEmpty("name") ?: ""
        val rows = ArrayList<JsonObject>()
        for (element in output) {
            val block = element as? JsonObject ?: continue
            if (block.text("type") != "image") continue
            val source = block.obj("source") ?: continue
            if (source.text("type") != "file") continue
            val imageId = source.nonEmpty("file_id") ?: block.nonEmpty("image_id") ?: block.nonEmpty("imageId") ?: continue
            val fileName = block.nonEmpty("file_name") ?: block.nonEmpty("fileName") ?: imageId
            val mimeType = source.nonEmpty("media_type") ?: source.nonEmpty("mediaType")
            rows.add(
                buildJsonObject {
                    put("id", "image:$callId:$imageId")
                    put("seq", kotlinx.serialization.json.JsonNull)
                    put("localId", kotlinx.serialization.json.JsonNull)
                    put(
                        "content",
                        buildJsonObject {
                            put("role", "agent")
                            put(
                                "content",
                                buildJsonObject {
                                    put("type", payloadType)
                                    put(
                                        "data",
                                        buildJsonObject {
                                            put("type", "generated-image")
                                            put("imageId", imageId)
                                            put("id", imageId)
                                            put("fileName", fileName)
                                            if (mimeType != null) put("mimeType", mimeType)
                                            put(
                                                "source",
                                                buildJsonObject {
                                                    put("ingress", "tool_result")
                                                    put("toolCallId", callId)
                                                    if (toolName.isNotEmpty()) put("toolName", toolName)
                                                },
                                            )
                                        },
                                    )
                                },
                            )
                            put("meta", buildJsonObject { put("sentFrom", "cli") })
                        },
                    )
                    put("createdAt", resultAt + 1)
                    put("invokedAt", kotlinx.serialization.json.JsonNull)
                    put("role", "assistant")
                    put("text", kotlinx.serialization.json.JsonNull)
                },
            )
        }
        return rows
    }

    fun projectNoticeLine(id: String, createdAt: Long, message: String): JsonObject = buildJsonObject {
        put("id", id)
        put("seq", kotlinx.serialization.json.JsonNull)
        put("localId", kotlinx.serialization.json.JsonNull)
        put(
            "content",
            buildJsonObject {
                put("role", "agent")
                put(
                    "content",
                    buildJsonObject {
                        put("type", "event")
                        put("data", buildJsonObject { put("type", "message"); put("message", message) })
                    },
                )
            },
        )
        put("createdAt", createdAt)
        put("invokedAt", kotlinx.serialization.json.JsonNull)
        put("role", "assistant")
        put("text", kotlinx.serialization.json.JsonNull)
    }

    /** Project one message row (DTO) into a legacy JSON row (keeps the raw row's id/seq/localId/...). */
    fun projectMessageRowJson(row: JsonObject, ctx: CoreProjection.ProjectionContext): JsonObject {
        val projected = CoreMessageProjection.projectMessageRow(row, ctx)
        val encoded = Json.encodeToJsonElement(app.berry.protocol.wire.DecryptedMessage.serializer(), projected) as JsonObject
        return JsonObject(
            LinkedHashMap(encoded).apply {
                row.text("id")?.let { put("id", JsonPrimitive(it)) }
                row.long("seq")?.let { put("seq", JsonPrimitive(it)) }
                row.nonEmpty("localId")?.let { put("localId", JsonPrimitive(it)) }
                row["createdAt"]?.let { put("createdAt", it) }
                row["invokedAt"]?.let { put("invokedAt", it) }
                row.text("deliveryState")?.let { put("deliveryState", JsonPrimitive(it)) }
                row.text("deliveryPending")?.let { put("deliveryPending", JsonPrimitive(it)) }
                row.text("deliveryVerdict")?.let { put("deliveryVerdict", JsonPrimitive(it)) }
                row.long("deliveryVerifiedAt")?.let { put("deliveryVerifiedAt", JsonPrimitive(it)) }
                row.long("contentRevision")?.let { put("contentRevision", JsonPrimitive(it)) }
                row.text("rowHash")?.let { put("rowHash", JsonPrimitive(it)) }
                row.obj("truncatedContent")?.let { put("truncatedContent", it) }
            },
        )
    }

    fun projectMessagesJson(rows: List<JsonObject>, ctx: CoreProjection.ProjectionContext): List<JsonObject> {
        // Stable sort by legacy position first, then project in that order.
        val sorted = CoreMessageProjection.projectMessages(rows, ctx)
        // Re-associate each projected DecryptedMessage with its raw row by id to keep extras.
        val byId = rows.associateBy { it.text("id") ?: it.text("localId") ?: "" }
        return sorted.map { message ->
            val raw = byId[message.id]
            val encoded = Json.encodeToJsonElement(app.berry.protocol.wire.DecryptedMessage.serializer(), message) as JsonObject
            if (raw == null) encoded else JsonObject(
                LinkedHashMap(encoded).apply {
                    raw.long("seq")?.let { put("seq", JsonPrimitive(it)) }
                    raw.text("role")?.let { put("role", JsonPrimitive(it)) }
                },
            )
        }
    }
}
