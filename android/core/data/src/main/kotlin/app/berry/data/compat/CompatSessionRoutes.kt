package app.berry.data.compat

import app.berry.data.core.CoreProjection
import app.berry.data.sse.SseSubscriptionKey
import app.berry.protocol.wire.SessionReadState
import app.berry.protocol.wire.SyncEvent
import kotlin.math.max
import kotlin.math.min
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

private const val FIRST_PAINT_PAGE_LIMIT = 20
private const val CONTEXT_AROUND = 25
private const val MODEL_SWITCH_TIMEOUT_BODY: Long = 40_000
private const val HUB_FILE_ID_REGEX = "^file_[0-9a-fA-F]+$"
private const val HUB_SCRATCHLIST_ATTACHMENT_PATH_PREFIX = "berry-bot:scratchlist/"

private fun looksLikeHubFileId(value: String?): Boolean = value != null && Regex(HUB_FILE_ID_REGEX).matches(value)

private fun hubFileIdOfPath(value: String?): String? {
    if (value.isNullOrEmpty()) return null
    val key = if (value.startsWith(HUB_SCRATCHLIST_ATTACHMENT_PATH_PREFIX)) {
        value.removePrefix(HUB_SCRATCHLIST_ATTACHMENT_PATH_PREFIX)
    } else {
        value
    }
    return key.takeIf(::looksLikeHubFileId)
}

/** Body for `POST /api/v1/sessions/{id}/prompt`: legacy attachment metadata → v1 `AttachmentRef`s. */
internal fun normalizeAttachmentRefs(raw: JsonElement?): List<JsonObject> {
    val array = raw as? JsonArray ?: return emptyList()
    val out = ArrayList<JsonObject>()
    for (element in array) {
        val item = element as? JsonObject ?: continue
        val fileId = item.nonEmpty("fileId")
            ?: hubFileIdOfPath(item.text("path"))
            ?: item.nonEmpty("id")
            ?: continue
        out.add(
            buildJsonObject {
                put("fileId", fileId)
                item.nonEmpty("filename")?.let { put("filename", it) }
                val mime = item.text("mime") ?: item.text("mimeType")
                if (!mime.isNullOrEmpty()) put("mime", mime)
                item.long("size")?.let { put("size", it) }
            },
        )
    }
    return out
}

