package app.berry.companion.feature.settings

import app.berry.data.api.ApiError
import app.berry.protocol.wire.SessionRestartOutcomes
import app.berry.protocol.wire.SessionRestartRequest
import app.berry.protocol.wire.SessionRestartResponse
import app.berry.protocol.wire.SessionRestartRun
import app.berry.protocol.wire.SessionRestartRunResult
import app.berry.protocol.wire.SessionRestartRunStates
import app.berry.protocol.wire.SessionRestartStatuses
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

/**
 * P6q B — restarting one session: nothing open, the question, the ask on its
 * way, and what the hub said came of it.
 *
 * The machine is the web's `useSessionRestart` in one place: the run gate is
 * asked before the restart (the hub refuses a second run, and a single restart
 * would race the run's own end→resume of this session), `skipped` is an answer
 * and not a failure, and a refusal the hub throws (409/429/502/503) is kept as
 * the code and status it came with — the dialog says it, and nothing of it is a
 * toast.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class SingleSessionRestartTest {

    private class FakeGateway(
        /** The run of the moment here, as `GET …/restart-all` answers it. */
        var running: SessionRestartRun? = null,
        /** What the restart answers; a thrown [ApiError] is the hub refusing it. */
        var answer: SessionRestartResponse = SessionRestartResponse(ok = true, outcome = SessionRestartOutcomes.RESTARTED),
        var refusal: Exception? = null,
        var runGateFails: Boolean = false,
    ) : SingleSessionRestartGateway {
        val restarted = mutableListOf<String>()
        val requests = mutableListOf<SessionRestartRequest>()
        var gateAsked = 0

        override suspend fun restart(sessionId: String, request: SessionRestartRequest): SessionRestartResponse {
            requests += request
            restarted += sessionId
            refusal?.let { throw it }
            return answer
        }

        override suspend fun currentRun(): SessionRestartRun? {
            gateAsked += 1
            if (runGateFails) throw ApiError(status = 503, code = "restart_disabled", body = """{"error":"hub cannot say"}""")
            return running
        }
    }

    private fun runningRun(runId: String = "run-1") = SessionRestartRun(
        runId = runId,
        state = SessionRestartRunStates.RUNNING,
        total = 3,
        done = 1,
        results = listOf(SessionRestartRunResult(sessionId = "other", status = SessionRestartStatuses.RESTARTED)),
    )

    /**
     * A machine on the test scheduler, closed however the test ends: the gate is asked in a coroutine of its own, and a
     * fake that kept answering would otherwise be asked once more as `runTest` drains the scheduler.
     */
    private fun TestScope.machine(gateway: FakeGateway): SingleSessionRestart =
        SingleSessionRestart(gateway, CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler)))

    @Test
    fun `nothing is open until the row is tapped, then the question stands`() = runTest {
        val gateway = FakeGateway()
        val restart = machine(gateway)

        assertEquals(SingleRestartStage.IDLE, restart.state.value.stage)
        assertFalse(restart.state.value.showing)

        restart.ask("s1")
        advanceUntilIdle()

        assertEquals(SingleRestartStage.CONFIRM, restart.state.value.stage)
        assertEquals("s1", restart.state.value.sessionId)
        assertNull(restart.state.value.outcome)
        assertNull(restart.state.value.error)
        // The gate is asked as the question opens, so the menu can say why the row stands down.
        assertEquals(1, gateway.gateAsked)
        assertTrue(restart.state.value.gateAnswered)
    }

    @Test
    fun `a restart that happened is settled with what the hub said, and asks once`() = runTest {
        val gateway = FakeGateway()
        val restart = machine(gateway)
        restart.ask("s1")
        advanceUntilIdle()

        val answer = restart.start()
        advanceUntilIdle()

        assertEquals(SessionRestartOutcomes.RESTARTED, answer?.outcome)
        assertEquals(SingleRestartStage.SETTLED, restart.state.value.stage)
        assertEquals(SessionRestartOutcomes.RESTARTED, restart.state.value.outcome?.outcome)
        assertNull(restart.state.value.error)
        assertEquals(listOf("s1"), gateway.restarted)
    }

    @Test
    fun `a run of every session here stands the ask down rather than sending it`() = runTest {
        val gateway = FakeGateway(running = runningRun())
        val restart = machine(gateway)

        restart.ask("s1")
        advanceUntilIdle()
        assertTrue(restart.state.value.busy)

        val answer = restart.start()
        advanceUntilIdle()

        assertNull(answer, "nothing is sent while a run is going")
        assertTrue(gateway.restarted.isEmpty())
        // The question stays open and says why: the operator reads it in the dialog, not as a failure.
        assertEquals(SingleRestartStage.CONFIRM, restart.state.value.stage)
        assertTrue(restart.state.value.busy)
        assertNull(restart.state.value.error)
    }

    @Test
    fun `a session left alone is an answer, not a failure`() = runTest {
        // The hub answers 200 with `skipped` and the gate that left it; a page that treated that as an error would
        // report a working hub as broken.
        val gateway = FakeGateway(
            answer = SessionRestartResponse(ok = false, outcome = SessionRestartOutcomes.SKIPPED, code = "busy_turn", reason = "A turn is in flight in it"),
        )
        val restart = machine(gateway)
        restart.ask("s1")
        advanceUntilIdle()

        restart.start()
        advanceUntilIdle()

        assertEquals(SingleRestartStage.SETTLED, restart.state.value.stage)
        assertEquals("busy_turn", restart.state.value.outcome?.code)
        assertNull(restart.state.value.error)
        // And its row is said with the skip words, in the hint tone: `restart_all_skip_busy_turn`.
        assertEquals(
            RestartRowLine.Words(app.berry.companion.R.string.restart_all_skip_busy_turn),
            restartRowLine(
                SessionRestartRunResult(
                    sessionId = "s1",
                    status = SessionRestartOutcomes.SKIPPED,
                    code = "busy_turn",
                ),
            ),
        )
    }

    @Test
    fun `a restart refused too soon is the 429 it came with, and the question stays open`() = runTest {
        // `restart_too_soon` is thrown out of the route as a 429: one session is restarted at most every 30 s. The dialog
        // says that in the operator's language; nothing of it goes anywhere else, and the reader can try again.
        val gateway = FakeGateway(refusal = ApiError(status = 429, code = "restart_too_soon", body = """{"error":"too soon","code":"restart_too_soon"}"""))
        val restart = machine(gateway)
        restart.ask("s1")
        advanceUntilIdle()

        restart.start()
        advanceUntilIdle()

        assertEquals(SingleRestartStage.CONFIRM, restart.state.value.stage)
        val error = restart.state.value.error
        assertEquals("restart_too_soon", error?.code)
        assertEquals(429, error?.status)
        assertEquals(app.berry.companion.R.string.restart_all_failed_restart_too_soon, restartRefusalWords(error))
        assertNull(restart.state.value.outcome)
    }

    @Test
    fun `a hub that cannot say what it is running does not hold the ask back`() = runTest {
        // The gate is a courtesy; the hub's own refusal is the answer. A 503 on the gate is not the restart's answer.
        val gateway = FakeGateway(runGateFails = true)
        val restart = machine(gateway)
        restart.ask("s1")
        advanceUntilIdle()
        assertFalse(restart.state.value.gateAnswered)

        restart.start()
        advanceUntilIdle()

        assertEquals(listOf("s1"), gateway.restarted)
        assertEquals(SingleRestartStage.SETTLED, restart.state.value.stage)
    }

    @Test
    fun `closing the dialog keeps the run gate it last read, and clears the rest`() = runTest {
        val gateway = FakeGateway(running = runningRun())
        val restart = machine(gateway)
        restart.ask("s1")
        advanceUntilIdle()

        restart.dismiss()

        assertEquals(SingleRestartStage.IDLE, restart.state.value.stage)
        assertEquals("", restart.state.value.sessionId)
        assertNull(restart.state.value.outcome)
        // A menu that flipped back open on a stale read would offer a restart the hub would refuse.
        assertTrue(restart.state.value.busy)
        assertTrue(restart.state.value.gateAnswered)
    }

    @Test
    fun `interrupt is opt in and never accompanies force`() = runTest {
        val gateway = FakeGateway(answer = SessionRestartResponse(false, "skipped", code = "derived_tool_work"))
        val restart = machine(gateway)
        restart.ask("s1")
        restart.start(includeBusy = true)
        restart.askForce("s1")
        gateway.answer = SessionRestartResponse(true, "restarted", forced = true)
        assertEquals(true, restart.start("s1", includeBusy = true)?.forced)
        assertEquals(listOf(SessionRestartRequest(includeBusy = true), SessionRestartRequest(force = true)), gateway.requests)
    }

    @Test
    fun `only an eligible skip and a separate confirmation for the same session can force once`() = runTest {
        for (gate in listOf("busy_turn", "agent_request_pending", "derived_tool_work", "session_job_running")) {
            val gateway = FakeGateway(answer = SessionRestartResponse(false, "skipped", code = gate))
            val restart = machine(gateway)
            restart.ask("s1")
            assertNull(restart.start("s1"))
            restart.start()
            assertTrue(restart.state.value.canOfferForce)
            assertNull(restart.start("s1"))
            restart.askForce("s2")
            assertEquals(SingleRestartStage.SETTLED, restart.state.value.stage)
            restart.askForce("s1")
            assertEquals(SingleRestartStage.FORCE_CONFIRM, restart.state.value.stage)
            assertNull(restart.start())
            assertNull(restart.start("s2"))
            assertEquals(listOf(SessionRestartRequest()), gateway.requests)
            restart.start("s1")
            assertFalse(restart.state.value.canOfferForce)
            assertNull(restart.start("s1"))
            assertEquals(listOf("s1", "s1"), gateway.restarted)
            assertEquals(SessionRestartRequest(force = true), gateway.requests.last())
        }
    }

    @Test
    fun `ordinary refusals batch activity and cancelled confirmation do not force`() = runTest {
        val gateway = FakeGateway(answer = SessionRestartResponse(false, "skipped", code = "user_stopped"))
        val restart = machine(gateway)
        restart.ask("s1")
        restart.start()
        assertFalse(restart.state.value.canOfferForce)
        restart.askForce("s1")
        assertNull(restart.start("s1"))
        gateway.answer = SessionRestartResponse(false, "skipped", reason = "session_job_running")
        restart.ask("s1")
        restart.start()
        restart.askForce("s1")
        restart.dismiss()
        assertNull(restart.start("s1"))
        restart.ask("s2")
        restart.start()
        restart.askForce("s2")
        gateway.running = runningRun()
        assertNull(restart.start("s2"))
        assertTrue(restart.state.value.busy)
        assertTrue(gateway.requests.all { it.force == null })
    }

    @Test
    fun `unsupported force unknown transport and contradictory success never fall back or resend`() = runTest {
        for ((failure, stage) in listOf(
            ApiError(400) to SingleRestartStage.FORCE_UNSUPPORTED,
            java.io.IOException() to SingleRestartStage.UNKNOWN,
            ApiError(504) to SingleRestartStage.UNKNOWN,
            null to SingleRestartStage.UNKNOWN,
        )) {
            val gateway = FakeGateway(answer = SessionRestartResponse(false, "skipped", code = "session_job_running"))
            val restart = machine(gateway)
            restart.ask("s1")
            restart.start()
            restart.askForce("s1")
            gateway.refusal = failure
            gateway.answer = SessionRestartResponse(false, "restarted")
            assertNull(restart.start("s1"))
            assertEquals(stage, restart.state.value.stage)
            assertNull(restart.start())
            assertNull(restart.start("s1"))
            assertEquals(2, gateway.requests.size)
        }
    }
}
