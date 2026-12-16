@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package app.berry.companion.feature.settings

import app.berry.data.api.ApiError
import app.berry.data.store.MachineListStore
import app.berry.data.store.SessionListStore
import app.berry.protocol.wire.HubUpgradeCancelResponse
import app.berry.protocol.wire.HubUpgradeCheck
import app.berry.protocol.wire.HubUpgradeStatus
import app.berry.protocol.wire.ReopenSessionResponse
import app.berry.protocol.wire.SessionSummary
import app.berry.protocol.wire.SyncEvent
import app.berry.protocol.wire.UpgradeModes
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

private fun idle() = HubUpgradeStatus(
    phase = "idle",
    mode = UpgradeModes.IDLE,
    currentVersion = "0.2.10",
    message = "No upgrade has run",
)

private fun waiting(mode: String, message: String) = HubUpgradeStatus(
    phase = "waiting_idle",
    mode = mode,
    currentVersion = "0.2.10",
    targetVersion = "0.2.11",
    startedAt = 1,
    updatedAt = 1,
    message = message,
)

private fun phase(word: String, message: String) = HubUpgradeStatus(
    phase = word,
    mode = UpgradeModes.IDLE,
    currentVersion = if (word == "done") "0.2.11" else "0.2.10",
    targetVersion = "0.2.11",
    startedAt = 1,
    updatedAt = 5,
    message = message,
)

/**
 * The Core's own upgrade as the machines page's card reads it (web
 * `useHubUpgrade`'s twin): the check the card opens with, the two modes a
 * start can take, the poll while one is live — where a GET that fails while
 * the Core restarts is the "switching" signal and never a failure — the
 * cancel of an idle upgrade's wait, and the receipt only the executor's
 * answer may write.
 */
class CoreUpgradeMachineTest {

    // ----------------------------------------------------------------- fakes --

    private class FakeGateway : CoreUpgradeGateway {
        /** No test of this machine asks for more than a handful of polls; a hundred means it never paused. */
        private val MAX_POLLS = 100

        var checkAnswer: () -> HubUpgradeCheck = {
            HubUpgradeCheck(
                currentVersion = "0.2.10",
                targetVersion = "0.2.11",
                message = "A newer release 0.2.11 is available",
            )
        }
        var startAnswer: (String) -> HubUpgradeStatus = { mode ->
            waiting(mode, "Waiting for a quiet window (2 open turn(s))")
        }
        var startThrows: Exception? = null
        var statusAnswer: (Int) -> HubUpgradeStatus = { idle() }
        var statusThrows: Exception? = null
        var cancelAnswer: () -> HubUpgradeCancelResponse = { HubUpgradeCancelResponse(cancelled = true) }
        var cancelThrows: Exception? = null

        val starts = mutableListOf<String>()
        val statusReads = mutableListOf<Int>()
        val cancels = mutableListOf<Unit>()
        val checks = mutableListOf<Unit>()

        override suspend fun check(): HubUpgradeCheck {
            checks += Unit
            return checkAnswer()
        }

        override suspend fun start(mode: String): HubUpgradeStatus {
            starts += mode
            startThrows?.let { throw it }
            return startAnswer(mode)
        }

        override suspend fun status(): HubUpgradeStatus {
            // A machine that polls without ever suspending is a bug: fail loudly rather than out of heap.
            check(statusReads.size < MAX_POLLS) { "runaway polling: ${statusReads.size} asks with no pause" }
            statusReads += statusReads.size + 1
            statusThrows?.let { throw it }
            return statusAnswer(statusReads.size)
        }

        override suspend fun cancel(): HubUpgradeCancelResponse {
            cancels += Unit
            cancelThrows?.let { throw it }
            return cancelAnswer()
        }
    }

    private class Harness(scope: TestScope) {
        val gateway = FakeGateway()
        val machine = CoreUpgradeMachine(
            gateway = gateway,
            scope = CoroutineScope(SupervisorJob() + StandardTestDispatcher(scope.testScheduler)),
        )
        val state get() = machine.state.value
    }

    /**
     * One test, with the machine's scope closed however it ends: a fake that
     * keeps answering a live phase would otherwise be polled for ever once
     * `runTest` drains the test scheduler, which is the same scheduler the
     * machine's scope runs on.
     */
    private fun machineTest(block: suspend TestScope.(Harness) -> Unit) = runTest {
        val h = Harness(this)
        try {
            block(h)
        } finally {
            h.machine.close()
            runCurrent()
        }
    }

    private fun ownerOnly() = ApiError(
        status = 403,
        code = "namespace_forbidden",
        body = """{"error":"Restarting every session is only available to the hub owner","code":"namespace_forbidden"}""",
    )

    private fun alreadyRunning() = ApiError(
        status = 409,
        code = "already_running",
        body = """{"error":"An upgrade is already waiting_idle","code":"already_running"}""",
    )

