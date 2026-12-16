package app.berry.companion.feature.chat

import android.text.format.DateFormat
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import app.berry.companion.ui.components.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.berry.companion.R
import app.berry.companion.ui.components.FullTextCopyIcon
import app.berry.companion.ui.components.FullTextCopyState
import app.berry.companion.ui.components.rememberFullTextCopy
import app.berry.companion.ui.components.rememberFullTextCopyOnClick
import app.berry.companion.ui.theme.BerryTypography
import app.berry.companion.ui.theme.berry
import app.berry.protocol.chat.MessageMetadataLabels
import app.berry.protocol.chat.VisibleChatBlock
import java.text.SimpleDateFormat
import java.time.Instant
import java.time.ZoneId
import java.util.Date
import app.berry.companion.ui.components.BerryAlertDialog
import app.berry.companion.ui.components.BerryDialogDismissButton
import app.berry.companion.feature.chat.share.ShareTurnEntry
import app.berry.companion.ui.components.BerryIcons


/**
 * The row under a message (web `MessageActions`): 20px tall, 4px between its
 * items, each a 20px button with a 14px glyph in the hint color. A user
 * message's row runs the web's right-aligned way (`align="end"`): the
 * time/status, share, the fork options, branch, delete, resend, edit, copy —
 * or, while the reply it awaits has not put a word on screen, the light at
 * the left of that same row. An agent response's row spans the whole message
 * instead: the working light and the time it dates lead at the left, where
 * the reply's own text is, and the operations — the fork options, branch,
 * delete, details, then the copy right beside the share that closes the row —
 * hug the right edge, under the reader's thumb. The time and the copy trade
 * places in that move (the light explains the reply, the time dates it; the
 * buttons are what the reader does with it). An item with nothing to show is
 * left out.
 *
 * @param copyText a user message's own words, already materialized: the row
 * gates on them directly and copies them as they are.
 * @param footer the assistant run closing on this row: the copy button gates
 * on [ResponseFooter.hasCopyText] alone, and the run's parts are joined only
 * by the click that copies them — a footer rebuilt for every streaming
 * revision never pays for the join.
 * @param afterEndMargin the margin the block above ends with on the web (a
 * reasoning block's `my-3`, a review card's `my-1`): the row's own `mt-1`
 * folds into it, as CSS margins of neighbours do.
 */