internal val sessionRoutes: List<CompatRoute> = buildList {
    // --------------------------------------------------------------- sessions --

    add(CompatRoute("GET", Regex("^/api/sessions$"), "getSessions") { ctx ->
        val limit = ctx.queryParam("limit")?.toIntOrNull()?.coerceIn(1, 500) ?: 500
        val summaries = ctx.listSummaries(limit)
        okObject(
            buildJsonObject {
                put("sessions", JsonArray(summaries.map(::encodeSummary)))
                put("serverTime", ctx.host.now())
            },
        )
    })

    add(CompatRoute("GET", Regex("^/api/sessions/([^/]+)$"), "getSession") { ctx ->
        val sessionId = ctx.param(2)
        val dto = ctx.sessionDto(sessionId)
        val view = ctx.viewOf(sessionId)
        val session = CoreProjection.projectSession(dto, view, ctx.projectionContext())
        okObject(buildJsonObject { put("session", encodeSession(session)) })
    })

    add(CompatRoute("PATCH", Regex("^/api/sessions/([^/]+)$"), "patchSession") { ctx ->
        val sessionId = ctx.param(2)
        val body = ctx.bodyObject()
        val named = body["name"] != null && body["name"] !is JsonNull
        val titleLocked = body.bool("titleLocked")
        val translated = body.bool("translateInput")
        if (!named && titleLocked == null && translated == null) {
            throw CompatException(501, "core_route_unmapped", "legacy session patch not bridged yet")
        }
        val hubBody = buildJsonObject {
            if (named) {
                put("title", body.text("name")?.trim() ?: "")
            }
            if (titleLocked != null) put("titleLocked", titleLocked)
            if (translated != null) {
                put("metadataPatch", buildJsonObject { put("translateInput", translated) })
            }
        }
        val raw = ctx.v1("PATCH", "/api/v1/sessions/${enc(sessionId)}", body = hubBody)
        ctx.rememberSessionFrom(raw)
        okTrue()
    })

    add(CompatRoute("DELETE", Regex("^/api/sessions/([^/]+)$"), "deleteSession") { ctx ->
        val sessionId = ctx.param(2)
        val path = "/api/v1/sessions/${enc(sessionId)}"
        try {
            ctx.v1("DELETE", path)
        } catch (error: CompatException) {
            if (error.status == 409 && error.code == "session_not_archived") {
                ctx.v1("PATCH", path, body = buildJsonObject { put("status", "archived") })
                ctx.v1("DELETE", path)
            } else {
                throw error
            }
        }
        okTrue()
    })

    add(CompatRoute("POST", Regex("^/api/sessions/([^/]+)/archive$"), "archiveSession") { ctx ->
        val sessionId = ctx.param(2)
        val raw = ctx.v1("PATCH", "/api/v1/sessions/${enc(sessionId)}", body = buildJsonObject { put("status", "archived") })
        ctx.rememberSessionFrom(raw)
        okTrue()
    })

    add(CompatRoute("PATCH", Regex("^/api/sessions/([^/]+)/summary$"), "updateSessionSummary") { ctx ->
        val sessionId = ctx.param(2)
        val body = ctx.bodyObject()
        val text = body.text("text")?.trim() ?: ""
        val hubBody = buildJsonObject {
            put("title", text)
            body.bool("titleLocked")?.let { put("titleLocked", it) }
        }
        val raw = ctx.v1("PATCH", "/api/v1/sessions/${enc(sessionId)}", body = hubBody)
        ctx.rememberSessionFrom(raw)
        okTrue()
    })

    add(CompatRoute("PUT", Regex("^/api/sessions/([^/]+)/pin$"), "setSessionPinMode") { ctx ->
        val sessionId = ctx.param(2)
        val mode = ctx.bodyObject().text("mode") ?: "none"
        val hubBody = buildJsonObject {
            put("pinned", mode == "project")
            put("metadataPatch", buildJsonObject { put("globalPinned", mode == "global") })
        }
        val raw = ctx.v1("PATCH", "/api/v1/sessions/${enc(sessionId)}", body = hubBody)
        ctx.rememberSessionFrom(raw)
        okTrue()
    })

    add(CompatRoute("PUT", Regex("^/api/sessions/([^/]+)/read-state$"), "updateSessionReadState") { ctx ->
        val sessionId = ctx.param(2)
        val body = ctx.bodyObject()
        val kind = if (body.text("type") == "unread") "unread" else "read"
        val cached = ctx.host.cachedSessionDto(sessionId)
        val dto = ctx.sessionDto(sessionId)
        val cachedReadSeq = if (cached != null && cached.long("epoch") == dto.long("epoch")) cached.long("lastReadSeq") ?: 0L else 0L
        val hubBody = buildJsonObject {
            put("type", kind)
            body.long("expectedVersion")?.let { put("expectedVersion", it) }
            var requestedReadSeq: Long? = null
            if (kind == "read") {
                val wanted = body.long("readRevision") ?: dto.long("lastSeq") ?: 0L
                val floor = max(dto.long("lastReadSeq") ?: 0L, cachedReadSeq)
                requestedReadSeq = min(max(wanted, floor), max(0L, dto.long("lastSeq") ?: 0L))
                put("readRevision", requestedReadSeq)
            }
        }
        val raw = ctx.v1("PUT", "/api/v1/sessions/${enc(sessionId)}/read-state", body = hubBody) as? JsonObject
        val applied = raw?.long("lastReadSeq") ?: requestedReadSeqOrNull(hubBody) ?: dto.long("lastReadSeq") ?: 0L
        val manualUnread = raw?.bool("manualUnread") ?: (kind == "unread")
        val version = raw?.long("version") ?: (dto.long("readStateVersion") ?: applied)
        val unreadCount = raw?.long("unreadCount")
        val readState = buildJsonObject {
            put("readRevision", max(0L, applied))
            put("manualUnread", manualUnread)
            put("version", max(0L, version))
        }
        val contentRevision = raw?.long("contentRevision") ?: dto.long("transcriptSeq") ?: dto.long("lastSeq") ?: 0L
        okObject(buildJsonObject { put("readState", readState); put("contentRevision", contentRevision) })
    })

    add(CompatRoute("POST", Regex("^/api/sessions/([^/]+)/title-suggestion$"), "suggestSessionTitle") { ctx ->
        val sessionId = ctx.param(2)
        val suggestion = runCatching { ctx.v1("POST", "/api/v1/sessions/${enc(sessionId)}/title-suggestion") as? JsonObject }.getOrNull()
        val suggested = suggestion?.text("title")?.trim().orEmpty()
        if (suggested.isNotEmpty()) {
            return@CompatRoute okObject(buildJsonObject { put("title", suggested) })
        }
        val dto = ctx.sessionDto(sessionId)
        var title = dto.text("title")?.trim().orEmpty()
        if (title.isEmpty()) {
            val rows = ctx.conversation(sessionId, 200)
            val firstPrompt = rows.firstOrNull { it.text("role") == "user" }
            val content = firstPrompt?.get("content")
            val words = when {
                content is JsonPrimitive && content.isString -> content.content
                content is JsonObject -> content.text("text") ?: ""
                else -> ""
            }
            title = words.replace(Regex("\\s+"), " ").trim().take(60).ifEmpty { "New session" }
        }
        okObject(buildJsonObject { put("title", title) })
    })

    add(CompatRoute("POST", Regex("^/api/sessions/([^/]+)/resume$"), "resumeSession") { ctx ->
        okObject(buildJsonObject { put("sessionId", ctx.param(2)) })
    })

    add(CompatRoute("POST", Regex("^/api/sessions/([^/]+)/reopen$"), "reopenSession") { ctx ->
        val sessionId = ctx.param(2)
        val raw = ctx.v1("PATCH", "/api/v1/sessions/${enc(sessionId)}", body = buildJsonObject { put("status", "active") })
        ctx.rememberSessionFrom(raw)
        okObject(
            buildJsonObject {
                put("ok", true)
                put("sessionId", sessionId)
                put("resumed", true)
            },
        )
    })

    add(CompatRoute("POST", Regex("^/api/sessions/([^/]+)/abort$"), "abortSession") { ctx ->
        val sessionId = ctx.param(2)
        ctx.v1("POST", "/api/v1/sessions/${enc(sessionId)}/cancel", body = buildJsonObject { put("reason", "user") })
        okTrue()
    })

    add(CompatRoute("POST", Regex("^/api/sessions/([^/]+)/force-stop$"), "forceStopSession") { ctx ->
        val sessionId = ctx.param(2)
        val body = ctx.bodyObjectOrEmpty()
        val raw = ctx.v1("POST", "/api/v1/sessions/${enc(sessionId)}/force-stop", body = body) as? JsonObject
        okObject(
            buildJsonObject {
                put("ok", raw?.bool("ok") != false)
                put("outcome", raw?.text("outcome") ?: "aborted")
                put("pausedTasks", raw?.long("pausedTasks") ?: 0)
            },
        )
    })

    add(CompatRoute("POST", Regex("^/api/sessions/([^/]+)/clear$"), "clearConversation") { ctx ->
        val sessionId = ctx.param(2)
        val raw = ctx.v1("POST", "/api/v1/sessions/${enc(sessionId)}/clear", body = buildJsonObject {})
        ctx.rememberSessionFrom(raw)
        okObject(buildJsonObject { put("sessionId", sessionId) })
    })

    add(CompatRoute("POST", Regex("^/api/sessions/([^/]+)/restart$"), "restartSession") { ctx ->
        val sessionId = ctx.param(2)
        try {
            val raw = ctx.v1("POST", "/api/v1/sessions/${enc(sessionId)}/restart", body = buildJsonObject {}, tier = CompatTimeout.EXEMPT)
            ctx.rememberSessionFrom(raw)
            okObject(buildJsonObject { put("ok", true); put("outcome", "restarted") })
        } catch (error: CompatException) {
            if (error.status == 401) throw error
            okObject(
                buildJsonObject {
                    put("ok", false)
                    put("outcome", "failed")
                    put("reason", error.message)
                    put("code", error.code)
                },
            )
        }
    })

    add(CompatRoute("POST", Regex("^/api/sessions/([^/]+)/switch$"), "switchSession") { ctx ->
        val sessionId = ctx.param(2)
        val body = ctx.bodyObject()
        val settings = buildJsonObject {
            for (key in listOf("agent", "model", "modelReasoningEffort", "permissionMode", "interactionMode", "effort")) {
                body[key]?.let { put(key, it) }
            }
        }
        if (settings.isNotEmpty()) {
            val raw = ctx.v1("PATCH", "/api/v1/sessions/${enc(sessionId)}", body = settings)
            ctx.rememberSessionFrom(raw)
        }
        val raw = ctx.v1("POST", "/api/v1/sessions/${enc(sessionId)}/restart", body = buildJsonObject {}, tier = CompatTimeout.EXEMPT)
        ctx.rememberSessionFrom(raw)
        okTrue()
    })

    add(CompatRoute("POST", Regex("^/api/sessions/([^/]+)/fork-preview$"), "forkPreview") { ctx ->
        val sessionId = ctx.param(2)
        handleForkPreview(ctx, sessionId)
    })

    add(CompatRoute("POST", Regex("^/api/sessions/([^/]+)/fork$"), "forkConversation") { ctx ->
        val sessionId = ctx.param(2)
        val body = ctx.bodyObject()
        var at: String? = body.nonEmpty("messageLocalId")
        if (at == null && body.bool("latestCompleted") == true) {
            val rows = ctx.conversation(sessionId)
            val last = rows.lastOrNull()
            if (last != null && last.text("role") == "user" && last.long("invokedAt") == null) {
                at = last.nonEmpty("localId") ?: last.nonEmpty("id")
            }
        }
        val forked = ctx.forkAt(sessionId, at)
        okObject(buildJsonObject { put("sessionId", forked) })
    })

    add(CompatRoute("POST", Regex("^/api/sessions/([^/]+)/rewind$"), "rewindConversation") { ctx ->
        val sessionId = ctx.param(2)
        val body = ctx.bodyObject()
        val messageId = body.text("messageLocalId") ?: ""
        if (messageId.isEmpty()) throw badRequest("invalid_request", "messageLocalId is required")
        val raw = ctx.v1(
            "POST",
            "/api/v1/sessions/${enc(sessionId)}/rewind",
            body = buildJsonObject { put("beforeMessageId", messageId) },
            tier = CompatTimeout.EXEMPT,
        )
        ctx.rememberSessionFrom(raw)
        okObject(buildJsonObject { put("success", true) })
    })

    add(CompatRoute("POST", Regex("^/api/sessions/([^/]+)/branch$"), "branchConversation") { ctx ->
        val sessionId = ctx.param(2)
        val body = ctx.bodyObject()
        val instruction = body.text("instruction")?.trim() ?: ""
        if (instruction.isEmpty()) throw badRequest("invalid_request", "instruction is required")
        val at = body.nonEmpty("messageId") ?: body.nonEmpty("messageLocalId")
        val forked = ctx.forkAt(sessionId, at)
        var warning: String? = null
        if (body.text("workspace") == "worktree") {
            try {
                val worktreeName = body.text("worktreeName")?.trim()
                ctx.v1(
                    "POST",
                    "/api/v1/sessions/${enc(forked)}/worktree",
                    body = if (worktreeName.isNullOrEmpty()) buildJsonObject {} else buildJsonObject { put("name", worktreeName) },
                )
            } catch (error: CompatException) {
                warning = "The branch was made in the same directory: ${error.message}"
            }
        }
        ctx.v1(
            "POST",
            "/api/v1/sessions/${enc(forked)}/prompt",
            body = buildJsonObject { put("prompt", instruction) },
            tier = CompatTimeout.EXEMPT,
        )
        okObject(
            buildJsonObject {
                put("sessionId", forked)
                warning?.let { put("warning", it) }
            },
        )
    })

    // -------------------------------------------------------------- settings --

    add(CompatRoute("POST", Regex("^/api/sessions/([^/]+)/model$"), "setSessionModel") { ctx ->
        val sessionId = ctx.param(2)
        val body = ctx.bodyObject()
        val request = buildJsonObject {
            val model = body["model"]
            if (model != null && model !is JsonNull) {
                if (model is JsonPrimitive && model.isString) {
                    val trimmed = model.content.trim()
                    if (trimmed.isNotEmpty() && trimmed != "auto") put("model", trimmed)
                } else {
                    put("model", model)
                }
            } else if (body.containsKey("model") && model is JsonNull) {
                put("model", JsonNull)
            }
            if (body.containsKey("effort")) {
                val effort = body.text("effort")?.trim()
                put("effort", if (effort.isNullOrEmpty()) JsonNull else JsonPrimitive(effort))
            }
        }
        if (request.isEmpty()) return@CompatRoute okTrue()
        val raw = ctx.v1("POST", "/api/v1/sessions/${enc(sessionId)}/model", body = request, tier = CompatTimeout.MODEL_SWITCH)
        ctx.rememberSessionFrom(raw)
        okTrue()
    })

    add(CompatRoute("POST", Regex("^/api/sessions/([^/]+)/model-reasoning-effort$"), "setSessionModelReasoningEffort") { ctx ->
        setSessionEffortCompat(ctx, ctx.param(2))
    })
    add(CompatRoute("POST", Regex("^/api/sessions/([^/]+)/effort$"), "setSessionEffort") { ctx ->
        setSessionEffortCompat(ctx, ctx.param(2))
    })
    add(CompatRoute("POST", Regex("^/api/sessions/([^/]+)/service-tier$"), "setSessionServiceTier") { ctx ->
        val body = ctx.bodyObjectOrEmpty()
        val tier = body.text("serviceTier")?.trim()?.takeIf { it.isNotEmpty() }
        if (tier != null) {
            runCatching {
                ctx.v1(
                    "PATCH",
                    "/api/v1/sessions/${enc(ctx.param(2))}",
                    body = buildJsonObject { put("metadataPatch", buildJsonObject { put("serviceTier", tier) }) },
                )
            }
        }
        okTrue()
    })
    add(CompatRoute("POST", Regex("^/api/sessions/([^/]+)/permission-mode$"), "setSessionPermissionMode") { ctx ->
        val sessionId = ctx.param(2)
        val mode = ctx.bodyObject().text("mode")?.trim().orEmpty()
        if (mode.isNotEmpty()) {
            ctx.v1("POST", "/api/v1/sessions/${enc(sessionId)}/mode", body = buildJsonObject { put("permissionMode", mode) })
        }
        okTrue()
    })
    add(CompatRoute("POST", Regex("^/api/sessions/([^/]+)/collaboration-mode$"), "setSessionCollaborationMode") { ctx ->
        val sessionId = ctx.param(2)
        val mode = ctx.bodyObject().text("mode")?.trim().orEmpty()
        if (mode.isNotEmpty()) {
            ctx.v1("POST", "/api/v1/sessions/${enc(sessionId)}/mode", body = buildJsonObject { put("interactionMode", mode) })
        }
        okTrue()
    })
    add(CompatRoute("POST", Regex("^/api/sessions/([^/]+)/copilot-agent-mode$"), "setSessionCopilotAgentMode") {
        okTrue()
    })
    add(CompatRoute("POST", Regex("^/api/sessions/([^/]+)/codex/plan/implement$"), "implementCodexPlan") { ctx ->
        val sessionId = ctx.param(2)
        val planId = ctx.bodyObject().text("planId")?.trim() ?: ""
        if (planId.isEmpty()) throw badRequest("invalid_request", "planId is required")
        ctx.v1(
            "POST",
            "/api/v1/sessions/${enc(sessionId)}/plan/approve",
            body = buildJsonObject {
                put("planId", planId)
                put("decision", "approve")
            },
        )
        okTrue()
    })
    add(CompatRoute("PATCH", Regex("^/api/sessions/([^/]+)/retention$"), "setSessionHistoryRetention") { ctx ->
        val sessionId = ctx.param(2)
        val body = ctx.bodyObject()
        val patch = buildJsonObject {
            put("historyRetention", body["historyRetention"]?.takeIf { it !is JsonNull } ?: JsonNull)
        }
        val raw = ctx.v1("PATCH", "/api/v1/sessions/${enc(sessionId)}", body = buildJsonObject { put("metadataPatch", patch) })
        ctx.rememberSessionFrom(raw)
        okTrue()
    })
    add(CompatRoute("POST", Regex("^/api/sessions/([^/]+)/external-refs/(upsert|remove-primary)$"), "upsertSessionExternalRef") { ctx ->
        val sessionId = ctx.param(2)
        val action = ctx.param(4)
        val body = ctx.bodyObject()
        val dto = ctx.sessionDto(sessionId)
        val current = dto.obj("metadata")?.objects("externalRefs") ?: emptyList()
        val externalRefs: List<JsonObject> = if (action == "remove-primary") {
            current.mapIndexed { index, ref ->
                if (index == 0) JsonObject(LinkedHashMap(ref).apply { put("primary", JsonPrimitive(false)) }) else ref
            }
        } else {
            val ref = body.obj("ref")
            if (ref == null) {
                current
            } else {
                fun key(candidate: JsonObject) = (candidate.text("type") ?: "") + ":" + (candidate.text("id") ?: candidate.text("url") ?: "")
                val others = current.filter { key(it) != key(ref) }
                if (ref.bool("primary") == true) {
                    listOf(ref) + others.map { other ->
                        JsonObject(LinkedHashMap(other).apply { put("primary", JsonPrimitive(false)) })
                    }
                } else {
                    others + ref
                }
            }
        }
        val raw = ctx.v1(
            "PATCH",
            "/api/v1/sessions/${enc(sessionId)}",
            body = buildJsonObject {
                put("metadataPatch", buildJsonObject { put("externalRefs", JsonArray(externalRefs)) })
            },
        )
        ctx.rememberSessionFrom(raw)
        okObject(
            buildJsonObject {
                put("ok", true)
                put("externalRefs", JsonArray(externalRefs))
            },
        )
    })
    add(CompatRoute("POST", Regex("^/api/sessions/([^/]+)/model-error/acknowledge$"), "acknowledgeModelError") { ctx ->
        val sessionId = ctx.param(2)
        val eventId = ctx.bodyObject().text("eventId")
        val value = eventId?.takeIf { it.isNotEmpty() } ?: ctx.host.now().toString()
        val raw = ctx.v1(
            "PATCH",
            "/api/v1/sessions/${enc(sessionId)}",
            body = buildJsonObject { put("metadataPatch", buildJsonObject { put("modelErrorAcknowledged", value) }) },
        )
        ctx.rememberSessionFrom(raw)
        okTrue()
    })

    // -------------------------------------------------------------- messages --

    add(CompatRoute("GET", Regex("^/api/sessions/([^/]+)/messages$"), "getMessages") { ctx ->
        handleGetMessages(ctx, ctx.param(2))
    })

    add(CompatRoute("POST", Regex("^/api/sessions/([^/]+)/messages$"), "sendMessage") { ctx ->
        handleSendMessage(ctx, ctx.param(2))
    })

    add(CompatRoute("POST", Regex("^/api/sessions/([^/]+)/messages/queued-state$"), "getQueuedState") { ctx ->
        handleQueuedState(ctx, ctx.param(2))
    })

    add(CompatRoute("DELETE", Regex("^/api/sessions/([^/]+)/messages/([^/]+)$"), "cancelMessage") { ctx ->
        val sessionId = ctx.param(2)
        val messageId = ctx.param(4)
        val raw = ctx.v1(
            "POST",
            "/api/v1/sessions/${enc(sessionId)}/queue/${enc(messageId)}/cancel",
        ) as? JsonObject
        if (raw?.text("state") != "cancelled") {
            throw CompatException(502, "bad_gateway", "The hub did not confirm the cancellation")
        }
        okObject(
            buildJsonObject {
                put("status", "cancelled")
                put("localId", messageId)
            },
        )
    })

    add(CompatRoute("POST", Regex("^/api/sessions/([^/]+)/messages/([^/]+)/steer$"), "steerMessage") { ctx ->
        val sessionId = ctx.param(2)
        val messageId = ctx.param(4)
        ctx.v1("POST", "/api/v1/sessions/${enc(sessionId)}/queue/${enc(messageId)}/steer", body = buildJsonObject {})
        okObject(
            buildJsonObject {
                put("status", "steered")
                put("localId", messageId)
            },
        )
    })

    add(CompatRoute("POST", Regex("^/api/sessions/([^/]+)/messages/([^/]+)/retry$"), "retryIndeterminateMessage") { ctx ->
        val sessionId = ctx.param(2)
        val messageId = ctx.param(4)
        val raw = ctx.v1("POST", "/api/v1/sessions/${enc(sessionId)}/messages/${enc(messageId)}/retry", body = buildJsonObject {}) as? JsonObject
        val localId = raw?.text("localId") ?: ""
        val body = when (raw?.text("status")) {
            "retried" -> buildJsonObject { put("status", "retried"); put("localId", localId) }
            "queued" -> buildJsonObject { put("status", "already-queued"); put("localId", localId) }
            "not_now" -> buildJsonObject { put("status", "retry-unavailable"); put("localId", localId) }
            "invoked" -> buildJsonObject {
                put("status", "invoked")
                put(
                    "message",
                    buildJsonObject {
                        put("localId", localId)
                        raw.long("invokedAt")?.let { put("invokedAt", it) }
                    },
                )
            }
            else -> buildJsonObject { put("status", "not-found") }
        }
        okObject(body)
    })

    add(CompatRoute("POST", Regex("^/api/sessions/([^/]+)/messages/([^/]+)/deliver-now$"), "deliverQueuedMessageNow") { ctx ->
        val sessionId = ctx.param(2)
        val messageId = ctx.param(4)
        val raw = ctx.v1("POST", "/api/v1/sessions/${enc(sessionId)}/messages/${enc(messageId)}/retry", body = buildJsonObject {}) as? JsonObject
        val localId = raw?.text("localId") ?: ""
        val body = when (raw?.text("status")) {
            "retried", "queued" -> buildJsonObject { put("status", "delivered"); put("localId", localId) }
            "not_now" -> buildJsonObject { put("status", "busy"); put("localId", localId) }
            "invoked" -> buildJsonObject {
                put("status", "invoked")
                put(
                    "message",
                    buildJsonObject {
                        put("localId", localId)
                        raw.long("invokedAt")?.let { put("invokedAt", it) }
                    },
                )
            }
            else -> buildJsonObject { put("status", "not-found") }
        }
        okObject(body)
    })

    add(CompatRoute("POST", Regex("^/api/sessions/([^/]+)/messages/verify-delivery$"), "verifyDelivery") { ctx ->
        handleVerifyDelivery(ctx, ctx.param(2))
    })

    add(CompatRoute("POST", Regex("^/api/sessions/([^/]+)/messages/([^/]+)/delete$"), "deleteMessage") { ctx ->
        handleDeleteMessage(ctx, ctx.param(2), ctx.param(4))
    })

    add(CompatRoute("GET", Regex("^/api/sessions/([^/]+)/messages/([^/]+)/context$"), "getMessageContext") { ctx ->
        handleMessageContext(ctx, ctx.param(2), ctx.param(4))
    })

    add(CompatRoute("GET", Regex("^/api/sessions/([^/]+)/messages/([^/]+)$"), "getMessage") { ctx ->
        handleGetMessage(ctx, ctx.param(2), ctx.param(4))
    })

    add(CompatRoute("POST", Regex("^/api/sessions/([^/]+)/permissions/([^/]+)/approve$"), "approvePermission") { ctx ->
        handlePermission(ctx, ctx.param(2), ctx.param(4), approve = true)
    })
    add(CompatRoute("POST", Regex("^/api/sessions/([^/]+)/permissions/([^/]+)/deny$"), "denyPermission") { ctx ->
        handlePermission(ctx, ctx.param(2), ctx.param(4), approve = false)
    })

    add(CompatRoute("GET", Regex("^/api/sessions/([^/]+)/export$"), "getSessionExport") { ctx ->
        handleSessionExport(ctx, ctx.param(2))
    })

    add(CompatRoute("GET", Regex("^/api/sessions/([^/]+)/commands/([A-Za-z0-9_-]+)$"), "getCommandReceipt") { ctx ->
        // Legacy command receipt route lives under /api/sessions/:id/commands/:id.
        val sessionId = ctx.param(2)
        val commandId = ctx.param(4)
        val kind = ctx.queryParam("kind") ?: "send"
        val header = buildJsonObject {
            put("contract", 1)
            put("commandId", commandId)
            put("sessionId", sessionId)
        }
        val command = try {
            (ctx.v1("GET", "/api/v1/commands/${enc(commandId)}") as? JsonObject)?.obj("command")
        } catch (error: CompatException) {
            if (error.status == 404) {
                return@CompatRoute okObject(buildJsonObject { header.forEach { (k, v) -> put(k, v) }; put("state", "unknown"); put("kind", kind) })
            }
            throw error
        }
        val state = command?.text("state") ?: ""
        val legacy = when (command?.text("kind")) {
            "prompt" -> "send"
            "cancel" -> "cancel"
            "mode", "model" -> "model"
            else -> kind
        }
        val body = buildJsonObject {
            header.forEach { (k, v) -> put(k, v) }
            when (state) {
                "applied" -> {
                    put("state", "completed")
                    put("kind", legacy)
                    if (legacy == "cancel") {
                        put("result", buildJsonObject { put("status", "cancelled"); put("localId", JsonNull) })
                    } else {
                        put("result", buildJsonObject { put("ok", true) })
                    }
                }
                "rejected", "failed" -> {
                    put("state", "failed")
                    put("kind", legacy)
                    val error = command?.obj("error")
                    put("status", error?.long("status") ?: 500L)
                    put("error", error ?: buildJsonObject { put("message", command?.text("error") ?: "") })
                }
                else -> {
                    put("state", "pending")
                    put("kind", legacy)
                }
            }
        }
        okObject(body)
    })
}

