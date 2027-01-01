package app.berry.data.compat

import app.berry.data.core.CoreMessageProjection
import app.berry.data.core.CoreProjection
import app.berry.protocol.catalog.AgentFlavor
import app.berry.protocol.wire.Session
import app.berry.protocol.wire.SessionSummary
import app.berry.protocol.wire.SyncEvent
import app.berry.protocol.wire.sortSessionSummaries
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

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

// ---------------------------------------------------------------------------
// Settings & features routes (routes-settings.ts / facadeHelpers.ts twins)
// ---------------------------------------------------------------------------

internal val featureRoutes: List<CompatRoute> = listOf(
    CompatRoute("GET", Regex("^/api/features$"), "getFeatures") { ctx ->
        val raw = runCatching { ctx.v1("GET", "/api/v1/features") as? JsonObject }.getOrNull()
        okObject(CompatProjection.projectFeatures(raw))
    },
    CompatRoute("PATCH", Regex("^/api/features$"), "patchFeatures") { ctx ->
        // The Rust hub has no PATCH /features; answer the current projection.
        val raw = runCatching { ctx.v1("GET", "/api/v1/features") as? JsonObject }.getOrNull()
        okObject(CompatProjection.projectFeatures(raw))
    },
    CompatRoute("GET", Regex("^/api/hub-settings$"), "getHubSettings") { ctx ->
        val overlay = ctx.host.hubSettingsOverlay()
        try {
            val hub = ctx.v1("GET", "/api/v1/hub/settings") as? JsonObject
            overlay.applyHub(hub)
        } catch (error: CompatException) {
            if (error.status == 401 || error.status == 0) throw error
        }
        okObject(overlay.project())
    },
    CompatRoute("PUT", Regex("^/api/hub-settings$"), "updateHubSettings") { ctx ->
        val body = ctx.bodyObject()
        val overlay = ctx.host.hubSettingsOverlay()
        val (changed, hubPatch) = overlay.applyPut(body)
        if (!changed) throw badRequest("invalid_request", "At least one hub setting field is required")
        if (hubPatch.isNotEmpty()) {
            ctx.v1("PUT", "/api/v1/hub/settings", body = hubPatch)
        }
        okObject(overlay.project())
    },
    CompatRoute("GET", Regex("^/api/agent-model-config$"), "getAgentModelConfig") {
        okObject(buildJsonObject { put("machines", JsonArray(emptyList())) })
    },
    CompatRoute("GET", Regex("^/api/voice/backend$"), "getVoiceBackend") {
        okObject(
            buildJsonObject {
                put("backend", JsonNull)
                put("backends", JsonArray(emptyList()))
            },
        )
    },
    CompatRoute("POST", Regex("^/api/visibility$"), "setVisibility") { ctx ->
        val body = ctx.bodyObject()
        ctx.host.setVisibility(body.text("visibility") == "visible")
        okTrue()
    },
    CompatRoute("POST", Regex("^/api/notices/([^/]+)/ack$"), "ackNotice") { ctx ->
        val noticeId = ctx.param(2)
        val raw = ctx.v1("POST", "/api/v1/notices/${enc(noticeId)}/ack")
        ctx.rememberSessionFrom(null)
        okBody(raw)
    },
)

/** One overlay per host (a graph/pairing's lifetime). */
private val overlays = java.util.WeakHashMap<CompatHost, CompatProjection.HubSettingsOverlay>()

internal fun CompatHost.hubSettingsOverlay(): CompatProjection.HubSettingsOverlay =
    synchronized(overlays) { overlays.getOrPut(this) { CompatProjection.HubSettingsOverlay() } }