package app.berry.companion.feature.settings

import app.berry.companion.R
import app.berry.companion.feature.agentupgrade.AgentUpgradeCoordinator
import app.berry.companion.feature.agentupgrade.AgentUpgradeNote
import app.berry.companion.feature.home.RunnerSkewChrome
import app.berry.data.api.ApiError
import app.berry.data.sse.SseSubscriptionKey
import app.berry.data.store.MachineListStore
import app.berry.data.store.SessionListStore
import app.berry.protocol.wire.Machine
import app.berry.protocol.wire.MachineMetadata
import app.berry.protocol.wire.MachineRecoveryItem
import app.berry.protocol.wire.MachineRecoveryResponse
import app.berry.protocol.wire.ReopenSessionResponse
import app.berry.protocol.wire.RunnerSkew
import app.berry.protocol.wire.SessionRestartAllRequest
import app.berry.protocol.wire.SessionRestartCancelResponse
import app.berry.protocol.wire.SessionRestartPlanCounts
import app.berry.protocol.wire.SessionRestartRun
import app.berry.protocol.wire.SessionRestartRunStarted
import app.berry.protocol.wire.SessionRestartStaleJob
import app.berry.protocol.wire.SessionSummary
import app.berry.protocol.wire.SyncEvent
import app.berry.protocol.wire.UpgradeRunnerResponse
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.test.runTest

/**
 * RFC 002's device-page recovery report on Android: the read-only check
 * (`GET /api/machines/:id/recovery`), the totals it renders, the ways a 404
 * is an answer without ever being "nothing to recover", and the upgrade
 * `phase` that keeps an "upgraded" answer honest about verification.
 */
class MachinesRecoveryTest {

    private fun sampleMachine(capabilities: List<String>? = null): Machine = Machine(
        id = "m-1",
        namespace = "default",
        seq = 1L,
        createdAt = 1L,
        updatedAt = 1L,
        active = true,
        activeAt = 1L,
        metadata = MachineMetadata(
            host = "mac.local",
            platform = "darwin",
            happyCliVersion = "0.1.7",
            capabilities = capabilities,
        ),
        metadataVersion = 1L,
        runnerState = null,
        runnerStateVersion = 1L,
    )

    private class FakeMachineStore(initial: List<Machine>) : MachineListStore {
        override val machines: StateFlow<List<Machine>> = MutableStateFlow(initial)
        override suspend fun refresh() {}
        override fun scheduleRefresh() {}
        override fun applyMachineEvent(event: SyncEvent.MachineUpdated) {}
    }

    private class FakeSessionStore : SessionListStore {
        override val sessions: StateFlow<List<SessionSummary>> = MutableStateFlow(emptyList())
        override suspend fun refresh() {}
        override fun scheduleRefresh() {}
        override suspend fun fullResync() {}
        override fun applySessionEvent(scope: SseSubscriptionKey, event: SyncEvent) {}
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

    private val noopRestart = object : SessionRestartGateway {
        override suspend fun runAll(request: SessionRestartAllRequest) = SessionRestartRunStarted("r", "running")
        override suspend fun currentRun(): SessionRestartRun? = null
        override suspend fun run(runId: String): SessionRestartRun = error("unused")
        override suspend fun cancelRun(runId: String): SessionRestartCancelResponse = SessionRestartCancelResponse(false)
        override suspend fun plan(request: SessionRestartAllRequest) = SessionRestartPlanCounts(0)
        override suspend fun clearStale(meter: SessionRestartStaleJob) = Unit
    }

    private fun item(sessionId: String, status: String, reason: String = "hub said", attempts: Int = 0, updatedAt: Long = 0): MachineRecoveryItem =
        MachineRecoveryItem(sessionId = sessionId, status = status, reason = reason, attempts = attempts, updatedAt = updatedAt)

    @Test
    fun `the report counts the hub's own words including an unknown one as needing review`() = runTest {
        val report = MachineRecoveryReport.of(
            listOf(
                item("s-recovered", "recovered"),
                item("s-pending", "pending"),
                item("s-executing", "executing"),
                item("s-verifying", "verifying"),
                item("s-waiting", "waiting"),
                item("s-uncertain", "uncertain"),
                item("s-attention", "attention"),
                item("s-cancelled", "cancelled"),
                item("s-future", "some-future-status"),
            ),
        )
        assertEquals(9, report.total)
        assertEquals(1, report.recovered)
        assertEquals(3, report.inProgress)
        assertEquals(1, report.waiting)
        // uncertain + attention + the unknown word: silence is unverified.
        assertEquals(3, report.needsReview)
        assertEquals(1, report.cancelled)
        // Everything but the settled tail: in progress + waiting + needs review.
        assertEquals(7, report.open)
        // What needs a human is listed first, and an unknown word is one of them.
        assertEquals("s-uncertain", report.ordered.first().sessionId)
        assertTrue(report.ordered.take(3).map { it.sessionId }.contains("s-future"))
        assertEquals("s-cancelled", report.ordered.last().sessionId)
    }

