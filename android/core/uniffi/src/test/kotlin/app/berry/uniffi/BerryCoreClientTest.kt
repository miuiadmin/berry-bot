package app.berry.uniffi

import java.io.File
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.Assume.assumeNoException
import org.junit.Before
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import uniffi.berry_client_uniffi.ClientFfiException
import uniffi.berry_client_uniffi.apiVersion
import uniffi.berry_client_uniffi.coreVersion
import uniffi.berry_client_uniffi.mergeReadStateJson
import uniffi.berry_client_uniffi.protocolVersion
import uniffi.berry_client_uniffi.sortSessionsJson

/**
 * JVM tests for the `:core:uniffi` wrapper. They drive the real Rust core
 * through JNA and therefore need the host build of `libberry_client_uniffi`
 * (`cargo build -p berry-client-uniffi --lib`) on `jna.library.path`
 * (Gradle property `berryUniffiHostLibDir`, default `rust/target/debug`).
 * Without it the tests skip instead of failing on machines without Rust.
 */
class BerryCoreClientTest {
    private fun offlineConfig(): BerryCoreConfig = BerryCoreConfig(
        httpUrl = "http://127.0.0.1:1",
        wsUrl = "ws://127.0.0.1:1/ws/v1/client",
        clientToken = "test-token",
        clientVersion = "test-1.0",
    )

    @Before
    fun requireNativeLib() {
        try {
            BerryCoreClient.create(offlineConfig()).close()
        } catch (error: Throwable) {
            assumeNoException("native libberry_client_uniffi is not loadable on this machine", error)
        }
    }

    private fun sampleEventJson(
        session: String,
        eventId: String,
        seq: Long,
        delta: String,
        offset: Int = 0,
    ): String =
        """
        {
          "schemaVersion": 1,
          "eventId": "$eventId",
          "sessionId": "$session",
          "epoch": 1,
          "seq": $seq,
          "timestamp": ${100 + seq},
          "source": {"kind": "agent", "agent": "claude"},
          "channel": "transcript",
          "payload": {
            "type": "message.delta",
            "stream": {"streamId": "st1", "kind": "text"},
            "offset": $offset,
            "delta": "$delta"
          }
        }
        """.trimIndent()

    @Test
    fun memoryClientAppliesEventsAndReportsSnapshot() = runBlocking {
        val client = BerryCoreClient.create(offlineConfig())
        try {
            val changes = client.applyEventJson(sampleEventJson("s1", "evt_1", 1, "hi"))
            assertTrue(changes.startsWith("[") && changes != "[]", "changes: $changes")

            val snapshot = client.snapshotJson()
            assertTrue(snapshot.contains("\"sessionId\":\"s1\""), snapshot)

            val view = client.sessionViewJson("s1")
            assertNotNull(view)
            assertTrue(view.contains("\"sessionId\":\"s1\""), view)
            assertNull(client.sessionViewJson("missing"))
        } finally {
            client.close()
        }
    }

    @Test
    fun openWithSqlitePersistsStateAndOutboxAttachmentsAcrossRestart() = runBlocking {
        val db = File.createTempFile("berry-uniffi-test-", ".sqlite3")
        db.delete()
        val dbPath = db.absolutePath
        try {
            BerryCoreClient.open(offlineConfig(), dbPath).use { client ->
                client.applyEventJson(sampleEventJson("s1", "evt_1", 1, "hi"))
                client.savePersistedState()

                val attachments =
                    """[{"fileId":"file_1","filename":"a.txt","mime":"text/plain","size":3}]"""
                var failed = false
                try {
                    client.sendPromptWith(
                        sessionId = "s1",
                        prompt = "hello",
                        clientMessageId = "cm_1",
                        commandId = "cmd_1",
                        attachmentsJson = attachments,
                    )
                } catch (_: ClientFfiException) {
                    failed = true
                }
                assertTrue(failed, "offline hub must fail the prompt")
                val outbox = client.outboxJson()
                assertTrue(outbox.contains("\"fileId\":\"file_1\""), outbox)
                assertTrue(outbox.contains("\"commandId\":\"cmd_1\""), outbox)
            }

            BerryCoreClient.open(offlineConfig(), dbPath).use { reopened ->
                val outbox = reopened.outboxJson()
                assertTrue(outbox.contains("\"fileId\":\"file_1\""), "outbox survives restart: $outbox")
                assertTrue(reopened.loadPersistedState(), "persisted state exists")
                assertTrue(reopened.snapshotJson().contains("\"sessionId\":\"s1\""))
                assertTrue(reopened.removeOutboxEntry("cm_1"))
                assertEquals("[]", reopened.outboxJson())
            }

            BerryCoreClient.open(offlineConfig(), dbPath).use { again ->
                assertEquals("[]", again.outboxJson(), "removed outbox entry stays removed")
            }
        } finally {
            for (suffix in listOf("", "-wal", "-shm")) {
                File(dbPath + suffix).delete()
            }
        }
    }

    @Test
    fun notificationsReachTheFlow() = runBlocking {
        val client = BerryCoreClient.create(offlineConfig())
        try {
            val received = mutableListOf<BerryCoreNotification>()
            val job = launch {
                received += client.notifications.first()
            }
            // Give the collector a chance to subscribe before the event fires.
            kotlinx.coroutines.delay(100)
            client.applyEventJson(sampleEventJson("s1", "evt_1", 1, "hi"))
            kotlinx.coroutines.withTimeout(5_000) { job.join() }
            assertEquals("state_changes", received.first().kind)
        } finally {
            client.close()
        }
    }