// ---------------------------------------------------------------------------
// Session route helpers
// ---------------------------------------------------------------------------

private fun requestedReadSeqOrNull(hubBody: JsonObject): Long? = hubBody.long("readRevision")

private suspend fun setSessionEffortCompat(ctx: CompatContext, sessionId: String): CompatResponse {
    val body = ctx.bodyObject()
    val raw = body["modelReasoningEffort"]?.takeIf { it !is JsonNull } ?: body["effort"]
    val effort = (raw as? JsonPrimitive)?.takeIf { it.isString }?.content?.trim()
    val request = buildJsonObject { put("effort", if (effort.isNullOrEmpty()) JsonNull else JsonPrimitive(effort)) }
    val response = ctx.v1("POST", "/api/v1/sessions/${enc(sessionId)}/model", body = request, tier = CompatTimeout.MODEL_SWITCH)
    ctx.rememberSessionFrom(response)
    return okTrue()
}

private suspend fun CompatContext.forkAt(sessionId: String, beforeMessageId: String?): String {
    val body = if (beforeMessageId == null) buildJsonObject {} else buildJsonObject { put("beforeMessageId", beforeMessageId) }
    val raw = v1("POST", "/api/v1/sessions/${enc(sessionId)}/fork", body = body, tier = CompatTimeout.EXEMPT)
    rememberSessionFrom(raw)
    val forked = ((raw as? JsonObject)?.obj("session"))?.text("id") ?: ""
    if (forked.isEmpty()) {
        throw CompatException(502, "invalid_fork_answer", "The hub forked the session without naming the new one")
    }
    return forked
}

