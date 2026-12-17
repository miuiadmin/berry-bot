package app.berry.companion.feature.settings

import app.berry.data.api.ApiError
import app.berry.protocol.wire.DbPruneDryRunResponse
import app.berry.protocol.wire.DbPruneStatus
import app.berry.protocol.wire.SqliteStorageUsageResponse
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/** Transport seam (`BerryApi.getSqliteStorageUsage`) for JVM tests. */
fun interface StorageGateway {
    suspend fun sqliteUsage(): SqliteStorageUsageResponse
}

/** Transport seam for `/api/maintenance/db-prune` (owner-only). */
interface DbPruneGateway {
    suspend fun status(): DbPruneStatus
    suspend fun dryRun(): DbPruneDryRunResponse
    suspend fun start()
    suspend fun cancel()
}

data class DbPruneUiState(
    val loading: Boolean = false,
    val available: Boolean = false,
    val status: DbPruneStatus? = null,
    val dryRunReport: DbPruneDryRunResponse? = null,
    val actionPending: Boolean = false,
    val error: String? = null,
)

sealed interface StorageUiState {
    data object Loading : StorageUiState

    data class Error(
        val message: String?,
        /** 403: non-owner namespace (mirror of the usage screen). */
        val isForbidden: Boolean,
    ) : StorageUiState

    data class Data(
        val usage: SqliteStorageUsageResponse,
        val isRefreshing: Boolean = false,
        /**
         * A failed *refresh* while the last snapshot stays up (web
         * `storage.tsx`: the error row and `query.data` render together).
         * Null while no refresh failed.
         */
        val refreshError: String? = null,
    ) : StorageUiState
}

/**
 * Storage-dashboard state: initial load + explicit refresh + owner DB prune
 * maintenance (web `routes/settings/storage.tsx` parity).
 */
class StorageViewModel(
    private val gateway: StorageGateway,
    private val scope: CoroutineScope,
    private val dbPruneGateway: DbPruneGateway? = null,
) {

    private val mutableState = MutableStateFlow<StorageUiState>(StorageUiState.Loading)
    val state: StateFlow<StorageUiState> = mutableState.asStateFlow()

    private val mutableDbPrune = MutableStateFlow(DbPruneUiState())
    val dbPruneState: StateFlow<DbPruneUiState> = mutableDbPrune.asStateFlow()

    private var loadJob: Job? = null
    private var prunePollJob: Job? = null

    fun start() {
        if (loadJob == null) {
            refresh()
            refreshDbPrune()
        }
    }

    fun refresh() {
        if ((mutableState.value as? StorageUiState.Data)?.isRefreshing == true) return
        loadJob?.cancel()
        val hadSnapshot = (mutableState.value as? StorageUiState.Data)?.usage
        mutableState.value = when (val current = mutableState.value) {
            is StorageUiState.Data -> current.copy(isRefreshing = true, refreshError = null)
            else -> StorageUiState.Loading
        }
        loadJob = scope.launch {
            mutableState.value = try {
                StorageUiState.Data(gateway.sqliteUsage())
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (e: Exception) {
                val forbidden = (e as? ApiError)?.status == 403
                if (hadSnapshot != null && !forbidden) {
                    StorageUiState.Data(hadSnapshot, refreshError = e.message)
                } else {
                    StorageUiState.Error(
                        message = e.message,
                        isForbidden = forbidden,
                    )
                }
            }
        }
    }

    fun refreshDbPrune() {
        val pruneApi = dbPruneGateway ?: return
        mutableDbPrune.value = mutableDbPrune.value.copy(loading = true, error = null)
        scope.launch {
            try {
                val status = pruneApi.status()
                mutableDbPrune.value = mutableDbPrune.value.copy(
                    loading = false,
                    available = true,
                    status = status,
                    error = null,
                )
                if (status.running) {
                    schedulePrunePoll()
                } else {
                    prunePollJob?.cancel()
                    prunePollJob = null
                }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (e: Exception) {
                val httpStatus = (e as? ApiError)?.status
                if (httpStatus == 403 || httpStatus == 404 || httpStatus == 503) {
                    mutableDbPrune.value = DbPruneUiState(loading = false, available = false)
                } else {
                    mutableDbPrune.value = mutableDbPrune.value.copy(
                        loading = false,
                        error = e.message,
                    )
                }
            }
        }
    }

    fun previewDbPrune() {
        val pruneApi = dbPruneGateway ?: return
        if (mutableDbPrune.value.actionPending) return
        mutableDbPrune.value = mutableDbPrune.value.copy(actionPending = true, error = null)
        scope.launch {
            try {
                val report = pruneApi.dryRun()
                mutableDbPrune.value = mutableDbPrune.value.copy(
                    actionPending = false,
                    dryRunReport = report,
                    error = null,
                )
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (e: Exception) {
                mutableDbPrune.value = mutableDbPrune.value.copy(
                    actionPending = false,
                    error = e.message,
                )
            }
        }
    }

    fun startDbPrune() {
        val pruneApi = dbPruneGateway ?: return
        if (mutableDbPrune.value.actionPending) return
        mutableDbPrune.value = mutableDbPrune.value.copy(actionPending = true, error = null)
        scope.launch {
            try {
                pruneApi.start()
                mutableDbPrune.value = mutableDbPrune.value.copy(
                    actionPending = false,
                    dryRunReport = null,
                )
                refreshDbPrune()
                schedulePrunePoll()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (e: Exception) {
                mutableDbPrune.value = mutableDbPrune.value.copy(
                    actionPending = false,
                    error = e.message,
                )
            }
        }
    }

    fun cancelDbPrune() {
        val pruneApi = dbPruneGateway ?: return
        if (mutableDbPrune.value.actionPending) return
        mutableDbPrune.value = mutableDbPrune.value.copy(actionPending = true, error = null)
        scope.launch {
            try {
                pruneApi.cancel()
                mutableDbPrune.value = mutableDbPrune.value.copy(actionPending = false)
                refreshDbPrune()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (e: Exception) {
                mutableDbPrune.value = mutableDbPrune.value.copy(
                    actionPending = false,
                    error = e.message,
                )
            }
        }
    }

    private fun schedulePrunePoll() {
        if (prunePollJob?.isActive == true) return
        val pruneApi = dbPruneGateway ?: return
        prunePollJob = scope.launch {
            while (true) {
                delay(2_000L)
                val status = try {
                    pruneApi.status()
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (_: Exception) {
                    break
                }
                mutableDbPrune.value = mutableDbPrune.value.copy(
                    available = true,
                    status = status,
                )
                if (!status.running) {
                    refresh()
                    break
                }
            }
        }
    }
}
