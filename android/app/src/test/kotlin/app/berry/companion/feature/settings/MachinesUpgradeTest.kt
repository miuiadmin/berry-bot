@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package app.berry.companion.feature.settings

import app.berry.companion.feature.agentupgrade.AgentUpgradeCoordinator
import app.berry.companion.feature.agentupgrade.AgentUpgradeNote
import app.berry.companion.feature.home.RunnerSkewChrome
import app.berry.companion.feature.home.RunnerSkewRowUi
import app.berry.data.sse.SseSubscriptionKey
import app.berry.data.store.MachineListStore
import app.berry.data.store.SessionListStore
import app.berry.protocol.wire.Machine
import app.berry.protocol.wire.MachineMetadata
import app.berry.protocol.wire.ReopenSessionResponse
import app.berry.protocol.wire.RunnerSkew
import app.berry.protocol.wire.RunnerUpgradeState
import app.berry.protocol.wire.SessionRestartAllRequest
import app.berry.protocol.wire.SessionRestartCancelResponse
import app.berry.protocol.wire.SessionRestartPlanCounts
import app.berry.protocol.wire.SessionRestartRun
import app.berry.protocol.wire.SessionRestartRunStarted
import app.berry.protocol.wire.SessionRestartStaleJob
import app.berry.protocol.wire.SessionSummary
import app.berry.protocol.wire.SyncEvent
import app.berry.protocol.wire.UpgradeRunnerResponse
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

/**
 * The agent-OTA upgrade as the machines page and the home version banner
 * share it: one request per tap through the hub-wide session, the live
 * `runnerState.upgrade` record replacing a blind spinner, and the guards
 * that keep a second client (or the Core's auto loop) from stacking on a
 * machine that is already being upgraded.
 */
class MachinesUpgradeTest {

    private fun sampleMachine(capabilities: List<String>?): Machine = Machine(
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
        override suspend fun cancelRun(runId: String) = SessionRestartCancelResponse(false)
        override suspend fun plan(request: SessionRestartAllRequest) = SessionRestartPlanCounts(0)
        override suspend fun clearStale(meter: SessionRestartStaleJob) = Unit
    }

