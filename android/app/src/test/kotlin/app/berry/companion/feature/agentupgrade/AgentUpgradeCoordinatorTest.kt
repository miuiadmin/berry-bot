@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package app.berry.companion.feature.agentupgrade

import app.berry.companion.R
import app.berry.protocol.wire.Machine
import app.berry.protocol.wire.MachineMetadata
import app.berry.protocol.wire.RunnerSkew
import app.berry.protocol.wire.RunnerUpgradePhase
import app.berry.protocol.wire.RunnerUpgradeState
import app.berry.protocol.wire.UpgradeRunnerResponse
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

/**
 * The shared agent-upgrade session (web `useAgentUpgrade`'s Android twin):
 * one guarded request per machine, the live `runnerState.upgrade` record
 * trusted only from the same-pid active manager, the four-minute rule that
 * turns into verification (never a claimed failure, never a resend), and the
 * version that only counts as running once the machine really registered it.
 */
class AgentUpgradeCoordinatorTest {

    private fun machine(
        id: String = "m-1",
        runnerPid: Int? = 4242,
        upgrade: RunnerUpgradeState? = null,
        cliVersion: String = "0.1.7",
        active: Boolean = true,
        startedAt: Long = 100,
    ): Machine = Machine(
        id = id,
        namespace = "ns",
        seq = 1,
        createdAt = 0,
        updatedAt = 0,
        active = active,
        activeAt = 0,
        metadata = MachineMetadata(
            host = "mac.local",
            platform = "darwin",
            happyCliVersion = cliVersion,
            capabilities = listOf(RunnerSkew.CAPABILITY_UPGRADE_RUNNER),
        ),
        metadataVersion = 1,
        runnerStateVersion = 1,
        runnerState = if (runnerPid == null && upgrade == null) {
            null
        } else {
            app.berry.protocol.wire.RunnerState(
                status = "running",
                pid = runnerPid,
                httpPort = 8080,
                startedAt = startedAt,
                upgrade = upgrade,
            )
        },
    )

    private fun TestScope.coordinator(
        machines: MutableStateFlow<List<Machine>>,
        gateway: suspend (String, String?) -> UpgradeRunnerResponse,
        refreshes: MutableList<Long> = mutableListOf(),
    ): AgentUpgradeCoordinator = AgentUpgradeCoordinator(
        machines = machines,
        upgradeRunner = gateway,
        scope = backgroundScope,
        refreshMachines = { refreshes += currentTime },
        nowMs = { currentTime },
    )

    private fun view(coordinator: AgentUpgradeCoordinator, machineId: String = "m-1"): AgentUpgradeView? =
        coordinator.views.value[machineId]

    @Test
    fun `an own request answers with the hub's own sentence and re-reads the device list`() = runTest {
        val machines = MutableStateFlow(listOf(machine()))
        val refreshes = mutableListOf<Long>()
        val coordinator = coordinator(machines, { _, _ ->
            UpgradeRunnerResponse(
                status = "upgraded",
                currentVersion = "0.1.7",
                targetVersion = "0.1.8",
                message = "Runner 0.1.8 owns the service lock; session verification pending",
                handoffTriggered = true,
            )
        }, refreshes)
        runCurrent()

        coordinator.start("m-1")
        runCurrent()

        val state = view(coordinator)!!
        assertFalse(state.busy)
        assertTrue(state.note is AgentUpgradeNote.PendingAck, "an acknowledged upgrade is owed its confirmation: ${state.note}")
        assertEquals("Runner 0.1.8 owns the service lock; session verification pending", state.message)
        assertFalse(state.isError)
        assertTrue(refreshes.isNotEmpty(), "the device list is re-read after every answered request")
    }

