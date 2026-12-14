package app.berry.data.api

import app.berry.data.sse.NetworkRoute
import java.io.IOException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged

private data class DiscoveryKey(val generation: Long, val route: NetworkRoute?)

/** One paired Hub. No validation/metering gate: private LAN routes are valid.
 * null = monitor not initialized; a published null networkId = offline.
 * Never replay a command here; only refresh the two read-only surfaces.
 */
suspend fun collectCapabilityRecovery(
    foreground: StateFlow<Boolean>,
    generation: StateFlow<Long>,
    network: StateFlow<NetworkRoute?>,
    discover: suspend () -> Unit,
    refreshFeatures: suspend () -> Unit,
) {
    var first = true
    combine(foreground, generation, network) { active, version, route ->
        if (active && (route == null || route.networkId != null)) DiscoveryKey(version, route) else null
    }.distinctUntilChanged().collectLatest { key ->
        val immediate = first
        first = false
        if (key == null) return@collectLatest
        // Coalesce onAvailable + LinkProperties bursts, not cold start.
        if (!immediate) delay(250)
        fun current() = foreground.value && key.generation == generation.value && key.route == network.value
        for (backoff in listOf(0L, 1_000L, 5_000L)) {
            if (backoff > 0) delay(backoff)
            if (!current()) return@collectLatest
            try {
                discover()
                break
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                if (error is ApiError && error.status !in 502..504) break
                if (error !is IOException && error !is ApiError) break
            }
        }
        currentCoroutineContext().ensureActive()
        if (current()) {
            try { refreshFeatures() }
            catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) { /* optional; retry on the next connection edge */ }
        }
    }
}
