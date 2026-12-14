package app.berry.companion.feature.settings

import app.berry.data.api.ApiError
import app.berry.data.store.MachineListStore
import app.berry.data.store.SessionListStore
import app.berry.protocol.wire.Machine
import app.berry.protocol.wire.MachineRecoveryItem
import app.berry.protocol.wire.MachineRecoveryResponse
import app.berry.protocol.wire.RecoveryItemStatus
import app.berry.protocol.wire.SessionSummary
import app.berry.protocol.wire.UpgradeRunnerResponse
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** Transport seam over `PATCH /api/machines/:id` (fake in JVM tests). */
fun interface RenameMachineGateway {
    /**
     * An empty [displayName] clears the custom name back to the hostname
     * (hence no min-length). Throws on transport/hub failure.
     */
    suspend fun rename(machineId: String, displayName: String)
}

/** Transport seam over `GET /api/machines/:id/recovery` (fake in JVM tests). */
fun interface MachineRecoveryGateway {
    /**
     * The device's read-only recovery report. Throws [ApiError] (404 for an
     * older Core or a machine the hub does not list; 403 for another
     * namespace's machine) — the failure is the answer, never "no items".
     */
    suspend fun recovery(machineId: String): MachineRecoveryResponse
}

/**
 * What the Machines page reads off the session list: how many sessions are
 * online in all (the header's line and the confirm's count), how many on each
 * machine (the row's own button and the count that ask would take), and the
 * names to say in the progress dialog.
 *
 * "Online" is the web's `session.active` — the hub's word that the session's
 * process is reachable — not this page's own idea of anything.
 */
data class OnlineSessions(
    val total: Int = 0,
    /** Active sessions per machine id; a machine with none is absent. */
    val byMachine: Map<String, Int> = emptyMap(),
    /** Every session's name, so a run's row can name one that is no longer in the list. */
    val names: Map<String, String> = emptyMap(),
) {
    /** How many of one machine's sessions are online (web `onlineOf`). */
    fun countFor(machineId: String): Int = byMachine[machineId] ?: 0

    /** Web `sessionName`: the session's name, else the last segment of its path, else nothing. */
    fun nameOf(sessionId: String): String? = names[sessionId]

    companion object {
        val EMPTY = OnlineSessions()

        /** What the session list says, as this page reads it. */
        fun of(sessions: List<SessionSummary>): OnlineSessions {
            val names = sessions.mapNotNull { session -> sessionName(session)?.let { session.id to it } }.toMap()
            val byMachine = sessions.filter { it.active }
                .mapNotNull { it.metadata?.machineId?.takeIf { machineId -> machineId.isNotEmpty() } }
                .groupingBy { it }
                .eachCount()
            return OnlineSessions(
                total = sessions.count { it.active },
                byMachine = byMachine,
                names = names,
            )
        }

        private fun sessionName(session: SessionSummary): String? =
            session.metadata?.name?.takeIf { it.isNotEmpty() }
                ?: session.metadata?.path?.split('/')?.filter { it.isNotEmpty() }?.lastOrNull()
    }
}

/** Row-level presentation helpers (web `useMachineLabels` + `machines.tsx`). */
object MachinesUi {

    /** Web `getMachineTitle`: displayName → host → id prefix (blank = skip). */
    fun title(machine: Machine): String =
        machine.metadata?.displayName?.takeIf { it.isNotEmpty() }
            ?: machine.metadata?.host?.takeIf { it.isNotEmpty() }
            ?: machine.id.take(8)

    /** Web subtitle: `[host, platform].filter(Boolean).join(' · ')`. */
    fun subtitle(machine: Machine): String? {
        val parts = listOfNotNull(
            machine.metadata?.host?.takeIf { it.isNotEmpty() },
            machine.metadata?.platform?.takeIf { it.isNotEmpty() },
        )
        return if (parts.isEmpty()) null else parts.joinToString(" · ")
    }
}

/** What a save attempt did (drives the row's edit/error state). */
sealed interface RenameOutcome {
    /** Renamed on the hub; the store was refreshed. */
    data object Saved : RenameOutcome

    /** Draft matched the stored name — no request was sent (web `save`). */
    data object Unchanged : RenameOutcome

    /** Rename failed; the row stays in edit mode with the error shown. */
    data object Failed : RenameOutcome
}

/**
 * Machines settings screen state (web `/settings/machines` twin): the live
 * machine list (in-memory [MachineListStore] — the hub only returns online
 * runners, and offline machines are dropped from the store on SSE) plus inline
 * rename. An unchanged draft short-circuits without a request; an empty name
 * clears the custom name back to the hostname; success refreshes the store
 * (web `invalidateQueries(queryKeys.machines)`).
 *
 * P6p adds "restart all sessions": the header's count of online sessions, the
 * button that asks about every one of them, each machine row's own ask about
 * its sessions, and the run those clicks start ([restart]) — the same list the
 * session page holds is what a restart of everything takes, as on the web.
 */
