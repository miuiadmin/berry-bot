package app.berry.protocol.wire

import java.util.UUID
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotEquals

class SessionCommandsTest {
    @Test
    fun rejectsAnotherOperationsResult() {
        val wrong = """{"contract":1,"sessionId":"s","commandId":"test-command-0001","kind":"cancel","state":"completed","result":{"status":"steered","localId":"m"}}"""
        assertFailsWith<IllegalArgumentException> { BerryJson.decodeFromString<SessionCommandReceipt>(wrong) }
        assertEquals("completed", BerryJson.decodeFromString<SessionCommandReceipt>(wrong.replace("steered", "cancelled")).state)
    }

    @Test
    fun strictIndependentVersion() {
        for (value in listOf("1", "true", "\"1\"", "null", "2", "{}", "[]")) {
            val caps = BerryJson.decodeFromString<HubCapabilities>("""{"sessionCommands":$value}""")
            assertEquals(value == "1", caps.supportsSessionCommands)
        }
        assertEquals(false, HubCapabilities().supportsSessionCommands)
    }

    @Test
    fun sendKeyUsesUtf8AndOthersAreIndependent() {
        assertEquals("4c6e03ad208cf16e56360300d84ca948e5c510305a6c7f1a0a0175dcf77aa0a4", sessionCommandId("你好"))
        val id = sessionCommandId()
        assertEquals(id, UUID.fromString(id).toString())
        assertNotEquals(id, sessionCommandId())
        for (valid in listOf("_-".repeat(8), "B".repeat(128))) requireSessionCommandId(valid)
        for (invalid in listOf("a".repeat(15), "b".repeat(129), "invalid/path/0123456")) {
            assertFailsWith<IllegalArgumentException> { requireSessionCommandId(invalid) }
        }
    }
}
