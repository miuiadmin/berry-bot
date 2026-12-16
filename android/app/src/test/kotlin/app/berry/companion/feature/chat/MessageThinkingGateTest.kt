package app.berry.companion.feature.chat

import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * Where the agent's working light shows, decided from the real send state — not the hub's
 * `thinking` flag alone, which reads true from the moment a prompt is merely *queued*:
 *
 * - while a reply has rows on screen, the light rides the window's last row;
 * - until its first word lands — from the moment a message is sent — it stands alone at the tail;
 * - a turn that ended, failed or was cancelled, and a prompt that is only queued and not sent,
 * light nothing, and the light never attaches to the previous round's reply.
 */
class MessageThinkingGateTest {
    private val phases = SendPhase.entries

    @Test
    fun `the light rides the row being written while the agent streams`() {
        assertTrue(ridesReplyBeingWritten(true, "assistant", null))
        assertTrue(ridesReplyBeingWritten(true, "assistant", SendPhase.Waiting))
        assertTrue(ridesReplyBeingWritten(true, "assistant", SendPhase.SteerRequesting))
        // The operator's own row (or an empty window) is never the reply being written.
        assertFalse(ridesReplyBeingWritten(true, "user", null))
        assertFalse(ridesReplyBeingWritten(true, null, null))
    }

    @Test
    fun `a queued prompt does not attach the light to the previous round`() {
        // The hub says thinking the moment a prompt is queued, but a waiting row that has not
        // been taken means the tail row is an earlier, settled reply.
        assertFalse(ridesReplyBeingWritten(true, "assistant", SendPhase.Sending))
        assertFalse(ridesReplyBeingWritten(true, "assistant", SendPhase.DeliveryPending))
        assertFalse(ridesReplyBeingWritten(true, "assistant", SendPhase.Parked))
        assertFalse(ridesReplyBeingWritten(true, "assistant", SendPhase.CompactionPending))
        assertFalse(ridesReplyBeingWritten(true, "assistant", SendPhase.OutcomeUnknown))
        assertFalse(ridesReplyBeingWritten(true, "assistant", SendPhase.Failed))
    }

    @Test
    fun `an ended failed or cancelled turn rides no light`() {
        for (phase in phases + listOf(null)) {
            assertFalse(ridesReplyBeingWritten(false, "assistant", phase), "phase=$phase")
        }
    }

    @Test
    fun `a prompt on its way lights the tail before the first word`() {
        // From the moment the message is sent — still on this device's wire, before the hub
        // says anything about the queue — and through the echo, until the agent takes it.
        assertTrue(awaitsFirstWord(false, "assistant", false, SendPhase.Sending))
        assertTrue(awaitsFirstWord(false, null, false, SendPhase.Sending))
        assertTrue(awaitsFirstWord(true, "assistant", false, SendPhase.Sending))
        // The prompt was taken; the first word of the answer has not arrived.
        assertTrue(awaitsFirstWord(true, "user", false, null))
        // A turn is already under way (the row waits behind it, or steers it) and its reply
        // has not put a word on screen yet.
        assertTrue(awaitsFirstWord(true, "user", false, SendPhase.Waiting))
        assertTrue(awaitsFirstWord(true, "user", false, SendPhase.SteerRequesting))
    }

    @Test
    fun `a queued unsent or failed prompt lights nothing`() {
        for (tailRole in listOf<String?>(null, "user", "assistant")) {
            assertFalse(awaitsFirstWord(true, tailRole, false, SendPhase.Parked), "tailRole=$tailRole")
            assertFalse(awaitsFirstWord(true, tailRole, false, SendPhase.DeliveryPending), "tailRole=$tailRole")
            assertFalse(awaitsFirstWord(true, tailRole, false, SendPhase.CompactionPending), "tailRole=$tailRole")
            assertFalse(awaitsFirstWord(true, tailRole, false, SendPhase.OutcomeUnknown), "tailRole=$tailRole")
            assertFalse(awaitsFirstWord(true, tailRole, false, SendPhase.Failed), "tailRole=$tailRole")
        }
        // A failed send is a thread row, not a wait: it is not being answered.
        assertFalse(awaitsFirstWord(true, "user", true, null))
        // A failed row left above does not darken a newer send on its way out.
        assertTrue(awaitsFirstWord(true, "user", true, SendPhase.Sending))
        // An idle tail with nothing on its way says nothing either.
        assertFalse(awaitsFirstWord(false, "user", false, null))
        assertFalse(awaitsFirstWord(true, null, false, null))
    }

    @Test
    fun `once the first word lands only the reply's own row carries the light`() {
        // The prompt was taken and the tail still says so …
        assertTrue(awaitsFirstWord(true, "user", false, null))
        assertFalse(ridesReplyBeingWritten(true, "user", null))
        // … then the reply's first block arrives: the standalone light goes, the row's stays —
        // exactly one light, not one per round.
        assertFalse(awaitsFirstWord(true, "assistant", false, null))
        assertTrue(ridesReplyBeingWritten(true, "assistant", null))
    }

    @Test
    fun `the two placements are exclusive whatever the state`() {
        for (thinking in listOf(true, false)) {
            for (tailRole in listOf<String?>(null, "user", "assistant", "system")) {
                for (tailFailed in listOf(true, false)) {
                    for (phase in phases + listOf(null)) {
                        val rides = ridesReplyBeingWritten(thinking, tailRole, phase)
                        val awaits = awaitsFirstWord(thinking, tailRole, tailFailed, phase)
                        assertFalse(
                            rides && awaits,
                            "both lights: thinking=$thinking tailRole=$tailRole tailFailed=$tailFailed phase=$phase",
                        )
                    }
                }
            }
        }
    }
}
