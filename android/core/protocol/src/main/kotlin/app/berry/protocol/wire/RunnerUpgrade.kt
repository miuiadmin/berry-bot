package app.berry.protocol.wire

import kotlinx.serialization.Serializable

/**
 * `RunnerStateSchema.upgrade` — the runner's live OTA-upgrade manager record
 * (`machine.runnerState.upgrade`, the Kotlin twin of the shared Zod field).
 *
 * The runner publishes this while one of its processes owns an upgrade, so
 * every client (manual tap on this app, another client, or the Core's own
 * auto-upgrade loop) can *see* the upgrade instead of waiting blind on the
 * long `POST /api/machines/:id/upgrade-runner` answer. Honesty rules the
 * client must keep when reading it (RFC 002):
 *
 * - only the **active manager** is trusted: the record is live while the
 *   runner that published it is still the running process
 *   ([RunnerUpgrade.live] — same `pid`, `status: running`, machine active);
 *   a record left behind by a replaced process is stale data, not a verdict;
 * - the **new version really registering** is what counts as running — not
 *   the record disappearing, and not a silent (`unknown`) phase;
 * - an old runner / old Core that never sends `upgrade` decodes to null and
 *   the field stays null: silence licenses neither progress nor completion.
 */
@Serializable
data class RunnerUpgradeState(
    /**
     * `'checking' | 'installing' | 'waiting_idle' | 'switching' | 'manual' |
     * 'unknown' | 'failed'` or a future word. Read it through
     * [RunnerUpgradePhase.fromWire]; a word this client does not know reads
     * as `unknown`, never as any other phase.
     */
    val phase: String = RunnerUpgradePhase.UNKNOWN.wire,
    /** The version the manager is moving the runner to; may be unset while `checking`. */
    val targetVersion: String? = null,
    /** Epoch ms the manager started. Fractions (hub-side float) truncate. */
    @Serializable(with = LenientEpochMs::class)
    val startedAt: Long = 0L,
    /** Epoch ms of the record's last update — the freshness the 4-minute rule reads. */
    @Serializable(with = LenientEpochMs::class)
    val updatedAt: Long = 0L,
    /** The manager process that owns the upgrade (same-pid rule). */
    val pid: Long? = null,
)

/** `runnerState.upgrade.phase` vocabulary as this client reads it. */
enum class RunnerUpgradePhase(val wire: String) {
    CHECKING("checking"),
    INSTALLING("installing"),
    WAITING_IDLE("waiting_idle"),
    SWITCHING("switching"),
    MANUAL("manual"),
    UNKNOWN("unknown"),
    FAILED("failed");

    companion object {
        /** The wire word as a verdict; null = a value this client does not know. */
        fun fromWire(raw: String?): RunnerUpgradePhase? =
            raw?.let { word -> entries.firstOrNull { it.wire == word } }
    }
}

/**
 * Pure readings of `machine.runnerState.upgrade` — the twin of the web's
 * `liveUpgrade` / `generation` helpers (`web/src/hooks/useAgentUpgrade.ts`),
 * kept in the wire module so both Android surfaces fold the same evidence.
 */
object RunnerUpgrade {

    /** Web `VERIFY_AFTER`: 4 minutes without a record update turns the wait into a verification. */
    const val VERIFY_AFTER_MS: Long = 4L * 60_000

    /**
     * The live, trusted record — web `liveUpgrade`: the machine is active,
     * the runner says it is running, and the record's manager pid is the
     * runner's own pid. Anything else (older process's leftovers, a runner
     * that is shutting down) is not evidence of an in-flight upgrade.
     */
    fun live(machine: Machine): RunnerUpgradeState? {
        val state = machine.runnerState ?: return null
        val progress = state.upgrade ?: return null
        if (!machine.active) return null
        if (state.status != "running") return null
        val pid = state.pid ?: return null
        val manager = progress.pid ?: return null
        if (manager != pid.toLong()) return null
        return progress
    }

    /**
     * Web `generation`: `happyCliVersion:pid:startedAt` — the identity of the
     * runner process behind this row. A different generation means the runner
     * re-registered (restart, handoff): attempts and records tied to the old
     * generation no longer speak for this row.
     */
    fun generation(machine: Machine): String =
        "${machine.metadata?.happyCliVersion}:${machine.runnerState?.pid}:${machine.runnerState?.startedAt}"

    /** The phase a live record carries, as this client words it; null without a live record. */
    fun livePhase(machine: Machine): RunnerUpgradePhase? =
        live(machine)?.phase?.let(RunnerUpgradePhase::fromWire)

    /**
     * Web `active`: the phases where a live manager is still moving the
     * upgrade forward. `waiting_idle` counts: it is work in flight that is
     * deliberately waiting for running sessions to finish.
     */
    fun isActivePhase(phase: RunnerUpgradePhase?): Boolean = when (phase) {
        RunnerUpgradePhase.CHECKING, RunnerUpgradePhase.INSTALLING,
        RunnerUpgradePhase.SWITCHING, RunnerUpgradePhase.WAITING_IDLE,
        -> true
        else -> false
    }

    /**
     * The 4-minute rule: an active phase (`checking`/`installing`/`switching`)
     * with no record update for [VERIFY_AFTER_MS] stops blocking on progress
     * and turns into a verification prompt — never a claimed failure, never a
     * resend. `waiting_idle` never stalls: its wait is by design (sessions
     * finish on their own).
     *
     * [firstSeenAt] is when this client first saw this record value (the web
     * memoizes `min(updatedAt, Date.now())` per distinct `updatedAt`): a
     * device clock ahead of this client cannot keep a frozen record fresh —
     * the anchor clamps to the moment of observation, so freshness ages from
     * what this client saw, not from what the device claims.
     */
    fun stalled(record: RunnerUpgradeState, firstSeenAt: Long, nowMs: Long): Boolean {
        val phase = RunnerUpgradePhase.fromWire(record.phase) ?: return true
        if (phase == RunnerUpgradePhase.WAITING_IDLE) return false
        if (!isActivePhase(phase)) return false
        val observedAt = minOf(record.updatedAt, firstSeenAt)
        return nowMs - observedAt >= VERIFY_AFTER_MS
    }
}