/** Per-machine OTA upgrade UI state. */
data class RunnerUpgradeUiState(
    val upgrading: Boolean = false,
    val message: String? = null,
    val isError: Boolean = false,
    /**
     * RFC 002 `phase` from the hub: `pending`/`installed` mean the upgrade is
     * not done (sessions still owed); only `verified` is. Null on an older
     * runner — the hub's message is shown as-is and never read as verified.
     */
    val phase: String? = null,
)

/**
 * One device's recovery report as the page reads it (RFC 002 §6): the tickets
 * themselves plus the totals that say how far recovery is — never a claim
 * that anything finished, because a restored session is not a completed task.
 */
data class MachineRecoveryReport(
    val items: List<MachineRecoveryItem>,
    val recovered: Int,
    val inProgress: Int,
    val waiting: Int,
    val needsReview: Int,
    val cancelled: Int,
) {
    val total: Int get() = items.size

    /** Tickets not yet settled either way (everything but recovered/cancelled). */
    val open: Int get() = total - recovered - cancelled

    /**
     * The order the page lists them in: what needs a human first (uncertain,
     * attention, and any status this client does not know — silence is
     * unverified, never success), then work in flight, then waiting, then the
     * settled tail.
     */
    val ordered: List<MachineRecoveryItem>
        get() = items.sortedWith(
            compareBy(
                { rankOf(it.verdict) },
                { -(it.updatedAt) },
            ),
        )

    companion object {
        private fun rankOf(status: RecoveryItemStatus?): Int = when (status) {
            RecoveryItemStatus.ATTENTION, RecoveryItemStatus.UNCERTAIN -> 0
            null -> 0
            RecoveryItemStatus.PENDING, RecoveryItemStatus.EXECUTING, RecoveryItemStatus.VERIFYING -> 1
            RecoveryItemStatus.WAITING -> 2
            RecoveryItemStatus.RECOVERED -> 3
            RecoveryItemStatus.CANCELLED -> 4
        }

        /** The hub's answer as this page reads it — counts, not conclusions. */
        fun of(items: List<MachineRecoveryItem>): MachineRecoveryReport {
            fun count(status: RecoveryItemStatus) = items.count { it.verdict == status }
            val unknown = items.count { it.verdict == null }
            return MachineRecoveryReport(
                items = items,
                recovered = count(RecoveryItemStatus.RECOVERED),
                inProgress = count(RecoveryItemStatus.PENDING) + count(RecoveryItemStatus.EXECUTING) + count(RecoveryItemStatus.VERIFYING),
                waiting = count(RecoveryItemStatus.WAITING),
                // An unknown word is owed an explanation, not a verdict.
                needsReview = count(RecoveryItemStatus.UNCERTAIN) + count(RecoveryItemStatus.ATTENTION) + unknown,
                cancelled = count(RecoveryItemStatus.CANCELLED),
            )
        }
    }
}

/** Per-machine read-only recovery check state (RFC 002's device-page report). */
data class MachineRecoveryUiState(
    val checking: Boolean = false,
    val report: MachineRecoveryReport? = null,
    /** The hub answered 404 without naming the machine: an older Core with no report to give. */
    val unsupported: Boolean = false,
    /** The hub's 404 named the machine: it is not listed right now, so the last report was retired. */
    val machineMissing: Boolean = false,
    /** Any other failure, in the hub's own words where it sent any. */
    val error: String? = null,
)

