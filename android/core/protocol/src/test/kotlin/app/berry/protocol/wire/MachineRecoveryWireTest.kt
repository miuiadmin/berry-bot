package app.berry.protocol.wire

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * `GET /api/machines/:id/recovery` and `POST /api/machines/:id/upgrade-runner`
 * on the wire (RFC 002): the recovery ticket's shape as the Core's coordinator
 * words it, and the upgrade's `phase` — the field that keeps an "upgraded"
 * answer honest about verification still being owed.
 */
class MachineRecoveryWireTest {

    @Test
    fun `the recovery report decodes the hub's own items`() {
        val response = BerryJson.decodeFromString(
            MachineRecoveryResponse.serializer(),
            """{"items":[{"sessionId":"sess-1","status":"uncertain","reason":"restart_outcome_unknown",
                "attempts":2,"nextCheckAt":1737000000000,"updatedAt":1736999000000}]}""",
        )
        val item = response.items.single()
        assertEquals("sess-1", item.sessionId)
        assertEquals("uncertain", item.status)
        assertEquals("restart_outcome_unknown", item.reason)
        assertEquals(2, item.attempts)
        assertEquals(1737000000000L, item.nextCheckAt)
        assertEquals(1736999000000L, item.updatedAt)
        assertEquals(RecoveryItemStatus.UNCERTAIN, item.verdict)
    }

    @Test
    fun `a ticket with no check scheduled and no attempts decodes`() {
        val response = BerryJson.decodeFromString(
            MachineRecoveryResponse.serializer(),
            """{"items":[{"sessionId":"sess-2","status":"recovered","reason":"probe ok"}]}""",
        )
        val item = response.items.single()
        assertNull(item.nextCheckAt)
        assertEquals(0, item.attempts)
        assertEquals(RecoveryItemStatus.RECOVERED, item.verdict)
    }

    @Test
    fun `an empty report and an absent list are the same answer`() {
        assertEquals(0, BerryJson.decodeFromString(MachineRecoveryResponse.serializer(), """{"items":[]}""").items.size)
        assertEquals(0, BerryJson.decodeFromString(MachineRecoveryResponse.serializer(), """{}""").items.size)
    }

    @Test
    fun `every status the coordinator can say decodes as itself`() {
        val words = mapOf(
            "pending" to RecoveryItemStatus.PENDING,
            "executing" to RecoveryItemStatus.EXECUTING,
            "verifying" to RecoveryItemStatus.VERIFYING,
            "recovered" to RecoveryItemStatus.RECOVERED,
            "waiting" to RecoveryItemStatus.WAITING,
            "uncertain" to RecoveryItemStatus.UNCERTAIN,
            "attention" to RecoveryItemStatus.ATTENTION,
            "cancelled" to RecoveryItemStatus.CANCELLED,
        )
        for ((word, status) in words) {
            val item = BerryJson.decodeFromString(
                MachineRecoveryItem.serializer(),
                """{"sessionId":"s","status":"$word","reason":"r"}""",
            )
            assertEquals(status, item.verdict, word)
        }
        assertEquals(RecoveryItemStatus.entries.size, words.size)
    }

    @Test
    fun `a status this client does not know reads as no verdict never as recovered`() {
        assertNull(RecoveryItemStatus.fromWire("some-future-status"))
        assertNull(RecoveryItemStatus.fromWire(null))
        val item = BerryJson.decodeFromString(
            MachineRecoveryItem.serializer(),
            """{"sessionId":"s","status":"some-future-status","reason":"r"}""",
        )
        assertNull(item.verdict)
    }

    @Test
    fun `the upgrade answer carries its phase and an older runner carries none`() {
        val pending = BerryJson.decodeFromString(
            UpgradeRunnerResponse.serializer(),
            """{"status":"upgraded","currentVersion":"0.1.7","targetVersion":"0.1.8",
                "message":"Runner 0.1.8 owns the service lock; session verification pending",
                "handoffTriggered":true,"phase":"pending"}""",
        )
        assertEquals(UpgradeRunnerResponse.PHASE_PENDING, pending.phase)
        val legacy = BerryJson.decodeFromString(
            UpgradeRunnerResponse.serializer(),
            """{"status":"upgraded","currentVersion":"0.1.7","targetVersion":"0.1.8","message":"ok"}""",
        )
        assertNull(legacy.phase)
        // The constants stay the shared contract's three words.
        assertTrue(
            listOf(UpgradeRunnerResponse.PHASE_INSTALLED, UpgradeRunnerResponse.PHASE_PENDING, UpgradeRunnerResponse.PHASE_VERIFIED)
                .containsAll(listOf("installed", "pending", "verified")),
        )
    }
}
