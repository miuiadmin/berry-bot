package app.berry.data.compat

import app.berry.protocol.wire.SyncEvent
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

/** Timeout class for a bridged v1 call (the legacy client's own graded budgets). */
enum class CompatTimeout { DEFAULT, MODEL_SWITCH, ARCHIVE, FORK_CONFIRM, EXEMPT }

/**
 * The bridge error a compat route raises: shaped into the legacy hub's error
 * body (`{code, error, message}`) so the existing `ApiError` parsing and the
 * screens' error copy keep working.
 */
class CompatException(
    val status: Int,
    val code: String,
    override val message: String,
    /** Extra fields merged into the legacy error body (never `code`/`error`/`message`). */
    val details: Map<String, JsonElement> = emptyMap(),
) : Exception(message)

fun badRequest(code: String, message: String): CompatException = CompatException(400, code, message)
fun notFound(code: String, message: String): CompatException = CompatException(404, code, message)
fun conflict(code: String, message: String): CompatException = CompatException(409, code, message)

/**
 * What the `:app` assembly (`HubGraph`) hands the compat layer: the core
 * client's session-view read, the `CoreHubStream` synthetic-event publisher,
 * visibility, namespace identity and the app version label. Everything has a
 * safe default, so a host without a core client (tests) still bridges REST.
 */
class CoreCompatCallbacks(
    val viewJson: suspend (String) -> String? = { null },
    val publish: (String, SyncEvent) -> Unit = { _, _ -> },
    val setVisibility: (Boolean) -> Unit = {},
    val namespace: () -> String? = { null },
    val appVersion: () -> String = { "" },
)

internal class CompatHostState {
    @Volatile
    var callbacks: CoreCompatCallbacks? = null
}

/** A legacy route's answer. */
class CompatResponse(
    val status: Int = 200,
    val body: String,
    val headers: Map<String, String> = emptyMap(),
)

/**
 * What the compat router needs from its host (`BerryApi` in production):
 * authenticated v1 REST calls (through the same OkHttp client the legacy
 * calls use, so the auth interceptor and silent re-auth apply), the core's
 * session view when one exists, synthetic event publishing into
 * `CoreHubStream`, and a small amount of per-hub cache the route handlers
 * share.
 */
interface CompatHost {
    suspend fun v1(
        method: String,
        path: String,
        query: Map<String, String?> = emptyMap(),
        body: String? = null,
        tier: CompatTimeout = CompatTimeout.DEFAULT,
    ): String

    /** The core state machine's session view JSON (null when the session is not loaded). */
    suspend fun viewJson(sessionId: String): String?

    /** Publish a synthetic legacy event to the session's core stream pipe. */
    fun publish(sessionId: String, event: SyncEvent)

    /** Tell the core client about foreground visibility (`client.visibility`). */
    fun setVisibility(visible: Boolean)

    fun now(): Long

    /** The caller's namespace when known (from the opaque token claims / `/auth/me`). */
    fun namespace(): String?

    /** App version label for machine metadata projection (blank allowed). */
    fun appVersion(): String

    fun cachedOnlineMachineIds(): Set<String>?

    fun rememberOnlineMachineIds(ids: Set<String>?)

    fun rememberSessionDto(sessionId: String, dto: JsonObject)

    fun cachedSessionDto(sessionId: String): JsonObject?
}

/**
 * Who gets a bridged call: parsed path/query/body plus the v1 call helpers.
 * Mirrors web `RouteContext` (`web/src/core-bridge/routes-helpers.ts`).
 */
