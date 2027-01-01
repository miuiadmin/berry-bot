package app.berry.data.core

import app.berry.data.api.MessagesApi
import app.berry.data.api.MessagesQuery
import app.berry.protocol.wire.DecryptedMessage
import app.berry.protocol.wire.DeleteMessageRequest
import app.berry.protocol.wire.DeleteMessageResponse
import app.berry.protocol.wire.InvokedLocalMessage
import app.berry.protocol.wire.MessageContextPage
import app.berry.protocol.wire.MessageContextResponse
import app.berry.protocol.wire.MessagesPage
import app.berry.protocol.wire.MessagesResponse
import app.berry.protocol.wire.QueuedStateResponse
import app.berry.protocol.wire.SessionContentMatch
import app.berry.protocol.wire.SessionContentMatchesResponse
import app.berry.uniffi.CoreMessagesSource
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

/**
 * Core-backed [MessagesApi] (Berry 2.2 `2.2-W3-03`): the window store's REST
 * seam over the Rust hub's `/api/v1` message endpoints, translating the v1
 * `MessageDto` rows ([CoreMessageProjection.projectMessages]) into the legacy
 * `MessagesResponse` / `MessageContextResponse` / `QueuedStateResponse`
 * shapes the store consumes.
 *
 * - `GET /api/v1/sessions/{id}/messages?order=position[&before=&beforeAt=]
 *   [&after=&afterAt=][&until=&untilAt=]` — position-ordered pages: `Latest`
 *   / `Manifest` / `ByIds` read the newest page (the v1 hub has no row-hash
 *   manifest; an older-hub full page is what the store accepts as fallback),
 *   `Before` pages older rows, `After` catches up; an `After` whose epoch
 *   moved returns a `latest` page with `reset = true`.
 * - `GET /api/v1/sessions/{id}/messages/{id}/context` → the bounded context
 *   window; a missing message (`message_not_found`) is `null`.
 * - `POST /api/v1/sessions/{id}/messages/states` → queued-state verdicts by
 *   client message id.
 * - `DELETE /api/v1/sessions/{id}/messages/{id}` → `MessageDeleteResponse`;
 *   a dry run counts what the delete would expand to (same-seq / same-localId
 *   rows, the hub's `projection_group` rule) without deleting.
 * - `GET /api/v1/sessions/{id}/messages/search` → per-session matches.
 */
