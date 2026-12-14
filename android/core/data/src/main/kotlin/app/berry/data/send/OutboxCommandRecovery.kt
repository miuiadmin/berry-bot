package app.berry.data.send

import app.berry.data.api.ChatSessionApi
import app.berry.protocol.wire.sessionCommandId
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.serialization.json.JsonPrimitive

/** Cold-start recovery is read-only, even if discovery has not run yet. */
enum class RecoveredCommand { Accepted, Cancelled, Rejected, Unresolved }

suspend fun ChatSessionApi.resolveOutboxedCommand(entry: OutboxedSend): RecoveredCommand {
    val input = entry.input
    if (!entry.commandAttempt || entry.attemptedAt == null || input.localId.isBlank()) return RecoveredCommand.Unresolved
    val key = sessionCommandId(input.localId)
    val receipt = try {
        readOutboxReceipt(input.sessionId, key)
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: Exception) {
        null
    }
    currentCoroutineContext().ensureActive()
    if (receipt == null || receipt.kind != "send" || receipt.sessionId != input.sessionId ||
        receipt.commandId != key) return RecoveredCommand.Unresolved
    if (receipt.state == "failed" && receipt.result == null && receipt.status in setOf(400, 409) &&
        receipt.error != null) return RecoveredCommand.Rejected
    if (receipt.state != "completed" || receipt.result?.get("ok") != JsonPrimitive(true)) return RecoveredCommand.Unresolved
    return if (receipt.result?.get("cancelledBeforeArrival") == JsonPrimitive(true)) RecoveredCommand.Cancelled
    else RecoveredCommand.Accepted
}
