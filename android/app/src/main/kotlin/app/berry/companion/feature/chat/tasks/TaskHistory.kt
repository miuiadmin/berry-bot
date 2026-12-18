package app.berry.companion.feature.chat.tasks

import app.berry.protocol.wire.SessionTaskErrorCodes
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.berry.companion.R
import app.berry.companion.feature.chat.TaskTextButton
import app.berry.companion.feature.chat.composer.ScheduleSend
import app.berry.companion.ui.components.Text
import app.berry.companion.ui.theme.BerryTypography
import app.berry.companion.ui.theme.berryTokens
import app.berry.data.store.TaskHistory
import app.berry.protocol.wire.SessionTask
import app.berry.protocol.wire.SessionTaskRun

/** Where the clock panel's History reads (web `tasks.history`): the runs of the session's tasks. */
fun interface TaskHistorySource {
    /** Asks for the newest runs; [TaskHistory.Unsupported] when the hub has no such route. */
    suspend fun load(): TaskHistory
}

/** The reasons of a failed run that the hub words itself (web `TASK_ERROR_CODES`): the generated protocol list. */
internal val TASK_RUN_FAILURES: Set<String> = SessionTaskErrorCodes.ALL.toSet()

/** A run whose cancel no CLI confirmed yet says so, and only such a run (web `isTaskRunCancelUnconfirmed`). */
internal fun isCancelUnconfirmed(run: SessionTaskRun): Boolean = run.detail == "cancel_unconfirmed"

/** `队列 第 3 条` for a queue's run, the kind for a repeat task's (web `taskRunLabel`). */
internal fun runLabel(run: SessionTaskRun, queue: String, repeat: String, numbered: (n: Int) -> String): String {
    val n = run.runNumber
    return when {
        n != null && run.taskKind == SessionTask.KIND_QUEUE -> numbered(n)
        run.taskKind == SessionTask.KIND_QUEUE -> queue
        else -> repeat
    }
}

/** The words a run's outcome is said in (the web's `tasks.run.*`), as the caller has them in its language. */
internal class RunWords(
    val sentWaiting: String,
    /** The web's `tasks.run.takenAt` with the time already formatted. */
    val takenAt: (time: String) -> String,
    val skipped: String,
    /** `tasks.run.failedWith` with the reason, or `tasks.run.failed` for a failure the hub does not word itself. */
    val failed: (reason: String?) -> String,
    val cancelled: String,
    /** The sentence for one of [TASK_RUN_FAILURES], or null for any other code. */
    val reason: (code: String) -> String?,
)

/** One line of what became of a run. The web's `warning` tone is the app's foreground colour here (its `--app-warning-text` is undefined). */
internal data class RunLine(val text: String, val warning: Boolean)

/** What became of one run: sent (and taken or waiting), skipped, failed or cancelled, and why (web `taskRunOutcome`). Null for an outcome not known. */
internal fun runLine(run: SessionTaskRun, words: RunWords, time: (at: Long) -> String): RunLine? = when (run.outcome) {
    "sent" -> {
        val taken = run.takenAt
        if (taken != null) RunLine(words.takenAt(time(taken)), warning = false) else RunLine(words.sentWaiting, warning = false)
    }
    "skipped" -> RunLine(words.skipped, warning = false)
    "failed" -> RunLine(words.failed(run.detail?.takeIf { it in TASK_RUN_FAILURES }?.let(words.reason)), warning = true)
    "cancelled" -> RunLine(words.cancelled, warning = false)
    else -> null
}

/** The web's list item's text (`li` has no size of its own): 16/24 in the foreground colour. */
private val runTextStyle: TextStyle = BerryTypography.wholeLines(TextStyle(fontSize = 16.sp, lineHeight = 24.sp))

/**
 * The runs of the session's tasks in place of the clock panel's forms (web `ScheduleTaskHistoryView` and
 * `SessionTaskHistory`): every prompt a task sent, every slot it skipped and every run that could not
 * go out, the newest first — finished tasks are gone from the pending panel, their runs stay readable
 * here. Asked for while shown; a failed load is not a state the user is left in; a hub without the
 * route hands the panel back to the forms at once.
 */