private suspend fun handleForkPreview(ctx: CompatContext, sessionId: String): CompatResponse {
    val body = ctx.bodyObject()
    val intent = body.text("intent")?.takeIf { it.isNotEmpty() } ?: "current"
    val messageId = body.text("messageLocalId")
    val dto = ctx.sessionDto(sessionId)
    val rows = ctx.conversation(sessionId)
    fun indexOfMessage(id: String): Int = rows.indexOfFirst { it.text("id") == id || it.text("localId") == id }
    val cut: Int
    if (intent == "current" || messageId == null) {
        cut = rows.size
    } else {
        val at = indexOfMessage(messageId)
        if (at < 0) throw conflict("boundary_moved", "The message is no longer in the conversation")
        cut = at
    }
    val now = ctx.host.now()
    val shaped = rows.mapIndexed { index, row ->
        val projected = CompatProjection.projectMessageRowJson(row, CoreProjection.ProjectionContext(now = now))
        JsonObject(
            LinkedHashMap(projected).apply {
                row.nonEmpty("id")?.let { put("id", JsonPrimitive(it)) }
                row.long("seq")?.let { put("seq", JsonPrimitive(it)) }
                put("localId", row.nonEmpty("localId")?.let { JsonPrimitive(it) } ?: JsonNull)
                put("createdAt", JsonPrimitive(row.long("createdAt") ?: projected.long("createdAt") ?: 0L))
                put("invokedAt", row.long("invokedAt")?.let(::JsonPrimitive) ?: JsonNull)
            },
        )
    }
    fun invoked(row: JsonObject): Boolean = row.long("invokedAt") != null
    val rewind = intent == "rewind"
    val before = if (rewind) shaped.subList(0, cut) else shaped.subList(0, cut).filterIndexed { index, _ -> invoked(rows[index]) }
    val after = shaped.subList(cut, shaped.size)
    val taken = rows.filter { invoked(it) }
    val tailSeq = taken.maxOfOrNull { it.long("seq") ?: 0L } ?: 0L
    val keptTail = before.takeLast(12)
    val excluded = if (rewind) after.take(12) else after.take(1)
    val boundary = buildJsonObject {
        put("v", 1)
        put("mode", if (rewind) "rewind" else intent)
        messageId?.let { put("messageLocalId", it) }
        put("epoch", dto.long("epoch") ?: 0L)
        put("tailSeq", tailSeq)
        put("sourceActive", dto.text("status") == "active")
    }
    return okObject(
        buildJsonObject {
            put("mode", if (rewind) "rewind" else intent)
            put("boundary", boundary)
            put("keptTail", JsonArray(keptTail))
            put("excluded", JsonArray(excluded))
            put(
                "counts",
                buildJsonObject {
                    put("kept", before.size)
                    put("excluded", after.size)
                },
            )
        },
    )
}

