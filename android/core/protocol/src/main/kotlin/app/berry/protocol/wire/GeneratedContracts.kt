// GENERATED FILE — do not edit by hand.
// Source: shared/src/deliveryVerify.ts (DELIVERY_VERDICTS), shared/src/sessionTasks.ts (limits and error codes), shared/src/queuedWait.ts.
// Regenerate with `bun run gen:contracts`; CI runs `bun run gen:contracts:check` so a missing case fails the build instead
// of falling through to a sentence about something else.
package app.berry.protocol.wire

/** The delivery verdicts of `shared/src/deliveryVerify.ts` (`DELIVERY_VERDICTS`). */
object DeliveryVerdicts {
    const val INVOKED = "invoked"
    const val HELD = "held"
    const val ABSENT = "absent"
    const val LOST = "lost"
    const val UNKNOWN = "unknown"

    /** Every verdict, in protocol order: the one list a `when` must cover. */
    val ALL: List<String> = listOf("invoked", "held", "absent", "lost", "unknown")
}

/** The task error codes of `shared/src/sessionTasks.ts` (`SessionTaskErrorCodeSchema`). */
object SessionTaskErrorCodes {
    const val MACHINE_OFFLINE = "machine_offline"
    const val SESSION_UNAVAILABLE = "session_unavailable"
    const val SESSION_ARCHIVED = "session_archived"
    const val SESSION_STOPPED = "session_stopped"
    const val PROMPT_INDETERMINATE = "prompt_indeterminate"
    const val PROMPT_NOT_TAKEN = "prompt_not_taken"
    const val SEND_FAILED = "send_failed"

    val ALL: List<String> = listOf("machine_offline", "session_unavailable", "session_archived", "session_stopped", "prompt_indeterminate", "prompt_not_taken", "send_failed")
}

/** Why a task is waiting (SESSION_TASK_WAITING_REASONS) — a new reason must be named here, not fall into an else. */
object SessionTaskWaitingReasons {
    const val PROMPT_NOT_TAKEN = "prompt_not_taken"
    const val CANCEL_UNCONFIRMED = "cancel_unconfirmed"
    const val DELIVERY_UNRESOLVED = "delivery_unresolved"

    val ALL: List<String> = listOf("prompt_not_taken", "cancel_unconfirmed", "delivery_unresolved")
}

/** What a prompt in the queue is waiting for (QUEUED_PROMPT_WAIT_REASONS) — a new reason must be named here, not fall into an else. */
object QueuedPromptWaitReasons {
    const val AGENT_TURN = "agent_turn"
    const val AWAITING_USER = "awaiting_user"
    const val AGENT_STARTING = "agent_starting"
    const val AGENT_OFFLINE = "agent_offline"
    const val SESSION_ARCHIVED = "session_archived"
    const val DISPATCHING = "dispatching"
    const val MACHINE_CAPACITY = "machine_capacity"

    val ALL: List<String> = listOf("agent_turn", "awaiting_user", "agent_starting", "agent_offline", "session_archived", "dispatching", "machine_capacity")
}

/** The task limits of `shared/src/sessionTasks.ts` — the hub enforces these; the client must offer the same bounds. */
object SessionTaskLimits {
    const val MIN_INTERVAL_MS: Int = 60_000
    const val MAX_INTERVAL_MS: Long = 2_592_000_000
    const val MAX_ITEMS: Int = 50
    const val MAX_TEXT_LENGTH: Int = 20_000
    const val MAX_RUNS: Int = 10_000
    const val MAX_START_OFFSET_MS: Long = 31_622_400_000
    const val START_GRACE_MS: Int = 60_000
    const val MAX_ACTIVE_PER_SESSION: Int = 20
    const val RUN_PREVIEW_LENGTH: Int = 120
}
