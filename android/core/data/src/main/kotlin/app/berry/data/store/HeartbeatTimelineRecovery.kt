package app.berry.data.store

import app.berry.data.sse.SseSubscriptionKey
import app.berry.protocol.wire.SyncEvent
import kotlin.coroutines.cancellation.CancellationException
import kotlin.coroutines.coroutineContext
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

/**
 * Timeline-stamp window recovery: a hub with the feature enabled repeats
 * `heartbeat.data.timeline = {contract:1, sessionId, stamp}` on the
 * session-scoped pipe (`hub/src/web/routes/events.ts`), the stamp being the
 * hub's fingerprint of that session's message timeline.
 *
 * On the **first** or a **changed** stamp this re-enters the session window's
 * authoritative recovery ([recover]) — the same manifest/timeline reconcile
 * the gap-resume path uses, so a same-head edit (identical position, new
 * content) is caught by row-hash comparison, which plain `after`-cursor
 * catch-up cannot see.
 *
 * Contract:
 *
 * - **Remember only after success.** A stamp is recorded once its recovery
 *   settled clean; a failure, a cancellation, or a missing window leaves it
 *   unrecorded, so the next heartbeat — which repeats the hub's current
 *   stamp — re-arms the retry. The hub beats every 30 s; recovery failures
 *   never retry faster than that.
 * - **Single-flight + coalescing.** One task per session (the entry's own
 *   [SessionState.task]); stamps observed while it runs collapse into one
 *   follow-up pass that recovers straight to the newest observed stamp (the
 *   reconcile is against the hub's current timeline, so intermediate stamps
 *   are subsumed). The clean-exit check and the single-flight release happen
 *   under one lock, so a marker that lands between them gets its follow-up
 *   pass at once instead of waiting a beat. A failure exit still parks until
 *   the next heartbeat — no hot retry loop.
 * - **Not across sessions, identities, or window rebuilds.** A marker is
 *   honored only on the session pipe of the session it names (`session:<id>`);
 *   global pipes and mismatched frames are ignored. [onUnsubscribed] removes
 *   the session's entry: a rebuilt window never inherits an old confirmation,
 *   the per-session state cannot outlive the sessions this graph's chats
 *   actually opened, and a straggler task from before the release validates
 *   its entry by reference before every write — it can confirm nothing after
 *   its session was rebound. The instance itself is scoped to one hub pairing
 *   — a re-pair rebuilds the graph, so stamps never cross identities either.
 * - **Cancellation.** [recover] cancelling propagates (nothing is remembered),
 *   and the task's `finally` releases the single-flight slot — with a
 *   `CancellationException` swallowed the slot would leak and every later
 *   marker for that session would silently drop.
 * - **Old hubs / disconnects.** Frames without a marker (old hubs, or the
 *   feature disabled) are simply never delivered here, and a dropped pipe
 *   stops the beats.
 */
class HeartbeatTimelineRecovery(
    private val scope: CoroutineScope,
    /**
     * Runs one authoritative window recovery for [sessionId] (the manifest
     * re-entry: `recoverForTimelineStamp`-shaped). Returns true only when it
     * settled clean — a failure, a missing window, or a window held for a
     * searched row returns false and the stamp stays unrecorded.
     */
    private val recover: suspend (sessionId: String) -> Boolean,
) {
    private val lock = Any()

    /**
     * One session's stamp state. The entry doubles as the generation token:
     * a task captures it at launch and re-validates it against the map under
     * [lock] after every suspend, so a release/rebind that replaced the entry
     * leaves the old task nothing to write into.
     */
    private class SessionState {
        /** Newest stamp observed on the pipe (stamps are content hashes: any change is a change). */
        var latest: String? = null

        /** Last stamp whose recovery settled clean; null until then. */
        var confirmed: String? = null

        /** The single-flight task, while one is running. */
        var task: Job? = null
    }

    private val sessions = HashMap<String, SessionState>()

    /**
     * Engine hook: one `heartbeat.data.timeline` marker. Non-suspending and
     * fast — it only records the stamp and, when there is work to do and no
     * task running for that session, launches one.
     */
    fun onTimelineMarker(key: SseSubscriptionKey, marker: SyncEvent.Heartbeat.Timeline) {
        val pipeSession = key as? SseSubscriptionKey.Session ?: return
        val sessionId = marker.sessionId
        if (sessionId == null || sessionId != pipeSession.sessionId) return
        val stamp = marker.stamp ?: return
        synchronized(lock) {
            val state = sessions.getOrPut(sessionId) { SessionState() }
            state.latest = stamp
            if (stamp == state.confirmed) return
            if (state.task?.isActive == true) return
            state.task = scope.launch { recoverLoop(sessionId, state) }
        }
    }

    /**
     * Engine hook: the session's pipe went away (chat closed / session
     * removed). Removes that session's entry — the confirmation belonged to a
     * window that is being torn down, and a rebuilt one must get a fresh
     * first-stamp recovery — and bounds the map to sessions with a live pipe.
     * A task still in flight exits at its next entry check and can write
     * nothing (its entry is gone); its REST work is allowed to finish, like
     * any other in-flight store sync.
     */
    fun onUnsubscribed(key: SseSubscriptionKey) {
        val sessionId = (key as? SseSubscriptionKey.Session)?.sessionId ?: return
        synchronized(lock) { sessions.remove(sessionId) }
    }

    private suspend fun recoverLoop(sessionId: String, state: SessionState) {
        val job = coroutineContext[Job]
        try {
            while (true) {
                var failed = false
                while (true) {
                    // One locked read: the session's outstanding stamp, or null
                    // when this entry is no longer current (released/rebound) —
                    // a straggler task ends without writing anything.
                    val stamp = synchronized(lock) {
                        if (sessions[sessionId] !== state) null else state.latest?.takeIf { it != state.confirmed }
                    } ?: break
                    val settled = try {
                        recover(sessionId)
                    } catch (cancellation: CancellationException) {
                        throw cancellation
                    } catch (_: Throwable) {
                        // A recovery failure is the window's own warning state;
                        // the stamp is not remembered and the next heartbeat
                        // retries.
                        false
                    }
                    if (!settled) {
                        failed = true
                        break
                    }
                    synchronized(lock) {
                        // A release that landed mid-pass removed this entry:
                        // the confirmation must not resurrect it.
                        if (sessions[sessionId] !== state) return
                        state.confirmed = stamp
                    }
                }
                synchronized(lock) {
                    if (sessions[sessionId] !== state) return
                    val pending = state.latest?.let { it != state.confirmed } == true
                    // A failure exit parks until the next heartbeat re-arms it.
                    // A clean exit keeps this same task (the single-flight) and
                    // runs one more pass when a newer stamp slipped in between
                    // the exit check above and this decision.
                    if (failed || !pending) {
                        // Release atomically with checking the last observed stamp.
                        if (state.task === job) state.task = null
                        return
                    }
                }
            }
        } finally {
            synchronized(lock) {
                if (sessions[sessionId] === state && (job == null || state.task === job)) {
                    state.task = null
                }
            }
        }
    }
}

