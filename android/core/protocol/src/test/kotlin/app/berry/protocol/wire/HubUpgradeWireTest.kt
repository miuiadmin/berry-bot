package app.berry.protocol.wire

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The Core's own upgrade on the wire (the Kotlin mirror of
 * `UpgradeRunnerRequestSchema.mode`, `HubUpgradeRequestSchema`,
 * `HubUpgradeStatusSchema`): the mode field that older senders never sent,
 * the request bodies of the three `hub-upgrade` endpoints, and the status
 * that must decode every phase the Core can publish — including a word this
 * build has never heard — without ever failing the whole payload.
 */
class HubUpgradeWireTest {

    @Test
    fun `the upgrade-runner mode rides the body only when said`() {
        // Absent mode: the body an older sender sent, byte for byte.
        val legacy = BerryJson.encodeToString(
            UpgradeRunnerRequest.serializer(),
            UpgradeRunnerRequest(version = "0.1.8", force = true),
        )
        assertEquals("""{"version":"0.1.8","force":true}""", legacy)

        // Each mode is its own wire word; null stays off the body.
        val idle = BerryJson.encodeToString(
            UpgradeRunnerRequest.serializer(),
            UpgradeRunnerRequest(mode = UpgradeModes.IDLE),
        )
        assertEquals("""{"mode":"idle"}""", idle)
        val forced = BerryJson.encodeToString(
            UpgradeRunnerRequest.serializer(),
            UpgradeRunnerRequest(mode = UpgradeModes.FORCED),
        )
        assertEquals("""{"mode":"forced"}""", forced)
    }

    @Test
    fun `the hub-upgrade request omits everything it was not asked`() {
        // An empty ask is the idle default with nothing started (check absent).
        assertEquals(
            "{}",
            BerryJson.encodeToString(HubUpgradeRequest.serializer(), HubUpgradeRequest()),
        )
        // The check ask: mode off the body, check on.
        assertEquals(
            """{"check":true}""",
            BerryJson.encodeToString(HubUpgradeRequest.serializer(), HubUpgradeRequest(check = true)),
        )
        // A forced start of a named release.
        assertEquals(
            """{"version":"0.2.11","mode":"forced"}""",
            BerryJson.encodeToString(
                HubUpgradeRequest.serializer(),
                HubUpgradeRequest(version = "0.2.11", mode = UpgradeModes.FORCED),
            ),
        )
    }

    @Test
    fun `every phase the core can publish decodes as itself`() {
        val words = mapOf(
            "idle" to HubUpgradePhase.IDLE,
            "planning" to HubUpgradePhase.PLANNING,
            "downloading" to HubUpgradePhase.DOWNLOADING,
            "verifying" to HubUpgradePhase.VERIFYING,
            "waiting_idle" to HubUpgradePhase.WAITING_IDLE,
            "stopping" to HubUpgradePhase.STOPPING,
            "switching" to HubUpgradePhase.SWITCHING,
            "starting" to HubUpgradePhase.STARTING,
            "verifying_public" to HubUpgradePhase.VERIFYING_PUBLIC,
            "done" to HubUpgradePhase.DONE,
            "failed" to HubUpgradePhase.FAILED,
            "rolled_back" to HubUpgradePhase.ROLLED_BACK,
        )
        for ((word, phase) in words) {
            val status = BerryJson.decodeFromString(
                HubUpgradeStatus.serializer(),
                """{"phase":"$word","mode":"idle","currentVersion":"0.2.10",
                    "startedAt":1,"updatedAt":2,"message":"m"}""",
            )
            assertEquals(phase, status.phaseVerdict, word)
        }
        assertEquals(HubUpgradePhase.entries.size, words.size)
        assertNull(HubUpgradePhase.fromWire("some-future-phase"))
        assertNull(HubUpgradePhase.fromWire(null))
    }

