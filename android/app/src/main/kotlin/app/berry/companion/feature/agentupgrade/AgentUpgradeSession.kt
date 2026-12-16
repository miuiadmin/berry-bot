package app.berry.companion.feature.agentupgrade

import androidx.annotation.StringRes
import app.berry.companion.R
import app.berry.companion.feature.home.friendlyRestartError
import app.berry.protocol.wire.Machine
import app.berry.protocol.wire.RunnerUpgrade
import app.berry.protocol.wire.RunnerUpgradePhase
import app.berry.protocol.wire.RunnerUpgradeState
import app.berry.protocol.wire.UpgradeModes
import kotlinx.coroutines.flow.StateFlow

/**
 * The agent-OTA upgrade state one machine's row reads — the Android twin of
 * the web's `useAgentUpgrade` (`web/src/hooks/useAgentUpgrade.ts`), folded
 * once per hub so every surface (home version banner, machines settings)
 * says the same thing about the same device.
 *
 * Both entry points go through one [AgentUpgradeSession] with a synchronous
 * per-device lock, so a double tap, a banner-plus-settings tap, or a manual
 * tap racing the Core's auto-upgrade loop still results in **one** request —
 * and a device already managed by another upgrade manager (any client, the
 * auto loop, a person at the terminal) is *seen*, not re-asked.
 */
interface AgentUpgradeSession {

    /** Per-machine folded view of the upgrade evidence (live record + this app's own attempt). */
    val views: StateFlow<Map<String, AgentUpgradeView>>

    /**
     * One guarded upgrade request for [machineId]. Refuses (no request, no
     * resend) while anything already owns the upgrade; otherwise POSTs
     * `upgrade-runner` and refreshes the device list when the answer lands.
     *
     * [mode] is how the takeover after the install waits: null (or
     * [UpgradeModes.IDLE]) keeps every conversation running and swaps in the
     * first quiet window; [UpgradeModes.FORCED] stops the device's busy
     * conversations first — the operator chose interruption over waiting, so
     * the caller asks for that with a confirm of its own.
     */
    fun start(machineId: String, mode: String? = null)

    /**
     * Verification only: re-reads the device list and recomputes the view.
     * Never resends an install and never claims a verdict.
     */
    fun recheck(machineId: String)

    /** Drops this app's own note for [machineId] when nothing blocks it (web `dismiss`). */
    fun dismiss(machineId: String)
}

/** The line a row says about its machine's upgrade (mapped to words by [AgentUpgradeNote.res]). */
sealed interface AgentUpgradeNote {
    /** This app's own request is on its way; the device has not answered yet. */
    data object Sending : AgentUpgradeNote

    /** A live manager is checking for an update. */
    data object Checking : AgentUpgradeNote

    /** A live manager is installing; no further action is needed. */
    data object Installing : AgentUpgradeNote

    /** The manager waits for running sessions to finish; it will switch by itself — never interrupts them. */
    data object WaitingIdle : AgentUpgradeNote

    /** Versions are switching; waiting for the new agent to reconnect. */
    data object Switching : AgentUpgradeNote

    /** A person is driving the upgrade on the device itself. */
    data object Manual : AgentUpgradeNote

    /** No confirmation for four minutes (or an `unknown` phase): verify the device, do not resend. */
    data object Unknown : AgentUpgradeNote

    /** The upgrade failed — the manager's or this request's own words, already classified. */
    data class Failed(@StringRes val reason: Int) : AgentUpgradeNote

    /** The device acknowledged the upgrade; its reconnect and version confirmation are still owed. */
    data object PendingAck : AgentUpgradeNote

    /** Checked: no newer release than the running one. */
    data object Checked : AgentUpgradeNote

    /** An update is available (a queued coordinator answer); review before upgrading. */
    data object Available : AgentUpgradeNote

    /** The new version is really registered and running — the only word that means finished. */
    data class Running(val version: String) : AgentUpgradeNote
}

/** [AgentUpgradeNote] in words (web `settings.machines.ota.*`). */
@StringRes
fun AgentUpgradeNote.res(): Int = when (this) {
    AgentUpgradeNote.Sending -> R.string.agent_upgrade_note_sending
    AgentUpgradeNote.Checking -> R.string.agent_upgrade_note_checking
    AgentUpgradeNote.Installing -> R.string.agent_upgrade_note_installing
    AgentUpgradeNote.WaitingIdle -> R.string.agent_upgrade_note_waiting_idle
    AgentUpgradeNote.Switching -> R.string.agent_upgrade_note_switching
    AgentUpgradeNote.Manual -> R.string.agent_upgrade_note_manual
    AgentUpgradeNote.Unknown -> R.string.agent_upgrade_note_unknown
    is AgentUpgradeNote.Failed -> reason
    AgentUpgradeNote.PendingAck -> R.string.agent_upgrade_note_pending
    AgentUpgradeNote.Checked -> R.string.agent_upgrade_note_checked
    AgentUpgradeNote.Available -> R.string.agent_upgrade_note_available
    is AgentUpgradeNote.Running -> R.string.agent_upgrade_note_running
}