@Composable
internal fun MessageActionsRow(
    modifier: Modifier = Modifier,
    alignEnd: Boolean = false,
    copyText: String? = null,
    footer: ResponseFooter? = null,
    history: (@Composable () -> Unit)? = null,
    branch: (() -> Unit)? = null,
    share: (() -> Unit)? = null,
    edit: (() -> Unit)? = null,
    resend: (() -> Unit)? = null,
    delete: (() -> Unit)? = null,
    info: (() -> Unit)? = null,
    timestamp: String? = null,
    afterEndMargin: Dp = 0.dp,
    /** Reserved in the same row as the delivered timestamp/actions. */
    sendStatus: (@Composable () -> Unit)? = null,
    /**
     * The agent is writing this reply right now: the blue breathing light rides the row, at its
     * start — ahead of the time and the operations — where the reader is already looking.
     */
    thinking: Boolean = false,
    /**
     * This row is the prompt the agent has not answered yet — a waiting row, or the taken
     * prompt's own message — and the reply's first word has not landed: the light takes the
     * row's left while its own items keep the right (web `PendingUserMessage`'s footer). The
     * row is already there, so nothing moves when the light appears or hands over to the reply.
     */
    awaitingReply: Boolean = false,
) {
    val copy: FullTextCopyState? = when {
        copyText != null && copyText.isNotBlank() -> rememberFullTextCopy(copyText, revertAfterMs = 1_500)
        footer != null && footer.hasCopyText -> rememberRunCopy(footer, revertAfterMs = 1_500)
        else -> null
    }
    val detailsLabel = stringResource(R.string.chat_message_details)
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        // web: `mt-1` over a 20px row, unless the block above already ends
        // with a margin at least that wide. An agent response's row spans its
        // message so its operations can hug the right edge; a user message's
        // row wraps its content for the parent to align — unless the reply's
        // light is taking its left, when it spans too, its items keeping the
        // right they already had.
        modifier = modifier
            .padding(top = (4.dp - afterEndMargin).coerceAtLeast(0.dp))
            .height(20.dp)
            .then(if (alignEnd && !awaitingReply) Modifier else Modifier.fillMaxWidth())
            .testTag("chat-response-actions"),
    ) {
        val copyButton: @Composable () -> Unit = {
            copy?.let { state ->
                MessageActionButton(
                    onClick = state.invoke,
                    tag = "chat-message-copy",
                    description = state.label,
                    enabled = !state.busy,
                ) {
                    // web `CopyIcon`, then a green `CheckIcon` once copied.
                    FullTextCopyIcon(state, 14.dp, contentDescription = null)
                }
            }
        }
        val shareButton: @Composable () -> Unit = {
            share?.let { ShareTurnEntry(onClick = it) }
        }
        val historyActions: @Composable () -> Unit = {
            history?.invoke()
        }
        val branchButton: @Composable () -> Unit = {
            branch?.let { onClick ->
                val branchLabel = stringResource(R.string.branch_menu)
                MessageActionButton(onClick = onClick, tag = "chat-message-branch", description = branchLabel) {
                    Icon(BerryIcons.Fork, contentDescription = null, tint = MaterialTheme.berry.hint, modifier = Modifier.size(14.dp))
                }
            }
        }
        val editButton: @Composable () -> Unit = {
            edit?.let { onClick ->
                val editLabel = stringResource(R.string.chat_message_edit)
                MessageActionButton(onClick = onClick, tag = "chat-message-edit", description = editLabel) {
                    Icon(BerryIcons.Edit, contentDescription = null, tint = MaterialTheme.berry.hint, modifier = Modifier.size(14.dp))
                }
            }
        }
        val resendButton: @Composable () -> Unit = {
            resend?.let { onClick ->
                val resendLabel = stringResource(R.string.chat_message_resend)
                MessageActionButton(onClick = onClick, tag = "chat-message-resend", description = resendLabel) {
                    Icon(BerryIcons.Refresh, contentDescription = null, tint = MaterialTheme.berry.hint, modifier = Modifier.size(14.dp))
                }
            }
        }
        val deleteButton: @Composable () -> Unit = {
            delete?.let { onClick ->
                val deleteLabel = stringResource(R.string.chat_message_delete)
                MessageActionButton(onClick = onClick, tag = "chat-message-delete", description = deleteLabel) {
                    Icon(BerryIcons.Trash, contentDescription = null, tint = MaterialTheme.berry.hint, modifier = Modifier.size(14.dp))
                }
            }
        }
        val infoButton: @Composable () -> Unit = {
            info?.let { onClick ->
                MessageActionButton(onClick = onClick, tag = "chat-message-info", description = detailsLabel) {
                    // web `InfoIcon`, 14px.
                    Icon(BerryIcons.Info, contentDescription = null, tint = MaterialTheme.berry.hint, modifier = Modifier.size(14.dp))
                }
            }
        }
        val time: @Composable () -> Unit = {
            if (timestamp != null) {
                // web: the time is 10px in the hint color on a user row (`ml-1`); an agent
                // response's row sets it in the reply caption instead (web `replyCaption`,
                // 12px regular tabular-nums) — the light's own face and size beside it.
                Text(
                    text = timestamp,
                    style = if (alignEnd) {
                        BerryTypography.caption.copy(fontSize = 10.sp, lineHeight = 10.sp, fontFeatureSettings = "tnum")
                    } else {
                        ReplyCaptionStyle
                    },
                    color = MaterialTheme.berry.hint,
                    modifier = Modifier
                        .padding(start = 4.dp)
                        .testTag("chat-message-time"),
                )
            }
        }
        if (alignEnd) {
            // A user message's row (right-aligned): the light of the reply it is waiting for
            // takes the left (web `PendingUserMessage`'s footer, `mr-auto px-1`), then
            // time/status, share, branch, fork/rewind, delete, resend, edit, copy.
            if (awaitingReply) {
                MessageThinkingLight(Modifier.testTag("chat-awaiting-reply"))
                Spacer(Modifier.weight(1f))
            }
            if (sendStatus != null) sendStatus() else time()
            shareButton()
            branchButton()
            historyActions()
            deleteButton()
            resendButton()
            editButton()
            copyButton()
        } else {
            // An agent response's row: the working light and the time it dates lead at the left,
            // where the reply's own text is; the operations — the fork options, branch, delete,
            // details, then the copy right beside the share that closes the row — hug the right
            // edge (web order among them). The time and the copy trade places in that move: the
            // light explains the reply, the time dates it, and the buttons are what the reader
            // does with it.
            if (thinking) MessageThinkingLight(Modifier.testTag("chat-response-thinking"))
            time()
            Spacer(Modifier.weight(1f))
            historyActions()
            branchButton()
            deleteButton()
            infoButton()
            copyButton()
            shareButton()
        }
    }
}