    // ----------------------------------------------------------------- tests --

    @Test
    fun `the card opens with the check's facts and takes up an upgrade already going`() = machineTest {
        val h = Harness(this)
        h.gateway.statusAnswer = { waiting(UpgradeModes.IDLE, "Waiting for a quiet window (2 open turn(s))") }

        h.machine.load()
        runCurrent()

        assertTrue(h.state.live)
        assertTrue(h.state.waitingIdle)
        assertEquals("0.2.10", h.state.currentVersion)
        assertEquals("0.2.11", h.state.targetVersion)
        assertEquals("A newer release 0.2.11 is available", h.state.checkMessage)
        assertFalse(h.state.checking)
    }

    @Test
    fun `the idle start posts the idle mode and takes up the watch`() = machineTest {
        val h = Harness(this)

        h.machine.startIdle()
        runCurrent()

        assertEquals(listOf(UpgradeModes.IDLE), h.gateway.starts)
        assertTrue(h.state.live)
        assertTrue(h.state.waitingIdle)
        assertNull(h.state.error)
    }

    @Test
    fun `the forced start posts the forced mode`() = machineTest {
        val h = Harness(this)

        h.machine.startForced()
        runCurrent()

        assertEquals(listOf(UpgradeModes.FORCED), h.gateway.starts)
        // The 202 is a receipt of the ask, not the outcome: the watch is on.
        assertTrue(h.gateway.statusReads.isEmpty(), "nothing is asked until the watch's own cadence")
    }

    @Test
    fun `waiting then switching then done - the executor's receipt is the only verdict`() = machineTest {
        val h = Harness(this)

        h.machine.startIdle()
        runCurrent()
        assertTrue(h.state.waitingIdle)

        // The quiet window came: the Core swaps, and the GET itself fails
        // while it restarts — which is the "switching" signal, never a
        // failure and never a reason to stop asking.
        h.gateway.statusThrows = IOException("Failed to connect to /127.0.0.1:8787")
        advanceTimeBy(1_000)
        runCurrent()
        assertTrue(h.state.switching, "the failed GET while the Core restarts reads as switching")
        assertTrue(h.state.live)
        assertNull(h.state.error)

        // The new Core answers: the receipt says done, in its own words, and
        // the asking stops — the card says what came of it.
        h.gateway.statusThrows = null
        h.gateway.statusAnswer = { phase("done", "Core 0.2.11 is running and verified") }
        advanceTimeBy(1_000)
        runCurrent()
        assertFalse(h.state.switching)
        assertTrue(h.state.settled)
        assertEquals("done", h.state.status?.phase)
        assertEquals("Core 0.2.11 is running and verified", h.state.status?.message)
        assertEquals("0.2.11", h.state.currentVersion)

        // A settled receipt is the end: nothing is asked again.
        val reads = h.gateway.statusReads.size
        advanceTimeBy(30_000)
        runCurrent()
        assertEquals(reads, h.gateway.statusReads.size, "the asking ended with the verdict")
    }

    @Test
    fun `a failed upgrade is a verdict too - said in the hub's own words`() = machineTest {
        val h = Harness(this)

        h.machine.startIdle()
        runCurrent()

        h.gateway.statusAnswer = { phase("failed", "Forced upgrade could not be carried out: Error: ENOENT") }
        advanceTimeBy(1_000)
        runCurrent()

        assertTrue(h.state.settled)
        assertEquals("failed", h.state.status?.phase)
        assertEquals("Forced upgrade could not be carried out: Error: ENOENT", h.state.status?.message)
        val reads = h.gateway.statusReads.size
        advanceTimeBy(30_000)
        runCurrent()
        assertEquals(reads, h.gateway.statusReads.size, "no asking past a verdict")
    }

    @Test
    fun `a rolled-back upgrade is the third verdict`() = machineTest {
        val h = Harness(this)

        h.machine.startIdle()
        runCurrent()

        h.gateway.statusAnswer = { phase("rolled_back", "The old Core binary was restored") }
        advanceTimeBy(1_000)
        runCurrent()

        assertTrue(h.state.settled)
        assertEquals("rolled_back", h.state.status?.phase)
        assertTrue(h.state.showingReceipt)
    }

    @Test
    fun `cancelling a waiting idle upgrade reads the status back and ends the watch`() = machineTest {
        val h = Harness(this)

        h.machine.startIdle()
        runCurrent()
        assertTrue(h.state.waitingIdle)

        h.machine.cancel()
        runCurrent()

        assertTrue(h.gateway.cancels.isNotEmpty())
        assertFalse(h.state.cancelling)
        // The cancel is not a verdict either: the GET says the wait ended.
        assertEquals("idle", h.state.status?.phase)
        assertFalse(h.state.live)
        assertFalse(h.state.waitingIdle)
    }

