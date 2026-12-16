package app.berry.companion.feature.settings

import app.berry.data.api.ApiError
import app.berry.protocol.wire.HubUpgradeCancelResponse
import app.berry.protocol.wire.HubUpgradeCheck
import app.berry.protocol.wire.HubUpgradeStatus
import app.berry.protocol.wire.UpgradeModes
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/**
 * The Core's own upgrade ("two upgrade modes", 2026-12-16) as the machines
 * page reads it — the native twin of the web's hub-upgrade card over
 * `POST/GET /api/maintenance/hub-upgrade`.
 *
 * The modes are the same two an Agent's upgrade takes: `idle` (the default)
 * stages the swap for the first quiet window and every conversation keeps
 * running; `forced` stops the busy conversations first. The hub hands the
 * work to a detached executor, so the 202 that starts it is a receipt of the
 * ask and never the outcome — the page asks how it goes, and only the
 * executor's answer (`done` / `failed` / `rolled_back`) may be read as one.
 *
 * Honesty rules this machine keeps:
 *
 * - a live phase is asked about on a cadence, however long it holds —
 *   `waiting_idle` is a designed wait, never a stall, and never a resend;
 * - the GET failing while an upgrade is live is the Core restarting: it
 *   reads as `switching` and the asking goes on, never as a failure;
 * - `403` means this account is not the owner (the card is not theirs to
 *   see), `404`/`503` a Core without the route — both hide the card rather
 *   than dress an error up as "no upgrade".
 */

/** How often the card asks the Core how its upgrade is going while one is live. */
const val CORE_UPGRADE_POLL_MS: Long = 1_000L

/**
 * How many consecutive failed polls end the asking. The switch window (the
 * Core restarting under its executor) is seconds; a silence this long is an
 * outage, and the card says its watch was lost rather than freezing on
 * "Restarting…" for ever — the connection banner is what covers an outage.
 */
const val CORE_UPGRADE_POLL_FAILURES: Int = 60

/** Transport seam over the three hub-upgrade endpoints (fake in JVM tests). */
interface CoreUpgradeGateway {
    /**
     * `POST /api/maintenance/hub-upgrade {check: true}` — the running
     * version, the release a start would move to (null when none was
     * reachable), and the hub's own sentence. Nothing started.
     */
    suspend fun check(): HubUpgradeCheck

    /**
     * `POST /api/maintenance/hub-upgrade` — 202 with the status to watch.
     * A refusal throws ([ApiError]): 409 `busy`/`already_running`, 502
     * `no_target`/`not_newer`, 400 `invalid_request`.
     */
    suspend fun start(mode: String): HubUpgradeStatus

    /** `GET /api/maintenance/hub-upgrade` — the live phase, the last receipt, or `idle`. */
    suspend fun status(): HubUpgradeStatus

    /** `POST /api/maintenance/hub-upgrade/cancel` — 409 `not_waiting` when nothing waits. */
    suspend fun cancel(): HubUpgradeCancelResponse
}

/**
 * The Core-upgrade card's state: the check's facts (what is running, what a
 * start would move it to), the last status the Core answered (the start's
 * 202 counts as one), and what the page is doing about it.
 */
data class CoreUpgradeState(
    /** The check is on its way (the card's own asking, not the upgrade's). */
    val checking: Boolean = true,
    val currentVersion: String? = null,
    /** The release a start would move the Core to; null = no target was reachable. */
    val targetVersion: String? = null,
    /** The hub's sentence from the check ("no target" says itself). */
    val checkMessage: String? = null,
    /** The last status the Core answered, or the 202 a start got. */
    val status: HubUpgradeStatus? = null,
    /**
     * The switch window: the GET failed while an upgrade was live, which is
     * the Core restarting — read as `switching`, never as a failure, and the
     * asking goes on until the new Core answers.
     */
    val switching: Boolean = false,
    /** A start is on its way (the card's buttons stand down). */
    val starting: Boolean = false,
    /** A start the hub refused, or the transport's own words; the hub's sentence when it sent one. */
    val error: String? = null,
    /** A cancel is on its way. */
    val cancelling: Boolean = false,
    /** `403`: this account is not the Core's owner — the card is not theirs to show. */
    val ownerOnly: Boolean = false,
    /** `404`/`503`: this Core has no hub-upgrade (an older build, or switched off) — the card hides. */
    val unsupported: Boolean = false,
    /** The receipt is settled (`done`/`failed`/`rolled_back`) and still shown. */
    val settled: Boolean = false,
) {
    /** The card's own gate for its actions: nothing may start while the Core is working or a start is out. */
    val busy: Boolean get() = starting || switching

    /** Work in flight: a live status, or the switch window the GET itself reported. */
    val live: Boolean get() = switching || (status?.live == true)

    /** The waiting an idle-mode upgrade is in: the one state a cancel may take back. */
    val waitingIdle: Boolean get() = !switching && status?.waitingIdle == true && status.modeVerdict == UpgradeModes.IDLE

    /** A settled receipt is on the card (its message says how it ended). */
    val showingReceipt: Boolean get() = settled && status != null
}

