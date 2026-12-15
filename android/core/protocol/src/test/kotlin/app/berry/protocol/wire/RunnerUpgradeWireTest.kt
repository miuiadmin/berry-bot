package app.berry.protocol.wire

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * `machine.runnerState.upgrade` on the wire (the Kotlin mirror of the shared
 * `RunnerStateSchema.upgrade` field): decoding every phase the manager
 * publishes, staying null on an older runner / older Core, and the pure
 * readings every client surface folds the same way — the same-pid active
 * manager rule, the 4-minute staleness that turns into verification, and the
 * generation identity that retires a replaced process's records.
 */
class RunnerUpgradeWireTest {

    private fun machineJson(
        runnerPid: Int?,
        upgrade: String?,
        cliVersion: String = "0.1.7",
        status: String = "running",
        active: Boolean = true,
    ): String = """
        {"id":"m-1","namespace":"ns","seq":1,"createdAt":1,"updatedAt":1,
         "active":$active,"activeAt":1,"metadataVersion":1,"runnerStateVersion":1,
         "metadata":{"host":"mac.local","platform":"darwin","happyCliVersion":"$cliVersion"},
         "runnerState":{"status":"$status","pid":$runnerPid,
         ${upgrade?.let { """"upgrade":$it,""" } ?: ""}
         "httpPort":8080,"startedAt":100}}
    """.trimIndent()

    private fun decode(json: String): Machine =
        BerryJson.decodeFromString(Machine.serializer(), json)

    private val liveRecord = """
        {"phase":"installing","targetVersion":"0.1.8",
         "startedAt":1737000000000,"updatedAt":1737000100000,"pid":4242}
    """.trimIndent()

    @Test
    fun `every phase the manager can publish decodes as itself`() {
        val words = mapOf(
            "checking" to RunnerUpgradePhase.CHECKING,
            "installing" to RunnerUpgradePhase.INSTALLING,
            "waiting_idle" to RunnerUpgradePhase.WAITING_IDLE,
            "switching" to RunnerUpgradePhase.SWITCHING,
            "manual" to RunnerUpgradePhase.MANUAL,
            "unknown" to RunnerUpgradePhase.UNKNOWN,
            "failed" to RunnerUpgradePhase.FAILED,
        )
        for ((word, phase) in words) {
            val record = RunnerUpgradeState.serializer().let {
                BerryJson.decodeFromString(it, """{"phase":"$word","startedAt":1,"updatedAt":2,"pid":3}""")
            }
            assertEquals(phase, RunnerUpgradePhase.fromWire(record.phase), word)
        }
        assertEquals(RunnerUpgradePhase.entries.size, words.size)
        assertNull(RunnerUpgradePhase.fromWire("some-future-phase"))
        assertNull(RunnerUpgradePhase.fromWire(null))
    }

    @Test
    fun `the live record decodes with every field and an older runner stays null`() {
        val machine = decode(machineJson(runnerPid = 4242, upgrade = liveRecord))
        val record = machine.runnerState?.upgrade!!
        assertEquals("installing", record.phase)
        assertEquals(RunnerUpgradePhase.INSTALLING, RunnerUpgradePhase.fromWire(record.phase))
        assertEquals("0.1.8", record.targetVersion)
        assertEquals(1737000000000L, record.startedAt)
        assertEquals(1737000100000L, record.updatedAt)
        assertEquals(4242L, record.pid)

        val legacy = decode(machineJson(runnerPid = 4242, upgrade = null))
        assertNull(legacy.runnerState?.upgrade, "an older runner never sent the field")
    }

    @Test
    fun `fractional epoch fields truncate and a partial record still decodes`() {
        // Real hub data carries fs-derived fractional milliseconds (see
        // LenientEpochMs); a record missing optional fields must not take the
        // whole machines response down with it.
        val machine = decode(
            machineJson(
                runnerPid = 7,
                upgrade = """{"phase":"checking","startedAt":1786932205158.1177,"updatedAt":1786932206158.9}""",
            ),
        )
        val record = machine.runnerState?.upgrade!!
        assertEquals(1786932205158L, record.startedAt)
        assertEquals(1786932206158L, record.updatedAt)
        assertNull(record.pid)
        assertNull(record.targetVersion)
        assertEquals("checking", record.phase)
    }

