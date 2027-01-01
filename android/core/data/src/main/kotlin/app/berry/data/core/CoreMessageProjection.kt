package app.berry.data.core

import app.berry.protocol.wire.DecryptedMessage
import app.berry.protocol.wire.OptionalField
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

/**
 * Message projection for the core-backed Android message window
 * (Berry 2.2 `2.2-W3-03`): the Kotlin twin of the web core-bridge's
 * `projectMessages` / `projectMessageRow` / `projectCoreMessage` /
 * `projectViewMessages` (`web/src/core-bridge/projectionSession.ts`).
 *
 * Two sources, one legacy `DecryptedMessage` shape the UI's normalizer reads:
 * - REST rows of `GET /api/v1/sessions/{id}/messages` (`MessageDto`:
 *   `{id, seq, localId?, role?, content, createdAt, invokedAt?, deliveryState}`)
 *   are wrapped into the legacy role-wrapped content envelope (a `{type:
 *   "legacy", raw}` record passes through with the `assistant` role alias
 *   rewritten; a plain text row is wrapped by role);
 * - core timeline messages (`SessionView.messages`: `{id, role, kind, text,
 *   seq, timestamp, streamId?, localId?}`) become the same envelopes
 *   (`thinking` → thinking block).
 *
 * A prompt the hub cancelled (`deliveryState == "cancelled"`) is not a row of
 * the conversation and is dropped, exactly like the old hub deleting it.
 * Rows the Rust hub persists under the client message id are kept as settled
 * when the agent took them (`invokedAt` set or `deliveryState` dispatched /
 * sent): the colliding optimistic `localId` is dropped and the row sits at
 * `invokedAt`. Unresolved delivery states map to `indeterminate` + a verdict.
 */
object CoreMessageProjection {
    private val UNRESOLVED_DELIVERY: Map<String, String?> = mapOf(
        "indeterminate" to null,
        "unverified" to "unknown",
        "absent" to "absent",
        "lost" to "lost",
    )

    /** `{role, content, text}` of one projected row. */
    data class ProjectedContent(
        val role: String,
        val content: JsonElement,
        val text: String?,
    )

    // -----------------------------------------------------------------------
    // JSON helpers (tolerant, like the web projection)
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

    private fun asString(value: JsonElement?): String? = (value as? JsonPrimitive)?.content
    private fun nonEmptyString(value: JsonElement?): String? =
        asString(value)?.trim()?.takeIf { it.isNotEmpty() }

    private fun asNumber(value: JsonElement?): Long? = (value as? JsonPrimitive)?.let { primitive ->
        if (primitive.isString) null else primitive.longOrNull ?: primitive.content.toDoubleOrNull()?.takeIf { it.isFinite() }?.toLong()
    }

    private fun asBoolean(value: JsonElement?): Boolean? = (value as? JsonPrimitive)?.booleanOrNull

    private fun asRecord(value: JsonElement?): JsonObject? = value as? JsonObject

    // -----------------------------------------------------------------------
    // Role / envelope builders
    // -----------------------------------------------------------------------

    fun normalizeRole(rawRole: String?): String = when (rawRole?.lowercase()) {
        "user" -> "user"
        "system" -> "system"
        else -> "assistant"
    }

    private fun userEnvelope(text: String, attachments: JsonElement?): JsonObject {
        val content = buildJsonObject {
            put("type", "text")
            put("text", text)
            val rawAttachments = attachments as? JsonArray
            if (rawAttachments != null && rawAttachments.isNotEmpty()) {
                val mapped = buildJsonArray {
                    for (element in rawAttachments) {
                        val item = element as? JsonObject ?: continue
                        if (item.str("id") != null) {
                            val id = item.str("id")!!
                            val mimeType = item.str("mimeType") ?: item.str("mime") ?: "application/octet-stream"
                            val previewUrl = item.str("previewUrl")
                            val hasPreview = item.bool("hasPreview")
                                ?: (previewUrl == null && mimeType.lowercase().startsWith("image/"))
                            add(buildJsonObject {
                                put("id", id)
                                put("filename", item.str("filename") ?: "")
                                put("mimeType", mimeType)
                                put("size", item.num("size") ?: 0)
                                put("path", item.str("path") ?: id)
                                if (previewUrl != null) put("previewUrl", previewUrl)
                                put("hasPreview", hasPreview)
                            })
                            continue
                        }
                        val fileId = item.nonEmpty("fileId") ?: continue
                        val mimeType = item.str("mime") ?: item.str("mimeType") ?: "application/octet-stream"
                        val hasPreview = mimeType.lowercase().startsWith("image/")
                        add(buildJsonObject {
                            put("id", fileId)
                            put("filename", item.str("filename") ?: "")
                            put("mimeType", mimeType)
                            put("size", item.num("size") ?: 0)
                            put("path", fileId)
                            if (hasPreview) put("hasPreview", true)
                        })
                    }
                }
                if (mapped.isNotEmpty()) put("attachments", mapped)
            }
        }
        return buildJsonObject {
            put("role", "user")
            put("content", content)
        }
    }