@Composable
internal fun TaskHistoryView(
    source: TaskHistorySource,
    onUnsupported: () -> Unit,
    modifier: Modifier = Modifier,
    /**
     * An invalidation signal: whenever this value changes, the runs are
     * asked for again while the panel is open (web: React Query refetches
     * the `sessionTasks` history when `session-tasks-changed` lands; the
     * store's answer here is its `historyStale` generation for this session,
     * which a ViewModel surface can hand down). Null keeps the
     * load-while-shown behaviour unchanged.
     */
    invalidateOn: Any? = null,
) {
    val tokens = MaterialTheme.berryTokens
    // Not keyed on `source`: the chat builds its bridge anew on every recomposition, and the source is always this session's.
    var answer by remember { mutableStateOf<TaskHistory?>(null) }
    var again by remember { mutableIntStateOf(0) }
    LaunchedEffect(again, invalidateOn) { answer = source.load() }
    var handed by remember { mutableStateOf(false) }
    LaunchedEffect(answer) {
        // Once: the effect's first run can already read the answer the load above has just written.
        if (!handed && answer is TaskHistory.Unsupported) {
            handed = true
            onUnsupported()
        }
    }
    // Web: `max-h-64 overflow-y-auto px-3 pb-3`.
    Column(
        Modifier
            .heightIn(max = 256.dp)
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 12.dp)
            .padding(bottom = 12.dp)
            .testTag("task-history"),
    ) {
        when (val got = answer) {
            // Loading: `加载中…` in the hint colour.
            null -> Text(stringResource(R.string.app_loading), style = taskLineStyle, color = tokens.hint, modifier = Modifier.testTag("task-history-loading"))
            TaskHistory.Unsupported -> Unit
            is TaskHistory.Failed -> Row(
                // Web: `mb-1 flex items-center gap-2`.
                Modifier.padding(bottom = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(stringResource(R.string.tasks_history_failed), style = taskLineStyle, color = tokens.fg, modifier = Modifier.testTag("task-history-failed"))
                TaskTextButton(stringResource(R.string.tasks_retry), Color.Transparent, tokens.link, onClick = { answer = null; again++ }, tag = "task-history-retry")
            }
            is TaskHistory.Runs -> if (got.runs.isEmpty()) {
                Text(stringResource(R.string.tasks_history_empty), style = taskLineStyle, color = tokens.hint, modifier = Modifier.testTag("task-history-empty"))
            } else {
                // Web: `flex flex-col gap-1.5`.
                Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    for (run in got.runs) TaskRunCard(run)
                }
            }
        }
    }
}

/** One run (web: `flex flex-col gap-0.5 rounded-lg bg-secondary-bg px-3 py-2 shadow-sm`): when and which, its prompt, what became of it. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun TaskRunCard(run: SessionTaskRun) {
    val tokens = MaterialTheme.berryTokens
    val context = LocalContext.current
    val label = runLabel(
        run,
        queue = stringResource(R.string.tasks_kind_queue),
        repeat = stringResource(R.string.tasks_kind_repeat),
        numbered = { n -> context.getString(R.string.tasks_run_numbered, context.getString(R.string.tasks_kind_queue), n) },
    )
    val line = runLine(
        run,
        RunWords(
            sentWaiting = stringResource(R.string.tasks_run_sent_waiting),
            takenAt = { time -> context.getString(R.string.tasks_run_taken_at, time) },
            skipped = stringResource(R.string.tasks_run_skipped),
            failed = { reason -> if (reason != null) context.getString(R.string.tasks_run_failed_with, reason) else context.getString(R.string.tasks_run_outcome_failed) },
            cancelled = stringResource(R.string.tasks_run_cancelled),
            reason = { code ->
                // Every code the protocol defines has its own sentence here (the old list of six made
                // `session_stopped` read as a generic failure).
                when (code) {
                    SessionTaskErrorCodes.MACHINE_OFFLINE -> context.getString(R.string.tasks_run_failed_reason_machine_offline)
                    SessionTaskErrorCodes.SESSION_UNAVAILABLE -> context.getString(R.string.tasks_run_failed_reason_session_unavailable)
                    SessionTaskErrorCodes.SESSION_ARCHIVED -> context.getString(R.string.tasks_run_failed_reason_session_archived)
                    SessionTaskErrorCodes.SESSION_STOPPED -> context.getString(R.string.tasks_run_failed_reason_session_stopped)
                    SessionTaskErrorCodes.PROMPT_INDETERMINATE -> context.getString(R.string.tasks_run_failed_reason_prompt_indeterminate)
                    SessionTaskErrorCodes.PROMPT_NOT_TAKEN -> context.getString(R.string.tasks_run_failed_reason_prompt_not_taken)
                    SessionTaskErrorCodes.SEND_FAILED -> context.getString(R.string.tasks_run_failed_reason_send_failed)
                    else -> null
                }
            },
        ),
        time = { at -> ScheduleSend.formatScheduledTime(at) },
    )
    val unconfirmed = isCancelUnconfirmed(run)
    Column(
        Modifier
            .fillMaxWidth()
            .shadow(1.dp, RoundedCornerShape(8.dp), clip = false, ambientColor = Color.Black.copy(alpha = 0.10f), spotColor = Color.Black.copy(alpha = 0.10f))
            .clip(RoundedCornerShape(8.dp))
            .background(tokens.secondaryBg)
            .testTag("task-run")
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        // Web: `flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-hint`: the time, then the task it was for.
        FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(ScheduleSend.formatScheduledTime(run.recordedAt), style = taskLineStyle, color = tokens.hint, modifier = Modifier.testTag("task-run-time"))
            Text(label, style = taskLineStyle, color = tokens.hint, modifier = Modifier.testTag("task-run-label"))
        }
        // Web: `line-clamp-2 whitespace-pre-wrap break-words`.
        val preview = run.preview
        if (preview != null) {
            Text(preview, style = runTextStyle, color = tokens.fg, maxLines = 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.testTag("task-run-preview"))
        }
        if (line != null) {
            Text(line.text, style = taskLineStyle, color = if (line.warning) tokens.fg else tokens.hint, modifier = Modifier.testTag("task-run-outcome"))
        }
        if (unconfirmed) {
            // The hub asks the CLI again; once the cancel is confirmed this note goes with the next load.
            Text(stringResource(R.string.tasks_cancel_unconfirmed), style = taskLineStyle, color = tokens.fg, modifier = Modifier.testTag("task-run-unconfirmed"))
        }
    }
}
