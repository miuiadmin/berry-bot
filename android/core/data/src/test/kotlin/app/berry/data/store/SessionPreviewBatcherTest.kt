package app.berry.data.store

import app.berry.protocol.wire.MessagesPage
import app.berry.protocol.wire.MessagesResponse
import app.berry.protocol.wire.DecryptedMessage
import app.berry.protocol.wire.PREVIEW_ITEM_MAX_BYTES
import app.berry.protocol.wire.PREVIEW_PAGE_SIZE
import app.berry.protocol.wire.PreviewBatchItem
import app.berry.protocol.wire.PreviewBatchQuery
import app.berry.protocol.wire.PreviewBatchResponse
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import org.junit.Rule
import org.junit.rules.TemporaryFolder

/**
 * [SessionPreviewBatcher] — the batched provisional preview prewarm
 * (`POST /api/sessions/previews`): request selection, budget/preemption
 * gates, base-token lifecycle, and the deferred/unavailable no-retry rule.
 */
@OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
class SessionPreviewBatcherTest {

    @get:Rule
    val temp = TemporaryFolder()

    private var now = 1_000L

    private fun previewRow(id: String, seq: Long, text: String = "m-$seq"): DecryptedMessage = DecryptedMessage(
        id = id,
        seq = seq,
        createdAt = seq * 10L,
        content = buildJsonObject {
            put("role", "user")
            putJsonObject("content") {
                put("type", "text")
                put("text", text)
            }
        },
        rowHash = "h-$id",
    )

    /** The fixed 20-row latest-direction preview page the hub answers with. */
    private fun previewPage(rows: List<DecryptedMessage> = listOf(previewRow("m1", 1))): MessagesResponse =
        MessagesResponse(
            messages = rows,
            page = MessagesPage(
                direction = "latest",
                limit = PREVIEW_PAGE_SIZE,
                epoch = 3,
                reset = false,
                nextBeforeSeq = rows.firstOrNull()?.seq,
                nextBeforeAt = rows.firstOrNull()?.createdAt,
                snapshotHeadSeq = rows.lastOrNull()?.seq,
                snapshotHeadAt = rows.lastOrNull()?.createdAt,
                hasMore = false,
            ),
        )

    private fun changed(sessionId: String, next: String, rows: List<DecryptedMessage> = listOf(previewRow("m-$sessionId", 1))): PreviewBatchItem =
        PreviewBatchItem.Changed(sessionId = sessionId, next = next, data = previewPage(rows))

    private class Captured(val items: List<PreviewBatchQuery.Item>, val atMs: Long)

    private fun cache(dir: File, budget: WarmBudget = WarmBudget()): WarmSessionCache = WarmSessionCache(
        dir = dir,
        budget = budget,
        io = Dispatchers.Unconfined,
        clockMs = { now },
    )

    @Test
    fun `prewarm batches the head, saves changed pages as provisional material, and records deferred`() = runTest {
        val warmCache = cache(temp.newFolder())
        val captured = mutableListOf<Captured>()
        val batcher = SessionPreviewBatcher(
            previewSessions = { items, _ ->
                captured += Captured(items, now)
                PreviewBatchResponse(
                    contract = 1,
                    items = listOf(
                        changed("s1", "tok_1"),
                        PreviewBatchItem.Hit(sessionId = "s2", next = "tok_2"),
                        PreviewBatchItem.Deferred(sessionId = "s3"),
                    ),
                )
            },
            warmCache = warmCache,
            clockMs = { now },
        )
        val versions = linkedMapOf("s1" to "v1", "s2" to "v2", "s3" to "v3")
        val attempted = batcher.prewarm(versions, versions)

        // The request follows the plan order, without bases on a cold first ask.
        assertEquals(listOf("s1", "s2", "s3"), captured.single().items.map { it.sessionId })
        assertEquals(listOf(null, null, null), captured.single().items.map { it.base })
        // Saved + deferred are attempts; the hit found no local row under v2.
        assertEquals(setOf("s1", "s3"), attempted)
        assertTrue(warmCache.hasVersion("s1", "v1"))
        assertFalse(warmCache.hasVersion("s2", "v2"))
        // Only the saved page is warm material, exactly as answered.
        assertEquals(listOf("m-s1"), warmCache.load("s1")?.response?.messages?.map { it.id })
        assertEquals(20, warmCache.load("s1")?.response?.page?.limit)
    }

