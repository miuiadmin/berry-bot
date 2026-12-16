package app.berry.companion.feature.chat

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.material3.Surface
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import app.berry.companion.ui.theme.BerryTheme
import app.berry.data.store.ChatHistoryPagingState
import app.berry.protocol.chat.AgentTextBlock
import app.berry.protocol.chat.UserTextBlock
import app.berry.protocol.chat.VisibleChatBlock
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The agent's working light through the real transcript: it is there the moment a message is
 * sent — before the first AI word — taking the left of the prompt's own footer row (which never
 * moves the bubble), then rides the reply's own row once the word lands, exactly once and never
 * the previous round's; a turn that ended, failed, was cancelled, or a prompt merely queued and
 * not sent, lights nothing.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class ThinkingLightTranscriptTest {
    @get:Rule val compose = createComposeRule()

    private val rendered = mutableStateOf(thread(thinking = false, blocks = emptyList()))
    private val waiting = mutableStateOf(WaitingModel(null, emptyList()))
    private val list = LazyListState()

    private fun agent(id: String) = AgentTextBlock(
        id = id, localId = null, createdAt = 1, invokedAt = 1, text = "The reply's first word", meta = null,
    )

    private fun user(id: String, status: String? = null) = UserTextBlock(
        id = id, localId = null, createdAt = 1, invokedAt = 1, text = "A prompt awaiting its answer",
        attachments = null, status = status, originalText = null, meta = null,
    )

    private fun thread(thinking: Boolean, blocks: List<VisibleChatBlock>) = ChatUiState(
        sessionId = "s", header = ChatHeaderUi("T", active = true, thinking = thinking), flavor = "claude",
        basePath = null, blocks = blocks, permissionOverrides = emptyMap(), hasMore = false,
        isLoadingOlder = false, isSyncingTail = false, isInitialLoading = false, loadFailed = false,
        warning = null, tailRevision = 0,
    )

    private fun waitingRow(phase: SendPhase) = ThreadWaitingRow(
        QueuedRowUi(
            id = "q1", localId = "q1", text = "Ship it.", attachmentNames = emptyList(), scheduledAt = null,
            canAct = true, canSteer = false, sending = phase == SendPhase.Sending,
        ),
        UserTextBlock(
            id = "q1", localId = "q1", createdAt = 1, invokedAt = 1, text = "Ship it.", attachments = null,
            status = if (phase == SendPhase.Sending) "sending" else null, originalText = null, meta = null,
        ),
        phase,
        arrived = true,
    )

    private fun mount() {
        compose.setContent {
            val handoff = remember { ThreadWaitingHandoff() }
            val state = rendered.value
            val outstanding = waiting.value
            val row = handoff.select(outstanding, state.messagesVersion, state.blocks.map { it.transcriptKey }.toSet())
            SideEffect { handoff.commit(row) }
            BerryTheme(dynamicColor = false) {
                Surface(Modifier.fillMaxSize()) {
                    ChatTranscript(
                        state = state, paging = ChatHistoryPagingState(), jumpToken = 0, jumpingLatest = false,
                        onViewport = { _, _ -> }, onLayout = { _, _ -> }, onRetryHistory = {}, onJumpToLatest = {},
                        listState = list, waitingRow = row,
                    )
                }
            }
        }
        compose.waitForIdle()
    }

    private fun update(block: () -> Unit) {
        compose.runOnIdle(block)
        compose.waitForIdle()
    }

    private fun thinking(value: Boolean) {
        update { rendered.value = rendered.value.copy(header = rendered.value.header.copy(thinking = value)) }
    }

    @Test
    fun `the light rides the streaming reply and leaves when the turn ends`() {
        rendered.value = thread(thinking = true, blocks = listOf(user("u1"), agent("a1")))
        mount()
        compose.onNodeWithTag("chat-response-thinking").assertExists()
        compose.onNodeWithTag("chat-awaiting-reply").assertDoesNotExist()
        // Ended (or stopped): the hub stops saying thinking and the light goes out.
        thinking(false)
        compose.onNodeWithTag("chat-response-thinking").assertDoesNotExist()
    }

    @Test
    fun `a sent prompt lights the tail before the first word and hands over to the reply once`() {
        // The message just left the device — still on the wire, the hub has said nothing yet.
        rendered.value = thread(thinking = false, blocks = listOf(agent("a0")))
        mount()
        update { waiting.value = WaitingModel(waitingRow(SendPhase.Sending), emptyList()) }
        compose.onNodeWithTag("chat-awaiting-reply").assertExists()
        compose.onNodeWithTag("chat-response-thinking").assertDoesNotExist()
        // The prompt was taken (the waiting row is gone, the thread holds it) and the agent is
        // on it: the light takes the prompt's own footer row, ahead of the reply's first word.
        update { waiting.value = WaitingModel(null, emptyList()) }
        update {
            rendered.value = rendered.value.copy(
                blocks = listOf(agent("a0"), user("u1")),
                messagesVersion = rendered.value.messagesVersion + 1,
            )
        }
        thinking(true)
        compose.onNodeWithTag("chat-awaiting-reply").assertExists()
        compose.onNodeWithTag("chat-response-thinking").assertDoesNotExist()
        // The first word lands: the standalone light goes and the reply's own row takes it —
        // one light, not one per round.
        update {
            rendered.value = rendered.value.copy(
                blocks = listOf(agent("a0"), user("u1"), agent("a1")),
                messagesVersion = rendered.value.messagesVersion + 1,
            )
        }
        compose.onNodeWithTag("chat-awaiting-reply").assertDoesNotExist()
        compose.onNodeWithTag("chat-response-thinking").assertExists()
    }

    @Test
    fun `a merely queued prompt lights nothing and never the previous round`() {
        // The hub says thinking because the prompt is queued, but it is parked, not sent, and
        // the thread's last row is the previous round's reply.
        rendered.value = thread(thinking = true, blocks = listOf(user("u0"), agent("a0")))
        mount()
        update { waiting.value = WaitingModel(waitingRow(SendPhase.Parked), emptyList()) }
        compose.onNodeWithTag("chat-awaiting-reply").assertDoesNotExist()
        compose.onNodeWithTag("chat-response-thinking").assertDoesNotExist()
    }

    @Test
    fun `a send on its way lights the tail but not the previous round's row`() {
        rendered.value = thread(thinking = true, blocks = listOf(user("u0"), agent("a0")))
        mount()
        update { waiting.value = WaitingModel(waitingRow(SendPhase.Sending), emptyList()) }
        compose.onNodeWithTag("chat-awaiting-reply").assertExists()
        compose.onNodeWithTag("chat-response-thinking").assertDoesNotExist()
    }

    @Test
    fun `a failed prompt lights nothing`() {
        rendered.value = thread(thinking = true, blocks = listOf(user("u1", status = "failed")))
        mount()
        compose.onNodeWithTag("chat-awaiting-reply").assertDoesNotExist()
        compose.onNodeWithTag("chat-response-thinking").assertDoesNotExist()
    }

    @Test
    fun `an idle tail with nothing on its way lights nothing`() {
        // Ended, cancelled or queued without a row in the thread: no light anywhere.
        rendered.value = thread(thinking = false, blocks = listOf(user("u1")))
        mount()
        compose.onNodeWithTag("chat-awaiting-reply").assertDoesNotExist()
        compose.onNodeWithTag("chat-response-thinking").assertDoesNotExist()
    }
}
