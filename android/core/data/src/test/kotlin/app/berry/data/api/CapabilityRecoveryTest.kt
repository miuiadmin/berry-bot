package app.berry.data.api

import app.berry.data.sse.NetworkRoute
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

@OptIn(ExperimentalCoroutinesApi::class)
class CapabilityRecoveryTest {
    private val active = MutableStateFlow(true)
    private val generation = MutableStateFlow(0L)
    private val route = MutableStateFlow<NetworkRoute?>(NetworkRoute(1))

    @Test fun `cold start is immediate and a network return restarts after exhausted retries`() = runTest {
        var calls = 0
        var rules = 0
        backgroundScope.launch {
            collectCapabilityRecovery(active, generation, route, {
                calls++
                if (calls <= 3) throw IOException()
            }, { rules++ })
        }
        runCurrent()
        assertEquals(1, calls)
        advanceTimeBy(60_000)
        assertEquals(3, calls)
        route.value = NetworkRoute(null)
        advanceTimeBy(60_000)
        assertEquals(3, calls)
        route.value = NetworkRoute(2)
        advanceTimeBy(100)
        route.value = NetworkRoute(2, "wlan0")
        advanceTimeBy(300)
        assertEquals(4, calls)
        assertEquals(2, rules)
    }

    @Test fun `background cancels active discovery and multiple hidden switches produce one refresh`() = runTest {
        var started = 0
        var cancelled = 0
        var published = 0
        backgroundScope.launch {
            collectCapabilityRecovery(active, generation, route, {
                if (++started == 1) try { awaitCancellation() } finally { cancelled++ }
            }, { published++ })
        }
        runCurrent()
        active.value = false
        runCurrent()
        assertEquals(1, cancelled)
        repeat(6) { generation.value++; route.value = NetworkRoute(it.toLong()); advanceTimeBy(1000) }
        assertEquals(0, published)
        active.value = true
        advanceTimeBy(300)
        assertEquals(2, started)
        assertEquals(1, published)
        generation.value++
        advanceTimeBy(300)
        assertEquals(2, published)
    }
}
