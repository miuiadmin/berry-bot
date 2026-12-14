package app.berry.protocol.window

import app.berry.protocol.wire.ChangeCheckQuery
import app.berry.protocol.wire.ChangeCheckResponse
import app.berry.protocol.wire.DecryptedMessage
import app.berry.protocol.wire.MessageContextPage
import app.berry.protocol.wire.MessageContextResponse
import app.berry.protocol.wire.MessagesPage
import app.berry.protocol.wire.MessagesResponse
import app.berry.protocol.wire.PREVIEW_PAGE_SIZE
import app.berry.protocol.wire.PreviewBatchItem
import app.berry.protocol.wire.PreviewBatchQuery
import app.berry.protocol.wire.PreviewBatchResponse
import app.berry.protocol.wire.TIMELINE_BATCH_MAX
import app.berry.protocol.wire.TIMELINE_MESSAGE_ID_MAX
import app.berry.protocol.wire.TIMELINE_RANGE_LIMIT_MAX
import app.berry.protocol.wire.TIMELINE_RANGE_VERSION
import app.berry.protocol.wire.TIMELINE_PROJECTION_FULL
import app.berry.protocol.wire.TIMELINE_PROJECTION_PREVIEW
import app.berry.protocol.wire.TimelineCursor
import app.berry.protocol.wire.TimelineRangeIntent
import app.berry.protocol.wire.TimelineRangeQuery
import app.berry.protocol.wire.TimelineRangeResponse
import app.berry.protocol.wire.timelineBaseTokenValid
import kotlinx.serialization.json.JsonNull

/**
 * Validation of the batched timeline reads (`shared/src/timeline.ts`,
 * `TimelineRangeResponseSchema` / `PreviewBatchResponseSchema` /
 * `ChangeCheckResponseSchema`) — "validate, then apply". These checks mirror
 * the zod contract exactly; a value that passes here is safe to feed into
 * the same window-store paths the legacy GET answers drive. A failure means
 * the caller performs exactly one direct legacy read; it never means the
 * capability is revoked — only an explicit 409 `timeline_unavailable` does.
 *
 * Checks the transport adapter owns (per the shared contract): request
 * contract/session/projection echo, the `kind` label, page direction versus
 * kind, cursor pairing, the absent manifest, read-through bounds per
 * projection/kind, and row multiplicity. What the window store already
 * guarantees on its own — strict cursor monotonicity within the snapshot
 * (`MessageWindowLogic.validateAfterPageCursor`) — stays there.
 */
object TimelineRangeValidation {

    /** Outcome of an `around` answer: `data: null` is a *valid* "does not resolve". */
    sealed interface ContextOutcome {
        data class Resolved(val data: MessageContextResponse) : ContextOutcome

        /** The hub answered a bare `null`: the message did not resolve — apply that, do not re-read. */
        object Unresolved : ContextOutcome

        /** Untrusted answer: fall back to one legacy GET. */
        object Invalid : ContextOutcome
    }

    /**
     * Request-side guard: the range contract cannot express an out-of-range
     * `limit`, a negative cursor, a non-positive `seq`, or an over-long
     * `around` messageId — such queries stay on the legacy GET instead of
     * being rejected by the hub.
     */
    fun rangeIntentExpressible(intent: TimelineRangeIntent): Boolean = when (intent) {
        is TimelineRangeIntent.Before -> intent.limit in 1..TIMELINE_RANGE_LIMIT_MAX && cursorExpressible(intent.cursor)
        is TimelineRangeIntent.After -> intent.limit in 1..TIMELINE_RANGE_LIMIT_MAX &&
            cursorExpressible(intent.cursor) &&
            (intent.until == null || cursorExpressible(intent.until)) &&
            (intent.epoch == null || intent.epoch >= 0L)
        is TimelineRangeIntent.Around -> intent.messageId.isNotEmpty() && intent.messageId.length <= TIMELINE_MESSAGE_ID_MAX
    }