class CoreMessagesApi(
    private val source: CoreMessagesSource,
    private val epochOf: suspend (String) -> Long,
    private val now: () -> Long = System::currentTimeMillis,
    private val contextWindow: Int = 25,
) : MessagesApi {
    override suspend fun getMessages(sessionId: String, query: MessagesQuery): MessagesResponse {
        val ctx = CoreProjection.ProjectionContext(now = now())
        return when (query) {
            is MessagesQuery.Latest -> latestPage(sessionId, query.limit, ctx)
            // No row-hash manifest on v1: answer the full latest page (the
            // older-hub fallback the store accepts when rowHashes is null).
            is MessagesQuery.Manifest -> latestPage(sessionId, query.limit, ctx)
            is MessagesQuery.ByIds -> latestPage(sessionId, query.limit, ctx)
            is MessagesQuery.Before -> beforePage(sessionId, query, ctx)
            is MessagesQuery.After -> afterPage(sessionId, query, ctx)
        }
    }

    override suspend fun getQueuedState(sessionId: String, localIds: List<String>): QueuedStateResponse {
        if (localIds.isEmpty()) return QueuedStateResponse(emptyList(), emptyList())
        val localIdsJson = buildJsonArray { localIds.forEach { add(JsonPrimitive(it)) } }.toString()
        val raw = parseObject(source.messageStatesJson(sessionId, localIdsJson))
        val queued = ArrayList<String>()
        val indeterminate = ArrayList<String>()
        val dispatching = ArrayList<String>()
        val invoked = ArrayList<InvokedLocalMessage>()
        val cancelled = ArrayList<String>()
        raw.objects("states").forEach { state ->
            val localId = state.str("localId")?.takeIf { it.isNotEmpty() } ?: return@forEach
            val invokedAt = state.num("invokedAt")
            if (invokedAt != null) {
                invoked.add(InvokedLocalMessage(localId = localId, invokedAt = invokedAt))
                return@forEach
            }
            when (state.str("deliveryState")) {
                "queued" -> queued.add(localId)
                "dispatching" -> {
                    dispatching.add(localId)
                    indeterminate.add(localId)
                }
                "indeterminate", "unverified", "absent", "lost" -> indeterminate.add(localId)
                "cancelled" -> cancelled.add(localId)
                // sent / dispatched / invoked / failed: the row is settled or
                // already shown as handed over — nothing to mark.
                else -> Unit
            }
        }
        return QueuedStateResponse(
            queuedLocalIds = queued,
            invokedLocalMessages = invoked,
            indeterminateLocalIds = indeterminate,
            dispatchingLocalIds = dispatching,
            cancelledBeforeArrivalLocalIds = cancelled,
        )
    }

    override suspend fun getMessageContext(sessionId: String, messageId: String): MessageContextResponse? {
        val text = try {
            source.messageContextJson(sessionId, messageId, contextWindow, contextWindow)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Exception) {
            if (isNotFound(error)) return null
            throw error
        }
        val raw = parseObject(text)
        val ctx = CoreProjection.ProjectionContext(now = now())
        val rows = raw.objects("messages")
        val messages = CoreMessageProjection.projectMessages(rows, ctx)
        val epoch = epochOf(sessionId)
        val first = messages.firstOrNull()
        val last = messages.lastOrNull()
        val page = MessageContextPage(
            epoch = epoch,
            nextBeforeSeq = first?.seq,
            nextBeforeAt = first?.createdAt,
            snapshotHeadSeq = last?.seq,
            snapshotHeadAt = last?.createdAt,
            hasMore = messages.size >= contextWindow * 2 + 1,
        )
        return MessageContextResponse(
            messages = messages,
            targetMessageId = raw.str("targetMessageId") ?: messageId,
            page = page,
        )
    }

    override suspend fun searchSessionContentMatches(
        sessionId: String,
        query: String,
        limit: Int,
    ): SessionContentMatchesResponse {
        val raw = parseObject(source.searchSessionMessagesJson(sessionId, query, limit.toUInt()))
        val matches = raw.objects("messages").mapNotNull { hit ->
            val messageId = hit.str("messageId")?.takeIf { it.isNotEmpty() } ?: return@mapNotNull null
            val snippet = hit.str("snippet") ?: ""
            val role = hit.str("role")?.lowercase()?.takeIf { it == "user" || it == "assistant" } ?: "assistant"
            SessionContentMatch(
                messageId = messageId,
                role = role,
                seq = hit.num("seq") ?: 0,
                createdAt = hit.num("createdAt") ?: 0,
                snippet = snippet,
                truncated = snippet.length >= 200 || snippet.endsWith("…") || snippet.endsWith("..."),
            )
        }
        return SessionContentMatchesResponse(
            matches = matches,
            total = matches.size,
            hasPotentiallyIncompleteResults = matches.size >= limit,
        )
    }

    override suspend fun deleteMessage(
        sessionId: String,
        messageId: String,
        request: DeleteMessageRequest,
    ): DeleteMessageResponse {
        val epoch = epochOf(sessionId)
        if (request.dryRun == true) {
            val preview = previewDelete(sessionId, messageId)
            return DeleteMessageResponse(
                ok = true,
                deletedMessageIds = preview,
                deletedCount = preview.size,
                epoch = epoch,
                expandedReason = if (preview.size > 1) "projection_group" else null,
            )
        }
        val raw = parseObject(source.deleteMessageJson(sessionId, messageId))
        val ids = raw.array("deletedMessageIds")
            ?.mapNotNull { (it as? JsonPrimitive)?.takeIf { primitive -> primitive.isString }?.content }
            ?: emptyList()
        val count = raw.num("deletedCount")?.toInt() ?: ids.size
        return DeleteMessageResponse(
            ok = true,
            deletedMessageIds = ids,
            deletedCount = count,
            epoch = epoch,
            expandedReason = raw.str("expandedReason"),
        )
    }

    // -----------------------------------------------------------------------
    // Page building
    // -----------------------------------------------------------------------

    private suspend fun latestPage(
        sessionId: String,
        limit: Int,
        ctx: CoreProjection.ProjectionContext,
    ): MessagesResponse {
        val epoch = epochOf(sessionId)
        val query = buildJsonObject {
            put("limit", limit)
            put("order", "position")
        }
        val rows = fetchRows(sessionId, query, ctx)
        val first = rows.firstOrNull()
        val last = rows.lastOrNull()
        val page = MessagesPage(
            direction = "latest",
            limit = limit,
            epoch = epoch,
            reset = false,
            nextBeforeSeq = first?.row?.num("seq"),
            nextBeforeAt = first?.row?.num("createdAt"),
            nextAfterSeq = null,
            nextAfterAt = null,
            snapshotHeadSeq = last?.row?.num("seq"),
            snapshotHeadAt = last?.row?.num("createdAt"),
            hasMore = rows.size >= limit,
        )
        return MessagesResponse(messages = rows.map { it.message }, page = page)
    }

    private suspend fun beforePage(
        sessionId: String,
        query: MessagesQuery.Before,
        ctx: CoreProjection.ProjectionContext,
    ): MessagesResponse {
        val epoch = epochOf(sessionId)
        val body = buildJsonObject {
            put("limit", query.limit)
            put("order", "position")
            put("before", query.beforeSeq)
            put("beforeAt", query.beforeAt)
        }
        val rows = fetchRows(sessionId, body, ctx)
        val first = rows.firstOrNull()
        val page = MessagesPage(
            direction = "before",
            limit = query.limit,
            epoch = epoch,
            reset = false,
            nextBeforeSeq = first?.row?.num("seq"),
            nextBeforeAt = first?.row?.num("createdAt"),
            snapshotHeadSeq = null,
            snapshotHeadAt = null,
            hasMore = rows.size >= query.limit,
        )
        return MessagesResponse(messages = rows.map { it.message }, page = page)
    }

    private suspend fun afterPage(
        sessionId: String,
        query: MessagesQuery.After,
        ctx: CoreProjection.ProjectionContext,
    ): MessagesResponse {
        val epoch = epochOf(sessionId)
        if (epoch != query.epoch) {
            // The epoch moved: the window must reset to the latest page.
            val latest = latestPage(sessionId, query.limit, ctx)
            return MessagesResponse(
                messages = latest.messages,
                page = latest.page.copy(reset = true, epoch = epoch),
            )
        }
        val body = buildJsonObject {
            put("limit", query.limit)
            put("order", "position")
            put("after", query.afterSeq)
            put("afterAt", query.afterAt)
            if (query.untilSeq != null && query.untilAt != null) {
                put("until", query.untilSeq)
                put("untilAt", query.untilAt)
            }
        }
        val rows = fetchRows(sessionId, body, ctx)
        val first = rows.firstOrNull()
        val last = rows.lastOrNull()
        val page = MessagesPage(
            direction = "after",
            limit = query.limit,
            epoch = epoch,
            reset = false,
            nextBeforeSeq = first?.row?.num("seq"),
            nextBeforeAt = first?.row?.num("createdAt"),
            nextAfterSeq = last?.row?.num("seq"),
            nextAfterAt = last?.row?.num("createdAt"),
            snapshotHeadSeq = last?.row?.num("seq"),
            snapshotHeadAt = last?.row?.num("createdAt"),
            hasMore = rows.size >= query.limit,
        )
        return MessagesResponse(messages = rows.map { it.message }, page = page)
    }

    private data class Row(val row: JsonObject, val message: DecryptedMessage)

    private suspend fun fetchRows(
        sessionId: String,
        query: JsonObject,
        ctx: CoreProjection.ProjectionContext,
    ): List<Row> {
        val raw = parseObject(source.listMessagesJson(sessionId, query.toString()))
        val rows = raw.objects("messages")
        val projected = CoreMessageProjection.projectMessages(rows, ctx)
        // projectMessages sorts by position; keep the matching raw row per
        // projected id so the page cursors read the same rows in the same order.
        val rawById = rows.associateBy { it.str("id") ?: it.str("localId") ?: "" }
        return projected.mapNotNull { message ->
            val raw = rawById[message.id] ?: return@mapNotNull null
            Row(raw, message)
        }.sortedWith(compareBy<Row>({ it.row.num("createdAt") }, { it.row.num("seq") }, { it.message.id }))
    }

    // -----------------------------------------------------------------------
    // Dry-run delete preview (hub `projection_group` rule)
    // -----------------------------------------------------------------------

    private suspend fun previewDelete(sessionId: String, messageId: String): List<String> {
        val target = try {
            parseObject(source.messageContextJson(sessionId, messageId, 0, 0))
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Exception) {
            if (isNotFound(error)) return emptyList()
            throw error
        }
        val targetSeq = target.num("targetSeq")
        val targetRow = target.objects("messages").firstOrNull { it.str("id") == messageId }
        val localId = targetRow?.str("localId")?.takeIf { it.isNotBlank() }
        val ids = LinkedHashSet<String>()
        ids.add(messageId)
        if (targetSeq != null) {
            // Rows sharing the seq (or the local id) are what the delete takes.
            val near = buildJsonObject {
                put("limit", 50)
                put("after", targetSeq - 1)
            }
            val rows = parseObject(source.listMessagesJson(sessionId, near.toString())).objects("messages")
            rows.filter { row ->
                row.num("seq") == targetSeq || (localId != null && row.str("localId") == localId)
            }.forEach { row -> row.str("id")?.let(ids::add) }
        }
        return ids.toList()
    }

    // -----------------------------------------------------------------------
    // JSON helpers
    // -----------------------------------------------------------------------

    private fun parseObject(raw: String): JsonObject =
        Json.parseToJsonElement(raw) as? JsonObject
            ?: throw IllegalStateException("expected a JSON object from the hub")

    private fun isNotFound(error: Throwable): Boolean {
        var current: Throwable? = error
        val visited = HashSet<Throwable>()
        while (current != null && visited.add(current)) {
            val text = current.message.orEmpty()
            if (text.contains("message_not_found") || text.contains("not found") || text.contains("404")) return true
            current = current.cause
        }
        return false
    }

    private fun JsonObject.str(key: String): String? =
        (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content

    private fun JsonObject.num(key: String): Long? = (this[key] as? JsonPrimitive)?.let { primitive ->
        if (primitive.isString) return@let null
        primitive.longOrNull ?: primitive.content.toDoubleOrNull()?.let { d ->
            if (d.isFinite() && d == kotlin.math.floor(d) && kotlin.math.abs(d) < 9.0e18) d.toLong() else null
        }
    }

    private fun JsonObject.array(key: String): JsonArray? = this[key] as? JsonArray

    private fun JsonObject.objects(key: String): List<JsonObject> =
        (this[key] as? JsonArray)?.mapNotNull { it as? JsonObject } ?: emptyList()

}