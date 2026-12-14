package app.berry.protocol.wire

import java.security.MessageDigest
import java.util.UUID
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

private val commandIdPattern = Regex("[A-Za-z0-9_-]{16,128}")

fun requireSessionCommandId(commandId: String) {
    require(commandIdPattern.matches(commandId)) { "Invalid session command ID" }
}

/** Only sends with a local ID share an identity across submissions. */
@OptIn(ExperimentalStdlibApi::class)
fun sessionCommandId(sendLocalId: String? = null): String =
    if (sendLocalId == null) UUID.randomUUID().toString()
    else MessageDigest.getInstance("SHA-256").digest("send:$sendLocalId".toByteArray(Charsets.UTF_8)).toHexString()

@Serializable
data class SessionCommandRequest(
    val commandId: String,
    val kind: String,
    val payload: JsonObject,
    val contract: Int,
)

/** POST and GET share an envelope. Never interpret an unrelated receipt as a successful write. */
@Serializable
data class SessionCommandReceipt(
    val contract: JsonElement,
    val sessionId: String,
    val commandId: String,
    val kind: String,
    val state: String,
    val result: JsonObject? = null,
    val status: Int? = null,
    val error: JsonObject? = null,
) {
    init {
        require(contract == JsonPrimitive(1))
        requireSessionCommandId(commandId)
        require(kind in setOf("send", "cancel", "retry", "steer", "deliver-now", "model"))
        when (state) {
            "completed" -> {
                requireNotNull(result)
                if (kind == "send" || kind == "model") {
                    require(result["ok"] == JsonPrimitive(true))
                    require("cancelledBeforeArrival" !in result || result["cancelledBeforeArrival"] == JsonPrimitive(true))
                } else {
                    val status = result["status"].stringOrNull
                    val local = result["localId"]
                    require(when (status) {
                        "invoked" -> result["message"] is JsonObject && result["message"].objOrNull?.get("id").stringOrNull != null
                        "cancelled" -> kind == "cancel" && (local == JsonNull || local.stringOrNull != null)
                        "already-queued" -> kind == "retry" && (local == JsonNull || local.stringOrNull != null)
                        "failed" -> kind == "steer" && result["error"].stringOrNull != null && (local == JsonNull || local.stringOrNull != null)
                        "not-found" -> kind == "deliver-now" || kind == "retry"
                        "busy" -> (kind == "cancel" || kind == "deliver-now") && local.stringOrNull != null
                        "unavailable", "scheduled", "delivered" -> kind == "deliver-now" && local.stringOrNull != null
                        "retried", "retry-unavailable" -> kind == "retry" && local.stringOrNull != null
                        "steered" -> kind == "steer" && local.stringOrNull != null
                        else -> false
                    })
                }
            }
            "failed" -> require(status != null && status in 400..599 && error != null)
            "pending", "unknown" -> Unit
            else -> throw IllegalArgumentException("Invalid command state")
        }
    }
}