    private fun assistantEnvelope(text: String, streamId: String? = null, reasoning: Boolean = false): JsonObject {
        val block = if (reasoning) {
            buildJsonObject {
                put("type", "thinking")
                put("thinking", text)
            }
        } else {
            buildJsonObject {
                put("type", "text")
                put("text", text)
            }
        }
        val data = buildJsonObject {
            put("type", "assistant")
            put("message", buildJsonObject {
                put("role", "assistant")
                put("content", buildJsonArray { add(block) })
            })
            if (!streamId.isNullOrEmpty()) put("streamId", streamId)
        }
        return buildJsonObject {
            put("role", "agent")
            put("content", buildJsonObject {
                put("type", "output")
                put("data", data)
            })
        }
    }

    private fun systemEnvelope(text: String): JsonObject = buildJsonObject {
        put("role", "agent")
        put("content", buildJsonObject {
            put("type", "event")
            put("data", buildJsonObject {
                put("type", "message")
                put("message", text)
            })
        })
    }

    private fun wrapByRole(role: String, text: String, attachments: JsonElement? = null): JsonElement = when (role) {
        "user" -> userEnvelope(text, attachments)
        "system" -> systemEnvelope(text)
        else -> assistantEnvelope(text)
    }

    // -----------------------------------------------------------------------
    // Text extraction from role-wrapped content
    // -----------------------------------------------------------------------

    private fun findTextInValue(value: JsonElement?, depth: Int = 0): String? {
        if (depth > 6) return null
        if (value is JsonPrimitive && value.isString) return value.content
        if (value is JsonArray) {
            val parts = ArrayList<String>()
            for (block in value) {
                val record = block as? JsonObject
                if (record != null && record.str("type") == "text" && record["text"] is JsonPrimitive) {
                    parts.add(record.str("text") ?: "")
                    continue
                }
                if (record != null && record.str("type") == "thinking" && record["thinking"] is JsonPrimitive) {
                    parts.add(record.str("thinking") ?: "")
                    continue
                }
                val nested = findTextInValue(block, depth + 1)
                if (nested != null) parts.add(nested)
            }
            return if (parts.isNotEmpty()) parts.joinToString("") else null
        }
        val record = value as? JsonObject ?: return null
        if (record.str("type") == "text" && record["text"] is JsonPrimitive) return record.str("text")
        if (record.str("type") == "thinking" && record["thinking"] is JsonPrimitive) return record.str("thinking")
        if (record["message"] is JsonPrimitive && (record["message"] as JsonPrimitive).isString) return record.str("message")
        for (key in listOf("content", "message", "data", "payload")) {
            if (record.containsKey(key)) {
                val nested = findTextInValue(record[key], depth + 1)
                if (nested != null) return nested
            }
        }
        return null
    }

    private fun extractTextFromRoleWrapped(value: JsonObject?): String? {
        value ?: return null
        return findTextInValue(value["content"])
    }

    private fun extractTextFromLegacyRaw(raw: JsonElement?): String? {
        if (raw is JsonPrimitive && raw.isString) return raw.content
        val record = raw as? JsonObject ?: return null
        if (record["content"] is JsonPrimitive && (record["content"] as JsonPrimitive).isString) {
            return record.str("content")
        }
        val direct = extractTextFromRoleWrapped(record)
        if (direct != null) return direct
        if (record["data"] is JsonObject) {
            val fromData = extractTextFromRoleWrapped(record.obj("data")?.obj("message"))
            if (fromData != null) return fromData
        }
        if (record["payload"] is JsonObject) {
            val fromPayload = extractTextFromRoleWrapped(record.obj("payload")?.obj("message"))
            if (fromPayload != null) return fromPayload
        }
        return null
    }

    private fun isRoleWrappedRecord(value: JsonElement?): Boolean {
        val record = value as? JsonObject ?: return false
        return record.str("role") != null && record.containsKey("content")
    }

