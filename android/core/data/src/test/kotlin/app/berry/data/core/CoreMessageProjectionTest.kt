package app.berry.data.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Message projection tests ported from the web core-bridge message tests
 * (`web/src/core-bridge/projections.test.ts` "message projections").
 */
class CoreMessageProjectionTest {
    private fun obj(text: String): JsonObject = Json.parseToJsonElement(text).jsonObject

    private fun ctx(now: Long = 0): CoreProjection.ProjectionContext =
        CoreProjection.ProjectionContext(now = now)

    @Test
    fun wrapsRestUserAssistantSystemTextRowsIntoLegacyEnvelopes() {
        val user = CoreMessageProjection.projectMessageRow(
            obj("""{"id":"m1","seq":1,"localId":"l1","role":"user","content":{"type":"text","text":"hello"},"createdAt":10,"invokedAt":null,"deliveryState":"dispatched"}"""),
            ctx(999),
        )
        assertEquals("m1", user.id)
        assertEquals(1L, user.seq)
        assertEquals("l1", user.localId)
        assertEquals(obj("""{"role":"user","content":{"type":"text","text":"hello"}}"""), user.content)
        assertEquals(10L, user.createdAt)
        assertEquals(10L, user.invokedAtOrNull)
        assertEquals("user", CoreMessageProjection.projectMessageContent(obj("""{"type":"text","text":"hello"}"""), "user").role)

        val assistant = CoreMessageProjection.projectMessageRow(
            obj("""{"id":"m2","seq":2,"localId":null,"role":"assistant","content":{"type":"text","text":"hi there"},"createdAt":20,"deliveryState":"queued"}"""),
        )
        val assistantProjection = CoreMessageProjection.projectMessageContent(obj("""{"type":"text","text":"hi there"}"""), "assistant")
        assertEquals("assistant", assistantProjection.role)
        assertEquals("hi there", assistantProjection.text)
        assertEquals(
            obj(
                """{"role":"agent","content":{"type":"output","data":{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"hi there"}]}}}}"""
            ),
            assistant.content,
        )
        assertEquals("queued", assistant.deliveryState)

        val system = CoreMessageProjection.projectMessageRow(
            obj("""{"id":"m3","role":"system","content":{"type":"text","text":"notice"},"createdAt":30}"""),
        )
        assertEquals(
            obj("""{"role":"agent","content":{"type":"event","data":{"type":"message","message":"notice"}}}"""),
            system.content,
        )
    }

    @Test
    fun dispatchedUserRowsAreSettledTimelineRows() {
        val delivered = CoreMessageProjection.projectMessageRow(
            obj("""{"id":"local-abc","seq":303619744,"localId":"local-abc","role":"user","content":{"type":"text","text":"hello from live hub"},"createdAt":500,"invokedAt":null,"deliveryState":"dispatched"}"""),
        )
        assertEquals("local-abc", delivered.id)
        assertEquals(303619744L, delivered.seq)
        assertNull(delivered.localId, "optimistic localId is dropped once the agent took the prompt")
        assertEquals(500L, delivered.invokedAtOrNull)

        val queued = CoreMessageProjection.projectMessageRow(
            obj("""{"id":"local-queued","localId":"local-queued","role":"user","content":{"type":"text","text":"still queued"},"createdAt":600,"deliveryState":"queued"}"""),
        )
        assertEquals("local-queued", queued.localId)
        assertTrue(queued.invokedAt is app.berry.protocol.wire.OptionalField.Present)
        assertNull(queued.invokedAtOrNull)

        val imported = CoreMessageProjection.projectMessageRow(
            obj("""{"id":"local-old","localId":"local-old","role":"user","content":{"type":"text","text":"a month ago"},"createdAt":800,"invokedAt":810,"deliveryState":"queued"}"""),
        )
        assertEquals("local-old", imported.id)
        assertNull(imported.localId)
        assertEquals(810L, imported.invokedAtOrNull)

        val invokedState = CoreMessageProjection.projectMessageRow(
            obj("""{"id":"local-invoked","localId":"local-invoked","role":"user","content":{"type":"text","text":"taken, time unknown"},"createdAt":820,"invokedAt":null,"deliveryState":"invoked"}"""),
        )
        assertNull(invokedState.localId)
        assertEquals(820L, invokedState.invokedAtOrNull)

        val cases = listOf(
            "lost" to "lost",
            "unverified" to "unknown",
            "absent" to "absent",
            "indeterminate" to null,
        )
        for ((state, verdict) in cases) {
            val row = CoreMessageProjection.projectMessageRow(
                obj("""{"id":"local-$state","localId":"local-$state","role":"user","content":{"type":"text","text":"unsent"},"createdAt":900,"invokedAt":null,"deliveryState":"$state"}"""),
            )
            assertEquals("indeterminate", row.deliveryState, state)
            assertNull(row.invokedAtOrNull, state)
            assertEquals(verdict, row.deliveryVerdict, state)
        }
    }

    @Test
    fun mapsUserAttachmentsFromAttachmentRefToLegacyAttachmentMetadata() {
        val row = CoreMessageProjection.projectMessageRow(
            obj("""{"id":"m4","role":"user","content":{"type":"text","text":"see file","attachments":[{"fileId":"f1","filename":"a.png","mime":"image/png","size":123}]},"createdAt":40}"""),
        )
        assertEquals(
            obj("""{"role":"user","content":{"type":"text","text":"see file","attachments":[{"id":"f1","filename":"a.png","mimeType":"image/png","size":123,"path":"f1","hasPreview":true}]}}"""),
            row.content,
        )
    }