    @Test
    fun `a second tap in the same frame sends exactly one request`() = runTest {
        val machines = MutableStateFlow(listOf(machine()))
        val calls = mutableListOf<String>()
        val coordinator = coordinator(machines, { id, _ ->
            calls += id
            UpgradeRunnerResponse("upgraded", "0.1.7", "0.1.8", "ok")
        })
        runCurrent()

        coordinator.start("m-1")
        coordinator.start("m-1") // the same frame: the lock and the pending attempt both refuse
        coordinator.start("m-1")
        runCurrent()

        assertEquals(listOf("m-1"), calls)
    }

    @Test
    fun `a live upgrade of another manager blocks a manual tap instead of stacking a request`() = runTest {
        // The Core's auto loop (or another client) already owns this machine.
        val machines = MutableStateFlow(
            listOf(
                machine(
                    upgrade = RunnerUpgradeState(
                        phase = "installing",
                        targetVersion = "0.1.8",
                        startedAt = 0,
                        updatedAt = 1_000,
                        pid = 4242,
                    ),
                ),
            ),
        )
        val calls = mutableListOf<String>()
        val coordinator = coordinator(machines, { id, _ -> calls += id; UpgradeRunnerResponse("upgraded", "0.1.7", "0.1.8", "ok") })
        runCurrent()

        val state = view(coordinator)!!
        assertTrue(state.blocked)
        assertEquals(AgentUpgradeNote.Installing, state.note)
        assertTrue(state.active)

        coordinator.start("m-1")
        runCurrent()
        assertTrue(calls.isEmpty(), "the live manager's record is watched, never re-asked")
    }

    @Test
    fun `a record left by a replaced manager is not evidence and does not block`() = runTest {
        // The upgrade record names pid 4242; the running runner is 5151 — the
        // manager that wrote it is gone, so the record is stale data.
        val machines = MutableStateFlow(
            listOf(
                machine(
                    runnerPid = 5151,
                    upgrade = RunnerUpgradeState(phase = "installing", startedAt = 0, updatedAt = 1_000, pid = 4242),
                ),
            ),
        )
        val calls = mutableListOf<String>()
        val coordinator = coordinator(machines, { id, _ -> calls += id; UpgradeRunnerResponse("upgraded", "0.1.7", "0.1.8", "ok") })
        runCurrent()

        val state = view(coordinator)!!
        assertNull(state.progress, "a replaced manager's record is not a live upgrade")
        assertFalse(state.blocked)

        coordinator.start("m-1")
        runCurrent()
        assertEquals(listOf("m-1"), calls)
        assertEquals(AgentUpgradeNote.PendingAck, view(coordinator)!!.note)
    }

    @Test
    fun `four minutes without an update turn into verification - never failure, never a resend`() = runTest {
        val machines = MutableStateFlow(
            listOf(
                machine(
                    upgrade = RunnerUpgradeState(
                        phase = "installing",
                        targetVersion = "0.1.8",
                        startedAt = 0,
                        updatedAt = 0,
                        pid = 4242,
                    ),
                ),
            ),
        )
        val calls = mutableListOf<String>()
        val refreshes = mutableListOf<Long>()
        val coordinator = coordinator(machines, { id, _ -> calls += id; UpgradeRunnerResponse("upgraded", "0.1.7", "0.1.8", "ok") }, refreshes)
        runCurrent()

        assertEquals(AgentUpgradeNote.Installing, view(coordinator)!!.note)

        // The elastic refresh walks the poll ladder; at the four-minute mark
        // the deadline tick recomputes the row without new data.
        advanceTimeBy(4 * 60_000 + 1_000)
        runCurrent()

        val state = view(coordinator)!!
        assertEquals(AgentUpgradeNote.Unknown, state.note, "an overdue wait asks for verification, it does not claim a failure")
        assertTrue(state.verify)
        assertTrue(state.blocked)
        assertFalse(state.failed)
        assertTrue(calls.isEmpty(), "verification never resends the install")
        assertTrue(refreshes.size >= 4, "the device list kept being re-read while the upgrade was watched: ${refreshes.size}")
    }