    @Test
    fun `a cancel with nothing waiting is the hub's 409 - the card keeps the hub's sentence`() = machineTest {
        val h = Harness(this)

        h.machine.startIdle()
        runCurrent()
        // The wait moved on by itself (the quiet window came) before the
        // cancel landed: the hub answers 409 not_waiting.
        h.gateway.cancelThrows = ApiError(
            status = 409,
            code = "not_waiting",
            body = """{"error":"No waiting upgrade to cancel","code":"not_waiting"}""",
        )
        h.gateway.statusAnswer = { phase("downloading", "Downloading and verifying 0.2.11") }

        h.machine.cancel()
        runCurrent()

        assertFalse(h.state.cancelling)
        // The refusal is answered by reading the status once: the upgrade
        // that moved on is what the card shows now.
        assertTrue(h.state.live)
        assertEquals("downloading", h.state.status?.phase)
    }

    @Test
    fun `a forced upgrade past deciding has no cancel to take back`() = machineTest {
        val h = Harness(this)
        h.gateway.startAnswer = { mode ->
            HubUpgradeStatus(
                phase = "stopping",
                mode = mode,
                currentVersion = "0.2.10",
                targetVersion = "0.2.11",
                startedAt = 1,
                updatedAt = 1,
                message = "Stopping 2 open turn(s), then switching",
            )
        }

        h.machine.startForced()
        runCurrent()
        assertFalse(h.state.waitingIdle, "a forced upgrade is past deciding")

        h.machine.cancel()
        runCurrent()
        assertTrue(h.gateway.cancels.isEmpty(), "nothing was asked: there is no wait to take back")
    }

    @Test
    fun `a 403 on open hides the card - this account is not the owner`() = machineTest {
        val h = Harness(this)
        h.gateway.statusThrows = ownerOnly()

        h.machine.load()
        runCurrent()

        assertTrue(h.state.ownerOnly)
        assertFalse(h.state.unsupported)
        assertFalse(h.state.checking)
    }

    @Test
    fun `a core without the route hides the card rather than saying no upgrade`() = machineTest {
        val h = Harness(this)
        h.gateway.statusThrows = ApiError(
            status = 503,
            code = "upgrade_unavailable",
            body = """{"error":"Hub upgrade is not available on this deployment","code":"upgrade_unavailable"}""",
        )

        h.machine.load()
        runCurrent()

        assertTrue(h.state.unsupported)
        assertFalse(h.state.ownerOnly)
        // Nothing was read as "idle": the absent route is not an answer.
        assertNull(h.state.status)
    }

    @Test
    fun `an already-running refusal takes up the upgrade that is going`() = machineTest {
        val h = Harness(this)
        h.gateway.startThrows = alreadyRunning()
        h.gateway.statusAnswer = { phase("downloading", "Downloading and verifying 0.2.11") }

        h.machine.startIdle()
        runCurrent()

        assertNull(h.state.error, "the click did not fail: the running upgrade is what it wanted")
        assertFalse(h.state.starting)
        assertTrue(h.state.live)
        assertEquals("downloading", h.state.status?.phase)
    }

    @Test
    fun `any other refusal is said where the buttons are, in the hub's own words`() = machineTest {
        val h = Harness(this)
        h.gateway.startThrows = ApiError(
            status = 502,
            code = "no_target",
            body = """{"error":"No verified OTA manifest was reachable; nothing started","code":"no_target"}""",
        )

        h.machine.startIdle()
        runCurrent()

        assertFalse(h.state.starting)
        assertFalse(h.state.live)
        assertTrue(h.state.error!!.contains("No verified OTA manifest was reachable"))
    }

    @Test
    fun `a 401 poll ends the asking instead of asking the same again`() = machineTest {
        val h = Harness(this)

        h.machine.startIdle()
        runCurrent()
        h.gateway.statusThrows = ApiError(status = 401, code = null, body = null)

        advanceTimeBy(1_000)
        runCurrent()

        val reads = h.gateway.statusReads.size
        advanceTimeBy(10_000)
        runCurrent()
        assertEquals(reads, h.gateway.statusReads.size, "a signed-out answer stops the asking")
        assertFalse(h.state.ownerOnly, "a signed-out answer is not an owner question")
    }