    /**
     * A `before`/`after` answer: contract, session, projection and `kind`
     * label echo (the page answers with the requested `limit`), and the full
     * page/row contract. Returns the page-shaped `data` to apply, or null
     * for one legacy read.
     */
    fun rangePage(sessionId: String, query: TimelineRangeQuery, response: TimelineRangeResponse): MessagesResponse? {
        if (query.contract != TIMELINE_RANGE_VERSION || response.contract != TIMELINE_RANGE_VERSION) return null
        if (response.sessionId != sessionId || response.projection != query.projection) return null
        val data: MessagesResponse
        val kind: String
        val limit: Int
        when (val intent = query.intent) {
            is TimelineRangeIntent.Before -> {
                val answer = response as? TimelineRangeResponse.Before ?: return null
                data = answer.data; kind = "before"; limit = intent.limit
            }
            is TimelineRangeIntent.After -> {
                val answer = response as? TimelineRangeResponse.After ?: return null
                data = answer.data; kind = "after"; limit = intent.limit
            }
            is TimelineRangeIntent.Around -> return null
        }
        if (!rangePageContract(data.page, kind = kind, projection = query.projection, limit = limit)) return null
        if (!rowsContract(data.messages, requireRowHash = true)) return null
        return data
    }

    /** An `around` answer: envelope echo plus the bounded context page contract. */
    fun contextOutcome(sessionId: String, response: TimelineRangeResponse): ContextOutcome {
        if (response.contract != TIMELINE_RANGE_VERSION) return ContextOutcome.Invalid
        if (response.sessionId != sessionId || response.projection != TIMELINE_PROJECTION_FULL) return ContextOutcome.Invalid
        val around = response as? TimelineRangeResponse.Around ?: return ContextOutcome.Invalid
        val data = around.data ?: return ContextOutcome.Unresolved
        if (data.targetMessageId.isEmpty()) return ContextOutcome.Invalid
        if (!contextPageContract(data.page)) return ContextOutcome.Invalid
        if (!rowsContract(data.messages, requireRowHash = false)) return ContextOutcome.Invalid
        return ContextOutcome.Resolved(data)
    }

    /**
     * A preview batch answer: contract, item count and order exactly
     * matching the request (same length, same sessionId sequence), the
     * fixed 20-row preview page contract of every `changed` item, and a
     * `hit` only where the request actually carried a `base`. Whole-batch
     * semantics — one untrusted item rejects the answer, never silently
     * drops it.
     */
    fun validPreviewBatch(request: PreviewBatchQuery, response: PreviewBatchResponse): Boolean {
        if (request.contract != TIMELINE_RANGE_VERSION || response.contract != TIMELINE_RANGE_VERSION) return false
        if (response.items.size != request.items.size || request.items.isEmpty()) return false
        for ((requested, item) in request.items.zip(response.items)) {
            if (item.sessionId != requested.sessionId) return false
            when (item) {
                is PreviewBatchItem.Changed -> {
                    if (!timelineBaseTokenValid(item.next)) return false
                    if (!previewPageContract(item.data.page)) return false
                    if (!rowsContract(item.data.messages, requireRowHash = true)) return false
                }
                // A hit answers a base the caller actually sent.
                is PreviewBatchItem.Hit -> if (requested.base == null || !timelineBaseTokenValid(item.next)) return false
                is PreviewBatchItem.Unavailable, is PreviewBatchItem.Deferred -> Unit
            }
        }
        return true
    }

    /** A sync-check answer: contract plus item count and order exactly matching the request. */
    fun validChangeCheck(request: ChangeCheckQuery, response: ChangeCheckResponse): Boolean {
        if (request.contract != TIMELINE_RANGE_VERSION || response.contract != TIMELINE_RANGE_VERSION) return false
        if (response.items.size != request.items.size || request.items.isEmpty()) return false
        for ((requested, item) in request.items.zip(response.items)) {
            if (item.sessionId != requested.sessionId) return false
        }
        return true
    }

    // ---------------------------------------------------------- internals --