/**
 * The state machine of the Core-upgrade card: the check the page opens with,
 * the start of either mode, the poll while the Core is working, the cancel of
 * an idle upgrade's wait, and the dismiss of a receipt. The machine is the
 * only thing that polls — [watch] holds the job, and a page that leaves ends
 * it (its view model's scope dies with it).
 */
class CoreUpgradeMachine(
    private val gateway: CoreUpgradeGateway,
    private val scope: CoroutineScope,
    private val pollMs: Long = CORE_UPGRADE_POLL_MS,
    /** Consecutive failed polls that end the asking (tests shrink it). */
    private val pollFailureCap: Int = CORE_UPGRADE_POLL_FAILURES,
) {
    private val mutableState = MutableStateFlow(CoreUpgradeState())

    val state: StateFlow<CoreUpgradeState> = mutableState.asStateFlow()

    private var watchJob: Job? = null

    /** Set by [close]: no watch starts or continues after the page is gone. */
    @Volatile
    private var closed = false

    /** Bumped by every ask: an answer to an older ask is not this card's. */
    private var loadGeneration = 0

    /**
     * The page opened: what an upgrade would move the Core to, and whether
     * one is already going (a start from another page or client — its
     * progress is this card's to show, not a second ask).
     */
    fun load() {
        val generation = ++loadGeneration
        mutableState.value = mutableState.value.copy(checking = true, error = null)
        scope.launch {
            // The status first: an upgrade already going decides what the
            // card is before any check answer lands under it.
            val status = try {
                gateway.status()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (thrown: Exception) {
                if (generation != loadGeneration) return@launch
                // 403 = another namespace's account (the card is not theirs
                // to see); 404/503 = a Core without the route. Anything else
                // is a hub that could not answer: the card says so and keeps
                // its asking state honest (nothing was read as "no upgrade").
                val classified = classifyOpenFailure(thrown)
                mutableState.value = mutableState.value.copy(
                    checking = false,
                    ownerOnly = classified?.ownerOnly == true,
                    unsupported = classified?.unsupported == true,
                    error = if (classified == null) thrown.message else null,
                )
                return@launch
            }
            if (generation != loadGeneration) return@launch
            applyStatus(status)
            if (status.live) watch()

            val check = try {
                gateway.check()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                // The status stands on its own (it carries the running
                // version); a check that cannot answer leaves the card
                // without a target rather than without its facts.
                mutableState.value = mutableState.value.copy(checking = false)
                return@launch
            }
            if (generation != loadGeneration) return@launch
            mutableState.value = mutableState.value.copy(
                checking = false,
                currentVersion = check.currentVersion.takeIf { it.isNotEmpty() } ?: status.currentVersion.takeIf { it.isNotEmpty() },
                targetVersion = check.targetVersion,
                checkMessage = check.message.takeIf { it.isNotBlank() },
            )
        }
    }

    /** The idle start: every conversation keeps running, the swap lands in the first quiet window. */
    fun startIdle() = start(UpgradeModes.IDLE)

    /** The forced start: the busy conversations are stopped first — the confirm that called here already said so. */
    fun startForced() = start(UpgradeModes.FORCED)

    /**
     * Starts the Core's upgrade in [mode] and takes up the watch. A refusal
     * is said where the buttons are (the hub's own sentence), and the card
     * keeps whatever the status already said — a refusal is not a verdict.
     */
    private fun start(mode: String) {
        if (mutableState.value.busy || mutableState.value.cancelling) return
        if (mutableState.value.status?.live == true) return
        val generation = ++loadGeneration
        mutableState.value = mutableState.value.copy(starting = true, error = null, settled = false)
        scope.launch {
            val status = try {
                gateway.start(mode)
            } catch (cancellation: CancellationException) {
                if (generation == loadGeneration) mutableState.value = mutableState.value.copy(starting = false)
                throw cancellation
            } catch (thrown: Exception) {
                if (generation != loadGeneration) return@launch
                // The hub's own sentence when it sent one; the transport's
                // words otherwise. An `already_running` refusal is answered
                // by reading the status once — the upgrade that is going is
                // what this click wanted, so the card takes it up rather
                // than saying the click failed.
                if (thrown is ApiError && thrown.code == ALREADY_RUNNING) {
                    mutableState.value = mutableState.value.copy(starting = false)
                    followRunningUpgrade()
                    return@launch
                }
                mutableState.value = mutableState.value.copy(starting = false, error = thrown.message)
                return@launch
            }
            if (generation != loadGeneration) return@launch
            mutableState.value = mutableState.value.copy(starting = false, settled = false)
            applyStatus(status)
            if (status.live) watch()
        }
    }

    /**
     * Takes back an idle upgrade that is still only waiting (the forced one
     * is past deciding). The hub answers `{cancelled: true}`, and the card
     * re-reads the status — a cancel is not a verdict either, and the GET is
     * what says the wait really ended.
     */
    suspend fun cancel() {
        val current = mutableState.value
        if (current.cancelling || !current.waitingIdle) return
        mutableState.value = current.copy(cancelling = true, error = null)
        try {
            gateway.cancel()
            mutableState.value = mutableState.value.copy(cancelling = false)
        } catch (cancellation: CancellationException) {
            mutableState.value = mutableState.value.copy(cancelling = false)
            throw cancellation
        } catch (thrown: Exception) {
            // `409 not_waiting` is the hub saying what it holds now (the
            // wait moved on by itself); anything else is a cancel that did
            // not land. Both are answered by reading the status once.
            mutableState.value = mutableState.value.copy(
                cancelling = false,
                error = thrown.message?.takeIf { it.isNotBlank() },
            )
        }
        followRunningUpgrade()
    }

    /** Closes a settled receipt; the check's facts stay and a live upgrade (never interrupted) keeps its watch. */
    fun dismiss() {
        mutableState.value = mutableState.value.copy(settled = false, error = null)
    }

    /** Ends the polling when the page that owns this machine goes away — and no watch starts after it. */
    fun close() {
        closed = true
        stopWatching()
    }

    /** Writes one status answer and decides whether its receipt stays on the card. */
    private fun applyStatus(status: HubUpgradeStatus) {
        mutableState.value = mutableState.value.copy(
            status = status,
            switching = false,
            settled = status.settled,
            // The status carries the running version too: a card that never
            // got a check answer still says what the Core is.
            currentVersion = status.currentVersion.takeIf { it.isNotEmpty() }
                ?: mutableState.value.currentVersion,
            targetVersion = status.targetVersion ?: mutableState.value.targetVersion,
        )
    }

    /** One GET, then the watch resumes if the upgrade is still going. */
    private fun followRunningUpgrade() {
        scope.launch {
            try {
                val next = gateway.status()
                applyStatus(next)
                if (next.live) watch() else stopWatching()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                // The one read could not answer; the watch (if any) keeps its
                // own cadence — this is not a failure of the card's own ask.
            }
        }
    }

    /**
     * Polls the status while the upgrade is live. A failed GET is the switch
     * window when an upgrade was going (the Core is restarting — keep
     * asking, read it as `switching`); `403`/`401` stop the asking (the
     * answer will not change), and a silence past [pollFailureCap] ends the
     * asking with the watch said lost (a restart that long is an outage). A
     * settled answer ends the watch with the receipt on the card.
     */
    private fun watch() {
        if (closed) return
        stopWatching()
        watchJob = scope.launch {
            var failures = 0
            while (isActive && !closed) {
                delay(pollMs)
                val next = try {
                    gateway.status()
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (thrown: Exception) {
                    // Signed out or another namespace's token: asking again
                    // asks the same, so the card says so once and stops.
                    if (thrown is ApiError && (thrown.status == 401 || thrown.status == 403)) {
                        mutableState.value = mutableState.value.copy(
                            error = thrown.message,
                            ownerOnly = thrown.status == 403,
                        )
                        return@launch
                    }
                    failures += 1
                    if (failures >= pollFailureCap) {
                        // The Core has been silent for a whole switch window
                        // and more: stop asking rather than spin on an outage
                        // forever — the card says what it lost, and the
                        // connection banner is what covers an outage.
                        mutableState.value = mutableState.value.copy(
                            switching = false,
                            error = thrown.message,
                        )
                        return@launch
                    }
                    // The switch window: the GET failing while the Core
                    // restarts is itself the "switching" signal — the asking
                    // goes on until the new Core answers.
                    mutableState.value = mutableState.value.copy(switching = true)
                    continue
                }
                failures = 0
                applyStatus(next)
                if (!next.live) return@launch
            }
        }
    }

    private fun stopWatching() {
        watchJob?.cancel()
        watchJob = null
    }

    private companion object {
        /** The hub's code for a start that found an upgrade already going (409). */
        const val ALREADY_RUNNING = "already_running"
    }
}

/** How an open-read failure classifies: the card hides for an owner's-only or route-less Core. */
private class OpenFailure(val ownerOnly: Boolean, val unsupported: Boolean)

/** The GET/PUT of the card's open: 403 = another namespace's account, 404/503 = no route on this Core. */
private fun classifyOpenFailure(thrown: Throwable): OpenFailure? = when {
    thrown is ApiError && thrown.status == 403 -> OpenFailure(ownerOnly = true, unsupported = false)
    thrown is ApiError && (thrown.status == 404 || thrown.status == 503) -> OpenFailure(ownerOnly = false, unsupported = true)
    else -> null
}
