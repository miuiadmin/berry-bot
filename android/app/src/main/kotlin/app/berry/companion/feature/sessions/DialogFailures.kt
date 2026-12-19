package app.berry.companion.feature.sessions

import android.content.Context
import androidx.compose.runtime.Composable
import androidx.compose.ui.platform.LocalContext
import app.berry.companion.R
import app.berry.data.api.ApiError
import app.berry.data.api.isLiveAttachedJobRefusal
import app.berry.protocol.wire.objOrNull
import app.berry.protocol.wire.stringOrNull
import java.io.IOException
import kotlinx.serialization.json.Json

/**
 * What to say of a request the hub refused (web `apiErrorMessage`): the hub's
 * own sentence from `{error}`, rather than the envelope the client wraps an
 * answer in; else the body's `code`; else [fallback]. Of a request that never
 * became the hub's to answer — not an [ApiError] — whatever the line said of
 * it, else [fallback].
 */
fun apiErrorMessage(error: Exception, fallback: String): String {
    if (error !is ApiError) return error.message?.trim()?.takeIf { it.isNotEmpty() } ?: fallback
    val hubSentence = error.body?.let { body ->
        try {
            Json.parseToJsonElement(body).objOrNull?.get("error").stringOrNull?.trim()?.takeIf { it.isNotEmpty() }
        } catch (_: Exception) {
            null
        }
    }
    return hubSentence ?: error.code?.trim()?.takeIf { it.isNotEmpty() } ?: fallback
}

/**
 * What a dialog that asked for something knows of its refusal (web
 * `ConfirmDialog` + `DeleteSessionDialog` + `deleteSessionError.ts`).
 */
sealed interface DialogRefusal {
    /** `DELETE` answered 409 because the session is still active (archive it first). */
    data object SessionActive : DialogRefusal

    /** `DELETE` answered 409 `attached_job_running` naming the job still reporting (`dialog.delete.liveMeter`). */
    data class LiveJob(val jobLabel: String) : DialogRefusal

    /** `DELETE` answered 409 because a running attached job outlives the session (`dialog.delete.attachedJobConflict`). */
    data object AttachedJobConflict : DialogRefusal

    /**
     * `DELETE` answered 409 `codex_resume_pending`: the Codex resume fence is
     * unconfirmed, so archiving confirms termination before a delete
     * (`dialog.delete.codexResumePending`). Not `SessionActive`: the session is
     * not necessarily active.
     */
    data object CodexResumePending : DialogRefusal

    /** The request never got an answer (web `hubNeverAnswered`): there is nothing of the hub's to read. */
    data object HubUnreachable : DialogRefusal

    /**
     * The hub refused to move the session onto a model it cannot use where
     * the session runs (`model_unavailable`): [reasonCode] is the hub's code
     * of why (`machine-offline`, …), null when it gave none. The page says
     * the reason in its own words (web `modelSwitchRefusalMessage`), not the
     * hub's sentence.
     */
    data class ModelUnavailable(val reasonCode: String?) : DialogRefusal

    /** What is known of the refusal: the hub's sentence, or the line's; empty when neither has one. */
    data class Said(val message: String) : DialogRefusal

    /** Localized DSH historical fork refusal (`dsh_history_unverifiable` / `dsh_no_completed_turn` / `dsh_runner_upgrade_required`). */
    data class DshForkUnavailable(val reasonCode: String) : DialogRefusal
}

private fun apiBodyCode(error: Exception): String? =
    (error as? ApiError)?.let { apiError ->
        apiError.code?.takeIf { it.isNotBlank() } ?: apiError.body?.let { body ->
            try {
                Json.parseToJsonElement(body).objOrNull?.get("code").stringOrNull?.trim()?.takeIf { it.isNotEmpty() }
            } catch (_: Exception) {
                null
            }
        }
    }

/** True when a fork-preview failure is transient (transport error or 503 runner timeout) and can be retried. */
fun isRetryableForkFailure(error: Exception): Boolean {
    if (error !is ApiError) return true
    val code = apiBodyCode(error)
    return error.status == 503 || code == "engine_unresponsive" || code == "rpc_target_missing"
}

/** Of any request but a delete's or fork/rewind 503s. */
fun dialogRefusal(error: Exception): DialogRefusal {
    if (error is IOException) return DialogRefusal.HubUnreachable
    val message = apiErrorMessage(error, "")
    val bodyCode = apiBodyCode(error)
    return when {
        bodyCode == "dsh_history_unverifiable" || message == "Stored Berry Bot history does not have a verifiable DSH turn shape" ->
            DialogRefusal.DshForkUnavailable("dsh_history_unverifiable")
        bodyCode == "dsh_no_completed_turn" || message == "No completed DSH turn before the selected Berry Bot user message" ->
            DialogRefusal.DshForkUnavailable("dsh_no_completed_turn")
        bodyCode == "dsh_runner_upgrade_required" ->
            DialogRefusal.DshForkUnavailable("dsh_runner_upgrade_required")
        else -> DialogRefusal.Said(message)
    }
}

/**
 * Fork / rewind refusal mapping: keeps generic 503 errors untouched for non-fork
 * callers while mapping `503` / `engine_unresponsive` / `rpc_target_missing` on
 * fork & rewind flows to the localized runner-unresponsive message.
 */