    @Test
    fun `a record that keeps moving never goes stale and the ladder restarts`() = runTest {
        var stamp = 0L
        val machines = MutableStateFlow(
            listOf(machine(upgrade = RunnerUpgradeState(phase = "installing", startedAt = 0, updatedAt = stamp, pid = 4242))),
        )
        val coordinator = coordinator(machines, { _, _ -> UpgradeRunnerResponse("upgraded", "0.1.7", "0.1.8", "ok") })
        runCurrent()

        // Every 90 seconds the record moves: the anchor follows it, so the
        // wait never reaches the four-minute verdict.
        repeat(5) { round ->
            advanceTimeBy(90_000)
            stamp += 90_000
            machines.value = listOf(
                machine(
                    upgrade = RunnerUpgradeState(phase = "installing", targetVersion = "0.1.8", startedAt = 0, updatedAt = stamp, pid = 4242),
                ),
            )
            runCurrent()
            assertEquals(AgentUpgradeNote.Installing, view(coordinator)!!.note, "round $round")
            assertFalse(view(coordinator)!!.verify)
        }
    }

    @Test
    fun `waiting_idle however long is a designed wait and interrupts nothing`() = runTest {
        val machines = MutableStateFlow(
            listOf(
                machine(
                    upgrade = RunnerUpgradeState(
                        phase = "waiting_idle",
                        targetVersion = "0.1.8",
                        startedAt = 0,
                        updatedAt = 0,
                        pid = 4242,
                    ),
                ),
            ),
        )
        val coordinator = coordinator(machines, { _, _ -> UpgradeRunnerResponse("upgraded", "0.1.7", "0.1.8", "ok") })
        runCurrent()

        advanceTimeBy(30 * 60_000)
        runCurrent()

        val state = view(coordinator)!!
        assertEquals(AgentUpgradeNote.WaitingIdle, state.note)
        assertFalse(state.verify, "waiting for sessions to finish is not a stall")
        assertTrue(state.blocked, "the manager still owns the upgrade; no second request")
    }

    @Test
    fun `only a really registered new version counts as running`() = runTest {
        val machines = MutableStateFlow(
            listOf(
                machine(
                    upgrade = RunnerUpgradeState(
                        phase = "switching",
                        targetVersion = "0.1.8",
                        startedAt = 0,
                        updatedAt = 0,
                        pid = 4242,
                    ),
                ),
            ),
        )
        val coordinator = coordinator(machines, { _, _ -> UpgradeRunnerResponse("upgraded", "0.1.7", "0.1.8", "ok") })
        runCurrent()
        assertEquals(AgentUpgradeNote.Switching, view(coordinator)!!.note)

        // The old process handed over: new pid, the record is gone, and the
        // machine re-registered with the target version.
        machines.value = listOf(machine(runnerPid = 5151, cliVersion = "0.1.8", upgrade = null, startedAt = 200))
        runCurrent()

        val state = view(coordinator)!!
        assertEquals(AgentUpgradeNote.Running("0.1.8"), state.note, "the registered version is the only word that means finished")
        assertFalse(state.blocked)

        // Still the old version with the manager gone: silence is not running.
        machines.value = listOf(machine(runnerPid = 5151, cliVersion = "0.1.7", upgrade = null, startedAt = 200))
        runCurrent()
        assertNull(view(coordinator)!!.note)
    }

    @Test
    fun `a failed record this request superseded is old news - the request's own answer speaks`() = runTest {
        val machines = MutableStateFlow(
            listOf(
                machine(
                    upgrade = RunnerUpgradeState(
                        phase = "failed",
                        startedAt = 0,
                        updatedAt = 500,
                        pid = 4242,
                    ),
                ),
            ),
        )
        val coordinator = coordinator(machines, { _, _ ->
            UpgradeRunnerResponse("upgraded", "0.1.7", "0.1.8", "Runner 0.1.8 owns the service lock")
        })
        runCurrent()
        assertEquals(AgentUpgradeNote.Failed(R.string.machines_upgrade_runner_failed), view(coordinator)!!.note)

        coordinator.start("m-1")
        runCurrent()

        // The failed record is the one this request started after: the row
        // reports the request's acknowledged state, not the stale failure.
        assertEquals(AgentUpgradeNote.PendingAck, view(coordinator)!!.note)
    }

