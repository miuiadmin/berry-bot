package app.berry.companion.feature.chat.composer

/**
 * Per-session composer draft persistence (B-M3a). Production backing is a
 * Preferences DataStore ([app.berry.companion.di.DataStoreChatDrafts], keys
 * scoped by hub); tests use an in-memory map.
 */
interface ChatDrafts {
    /** The saved draft, or null when none. */
    suspend fun load(sessionId: String): String?

    /** Persist [text]; blank clears the key. */
    suspend fun save(sessionId: String, text: String)

    suspend fun clear(sessionId: String)

    /** Only after the send has its own durable outbox entry. Never for ordinary draft edits. */
    suspend fun afterOutboxCommit(sessionId: String, clearDraft: Boolean) {
        if (clearDraft) clear(sessionId)
    }

    /** Resume/reopen returned a different id: carry the draft across. */
    suspend fun move(fromSessionId: String, toSessionId: String)

    /** Append once, atomically persisting both the draft and the handoff receipt. */
    suspend fun appendSharedText(sessionId: String, requestId: String, currentText: String, text: String): String
}

fun appendSharedText(current: String, shared: String): String = when {
    shared.isBlank() -> current
    current.isBlank() -> shared
    else -> "${current.trimEnd()}\n$shared"
}