// ---------------------------------------------------------------------------
// Message routes (timeline-backed `getMessages` port of web facadeRoutes.ts)
// ---------------------------------------------------------------------------

private fun cursorSeq(raw: String?): Long? {
    if (raw.isNullOrEmpty()) return null
    val tail = raw.substringAfterLast(':')
    return tail.toLongOrNull()
}

internal fun numericParam(raw: String?): Long? = raw?.trim()?.takeIf { it.isNotEmpty() }?.toLongOrNull()

private fun emptyMessagesPage(direction: String, limit: Int, epoch: Long, reset: Boolean = false): JsonObject =
    buildJsonObject {
        put("direction", direction)
        put("limit", limit)
        put("epoch", epoch)
        put("reset", reset)
        put("nextBeforeSeq", JsonNull)
        put("nextBeforeAt", JsonNull)
        put("nextAfterSeq", JsonNull)
        put("nextAfterAt", JsonNull)
        put("snapshotHeadSeq", JsonNull)
        put("snapshotHeadAt", JsonNull)
        put("hasMore", false)
    }

private suspend fun handleGetMessages(ctx: CompatContext, sessionId: String): CompatResponse {
    val q = ctx.query
    val requestedLimit = numericParam(q["limit"])?.toInt() ?: 50
    val limit = requestedLimit.coerceIn(1, 200)
    val beforeSeq = numericParam(q["beforeSeq"])
    val beforeAt = numericParam(q["beforeAt"])
    val afterSeq = numericParam(q["afterSeq"])
    val afterAt = numericParam(q["afterAt"])
    val untilSeq = numericParam(q["untilSeq"])
    val untilAt = numericParam(q["untilAt"])
    val direction = when {
        beforeSeq != null || beforeAt != null -> "before"
        afterSeq != null || afterAt != null -> "after"
        else -> "latest"
    }
    val dto = ctx.sessionDto(sessionId)
    val view = ctx.viewOf(sessionId)
    var epoch = dto.long("epoch") ?: view?.long("epoch") ?: 0L
    val now = ctx.host.now()

    if (direction == "before" && beforeSeq == null) {
        return okObject(buildJsonObject { put("messages", JsonArray(emptyList())); put("page", emptyMessagesPage("before", limit, epoch)) })
    }

    val hubQuery = LinkedHashMap<String, String?>()
    hubQuery["limit"] = limit.toString()
    if (q["previewMode"] == "1" || q["previewMode"] == "true") hubQuery["previewMode"] = "1"
    if (q["minConversation"] == "1" || q["minConversation"] == "true") hubQuery["minConversation"] = "1"
    if (direction == "before") {
        hubQuery["before"] = "$epoch:$beforeSeq"
    } else if (direction == "after") {
        hubQuery["after"] = "$epoch:${afterSeq ?: 0L}"
        if (untilSeq != null) hubQuery["before"] = "$epoch:${untilSeq + 1}"
    }

    val raw = ctx.v1("GET", "/api/v1/sessions/${enc(sessionId)}/timeline", hubQuery) as? JsonObject
        ?: throw CompatException(502, "core_bad_timeline", "the hub answered the timeline with no page")
    if (raw.text("kind") == "snapshot_required") {
        val fresh = runCatching { ctx.sessionDto(sessionId) }.getOrNull() ?: dto
        val page = emptyMessagesPage(direction, limit, fresh.long("epoch") ?: epoch, reset = true)
        return okObject(buildJsonObject { put("messages", JsonArray(emptyList())); put("page", page) })
    }
    if (raw.text("kind") != "timeline") {
        throw CompatException(502, "core_bad_timeline", "the hub answered the timeline with an unknown kind")
    }
    val hubRows = raw.objects("rows")
    val legacy = CompatProjection.legacyRowsFromTimeline(hubRows)
    val projCtx = CoreProjection.ProjectionContext(now = now, onlineMachineIds = ctx.host.cachedOnlineMachineIds())
    val projected = CompatProjection.projectMessagesJson(legacy.messageRows, projCtx)
    val messages = (projected + legacy.extraRows).sortedWith { left, right ->
        val la = left.long("createdAt") ?: 0L
        val ra = right.long("createdAt") ?: 0L
        if (la != ra) return@sortedWith la.compareTo(ra)
        val ls = left.long("seq")
        val rs = right.long("seq")
        if (ls != null && rs != null && ls != rs) return@sortedWith ls.compareTo(rs)
        (left.text("id") ?: "").compareTo(right.text("id") ?: "")
    }.map { row ->
        val hash = legacy.rowHashes[row.text("id") ?: ""]
        if (hash != null) JsonObject(LinkedHashMap(row).apply { put("rowHash", JsonPrimitive(hash)) }) else row
    }
    raw.long("epoch")?.let { epoch = it }
    val nextBeforeSeq = cursorSeq(raw.text("nextBefore"))
    val nextAfterSeq = cursorSeq(raw.text("nextAfter"))
    val firstAt = messages.firstOrNull()?.long("createdAt")
    val lastAt = messages.lastOrNull()?.long("createdAt")
    val hubHead = raw.obj("head")
    val lastSeq = raw.long("lastSeq")
    val lastEventAt = raw.long("lastEventAt")
    val rowSeqMax = messages.maxOfOrNull { it.long("seq") ?: 0L } ?: 0L
    val snapshotSeq = listOfNotNull(
        0L,
        hubHead?.long("seq"),
        lastSeq,
        nextBeforeSeq,
        nextAfterSeq,
        rowSeqMax,
    ).maxOrNull() ?: 0L
    val snapshotAt = listOfNotNull(
        0L,
        hubHead?.long("at"),
        lastEventAt,
        lastAt,
        afterAt,
    ).maxOrNull() ?: 0L

    val page = buildJsonObject {
        put("direction", direction)
        put("limit", limit)
        put("epoch", epoch)
        put("reset", false)
        when (direction) {
            "latest" -> {
                put("nextBeforeSeq", nextBeforeSeq?.let(::JsonPrimitive) ?: JsonNull)
                put(
                    "nextBeforeAt",
                    if (nextBeforeSeq != null) {
                        JsonPrimitive(minOf(firstAt ?: lastAt ?: 0L, beforeAt ?: firstAt ?: lastAt ?: 0L))
                    } else {
                        JsonNull
                    },
                )
                put("nextAfterSeq", JsonNull)
                put("nextAfterAt", JsonNull)
                put("snapshotHeadSeq", snapshotSeq.takeIf { it > 0 }?.let(::JsonPrimitive) ?: JsonNull)
                put("snapshotHeadAt", snapshotSeq.takeIf { it > 0 }?.let { JsonPrimitive(snapshotAt) } ?: JsonNull)
                put("hasMore", raw.bool("hasMoreBefore") == true)
                put("readThroughRevision", max(0L, raw.long("transcriptSeq") ?: lastSeq ?: dto.long("lastSeq") ?: 0L))
            }
            "before" -> {
                put("nextBeforeSeq", nextBeforeSeq?.let(::JsonPrimitive) ?: JsonNull)
                put(
                    "nextBeforeAt",
                    if (nextBeforeSeq != null) {
                        JsonPrimitive(minOf(firstAt ?: lastAt ?: 0L, beforeAt ?: firstAt ?: lastAt ?: 0L))
                    } else {
                        JsonNull
                    },
                )
                put("nextAfterSeq", JsonNull)
                put("nextAfterAt", JsonNull)
                put("snapshotHeadSeq", snapshotSeq.takeIf { it > 0 }?.let(::JsonPrimitive) ?: JsonNull)
                put("snapshotHeadAt", snapshotSeq.takeIf { it > 0 }?.let { JsonPrimitive(snapshotAt) } ?: JsonNull)
                put("hasMore", raw.bool("hasMoreBefore") == true)
            }
            else -> {
                put("nextBeforeSeq", JsonNull)
                put("nextBeforeAt", JsonNull)
                put("nextAfterSeq", nextAfterSeq?.let(::JsonPrimitive) ?: JsonNull)
                put(
                    "nextAfterAt",
                    if (nextAfterSeq != null) {
                        JsonPrimitive(max(lastAt ?: firstAt ?: 0L, afterAt ?: Long.MIN_VALUE))
                    } else {
                        JsonNull
                    },
                )
                put("snapshotHeadSeq", snapshotSeq.takeIf { it > 0 }?.let(::JsonPrimitive) ?: JsonNull)
                put("snapshotHeadAt", snapshotSeq.takeIf { it > 0 }?.let { JsonPrimitive(snapshotAt) } ?: JsonNull)
                put("hasMore", raw.bool("hasMoreAfter") == true)
            }
        }
    }
    return okObject(buildJsonObject { put("messages", JsonArray(messages)); put("page", page) })
}

