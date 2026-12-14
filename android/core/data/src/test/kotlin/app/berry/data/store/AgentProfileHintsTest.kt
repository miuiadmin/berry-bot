package app.berry.data.store

import app.berry.protocol.wire.AgentDirectoryCapabilities
import app.berry.protocol.wire.AgentProfile
import app.berry.protocol.wire.AgentState
import app.berry.protocol.wire.Session
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

@OptIn(ExperimentalCoroutinesApi::class)
class AgentProfileHintsTest {
    private val session = Session(id = "s", namespace = "ns", seq = 1, createdAt = 1, updatedAt = 1, active = true,
        metadataVersion = 0, agentStateVersion = 0, thinking = false, thinkingAt = 0)
    private val local = session.copy(agentState = AgentState(controlledByUser = true))
    private val caps = AgentDirectoryCapabilities(false, false, false, false, false, active = true, remote = true)
    private val profile = AgentProfile(1, "s", "claude", caps)

    @Test fun `late health negotiation starts the read and withdrawal clears its result`() = runTest {
        val source = MutableStateFlow<Session?>(session)
        val grant = MutableStateFlow(false)
        val answers = mutableListOf<AgentProfile?>()
        var calls = 0
        backgroundScope.launch { source.agentProfileHints("s", grant) { calls++; profile }.toList(answers) }
        runCurrent()
        assertEquals(0, calls)
        grant.value = true
        runCurrent()
        assertEquals(profile, answers.last())
        grant.value = false
        runCurrent()
        assertNull(answers.last())
        assertEquals(1, calls)
    }

    @Test fun `one profile per control state and stale grants never narrow a different target`() = runTest {
        val source = MutableStateFlow<Session?>(session)
        val answers = mutableListOf<AgentProfile?>()
        var calls = 0
        backgroundScope.launch { source.agentProfileHints("s") { calls++; profile }.toList(answers) }
        runCurrent()
        assertEquals(caps, answers.last().matchingCapabilities(session))
        source.value = session.copy(thinking = true, seq = 8)
        runCurrent()
        assertEquals(1, calls)
        assertNull(profile.matchingCapabilities(local))
        assertNull(profile.matchingCapabilities(session.copy(id = "other")))
        source.value = local
        runCurrent()
        assertEquals(2, calls)
        assertNull(answers.last())
        source.value = session.copy(active = false)
        runCurrent()
        assertEquals(2, calls)
    }

    @Test fun `control change cancels an old read and a failed read does not close the stream`() = runTest {
        val source = MutableStateFlow<Session?>(session)
        val gate = CompletableDeferred<Unit>()
        val answers = mutableListOf<AgentProfile?>()
        var calls = 0
        backgroundScope.launch {
            source.agentProfileHints("s") {
                when (++calls) {
                    1 -> gate.await()
                    2 -> error("offline")
                }
                profile
            }.toList(answers)
        }
        runCurrent()
        source.value = local
        runCurrent()
        gate.complete(Unit)
        runCurrent()
        assertNull(answers.last())
        source.value = session
        runCurrent()
        assertEquals(profile, answers.last())
        assertEquals(3, calls)
    }
}