    @Test
    fun `already warm sessions are served from the index without a request`() = runTest {
        val warmCache = cache(temp.newFolder())
        assertTrue(warmCache.save("s1", "v1", previewPage()))
        var requests = 0
        val batcher = SessionPreviewBatcher(
            previewSessions = { _, _ -> requests += 1; null },
            warmCache = warmCache,
            clockMs = { now },
        )
        val versions = linkedMapOf("s1" to "v1")
        assertEquals(setOf("s1"), batcher.prewarm(versions, versions))
        assertEquals(0, requests)
    }

    @Test
    fun `prewarm yields without a network slot while the foreground is busy`() = runTest {
        val warmCache = cache(temp.newFolder())
        var requests = 0
        val batcher = SessionPreviewBatcher(
            previewSessions = { _, _ -> requests += 1; null },
            warmCache = warmCache,
            isForegroundBusy = { true },
            clockMs = { now },
        )
        val versions = linkedMapOf("s1" to "v1")
        assertEquals(emptySet(), batcher.prewarm(versions, versions))
        assertEquals(0, requests)
    }

    @Test
    fun `the prefix budget is judged against the original plan table, not the candidate subset`() = runTest {
        // total == one admissible page: with s1 cached, anything behind it cannot fit.
        val warmCache = cache(
            temp.newFolder(),
            WarmBudget(perScope = 50, perWindowBytes = 1_048_576L, totalBytes = 1_048_576L),
        )
        assertTrue(warmCache.save("s1", "v1", previewPage()))
        val captured = mutableListOf<Captured>()
        val batcher = SessionPreviewBatcher(
            previewSessions = { items, _ -> captured += Captured(items, now); null },
            warmCache = warmCache,
            clockMs = { now },
        )
        val planVersions = linkedMapOf("s1" to "v1", "s2" to "v2")
        // s2 alone as candidate would fit if the subset were used; against the
        // plan table it sits behind s1's page and must be skipped.
        assertEquals(emptySet(), batcher.prewarm(linkedMapOf("s2" to "v2"), planVersions))
        assertTrue(captured.isEmpty())
    }

    @Test
    fun `more than eight candidates batch only the first eight`() = runTest {
        val warmCache = cache(temp.newFolder())
        val captured = mutableListOf<Captured>()
        val batcher = SessionPreviewBatcher(
            previewSessions = { items, _ -> captured += Captured(items, now); null },
            warmCache = warmCache,
            clockMs = { now },
        )
        val versions = (1..10).associate { "s$it" to "v$it" }.let { LinkedHashMap(it) }
        batcher.prewarm(versions, versions)
        assertEquals((1..8).map { "s$it" }, captured.single().items.map { it.sessionId })
    }

    @Test
    fun `inexpressible ids are selection skips, not silent repairs`() = runTest {
        val warmCache = cache(temp.newFolder())
        val captured = mutableListOf<Captured>()
        val batcher = SessionPreviewBatcher(
            previewSessions = { items, _ -> captured += Captured(items, now); null },
            warmCache = warmCache,
            clockMs = { now },
        )
        val versions = linkedMapOf("s x" to "v1", "s2" to "v2")
        batcher.prewarm(versions, versions)
        assertEquals(listOf("s2"), captured.single().items.map { it.sessionId })
    }

    @Test
    fun `base tokens ride only successful saves and expire`() = runTest {
        val warmCache = cache(temp.newFolder())
        val captured = mutableListOf<Captured>()
        val batcher = SessionPreviewBatcher(
            previewSessions = { items, _ ->
                captured += Captured(items, now)
                PreviewBatchResponse(
                    contract = 1,
                    items = listOf(changed(items.single().sessionId, "tok-next")),
                )
            },
            warmCache = warmCache,
            clockMs = { now },
        )
        // First ask: no base, the page is saved, the token is kept.
        batcher.prewarm(linkedMapOf("s1" to "v1"), linkedMapOf("s1" to "v1"))
        assertNull(captured.single().items.single().base)
        // Second ask at a new version: the base from the successful save rides along.
        batcher.prewarm(linkedMapOf("s1" to "v2"), linkedMapOf("s1" to "v2"))
        assertEquals("tok-next", captured[1].items.single().base)
        // The new token rotated in after the second save.
        batcher.prewarm(linkedMapOf("s1" to "v3"), linkedMapOf("s1" to "v3"))
        assertEquals("tok-next", captured[2].items.single().base)
        // Past the TTL the token is gone.
        now += SessionPreviewBatcher.BASE_TOKEN_TTL_MS
        batcher.prewarm(linkedMapOf("s1" to "v4"), linkedMapOf("s1" to "v4"))
        assertNull(captured[3].items.single().base)
    }

