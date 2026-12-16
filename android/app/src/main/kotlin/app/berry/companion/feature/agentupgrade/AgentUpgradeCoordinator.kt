package app.berry.companion.feature.agentupgrade

import app.berry.companion.R
import app.berry.protocol.wire.Machine
import app.berry.protocol.wire.RunnerUpgrade
import app.berry.protocol.wire.RunnerUpgradePhase
import app.berry.protocol.wire.RunnerUpgradeState
import app.berry.protocol.wire.UpgradeModes
import app.berry.protocol.wire.UpgradeRunnerResponse
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/**
 * The one hub-wide owner of agent-OTA upgrade requests (web
 * `useAgentUpgrade`, hoisted out of the per-row hook so the home banner and
 * the machines settings page share it): the synchronous per-device lock, the
 * live-manager guard, the expected-version memory, and the elastic
 * device-list refresh.
 *
 * What it never does: resend an install because a wait was long, call a
 * timeout a failure, or let a manual tap stack on an upgrade another manager
 * (this app's own request, another client, or the Core's auto-upgrade loop)
 * already owns.
 */
class AgentUpgradeCoordinator(
    private val machines: StateFlow<List<Machine>>,
    /**
     * `POST /api/machines/:id/upgrade-runner` — the mode rides the request
     * body (`null`/[UpgradeModes.IDLE] = the quiet-window takeover every
     * older sender asked for; [UpgradeModes.FORCED] = stop the busy
     * conversations first).
     */
    private val upgradeRunner: suspend (machineId: String, mode: String?) -> UpgradeRunnerResponse,
    private val scope: CoroutineScope,
    /** Fire-and-forget device-list re-read (web `invalidateQueries(machines)`); read-only. */
    private val refreshMachines: () -> Unit = {},
    private val nowMs: () -> Long = { System.currentTimeMillis() },
    /** Web `POLL_DELAYS`: the elastic ladder a watched upgrade is re-read on. */
    private val pollDelaysMs: List<Long> = DEFAULT_POLL_DELAYS_MS,
) : AgentUpgradeSession {

    /** This app's own requests, keyed by machine id (web `Attempt` cache). */
    private val attempts = MutableStateFlow<Map<String, AgentUpgradeAttempt>>(emptyMap())

    /** The version an observed upgrade is moving its machine to (web `expected`). */
    private val expected = MutableStateFlow<Map<String, String>>(emptyMap())

    /** When this client first saw the current record value of each machine (the staleness anchor). */
    private val firstSeen = MutableStateFlow<Map<String, Long>>(emptyMap())

    /** Bumped when time passing alone changes what the rows should say (a 4-minute deadline firing). */
    private val tick = MutableStateFlow(0L)

    /** The synchronous per-device request lock — set in [start] before any coroutine runs. */
    private val inFlight = MutableStateFlow<Set<String>>(emptySet())

    /** Record-value identities already seen, so the anchor follows the value (collector-confined). */
    private val seenKeys = HashMap<String, String>()

    override val views: StateFlow<Map<String, AgentUpgradeView>> =
        combine(machines, attempts, expected, firstSeen, tick) { list, own, expect, seen, _ ->
            foldAll(list, own, expect, seen, nowMs())
        }.stateIn(scope, SharingStarted.Eagerly, emptyMap())

    init {
        // Track what the device list says: the expected version of an upgrade
        // in flight, and when this client first saw each record value. Runs
        // before the views combine below sees the same emission.
        scope.launch {
            machines.collect { list ->
                val now = nowMs()
                list.forEach { machine -> track(machine, now) }
            }
        }
        // The elastic refresh: while a machine's upgrade is in flight (a live
        // active record, or this app's own unconfirmed request), re-read the
        // device list on the web's poll ladder; a record that moves resets
        // the ladder; four minutes without movement fire the verification
        // tick and stop that record's polls. Nothing here writes anything —
        // a timeout is never a resend.
        scope.launch { watchLoop() }
    }

    /** One guarded upgrade request per machine (web `start`), in the mode the caller asked for. */
    override fun start(machineId: String, mode: String?) {
        val machine = machines.value.firstOrNull { it.id == machineId } ?: return
        val current = RunnerUpgrade.generation(machine)
        // Everything the fold says now, read synchronously — the guards must
        // hold even before any recomposition sees a new state.
        if (!machine.active) return
        if (foldMachine(machine, machineId).blocked) return
        // A same-generation attempt of ours that is still owed an outcome:
        // no second request (web `start`'s previous-attempt guard). A plain
        // classified failure may be retried; only the "no confirmation yet"
        // wording keeps the gate closed (a resend is what it warns about).
        val previous = attempts.value[machineId]
        if (previous != null && previous.generation == current &&
            (
                previous.stage == AgentUpgradeAttempt.Stage.SENDING ||
                    previous.stage == AgentUpgradeAttempt.Stage.PENDING ||
                    (
                        previous.stage == AgentUpgradeAttempt.Stage.ERROR &&
                            classifyUpgradeFailure(previous.message) == R.string.agent_upgrade_note_unknown
                        )
                )
        ) return

        // The synchronous per-device lock: a second tap in the same frame —
        // from the banner, the settings row, or both — meets it already set.
        var acquired = false
        inFlight.update { busy ->
            if (machineId in busy) busy else {
                acquired = true
                busy + machineId
            }
        }
        if (!acquired) return

        val request = AgentUpgradeAttempt(
            generation = current,
            startedAt = nowMs(),
            fromVersion = machine.metadata?.happyCliVersion?.takeIf { it.isNotEmpty() },
            priorFailureAt = RunnerUpgrade.live(machine)
                ?.takeIf { RunnerUpgradePhase.fromWire(it.phase) == RunnerUpgradePhase.FAILED }
                ?.updatedAt,
            stage = AgentUpgradeAttempt.Stage.SENDING,
        )
        attempts.update { it + (machineId to request) }
        scope.launch {
            try {
                val result = upgradeRunner(machineId, mode)
                val next = request.copy(
                    stage = when (result.status) {
                        "up-to-date" -> AgentUpgradeAttempt.Stage.CHECKED
                        "check" -> AgentUpgradeAttempt.Stage.AVAILABLE
                        "error" -> AgentUpgradeAttempt.Stage.ERROR
                        else -> AgentUpgradeAttempt.Stage.PENDING
                    },
                    targetVersion = result.targetVersion ?: request.targetVersion,
                    message = result.message.takeIf { it.isNotBlank() },
                )
                writeAttempt(machineId, request, next)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                // The hub's own sentence when it sent one; transport words
                // otherwise. Classified into wording at render time — never
                // a raw body on the row.
                writeAttempt(
                    machineId,
                    request,
                    request.copy(stage = AgentUpgradeAttempt.Stage.ERROR, message = error.message),
                )
            } finally {
                inFlight.update { it - machineId }
                // The device list is re-read after every answered request
                // (web `if (sent) invalidate`), so the live record and the
                // newly registered version land without waiting for SSE.
                refreshMachines()
            }
        }
    }

    /** Verification only (the `recheck` next to the four-minute note): re-read, never resend. */
    override fun recheck(machineId: String) {
        if (machines.value.none { it.id == machineId }) return
        refreshMachines()
        // A re-read that changes nothing must still recompute the row's
        // wording (its clock moved), so the fold is kicked by hand.
        tick.value = tick.value + 1
    }

    /**
     * Web `visibilitychange` parity: returning to the foreground re-reads the
     * device list while an upgrade is being watched (its polls slept in the
     * background) and recomputes every row's wording for the time that passed
     * there. Read-only — a timeout is never a resend.
     */
    fun onAppForeground() {
        if (watchedObservations().isNotEmpty()) refreshMachines()
        tick.value = tick.value + 1
    }

    /** Drops this app's own note when nothing blocks it (web `dismiss`). */
    override fun dismiss(machineId: String) {
        val machine = machines.value.firstOrNull { it.id == machineId } ?: return
        val view = foldMachine(machine, machineId)
        // Only when nothing blocks and no live record stands: otherwise the
        // note is the device's own state, not this app's to clear.
        if (view.blocked || view.progress != null) return
        attempts.update { it - machineId }
        expected.update { it - machineId }
    }

    /** A reply from a replaced process must not overwrite the next request (web `write` guard). */
    private fun writeAttempt(machineId: String, request: AgentUpgradeAttempt, value: AgentUpgradeAttempt) {
        val stored = attempts.value[machineId] ?: return
        if (stored.generation == request.generation && stored.startedAt == request.startedAt) {
            attempts.update { it + (machineId to value) }
        }
    }

    private fun foldAll(
        list: List<Machine>,
        own: Map<String, AgentUpgradeAttempt>,
        expect: Map<String, String>,
        seen: Map<String, Long>,
        now: Long,
    ): Map<String, AgentUpgradeView> = list.associate { machine ->
        machine.id to AgentUpgradeFold.view(
            machine = machine,
            attempt = own[machine.id],
            expectedVersion = expect[machine.id],
            firstSeenAt = seen[machine.id],
            nowMs = now,
        )
    }

    private fun foldMachine(machine: Machine, machineId: String): AgentUpgradeView =
        AgentUpgradeFold.view(
            machine = machine,
            attempt = attempts.value[machineId],
            expectedVersion = expected.value[machineId],
            firstSeenAt = firstSeen.value[machineId],
            nowMs = nowMs(),
        )

    /** Expected version + staleness anchor off the device list (web's `expected` effect). */
    private fun track(machine: Machine, now: Long) {
        val reported = machine.runnerState?.upgrade
        val version = machine.metadata?.happyCliVersion?.takeIf { it.isNotEmpty() }
        if (reported != null) {
            val key = recordKey(reported)
            if (seenKeys[machine.id] != key) {
                seenKeys[machine.id] = key
                firstSeen.update { it + (machine.id to now) }
            }
            // Remember where a non-failed record is going, so the row can
            // recognize the new version when the machine really re-registers.
            val target = reported.targetVersion
            if (RunnerUpgradePhase.fromWire(reported.phase) != RunnerUpgradePhase.FAILED &&
                !target.isNullOrEmpty() && target != version
            ) {
                expected.update { it + (machine.id to target) }
            }
        } else if (seenKeys.containsKey(machine.id)) {
            seenKeys.remove(machine.id)
            firstSeen.update { it - machine.id }
        }
    }

    private fun recordKey(record: RunnerUpgradeState): String =
        "${record.phase}:${record.updatedAt}:${record.pid}:${record.targetVersion}"

    /** The elastic device-list refresh loop (web `useUpgradeRefresh`). */
    private suspend fun watchLoop() {
        var ladder = 0
        var lastKey: String? = null
        while (scope.isActive) {
            val watch = watchedObservations()
            if (watch.isEmpty()) {
                ladder = 0
                lastKey = null
                awaitWatchable()
                continue
            }
            val deadline = watch.values.min() + RunnerUpgrade.VERIFY_AFTER_MS
            val step = pollDelaysMs[ladder.coerceAtMost(pollDelaysMs.lastIndex)]
            val wait = minOf(step, (deadline - nowMs()).coerceAtLeast(1))
            delay(wait)
            // Read-only: the poll asks what happened; it never acts on it.
            refreshMachines()
            if (nowMs() >= deadline) {
                // The four-minute verdict fires on time passing alone: the
                // tick recomputes rows without new data (web's deadline
                // tick), and the passed deadline retires this record's polls
                // until it moves again or a recheck re-reads it.
                tick.value = tick.value + 1
            }
            val key = watchKey()
            if (key != lastKey) {
                // Something moved (or the watched set changed): the ladder
                // restarts — a moving upgrade is read often, a quiet one less.
                ladder = 0
                lastKey = key
            } else {
                ladder += 1
            }
        }
    }

    /** Watched machines → their observedAt anchor, skipping deadlines already fired. */
    private fun watchedObservations(): Map<String, Long> {
        val now = nowMs()
        val own = attempts.value
        val seen = firstSeen.value
        val expect = expected.value
        return machines.value.mapNotNull { machine ->
            val view = AgentUpgradeFold.view(
                machine = machine,
                attempt = own[machine.id],
                expectedVersion = expect[machine.id],
                firstSeenAt = seen[machine.id],
                nowMs = now,
            )
            if (!view.active && !(view.pending && view.progress == null)) return@mapNotNull null
            val observedAt = when {
                view.active -> view.progress?.updatedAt?.let { stamp -> minOf(stamp, seen[machine.id] ?: stamp) }
                else -> own[machine.id]?.startedAt
            } ?: return@mapNotNull null
            if (now >= observedAt + RunnerUpgrade.VERIFY_AFTER_MS) return@mapNotNull null
            machine.id to observedAt
        }.toMap()
    }

    private fun watchKey(): String =
        machines.value.joinToString(",") { machine ->
            machine.id + ":" + (machine.runnerState?.upgrade?.let(::recordKey) ?: "-")
        } + "|" + attempts.value.entries.sortedBy { it.key }.joinToString(",") { (id, attempt) ->
            "$id:${attempt.stage}"
        }

    /**
     * Suspends until the device list, an attempt, or an anchor actually
     * *changes* (not merely "something is active"): a record whose deadline
     * already fired stays retired until it moves again — otherwise an
     * active-but-overdue machine would spin this loop forever.
     */
    private suspend fun awaitWatchable() {
        combine(machines, attempts, firstSeen) { list, own, seen -> Triple(list, own, seen) }
            .drop(1) // the current values are what made the watch set empty
            .first()
    }

    private companion object {
        /** Web `POLL_DELAYS`. */
        val DEFAULT_POLL_DELAYS_MS: List<Long> =
            listOf(3_000L, 5_000L, 10_000L, 20_000L, 30_000L, 45_000L, 60_000L, 60_000L)
    }
}
