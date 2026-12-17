@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package app.berry.companion.feature.settings

import app.berry.data.api.ApiError
import app.berry.protocol.wire.DbPruneDryRunResponse
import app.berry.protocol.wire.DbPruneSessionPlan
import app.berry.protocol.wire.DbPruneStatus
import app.berry.protocol.wire.SqliteStorageUsageResponse
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

class StorageViewModelTest {

    private fun usage(total: Long): SqliteStorageUsageResponse = SqliteStorageUsageResponse(
        path = "/data/hub.sqlite",
        databaseBytes = total,
        walBytes = 0,
        shmBytes = 0,
        totalBytes = total,
    )

    private class FakeGateway : StorageGateway {
        var result: SqliteStorageUsageResponse = SqliteStorageUsageResponse(
            path = "/data/hub.sqlite",
            databaseBytes = 100,
            walBytes = 10,
            shmBytes = 5,
            totalBytes = 115,
        )
        var failure: Exception? = null
        var calls = 0

        override suspend fun sqliteUsage(): SqliteStorageUsageResponse {
            calls += 1
            failure?.let { throw it }
            return result
        }
    }

    private fun TestScope.buildViewModel(gateway: StorageGateway): Pair<StorageViewModel, CoroutineScope> {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val scope = CoroutineScope(SupervisorJob() + dispatcher)
        return StorageViewModel(gateway = gateway, scope = scope) to scope
    }

    @Test
    fun `initial load failure shows the error state`() = runTest {
        val gateway = FakeGateway().apply { failure = RuntimeException("hub down") }
        val (vm, scope) = buildViewModel(gateway)

        vm.start()
        advanceUntilIdle()

        val error = assertIs<StorageUiState.Error>(vm.state.value)
        assertEquals("hub down", error.message)
        assertTrue(!error.isForbidden)

        scope.cancel()
    }

    @Test
    fun `initial 403 maps to the forbidden error`() = runTest {
        val gateway = FakeGateway().apply { failure = ApiError(status = 403) }
        val (vm, scope) = buildViewModel(gateway)

        vm.start()
        advanceUntilIdle()

        val error = assertIs<StorageUiState.Error>(vm.state.value)
        assertTrue(error.isForbidden)

        scope.cancel()
    }

    @Test
    fun `a failed refresh keeps the snapshot and surfaces the reason`() = runTest {
        val gateway = FakeGateway()
        val (vm, scope) = buildViewModel(gateway)

        vm.start()
        advanceUntilIdle()
        val first = assertIs<StorageUiState.Data>(vm.state.value)
        assertEquals(115L, first.usage.totalBytes)
        assertNull(first.refreshError)

        gateway.failure = RuntimeException("weak network")
        vm.refresh()
        advanceUntilIdle()

        val kept = assertIs<StorageUiState.Data>(vm.state.value)
        // Web parity: the old picture and the error row coexist.
        assertEquals(first.usage, kept.usage)
        assertEquals("weak network", kept.refreshError)
        assertTrue(!kept.isRefreshing)

        // Recovery clears the refresh error.
        gateway.failure = null
        gateway.result = usage(200)
        vm.refresh()
        advanceUntilIdle()
        val recovered = assertIs<StorageUiState.Data>(vm.state.value)
        assertEquals(200L, recovered.usage.totalBytes)
        assertNull(recovered.refreshError)

        scope.cancel()
    }

    @Test
    fun `a 403 refresh drops the cross-permission snapshot`() = runTest {
        val gateway = FakeGateway()
        val (vm, scope) = buildViewModel(gateway)

        vm.start()
        advanceUntilIdle()
        assertIs<StorageUiState.Data>(vm.state.value)

        // The identity lost owner mid-session: the old (owner-only) picture
        // must not linger across the permission boundary.
        gateway.failure = ApiError(status = 403)
        vm.refresh()
        advanceUntilIdle()

        val error = assertIs<StorageUiState.Error>(vm.state.value)
        assertTrue(error.isForbidden)

        scope.cancel()
    }

    @Test
    fun `refresh while refreshing is ignored`() = runTest {
        val gateway = FakeGateway()
        val (vm, scope) = buildViewModel(gateway)

        vm.start()
        advanceUntilIdle()
        vm.refresh() // in-flight: not advanced yet
        vm.refresh() // ignored — one load at a time
        advanceUntilIdle()

        assertEquals(2, gateway.calls)

        scope.cancel()
    }

    @Test
    fun `db prune gateway loads status, runs dry-run preview, starts and cancels, and hides on 403`() = runTest {
        val gateway = FakeGateway()
        var pruneRunning = false
        var cancelCalls = 0
        val pruneGateway = object : DbPruneGateway {
            override suspend fun status() = DbPruneStatus(
                enabled = true,
                running = pruneRunning,
                dbSizeBytes = 2_048L,
                freelistPages = 3L,
            )

            override suspend fun dryRun() = DbPruneDryRunResponse(
                totalPrunableMessages = 50,
                sessions = listOf(
                    DbPruneSessionPlan(
                        sessionId = "s1",
                        title = "Test Session",
                        pruneCount = 50,
                        cutBeforeSeq = 51L,
                    ),
                ),
            )

            override suspend fun start() {
                pruneRunning = true
            }

            override suspend fun cancel() {
                cancelCalls += 1
                pruneRunning = false
            }
        }
        val scope = kotlinx.coroutines.CoroutineScope(
            kotlinx.coroutines.SupervisorJob() + kotlinx.coroutines.test.StandardTestDispatcher(testScheduler),
        )
        val vm = StorageViewModel(gateway, scope, dbPruneGateway = pruneGateway)

        vm.start()
        advanceUntilIdle()
        assertTrue(vm.dbPruneState.value.available)
        assertEquals(2_048L, vm.dbPruneState.value.status?.dbSizeBytes)

        vm.previewDbPrune()
        advanceUntilIdle()
        assertEquals(50, vm.dbPruneState.value.dryRunReport?.totalPrunableMessages)

        vm.startDbPrune()
        runCurrent()
        assertTrue(vm.dbPruneState.value.status?.running == true)
        assertNull(vm.dbPruneState.value.dryRunReport)

        vm.cancelDbPrune()
        advanceUntilIdle()
        assertEquals(1, cancelCalls)
        assertTrue(vm.dbPruneState.value.status?.running == false)

        val forbiddenVm = StorageViewModel(
            gateway,
            scope,
            dbPruneGateway = object : DbPruneGateway {
                override suspend fun status(): DbPruneStatus = throw ApiError(status = 403)
                override suspend fun dryRun(): DbPruneDryRunResponse = throw ApiError(status = 403)
                override suspend fun start() = Unit
                override suspend fun cancel() = Unit
            },
        )
        forbiddenVm.start()
        advanceUntilIdle()
        assertTrue(!forbiddenVm.dbPruneState.value.available)

        scope.cancel()
    }
}