    @Test
    fun domainHelpersAndVersionsAreReachable() {
        assertTrue(protocolVersion() >= 1u)
        assertTrue(apiVersion() >= 1u)
        assertTrue(coreVersion().isNotEmpty())

        val rows = """[{"id":"old","createdAt":100},{"id":"new","createdAt":500}]"""
        val sorted = sortSessionsJson(rows, "created", false)
        assertTrue(sorted.indexOf("\"new\"") < sorted.indexOf("\"old\""), sorted)

        val merged = mergeReadStateJson(null, "{}")
        assertTrue(merged.contains("readRevision"), merged)
    }

    @Test
    fun terminalRequiresAReadyTerminalForWrite() = runBlocking {
        val terminal = BerryCoreTerminal.create(offlineConfig().terminalConfig("s1"))
        try {
            assertNull(terminal.terminalId())
            assertTrue(!terminal.isConnected())
            var error: Throwable? = null
            try {
                terminal.write("ls\n")
            } catch (t: Throwable) {
                error = t
            }
            assertNotNull(error, "write without a terminal must fail")
            assertTrue(error!!.message.orEmpty().contains("not connected"), "got: ${error!!.message}")
        } finally {
            terminal.close()
        }
    }

    @Test
    fun configDerivesWebSocketUrls() {
        val config = BerryCoreConfig.fromHub("berry.ucyy.cn/", "tok")
        assertEquals("https://berry.ucyy.cn", config.httpUrl)
        assertEquals("wss://berry.ucyy.cn/ws/v1/client", config.wsUrl)
        assertEquals("wss://berry.ucyy.cn/ws/v1/terminal", config.terminalConfig("s1").wsUrl)
    }

    @Test
    fun presentersExposeTheKernelAndNativeViewModels() = runBlocking {
        assertEquals(1u, BerryCorePresenters.contractVersion())
        val view = """{"sessionId":"s1"}"""

        val timeline = BerryCorePresenters.timelineModelJson(view, 10u)
        assertTrue(timeline.contains("\"sessionId\":\"s1\""), timeline)

        val interaction = BerryCorePresenters.interactionJson(view)
        assertTrue(interaction.contains("\"pendingQuestions\":0"), interaction)

        val turn = BerryCorePresenters.turnViewJson(view, 5_000L)
        assertTrue(turn.contains("\"state\":\"idle\""), turn)

        val rows = """[{"id":"a","title":"Deploy fix","active":true,"contentRevision":10}]"""
        val sidebar = BerryCorePresenters.sidebarJson(rows, """{"searchQuery":"deploy"}""")
        assertTrue(sidebar.contains("\"id\":\"a\""), sidebar)

        val route = BerryCorePresenters.pushRouteJson("berry://session/abc?requestId=r2")
        assertTrue(route.contains("\"sessionId\":\"abc\""), route)
        assertTrue(route.contains("\"requestId\":\"r2\""), route)

        var failed = false
        try {
            BerryCorePresenters.timelineModelJson("not-json", null)
        } catch (_: ClientFfiException) {
            failed = true
        }
        assertTrue(failed, "invalid SessionView JSON must surface a typed FFI error")
    }

    @Test
    fun timelinePresenterEmitsStronglyTypedIncrementalPatches() = runBlocking {
        val client = BerryCoreClient.create(offlineConfig())
        try {
            BerryCorePresenters.timelinePresenter("""{"sessionId":"s1"}""", 10u).use { presenter ->
                val changes1 = client.applyEventJson(sampleEventJson("s1", "evt_1", 1, "Hi"))
                val patch1 = presenter.apply(client.sessionViewJson("s1")!!, changes1)
                assertEquals("s1", patch1.sessionId)
                assertEquals(1L, patch1.headSeq)
                assertTrue(
                    patch1.ops.any { it is BerryTimelineOp.Reset && it.epoch == 1L },
                    "first event emits Reset: ${patch1.ops}",
                )
                assertTrue(
                    patch1.ops.any { it is BerryTimelineOp.Streaming && it.rowKey == "stream:st1" },
                    "first event emits Streaming: ${patch1.ops}",
                )

                val changes2 = client.applyEventJson(sampleEventJson("s1", "evt_2", 2, " there", offset = 2))
                val patch2 = presenter.apply(client.sessionViewJson("s1")!!, changes2)
                assertEquals(2L, patch2.headSeq)
                assertEquals(1, patch2.ops.size, "a delta patch stays incremental: ${patch2.ops}")
                val append = patch2.ops.single() as BerryTimelineOp.AppendText
                assertEquals("stream:st1", append.rowKey)
                assertEquals(" there", append.delta)
                // The kernel's StreamDelta offset is the accumulated end offset
                // ("Hi" 2 scalars + " there" 6 scalars = 8), matching the
                // presenters golden test.
                assertEquals(8UL, append.offset)
                assertEquals(0UL, append.revision)
                assertEquals(16, append.rowHash.length)

                val snapshot = presenter.snapshotJson()
                assertTrue(snapshot.contains("\"headSeq\":2"), snapshot)
                val rows = presenter.rowsJson()
                assertTrue(rows.contains("stream:st1"), rows)
            }
        } finally {
            client.close()
        }
    }
}
