@file:OptIn(ExperimentalCoroutinesApi::class)

package app.berry.data.store

import app.berry.data.sse.SseSubscriptionKey
import app.berry.protocol.wire.SyncEvent
import kotlin.coroutines.cancellation.CancellationException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

/**
 * [HeartbeatTimelineRecovery] alone: the stamp bookkeeping (first/changed
 * stamp triggers, remember-after-success, retry on the next heartbeat after
 * a failure), the single-flight + coalescing task, the unsubscribe release,
 * and the scope guards (session pipe of the named session only). The
 * end-to-end engine→window-recovery pass lives in
 * [HeartbeatTimelineSseRecoveryTest].
 */
class HeartbeatTimelineRecoveryTest {

    private val sessionPipe = SseSubscriptionKey.Session("s-1")
    private val otherPipe = SseSubscriptionKey.Session("s-2")

    private fun marker(sessionId: String, stamp: String) =
        SyncEvent.Heartbeat.Timeline(contract = 1, sessionId = sessionId, stamp = stamp)

    /** recover() that records calls and can be made to fail / to gate in flight. */
    private class RecoveryGate {
        val calls = mutableListOf<String>()
        var failNext = false
        var gate: CompletableDeferred<Unit>? = null

        suspend fun run(sessionId: String): Boolean {
            calls += sessionId
            gate?.await()
            if (failNext) {
                failNext = false
                return false
            }
            return true
        }
    }

    @Test
    fun `the first stamp triggers one recovery and is remembered after success`() = runTest {
        val gate = RecoveryGate()
        val recovery = HeartbeatTimelineRecovery(backgroundScope, gate::run)

        recovery.onTimelineMarker(sessionPipe, marker("s-1", "a".repeat(32)))
        runCurrent()
        assertEquals(listOf("s-1"), gate.calls)

        // Same stamp again on later heartbeats: remembered, nothing new.
        recovery.onTimelineMarker(sessionPipe, marker("s-1", "a".repeat(32)))
        recovery.onTimelineMarker(sessionPipe, marker("s-1", "a".repeat(32)))
        runCurrent()
        assertEquals(listOf("s-1"), gate.calls)
    }

    @Test
    fun `a changed stamp triggers recovery again`() = runTest {
        val gate = RecoveryGate()
        val recovery = HeartbeatTimelineRecovery(backgroundScope, gate::run)

        recovery.onTimelineMarker(sessionPipe, marker("s-1", "a".repeat(32)))
        runCurrent()
        recovery.onTimelineMarker(sessionPipe, marker("s-1", "b".repeat(32)))
        runCurrent()
        assertEquals(listOf("s-1", "s-1"), gate.calls)
    }

    @Test
    fun `a stamp that comes back after a revert triggers recovery again`() = runTest {
        // Stamps are content hashes, not sequence numbers: a previous stamp
        // returning is a real change (an edit reverted), and the reconcile
        // must run — there is no "older than remembered" to hide behind.
        val gate = RecoveryGate()
        val recovery = HeartbeatTimelineRecovery(backgroundScope, gate::run)

        recovery.onTimelineMarker(sessionPipe, marker("s-1", "a".repeat(32)))
        runCurrent()
        recovery.onTimelineMarker(sessionPipe, marker("s-1", "b".repeat(32)))
        runCurrent()
        recovery.onTimelineMarker(sessionPipe, marker("s-1", "a".repeat(32)))
        runCurrent()
        assertEquals(listOf("s-1", "s-1", "s-1"), gate.calls)
    }

    @Test
    fun `a failed recovery is not remembered and the next heartbeat retries it`() = runTest {
        val gate = RecoveryGate()
        gate.failNext = true
        val recovery = HeartbeatTimelineRecovery(backgroundScope, gate::run)

        recovery.onTimelineMarker(sessionPipe, marker("s-1", "a".repeat(32)))
        runCurrent()
        assertEquals(listOf("s-1"), gate.calls) // failed: not remembered

        recovery.onTimelineMarker(sessionPipe, marker("s-1", "a".repeat(32)))
        runCurrent()
        assertEquals(listOf("s-1", "s-1"), gate.calls) // retried, succeeded

        recovery.onTimelineMarker(sessionPipe, marker("s-1", "a".repeat(32)))
        runCurrent()
        assertEquals(listOf("s-1", "s-1"), gate.calls) // now remembered
    }

    @Test
    fun `a throwing recovery is a failure and retries on the next heartbeat`() = runTest {
        var calls = 0
        val recovery = HeartbeatTimelineRecovery(backgroundScope, { _ ->
            calls += 1
            if (calls == 1) throw RuntimeException("recovery blew up") else true
        })

        recovery.onTimelineMarker(sessionPipe, marker("s-1", "a".repeat(32)))
        runCurrent()
        assertEquals(1, calls)

        recovery.onTimelineMarker(sessionPipe, marker("s-1", "a".repeat(32)))
        runCurrent()
        assertEquals(2, calls)

        recovery.onTimelineMarker(sessionPipe, marker("s-1", "a".repeat(32)))
        runCurrent()
        assertEquals(2, calls)
    }

