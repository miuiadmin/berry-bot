package app.berry.protocol.wire

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonClassDiscriminator

/**
 * Batched timeline reads v1 (`shared/src/timeline.ts`, second batch):
 * `timelineRange` (range reads of `POST /api/sessions/:id/timeline/query`),
 * `previewBatch` (`POST /api/sessions/previews`) and `changeCheck`
 * (`POST /api/sync/check`). Independent `/health` capability numbers gate
 * each surface; the version is independent of `API_VERSION`.
 */
const val TIMELINE_RANGE_VERSION = 1

/** Upper bound of a range intent's `limit` (`MESSAGES_PAGE_MAX`). */
const val TIMELINE_RANGE_LIMIT_MAX = 200

/** Max length of an `around` intent's `messageId` (shared `id.max(1024)`). */
const val TIMELINE_MESSAGE_ID_MAX = 1024

/** Max items of one preview/sync batch (`TIMELINE_BATCH_MAX`). */
const val TIMELINE_BATCH_MAX = 8

/** The two range projections (web `TIMELINE_PROJECTION`); `around` accepts only [TIMELINE_PROJECTION_FULL]. */
const val TIMELINE_PROJECTION_FULL = "messages.v1"
const val TIMELINE_PROJECTION_PREVIEW = "messages.preview.v1"

/** Fixed width of a preview page (`PREVIEW_PAGE_SIZE`): first-paint only, never a full read. */
const val PREVIEW_PAGE_SIZE = 20

/** Per-item cap of a preview batch's `changed` payload (`PREVIEW_ITEM_BYTES`). */
const val PREVIEW_ITEM_MAX_BYTES = 32 * 1024

/** Whole-batch cap (`PREVIEW_BATCH_BYTES`) and the floor of the optional `maxBytes`. */
const val PREVIEW_BATCH_MAX_BYTES = TIMELINE_BATCH_MAX * PREVIEW_ITEM_MAX_BYTES
const val PREVIEW_MAX_BYTES_MIN = 4096

/**
 * A `(at, seq)` compound cursor of a range intent. `at` is non-negative and
 * `seq` strictly positive (shared `cursor` schema); both halves always travel
 * together.
 */
@Serializable
data class TimelineCursor(
    val at: Long,
    val seq: Long,
)

/**
 * Request of `POST /api/sessions/:id/timeline/query` with a range intent —
 * `TimelineRangeQuerySchema`. `before`/`after` carry a `limit` (1..200), a
 * compound `cursor`, and (`after` only) an optional snapshot bound `until`
 * plus the caller's `epoch`; `around` resolves one message's bounded context
 * window and is only legal under `messages.v1`.
 */
@JsonClassDiscriminator("kind")
@Serializable
sealed interface TimelineRangeIntent {
    @SerialName("before")
    @Serializable
    data class Before(
        val cursor: TimelineCursor,
        val limit: Int,
    ) : TimelineRangeIntent

    @SerialName("after")
    @Serializable
    data class After(
        val cursor: TimelineCursor,
        val limit: Int,
        val until: TimelineCursor? = null,
        val epoch: Long? = null,
    ) : TimelineRangeIntent

    @SerialName("around")
    @Serializable
    data class Around(
        val messageId: String,
    ) : TimelineRangeIntent
}

@Serializable
data class TimelineRangeQuery(
    val contract: Int,
    val projection: String,
    val intent: TimelineRangeIntent,
)

/**
 * Answer of a range query — `TimelineRangeResponseSchema`, discriminated on
 * the echoed `kind` label. `before`/`after` answer with the *original*
 * `MessagesResponse` page shape under `data` (rows carry `rowHash`, the page
 * never carries a manifest); `around` answers with the *original*
 * `MessageContextResponse` or bare `null` when the message does not resolve.
 */
@JsonClassDiscriminator("kind")
@Serializable
sealed interface TimelineRangeResponse {
    val contract: Int
    val sessionId: String
    val projection: String

    @SerialName("before")
    @Serializable
    data class Before(
        override val contract: Int,
        override val sessionId: String,
        override val projection: String,
        val data: MessagesResponse,
    ) : TimelineRangeResponse

    @SerialName("after")
    @Serializable
    data class After(
        override val contract: Int,
        override val sessionId: String,
        override val projection: String,
        val data: MessagesResponse,
    ) : TimelineRangeResponse

    @SerialName("around")
    @Serializable
    data class Around(
        override val contract: Int,
        override val sessionId: String,
        override val projection: String,
        val data: MessageContextResponse?,
    ) : TimelineRangeResponse
}

/** One `POST /api/sessions/previews` item: `messages.preview.v1`-shaped 20-row pages. */
@Serializable
data class PreviewBatchQuery(
    val contract: Int,
    val items: List<Item>,
    val maxBytes: Int? = null,
) {
    @Serializable
    data class Item(
        val sessionId: String,
        /** Last validated `next` token; omitted on a cold first ask. */
        val base: String? = null,
    )
}

/**
 * `POST /api/sessions/previews` answer, discriminated on `status`:
 * `changed` (fresh 20-row preview page + `next`), `hit` (the base token is
 * still current, `next` rotated) or `unavailable`/`deferred` (nothing to
 * apply). A `changed` page never carries `page.rowHashes` or a read-through
 * bound — it is provisional warmup material, never a full direct read.
 */
@JsonClassDiscriminator("status")
@Serializable
sealed interface PreviewBatchItem {
    val sessionId: String

    @SerialName("changed")
    @Serializable
    data class Changed(
        override val sessionId: String,
        val next: String,
        val data: MessagesResponse,
    ) : PreviewBatchItem

    @SerialName("hit")
    @Serializable
    data class Hit(
        override val sessionId: String,
        val next: String,
    ) : PreviewBatchItem

    @SerialName("unavailable")
    @Serializable
    data class Unavailable(
        override val sessionId: String,
    ) : PreviewBatchItem

    @SerialName("deferred")
    @Serializable
    data class Deferred(
        override val sessionId: String,
    ) : PreviewBatchItem
}

@Serializable
data class PreviewBatchResponse(
    val contract: Int,
    val items: List<PreviewBatchItem>,
)

/** One `POST /api/sync/check` item: a session plus its 200-row full-text tail-page baseline token. */
@Serializable
data class ChangeCheckQuery(
    val contract: Int,
    val items: List<Item>,
) {
    @Serializable
    data class Item(
        val sessionId: String,
        val base: String,
    )
}

/** Verdict of one sync-check item — for callers that ask; never a default poll. */
@Serializable
enum class ChangeCheckStatus {
    @SerialName("unchanged") UNCHANGED,
    @SerialName("changed") CHANGED,
    @SerialName("reset") RESET,
    @SerialName("unavailable") UNAVAILABLE,
    @SerialName("deferred") DEFERRED,
}

@Serializable
data class ChangeCheckResponse(
    val contract: Int,
    val items: List<Item>,
) {
    @Serializable
    data class Item(
        val sessionId: String,
        val status: ChangeCheckStatus,
    )
}

/** A base/`next` token (shared `token` schema): 1..128 chars of `[A-Za-z0-9_-]`. */
fun timelineBaseTokenValid(token: String): Boolean =
    token.length in 1..128 && token.all { it == '_' || it == '-' || it in '0'..'9' || it in 'a'..'z' || it in 'A'..'Z' }

/** A batch item's session key (shared `sessionKey`): 1..128 chars, no whitespace, slash or control. */
fun timelineSessionKeyValid(sessionId: String): Boolean =
    sessionId.length in 1..128 &&
        sessionId.none { it.isWhitespace() || it == '/' || it.code < 0x20 }