fun forkDialogRefusal(error: Exception): DialogRefusal {
    if (error is IOException) return DialogRefusal.HubUnreachable
    val bodyCode = apiBodyCode(error)
    if (bodyCode == "engine_unresponsive" || bodyCode == "rpc_target_missing" || (error as? ApiError)?.status == 503) {
        return DialogRefusal.DshForkUnavailable("engine_unresponsive")
    }
    return dialogRefusal(error)
}

/** The hub's code of a refused model switch: `POST /sessions/:id/model` answers 409 with it and a `reasonCode`. */
private const val MODEL_UNAVAILABLE_CODE = "model_unavailable"

/**
 * Of a model switch the hub refused because the model cannot be used where
 * the session runs — `model_unavailable` (web `modelSwitchRefusalMessage`'s
 * first test): the hub's reason code, for the page to put in words. Null for
 * any other failure, and for a request that never became the hub's to answer.
 */
fun modelUnavailableRefusal(error: Exception): DialogRefusal.ModelUnavailable? {
    if (error !is ApiError || error.code != MODEL_UNAVAILABLE_CODE) return null
    val reasonCode = error.body?.let { body ->
        try {
            Json.parseToJsonElement(body).objOrNull?.get("reasonCode").stringOrNull
        } catch (_: Exception) {
            null
        }
    }
    return DialogRefusal.ModelUnavailable(reasonCode)
}

/**
 * Of a change to the session's settings the hub refused: [dialogRefusal],
 * except that a refused model switch is known by the hub's reason code, to be
 * said in the page's words.
 */
fun configChangeRefusal(error: Exception): DialogRefusal =
    modelUnavailableRefusal(error) ?: dialogRefusal(error)

/**
 * Of a delete the hub refused (`DELETE /sessions/:id`, or the erase of a job
 * record on the way to it): classifies by the body's explicit `code`, not by
 * status alone.
 *
 * - `attached_job_running` / `attached_job_live` (with optional `job.label`) →
 *   [DialogRefusal.LiveJob] / [DialogRefusal.AttachedJobConflict];
 * - `session_active` → [DialogRefusal.SessionActive];
 * - `codex_resume_pending` → [DialogRefusal.CodexResumePending];
 * - any other 409 code (or none) → [DialogRefusal.Said] carrying the hub's own
 *   `error` sentence (falling back to its code), so an unknown conflict is
 *   never misreported as "session still active — archive first".
 */
fun deleteRefusal(error: Exception): DialogRefusal {
    if (error is IOException) return DialogRefusal.HubUnreachable
    if (error is ApiError && error.status == 409) {
        val parsed = error.body?.let { body ->
            try {
                Json.parseToJsonElement(body).objOrNull
            } catch (_: Exception) {
                null
            }
        }
        if (isLiveAttachedJobRefusal(error)) {
            val label = parsed?.get("job")?.objOrNull?.get("label").stringOrNull?.trim()?.takeIf { it.isNotEmpty() }
            return if (label != null) DialogRefusal.LiveJob(label) else DialogRefusal.AttachedJobConflict
        }
        val hubSentence = parsed?.get("error").stringOrNull?.trim().orEmpty()
        if (hubSentence.contains("attached job", ignoreCase = true)) {
            return DialogRefusal.AttachedJobConflict
        }
        val code = error.machineCode
        return when (code) {
            "session_active" -> DialogRefusal.SessionActive
            "codex_resume_pending" -> DialogRefusal.CodexResumePending
            else -> DialogRefusal.Said(hubSentence.ifEmpty { code.orEmpty() })
        }
    }
    return dialogRefusal(error)
}

/** The refusal in the page's words. */
@Composable
fun DialogRefusal.words(fallback: Int = R.string.dialog_error_default): String = words(LocalContext.current, fallback)

/**
 * The refusal in the page's words, for what is not composed (the body of a
 * toast); [fallback] is what is said when there is nothing of the hub's to
 * read (the web hands each caller's own sentence to `requestFailureMessage`).
 */
fun DialogRefusal.words(context: Context, fallback: Int = R.string.dialog_error_default): String = when (this) {
    DialogRefusal.SessionActive -> context.getString(R.string.sessions_error_delete_active)
    is DialogRefusal.LiveJob -> context.getString(R.string.sessions_delete_live_meter, jobLabel)
    DialogRefusal.AttachedJobConflict -> context.getString(R.string.sessions_delete_conflict)
    DialogRefusal.CodexResumePending -> context.getString(R.string.sessions_delete_codex_resume_pending)
    DialogRefusal.HubUnreachable -> context.getString(R.string.request_unreachable)
    is DialogRefusal.ModelUnavailable -> modelUnavailableReason(context, reasonCode)
    is DialogRefusal.DshForkUnavailable -> when (reasonCode) {
        "dsh_history_unverifiable" -> context.getString(R.string.fork_preview_error_dsh_history_unverifiable)
        "dsh_no_completed_turn" -> context.getString(R.string.fork_preview_error_dsh_no_completed_turn)
        "dsh_runner_upgrade_required" -> context.getString(R.string.fork_preview_error_dsh_runner_upgrade_required)
        "engine_unresponsive" -> context.getString(R.string.fork_preview_error_runner_unresponsive)
        else -> context.getString(fallback)
    }
    is DialogRefusal.Said -> message.ifEmpty { context.getString(fallback) }
}