    @Test
    fun `an error answer keeps the hub's sentence and classifies its wording`() = runTest {
        val machines = MutableStateFlow(listOf(machine()))
        val coordinator = coordinator(machines, { _, _ ->
            UpgradeRunnerResponse(status = "error", currentVersion = "0.1.7", message = "unable to verify the update certificate")
        })
        runCurrent()

        coordinator.start("m-1")
        runCurrent()

        val state = view(coordinator)!!
        assertTrue(state.failed)
        assertEquals(AgentUpgradeNote.Failed(R.string.agent_upgrade_fail_certificate), state.note)
        assertEquals("unable to verify the update certificate", state.message)
        assertTrue(state.isError)
    }

    @Test
    fun `an up-to-date answer is checked and dismissable, a recheck only re-reads`() = runTest {
        val machines = MutableStateFlow(listOf(machine()))
        val refreshes = mutableListOf<Long>()
        val calls = mutableListOf<String>()
        val coordinator = coordinator(machines, { id, _ ->
            calls += id
            UpgradeRunnerResponse(status = "up-to-date", currentVersion = "0.1.7", message = "Installed 0.1.7; release does not require an upgrade")
        }, refreshes)
        runCurrent()

        coordinator.start("m-1")
        runCurrent()
        assertEquals(AgentUpgradeNote.Checked, view(coordinator)!!.note)
        assertFalse(view(coordinator)!!.blocked)

        val before = refreshes.size
        coordinator.recheck("m-1")
        runCurrent()
        assertEquals(listOf("m-1"), calls, "a recheck never resends an install")
        assertTrue(refreshes.size > before, "a recheck re-reads the device list")

        coordinator.dismiss("m-1")
        runCurrent()
        assertNull(view(coordinator)!!.note, "an unblocked own note is this app's to clear")
    }

    @Test
    fun `an attempt of a replaced generation does not speak for the new row`() = runTest {
        val machines = MutableStateFlow(listOf(machine()))
        val coordinator = coordinator(machines, { _, _ ->
            UpgradeRunnerResponse("upgraded", "0.1.7", "0.1.8", "ok")
        })
        runCurrent()

        coordinator.start("m-1")
        runCurrent()
        assertEquals(AgentUpgradeNote.PendingAck, view(coordinator)!!.note)

        // The runner re-registered while the request's answer sat in the map:
        // the old attempt belongs to the replaced process.
        machines.value = listOf(machine(runnerPid = 5151, startedAt = 200))
        runCurrent()
        assertNull(view(coordinator)!!.note)
        assertFalse(view(coordinator)!!.blocked)
    }

    @Test
    fun `a transport failure records its classified words and a plain failure may be retried`() = runTest {
        val machines = MutableStateFlow(listOf(machine()))
        var calls = 0
        val coordinator = coordinator(machines, { _, _ ->
            calls += 1
            if (calls == 1) throw IllegalStateException("HTTP 503: {\"error\":\"machine_not_found\"}")
            UpgradeRunnerResponse("upgraded", "0.1.7", "0.1.8", "second answer")
        })
        runCurrent()

        coordinator.start("m-1")
        runCurrent()
        val failed = view(coordinator)!!
        assertTrue(failed.failed)
        assertEquals(AgentUpgradeNote.Failed(R.string.agent_upgrade_fail_offline), failed.note)
        assertFalse(failed.blocked, "a named failure is not an unconfirmed outcome — a retry is allowed")

        coordinator.start("m-1")
        runCurrent()
        assertEquals(AgentUpgradeNote.PendingAck, view(coordinator)!!.note)
        assertEquals("second answer", view(coordinator)!!.message)
        assertEquals(2, calls)
    }

