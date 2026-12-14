package app.berry.protocol.wire

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * `heartbeat.data.timeline` — the optional timeline-recovery marker
 * (`{contract: 1, sessionId, stamp}`, `stamp` = 32 lowercase hex). Old hubs
 * omit it; a marker this client cannot act on (unknown contract, missing
 * session, malformed stamp) must degrade to "no marker" while keeping the
 * heartbeat itself decodable — the frame is still the watchdog's food and the
 * hub clock's sample.
 */
class HeartbeatTimelineWireTest {

    private val stamp = "0123456789abcdef0123456789abcdef"

    private fun heartbeatJson(data: String) =
        """{"type":"heartbeat","namespace":"default","data":{$data}}"""

    private fun timelineJson(vararg fields: String) =
        heartbeatJson(""""timestamp":1000,"timeline":{${fields.joinToString(",")}}""")

    private fun marker(event: SyncEvent): SyncEvent.Heartbeat.Timeline? =
        assertIs<SyncEvent.Heartbeat>(event).data?.timeline

    @Test
    fun `a session heartbeat carries its timeline marker`() {
        val marker = marker(SyncEvents.parse(timelineJson(""""contract":1""", """"sessionId":"s-1"""", """"stamp":"$stamp"""")))
        assertEquals(SyncEvent.Heartbeat.Timeline(contract = 1, sessionId = "s-1", stamp = stamp), marker)
        assertTrue(marker!!.isWellFormed)
    }

    @Test
    fun `old hubs omit the marker and the heartbeat stays decodable`() {
        val event = SyncEvents.parse(heartbeatJson(""""timestamp":1755000000000"""))
        val heartbeat = assertIs<SyncEvent.Heartbeat>(event)
        assertEquals(1_755_000_000_000L, heartbeat.data?.timestamp)
        assertNull(heartbeat.data?.timeline)
    }

    @Test
    fun `an unknown contract drops the marker but keeps the heartbeat`() {
        val event = SyncEvents.parse(timelineJson(""""contract":2""", """"sessionId":"s-1"""", """"stamp":"$stamp""""))
        val heartbeat = assertIs<SyncEvent.Heartbeat>(event)
        assertEquals(1000L, heartbeat.data?.timestamp)
        assertNull(marker(event))
    }

    @Test
    fun `a malformed stamp drops the marker but keeps the heartbeat`() {
        for (stamp in listOf("XYZ", stamp.drop(1), stamp.uppercase(), "0x$stamp")) {
            val event = SyncEvents.parse(timelineJson(""""contract":1""", """"sessionId":"s-1"""", """"stamp":"$stamp""""))
            val heartbeat = assertIs<SyncEvent.Heartbeat>(event)
            assertEquals(1000L, heartbeat.data?.timestamp)
            assertNull(marker(event))
        }
    }

    @Test
    fun `a marker without a session drops itself but keeps the heartbeat`() {
        val event = SyncEvents.parse(timelineJson(""""contract":1""", """"stamp":"$stamp""""))
        val heartbeat = assertIs<SyncEvent.Heartbeat>(event)
        assertEquals(1000L, heartbeat.data?.timestamp)
        assertNull(marker(event))
    }

    @Test
    fun `future fields inside the marker are ignored`() {
        val event = SyncEvents.parse(timelineJson(""""contract":1""", """"sessionId":"s-1"""", """"stamp":"$stamp"""", """"cursorHint":"later""""))
        assertEquals("s-1", marker(event)?.sessionId)
    }

    @Test
    fun `a type-broken marker is stripped and the frame keeps its timestamp`() {
        // The strict-typed filter runs before deserialization: a marker whose
        // fields carry wrong types would fail the whole heartbeat decode and
        // cost the frame its `data.timestamp` — the hub clock sample. It must
        // be stripped instead, leaving the old-hub heartbeat shape.
        for (marker in listOf(
            """"stamp":32""",
            """"contract":"1"""",
            """"sessionId":7""",
            """"timeline":"0123456789abcdef0123456789abcdef"""",
            """"timeline":[1,"s-1","$stamp"]""",
            """"timeline":null""",
        )) {
            val event = SyncEvents.parse(heartbeatJson(""""timestamp":1755000000000,$marker"""))
            val heartbeat = assertIs<SyncEvent.Heartbeat>(event)
            assertEquals(1_755_000_000_000L, heartbeat.data?.timestamp)
            assertNull(heartbeat.data?.timeline)
        }
    }
}
