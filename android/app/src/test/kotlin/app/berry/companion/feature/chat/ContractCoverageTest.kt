package app.berry.companion.feature.chat

import app.berry.protocol.wire.DeliveryVerdicts
import app.berry.protocol.wire.PromptWait
import app.berry.protocol.wire.QueuedPromptWaitReasons
import app.berry.protocol.wire.SessionTaskErrorCodes
import app.berry.protocol.wire.SessionTaskWaitingReasons
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The generated contracts, walked rather than trusted.
 *
 * `bun run gen:contracts` keeps the Kotlin constants equal to `shared/`, and the pitfalls gate keeps a verdict `when`
 * from hiding a case behind `else`. This is the third leg: every value the protocol defines has a sentence here, so a new
 * code or verdict fails this test the moment it is added to `shared/` — instead of quietly reading "sending failed" (a
 * task) or "delivery unverified" (a verdict) as it did in 0.2.9→0.2.22.
 */
class ContractCoverageTest {

    @Test
    fun `every task error code has its own sentence`() {
        val sendFailed = taskErrorRes(SessionTaskErrorCodes.SEND_FAILED)
        val missing = SessionTaskErrorCodes.ALL.filter { code ->
            val res = taskErrorRes(code)
            res == 0 || (code != SessionTaskErrorCodes.SEND_FAILED && res == sendFailed)
        }
        assertTrue("codes with no sentence of their own: $missing", missing.isEmpty())
    }

    @Test
    fun `the verdict list is the protocol's, in its order`() {
        // An equality on the whole list: `containsAll` passed when a sixth verdict was added, and it did not check the
        // order the wire documents (2026-12-18 review).
        assertEquals(listOf("invoked", "held", "absent", "lost", "unknown"), DeliveryVerdicts.ALL)
    }

    @Test
    fun `every waiting reason the protocol defines has its own sentence`() {
        val sentences = SessionTaskWaitingReasons.ALL.associateWith { waitingReasonRes(it) }
        assertTrue("a reason has no sentence: $sentences", sentences.values.none { it == 0 })
        assertEquals("two reasons share one sentence: $sentences", SessionTaskWaitingReasons.ALL.size, sentences.values.toSet().size)
    }

    @Test
    fun `a reason this build does not know still says something`() {
        assertNotEquals(0, waitingReasonRes("a_reason_from_a_newer_hub"))
    }

    @Test
    fun `the prompt wait reasons are the protocol's, in its order`() {
        assertEquals(
            listOf("agent_turn", "awaiting_user", "agent_starting", "agent_offline", "session_archived", "dispatching"),
            QueuedPromptWaitReasons.ALL,
        )
    }

    @Test
    fun `every reason a prompt can wait has its own sentence`() {
        val sentences = QueuedPromptWaitReasons.ALL.associateWith { reason ->
            promptWaitWords(PromptWait(reason = reason, since = 1_000L), now = 2_000L)?.res ?: 0
        }
        assertTrue("a reason has no sentence: $sentences", sentences.values.none { it == 0 })
        assertEquals("two reasons share one sentence: $sentences", QueuedPromptWaitReasons.ALL.size, sentences.values.toSet().size)
    }

    @Test
    fun `a reason this build does not know says nothing, so the row reads its age as before`() {
        val unknown = PromptWait(reason = "a_reason_from_a_newer_hub", since = 1_000L)
        assertNull(promptWaitWords(unknown, now = 2_000L))
        assertNull(promptWaitNextChangeAt(unknown, now = 2_000L))
    }
}
