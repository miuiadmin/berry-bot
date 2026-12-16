package app.berry.protocol.wire

import kotlinx.serialization.Serializable

/**
 * The Core's own upgrade (2026-12-16, "two upgrade modes"): the Kotlin twin
 * of `HubUpgradeRequestSchema` / `HubUpgradePhaseSchema` /
 * `HubUpgradeStatusSchema` (`shared/src/apiTypes.ts`), moved through
 * `POST/GET /api/maintenance/hub-upgrade`.
 *
 * The modes are the same two an Agent's upgrade takes ([UpgradeModes]):
 * `idle` (the default, and what an omitted field means — older senders never
 * sent one) keeps every conversation running and stages the swap for the
 * first quiet window; `forced` stops the busy conversations first, through
 * the same stop path a user presses, then swaps at once. Both hand off to a
 * detached executor whose receipt — not the 202 that started it — is the only
 * voice that may say the upgrade happened, which is why [HubUpgradeStatus]
 * is read by asking, never assumed.
 *
 * Honesty rules a client keeps when reading a status:
 *
 * - a **live** phase ([HubUpgradePhase.isLive]) is work in flight, however
 *   long it holds — `waiting_idle` is a designed wait, not a stall;
 * - only `done` / `failed` / `rolled_back` are verdicts, and the GET failing
 *   while the Core restarts is itself the "switching" signal, never a
 *   failure and never a resend;
 * - a phase word this client does not know decodes fine and reads as null —
 *   silence licenses neither progress nor completion.
 */

/**
 * The two ways an upgrade takes over: [IDLE] waits for the machines to go
 * quiet, [FORCED] stops their work now. The wire words (`UpgradeModeSchema`);
 * the field is optional everywhere it appears, and an omitted value means
 * [IDLE] — the behavior every older sender already had.
 */
object UpgradeModes {
    const val IDLE = "idle"
    const val FORCED = "forced"

    /** The wire word as a typed value; null = a word this client does not know. */
    fun fromWire(raw: String?): String? = raw?.takeIf { it == IDLE || it == FORCED }
}

/**
 * `GET /api/maintenance/hub-upgrade` — one upgrade's progress, or the last
 * one's receipt (`HubUpgradeStatusSchema`).
 *
 * [phase] and [mode] stay raw strings so a value this client does not know
 * cannot fail the whole payload; the typed readings are [phaseVerdict] and
 * [modeVerdict], and an unknown word reads as null — never as `done`, never
 * as `failed`.
 */
@Serializable
data class HubUpgradeStatus(
    /**
     * `'idle'` or one of [HubUpgradePhase]'s wire words, or a future word.
     * Read it through [phaseVerdict].
     */
    val phase: String = "idle",
    /** `'idle' | 'forced'`; read it through [modeVerdict]. Absent reads as `idle` (the default). */
    val mode: String = UpgradeModes.IDLE,
    val currentVersion: String = "",
    /** The release the upgrade is moving to; null while `idle` or unknown. */
    val targetVersion: String? = null,
    /** Epoch ms the upgrade started (0 on `idle`). */
    val startedAt: Long = 0L,
    /** Epoch ms of the status's last update. */
    val updatedAt: Long = 0L,
    /** The Core's own sentence for where the upgrade is. */
    val message: String = "",
) {
    /** The phase as this client words it; null on a word it does not know. */
    val phaseVerdict: HubUpgradePhase? get() = HubUpgradePhase.fromWire(phase)

    /** The mode as a typed value; null on a word it does not know. */
    val modeVerdict: String? get() = UpgradeModes.fromWire(mode)

    /**
     * Work in flight: anything but `idle` and the three verdicts. A word this
     * client does not know is not a verdict, so it stays live — the page keeps
     * asking rather than freezing on a half-understood answer.
     */
    val live: Boolean get() = HubUpgradePhase.fromWire(phase)?.isLive ?: true

    /** The upgrade is over and the hub said how: `done`, `failed` or `rolled_back`. */
    val settled: Boolean get() = isVerdict(phaseVerdict)

    /** Nothing is running: no upgrade has run (or the last one was cancelled away). */
    val idle: Boolean get() = phaseVerdict == HubUpgradePhase.IDLE

    /** Only an idle-mode upgrade still waiting may be taken back (hub `cancel()` rule). */
    val waitingIdle: Boolean get() = phaseVerdict == HubUpgradePhase.WAITING_IDLE

    private fun isVerdict(phase: HubUpgradePhase?): Boolean =
        phase == HubUpgradePhase.DONE || phase == HubUpgradePhase.FAILED || phase == HubUpgradePhase.ROLLED_BACK
}

/**
 * The phases of a Core upgrade (`HubUpgradePhaseSchema`), plus `idle` for
 * "none has run" (the GET's own word, [HubUpgradeStatus.phase]'s default).
 * `waiting_idle` counts as live: it is work in flight that is deliberately
 * waiting for running conversations to finish.
 */
enum class HubUpgradePhase(val wire: String) {
    IDLE("idle"),
    PLANNING("planning"),
    DOWNLOADING("downloading"),
    VERIFYING("verifying"),
    WAITING_IDLE("waiting_idle"),
    STOPPING("stopping"),
    SWITCHING("switching"),
    STARTING("starting"),
    VERIFYING_PUBLIC("verifying_public"),
    DONE("done"),
    FAILED("failed"),
    ROLLED_BACK("rolled_back");

    /** The phases where the Core (or its executor) is still moving the upgrade forward. */
    val isLive: Boolean
        get() = this != IDLE && this != DONE && this != FAILED && this != ROLLED_BACK

    companion object {
        /** The wire word as a verdict; null = a value this client does not know. */
        fun fromWire(raw: String?): HubUpgradePhase? =
            raw?.let { word -> entries.firstOrNull { it.wire == word } }
    }
}

/**
 * `POST /api/maintenance/hub-upgrade` with `check: true` — what an upgrade
 * would move the Core to, and nothing started: the running version, the
 * release the signed OTA manifest names (null when none was reachable), and
 * the hub's own sentence. A null [targetVersion] is "no target", never
 * "already current" — the sentence says which.
 */
@Serializable
data class HubUpgradeCheck(
    val currentVersion: String = "",
    /** The release a start would move to; null when no verified manifest was reachable. */
    val targetVersion: String? = null,
    val message: String = "",
)

/** `POST /api/maintenance/hub-upgrade/cancel` — the hub took a waiting upgrade back. */
@Serializable
data class HubUpgradeCancelResponse(
    val cancelled: Boolean = false,
)
