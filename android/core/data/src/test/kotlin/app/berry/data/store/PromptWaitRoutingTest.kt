package app.berry.data.store

import app.berry.data.sse.EngineEvent
import app.berry.data.sse.SseSubscriptionKey
import app.berry.data.sse.SyncEventRouter
import app.berry.protocol.wire.PromptWait
import app.berry.protocol.wire.SyncEvents
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest

/**
 * What a prompt waits for behind the sync stream (web `useSSE.ts`):
 * `prompt-wait-changed` says the whole of it, so the session's row and detail
 * are written in place — nothing is read again — on whichever pipe brings it.
 */
class PromptWaitRoutingTest {
    private fun TestScope.eagerScope(): CoroutineScope = CoroutineScope(UnconfinedTestDispatcher(testScheduler) + Job())

    /** The session store as the targets see it: only what it was told of the session's wait is kept. */
    private class RecordingSessions : SessionListStore by FakeSessionListStore() {
        val said = mutableListOf<Pair<String, PromptWait?>>()

        override fun applyPromptWait(sessionId: String, wait: PromptWait?) {
            said += sessionId to wait
        }
    }

    private fun sync(json: String) = EngineEvent.Sync(SyncEvents.parse(json))

    @Test
    fun `prompt-wait-changed says the whole of the wait, on both pipes`() = runTest {
        val sessions = RecordingSessions()
        val router = SyncEventRouter(StoreSyncTargets(sessions, FakeMachineListStore(), eagerScope()))
        router.route(
            SseSubscriptionKey.Global,
            sync("""{"type":"prompt-wait-changed","sessionId":"s1","wait":{"reason":"agent_turn","since":1700000000000,"lastProgressAt":1700000000005}}"""),
        )
        router.route(SseSubscriptionKey.Session("s1"), sync("""{"type":"prompt-wait-changed","sessionId":"s1","wait":null}"""))
        router.route(SseSubscriptionKey.Global, sync("""{"type":"prompt-wait-changed","sessionId":"s2","wait":{"reason":"agent_offline","since":1}}"""))
        assertEquals(
            listOf(
                "s1" to PromptWait(reason = "agent_turn", since = 1_700_000_000_000L, lastProgressAt = 1_700_000_000_005L),
                "s1" to null,
                "s2" to PromptWait(reason = "agent_offline", since = 1),
            ),
            sessions.said,
        )
    }

    @Test
    fun `a frame that is not a wait says nothing`() = runTest {
        val sessions = RecordingSessions()
        val router = SyncEventRouter(StoreSyncTargets(sessions, FakeMachineListStore(), eagerScope()))
        router.route(SseSubscriptionKey.Global, sync("""{"type":"prompt-wait-changed","sessionId":"s1","wait":{}}"""))
        router.route(SseSubscriptionKey.Global, sync("""{"type":"prompt-wait-changed"}"""))
        assertEquals(0, sessions.said.size)
    }
}