/**
 * One machine's upgrade as its row sees it. [note] is the line to show;
 * [blocked]/[verify]/[busy] drive the button; everything else is evidence.
 */
data class AgentUpgradeView(
    /** The trusted live record (`runnerState.upgrade`, same-pid active manager); null when none. */
    val progress: RunnerUpgradeState? = null,
    /** The live record's phase as this client words it (null = none or a word it does not know). */
    val phase: RunnerUpgradePhase? = null,
    /** This app's own request is on the wire. */
    val busy: Boolean = false,
    /** A live manager is actively upgrading (checking/installing/switching/waiting_idle). */
    val active: Boolean = false,
    /** This app's own acknowledged-but-unconfirmed attempt, with no live record. */
    val pending: Boolean = false,
    /** The four-minute verdict: verification, not failure and not a resend. */
    val verify: Boolean = false,
    /** The button's gate: any of verify/active/pending-without-record. */
    val blocked: Boolean = false,
    /** A failure this client can name (live `failed`, or its own request's error). */
    val failed: Boolean = false,
    /** The line to say; null when there is nothing to say. */
    val note: AgentUpgradeNote? = null,
    /** The version the upgrade is moving to (record or own answer). */
    val targetVersion: String? = null,
    /** The version this request started from (web `fromVersion`). */
    val fromVersion: String? = null,
    /** The hub's own sentence from this app's last answer (never a raw body). */
    val message: String? = null,
    /** True when [message] is a failure's sentence. */
    val isError: Boolean = false,
)

/**
 * The state machine of one of *this app's* upgrade requests (web `Attempt`):
 * tied to the machine generation it saw, honest about how far its own answer
 * got, and carrying the hub's own sentence for the row under the note.
 */
data class AgentUpgradeAttempt(
    /** [RunnerUpgrade.generation] of the machine row this request saw. */
    val generation: String,
    val startedAt: Long,
    val fromVersion: String? = null,
    val targetVersion: String? = null,
    /** `updatedAt` of a live `failed` record this request superseded (web `priorFailureAt`). */
    val priorFailureAt: Long? = null,
    val stage: Stage = Stage.SENDING,
    /** The hub's own sentence (answer message, or the transport failure's words). */
    val message: String? = null,
) {
    enum class Stage { SENDING, PENDING, CHECKED, AVAILABLE, ERROR }
}

/**
 * The pure fold: machine row + own attempt + tracked expectations + clock →
 * the [AgentUpgradeView] every surface renders. Mirrors `useAgentUpgrade`'s
 * derived values exactly, including the text priority, so Android and web
 * never disagree about what a device's upgrade looks like.
 */
object AgentUpgradeFold {