    private fun normalizeLegacyRoleEnvelopeOrNull(value: JsonObject?): JsonObject? {
        value ?: return null
        val out = LinkedHashMap<String, JsonElement>(value)
        if (out["role"] is JsonPrimitive && (out["role"] as JsonPrimitive).isString && (out["role"] as JsonPrimitive).content == "assistant") {
            out["role"] = JsonPrimitive("agent")
        }
        for (key in listOf("message", "data", "payload")) {
            val nested = out[key] as? JsonObject ?: continue
            val normalized = normalizeLegacyRoleEnvelopeOrNull(nested)
            if (normalized != null && normalized !== nested) out[key] = normalized
        }
        return JsonObject(out)
    }

    private val LEGACY_RAW_CONTENT_FAMILIES = setOf("output", "codex", "event")

    private fun normalizeLegacyRaw(raw: JsonElement?): JsonElement? {
        val normalized = when (raw) {
            is JsonObject -> normalizeLegacyRoleEnvelopeOrNull(raw)
            else -> raw
        }
        if (isRoleWrappedRecord(normalized)) return normalized
        val record = normalized as? JsonObject
        if (record != null && record.str("type")?.let { it in LEGACY_RAW_CONTENT_FAMILIES } == true) {
            return buildJsonObject {
                put("role", "agent")
                put("content", record)
            }
        }
        return normalized
    }

    /** Project one row's `content` + `role` into the legacy role-wrapped envelope. */
    fun projectMessageContent(rawContent: JsonElement?, rawRole: String?): ProjectedContent {
        val rawRecord = rawContent as? JsonObject
        if (rawRecord != null && rawRecord.str("type") == "legacy" && rawRecord.containsKey("raw")) {
            val raw = normalizeLegacyRaw(rawRecord["raw"])
            val role = if (isRoleWrappedRecord(raw)) normalizeRole((raw as JsonObject).str("role")) else normalizeRole(rawRole)
            return ProjectedContent(role = role, content = raw ?: JsonNull, text = extractTextFromLegacyRaw(raw))
        }
        if (isRoleWrappedRecord(rawContent)) {
            val normalized = normalizeLegacyRoleEnvelopeOrNull(rawRecord!!) ?: rawRecord
            val role = normalizeRole(normalized.str("role"))
            return ProjectedContent(role = role, content = normalized, text = extractTextFromRoleWrapped(normalized))
        }
        val role = normalizeRole(rawRole)
        if (rawContent is JsonPrimitive && rawContent.isString) {
            return ProjectedContent(role = role, content = wrapByRole(role, rawContent.content), text = rawContent.content)
        }
        val contentRecord = rawContent as? JsonObject
        if (contentRecord != null && contentRecord.str("type") == "text" && contentRecord["text"] is JsonPrimitive) {
            val text = contentRecord.str("text") ?: ""
            return ProjectedContent(role = role, content = wrapByRole(role, text, contentRecord["attachments"]), text = text)
        }
        if (contentRecord != null && contentRecord["text"] is JsonPrimitive) {
            val text = contentRecord.str("text") ?: ""
            return ProjectedContent(role = role, content = wrapByRole(role, text), text = text)
        }
        val text = if (rawContent == null || rawContent is JsonNull) "" else rawContent.toString()
        return ProjectedContent(role = role, content = wrapByRole(role, text), text = text)
    }

    // -----------------------------------------------------------------------
    // REST rows → legacy DecryptedMessage
    // -----------------------------------------------------------------------

    /** Project one `MessageDto`/SSE row JSON into the legacy [DecryptedMessage]. */
    fun projectMessageRow(
        raw: JsonObject,
        ctx: CoreProjection.ProjectionContext = CoreProjection.ProjectionContext(),
    ): DecryptedMessage {
        val projected = projectMessageContent(raw["content"], raw.str("role"))
        val id = raw.nonEmpty("id") ?: raw.str("localId") ?: "message:${raw.num("seq") ?: 0}"
        val rawLocalId = raw.str("localId")
        val deliveryState = raw.str("deliveryState")
        val createdAt = raw.num("createdAt") ?: ctx.now
        val rowInvokedAt = raw.num("invokedAt")
        val taken = rowInvokedAt != null || deliveryState == "invoked"
        val handedOver = deliveryState == "dispatched" || deliveryState == "sent"
        val delivered = projected.role == "user" && (taken || handedOver)
        val localId = if (delivered && rawLocalId == id) null else rawLocalId
        val invokedAt = rowInvokedAt ?: if (delivered) createdAt else null
        val unresolved = !taken && deliveryState != null && deliveryState in UNRESOLVED_DELIVERY
        val deliveryPending = if (deliveryState == "dispatching") true else null
        return DecryptedMessage(
            id = id,
            seq = raw.num("seq"),
            localId = localId,
            content = projected.content,
            createdAt = createdAt,
            invokedAt = OptionalField.Present(invokedAt),
            deliveryState = if (unresolved) "indeterminate" else deliveryState,
            deliveryPending = deliveryPending,
            deliveryVerdict = if (unresolved) UNRESOLVED_DELIVERY[deliveryState] else null,
            deliveryVerifiedAt = null,
            contentRevision = null,
            rowHash = null,
            truncatedContent = null,
        )
    }