    @Test
    fun `live trusts only the active manager of the same pid`() {
        val trusted = decode(machineJson(runnerPid = 4242, upgrade = liveRecord))
        val record = trusted.runnerState?.upgrade!!
        assertEquals("installing", RunnerUpgrade.live(trusted)?.phase)
        assertTrue(RunnerUpgrade.live(trusted) != null, "same pid + running + active = trusted")

        // The manager process was replaced: the record is its leftover, not a live upgrade.
        val replaced = decode(machineJson(runnerPid = 5151, upgrade = liveRecord))
        assertNull(RunnerUpgrade.live(replaced))

        // No pid on the runner row, machine gone, or runner shutting down: not live either.
        assertNull(RunnerUpgrade.live(decode(machineJson(runnerPid = null, upgrade = liveRecord))))
        assertNull(RunnerUpgrade.live(decode(machineJson(runnerPid = 4242, upgrade = liveRecord, active = false))))
        assertNull(RunnerUpgrade.live(decode(machineJson(runnerPid = 4242, upgrade = liveRecord, status = "shutting-down"))))
        assertNull(RunnerUpgrade.live(decode(machineJson(runnerPid = 4242, upgrade = null))))
    }

    @Test
    fun `a manager without a pid publishes nothing the client can trust`() {
        val noPid = decode(
            machineJson(runnerPid = 4242, upgrade = """{"phase":"installing","startedAt":1,"updatedAt":2}"""),
        )
        assertNull(RunnerUpgrade.live(noPid), "an upgrade record without its manager pid is not evidence")
    }

    @Test
    fun `stalled fires after four minutes without an update and never for waiting_idle`() {
        fun record(phase: String, updatedAt: Long) = RunnerUpgradeState(phase = phase, updatedAt = updatedAt, pid = 1)
        val now = 1737000700000L
        val updatedAt = now - 4 * 60_000
        val seen = updatedAt // first sight of a record coincides with its stamp in the normal case
        assertTrue(RunnerUpgrade.stalled(record("installing", updatedAt), seen, now), "exactly 4 minutes = verification")
        assertTrue(RunnerUpgrade.stalled(record("checking", updatedAt - 1), seen, now))
        // A record that just moved: this client saw the new value now, so its
        // four minutes start over (the anchor follows the record value).
        assertFalse(RunnerUpgrade.stalled(record("installing", updatedAt + 1), now, now), "still moving")

        // waiting_idle is a designed wait, not a stall, however long it holds.
        assertFalse(RunnerUpgrade.stalled(record("waiting_idle", updatedAt - 60 * 60_000), updatedAt - 60 * 60_000, now))
        // Settled phases are not stalls either: the manager said what happened.
        assertFalse(RunnerUpgrade.stalled(record("failed", updatedAt - 60 * 60_000), updatedAt - 60 * 60_000, now))
        assertFalse(RunnerUpgrade.stalled(record("manual", updatedAt - 60 * 60_000), updatedAt - 60 * 60_000, now))
        assertFalse(RunnerUpgrade.stalled(record("unknown", updatedAt - 60 * 60_000), updatedAt - 60 * 60_000, now))
    }

    @Test
    fun `a device clock ahead of the client cannot keep a frozen record fresh`() {
        // The anchor clamps to when this client first saw the record (the web
        // memoizes `min(updatedAt, Date.now())` per distinct value): a record
        // timestamped 10 minutes in the future does not get to stay fresh
        // until real time catches up — it is verification-time 4 minutes
        // after this client saw it, even though updatedAt is still ahead.
        val seen = 1_000L
        val record = RunnerUpgradeState(phase = "installing", updatedAt = seen + 10 * 60_000, pid = 1)
        assertFalse(RunnerUpgrade.stalled(record, seen, seen))
        assertTrue(RunnerUpgrade.stalled(record, seen, seen + 4 * 60_000))
    }

    @Test
    fun `a word this client does not know reads as a stall of the active kind`() {
        // Future vocabulary: never folded into a success phase, and the wait
        // must not block forever on a word this build has never heard.
        val record = RunnerUpgradeState(phase = "future-phase", updatedAt = 0L, pid = 1)
        assertNull(RunnerUpgradePhase.fromWire(record.phase))
        assertTrue(RunnerUpgrade.stalled(record, firstSeenAt = 0L, nowMs = 5 * 60_000))
    }

    @Test
    fun `generation names the process behind the row`() {
        val machine = decode(machineJson(runnerPid = 4242, upgrade = liveRecord))
        assertEquals("0.1.7:4242:100", RunnerUpgrade.generation(machine))
    }

    @Test
    fun `the machine-updated SSE payload carries the upgrade record through`() {
        // The store upserts full Machine payloads from `machine-updated`; the
        // new field rides along without any store change.
        val event = SyncEvents.parse(
            """{"type":"machine-updated","machineId":"m-1",
                "data":${machineJson(runnerPid = 9, upgrade = liveRecord)}}""",
        )
        val updated = assertIs<SyncEvent.MachineUpdated>(event)
        val element = (updated.data as OptionalField.Present).value
        val machine = BerryJson.decodeFromJsonElement(Machine.serializer(), element)
        assertEquals("installing", machine.runnerState?.upgrade?.phase)
        assertEquals(9, machine.runnerState?.pid)
    }
}