    @Test
    fun `checkRecovery renders the hub's report for a machine of this namespace`() = runTest {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val machineStore = FakeMachineStore(listOf(sampleMachine()))
            var askedMachine: String? = null
            val vm = MachinesViewModel(
                machineStore = machineStore,
                renameGateway = RenameMachineGateway { _, _ -> },
                scope = scope,
                sessionStore = FakeSessionStore(),
                restartGateway = noopRestart,
                recoveryGateway = MachineRecoveryGateway { machineId ->
                    askedMachine = machineId
                    MachineRecoveryResponse(items = listOf(item("s-1", "recovered"), item("s-2", "uncertain", "restart_outcome_unknown", attempts = 2)))
                },
            )
            vm.checkRecovery("m-1")
            val state = vm.recoveryStates.value["m-1"]!!
            assertFalse(state.checking)
            assertNull(state.error)
            assertFalse(state.unsupported)
            assertEquals("m-1", askedMachine)
            assertEquals(2, state.report!!.total)
            assertEquals(1, state.report.recovered)
            assertEquals(1, state.report.needsReview)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun `an older core's bare 404 says unsupported never empty`() = runTest {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val vm = MachinesViewModel(
                machineStore = FakeMachineStore(listOf(sampleMachine())),
                renameGateway = RenameMachineGateway { _, _ -> },
                scope = scope,
                sessionStore = FakeSessionStore(),
                restartGateway = noopRestart,
                recoveryGateway = MachineRecoveryGateway { _ ->
                    throw ApiError.from(404, "404 Not Found")
                },
            )
            vm.checkRecovery("m-1")
            val state = vm.recoveryStates.value["m-1"]!!
            assertFalse(state.checking)
            assertTrue(state.unsupported)
            // Not an error, not a report: the absent route is neither.
            assertNull(state.error)
            assertNull(state.report)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun `a 404 that names the machine retires the report instead of dressing an offline device in it`() = runTest {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            var answer: () -> MachineRecoveryResponse = { MachineRecoveryResponse(items = listOf(item("s-1", "recovered"))) }
            val vm = MachinesViewModel(
                machineStore = FakeMachineStore(listOf(sampleMachine())),
                renameGateway = RenameMachineGateway { _, _ -> },
                scope = scope,
                sessionStore = FakeSessionStore(),
                restartGateway = noopRestart,
                recoveryGateway = MachineRecoveryGateway { _ -> answer() },
            )
            vm.checkRecovery("m-1")
            assertEquals(1, vm.recoveryStates.value["m-1"]!!.report!!.total)
            answer = { throw ApiError.from(404, """{"error":"Machine not found"}""") }
            vm.checkRecovery("m-1")
            val state = vm.recoveryStates.value["m-1"]!!
            assertTrue(state.machineMissing)
            assertFalse(state.unsupported)
            assertNull(state.report)
            assertNull(state.error)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun `a failed check keeps the hub's earlier report and says the failure`() = runTest {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            var answer: () -> MachineRecoveryResponse = { MachineRecoveryResponse(items = listOf(item("s-1", "waiting"))) }
            val vm = MachinesViewModel(
                machineStore = FakeMachineStore(listOf(sampleMachine())),
                renameGateway = RenameMachineGateway { _, _ -> },
                scope = scope,
                sessionStore = FakeSessionStore(),
                restartGateway = noopRestart,
                recoveryGateway = MachineRecoveryGateway { _ -> answer() },
            )
            vm.checkRecovery("m-1")
            answer = { throw IOException("hub unreachable") }
            vm.checkRecovery("m-1")
            val state = vm.recoveryStates.value["m-1"]!!
            assertFalse(state.checking)
            assertFalse(state.unsupported)
            // The last fact the hub did state stays, plainly older.
            assertEquals(1, state.report!!.total)
            assertEquals("hub unreachable", state.error)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun `a machine this account's list does not hold is never probed`() = runTest {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            var calls = 0
            val vm = MachinesViewModel(
                machineStore = FakeMachineStore(listOf(sampleMachine())),
                renameGateway = RenameMachineGateway { _, _ -> },
                scope = scope,
                sessionStore = FakeSessionStore(),
                restartGateway = noopRestart,
                recoveryGateway = MachineRecoveryGateway { _ ->
                    calls++
                    MachineRecoveryResponse()
                },
            )
            vm.checkRecovery("someone-elses-machine")
            assertEquals(0, calls)
            assertNull(vm.recoveryStates.value["someone-elses-machine"])
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun `a check in flight is not asked twice`() = runTest {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            // The first check stays in flight behind a gate; a second ask while
            // it runs must not reach the hub again.
            val gate = CompletableDeferred<Unit>()
            var calls = 0
            val vm = MachinesViewModel(
                machineStore = FakeMachineStore(listOf(sampleMachine())),
                renameGateway = RenameMachineGateway { _, _ -> },
                scope = scope,
                sessionStore = FakeSessionStore(),
                restartGateway = noopRestart,
                recoveryGateway = MachineRecoveryGateway { _ ->
                    calls++
                    gate.await()
                    MachineRecoveryResponse(items = listOf(item("s-1", "recovered")))
                },
            )
            vm.checkRecovery("m-1")
            vm.checkRecovery("m-1")
            assertEquals(1, calls)
            assertTrue(vm.recoveryStates.value["m-1"]!!.checking)
            gate.complete(Unit)
            val settled = vm.recoveryStates.value["m-1"]!!
            assertEquals(1, settled.report!!.total)
            assertFalse(settled.checking)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun `an upgrade answered pending says the confirmation is owed so the page never says it finished`() = runTest {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val session = AgentUpgradeCoordinator(
                machines = MutableStateFlow(listOf(sampleMachine(listOf(RunnerSkew.CAPABILITY_UPGRADE_RUNNER)))),
                upgradeRunner = { _, _ ->
                    UpgradeRunnerResponse(
                        status = "upgraded",
                        currentVersion = "0.1.7",
                        targetVersion = "0.1.8",
                        message = "Runner 0.1.8 owns the service lock; session verification pending",
                        handoffTriggered = true,
                        phase = UpgradeRunnerResponse.PHASE_PENDING,
                    )
                },
                scope = scope,
            )
            val vm = MachinesViewModel(
                machineStore = FakeMachineStore(listOf(sampleMachine(listOf(RunnerSkew.CAPABILITY_UPGRADE_RUNNER)))),
                renameGateway = RenameMachineGateway { _, _ -> },
                scope = scope,
                sessionStore = FakeSessionStore(),
                restartGateway = noopRestart,
                upgradeSession = session,
            )
            vm.upgradeRunner("m-1")
            val state = vm.upgradeViews.value["m-1"]!!
            assertFalse(state.isError)
            assertEquals(AgentUpgradeNote.PendingAck, state.note)
            assertEquals("Runner 0.1.8 owns the service lock; session verification pending", state.message)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun `the skew banner keeps an upgrade's pending confirmation for its row`() = runTest {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val machines = MutableStateFlow(listOf(sampleMachine(listOf(RunnerSkew.CAPABILITY_UPGRADE_RUNNER))))
            val session = AgentUpgradeCoordinator(
                machines = machines,
                upgradeRunner = { _, _ ->
                    UpgradeRunnerResponse("upgraded", "0.1.7", "0.1.8", "ok", true, UpgradeRunnerResponse.PHASE_PENDING)
                },
                scope = scope,
            )
            val chrome = RunnerSkewChrome(
                machines = machines,
                restartRunner = {},
                scope = scope,
                upgrade = session,
            )
            chrome.upgrade("m-1")
            val row = chrome.state.value.rows.single()
            assertEquals(AgentUpgradeNote.PendingAck, row.upgrade?.note)
            assertNull(chrome.state.value.restartError)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun `the skew banner says a failed upgrade in its own words`() = runTest {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val machines = MutableStateFlow(listOf(sampleMachine(listOf(RunnerSkew.CAPABILITY_UPGRADE_RUNNER))))
            val session = AgentUpgradeCoordinator(
                machines = machines,
                upgradeRunner = { _, _ ->
                    UpgradeRunnerResponse("error", "0.1.7", null, "download failed")
                },
                scope = scope,
            )
            val chrome = RunnerSkewChrome(
                machines = machines,
                restartRunner = {},
                scope = scope,
                upgrade = session,
            )
            chrome.upgrade("m-1")
            val row = chrome.state.value.rows.single()
            assertEquals(AgentUpgradeNote.Failed(R.string.machines_upgrade_runner_failed), row.upgrade?.note)
            assertTrue(row.upgrade?.failed == true)
            assertNull(chrome.state.value.restartError, "the row says it; the banner's restart line stays about restarts")
        } finally {
            scope.cancel()
        }
    }
}