class CompatContext(
    val host: CompatHost,
    val method: String,
    /** Decoded path segments after the leading slash, e.g. `api/sessions/s1/messages`. */
    val segments: List<String>,
    val query: Map<String, String>,
    val bodyText: String?,
) {
    val path: String = "/" + segments.joinToString("/")

    fun param(index: Int): String = segments.getOrElse(index) { "" }

    fun queryParam(name: String): String? = query[name]

    /** Parse the request body as a JSON object (legacy `parseBodyObject`). */
    fun bodyObject(): JsonObject {
        val raw = bodyText
        if (raw.isNullOrEmpty()) return JsonObject(emptyMap())
        val parsed = runCatching { Json.parseToJsonElement(raw) }.getOrNull()
            ?: throw badRequest("invalid_json", "Invalid JSON body")
        if (parsed is JsonNull) return JsonObject(emptyMap())
        return parsed as? JsonObject ?: throw badRequest("invalid_json", "Request body must be a JSON object")
    }

    /** Same as [bodyObject] but tolerant (search routes). */
    fun bodyObjectOrEmpty(): JsonObject = runCatching { bodyObject() }.getOrDefault(JsonObject(emptyMap()))

    suspend fun v1(
        method: String,
        path: String,
        query: Map<String, String?> = emptyMap(),
        body: JsonElement? = null,
        tier: CompatTimeout = CompatTimeout.DEFAULT,
    ): JsonElement {
        val text = try {
            host.v1(method, path, query, body?.let { encodeBody(it) }, tier)
        } catch (error: app.berry.data.api.ApiError) {
            throw bridgeError(error)
        }
        if (text.isBlank()) return JsonObject(emptyMap())
        return runCatching { Json.parseToJsonElement(text) }.getOrNull() ?: JsonObject(emptyMap())
    }

    suspend fun v1Raw(
        method: String,
        path: String,
        query: Map<String, String?> = emptyMap(),
        body: JsonElement? = null,
        tier: CompatTimeout = CompatTimeout.DEFAULT,
    ): String = try {
        host.v1(method, path, query, body?.let { encodeBody(it) }, tier)
    } catch (error: app.berry.data.api.ApiError) {
        throw bridgeError(error)
    }

    private fun encodeBody(body: JsonElement): String = body.toString()

    private fun bridgeError(error: app.berry.data.api.ApiError): CompatException {
        val raw = error.body
        val parsed = raw?.let { runCatching { Json.parseToJsonElement(it) as? JsonObject }.getOrNull() }
        val inner = parsed?.get("error") as? JsonObject
        val code = error.code
            ?: inner?.text("code")
            ?: parsed?.text("code")
            ?: "hub_error"
        val message = inner?.text("message")
            ?: parsed?.text("message")
            ?: error.message?.replaceFirst(Regex("^HTTP \\d+[^:]*:?\\s*"), "")?.takeIf { it.isNotBlank() }
            ?: code
        return CompatException(error.status, code, message)
    }
}

/** Encode the legacy error body (`toLegacyErrorBody` in web transport.ts). */
fun legacyErrorBody(error: CompatException): String {
    val payload = buildJsonObject {
        put("code", error.code)
        put("error", error.message)
        put("message", error.message)
        error.details.forEach { (key, value) ->
            if (key != "code" && key != "error" && key != "message") put(key, value)
        }
    }
    return payload.toString()
}

// ---------------------------------------------------------------------------
// JSON helpers (tolerant reads, like the web reference's asString/asFiniteNumber)
// ---------------------------------------------------------------------------

fun JsonObject.text(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content

fun JsonObject.nonEmpty(key: String): String? = text(key)?.takeIf { it.isNotEmpty() }

fun JsonObject.long(key: String): Long? = (this[key] as? JsonPrimitive)?.longOrNull

fun JsonObject.int(key: String): Int? = long(key)?.toInt()

fun JsonObject.bool(key: String): Boolean? = (this[key] as? JsonPrimitive)?.booleanOrNull

fun JsonObject.obj(key: String): JsonObject? = this[key] as? JsonObject

fun JsonObject.array(key: String): JsonArray? = this[key] as? JsonArray

fun JsonObject.objects(key: String): List<JsonObject> =
    (this[key] as? JsonArray)?.mapNotNull { it as? JsonObject }.orEmpty()

fun JsonObject.stringList(key: String): List<String> =
    (this[key] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.contentOrNull }.orEmpty()

fun asString(element: JsonElement?): String? =
    (element as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

fun asNonEmpty(element: JsonElement?): String? = asString(element)?.takeIf { it.isNotEmpty() }

fun asLong(element: JsonElement?): Long? = (element as? JsonPrimitive)?.longOrNull

fun asBool(element: JsonElement?): Boolean? = (element as? JsonPrimitive)?.booleanOrNull

fun asObject(element: JsonElement?): JsonObject? = element as? JsonObject

fun parseObject(raw: String?): JsonObject? =
    raw?.let { runCatching { Json.parseToJsonElement(it) as? JsonObject }.getOrNull() }

/** FNV-1a 32-bit hex pair (`hashString` in web facadeRoutes.ts) for row hashes. */
fun hashString(input: String): String {
    var h1: Int = 0x811c9dc5.toInt()
    var h2: Int = 0x01000193
    for (ch in input) {
        val code = ch.code
        h1 = (h1 xor code) * 0x01000193
        h2 = (h2 + code) * 0x85ebca6b.toInt()
    }
    return "%08x%08x".format(h1, h2)
}