private suspend fun handleSendMessage(ctx: CompatContext, sessionId: String): CompatResponse {
    val body = ctx.bodyObject()
    val scheduledAt = body.long("scheduledAt")
    if (scheduledAt != null) {
        throw CompatException(501, "core_route_unmapped", "scheduled send is not bridged to the Rust hub yet")
    }
    val text = body.text("text") ?: ""
    if (text.isEmpty()) throw badRequest("invalid_request", "text must be a non-empty string")
    val localId = body.nonEmpty("localId")
    val attachments = normalizeAttachmentRefs(body["attachments"])
    val commandId = body.nonEmpty("commandId")
    val deliveryMode = body.text("deliveryMode")
    val promptBody = buildJsonObject {
        put("prompt", text)
        localId?.let { put("clientMessageId", it) }
        if (attachments.isNotEmpty()) put("attachments", JsonArray(attachments))
        commandId?.let { put("commandId", it) }
    }
    val raw = ctx.v1("POST", "/api/v1/sessions/${enc(sessionId)}/prompt", body = promptBody)
    val state = (raw as? JsonObject)?.text("state")
    if (localId != null && state == "dispatched") {
        ctx.host.publish(
            sessionId,
            SyncEvent.MessagesConsumed(
                sessionId = sessionId,
                localIds = listOf(localId),
                invokedAt = ctx.host.now(),
                steered = deliveryMode == "steer",
            ),
        )
    }
    return okObject()
}

private suspend fun handleQueuedState(ctx: CompatContext, sessionId: String): CompatResponse {
    val body = ctx.bodyObject()
    val localIds = LinkedHashSet<String>()
    for (element in body.array("localIds") ?: JsonArray(emptyList())) {
        val raw = (element as? JsonPrimitive)?.takeIf { it.isString }?.content
        if (!raw.isNullOrEmpty()) localIds.add(raw)
    }
    if (localIds.isEmpty()) {
        return okObject(
            buildJsonObject {
                put("queuedLocalIds", JsonArray(emptyList()))
                put("indeterminateLocalIds", JsonArray(emptyList()))
                put("invokedLocalMessages", JsonArray(emptyList()))
            },
        )
    }
    val base = "/api/v1/sessions/${enc(sessionId)}"
    val queueRaw = ctx.v1("GET", "${base}/queue") as? JsonObject
    val statesRaw = ctx.v1("POST", "${base}/messages/states", body = buildJsonObject { put("localIds", JsonArray(localIds.map(::JsonPrimitive))) }) as? JsonObject
    val queuedSet = HashSet<String>()
    for (item in queueRaw?.objects("items").orEmpty()) {
        item.nonEmpty("clientMessageId")?.let { queuedSet.add(it) }
    }
    data class RowState(val createdAt: Long, val invokedAt: Long?, val deliveryState: String?)
    val states = HashMap<String, RowState>()
    for (state in statesRaw?.objects("states").orEmpty()) {
        val localId = state.nonEmpty("localId") ?: continue
        states[localId] = RowState(
            createdAt = state.long("createdAt") ?: 0L,
            invokedAt = state.long("invokedAt"),
            deliveryState = state.text("deliveryState"),
        )
    }
    val queuedLocalIds = ArrayList<String>()
    val indeterminateLocalIds = ArrayList<String>()
    val dispatchingLocalIds = ArrayList<String>()
    val invokedLocalMessages = ArrayList<JsonObject>()
    val cancelledLocalIds = ArrayList<String>()
    val unresolved = setOf("indeterminate", "unverified", "absent", "lost")
    for (localId in localIds) {
        val state = states[localId]
        when {
            state != null && state.invokedAt != null -> invokedLocalMessages.add(
                buildJsonObject { put("localId", localId); put("invokedAt", state.invokedAt) },
            )
            state != null && (state.deliveryState == "dispatched" || state.deliveryState == "sent") -> invokedLocalMessages.add(
                buildJsonObject { put("localId", localId); put("invokedAt", state.createdAt) },
            )
            queuedSet.contains(localId) || state?.deliveryState == "queued" -> queuedLocalIds.add(localId)
            state != null && state.deliveryState == "dispatching" -> {
                indeterminateLocalIds.add(localId)
                dispatchingLocalIds.add(localId)
            }
            state != null && state.deliveryState != null && state.deliveryState in unresolved -> indeterminateLocalIds.add(localId)
            state?.deliveryState == "cancelled" -> cancelledLocalIds.add(localId)
        }
    }
    return okObject(
        buildJsonObject {
            put("queuedLocalIds", JsonArray(queuedLocalIds.map(::JsonPrimitive)))
            put("indeterminateLocalIds", JsonArray(indeterminateLocalIds.map(::JsonPrimitive)))
            if (dispatchingLocalIds.isNotEmpty()) put("dispatchingLocalIds", JsonArray(dispatchingLocalIds.map(::JsonPrimitive)))
            put("invokedLocalMessages", JsonArray(invokedLocalMessages))
            if (cancelledLocalIds.isNotEmpty()) put("cancelledBeforeArrivalLocalIds", JsonArray(cancelledLocalIds.map(::JsonPrimitive)))
        },
    )
}