    @Test
    fun `a hit confirms the old version row and avoids the duplicate per-session GET`() = runTest {
        val warmCache = cache(temp.newFolder())
        val captured = mutableListOf<Captured>()
        val batcher = SessionPreviewBatcher(
            previewSessions = { items, _ ->
                captured += Captured(items, now)
                if (captured.size == 1) {
                    PreviewBatchResponse(contract = 1, items = listOf(changed(items.single().sessionId, "tok-1")))
                } else {
                    PreviewBatchResponse(
                        contract = 1,
                        items = listOf(PreviewBatchItem.Hit(sessionId = items.single().sessionId, next = "tok-2")),
                    )
                }
            },
            warmCache = warmCache,
            clockMs = { now },
        )
        // v1: changed, saved, token tok-1 bound to v1.
        assertEquals(setOf("s1"), batcher.prewarm(linkedMapOf("s1" to "v1"), linkedMapOf("s1" to "v1")))
        assertNull(captured.single().items.single().base)
        // Summary churn to v2: the base rides; the hit confirms the v1 row is still the
        // content, so this round is an attempt — no duplicate per-session GET.
        assertEquals(setOf("s1"), batcher.prewarm(linkedMapOf("s1" to "v2"), linkedMapOf("s1" to "v2")))
        assertEquals("tok-1", captured[1].items.single().base)
        // The rotated token rides the next churn while the v1 row is still held.
        assertEquals(setOf("s1"), batcher.prewarm(linkedMapOf("s1" to "v3"), linkedMapOf("s1" to "v3")))
        assertEquals("tok-2", captured[2].items.single().base)
        // The old row evicted: the hit can no longer be confirmed — the per-session
        // path refetches normally.
        warmCache.delete("s1")
        assertEquals(emptySet(), batcher.prewarm(linkedMapOf("s1" to "v4"), linkedMapOf("s1" to "v4")))
        assertEquals("tok-2", captured[3].items.single().base)
    }

    @Test
    fun `a hit without the local row under the requested version is not warm`() = runTest {
        val warmCache = cache(temp.newFolder())
        // Local material exists only under v1; the plan asks for v2.
        assertTrue(warmCache.save("s1", "v1", previewPage()))
        val batcher = SessionPreviewBatcher(
            previewSessions = { _, _ ->
                PreviewBatchResponse(
                    contract = 1,
                    items = listOf(PreviewBatchItem.Hit(sessionId = "s1", next = "tok-hit")),
                )
            },
            warmCache = warmCache,
            clockMs = { now },
        )
        assertEquals(emptySet(), batcher.prewarm(linkedMapOf("s1" to "v2"), linkedMapOf("s1" to "v2")))
    }

    @Test
    fun `an oversized changed item is not saved and keeps the per-session fallback`() = runTest {
        val warmCache = cache(temp.newFolder())
        val hugeRows = listOf(previewRow("m1", 1, text = "z".repeat(PREVIEW_ITEM_MAX_BYTES)))
        val batcher = SessionPreviewBatcher(
            previewSessions = { _, _ ->
                PreviewBatchResponse(contract = 1, items = listOf(changed("s1", "tok_1", hugeRows)))
            },
            warmCache = warmCache,
            clockMs = { now },
        )
        val versions = linkedMapOf("s1" to "v1")
        assertEquals(emptySet(), batcher.prewarm(versions, versions))
        assertFalse(warmCache.hasVersion("s1", "v1"))
    }

    @Test
    fun `unavailable answers are attempts and an unusable answer warms nothing`() = runTest {
        val warmCache = cache(temp.newFolder())
        val captured = mutableListOf<Captured>()
        val batcher = SessionPreviewBatcher(
            previewSessions = { items, _ ->
                captured += Captured(items, now)
                PreviewBatchResponse(
                    contract = 1,
                    items = items.map { PreviewBatchItem.Unavailable(sessionId = it.sessionId) },
                )
            },
            warmCache = warmCache,
            clockMs = { now },
        )
        val versions = linkedMapOf("s1" to "v1", "s2" to "v2")
        assertEquals(setOf("s1", "s2"), batcher.prewarm(versions, versions))
        assertEquals(1, captured.size)

        // An answer that cannot be applied (null) warms nothing.
        val nullBatcher = SessionPreviewBatcher(
            previewSessions = { _, _ -> null },
            warmCache = warmCache,
            clockMs = { now },
        )
        assertEquals(emptySet(), nullBatcher.prewarm(linkedMapOf("s3" to "v3"), linkedMapOf("s3" to "v3")))
    }
}