/**
 * One timeline-stamp recovery pass for [sessionId] against the registry's
 * open window: the manifest re-entry (`recoverAfterGapResume`), then the
 * confirmation this protocol owes the stamp. False — nothing remembered —
 * when there is no open window, when the window is held for a searched row,
 * or when any part of the pass did not settle (see
 * [MessageWindowStore.recoverForTimelineStamp]).
 */
suspend fun MessageWindowStores.recoverForTimelineStamp(
    sessionId: String,
    isForeground: () -> Boolean = { true },
): Boolean {
    val window = peekSync(sessionId) ?: return false
    return window.recoverForTimelineStamp(
        isForeground = isForeground,
        stillCurrent = { peekSync(sessionId) === window },
    )
}

/**
 * The recovery step behind [HeartbeatTimelineRecovery]'s `recover`, separated
 * so the JVM suite can drive it directly. Runs the manifest re-entry and
 * confirms the stamp only on a state that is *settled at the current water
 * level* — a clean return of `recoverAfterGapResume` alone does not say that:
 *
 * - **Before and after the request**: a window held for a searched row, or an
 *   app that backgrounded, runs no request at all (the pass re-arms on the
 *   next beat once that changed); a pass that *straddled* such a transition
 *   confirms nothing about what it observed before it;
 * - `isSyncingTail` — a run is still in flight (a superseding or trailing
 *   sync, started after this pass's own run); an older task completing is
 *   not the current water level being confirmed;
 * - `pendingGapRecovery` — this re-entry's own demand is still outstanding
 *   (it survives a failed pass);
 * - `requiresLatestReset` — the window is still flagged for an authoritative
 *   replacement;
 * - `epoch` — there is no authoritative base to confirm on. An **empty**
 *   session is the settled shape that holds no cursor (`verifiedThrough ==
 *   null` with zero rows): demanding one would re-run the fetch on every
 *   heartbeat;
 * - `loadFailed`/`warning` — the last tail sync failed;
 * - [stillCurrent] — the window instance was replaced mid-pass; a successor
 *   window inherits no confirmation.
 */
suspend fun MessageWindowStore.recoverForTimelineStamp(
    isForeground: () -> Boolean = { true },
    stillCurrent: () -> Boolean = { true },
): Boolean {
    // Before: no request at all while backgrounded or held for a searched row.
    if (isTargetLocked || !isForeground() || !drainBeforeTimelineRecovery()) return false
    if (isTargetLocked || !isForeground() || !stillCurrent()) return false
    val generation = rawState.value.syncGeneration
    recoverAfterGapResume()
    // After: the pass straddled a transition — nothing it observed is current.
    if (isTargetLocked || !stillCurrent() || !isForeground()) return false
    val state = rawState.value
    return state.syncGeneration == generation + 1 && !state.isSyncingTail &&
        !state.pendingGapRecovery &&
        !state.requiresLatestReset &&
        state.epoch != null &&
        (state.verifiedThrough != null || state.messages.isEmpty()) &&
        !state.loadFailed &&
        state.warning == null
}
