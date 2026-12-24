package app.berry.protocol.chat

import app.berry.protocol.wire.isSessionTaskMessageLocalId
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * The protocol's one rule for "a prompt a task inserted" (web
 * `isSessionTaskMessageLocalId`, `shared/src/sessionTasks.ts`): the `berry-task:`
 * `localId` prefix. The queued row and the sent bubble read the same rule —
 * the task tracks such a row, so it offers Skip, never Edit, Steer, or a
 * manual "send now".
 */
class SessionTaskMessageRuleTest {
    @Test
    fun `recognizes every task message localId`() {
        assertTrue(isSessionTaskMessageLocalId("berry-task:t1:1"))
        assertTrue(isSessionTaskMessageLocalId("berry-task:abc:12"))
        // The prefix is the whole rule: any task id and run number ride behind it.
        assertTrue(isSessionTaskMessageLocalId("berry-task:"))
    }

    @Test
    fun `refuses everything else`() {
        assertFalse(isSessionTaskMessageLocalId("berry-job-wake:abc:3"))
        assertFalse(isSessionTaskMessageLocalId("local-4"))
        assertFalse(isSessionTaskMessageLocalId("BERRY-TASK:t1:1"))
        assertFalse(isSessionTaskMessageLocalId(""))
        assertFalse(isSessionTaskMessageLocalId(null))
    }
}
