package app.berry.data.compat

import app.berry.data.core.CoreProjection
import app.berry.protocol.wire.Session
import app.berry.protocol.wire.SessionSummary
import app.berry.protocol.wire.sortSessionSummaries
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Shared route plumbing kept after `CompatRoutes.kt` was retired in
 * `2.2-W3-03` (its feature/hub-settings/voice/visibility/notice handlers moved
 * into `BerryApi`'s direct `/api/v1/...` calls): route/response constructors
 * and the shared session-list/conversation helpers the remaining session and
 * auxiliary compat routes still use.
 */
internal class CompatRoute(
    val method: String,
    val pattern: Regex,
    val name: String,
    val handler: suspend (CompatContext) -> CompatResponse,
)

internal fun okBody(body: JsonElement, status: Int = 200, headers: Map<String, String> = emptyMap()): CompatResponse =
    CompatResponse(status, body.toString(), headers)

internal fun okObject(obj: JsonObject = JsonObject(emptyMap()), headers: Map<String, String> = emptyMap()): CompatResponse =
    CompatResponse(200, obj.toString(), headers)

internal fun enc(value: String): String =
    java.net.URLEncoder.encode(value, "UTF-8").replace("+", "%20")

internal fun JsonObject.str(key: String): String? = text(key)

/** A legacy `{ok: true}` answer. */
internal fun okTrue(): CompatResponse = okObject(buildJsonObject { put("ok", true) })

internal fun encodeSession(session: Session): JsonElement =
    Json.encodeToJsonElement(Session.serializer(), session)

internal fun encodeSummary(summary: SessionSummary): JsonElement =
    Json.encodeToJsonElement(SessionSummary.serializer(), summary)

internal fun CompatContext.projectionContext(): CoreProjection.ProjectionContext =
    CoreProjection.ProjectionContext(now = host.now(), onlineMachineIds = host.cachedOnlineMachineIds())

// ---------------------------------------------------------------------------
// Shared fetches (facadeHelpers.ts twins)
// ---------------------------------------------------------------------------

internal suspend fun CompatContext.sessionDto(sessionId: String): JsonObject {
    host.cachedSessionDto(sessionId)?.let { return it }
    val raw = v1("GET", "/api/v1/sessions/${enc(sessionId)}")
    val dto = (raw as? JsonObject)?.obj("session")
        ?: throw notFound("session_not_found", "session not found")
    host.rememberSessionDto(sessionId, dto)
    return dto
}

internal suspend fun CompatContext.viewOf(sessionId: String): JsonObject? = parseObject(host.viewJson(sessionId))

internal suspend fun CompatContext.rememberSessionFrom(raw: JsonElement?) {
    val session = (raw as? JsonObject)?.obj("session") ?: return
    val id = session.text("id") ?: return
    host.rememberSessionDto(id, session)
}

internal suspend fun CompatContext.listMachines(): List<JsonObject> {
    val query = host.namespace()?.takeIf { it.isNotEmpty() }?.let { mapOf("namespace" to it) } ?: emptyMap()
    val raw = v1("GET", "/api/v1/machines", query) as? JsonObject
        ?: throw CompatException(502, "invalid_machines_response", "Invalid machines response")
    val machines = raw.objects("machines").map {
        CompatProjection.projectMachine(it, host.appVersion(), host.now())
    }
    host.rememberOnlineMachineIds(machines.filter { it.bool("active") == true }.mapNotNull { it.text("id") }.toSet())
    return machines
}

internal suspend fun CompatContext.listSummaries(limit: Int = 500): List<SessionSummary> {
    if (host.cachedOnlineMachineIds() == null) {
        runCatching { listMachines() }
    }
    val query = LinkedHashMap<String, String?>()
    query["limit"] = limit.toString()
    query["archived"] = "all"
    host.namespace()?.takeIf { it.isNotEmpty() }?.let { query["namespace"] = it }
    val raw = v1("GET", "/api/v1/sessions", query) as? JsonObject ?: JsonObject(emptyMap())
    val summaries = ArrayList<SessionSummary>()
    val now = host.now()
    for (item in raw.objects("sessions")) {
        val id = item.text("id") ?: continue
        host.rememberSessionDto(id, item)
        val view = viewOf(id)
        val ctx = CoreProjection.ProjectionContext(now = now, onlineMachineIds = host.cachedOnlineMachineIds())
        summaries.add(CoreProjection.projectSessionSummary(item, view, ctx))
    }
    return sortSessionSummaries(summaries)
}

/** The conversation's message rows, oldest first, from the hub's `/messages` in pages. */
internal suspend fun CompatContext.conversation(sessionId: String, max: Int = 5000): List<JsonObject> {
    val pageSize = 200
    var rows: List<JsonObject> = emptyList()
    var before: Long? = null
    while (true) {
        val query = LinkedHashMap<String, String?>()
        query["limit"] = pageSize.toString()
        before?.let { query["before"] = it.toString() }
        val raw = v1("GET", "/api/v1/sessions/${enc(sessionId)}/messages", query) as? JsonObject
        val page = raw?.objects("messages").orEmpty()
        if (page.isEmpty()) break
        rows = page + rows
        if (page.size < pageSize || rows.size >= max) break
        val firstSeq = page.first().long("seq")
        if (firstSeq == null || (before != null && firstSeq >= before)) break
        before = firstSeq
    }
    return if (rows.size > max) rows.subList(rows.size - max, rows.size) else rows
}