    @Test
    fun `a status this client does not fully know still decodes`() {
        // A future phase word and unknown fields: the payload decodes, the
        // verdict reads as null, and the word is not folded into any verdict —
        // but it is not `idle` either, so the wait stays live (the page keeps
        // asking instead of freezing on a half-understood answer).
        val status = BerryJson.decodeFromString(
            HubUpgradeStatus.serializer(),
            """{"phase":"future-phase","mode":"forced","currentVersion":"0.2.10",
                "targetVersion":"0.2.11","startedAt":100,"updatedAt":200,
                "message":"m","someNewField":true}""",
        )
        assertNull(status.phaseVerdict)
        assertEquals(UpgradeModes.FORCED, status.modeVerdict)
        assertTrue(status.live)
        assertFalse(status.settled)
        assertFalse(status.idle)

        // A future mode word is tolerated the same way.
        val futureMode = BerryJson.decodeFromString(
            HubUpgradeStatus.serializer(),
            """{"phase":"done","mode":"future","currentVersion":"0.2.10"}""",
        )
        assertNull(futureMode.modeVerdict)
        assertTrue(futureMode.settled)
    }

    @Test
    fun `a partial status decodes with the defaults`() {
        // The Core's statuses are complete on the wire, but this client's
        // decode is tolerant anyway (coerceInputValues / defaults): an
        // idle answer with nothing but the phase.
        val status = BerryJson.decodeFromString(
            HubUpgradeStatus.serializer(),
            """{"phase":"idle","currentVersion":"0.2.10","message":"No upgrade has run"}""",
        )
        assertTrue(status.idle)
        assertFalse(status.live)
        assertNull(status.targetVersion)
        assertEquals(UpgradeModes.IDLE, status.modeVerdict)
        assertEquals(0L, status.startedAt)
    }

    @Test
    fun `the live-set rules of the fold`() {
        fun phaseOf(word: String) = HubUpgradePhase.fromWire(word)
        // Every running phase is live, waiting_idle included (a designed wait).
        listOf("planning", "downloading", "verifying", "waiting_idle", "stopping", "switching", "starting", "verifying_public")
            .forEach { word -> assertTrue(phaseOf(word)!!.isLive, "$word is work in flight") }
        // idle and the three verdicts are not.
        listOf("idle", "done", "failed", "rolled_back")
            .forEach { word -> assertFalse(phaseOf(word)!!.isLive, "$word is not live") }
        // The derived flags off a status.
        val waiting = BerryJson.decodeFromString(
            HubUpgradeStatus.serializer(),
            """{"phase":"waiting_idle","mode":"idle","currentVersion":"0.2.10",
                "targetVersion":"0.2.11","startedAt":1,"updatedAt":2,"message":"m"}""",
        )
        assertTrue(waiting.waitingIdle)
        assertTrue(waiting.live)
        assertFalse(waiting.settled)
        // A forced upgrade is past deciding: waiting_idle + forced is not cancellable.
        val forcedWaiting = waiting.copy(mode = UpgradeModes.FORCED)
        assertTrue(forcedWaiting.waitingIdle)
    }

    @Test
    fun `the check answer decodes its three fields`() {
        val check = BerryJson.decodeFromString(
            HubUpgradeCheck.serializer(),
            """{"currentVersion":"0.2.10","targetVersion":"0.2.11",
                "message":"A newer release 0.2.11 is available"}""",
        )
        assertEquals("0.2.10", check.currentVersion)
        assertEquals("0.2.11", check.targetVersion)
        assertEquals("A newer release 0.2.11 is available", check.message)

        val none = BerryJson.decodeFromString(
            HubUpgradeCheck.serializer(),
            """{"currentVersion":"0.2.10","targetVersion":null,
                "message":"No verified OTA manifest was reachable"}""",
        )
        assertNull(none.targetVersion)

        val cancelled = BerryJson.decodeFromString(
            HubUpgradeCancelResponse.serializer(),
            """{"cancelled":true}""",
        )
        assertTrue(cancelled.cancelled)
    }

    @Test
    fun `the upgrade-runner request still tolerates what it does not know`() {
        // An older field this build has no use for must not break the decode
        // (BerryJson's ignoreUnknownKeys), and the mode round-trips.
        val decoded = BerryJson.decodeFromString(
            UpgradeRunnerRequest.serializer(),
            """{"version":"0.1.8","force":true,"check":false,"mode":"forced","futureField":1}""",
        )
        assertEquals("0.1.8", decoded.version)
        assertEquals(true, decoded.force)
        assertEquals(false, decoded.check)
        assertEquals(UpgradeModes.FORCED, decoded.mode)
    }
}
