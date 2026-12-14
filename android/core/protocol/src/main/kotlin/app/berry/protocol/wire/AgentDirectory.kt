package app.berry.protocol.wire

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.put

/** Unified model/effort/variant capability directory. */
@Serializable
data class AgentDirectory(
    val contract: Int,
    val scope: String,
    val id: String,
    val flavor: String,
    val section: String,
    val capabilities: AgentDirectoryCapabilities,
    val success: Boolean,
    val items: List<AgentDirectoryItem>,
    val meta: JsonObject,
    val hasItems: Boolean,
) {
    fun restore(): JsonObject = restoreAgentDirectory(this)
}

@Serializable
data class AgentDirectoryItem(val id: String, val label: String? = null, val extra: JsonObject)

@Serializable
data class AgentDirectoryCapabilities(
    val modelChange: Boolean,
    val effort: Boolean,
    val reasoningEffort: Boolean,
    val combinedEffort: Boolean,
    val steer: Boolean,
    val permissionModes: List<String>? = null,
    val active: Boolean? = null,
    val remote: Boolean? = null,
    val activeSteer: Boolean? = null,
    val label: String? = null,
)

@Serializable
data class AgentProfile(
    val contract: Int,
    val sessionId: String,
    val flavor: String,
    val capabilities: AgentDirectoryCapabilities,
)

private fun fields(flavor: String, section: String): Triple<String?, String, String> = when {
    section == "variants" -> Triple(null, "modelId", "name")
    section == "efforts" -> Triple("options", "value", "name")
    flavor == "codex" -> Triple("models", "id", "displayName")
    flavor == "claude" -> Triple("availableModels", "value", "displayName")
    else -> Triple("availableModels", "modelId", "name")
}

private fun envelope(text: String, flavor: String): JsonObject {
    val obj = requireNotNull(BerryJson.parseToJsonElement(text).objOrNull)
    require(obj["contract"].intOrNull == 1 && obj["flavor"].stringOrNull == flavor)
    val caps = requireNotNull(obj["capabilities"].objOrNull)
    for (key in listOf("modelChange", "effort", "reasoningEffort", "combinedEffort", "steer")) {
        require(caps[key].boolOrNull != null)
    }
    for (key in listOf("active", "remote", "activeSteer")) require(key !in caps || caps[key].boolOrNull != null)
    return obj
}

fun decodeAgentProfile(text: String, sessionId: String, flavor: String): AgentProfile {
    val obj = envelope(text, flavor)
    require(sessionId.isNotEmpty() && obj["sessionId"].stringOrNull == sessionId)
    return BerryJson.decodeFromJsonElement(obj)
}

fun decodeAgentDirectory(text: String, scope: String, id: String, flavor: String, section: String): AgentDirectory {
    val obj = envelope(text, flavor)
    require(id.isNotEmpty() && obj["id"].stringOrNull == id)
    require(scope in setOf("session", "machine") && obj["scope"].stringOrNull == scope)
    require(section in setOf("models", "efforts", "variants") && obj["section"].stringOrNull == section)
    require(obj["success"].boolOrNull != null && obj["hasItems"].boolOrNull != null)
    val (list, value, name) = fields(flavor, section)
    val meta = requireNotNull(obj["meta"].objOrNull)
    require("success" !in meta && (list == null || list !in meta))
    val rows = requireNotNull(obj["items"].arrayOrNull)
    val present = obj["hasItems"].boolOrNull == true
    require(present || rows.isEmpty())
    if (section == "efforts") require(scope == "session")
    if (section == "variants") {
        require(!present && flavor == "opencode" && scope == "machine")
        if ("variants" in meta) require(meta["variants"].objOrNull?.values?.all { variant ->
            variant.arrayOrNull?.all { it.stringOrNull != null } == true
        } == true)
    }
    for (row in rows) {
        val item = requireNotNull(row.objOrNull)
        require(!item["id"].stringOrNull.isNullOrEmpty() && ("label" !in item || item["label"].stringOrNull != null))
        val extra = requireNotNull(item["extra"].objOrNull)
        require(value !in extra && name !in extra && ("available" !in extra || extra["available"].boolOrNull != null))
        if (section == "models" && flavor == "pi") require(extra["provider"].stringOrNull != null)
    }
    return BerryJson.decodeFromJsonElement(obj)
}

/** Preserve absent vs empty catalogs, opaque IDs, duplicates and provider metadata. */
fun restoreAgentDirectory(directory: AgentDirectory): JsonObject = buildJsonObject {
    val (list, value, name) = fields(directory.flavor, directory.section)
    directory.meta.forEach { (key, data) -> put(key, data) }
    put("success", directory.success)
    if (list != null && directory.hasItems) put(list, buildJsonArray {
        for (row in directory.items) add(buildJsonObject {
            row.extra.forEach { (key, data) -> put(key, data) }
            put(value, row.id)
            row.label?.let { put(name, it) }
        })
    })
}
