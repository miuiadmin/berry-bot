package app.berry.protocol.window

import app.berry.protocol.wire.DecryptedMessage
import app.berry.protocol.wire.MessagesPage
import app.berry.protocol.wire.RowHashEntry
import app.berry.protocol.wire.TimelineTailQuery
import app.berry.protocol.wire.TimelineTailResponse

/** A token is meaningful only alongside the exact ordered manifest it describes. */
data class TailBase(val token: String, val hashes: List<RowHashEntry>, val epoch: Long)

object TailReconciliation {
    fun query(preview: Boolean, base: TailBase?) = TimelineTailQuery(
        contract = 1,
        intent = TimelineTailQuery.Intent("tail", PAGE_SIZE),
        projection = if (preview) "messages.preview.v1" else "messages.v1",
        base = base?.token,
    )

    fun manifest(page: MessagesPage): List<RowHashEntry>? = page.rowHashes?.takeIf { rows ->
        // Older queued rows may accompany the bounded tail in the same manifest.
        page.direction == "latest" && page.limit == PAGE_SIZE &&
            rows.all { it.id.isNotBlank() && it.hash.isNotBlank() } && rows.distinctBy { it.id }.size == rows.size
    }

    /** Check multiplicity before indexing: associateBy alone silently accepts duplicate ids. */
    private fun assemble(
        hashes: List<RowHashEntry>,
        rows: List<DecryptedMessage>,
        cached: Map<String, WindowMessage>,
        reusable: Map<String, String>,
    ): List<WindowMessage>? {
        val incoming = rows.associateBy { it.id }
        if (incoming.size != rows.size) return null
        var consumed = 0
        val result = hashes.map { (id, hash) ->
            val row = incoming[id]
            if (row != null) {
                if (row.rowHash != hash) return null
                consumed++
                MessageWindowLogic.preserveLocalFullRow(cached[id], row.asWindowMessage())
            } else {
                if (reusable[id] != hash) return null
                cached[id]?.takeIf { it.wire.rowHash == hash && !it.isOptimistic } ?: return null
            }
        }
        return result.takeIf { consumed == rows.size }
    }

    fun byIds(
        page: MessagesPage,
        rows: List<DecryptedMessage>,
        cached: Map<String, WindowMessage>,
        requested: List<String>,
    ): List<WindowMessage>? {
        val hashes = manifest(page) ?: return null
        if (rows.size != requested.size || rows.map { it.id }.toSet() != requested.toSet()) return null
        return assemble(hashes, rows, cached, hashes.associate { it.id to it.hash })
    }

    fun timeline(
        sessionId: String,
        query: TimelineTailQuery,
        base: TailBase?,
        response: TimelineTailResponse,
        cached: Map<String, WindowMessage>,
    ): List<WindowMessage>? {
        val hashes = manifest(response.page) ?: return null
        if (response.contract != 1 || response.sessionId != sessionId || response.projection != query.projection ||
            response.next.isBlank() || response.base != query.base || query.base != base?.token ||
            response.page.reset != (response.result == "reset")) return null
        val page = response.page
        if (page.epoch < 0 || (page.nextBeforeSeq == null) != (page.nextBeforeAt == null) ||
            (page.snapshotHeadSeq == null) != (page.snapshotHeadAt == null) ||
            page.nextAfterSeq != null || page.nextAfterAt != null || (page.hasMore && page.nextBeforeSeq == null) ||
            (response.result == "reset" && base == null)) return null
        if (query.projection == "messages.preview.v1" && response.page.readThroughRevision != null) return null
        // A delta is an ordered subsequence; the manifest can also contain off-page queued rows.
        var index = 0
        for (entry in hashes) {
            if (response.messages.getOrNull(index)?.id == entry.id) index++
        }
        if (index != response.messages.size) return null
        val reusable = when (response.result) {
            "replace", "reset" -> emptyMap()
            "patch", "unchanged" -> {
                if (base == null || response.page.epoch != base.epoch) return null
                if (response.result == "unchanged" && (response.messages.isNotEmpty() || hashes != base.hashes)) return null
                base.hashes.associate { it.id to it.hash }
            }
            else -> return null
        }
        return assemble(hashes, response.messages, cached, reusable)
    }
}
