package app.berry.companion.feature.settings

import app.berry.companion.feature.home.RunnerSkewChrome
import app.berry.data.sse.SseSubscriptionKey
import app.berry.data.store.MachineListStore
import app.berry.data.store.SessionListStore
import app.berry.protocol.wire.Machine
import app.berry.protocol.wire.MachineMetadata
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
import kotlinx.coroutines.test.runTest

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
    fun `upgradeRunner records hub message and refreshes machine store`() = runTest {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val machineStore = FakeMachineStore(listOf(sampleMachine(listOf(RunnerSkew.CAPABILITY_UPGRADE_RUNNER))))
            val sessionStore = FakeSessionStore()
            val vm = MachinesViewModel(
                machineStore = machineStore,
                renameGateway = RenameMachineGateway { _, _ -> },
                scope = scope,
                sessionStore = sessionStore,
                restartGateway = noopRestart,
                upgradeRunnerGateway = {
                    UpgradeRunnerResponse(
                        status = "upgraded",
                        currentVersion = "0.1.7",
                        targetVersion = "0.1.8",
                        message = "Runner upgraded to 0.1.8; handing over cleanly",
                        handoffTriggered = true,
                    )
                },
            )
            vm.upgradeRunner("m-1")
            val state = vm.upgradeStates.value["m-1"]!!
            assertFalse(state.upgrading)
            assertFalse(state.isError)
            assertEquals("Runner upgraded to 0.1.8; handing over cleanly", state.message)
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
            val chrome = RunnerSkewChrome(
                machines = machines,
                restartRunner = {},
                scope = scope,
                upgradeRunner = { id ->
                    calledWith = id
                    UpgradeRunnerResponse("upgraded", "0.1.7", "0.1.8", "ok", true)
                },
            )
            val row = chrome.state.value.rows.single()
            assertTrue(row.canUpgradeOta)
            chrome.upgrade("m-1")
            assertEquals("m-1", calledWith)
        } finally {
            scope.cancel()
        }
    }
}
