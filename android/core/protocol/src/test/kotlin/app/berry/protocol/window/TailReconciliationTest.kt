package app.berry.protocol.window

import app.berry.protocol.wire.BerryJson
import app.berry.protocol.wire.DecryptedMessage
import app.berry.protocol.wire.HubCapabilities
import app.berry.protocol.wire.MessagesPage
import app.berry.protocol.wire.RowHashEntry
import app.berry.protocol.wire.TimelineTailResponse
import java.io.File
import kotlin.test.Test
import kotlinx.serialization.json.decodeFromJsonElement
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.JsonObject

class TailReconciliationTest {
    private val a = DecryptedMessage(id = "a", seq = 1, createdAt = 1, content = JsonObject(emptyMap()), rowHash = "a1")
    private val b = a.copy(id = "b", seq = 2, rowHash = "b2")
    private val cached = listOf(a, b.copy(rowHash = "b1")).associate { it.id to it.asWindowMessage() }
    private val hashes = listOf(RowHashEntry("a", "a1"), RowHashEntry("b", "b2"))
    private val page = MessagesPage("latest", 200, 5, false, hasMore = false, rowHashes = hashes)
    private val base = TailBase("prior", listOf(hashes.first(), RowHashEntry("b", "b1")), 5)
    private val query = TailReconciliation.query(false, base)
    private val patch = TimelineTailResponse(1, "s", query.projection, "patch", "prior", "next", page, listOf(b))

    @Test fun realHubContractTrace() {
        val root = File(checkNotNull(System.getProperty("berry.fixtures.dir"))).parentFile
        val steps = BerryJson.decodeFromString<List<JsonObject>>(File(root, "src/timeline.fixtures.json").readText())
        var previous: TailBase? = null
        var cache = emptyMap<String, WindowMessage>()
        val outcomes = steps.map { step ->
            val input = TailReconciliation.query(false, previous)
            assertEquals(step.getValue("request"), BerryJson.parseToJsonElement(BerryJson.encodeToString(input)))
            val response = BerryJson.decodeFromJsonElement<TimelineTailResponse>(step.getValue("response"))
            val applied = checkNotNull(TailReconciliation.timeline("s", input, previous, response, cache))
            val expected = BerryJson.decodeFromJsonElement<List<String>>(step.getValue("expectedIds"))
            assertEquals(expected, applied.map { it.id })
            cache = applied.associateBy { it.id }
            previous = TailBase(response.next, checkNotNull(response.page.rowHashes), response.page.epoch)
            response.result
        }
        assertEquals(listOf("replace", "unchanged", "patch", "reset"), outcomes)
    }

    @Test fun capabilityAndWire() {
        for (value in listOf("1", "true", "\"1\"", "null", "2")) {
            val caps = BerryJson.decodeFromString<HubCapabilities>("""{"timelineRead":$value}""")
            assertEquals(value == "1", caps.supportsTimelineRead)
        }
        assertEquals(false, HubCapabilities().supportsTimelineRead)
        assertEquals(
            """{"contract":1,"intent":{"kind":"tail","limit":200},"projection":"messages.preview.v1"}""",
            BerryJson.encodeToString(TailReconciliation.query(true, null)),
        )
        assertEquals("prior", query.base)
        assertEquals("messages.v1", query.projection)
    }

    @Test fun sameEpochByIdsMustBeExact() {
        fun reconcile(rows: List<DecryptedMessage>) = TailReconciliation.byIds(page, rows, cached, listOf("b"))
        assertEquals(listOf(a, b), reconcile(listOf(b))?.map { it.wire })
        assertNull(reconcile(emptyList()))
        assertNull(reconcile(listOf(b, a)))
        assertNull(reconcile(listOf(b, b)))
        assertNull(reconcile(listOf(b.copy(rowHash = "b1"))))
        assertNull(reconcile(listOf(b.copy(rowHash = null))))
        assertNull(reconcile(listOf(b.copy(id = "other"))))
        assertNull(TailReconciliation.manifest(page.copy(rowHashes = hashes + hashes.first())))
    }

    private fun resolve(response: TimelineTailResponse) =
        TailReconciliation.timeline("s", query, base, response, cached)?.map { it.wire }

    @Test fun patchAndUnchangedRequireExactBaseAndRows() {
        assertEquals(listOf(a, b), resolve(patch))
        val unchanged = patch.copy(result = "unchanged", messages = emptyList(), page = page.copy(rowHashes = base.hashes))
        assertEquals(cached.values.map { it.wire }, resolve(unchanged))
        assertNull(resolve(unchanged.copy(page = page)))
        assertNull(resolve(unchanged.copy(messages = listOf(a))))
        assertNull(resolve(patch.copy(base = null)))
        assertNull(resolve(patch.copy(base = "other")))
        assertNull(resolve(patch.copy(sessionId = "other")))
        assertNull(resolve(patch.copy(projection = "messages.preview.v1")))
        assertNull(resolve(patch.copy(page = page.copy(epoch = 6))))
        assertNull(resolve(patch.copy(page = page.copy(rowHashes = null))))
        assertNull(resolve(patch.copy(messages = emptyList())))
        assertNull(resolve(patch.copy(messages = listOf(b, b))))
        assertNull(resolve(patch.copy(messages = listOf(b, b.copy(id = "other")))))
        assertNull(resolve(patch.copy(messages = listOf(b.copy(rowHash = "wrong")))))
        assertNull(TailReconciliation.timeline("s", query, base, patch, emptyMap()))
    }

    @Test fun queuedRowsMayExtendTheLimitAndPreviewCannotAdvanceReadRevision() {
        val rows = (0..PAGE_SIZE).map { a.copy(id = "row-$it") }
        val extended = page.copy(rowHashes = rows.map { RowHashEntry(it.id, "a1") })
        val preview = TailReconciliation.query(true, null)
        val response = patch.copy(result = "replace", projection = preview.projection, base = null, page = extended, messages = rows)
        fun apply(value: TimelineTailResponse) = TailReconciliation.timeline("s", preview, null, value, emptyMap())
        assertEquals(rows, apply(response)?.map { it.wire })
        assertNull(apply(response.copy(messages = rows.reversed())))
        assertNull(apply(response.copy(page = extended.copy(readThroughRevision = 9))))
    }

    @Test fun completeResultsCannotBorrowCachedRows() {
        val replace = patch.copy(result = "replace", messages = listOf(a, b))
        assertEquals(listOf(a, b), resolve(replace))
        assertNull(resolve(replace.copy(messages = listOf(b))))
        val reset = replace.copy(result = "reset", page = page.copy(epoch = 6, reset = true))
        assertEquals(listOf(a, b), resolve(reset))
        assertNull(resolve(reset.copy(messages = listOf(b))))
        assertNull(resolve(reset.copy(page = page)))
    }
}
