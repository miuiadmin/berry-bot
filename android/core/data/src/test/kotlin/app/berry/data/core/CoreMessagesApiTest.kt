package app.berry.data.core

import app.berry.data.api.MessagesQuery
import app.berry.protocol.wire.DeleteMessageRequest
import app.berry.protocol.wire.OptionalField
import app.berry.uniffi.CoreMessagesSource
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class CoreMessagesApiTest {
    private class FakeMessagesSource : CoreMessagesSource {
        val listQueries = ArrayList<JsonObject>()
        val contextCalls = ArrayList<Triple<String, String, Pair<Int?, Int?>>>()
        var statesResponse = """{"states":[]}"""
        val statesCalls = ArrayList<String>()
        var deleteResponse = """{"deletedMessageIds":[],"deletedCount":0}"""
        val deleteCalls = ArrayList<String>()
        var searchResponse = """{"sessions":[],"messages":[]}"""
        var listHandler: (JsonObject) -> String = { """{"messages":[]}""" }
        var contextHandler: (String, String, Int?, Int?) -> String = { _, _, _, _ -> """{"messages":[]}""" }

        override suspend fun listMessagesJson(sessionId: String, queryJson: String): String {
            val query = Json.parseToJsonElement(queryJson).jsonObject
            listQueries.add(query)
            return listHandler(query)
        }

        override suspend fun messageContextJson(sessionId: String, messageId: String, before: Int?, after: Int?): String {
            contextCalls.add(Triple(sessionId, messageId, before to after))
            return contextHandler(sessionId, messageId, before, after)
        }

        override suspend fun messageStatesJson(sessionId: String, localIdsJson: String): String {
            statesCalls.add(localIdsJson)
            return statesResponse
        }

        override suspend fun deleteMessageJson(sessionId: String, messageId: String): String {
            deleteCalls.add("$sessionId:$messageId")
            return deleteResponse
        }

        override suspend fun searchSessionMessagesJson(sessionId: String, q: String, limit: UInt?): String =
            searchResponse
    }

    private fun rowJson(
        id: String,
        seq: Long,
        createdAt: Long,
        role: String = "user",
        text: String = "text $id",
        deliveryState: String = "sent",
        invokedAt: String = seq.toString(),
        localId: String? = null,
    ): String {
        val invoked = if (invokedAt == "null") "null" else invokedAt
        val parts = mutableListOf(
            "\"id\":\"$id\"",
            "\"sessionId\":\"s1\"",
            "\"seq\":$seq",
            "\"role\":\"$role\"",
            "\"content\":{\"type\":\"text\",\"text\":\"$text\"}",
            "\"createdAt\":$createdAt",
            "\"invokedAt\":$invoked",
            "\"deliveryState\":\"$deliveryState\"",
        )
        if (localId != null) parts.add("\"localId\":\"$localId\"")
        return "{${parts.joinToString(",")}}"
    }

    private fun sourceWith(rows: List<String>): FakeMessagesSource = FakeMessagesSource().also { fake ->
        fake.listHandler = { """{"messages":[${rows.joinToString(",")}]}""" }
    }

    private fun api(fake: FakeMessagesSource, epoch: Long = 7): CoreMessagesApi =
        CoreMessagesApi(source = fake, epochOf = { epoch }, now = { 5000 })

    @Test
    fun latestPageProjectsRowsAndCursors() = runBlocking {
        val fake = sourceWith(
            listOf(
                rowJson("m1", 1, 100),
                rowJson("m2", 2, 200, role = "assistant", text = "reply"),
            )
        )
        val response = api(fake).getMessages("s1", MessagesQuery.Latest(limit = 2))
        val query = fake.listQueries.single()
        assertEquals("2", query["limit"]!!.jsonPrimitive.content)
        assertEquals("position", query["order"]!!.jsonPrimitive.content)
        assertEquals(listOf("m1", "m2"), response.messages.map { it.id })
        assertEquals("user", CoreMessageProjection.projectMessageContent(response.messages[0].content, null).role)
        val page = response.page
        assertEquals("latest", page.direction)
        assertEquals(7L, page.epoch)
        assertEquals(false, page.reset)
        assertEquals(1L, page.nextBeforeSeq)
        assertEquals(100L, page.nextBeforeAt)
        assertEquals(2L, page.snapshotHeadSeq)
        assertEquals(200L, page.snapshotHeadAt)
        assertEquals(true, page.hasMore, "a full page may have older rows")
        assertNull(page.rowHashes)
    }

    @Test
    fun manifestAndByIdsFallBackToTheFullLatestPage() = runBlocking {
        val fake = sourceWith(listOf(rowJson("m1", 1, 100)))
        val api = api(fake)
        val manifest = api.getMessages("s1", MessagesQuery.Manifest(limit = 50, knownEpoch = 7))
        assertEquals("latest", manifest.page.direction)
        assertNull(manifest.page.rowHashes, "older-hub fallback: full page rows, no manifest")
        assertEquals(1, manifest.messages.size)
        val byIds = api.getMessages("s1", MessagesQuery.ByIds(limit = 50, knownEpoch = 7, ids = listOf("m1")))
        assertEquals(listOf("m1"), byIds.messages.map { it.id })
        assertEquals(2, fake.listQueries.size)
        assertTrue(fake.listQueries.all { it["order"]!!.jsonPrimitive.content == "position" })
    }

    @Test
    fun beforePageSendsTheCompoundPositionCursor() = runBlocking {
        val fake = sourceWith(listOf(rowJson("m0", 0, 50)))
        val response = api(fake).getMessages(
            "s1",
            MessagesQuery.Before(beforeAt = 100, beforeSeq = 1, limit = 2),
        )
        val query = fake.listQueries.single()
        assertEquals("2", query["limit"]!!.jsonPrimitive.content)
        assertEquals("position", query["order"]!!.jsonPrimitive.content)
        assertEquals("1", query["before"]!!.jsonPrimitive.content)
        assertEquals("100", query["beforeAt"]!!.jsonPrimitive.content)
        assertEquals("before", response.page.direction)
        assertEquals(0L, response.page.nextBeforeSeq)
        assertEquals(50L, response.page.nextBeforeAt)
        assertEquals(false, response.page.hasMore)
    }

    @Test
    fun afterPageCatchesUpAndResetsWhenTheEpochMoved() = runBlocking {
        val fake = sourceWith(listOf(rowJson("m3", 3, 300)))
        val caughtUp = api(fake, epoch = 7).getMessages(
            "s1",
            MessagesQuery.After(
                afterAt = 200,
                afterSeq = 2,
                untilAt = null,
                untilSeq = null,
                epoch = 7,
                limit = 2,
            ),
        )
        val query = fake.listQueries.single()
        assertEquals("position", query["order"]!!.jsonPrimitive.content)
        assertEquals("2", query["after"]!!.jsonPrimitive.content)
        assertEquals("200", query["afterAt"]!!.jsonPrimitive.content)
        assertNull(query["until"])
        assertNull(query["untilAt"])
        assertEquals("after", caughtUp.page.direction)
        assertEquals(false, caughtUp.page.reset)
        assertEquals(3L, caughtUp.page.nextAfterSeq)
        assertEquals(300L, caughtUp.page.nextAfterAt)
        assertEquals(3L, caughtUp.page.snapshotHeadSeq)
        assertEquals(300L, caughtUp.page.snapshotHeadAt)
        assertEquals(false, caughtUp.page.hasMore)

        // Epoch moved: the window must reset to a latest page.
        val moved = api(fake, epoch = 8).getMessages(
            "s1",
            MessagesQuery.After(
                afterAt = 200,
                afterSeq = 2,
                untilAt = null,
                untilSeq = null,
                epoch = 7,
                limit = 2,
            ),
        )
        assertEquals("latest", moved.page.direction)
        assertEquals(true, moved.page.reset)
        assertEquals(8L, moved.page.epoch)
        assertEquals(listOf("m3"), moved.messages.map { it.id })

        // With an until bound, both keys go on the wire.
        val until = api(fake, epoch = 7).getMessages(
            "s1",
            MessagesQuery.After(
                afterAt = 200,
                afterSeq = 2,
                untilAt = 900,
                untilSeq = 9,
                epoch = 7,
                limit = 2,
            ),
        )
        assertEquals("9", fake.listQueries.last()["until"]!!.jsonPrimitive.content)
        assertEquals("900", fake.listQueries.last()["untilAt"]!!.jsonPrimitive.content)
        assertEquals("after", until.page.direction)
    }

    @Test
    fun queuedStateMapsHubVerdicts() = runBlocking {
        val fake = FakeMessagesSource()
        fake.statesResponse = """
            {"states":[
              {"localId":"cm_invoked","createdAt":1,"invokedAt":123,"deliveryState":"dispatched"},
              {"localId":"cm_queued","createdAt":2,"invokedAt":null,"deliveryState":"queued"},
              {"localId":"cm_disp","createdAt":3,"invokedAt":null,"deliveryState":"dispatching"},
              {"localId":"cm_lost","createdAt":4,"invokedAt":null,"deliveryState":"lost"},
              {"localId":"cm_gone","createdAt":5,"invokedAt":null,"deliveryState":"cancelled"},
              {"localId":"cm_sent","createdAt":6,"invokedAt":null,"deliveryState":"sent"}
            ]}
        """.trimIndent()
        val response = api(fake).getQueuedState("s1", listOf("cm_invoked", "cm_queued"))
        val sentIds = Json.parseToJsonElement(fake.statesCalls.single()) as JsonArray
        assertEquals(listOf("cm_invoked", "cm_queued"), sentIds.map { it.jsonPrimitive.content })
        assertEquals(listOf("cm_invoked"), response.invokedLocalMessages.map { it.localId })
        assertEquals(123L, response.invokedLocalMessages.single().invokedAt)
        assertEquals(listOf("cm_queued"), response.queuedLocalIds)
        assertEquals(setOf("cm_lost", "cm_disp"), response.indeterminateLocalIds.toSet())
        assertEquals(listOf("cm_disp"), response.dispatchingLocalIds)
        assertEquals(listOf("cm_gone"), response.cancelledBeforeArrivalLocalIds)
    }

    @Test
    fun messageContextMapsWindowAndMissingMessageIsNull() = runBlocking {
        val fake = sourceWith(emptyList())
        fake.contextHandler = { _, _, _, _ ->
            """{"sessionId":"s1","targetMessageId":"m2","targetSeq":2,"targetIndex":1,"beforeSeq":1,"afterSeq":2,"messages":[
                ${rowJson("m1", 1, 100)},
                ${rowJson("m2", 2, 200, role = "assistant", text = "reply")}
            ]}"""
        }
        val context = assertNotNull(api(fake).getMessageContext("s1", "m2"))
        assertEquals(listOf("m1", "m2"), context.messages.map { it.id })
        assertEquals("m2", context.targetMessageId)
        assertEquals(7L, context.page.epoch)
        assertEquals(1L, context.page.nextBeforeSeq)
        assertEquals(100L, context.page.nextBeforeAt)
        assertEquals(2L, context.page.snapshotHeadSeq)
        assertEquals(200L, context.page.snapshotHeadAt)
        assertEquals(false, context.page.hasMore)
        assertEquals(Triple("s1", "m2", 25 to 25), fake.contextCalls.single())

        fake.contextHandler = { _, _, _, _ ->
            throw IllegalStateException("http 404 message_not_found: message not found")
        }
        assertNull(api(fake).getMessageContext("s1", "missing"))
    }

    @Test
    fun deleteDryRunCountsTheProjectionGroupAndRealDeleteMapsTheResponse() = runBlocking {
        val fake = sourceWith(
            listOf(
                rowJson("m2", 2, 200, localId = "cm_2"),
                rowJson("m2b", 2, 200, localId = "cm_2"),
                rowJson("m3", 3, 300),
            )
        )
        fake.contextHandler = { _, _, _, _ ->
            """{"targetMessageId":"m2","targetSeq":2,"messages":[${rowJson("m2", 2, 200, localId = "cm_2")}]}"""
        }
        val api = api(fake)
        val preview = api.deleteMessage("s1", "m2", DeleteMessageRequest(mode = "message", expectedEpoch = 7, dryRun = true))
        assertTrue(fake.deleteCalls.isEmpty(), "dry run must not delete")
        assertEquals(2, preview.deletedCount)
        assertEquals(setOf("m2", "m2b"), preview.deletedMessageIds.toSet())
        assertEquals("projection_group", preview.expandedReason)
        assertEquals(7L, preview.epoch)

        fake.deleteResponse = """{"deletedMessageIds":["m2","m2b"],"deletedCount":2,"expandedReason":"projection_group"}"""
        val real = api.deleteMessage("s1", "m2", DeleteMessageRequest(mode = "message", expectedEpoch = 7, dryRun = false))
        assertEquals(listOf("s1:m2"), fake.deleteCalls)
        assertEquals(2, real.deletedCount)
        assertEquals(listOf("m2", "m2b"), real.deletedMessageIds)
        assertEquals("projection_group", real.expandedReason)
        assertEquals(7L, real.epoch)
    }

    @Test
    fun searchMapsHitsToLegacyMatchesAndCapsIncompleteFlag() = runBlocking {
        val fake = FakeMessagesSource()
        fake.searchResponse = """{"sessions":[],"messages":[
            {"sessionId":"s1","messageId":"m2","seq":2,"role":"assistant","snippet":"…match…","createdAt":200},
            {"sessionId":"s1","messageId":"m3","seq":3,"role":"user","snippet":"match","createdAt":300}
        ]}"""
        val response = api(fake).searchSessionContentMatches("s1", "match", limit = 2)
        assertEquals(listOf("m2", "m3"), response.matches.map { it.messageId })
        assertEquals("assistant", response.matches[0].role)
        assertTrue(response.matches[0].truncated, "a snippet ending in … marks truncation")
        assertEquals("user", response.matches[1].role)
        assertEquals(2, response.total)
        assertTrue(response.hasPotentiallyIncompleteResults)
    }

    @Test
    fun messagesOfOnePageKeepTheirRoleArrayAndMetadataFields() = runBlocking {
        // `DecryptedMessage.invokedAt` tri-state survives the projection.
        val fake = sourceWith(
            listOf(
                rowJson("q1", 1, 100, deliveryState = "queued", invokedAt = "null", localId = "cm_1"),
                rowJson("m2", 2, 200, role = "assistant", text = "answer", invokedAt = "null"),
            )
        )
        val response = api(fake).getMessages("s1", MessagesQuery.Latest(limit = 10))
        val queued = response.messages[0]
        assertEquals("cm_1", queued.localId)
        assertTrue(queued.invokedAt is OptionalField.Present)
        assertNull(queued.invokedAtOrNull)
        val answer = response.messages[1]
        assertEquals("assistant", CoreMessageProjection.projectMessageContent(answer.content, null).role)
        assertEquals("answer", CoreMessageProjection.projectMessageContent(answer.content, null).text)
    }
}