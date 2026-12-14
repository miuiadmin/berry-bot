package app.berry.data.send

import kotlin.io.path.createTempDirectory
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.test.runTest

class ScopedSendStoreTest {
    @Test fun `same local id never crosses hub namespaces or users after restart`() = runTest {
        val dir = createTempDirectory().toFile()
        try {
            val legacy = dir.resolve("send-outbox.json")
            val first = SendOutbox(scopedSendStore(legacy, 42, "alpha"), backgroundScope)
            first.remember(OutboxSendInput("session", "message", "local", 1))
            first.markAttempted("session", "local", command = true)
            assertTrue(scopedSendStore(legacy, 42, "beta").load().isEmpty())
            assertTrue(scopedSendStore(legacy, 43, "alpha").load().isEmpty())
            assertTrue(scopedSendStore(legacy, null, "alpha").load().isEmpty())
            val after = scopedSendStore(legacy, 42, "alpha").load().single()
            assertTrue(after.commandAttempt)
            assertEquals("message", after.input.text)
        } finally { dir.deleteRecursively() }
    }
}