private suspend fun handleVerifyDelivery(ctx: CompatContext, sessionId: String): CompatResponse {
    val body = ctx.bodyObject()
    val localIds = (body.array("localIds") ?: JsonArray(emptyList()))
        .mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString && p.content.isNotEmpty() }?.content }
    val raw = ctx.v1(
        "POST",
        "/api/v1/sessions/${enc(sessionId)}/messages/states",
        body = buildJsonObject { put("localIds", JsonArray(localIds.map(::JsonPrimitive))) },
    ) as? JsonObject
    val states = HashMap<String, JsonObject>()
    for (state in raw?.objects("states").orEmpty()) {
        state.nonEmpty("localId")?.let { states[it] = state }
    }
    val verdicts = buildJsonArray {
        for (localId in localIds) {
            val state = states[localId]
            if (state == null) {
                add(buildJsonObject { put("localId", localId); put("state", "absent") })
                continue
            }
            val invokedAt = state.long("invokedAt")
            if (invokedAt != null) {
                add(buildJsonObject { put("localId", localId); put("state", "invoked"); put("invokedAt", invokedAt) })
                continue
            }
            val verdictState = when (state.text("deliveryState")) {
                "queued" -> "held"
                "cancelled" -> "absent"
                else -> "unknown"
            }
            add(buildJsonObject { put("localId", localId); put("state", verdictState) })
        }
    }
    return okObject(
        buildJsonObject {
            put("verdicts", verdicts)
            put("unsupported", false)
        },
    )
}

private suspend fun handleDeleteMessage(ctx: CompatContext, sessionId: String, messageId: String): CompatResponse {
    val body = ctx.bodyObject()
    val expectedEpoch = body.long("expectedEpoch")
    val dryRun = body.bool("dryRun") == true
    val dto = ctx.sessionDto(sessionId)
    val epoch = dto.long("epoch") ?: 0L
    if (dryRun) {
        val target = runCatching {
            ctx.v1(
                "GET",
                "/api/v1/sessions/${enc(sessionId)}/messages/${enc(messageId)}/context",
                mapOf("before" to "0", "after" to "0"),
            ) as? JsonObject
        }.getOrNull()
        val targetDto = target?.objects("messages")?.firstOrNull()
            ?: throw notFound("message_not_found", "message not found")
        val targetSeq = targetDto.long("seq") ?: 0L
        val targetLocalId = targetDto.nonEmpty("localId")
        val rows = runCatching {
            (ctx.v1(
                "GET",
                "/api/v1/sessions/${enc(sessionId)}/messages",
                mapOf("limit" to "50", "after" to (targetSeq - 1).toString()),
            ) as? JsonObject)?.objects("messages").orEmpty()
        }.getOrDefault(emptyList())
        val ids = rows.filter { row ->
            row.long("seq") == targetSeq || (targetLocalId != null && row.nonEmpty("localId") == targetLocalId)
        }.mapNotNull { it.nonEmpty("id") }.distinct().ifEmpty { listOf(messageId) }
        return okObject(
            buildJsonObject {
                put("ok", true)
                put("deletedMessageIds", JsonArray(ids.map(::JsonPrimitive)))
                put("deletedCount", ids.size)
                put("epoch", epoch)
                put("nativeStrategy", "on-disk")
                if (ids.size > 1) put("expandedReason", "projection_group")
            },
        )
    }
    val query = LinkedHashMap<String, String?>()
    expectedEpoch?.let { query["expectedEpoch"] = it.toString() }
    val raw = ctx.v1("DELETE", "/api/v1/sessions/${enc(sessionId)}/messages/${enc(messageId)}", query) as? JsonObject ?: JsonObject(emptyMap())
    return okObject(
        buildJsonObject {
            put("ok", true)
            put("deletedMessageIds", raw["deletedMessageIds"] ?: JsonArray(emptyList()))
            put("deletedCount", raw.long("deletedCount") ?: 0L)
            put("epoch", epoch)
            put("nativeStrategy", "on-disk")
            raw.text("expandedReason")?.let { put("expandedReason", it) }
        },
    )
}

private suspend fun handleMessageContext(ctx: CompatContext, sessionId: String, messageId: String): CompatResponse {
    val dto = ctx.sessionDto(sessionId)
    val now = ctx.host.now()
    val projCtx = CoreProjection.ProjectionContext(now = now, onlineMachineIds = ctx.host.cachedOnlineMachineIds())
    try {
        val direct = ctx.v1(
            "GET",
            "/api/v1/sessions/${enc(sessionId)}/messages/${enc(messageId)}/context",
            mapOf("before" to CONTEXT_AROUND.toString(), "after" to CONTEXT_AROUND.toString()),
        ) as? JsonObject ?: throw notFound("message_not_found", "message not found")
        val rows = direct.objects("messages")
        val messages = CompatProjection.projectMessagesJson(rows, projCtx)
        val first = rows.firstOrNull()
        val last = rows.lastOrNull()
        val headSeq = dto.long("lastSeq")
        val lastRowSeq = last?.long("seq")
        val page = buildJsonObject {
            put("epoch", dto.long("epoch") ?: 0L)
            put("nextBeforeSeq", first?.long("seq")?.let(::JsonPrimitive) ?: JsonNull)
            put("nextBeforeAt", first?.long("createdAt")?.let(::JsonPrimitive) ?: JsonNull)
            put("snapshotHeadSeq", headSeq?.let(::JsonPrimitive) ?: JsonNull)
            put("snapshotHeadAt", (dto.long("lastEventAt") ?: dto.long("updatedAt"))?.let(::JsonPrimitive) ?: JsonNull)
            put("hasMore", headSeq != null && lastRowSeq != null && lastRowSeq < headSeq)
        }
        return okObject(
            buildJsonObject {
                put("messages", JsonArray(messages))
                put("targetMessageId", direct.nonEmpty("targetMessageId") ?: messageId)
                put("page", page)
            },
        )
    } catch (error: CompatException) {
        if (error.status == 404 && error.code == "message_not_found") {
            // The original legacy hub answered JSON null; an empty window is
            // what the window store treats as "message gone" without a decode error.
            return okObject(
                buildJsonObject {
                    put("messages", JsonArray(emptyList()))
                    put("targetMessageId", messageId)
                    put(
                        "page",
                        buildJsonObject {
                            put("epoch", dto.long("epoch") ?: 0L)
                            put("nextBeforeSeq", JsonNull)
                            put("nextBeforeAt", JsonNull)
                            put("snapshotHeadSeq", dto.long("lastSeq")?.let(::JsonPrimitive) ?: JsonNull)
                            put("snapshotHeadAt", (dto.long("lastEventAt") ?: dto.long("updatedAt"))?.let(::JsonPrimitive) ?: JsonNull)
                            put("hasMore", false)
                        },
                    )
                },
            )
        }
        if (error.status != 404 && error.status != 405) throw error
    }
    val rows = ctx.conversation(sessionId)
    val at = rows.indexOfFirst { it.text("id") == messageId || it.text("localId") == messageId }
    if (at < 0) {
        return okObject(
            buildJsonObject {
                put("messages", JsonArray(emptyList()))
                put("targetMessageId", messageId)
                put(
                    "page",
                    buildJsonObject {
                        put("epoch", dto.long("epoch") ?: 0L)
                        put("nextBeforeSeq", JsonNull)
                        put("nextBeforeAt", JsonNull)
                        put("snapshotHeadSeq", dto.long("lastSeq")?.let(::JsonPrimitive) ?: JsonNull)
                        put("snapshotHeadAt", (dto.long("lastEventAt") ?: dto.long("updatedAt"))?.let(::JsonPrimitive) ?: JsonNull)
                        put("hasMore", false)
                    },
                )
            },
        )
    }
    val start = max(0, at - CONTEXT_AROUND)
    val end = min(rows.size, at + CONTEXT_AROUND + 1)
    val slice = rows.subList(start, end)
    val messages = CompatProjection.projectMessagesJson(slice, projCtx)
    val first = slice.firstOrNull()
    val pageStart = start > 0
    return okObject(
        buildJsonObject {
            put("messages", JsonArray(messages))
            put("targetMessageId", rows[at].nonEmpty("id") ?: messageId)
            put(
                "page",
                buildJsonObject {
                    put("epoch", dto.long("epoch") ?: 0L)
                    put("nextBeforeSeq", if (pageStart) first?.long("seq")?.let(::JsonPrimitive) ?: JsonNull else JsonNull)
                    put("nextBeforeAt", if (pageStart) first?.long("createdAt")?.let(::JsonPrimitive) ?: JsonNull else JsonNull)
                    put("snapshotHeadSeq", dto.long("lastSeq")?.let(::JsonPrimitive) ?: JsonNull)
                    put("snapshotHeadAt", (dto.long("lastEventAt") ?: dto.long("updatedAt"))?.let(::JsonPrimitive) ?: JsonNull)
                    put("hasMore", end < rows.size)
                },
            )
        },
    )
}