    @Test
    fun `a silence past the switch window ends the asking rather than spinning on an outage`() = runTest {
        val gateway = FakeGateway()
        // The cap is this test's own: two failed polls, then the watch says
        // it was lost (production waits a minute — a restart, not an outage).
        val machine = CoreUpgradeMachine(
            gateway = gateway,
            scope = CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler)),
            pollFailureCap = 2,
        )
        try {
            machine.startIdle()
            runCurrent()
            gateway.statusThrows = IOException("Failed to connect to /127.0.0.1:8787")

            advanceTimeBy(1_000)
            runCurrent()
            assertTrue(machine.state.value.switching, "the first silence is the switch window")

            advanceTimeBy(1_000)
            runCurrent()
            assertFalse(machine.state.value.switching, "the asking stopped: this long a silence is an outage")
            assertTrue(machine.state.value.error!!.contains("Failed to connect"))

            val reads = gateway.statusReads.size
            advanceTimeBy(10_000)
            runCurrent()
            assertEquals(reads, gateway.statusReads.size, "nothing is asked past the given-up watch")
        } finally {
            machine.close()
            runCurrent()
        }
    }

    @Test
    fun `dismiss closes the receipt and the card keeps the check's facts`() = machineTest {
        val h = Harness(this)

        h.machine.load()
        runCurrent()
        h.machine.startIdle()
        runCurrent()
        h.gateway.statusAnswer = { phase("done", "Core 0.2.11 is running and verified") }
        advanceTimeBy(1_000)
        runCurrent()
        assertTrue(h.state.showingReceipt)

        h.machine.dismiss()

        assertFalse(h.state.showingReceipt)
        assertEquals("0.2.11", h.state.currentVersion)
        assertEquals("0.2.11", h.state.targetVersion)
    }

    // ------------------------------------------------- through the view model --

    @Test
    fun `the view model's card mirrors the hub's status through a fake gateway`() = runTest {
        val machineStore = FakeMachineStore()
        val sessionStore = FakeSessionStore()
        val gateway = FakeGateway()
        val scope = CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler))
        try {
            val vm = MachinesViewModel(
                machineStore = machineStore,
                renameGateway = RenameMachineGateway { _, _ -> },
                scope = scope,
                sessionStore = sessionStore,
                restartGateway = object : SessionRestartGateway {
                    override suspend fun runAll(request: app.berry.protocol.wire.SessionRestartAllRequest) =
                        app.berry.protocol.wire.SessionRestartRunStarted("r", "running")

                    override suspend fun currentRun(): app.berry.protocol.wire.SessionRestartRun? = null
                    override suspend fun run(runId: String): app.berry.protocol.wire.SessionRestartRun = error("unused")
                    override suspend fun cancelRun(runId: String): app.berry.protocol.wire.SessionRestartCancelResponse =
                        app.berry.protocol.wire.SessionRestartCancelResponse(false)
                    override suspend fun plan(request: app.berry.protocol.wire.SessionRestartAllRequest) =
                        app.berry.protocol.wire.SessionRestartPlanCounts(0)
                    override suspend fun clearStale(meter: app.berry.protocol.wire.SessionRestartStaleJob) = Unit
                },
                coreUpgradeGateway = gateway,
            )
            val core = vm.coreUpgrade!!
            core.load()
            runCurrent()
            assertEquals("0.2.11", core.state.value.targetVersion)

            // waiting → switching → done, as the card's state flow sees it.
            core.startIdle()
            runCurrent()
            assertTrue(core.state.value.waitingIdle)

            gateway.statusThrows = IOException("Failed to connect to /127.0.0.1:8787")
            advanceTimeBy(1_000)
            runCurrent()
            assertTrue(core.state.value.switching)

            gateway.statusThrows = null
            gateway.statusAnswer = { phase("done", "Core 0.2.11 is running and verified") }
            advanceTimeBy(1_000)
            runCurrent()
            assertTrue(core.state.value.settled)
            assertEquals("done", core.state.value.status?.phase)
        } finally {
            scope.cancel()
        }
    }

    private class FakeMachineStore : MachineListStore {
        override val machines: StateFlow<List<app.berry.protocol.wire.Machine>> = MutableStateFlow(emptyList())
        override suspend fun refresh() {}
        override fun scheduleRefresh() {}
        override fun applyMachineEvent(event: SyncEvent.MachineUpdated) {}
    }

    private class FakeSessionStore : SessionListStore {
        override val sessions: StateFlow<List<SessionSummary>> = MutableStateFlow(emptyList())
        override suspend fun refresh() {}
        override fun scheduleRefresh() {}
        override suspend fun fullResync() {}
        override fun applySessionEvent(scope: app.berry.data.sse.SseSubscriptionKey, event: SyncEvent) {}
        override suspend fun setPinMode(sessionId: String, mode: String) {}
        override suspend fun archiveSession(sessionId: String) {}
        override suspend fun renameSession(sessionId: String, name: String) {}
        override suspend fun updateSessionSummary(sessionId: String, text: String) {}
        override suspend fun suggestSessionTitle(sessionId: String): String = ""
        override suspend fun titleSuggestionAvailable(): Boolean = false
        override suspend fun deleteSession(sessionId: String, clearAttachedJobs: Boolean) {}
        override suspend fun reopenSession(sessionId: String): ReopenSessionResponse =
            ReopenSessionResponse(sessionId = sessionId, resumed = true)
    }
}