    private fun cursorExpressible(cursor: TimelineCursor): Boolean =
        cursor.at >= 0L && cursor.seq >= 1L

    /** `pageData` + the outer `kind`/projection refinement of `TimelineRangeResponseSchema`. */
    private fun rangePageContract(page: MessagesPage, kind: String, projection: String, limit: Int): Boolean {
        // A range page is self-contained: the latest-page manifest never rides along,
        // and the page answers with the width the intent asked for.
        if (page.rowHashes != null || page.limit != limit) return false
        if (page.epoch < 0L || page.limit !in 1..TIMELINE_RANGE_LIMIT_MAX) return false
        if (!pairedCursors(page)) return false
        // The read-through bound only exists for a full 'after' answer; never on 'before' or a preview.
        if ((projection == TIMELINE_PROJECTION_PREVIEW || kind == "before") && page.readThroughRevision != null) return false
        return if (page.reset) {
            // Structural generation change: the catch-up answer is a full latest page ('after' only).
            kind == "after" && page.direction == "latest" &&
                page.nextAfterSeq == null && (!page.hasMore || page.nextBeforeSeq != null)
        } else when (page.direction) {
            "before" -> kind == "before" &&
                page.nextAfterSeq == null && (!page.hasMore || page.nextBeforeSeq != null)
            "after" -> kind == "after" &&
                page.nextBeforeSeq == null && page.nextAfterSeq != null &&
                (!page.hasMore || page.readThroughRevision == null)
            else -> false
        }
    }

    /** The bounded context page of an `around` answer (`contextData`). */
    private fun contextPageContract(page: MessageContextPage): Boolean =
        page.epoch >= 0L &&
            (page.nextBeforeSeq == null) == (page.nextBeforeAt == null) &&
            (page.snapshotHeadSeq == null) == (page.snapshotHeadAt == null) &&
            nonNegative(page.nextBeforeSeq) && nonNegative(page.nextBeforeAt) &&
            nonNegative(page.snapshotHeadSeq) && nonNegative(page.snapshotHeadAt) &&
            (!page.hasMore || page.nextBeforeSeq != null)

    /** A `changed` preview page: fixed 20 rows, latest direction, never a reset or a read-through bound. */
    private fun previewPageContract(page: MessagesPage): Boolean =
        page.limit == PREVIEW_PAGE_SIZE && page.direction == "latest" && !page.reset &&
            page.readThroughRevision == null && page.rowHashes == null &&
            page.epoch >= 0L && pairedCursors(page) &&
            page.nextAfterSeq == null && (!page.hasMore || page.nextBeforeSeq != null)

    private fun pairedCursors(page: MessagesPage): Boolean =
        (page.nextBeforeSeq == null) == (page.nextBeforeAt == null) &&
            (page.nextAfterSeq == null) == (page.nextAfterAt == null) &&
            (page.snapshotHeadSeq == null) == (page.snapshotHeadAt == null) &&
            nonNegative(page.nextBeforeSeq) && nonNegative(page.nextBeforeAt) &&
            nonNegative(page.nextAfterSeq) && nonNegative(page.nextAfterAt) &&
            nonNegative(page.snapshotHeadSeq) && nonNegative(page.snapshotHeadAt)

    /**
     * Row multiplicity plus payload presence (`rowsValid`): distinct ids, a
     * non-null content envelope, and (before/after/preview) the row hash the
     * manifest protocol reconciles against.
     */
    private fun rowsContract(rows: List<DecryptedMessage>, requireRowHash: Boolean): Boolean {
        if (rows.mapTo(HashSet(rows.size)) { it.id }.size != rows.size) return false
        return rows.all { row ->
            val hash = row.rowHash
            row.id.isNotEmpty() && row.content != JsonNull &&
                (!requireRowHash || (hash != null && hash.isNotEmpty() && hash.length <= 128))
        }
    }

    private fun nonNegative(value: Long?): Boolean = value == null || value >= 0L
}