    @Test
    fun `upgradeRunner records the hub's own sentence and re-reads the machine store`() = runTest {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            var refreshes = 0
            val machineStore = FakeMachineStore(listOf(sampleMachine(listOf(RunnerSkew.CAPABILITY_UPGRADE_RUNNER))))
            val sessionStore = FakeSessionStore()
            val session = AgentUpgradeCoordinator(
                machines = machineStore.machines,
                upgradeRunner = { _, _ ->
                    UpgradeRunnerResponse(
                        status = "upgraded",
                        currentVersion = "0.1.7",
                        targetVersion = "0.1.8",
                        message = "Runner upgraded to 0.1.8; handing over cleanly",
                        handoffTriggered = true,
                    )
                },
                scope = scope,
                refreshMachines = { refreshes += 1 },
            )
            val vm = MachinesViewModel(
                machineStore = machineStore,
                renameGateway = RenameMachineGateway { _, _ -> },
                scope = scope,
                sessionStore = sessionStore,
                restartGateway = noopRestart,
                upgradeSession = session,
            )
            vm.upgradeRunner("m-1")
            val state = vm.upgradeViews.value["m-1"]!!
            assertFalse(state.busy)
            assertFalse(state.isError)
            assertEquals(AgentUpgradeNote.PendingAck, state.note)
            assertEquals("Runner upgraded to 0.1.8; handing over cleanly", state.message)
            assertTrue(refreshes > 0, "an answered request re-reads the device list")
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun `a forced upgrade sends the mode the operator confirmed`() = runTest {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val machineStore = FakeMachineStore(listOf(sampleMachine(listOf(RunnerSkew.CAPABILITY_UPGRADE_RUNNER))))
            val modes = mutableListOf<String?>()
            val session = AgentUpgradeCoordinator(
                machines = machineStore.machines,
                upgradeRunner = { _, mode ->
                    // The first answer settles as "checked" (no upgrade owed),
                    // so the second, forced ask is allowed to leave at all.
                    modes += mode
                    if (mode == null) {
                        UpgradeRunnerResponse(status = "up-to-date", currentVersion = "0.1.7", message = "Installed 0.1.7")
                    } else {
                        UpgradeRunnerResponse("upgraded", "0.1.7", "0.1.8", "ok", true)
                    }
                },
                scope = scope,
            )
            val vm = MachinesViewModel(
                machineStore = machineStore,
                renameGateway = RenameMachineGateway { _, _ -> },
                scope = scope,
                sessionStore = FakeSessionStore(),
                restartGateway = noopRestart,
                upgradeSession = session,
            )
            // The idle button (the row's default) asks for the quiet-window
            // takeover; the destructive one, after its confirm, asks for the
            // stop-everything one — the same guarded flow either way.
            vm.upgradeRunner("m-1")
            vm.upgradeRunner("m-1", forced = true)
            runCurrent()
            assertEquals(listOf<String?>(null, "forced"), modes)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun `skew banner enables OTA upgrade when machine advertises upgrade-runner`() = runTest {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val machines = MutableStateFlow(listOf(sampleMachine(listOf(RunnerSkew.CAPABILITY_UPGRADE_RUNNER))))
            var calledWith: String? = null
            val session = AgentUpgradeCoordinator(
                machines = machines,
                upgradeRunner = { id, _ ->
                    calledWith = id
                    UpgradeRunnerResponse("upgraded", "0.1.7", "0.1.8", "ok", true)
                },
                scope = scope,
            )
            val chrome = RunnerSkewChrome(
                machines = machines,
                restartRunner = {},
                scope = scope,
                upgrade = session,
            )
            val row = chrome.state.value.rows.single()
            assertTrue(row.canUpgradeOta)
            chrome.upgrade("m-1")
            assertEquals("m-1", calledWith)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun `the banner row reads the live record another manager started and keeps its button gated`() = runTest {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val machines = MutableStateFlow(
                listOf(
                    sampleMachine(listOf(RunnerSkew.CAPABILITY_UPGRADE_RUNNER)).let { machine ->
                        machine.copy(
                            runnerState = app.berry.protocol.wire.RunnerState(
                                status = "running",
                                pid = 4242,
                                httpPort = 8080,
                                startedAt = 100,
                                upgrade = RunnerUpgradeState(
                                    phase = "waiting_idle",
                                    targetVersion = "0.1.8",
                                    startedAt = 100,
                                    updatedAt = 100,
                                    pid = 4242,
                                ),
                            ),
                        )
                    },
                ),
            )
            var posted = 0
            val session = AgentUpgradeCoordinator(
                machines = machines,
                upgradeRunner = { _, _ ->
                    posted += 1
                    UpgradeRunnerResponse("upgraded", "0.1.7", "0.1.8", "ok", true)
                },
                scope = scope,
            )
            val chrome = RunnerSkewChrome(
                machines = machines,
                restartRunner = {},
                scope = scope,
                upgrade = session,
            )
            val row: RunnerSkewRowUi = chrome.state.value.rows.single()
            assertEquals(AgentUpgradeNote.WaitingIdle, row.upgrade?.note)
            assertTrue(row.upgrade?.blocked == true, "the manager owns the upgrade; a tap is watched, not sent")

            chrome.upgrade("m-1")
            assertEquals(0, posted, "a live manager's record blocks the manual request")
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun `a banner upgrade and a machines-page upgrade are one request`() = runTest {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val machines = MutableStateFlow(listOf(sampleMachine(listOf(RunnerSkew.CAPABILITY_UPGRADE_RUNNER))))
            var posted = 0
            val session = AgentUpgradeCoordinator(
                machines = machines,
                upgradeRunner = { _, _ ->
                    posted += 1
                    UpgradeRunnerResponse("upgraded", "0.1.7", "0.1.8", "ok", true)
                },
                scope = scope,
            )
            val chrome = RunnerSkewChrome(
                machines = machines,
                restartRunner = {},
                scope = scope,
                upgrade = session,
            )
            val vm = MachinesViewModel(
                machineStore = FakeMachineStore(machines.value),
                renameGateway = RenameMachineGateway { _, _ -> },
                scope = scope,
                sessionStore = FakeSessionStore(),
                restartGateway = noopRestart,
                upgradeSession = session,
            )

            chrome.upgrade("m-1")
            vm.upgradeRunner("m-1") // the same frame, the other surface: one request
            runCurrent()
            assertEquals(1, posted)
        } finally {
            scope.cancel()
        }
    }
}
