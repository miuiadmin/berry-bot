package app.berry.companion.feature.chat

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.berry.companion.feature.chat.composer.StatusColors
import app.berry.companion.ui.components.Text
import app.berry.companion.ui.components.rememberPulseAlpha
import app.berry.companion.ui.theme.BerryTypography

/**
 * The reply row's own caption (web `replyCaption`: `text-xs font-normal leading-none tabular-nums`):
 * the face the agent's actions row sets its time in, and the light's word with it — 12sp over the
 * compact 10sp a user row's time keeps.
 */
internal val ReplyCaptionStyle: TextStyle =
    BerryTypography.caption.copy(fontSize = 12.sp, lineHeight = 12.sp, fontFeatureSettings = "tnum")

/** The word the light says: fixed, no trailing ellipsis — the breathing dot is what says "still going". */
private const val THINKING_WORD = "Thinking"

/**
 * The agent is working: a blue breathing dot and the one word that says so (web `ThinkingIndicator`).
 *
 * It used to be a state of the light beside the session title — one dot that was green when the session was reachable
 * and blue while the agent was busy, so its colour changed meaning under the reader. The two facts are now split: the
 * title light answers "is this session reachable", and this one rides the reply it describes, at the left of that
 * message's actions row where its time already is. While the reply's first word has not landed, the same light takes
 * the left of the prompt's own footer row instead (web `PendingUserMessage`'s footer and the runtime's temporary
 * reply slot) — a row that is already there, so nothing moves when it appears or hands over to the reply.
 */
@Composable
internal fun MessageThinkingLight(modifier: Modifier = Modifier) {
    val glow = rememberPulseAlpha("chat-message-thinking", from = 0.25f, to = 0.90f, periodMillis = 950)
    Row(
        modifier = modifier
            .testTag("chat-message-thinking")
            .semantics { contentDescription = THINKING_WORD },
        verticalAlignment = Alignment.CenterVertically,
        // web: `gap-1.5` between the dot and its word.
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Box(
            Modifier
                .size(14.dp)
                .drawBehind {
                    drawCircle(StatusColors.Blue.copy(alpha = 0.20f * glow), radius = (4.5f + 2.5f * glow).dp.toPx())
                },
            contentAlignment = Alignment.Center,
        ) {
            // web: a 10px dot (`h-2.5 w-2.5`), grown from the old 8.
            Box(
                Modifier
                    .size(10.dp)
                    .background(
                        StatusColors.Blue.copy(alpha = 0.70f + 0.30f * glow),
                        CircleShape,
                    ),
            )
        }
        Text(
            text = THINKING_WORD,
            // The reply row's own caption — the same face and size its time is set in.
            style = ReplyCaptionStyle,
            color = StatusColors.Blue,
        )
    }
}

/**
 * Where the agent's working light shows, from the real send state — never from the hub's flag
 * alone, because the hub reports a session as thinking from the moment a prompt is merely
 * *queued* on it (web `SuppressReplyLightContext`: the outgoing row owns the light until its
 * prompt enters the runtime; never the same light on the preceding reply):
 *
 * - [ridesReplyBeingWritten]: the reply has rows on screen already, so the light rides the
 *   window's last row, in its actions row.
 * - [awaitsFirstWord]: nothing of the reply is on screen yet, so the same light takes the left
 *   of the prompt's own footer row (the waiting row's, or the taken prompt's message row).
 *
 * The two are exclusive on every input: exactly one light, whichever the state — and none when the
 * turn has ended, failed, was cancelled, or the prompt is only queued and has not been sent.
 *
 * @param thinking the hub's `thinking` flag as the transcript holds it.
 * @param tailRole the role of the window's last row (`visibleBlockRole`), null when there is none.
 * @param tailFailed that last row is a failed send: nothing is being answered.
 * @param waitingPhase the phase of the in-thread waiting row (web `PendingUserMessage`), null
 * when the thread shows none.
 */
internal fun ridesReplyBeingWritten(
    thinking: Boolean,
    tailRole: String?,
    waitingPhase: SendPhase?,
): Boolean {
    // The operator's own row — or an empty window — is never the reply being written, and
    // neither is anything while the agent is not on a turn at all.
    if (!thinking || tailRole == null || tailRole == "user") return false
    // A row waiting *behind* a running turn, or steering one, is the witness that a turn is
    // under way: the tail row is the reply it is writing. Any other waiting row — still on the
    // wire, dispatching, parked, held for compaction, of unknown outcome — has not been taken,
    // so the flag only says a prompt is queued, and the tail row is an earlier, settled reply
    // the light must not attach to.
    return waitingPhase == null || waitingPhase == SendPhase.Waiting || waitingPhase == SendPhase.SteerRequesting
}

/**
 * The light takes the prompt's own footer: a prompt is on its way to the agent and its reply has
 * not put a word on screen yet.
 *
 * A send on this device's wire lights it at once — "as soon as the message is sent" — and stays
 * lit through the hub's echo, until the agent takes it (web `PendingUserMessages`' `awaitingReply`
 * says the same). A taken prompt lights it while the agent is on it (the waiting row is gone, the
 * first word has not landed), and so does a turn already under way whose first word has not
 * arrived. A prompt the hub is still resolving — dispatching, held for compaction, parked, of
 * unknown outcome — lights nothing: queued, not sent. Neither does a failed row.
 */
internal fun awaitsFirstWord(
    thinking: Boolean,
    tailRole: String?,
    tailFailed: Boolean,
    waitingPhase: SendPhase?,
): Boolean = when (waitingPhase) {
    SendPhase.Sending -> true
    null, SendPhase.Waiting, SendPhase.SteerRequesting -> thinking && tailRole == "user" && !tailFailed
    else -> false
}