    @Test
    fun passesLegacyRawAndRoleWrappedEnvelopesThrough() {
        val raw = obj("""{"role":"user","content":{"type":"text","text":"old text"},"meta":{"sentFrom":"cli"}}""")
        val legacy = CoreMessageProjection.projectMessageRow(
            obj("""{"id":"m5","role":"user","content":{"type":"legacy","raw":{"role":"user","content":{"type":"text","text":"old text"},"meta":{"sentFrom":"cli"}}},"createdAt":50}"""),
        )
        assertEquals(raw, legacy.content)

        val wrapped = obj("""{"role":"agent","content":{"type":"output","data":{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"wrapped"}]}}}}""")
        val wrappedRow = buildJsonObject {
            put("id", "m6")
            put("role", "assistant")
            put("content", wrapped)
            put("createdAt", 60)
        }
        val passthrough = CoreMessageProjection.projectMessageRow(wrappedRow)
        assertEquals(wrapped, passthrough.content)
    }

    @Test
    fun toleratesMissingFieldsUnknownRolesAndStringContent() {
        val empty = CoreMessageProjection.projectMessageRow(obj("{}"), ctx(77))
        assertEquals("message:0", empty.id)
        assertNull(empty.seq)
        assertNull(empty.localId)
        assertEquals(77L, empty.createdAt)
        assertNull(empty.invokedAtOrNull)
        assertEquals(
            obj("""{"role":"agent","content":{"type":"output","data":{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":""}]}}}}"""),
            empty.content,
        )

        val unknownProjection = CoreMessageProjection.projectMessageContent(obj("""{"foo":"bar"}"""), "alien")
        assertEquals("assistant", unknownProjection.role)
        assertEquals("""{"foo":"bar"}""", unknownProjection.text)

        val indeterminate = CoreMessageProjection.projectMessageRow(
            obj("""{"id":"i1","role":"user","content":"string content","deliveryState":"indeterminate"}"""),
        )
        assertEquals("indeterminate", indeterminate.deliveryState)
        assertEquals(obj("""{"role":"user","content":{"type":"text","text":"string content"}}"""), indeterminate.content)

        val localIdFallback = CoreMessageProjection.projectMessageRow(
            obj("""{"localId":"lid","role":"user","content":{"type":"text","text":"x"}}"""),
        )
        assertEquals("lid", localIdFallback.id)
    }

    @Test
    fun projectsCoreTimelineMessages() {
        val assistant = CoreMessageProjection.projectCoreMessage(
            obj("""{"id":"c1","role":"assistant","kind":"message","text":"done","seq":9,"timestamp":1100,"streamId":"st1","localId":"loc1"}"""),
        )
        assertEquals("c1", assistant.id)
        assertEquals(9L, assistant.seq)
        assertEquals("loc1", assistant.localId)
        assertEquals(1100L, assistant.createdAt)
        assertNull(assistant.invokedAtOrNull)
        assertEquals(
            obj(
                """{"role":"agent","content":{"type":"output","data":{"type":"assistant","streamId":"st1","message":{"role":"assistant","content":[{"type":"text","text":"done"}]}}}}"""
            ),
            assistant.content,
        )

        val thinking = CoreMessageProjection.projectCoreMessage(
            obj("""{"id":"c2","role":"assistant","kind":"thinking","text":"hmm","timestamp":1000}"""),
        )
        assertEquals(
            obj("""{"role":"agent","content":{"type":"output","data":{"type":"assistant","message":{"role":"assistant","content":[{"type":"thinking","thinking":"hmm"}]}}}}"""),
            thinking.content,
        )

        val user = CoreMessageProjection.projectCoreMessage(obj("""{"id":"c3","role":"user","text":"ask","timestamp":900}"""))
        assertEquals(obj("""{"role":"user","content":{"type":"text","text":"ask"}}"""), user.content)

        val missing = CoreMessageProjection.projectCoreMessage(obj("{}"), ctx(42))
        assertEquals("core-message:0", missing.id)
        assertEquals(42L, missing.createdAt)

        val view = obj(
            """{"sessionId":"s1","messages":[{"id":"core-m1","role":"assistant","kind":"message","text":"hello there","seq":9,"timestamp":1100},{"id":"core-m2","role":"assistant","kind":"thinking","text":"pondering","seq":8,"timestamp":1000},{"id":"core-m3","role":"user","text":"do it","localId":"u1","timestamp":900}]}"""
        )
        val viewMessages = CoreMessageProjection.projectViewMessages(view)
        assertEquals(3, viewMessages.size)
        assertEquals("core-m1", viewMessages[0].id)
        assertEquals(
            obj("""{"role":"user","content":{"type":"text","text":"do it"}}"""),
            viewMessages[2].content,
        )
        assertTrue(CoreMessageProjection.projectViewMessages(null).isEmpty())
    }

    @Test
    fun projectMessagesDropsCancelledRowsAndSortsByPosition() {
        val rows = listOf(
            obj("""{"id":"b","seq":3,"role":"user","content":{"type":"text","text":"later"},"createdAt":200,"deliveryState":"sent"}"""),
            obj("""{"id":"c","seq":2,"role":"user","content":{"type":"text","text":"cancelled"},"createdAt":150,"deliveryState":"cancelled"}"""),
            obj("""{"id":"a","seq":1,"role":"user","content":{"type":"text","text":"first"},"createdAt":100,"deliveryState":"sent"}"""),
        )
        val messages = CoreMessageProjection.projectMessages(rows)
        assertEquals(listOf("a", "b"), messages.map { it.id })
        assertFalse(messages.any { it.id == "c" }, "a cancelled prompt is not a row of the conversation")
    }
}