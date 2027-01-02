package app.berry.data.core

import app.berry.uniffi.BerryCoreNotification
import app.berry.uniffi.BerryCorePresenters
import app.berry.uniffi.BerryTimelineOp
import app.berry.uniffi.CoreStreamSource
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.async
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assume.assumeTrue

/**
 * Drives [CoreTimelineSession] against the real Rust W1-07 presenters over
 * UniFFI (`TimelineRenderModel` + stateful `TimelinePresenter`) when the host
 * native library is present; skips cleanly when it is not built.
 */
class CoreTimelineSessionTest {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    private class FakeStreamSource : CoreStreamSource {
        override val notifications = MutableSharedFlow<BerryCoreNotification>(extraBufferCapacity = 32)
        override val connectionStatus = MutableStateFlow("connected")
        var view: String? = null

        suspend fun awaitCollector() {
            notifications.subscriptionCount.first { it > 0 }
        }

        override suspend fun sessionViewJson(sessionId: String): String? = view
        override suspend fun syncFromSnapshotLightJson(sessionId: String): String = "{}"
        override suspend fun openSession(sessionId: String, afterEpoch: Long?, afterSeq: Long?): String = "{}"
        override suspend fun subscribeNamespace(namespace: String?) = Unit
        override suspend fun unsubscribeNamespace() = Unit
        override suspend fun reconnectNow() = Unit
        override suspend fun connectPersistent() = Unit
        override suspend fun closeSession(sessionId: String) = Unit
        override suspend fun setVisibility(visible: Boolean) = Unit
    }

    @Test
    fun timelinePresenterEmitsPatchesAndRowsForCoreNotifications() = runBlocking {
        val libDir = System.getProperty("jna.library.path").orEmpty()
        assumeTrue(
            "host libberry_client_uniffi is not built",
            File(libDir, System.mapLibraryName("berry_client_uniffi")).exists(),
        )
        val source = FakeStreamSource()
        source.view = """{"sessionId":"s1","epoch":1,"lastSeq":0,"messages":[],"streams":[]}"""
        val session = CoreTimelineSession("s1", source, BerryCorePresenters, scope)
        try {
            source.awaitCollector()
            val initial = withTimeout(5_000) { session.rowsJson.first { it != null } }
            assertTrue(initial!!.contains("[]") || initial.isNotEmpty())

            source.view = """{"sessionId":"s1","epoch":1,"lastSeq":1,"messages":[],"streams":[{"streamId":"st1","kind":"text","text":"Hi","revision":1}]}"""
            val changes = """[{"type":"stream_delta","sessionId":"s1","streamId":"st1","kind":"text","offset":2,"delta":"Hi","revision":1}]"""
            val patchFuture = async { session.patches.first() }
            source.notifications.emit(
                BerryCoreNotification(
                    kind = "event",
                    payloadJson = """{"type":"event","sessionId":"s1","event":{"type":"message.delta"},"changes":$changes}""",
                ),
            )
            val patch = withTimeout(5_000) { patchFuture.await() }
            assertEquals("s1", patch.sessionId)
            assertTrue(patch.ops.any { it is BerryTimelineOp.Reset }, "first patch resets: ${patch.ops}")
            val rows = withTimeout(5_000) { session.rowsJson.first { it?.contains("stream:st1") == true } }
            assertTrue(rows!!.contains("Hi"), rows)
        } finally {
            session.close()
        }
    }
}