    /**
     * Project a page of REST rows: cancelled prompts are dropped (the old hub
     * deleted them; a cancelled row re-served would come back as a failed send
     * under every reload) and rows are stable-sorted by the legacy timeline
     * position (`createdAt`, then `seq`, then `id`).
     */
    fun projectMessages(
        rawRows: List<JsonObject>,
        ctx: CoreProjection.ProjectionContext = CoreProjection.ProjectionContext(),
    ): List<DecryptedMessage> {
        data class Keyed(
            val index: Int,
            val message: DecryptedMessage,
            val at: Long?,
            val seq: Long?,
        )

        val rows = rawRows.filter { it.str("deliveryState") != "cancelled" }
        val keyed = rows.mapIndexed { index, row ->
            Keyed(
                index = index,
                message = projectMessageRow(row, ctx),
                at = row.num("createdAt"),
                seq = row.num("seq"),
            )
        }
        val sorted = keyed.sortedWith { left, right ->
            val leftKeyed = left.at != null || left.seq != null
            val rightKeyed = right.at != null || right.seq != null
            when {
                !leftKeyed && !rightKeyed -> left.index - right.index
                leftKeyed && !rightKeyed -> -1
                !leftKeyed && rightKeyed -> 1
                left.at != null && right.at != null && left.at != right.at -> left.at.compareTo(right.at)
                left.seq != null && right.seq != null && left.seq != right.seq -> left.seq.compareTo(right.seq)
                left.at != null && right.at == null -> -1
                left.at == null && right.at != null -> 1
                left.message.id != right.message.id -> left.message.id.compareTo(right.message.id)
                else -> left.index - right.index
            }
        }
        return sorted.map { it.message }
    }

    // -----------------------------------------------------------------------
    // Core timeline messages (SessionView.messages) → legacy DecryptedMessage
    // -----------------------------------------------------------------------

    /** Project one core `TimelineMessage` (`{id, role, kind, text, seq, timestamp, streamId?, localId?}`). */
    fun projectCoreMessage(
        raw: JsonObject,
        ctx: CoreProjection.ProjectionContext = CoreProjection.ProjectionContext(),
    ): DecryptedMessage {
        val role = normalizeRole(raw.str("role"))
        val kind = raw.str("kind")
        val text = raw.str("text") ?: ""
        val streamId = raw.str("streamId")
        val localId = raw.str("localId")
        val id = raw.nonEmpty("id") ?: localId ?: streamId ?: "core-message:${raw.num("seq") ?: 0}"
        val content: JsonElement = when (role) {
            "user" -> userEnvelope(text, null)
            "system" -> systemEnvelope(text)
            else -> assistantEnvelope(text, streamId, reasoning = kind == "thinking")
        }
        return DecryptedMessage(
            id = id,
            seq = raw.num("seq"),
            localId = localId,
            content = content,
            createdAt = raw.num("timestamp") ?: ctx.now,
            invokedAt = OptionalField.Present(null),
            deliveryState = null,
            deliveryPending = null,
            deliveryVerdict = null,
            deliveryVerifiedAt = null,
            contentRevision = null,
            rowHash = null,
            truncatedContent = null,
        )
    }

    /** Project a core session view's timeline messages (`SessionView.messages`). */
    fun projectViewMessages(
        rawView: JsonObject?,
        ctx: CoreProjection.ProjectionContext = CoreProjection.ProjectionContext(),
    ): List<DecryptedMessage> {
        val view = CoreProjection.normalizeSessionView(rawView) ?: return emptyList()
        return view.messages.map { projectCoreMessage(it, ctx) }
    }
}