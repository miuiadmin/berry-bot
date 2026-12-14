package app.berry.protocol.wire

import kotlinx.serialization.Serializable

@Serializable
data class TimelineTailQuery(
    val contract: Int,
    val intent: Intent,
    val projection: String,
    val base: String? = null,
) {
    @Serializable
    data class Intent(val kind: String, val limit: Int)
}

/** Keep extra fields required here, without changing decoding of legacy MessagesResponse. */
@Serializable
data class TimelineTailResponse(
    val contract: Int,
    val sessionId: String,
    val projection: String,
    val result: String,
    val base: String? = null,
    val next: String,
    val page: MessagesPage,
    val messages: List<DecryptedMessage>,
)
