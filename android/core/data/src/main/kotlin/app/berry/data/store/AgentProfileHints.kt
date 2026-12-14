package app.berry.data.store

import app.berry.protocol.wire.AgentDirectoryCapabilities
import app.berry.protocol.wire.AgentProfile
import app.berry.protocol.wire.Session
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.transformLatest

private fun Session.allowsRemote() = agentState?.controlledByUser != true || metadata?.capabilities?.concurrentClients == true

/** Reject a late answer after session takeover, deactivation or a provider change. */
fun AgentProfile?.matchingCapabilities(session: Session?): AgentDirectoryCapabilities? {
    if (this == null || session == null || session.id != sessionId || (session.metadata?.flavor ?: "claude") != flavor) return null
    if (capabilities.active != session.active || capabilities.remote != session.allowsRemote()) return null
    return capabilities
}

/** Changes to messages, thinking progress or tools alone must not trigger another profile request. */
@OptIn(ExperimentalCoroutinesApi::class)
fun Flow<Session?>.agentProfileHints(
    sessionId: String,
    grant: Flow<Boolean> = flowOf(true),
    fetch: suspend (String) -> AgentProfile?,
): Flow<AgentProfile?> =
    combine(grant) { s, enabled ->
        if (!enabled || s == null || s.id != sessionId || !s.active) null else (s.metadata?.flavor ?: "claude") to s.allowsRemote()
    }.distinctUntilChanged().transformLatest { key ->
        emit(null)
        if (key == null) return@transformLatest
        val profile = try {
            fetch(key.first)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            null
        }
        if (profile?.sessionId == sessionId && profile.flavor == key.first && profile.capabilities.remote == key.second) emit(profile)
    }
