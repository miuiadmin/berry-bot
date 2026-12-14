package app.berry.data.api

import app.berry.protocol.wire.DeleteMessageRequest
import app.berry.protocol.wire.DeleteMessageResponse
import app.berry.protocol.wire.MessageContextResponse
import app.berry.protocol.wire.MessagesResponse
import app.berry.protocol.wire.TimelineTailResponse
import app.berry.protocol.wire.TimelineTailQuery
import app.berry.protocol.wire.QueuedStateResponse
import app.berry.protocol.wire.SessionContentMatchesResponse
import app.berry.protocol.wire.SingleMessageResponse

/**
 * One `GET /api/sessions/:id/messages` request. The three variants are the
 * only shapes the reference client ever issues
 * (`docs/api/client-contract/pagination.md`): the store cannot produce an
 * invalid parameter combination by construction, and the pagination fixture
 * harness asserts these against the recorded `expectedRequests` — `After`
 * always carries the `until` keys (explicitly null on the first catch-up
 * request), the other variants never do.
 */
sealed interface MessagesQuery {
    val limit: Int

    /** Newest page, no cursor. [minConversation] asks the hub to widen past pure tool tails. */
    data class Latest(
        override val limit: Int,
        val minConversation: Int? = null,
        val previewMode: Boolean = false,
    ) : MessagesQuery

    /**
     * Lightweight fingerprint manifest of the latest page
     * (`rowHashes=1&knownEpoch=<epoch>[&manifestAnyEpoch=1]`). Modern hubs
     * answer with `messages = []` and `page.rowHashes`; older hubs ignore the
     * flags and answer with the full page.
     */
    data class Manifest(
        override val limit: Int,
        val knownEpoch: Long,
        val manifestAnyEpoch: Boolean = true,
    ) : MessagesQuery

    /**
     * Selective fetch of changed/missing rows of the latest page
     * (`withRowHashes=1&knownEpoch=<epoch>&ids=<csv>`). If the session epoch
     * moved on, the hub answers with the full latest page under the new epoch.
     */
    data class ByIds(
        override val limit: Int,
        val knownEpoch: Long,
        val ids: List<String>,
        val previewMode: Boolean = false,
    ) : MessagesQuery

    /** Rows strictly older than the compound cursor. */
    data class Before(
        val beforeAt: Long,
        val beforeSeq: Long,
        override val limit: Int,
        val previewMode: Boolean = false,
    ) : MessagesQuery

    /** Tail catch-up: rows strictly newer than the cursor, snapshot-bounded. */
    data class After(
        val afterAt: Long,
        val afterSeq: Long,
        val untilAt: Long?,
        val untilSeq: Long?,
        val epoch: Long,
        override val limit: Int,
        val previewMode: Boolean = false,
    ) : MessagesQuery
}

/**
 * Minimal seam over the two message endpoints the window store drives —
 * implemented by [BerryApi] in production and by a scripted fake in the
 * pagination fixture harness. Extracted (instead of depending on the concrete
 * [BerryApi]) so the REAL orchestration is what the fixtures replay.
 *
 * `Before`/`After` and [getMessageContext] are transparently served by the
 * timeline range query (`POST /api/sessions/:id/timeline/query`,
 * `timelineRange` capability) when the hub offers it — validated, then
 * applied, with exactly one legacy GET fallback per call on an untrusted
 * answer or an explicit 409 `timeline_unavailable`. Fakes answer the plain
 * GET shape, which is the same `MessagesResponse`/`MessageContextResponse`
 * the range envelope carries under `data`.
 */
interface MessagesApi {
    val supportsTimelineRead: Boolean get() = false

    /** Null after an explicit timeline_unavailable; other HTTP errors propagate. */
    suspend fun queryTail(
        sessionId: String,
        query: TimelineTailQuery,
    ): TimelineTailResponse? = null

    /** Recovery must not consume a promoted warm page. */
    suspend fun refetchLatest(sessionId: String, query: MessagesQuery.Latest): MessagesResponse =
        getMessages(sessionId, query)

    /** `GET /api/sessions/:id/messages`. */
    suspend fun getMessages(sessionId: String, query: MessagesQuery): MessagesResponse

    /** `POST /api/sessions/:id/messages/queued-state`. */
    suspend fun getQueuedState(sessionId: String, localIds: List<String>): QueuedStateResponse

    /**
     * `GET /api/sessions/:id/messages/:messageId/context` — a bounded history
     * window centered on one message, or null when the message does not
     * resolve. The gap-recovery sweep re-reads out-of-page merged rows
     * through it (web `getMessageContext`).
     */
    suspend fun getMessageContext(sessionId: String, messageId: String): MessageContextResponse?

    /**
     * `GET /api/sessions/:id/messages/:messageId` — fetches one full,
     * untruncated message (`R3-12`) when a row was delivered with
     * `previewMode=1`. Defaults to `null` so older hubs and existing test fakes
     * degrade gracefully without change.
     */
    suspend fun getMessage(sessionId: String, messageId: String): SingleMessageResponse? = null

    /**
     * `GET /api/sessions/:id/content-search?query&limit` — a non-null set of
     * matches for one session. Stand-ins that do not support search fail
     * explicitly instead of returning an empty result.
     */
    suspend fun searchSessionContentMatches(
        sessionId: String,
        query: String,
        limit: Int = 500,
    ): SessionContentMatchesResponse = throw UnsupportedOperationException("searchSessionContentMatches not wired")

    /**
     * `POST /api/sessions/:id/messages/:messageId/delete` — deletes a message
     * or turn from the session transcript and native store. Defaults to
     * [UnsupportedOperationException] so existing test fakes stay compatible.
     */
    suspend fun deleteMessage(
        sessionId: String,
        messageId: String,
        request: DeleteMessageRequest = DeleteMessageRequest(),
    ): DeleteMessageResponse = throw UnsupportedOperationException("deleteMessage not wired")
}