private suspend fun handleGetMessage(ctx: CompatContext, sessionId: String, messageId: String): CompatResponse {
    val rows = runCatching {
        (ctx.v1(
            "GET",
            "/api/v1/sessions/${enc(sessionId)}/messages",
            mapOf("limit" to "500", "order" to "position"),
        ) as? JsonObject)?.objects("messages").orEmpty()
    }.getOrDefault(emptyList())
    val index = rows.indexOfFirst { it.text("id") == messageId || it.text("localId") == messageId }
    if (index < 0) throw notFound("message_not_found", "message $messageId not found")
    val projected = CompatProjection.projectMessagesJson(listOf(rows[index]), ctx.projectionContext())
    val message = projected.firstOrNull() ?: throw notFound("message_not_found", "message $messageId not found")
    return okObject(buildJsonObject { put("message", message) })
}

private suspend fun handlePermission(ctx: CompatContext, sessionId: String, requestId: String, approve: Boolean): CompatResponse {
    val body = ctx.bodyObject()
    val view = ctx.viewOf(sessionId)
    val pendingQuestion = view?.objects("questions")?.any { it.text("requestId") == requestId } == true
    val hasAnswers = body.containsKey("answers")
    if (pendingQuestion || hasAnswers) {
        val decision = body.text("decision")
        val answers: JsonElement? = when {
            hasAnswers -> body["answers"]?.takeIf { it !is JsonNull }
            approve -> null
            decision == "denied" || decision == "abort" -> null
            else -> null
        }
        ctx.v1(
            "POST",
            "/api/v1/sessions/${enc(sessionId)}/questions/${enc(requestId)}",
            body = buildJsonObject { answers?.let { put("answers", it) } },
        )
        return okTrue()
    }
    val pending = view?.objects("pendingPermissions")?.firstOrNull { it.text("requestId") == requestId }
    val options = pending?.objects("options").orEmpty()
    fun optionId(kinds: List<String>): String? {
        for (kind in kinds) {
            options.firstOrNull { it.text("kind") == kind && !it.nonEmpty("optionId").isNullOrEmpty() }
                ?.nonEmpty("optionId")?.let { return it }
        }
        return options.firstOrNull { it.text("kind")?.startsWith("allow") == true && !it.nonEmpty("optionId").isNullOrEmpty() }
            ?.nonEmpty("optionId")
    }
    if (approve) {
        val decision = body.text("decision")
        val allowTools = body.array("allowTools")
        val wantsSession = decision == "approved_for_session" || (allowTools != null && allowTools.isNotEmpty())
        val selected = if (options.isEmpty()) null else (optionId(if (wantsSession) listOf("allow_always", "allow_once") else listOf("allow_once", "allow_always")))
        val payload = buildPermissionPayload(body, includeDefaultDecision = selected == null)
        ctx.v1(
            "POST",
            "/api/v1/sessions/${enc(sessionId)}/permissions/${enc(requestId)}",
            body = buildJsonObject {
                selected?.let { put("optionId", it) }
                payload?.let { put("payload", it) }
            },
        )
    } else {
        val decision = body.text("decision") ?: "denied"
        val reject = if (decision == "abort") null else optionId(listOf("reject_once", "reject_always"))
        val payload = buildJsonObject { put("decision", decision) }
        ctx.v1(
            "POST",
            "/api/v1/sessions/${enc(sessionId)}/permissions/${enc(requestId)}",
            body = buildJsonObject {
                put("optionId", reject?.let(::JsonPrimitive) ?: JsonNull)
                put("payload", payload)
            },
        )
    }
    return okTrue()
}

private fun buildPermissionPayload(body: JsonObject, includeDefaultDecision: Boolean): JsonObject? {
    val payload = LinkedHashMap<String, JsonElement>()
    var hasExplicit = false
    body.text("decision")?.let { payload["decision"] = JsonPrimitive(it); hasExplicit = true }
    if (body.containsKey("decision")) hasExplicit = true
    body.text("mode")?.let { payload["mode"] = JsonPrimitive(it); hasExplicit = true }
    if (body.containsKey("mode")) hasExplicit = true
    body["allowTools"]?.let { payload["allowTools"] = it; hasExplicit = true }
    body["answers"]?.let { payload["answers"] = it; hasExplicit = true }
    if (!hasExplicit) return if (includeDefaultDecision) buildJsonObject { put("decision", "approved") } else null
    if (!payload.containsKey("decision")) payload["decision"] = JsonPrimitive("approved")
    return JsonObject(payload)
}

private suspend fun handleSessionExport(ctx: CompatContext, sessionId: String): CompatResponse {
    val now = ctx.host.now()
    val dto = ctx.sessionDto(sessionId)
    val rows = ctx.conversation(sessionId, 20000)
    val projCtx = CoreProjection.ProjectionContext(now = now, onlineMachineIds = ctx.host.cachedOnlineMachineIds())
    val summary = CoreProjection.projectSessionSummary(dto, ctx.viewOf(sessionId), projCtx)
    val messages = CompatProjection.projectMessagesJson(rows, projCtx)
    val draftsRaw = runCatching { ctx.v1("GET", "/api/v1/sessions/${enc(sessionId)}/drafts") as? JsonObject }.getOrNull()
    val drafts = draftsRaw?.objects("drafts").orEmpty().map { draft ->
        buildJsonObject {
            put("id", draft.nonEmpty("id") ?: "")
            put("text", draft.text("text") ?: draft.text("content") ?: "")
            put("updatedAt", draft.long("updatedAt") ?: draft.long("createdAt") ?: 0L)
            draft.long("createdAt")?.let { put("createdAt", it) }
        }
    }
    return okObject(
        buildJsonObject {
            put("schemaVersion", 2)
            put("exportedAt", now)
            put("session", encodeSummary(summary))
            put("messages", JsonArray(messages))
            put("scratchlist", JsonArray(drafts))
        },
    )
}