class MachinesViewModel(
    private val machineStore: MachineListStore,
    private val renameGateway: RenameMachineGateway,
    private val scope: CoroutineScope,
    /** The session list: what "online" counts, and the names the restart dialog says. */
    sessionStore: SessionListStore,
    /** The five restart endpoints (web `useSessionRestartAll`'s `api`). */
    restartGateway: SessionRestartGateway,
    private val upgradeRunnerGateway: (suspend (machineId: String) -> UpgradeRunnerResponse)? = null,
    private val recoveryGateway: MachineRecoveryGateway? = null,
) {

    val machines = machineStore.machines

    private val _upgradeStates = MutableStateFlow<Map<String, RunnerUpgradeUiState>>(emptyMap())
    val upgradeStates: StateFlow<Map<String, RunnerUpgradeUiState>> = _upgradeStates

    fun upgradeRunner(machineId: String) {
        val gateway = upgradeRunnerGateway ?: return
        if (_upgradeStates.value[machineId]?.upgrading == true) return
        _upgradeStates.update { it + (machineId to RunnerUpgradeUiState(upgrading = true)) }
        scope.launch {
            try {
                val res = gateway(machineId)
                val failed = res.status == "error"
                _upgradeStates.update {
                    it + (machineId to RunnerUpgradeUiState(upgrading = false, message = res.message, isError = failed, phase = res.phase))
                }
                if (!failed) runCatching { machineStore.refresh() }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                _upgradeStates.update {
                    it + (machineId to RunnerUpgradeUiState(upgrading = false, message = error.message, isError = true))
                }
            }
        }
    }

    private val _recoveryStates = MutableStateFlow<Map<String, MachineRecoveryUiState>>(emptyMap())
    val recoveryStates: StateFlow<Map<String, MachineRecoveryUiState>> = _recoveryStates

    /**
     * One read-only check of a device's recovery report (RFC 002: "重新检查"
     * only probes and verifies — it never reruns or advances anything). The
     * check is asked only for a machine this account's own namespace list
     * holds; the hub's namespace scoping stays the real enforcement, and the
     * answer replaces any earlier report for that machine.
     */
    fun checkRecovery(machineId: String) {
        val gateway = recoveryGateway ?: return
        if (_recoveryStates.value[machineId]?.checking == true) return
        // Authorization isolation: only a machine of this namespace's own list
        // is asked; an id the store does not hold is not ours to probe.
        if (machines.value.none { it.id == machineId }) return
        _recoveryStates.update { states ->
            states + (
                machineId to (states[machineId] ?: MachineRecoveryUiState())
                    .copy(checking = true, error = null, unsupported = false, machineMissing = false)
                )
        }
        scope.launch {
            try {
                val response = gateway.recovery(machineId)
                _recoveryStates.update {
                    it + (machineId to MachineRecoveryUiState(report = MachineRecoveryReport.of(response.items)))
                }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                val apiError = error as? ApiError
                // The hub's own machine-not-found sentence names the machine; a
                // bare 404 is an older Core that has no report route at all.
                val machineMissing = apiError?.status == 404 && apiError.code == MACHINE_NOT_FOUND_ERROR
                val unsupported = apiError?.status == 404 && !machineMissing
                _recoveryStates.update { states ->
                    val previous = states[machineId] ?: MachineRecoveryUiState()
                    states + (
                        machineId to previous.copy(
                            checking = false,
                            unsupported = unsupported,
                            machineMissing = machineMissing,
                            error = when {
                                unsupported || machineMissing -> null
                                else -> error.message ?: ""
                            },
                            // A failed check retires nothing an older Core did
                            // state; a machine the hub no longer lists retires
                            // its stale numbers rather than dress an offline
                            // device up in them.
                            report = if (machineMissing) null else previous.report,
                        )
                        )
                }
            }
        }
    }

    private companion object {
        /** `requireMachine`'s 404 body: `{"error":"Machine not found"}`. */
        const val MACHINE_NOT_FOUND_ERROR = "Machine not found"
    }

    /** Online sessions in all, per machine, and by name — the page's counts and the dialog's rows. */
    val online: StateFlow<OnlineSessions> = sessionStore.sessions
        .map(OnlineSessions::of)
        .stateIn(scope, SharingStarted.Eagerly, OnlineSessions.EMPTY)

    /**
     * "Restart all sessions", from the click to the last session of the run: the
     * dialog's whole state machine, kept here so the page survives a
     * recomposition and dies with its view model.
     */
    val restart: RestartSessionsMachine = RestartSessionsMachine(restartGateway, scope)

    init {
        // Fresh list on entry (web `useMachines` refetch); coalesced + silent.
        machineStore.scheduleRefresh()
    }

    /**
     * A machine's name as the restart dialog says it (`permission_needed` names
     * the machine whose Documents permission is missing).
     */
    fun machineName(machineId: String): String? =
        machines.value.firstOrNull { it.id == machineId }?.let(MachinesUi::title)

    /** A session's name as the restart dialog says it, when the list still holds the session. */
    fun sessionName(sessionId: String): String? = online.value.nameOf(sessionId)

    /**
     * Saves [draft] for [machineId]. The comparison baseline is the stored
     * display name (not the title fallback), exactly like the web row.
     */
    suspend fun rename(machineId: String, draft: String): RenameOutcome {
        val machine = machines.value.firstOrNull { it.id == machineId }
        val next = draft.trim()
        if (machine != null && next == (machine.metadata?.displayName ?: "")) {
            return RenameOutcome.Unchanged
        }
        return try {
            renameGateway.rename(machineId, next)
            // The hub also pushes a machine-updated SSE; a direct refresh makes
            // the new name land immediately even when the event races or is
            // dropped. Best-effort: the rename itself already succeeded.
            runCatching { machineStore.refresh() }
            RenameOutcome.Saved
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Exception) {
            RenameOutcome.Failed
        }
    }
}
