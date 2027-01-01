package app.berry.protocol.wire

import kotlinx.serialization.Serializable

/**
 * What a prompt waiting in a session's queue is waiting for
 * (`QueuedPromptWaitSchema`, `shared/src/queuedWait.ts`) — the hub's own
 * account, carried by the session's detail and its list row, and said again
 * by `prompt-wait-changed` whenever it changes.
 *
 * All timestamps are hub-clock epoch milliseconds ([Long]). [reason] is kept
 * as a raw string like the other hub enums, so a reason a newer hub sends
 * never makes the session undecodable: interpret it through
 * [QueuedPromptWaitReasons] (`GeneratedContracts.kt`).
 */
@Serializable
data class PromptWait(
    /** One of [QueuedPromptWaitReasons.ALL]: what will end the wait. */
    val reason: String,
    /** When the oldest prompt of the queue arrived: the wait is at least this old. */
    val since: Long,
    /** When the agent's turn began, when anything says so. */
    val turnStartedAt: Long? = null,
    /** When the agent last produced something in that turn; null when nothing says. */
    val lastProgressAt: Long? = null,
    /** Times the hub handed a prompt over again because the agent did not take it. */
    val attempts: Int? = null,
    /** `machine_capacity`: turn slots in use on the session's machine. */
    val machineBusy: Int? = null,
    /** `machine_capacity`: turn slots the session's machine offers. */
    val machineCapacity: Int? = null,
)