    @Test
    fun `an unconfirmed transport failure keeps the gate closed against a resend`() = runTest {
        val machines = MutableStateFlow(listOf(machine()))
        var calls = 0
        val coordinator = coordinator(machines, { _, _ ->
            calls += 1
            throw IllegalStateException("HTTP 504: upstream timed out")
        })
        runCurrent()

        coordinator.start("m-1")
        runCurrent()
        assertEquals(AgentUpgradeNote.Failed(R.string.agent_upgrade_note_unknown), view(coordinator)!!.note)

        // "No confirmation yet" is exactly the wording a resend would betray;
        // the answer is owed verification, not a second request.
        coordinator.start("m-1")
        runCurrent()
        assertEquals(1, calls)
    }

    @Test
    fun `transport failures classify their wording and never echo a raw body`() = runTest {
        assertEquals(R.string.agent_upgrade_fail_certificate, classifyUpgradeFailure("HTTP 503: {\"error\":\"unable to verify TLS\"}"))
        assertEquals(R.string.agent_upgrade_fail_offline, classifyUpgradeFailure("machine_not_found"))
        assertEquals(R.string.agent_upgrade_fail_integrity, classifyUpgradeFailure("sha-256 digest mismatch"))
        assertEquals(R.string.agent_upgrade_note_unknown, classifyUpgradeFailure("HTTP 504: upstream timed out"))
        assertEquals(R.string.machines_upgrade_runner_failed, classifyUpgradeFailure("something else entirely"))
        assertEquals(R.string.machines_upgrade_runner_failed, classifyUpgradeFailure(null))
        assertEquals(R.string.machines_upgrade_runner_failed, classifyUpgradeFailure(""))
    }

    @Test
    fun `returning to the foreground re-reads a watched upgrade and recomputes the rest`() = runTest {
        val machines = MutableStateFlow(
            listOf(
                machine(
                    upgrade = RunnerUpgradeState(
                        phase = "checking",
                        startedAt = 0,
                        updatedAt = 0,
                        pid = 4242,
                    ),
                ),
            ),
        )
        val refreshes = mutableListOf<Long>()
        val calls = mutableListOf<String>()
        val coordinator = coordinator(machines, { id, _ -> calls += id; UpgradeRunnerResponse("upgraded", "0.1.7", "0.1.8", "ok") }, refreshes)
        runCurrent()
        val watched = refreshes.size

        // The app slept in the background past the four-minute mark: coming
        // back re-reads the device list (read-only) and recomputes the
        // wording for the time that passed there.
        advanceTimeBy(5 * 60_000)
        coordinator.onAppForeground()
        runCurrent()

        assertTrue(refreshes.size > watched, "a watched upgrade is re-read on the foreground return")
        assertEquals(AgentUpgradeNote.Unknown, view(coordinator)!!.note)
        assertTrue(calls.isEmpty(), "a foreground return never resends an install")

        // With nothing watched, a foreground return still recomputes the
        // wording but re-reads nothing beyond it.
        machines.value = listOf(machine(runnerPid = 5151, upgrade = null, startedAt = 200))
        runCurrent()
        val idle = refreshes.size
        coordinator.onAppForeground()
        runCurrent()
        assertEquals(idle, refreshes.size)
    }

    @Test
    fun `unknown wire phases read as verification, never as success`() = runTest {
        val machines = MutableStateFlow(
            listOf(machine(upgrade = RunnerUpgradeState(phase = "future-phase", startedAt = 0, updatedAt = 0, pid = 4242))),
        )
        val coordinator = coordinator(machines, { _, _ -> UpgradeRunnerResponse("upgraded", "0.1.7", "0.1.8", "ok") })
        runCurrent()

        val state = view(coordinator)!!
        assertNull(state.phase, "a word this client does not know is not a phase verdict")
        assertEquals(AgentUpgradeNote.Unknown, state.note)
        assertTrue(state.blocked)
    }
}
