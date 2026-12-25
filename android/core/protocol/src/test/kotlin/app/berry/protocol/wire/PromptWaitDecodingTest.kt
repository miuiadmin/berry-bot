package app.berry.protocol.wire

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull

/**
 * What a prompt waiting in a session's queue is waiting for, on the wire
 * (`QueuedPromptWaitSchema`, `shared/src/queuedWait.ts`): the event that says
 * it changed, and the two places that carry it — the session's detail and its
 * list row.
 */
class PromptWaitDecodingTest {

    private val sessionJson = """"id":"s1","namespace":"default","seq":1,"createdAt":1,"updatedAt":2,"active":true,
        "metadataVersion":0,"agentStateVersion":0,"thinking":true,"thinkingAt":2"""

    @Test
    fun `prompt-wait-changed says the whole of the wait`() {
        val event = assertIs<SyncEvent.PromptWaitChanged>(
            SyncEvents.parse(
                """{"type":"prompt-wait-changed","sessionId":"s1","wait":{"reason":"agent_turn","since":1000,"turnStartedAt":500,"lastProgressAt":null}}""",
            ),
        )
        assertEquals("s1", event.sessionId)
        assertNull(event.namespace)
        val wait = assertIs<PromptWait>(event.wait)
        assertEquals("agent_turn", wait.reason)
        assertEquals(1_000L, wait.since)
        assertEquals(500L, wait.turnStartedAt)
        // Said explicitly as null, and left out: both mean the hub has no measure of the turn's last output.
        assertNull(wait.lastProgressAt)
        assertNull(wait.attempts)

        val retrying = assertIs<SyncEvent.PromptWaitChanged>(SyncEvents.parse(
            """{"type":"prompt-wait-changed","namespace":"default","sessionId":"s1","wait":{"reason":"dispatching","since":1000,"attempts":2}}""",
        ))
        assertEquals("default", retrying.namespace)
        assertEquals(PromptWait(reason = "dispatching", since = 1_000, attempts = 2), retrying.wait)
    }

    @Test
    fun `a null wait means nothing waits any more, and a frame without its session is not an event`() {
        assertNull(assertIs<SyncEvent.PromptWaitChanged>(SyncEvents.parse("""{"type":"prompt-wait-changed","sessionId":"s1","wait":null}""")).wait)
        assertNull(assertIs<SyncEvent.PromptWaitChanged>(SyncEvents.parse("""{"type":"prompt-wait-changed","sessionId":"s1"}""")).wait)
        assertIs<SyncEvent.Unknown>(SyncEvents.parse("""{"type":"prompt-wait-changed"}"""))
        assertIs<SyncEvent.Unknown>(SyncEvents.parse("""{"type":"prompt-wait-changed","sessionId":42}"""))
        // A wait with nothing in it describes nothing.
        assertIs<SyncEvent.Unknown>(SyncEvents.parse("""{"type":"prompt-wait-changed","sessionId":"s1","wait":{}}"""))
    }

    @Test
    fun `a reason this build does not know still decodes`() {
        val wait = assertIs<PromptWait>(assertIs<SyncEvent.PromptWaitChanged>(SyncEvents.parse(
            """{"type":"prompt-wait-changed","sessionId":"s1","wait":{"reason":"a_reason_from_a_newer_hub","since":1}}""",
        )).wait)
        assertEquals("a_reason_from_a_newer_hub", wait.reason)
    }

    @Test
    fun `the session's detail and its list row carry it, and a hub that omits it decodes`() {
        val detail = BerryJson.decodeFromString<Session>("""{$sessionJson,"promptWait":{"reason":"dispatching","since":7,"attempts":2}}""")
        assertEquals(PromptWait(reason = "dispatching", since = 7, attempts = 2), detail.promptWait)
        assertNull(BerryJson.decodeFromString<Session>("{$sessionJson}").promptWait)
        assertNull(BerryJson.decodeFromString<Session>("""{$sessionJson,"promptWait":null}""").promptWait)

        val row = BerryJson.decodeFromString<SessionSummary>("""{"id":"s1","promptWait":{"reason":"agent_offline","since":1}}""")
        assertEquals(PromptWait(reason = "agent_offline", since = 1), row.promptWait)
        assertNull(BerryJson.decodeFromString<SessionSummary>("""{"id":"s1"}""").promptWait)
    }
}