    @Test
    fun `a cancelled recovery releases the single-flight slot`() = runTest {
        // A CancellationException must propagate (nothing is remembered), and
        // the slot it held must come back — a swallowed one would leave every
        // later marker for the session silently dropped.
        var calls = 0
        val recovery = HeartbeatTimelineRecovery(backgroundScope, { _ ->
            calls += 1
            if (calls == 1) throw CancellationException("window torn down") else true
        })

        recovery.onTimelineMarker(sessionPipe, marker("s-1", "a".repeat(32)))
        runCurrent()
        assertEquals(1, calls)

        recovery.onTimelineMarker(sessionPipe, marker("s-1", "a".repeat(32)))
        runCurrent()
        assertEquals(2, calls)
    }

    @Test
    fun `markers on the global pipe or a foreign session pipe are ignored`() = runTest {
        val gate = RecoveryGate()
        val recovery = HeartbeatTimelineRecovery(backgroundScope, gate::run)

        recovery.onTimelineMarker(SseSubscriptionKey.Global, marker("s-1", "a".repeat(32)))
        // The hub only sends the marker on the session's own pipe; a frame
        // naming another session on this pipe is not this window's word.
        recovery.onTimelineMarker(otherPipe, marker("s-1", "a".repeat(32)))
        recovery.onTimelineMarker(sessionPipe, marker("s-2", "a".repeat(32)))
        runCurrent()
        assertEquals(emptyList(), gate.calls)
    }

    @Test
    fun `stamps never cross sessions`() = runTest {
        val gate = RecoveryGate()
        val recovery = HeartbeatTimelineRecovery(backgroundScope, gate::run)

        recovery.onTimelineMarker(sessionPipe, marker("s-1", "a".repeat(32)))
        recovery.onTimelineMarker(otherPipe, marker("s-2", "a".repeat(32)))
        runCurrent()
        // The same stamp value on two sessions is two independent recoveries.
        assertEquals(listOf("s-1", "s-2"), gate.calls.sorted())
    }

    @Test
    fun `a burst of stamps while a recovery is in flight coalesces into one follow-up pass`() = runTest {
        val gate = RecoveryGate()
        gate.gate = CompletableDeferred()
        val recovery = HeartbeatTimelineRecovery(backgroundScope, gate::run)

        recovery.onTimelineMarker(sessionPipe, marker("s-1", "a".repeat(32)))
        runCurrent()
        assertEquals(listOf("s-1"), gate.calls) // in flight, gated

        // Two more stamps land while the single recovery is still running.
        recovery.onTimelineMarker(sessionPipe, marker("s-1", "b".repeat(32)))
        recovery.onTimelineMarker(sessionPipe, marker("s-1", "c".repeat(32)))
        runCurrent()
        assertEquals(listOf("s-1"), gate.calls) // single-flight: no second run

        gate.gate!!.complete(Unit)
        gate.gate = null
        runCurrent()
        // One follow-up pass straight to the newest stamp, then done — no
        // extra heartbeat needed to notice the stamps that landed mid-flight.
        assertEquals(listOf("s-1", "s-1"), gate.calls)

        recovery.onTimelineMarker(sessionPipe, marker("s-1", "c".repeat(32)))
        runCurrent()
        assertEquals(listOf("s-1", "s-1"), gate.calls)
    }

    @Test
    fun `unsubscribing drops the session's stamps and a rebuilt pipe starts fresh`() = runTest {
        val gate = RecoveryGate()
        val recovery = HeartbeatTimelineRecovery(backgroundScope, gate::run)

        recovery.onTimelineMarker(sessionPipe, marker("s-1", "a".repeat(32)))
        runCurrent()
        assertEquals(listOf("s-1"), gate.calls)

        // The session's pipe went away: its confirmation went with it, so the
        // same stamp on a rebuilt pipe is a first stamp again.
        recovery.onUnsubscribed(sessionPipe)
        recovery.onUnsubscribed(SseSubscriptionKey.Global) // global pipes carry no session state
        recovery.onTimelineMarker(sessionPipe, marker("s-1", "a".repeat(32)))
        runCurrent()
        assertEquals(listOf("s-1", "s-1"), gate.calls)

        // …and is remembered again once recovered.
        recovery.onTimelineMarker(sessionPipe, marker("s-1", "a".repeat(32)))
        runCurrent()
        assertEquals(listOf("s-1", "s-1"), gate.calls)
    }

    @Test
    fun `a straggler pass cannot resurrect the stamps of a released session`() = runTest {
        val gate = RecoveryGate()
        gate.gate = CompletableDeferred()
        val recovery = HeartbeatTimelineRecovery(backgroundScope, gate::run)

        recovery.onTimelineMarker(sessionPipe, marker("s-1", "a".repeat(32)))
        runCurrent()
        assertEquals(listOf("s-1"), gate.calls) // in flight, gated

        // The pipe goes away while the pass is still running.
        recovery.onUnsubscribed(sessionPipe)
        gate.gate!!.complete(Unit)
        gate.gate = null
        runCurrent()
        // The straggler settled "clean", but its entry is gone: nothing was
        // confirmed for the rebuilt session — the next marker starts fresh.
        assertEquals(listOf("s-1"), gate.calls)
        recovery.onTimelineMarker(sessionPipe, marker("s-1", "a".repeat(32)))
        runCurrent()
        assertEquals(listOf("s-1", "s-1"), gate.calls)
    }
}