/** Preparation stays lazy but the click captures this revision immediately. */
@Composable
private fun rememberRunCopy(footer: ResponseFooter, revertAfterMs: Long): FullTextCopyState =
    rememberFullTextCopyOnClick(
        sourceKey = footer.copyKey,
        prefersExport = footer.requiresExport,
        readSource = { footer.copyText },
        revertAfterMs = revertAfterMs,
        exportChunks = footer::copyChunks,
    )

/** An agent response's row: its footer's copy, details and time, with [history] and [share] between. */
@Composable
internal fun ResponseActions(
    footer: ResponseFooter,
    onShowDetails: (VisibleChatBlock) -> Unit,
    modifier: Modifier = Modifier,
    history: (@Composable () -> Unit)? = null,
    share: (() -> Unit)? = null,
) {
    MessageActionsRow(
        modifier = modifier,
        footer = footer,
        history = history,
        share = share,
        info = footer.detailsBlock?.let { details -> { onShowDetails(details) } },
        timestamp = rememberMessageTimestamp(footer.timestamp),
    )
}

/** Which date fields a message timestamp shows (web `formatMessageTimestamp`). */
internal enum class MessageTimestampSkeleton(val skeleton: String) {
    /** Same calendar day: time only. */
    TIME("HHmm"),

    /** Same year: month, day and time. */
    MONTH_DAY("MMMdHHmm"),

    /** Older: the full date. */
    FULL("yMMMdHHmm"),
}

internal fun messageTimestampSkeleton(epochMs: Long, nowMs: Long, zone: ZoneId): MessageTimestampSkeleton {
    val date = Instant.ofEpochMilli(epochMs).atZone(zone).toLocalDate()
    val today = Instant.ofEpochMilli(nowMs).atZone(zone).toLocalDate()
    return when {
        date == today -> MessageTimestampSkeleton.TIME
        date.year == today.year -> MessageTimestampSkeleton.MONTH_DAY
        else -> MessageTimestampSkeleton.FULL
    }
}

/** Locale-ordered, always 24-hour (web uses `hourCycle: 'h23'`). */
@Composable
internal fun rememberMessageTimestamp(epochMs: Long): String {
    val locale = LocalConfiguration.current.locales[0]
    val skeleton = messageTimestampSkeleton(epochMs, System.currentTimeMillis(), ZoneId.systemDefault())
    return remember(epochMs, locale, skeleton) {
        val pattern = DateFormat.getBestDateTimePattern(locale, skeleton.skeleton)
        SimpleDateFormat(pattern, locale).format(Date(epochMs))
    }
}

/**
 * The details popup's sentences from the app's resource tables — the four
 * languages of the P6j chat strings. Web `MessageMetadata.tsx` writes these
 * labels in English; the app says them in the reader's language.
 */
@Composable
internal fun rememberMessageMetadataLabels(): MessageMetadataLabels = MessageMetadataLabels(
    duration = stringResource(R.string.chat_metadata_duration),
    model = stringResource(R.string.chat_metadata_model),
    models = stringResource(R.string.chat_metadata_models),
    modelTierSuffix = stringResource(R.string.chat_metadata_model_tier_suffix),
    tier = stringResource(R.string.chat_metadata_tier),
    messageTokens = stringResource(R.string.chat_metadata_message_tokens),
    turn = stringResource(R.string.chat_metadata_turn),
    turns = stringResource(R.string.chat_metadata_turns),
    roundTokens = stringResource(R.string.chat_metadata_round_tokens),
    cachedInput = stringResource(R.string.chat_metadata_cached_input),
    cost = stringResource(R.string.chat_metadata_cost),
    round = stringResource(R.string.chat_metadata_round),
    tokensPerSecond = stringResource(R.string.chat_metadata_tokens_per_second),
    agyTokens = stringResource(R.string.chat_metadata_agy_tokens),
    agyTokensBreakdown = stringResource(R.string.chat_metadata_agy_tokens_breakdown),
    agyInput = stringResource(R.string.chat_metadata_agy_input),
    agyOutput = stringResource(R.string.chat_metadata_agy_output),
    agyThinking = stringResource(R.string.chat_metadata_agy_thinking),
)

/**
 * Message details popup: one pre-formatted metadata line per row.
 */
@Composable
internal fun MessageMetadataDialog(
    labels: List<String>,
    onDismiss: () -> Unit,
) {
    BerryAlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.chat_message_details)) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                labels.forEach { label ->
                    Text(
                        label,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurface,
                    )
                }
            }
        },
        confirmButton = {
            BerryDialogDismissButton(stringResource(R.string.chat_message_details_close), onClick = onDismiss)
        },
    )
}