    fun view(
        machine: Machine,
        attempt: AgentUpgradeAttempt?,
        expectedVersion: String?,
        firstSeenAt: Long?,
        nowMs: Long,
    ): AgentUpgradeView {
        val current = RunnerUpgrade.generation(machine)
        // An attempt of a replaced process does not speak for this row (a
        // reply from a replaced runner must not overwrite the next request).
        val own = attempt?.takeIf { it.generation == current }
        val reported = RunnerUpgrade.live(machine)
        // A `failed` record this request started after is old news, not the
        // current attempt's outcome (web `priorFailureAt`).
        val progress = reported?.takeUnless {
            RunnerUpgradePhase.fromWire(it.phase) == RunnerUpgradePhase.FAILED &&
                own?.priorFailureAt == it.updatedAt
        }
        val version = machine.metadata?.happyCliVersion?.takeIf { it.isNotEmpty() }
        val phase = progress?.phase?.let(RunnerUpgradePhase::fromWire)
        val active = RunnerUpgrade.isActivePhase(phase)
        val pending = own?.stage == AgentUpgradeAttempt.Stage.SENDING || own?.stage == AgentUpgradeAttempt.Stage.PENDING
        val running = machine.active &&
            (machine.runnerState == null || machine.runnerState?.status == "running") &&
            version != null && (
            (expectedVersion != null && expectedVersion == version) ||
                (own?.stage == AgentUpgradeAttempt.Stage.PENDING && own.targetVersion == version && own.fromVersion != version)
            )
        // Four minutes without an update turns the wait into a verification
        // prompt. The anchor is when this client saw this record value, so a
        // device clock ahead cannot keep a frozen record fresh; this app's
        // own request is stamped by this client's clock and needs no clamp.
        val observedAt = when {
            active -> progress?.updatedAt?.let { stamp -> minOf(stamp, firstSeenAt ?: stamp) }
            progress == null && pending -> own?.startedAt
            else -> null
        }
        val stale = observedAt != null &&
            nowMs - observedAt >= RunnerUpgrade.VERIFY_AFTER_MS &&
            phase != RunnerUpgradePhase.WAITING_IDLE
        val unknown = phase == RunnerUpgradePhase.UNKNOWN || phase == null && progress != null
        val verify = stale || unknown || phase == RunnerUpgradePhase.MANUAL
        val blocked = verify || active || (progress == null && pending)
        val failed = phase == RunnerUpgradePhase.FAILED ||
            (progress == null && own?.stage == AgentUpgradeAttempt.Stage.ERROR && !unknown)

        val note: AgentUpgradeNote? = when {
            stale || unknown -> AgentUpgradeNote.Unknown
            phase == RunnerUpgradePhase.WAITING_IDLE -> AgentUpgradeNote.WaitingIdle
            phase == RunnerUpgradePhase.INSTALLING -> AgentUpgradeNote.Installing
            phase == RunnerUpgradePhase.CHECKING -> AgentUpgradeNote.Checking
            phase == RunnerUpgradePhase.SWITCHING -> AgentUpgradeNote.Switching
            phase == RunnerUpgradePhase.MANUAL -> AgentUpgradeNote.Manual
            phase == RunnerUpgradePhase.FAILED -> AgentUpgradeNote.Failed(classifyUpgradeFailure(own?.message))
            own?.stage == AgentUpgradeAttempt.Stage.ERROR -> AgentUpgradeNote.Failed(classifyUpgradeFailure(own.message))
            own?.stage == AgentUpgradeAttempt.Stage.SENDING -> AgentUpgradeNote.Sending
            own?.stage == AgentUpgradeAttempt.Stage.PENDING -> AgentUpgradeNote.PendingAck
            own?.stage == AgentUpgradeAttempt.Stage.CHECKED -> AgentUpgradeNote.Checked
            own?.stage == AgentUpgradeAttempt.Stage.AVAILABLE -> AgentUpgradeNote.Available
            running -> version?.let(AgentUpgradeNote::Running)
            else -> null
        }
        return AgentUpgradeView(
            progress = progress,
            phase = phase,
            busy = own?.stage == AgentUpgradeAttempt.Stage.SENDING,
            active = active,
            pending = pending && progress == null,
            verify = verify,
            blocked = blocked,
            failed = failed,
            note = note,
            targetVersion = progress?.targetVersion ?: own?.targetVersion,
            fromVersion = own?.fromVersion,
            message = own?.message,
            isError = own?.stage == AgentUpgradeAttempt.Stage.ERROR,
        )
    }
}

/**
 * A failed upgrade's own words, classified (web `upgradeFailureKey` — never a
 * response body, endpoint, stack trace, or raw JSON on the device row): the
 * hub's sentence is extracted first, then matched against the failure kinds
 * the words can name. Everything unrecognized is the plain failure line.
 */
@StringRes
fun classifyUpgradeFailure(message: String?): Int {
    val text = friendlyRestartError(message)
    if (text.isBlank()) return R.string.machines_upgrade_runner_failed
    return when {
        CERTIFICATE.containsMatchIn(text) -> R.string.agent_upgrade_fail_certificate
        OFFLINE.containsMatchIn(text) -> R.string.agent_upgrade_fail_offline
        INTEGRITY.containsMatchIn(text) -> R.string.agent_upgrade_fail_integrity
        UNKNOWNISH.containsMatchIn(text) -> R.string.agent_upgrade_note_unknown
        else -> R.string.machines_upgrade_runner_failed
    }
}

private val CERTIFICATE = Regex("certificate|CERT_|unable to verify|\\bTLS\\b|\\bSSL\\b", RegexOption.IGNORE_CASE)
private val OFFLINE = Regex("offline|machine_not_found|disconnected", RegexOption.IGNORE_CASE)
private val INTEGRITY = Regex("sha-?256|digest|checksum|signature|signed manifest", RegexOption.IGNORE_CASE)
private val UNKNOWNISH = Regex("timeout|timed out|no answer|network|fetch failed|HTTP (408|502|503|504)", RegexOption.IGNORE_CASE)
