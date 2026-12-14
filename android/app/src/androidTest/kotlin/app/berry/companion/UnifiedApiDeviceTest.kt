package app.berry.companion

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Debug
import android.os.SystemClock
import android.util.Base64
import androidx.activity.ComponentActivity
import androidx.lifecycle.Lifecycle
import androidx.test.core.app.ActivityScenario
import app.berry.data.sse.AndroidNetworkMonitor
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.withTimeout
import androidx.test.platform.app.InstrumentationRegistry
import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import app.berry.companion.feature.newsession.DataStoreNewSessionPrefs
import app.berry.companion.feature.newsession.NewSessionForm
import app.berry.companion.feature.newsession.NewSessionLogic
import app.berry.companion.feature.newsession.PendingCreation
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.io.File
import java.util.UUID
import app.berry.data.api.BerryApi
import app.berry.data.send.OutboxSendInput
import app.berry.data.send.SendOutbox
import app.berry.data.send.scopedSendStore
import app.berry.data.send.RecoveredCommand
import app.berry.data.send.resolveOutboxedCommand
import app.berry.data.api.collectCapabilityRecovery
import app.berry.data.sse.NetworkRoute
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.cancelAndJoin
import app.berry.data.api.ApiError
import app.berry.protocol.wire.sessionCommandId
import app.berry.protocol.chat.ChatToolCall
import app.berry.protocol.chat.ToolCatalog
import app.berry.protocol.wire.SendMessageRequest
import app.berry.protocol.wire.TimelineTailQuery
import java.io.IOException
import java.security.KeyStore
import java.security.cert.CertificateFactory
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.delay
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import okhttp3.OkHttpClient
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeNotNull
import org.junit.Test

/** Opt-in: android/scripts/unified-device.mjs creates a fresh USB-only TLS fixture. */
class UnifiedApiDeviceTest {
    private suspend fun switchNetwork(context: Context, wifi: Boolean, observed: AtomicReference<Long?>) {
        val manager = context.getSystemService(ConnectivityManager::class.java)!!
        val target = if (wifi) NetworkCapabilities.TRANSPORT_WIFI else NetworkCapabilities.TRANSPORT_CELLULAR
        val command = if (wifi) "svc wifi enable" else "svc wifi disable"
        val shell = InstrumentationRegistry.getInstrumentation().uiAutomation
        android.os.ParcelFileDescriptor.AutoCloseInputStream(shell.executeShellCommand(command)).use { it.readBytes() }
        withTimeout(30_000L) {
            while (true) {
                val network = manager.activeNetwork
                if (network != null && observed.get() == network.networkHandle &&
                    manager.getNetworkCapabilities(network)?.hasTransport(target) == true) break
                delay(200)
            }
        }
    }

    private fun fixtureClient(encodedCert: String): OkHttpClient.Builder {
        val cert = CertificateFactory.getInstance("X.509").generateCertificate(
            Base64.decode(encodedCert, Base64.URL_SAFE).inputStream(),
        )
        val store = KeyStore.getInstance(KeyStore.getDefaultType()).apply { load(null); setCertificateEntry("fixture", cert) }
        val factory = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply { init(store) }
        val trust = factory.trustManagers.filterIsInstance<X509TrustManager>().single()
        val tls = SSLContext.getInstance("TLS").apply { init(null, arrayOf(trust), null) }
        return OkHttpClient.Builder().sslSocketFactory(tls.socketFactory, trust)
            .followRedirects(false).followSslRedirects(false)
    }

    /** continuity-device.mjs starts each phase in a fresh instrumentation process. */
    @Test fun coldStartAcrossClients() {
        val args = InstrumentationRegistry.getArguments()
        assumeNotNull(args.getString("continuityPhase"))
        fun arg(key: String) = requireNotNull(args.getString(key))
        val phase = arg("continuityPhase")
        val port = arg("fixturePort").toInt().also { require(it in 1..65535) }
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val client = fixtureClient(arg("fixtureCert")).addInterceptor { chain ->
            val request = chain.request().newBuilder().header("Authorization", "Bearer ${arg("fixtureToken")}").build()
            val response = chain.proceed(request)
            val path = request.url.encodedPath
            if (request.method == "POST" && response.isSuccessful &&
                ((phase == "create" && path.endsWith("/spawn")) || (phase == "send" && path.endsWith("/commands")))) {
                // The server committed, but neither response body reaches BerryApi.
                android.os.Process.killProcess(android.os.Process.myPid())
                error("instrumentation survived kill")
            }
            response
        }.build()
        val api = BerryApi("https://10.0.2.2:$port", client)
        val data = PreferenceDataStoreFactory.create { File(context.filesDir, "continuity.preferences_pb") }
        val prefs = DataStoreNewSessionPrefs(data, "device")
        val journal = File(context.filesDir, "continuity-outbox.json")
        val text = "Android 首发 🍓"
        runBlocking {
            val outbox = SendOutbox(scopedSendStore(journal, 1, "device"), this)
            outbox.whenLoaded()
            check(DataStoreNewSessionPrefs(data, "other").creations().isEmpty())
            check(scopedSendStore(journal, 2, "device").load().isEmpty())
            when (phase) {
                "create" -> {
                    check(api.getSessions().sessions.isEmpty() && outbox.size() == 0)
                    val machine = api.getMachines().machines.single { it.active }
                    val models = api.getMachineDshModels(machine.id)
                    check(models.success)
                    val form = NewSessionForm(machine.id, "/work", "dsh", models.availableModels!!.single().modelId,
                        firstDraft = text)
                    val request = NewSessionLogic.buildSpawnRequest(form, false).copy(requestId = UUID.randomUUID().toString())
                    prefs.begin(PendingCreation(form, request), emptyList())
                    api.spawnSession(machine.id, request)
                    error("expected process death at create ACK")
                }
                "send" -> {
                    val item = prefs.creations().single()
                    assertEquals(text, item.form.firstDraft)
                    val receipt = api.lookupSpawn(item.machineId, item.requestId)
                    assertEquals("success", receipt.type)
                    val id = requireNotNull(receipt.sessionId)
                    prefs.confirm(item, id)
                    val draft = requireNotNull(prefs.chatDrafts.load(id))
                    assertEquals(text, draft)
                    api.health()
                    check(api.supportsSessionCommands && outbox.size() == 0)
                    val input = OutboxSendInput(id, draft, UUID.randomUUID().toString(), System.currentTimeMillis())
                    check(outbox.remember(input))
                    prefs.chatDrafts.afterOutboxCommit(id, clearDraft = true)
                    api.postOutboxedMessage(id, SendMessageRequest(draft, localId = input.localId)) {
                        outbox.checkpoint(id, input.localId, it)
                    }
                    error("expected process death at send ACK")
                }
                "verify" -> {
                    val id = arg("targetSession")
                    check(prefs.creations().isEmpty() && prefs.chatDrafts.load(id) == null)
                    val entry = outbox.list(id).single()
                    check(entry.commandAttempt && entry.attemptedAt != null && entry.input.text == text)
                    assertEquals(RecoveredCommand.Unresolved, api.resolveOutboxedCommand(entry))
                    assertEquals(entry, scopedSendStore(journal, 1, "device").load().single())
                    assertEquals(RecoveredCommand.Accepted, api.resolveOutboxedCommand(entry))
                    val messages = api.getMessages(id, limit = 20).messages.sortedBy { it.seq }
                    assertEquals(listOf(entry.input.localId, "peer-followup"), messages.map { it.localId })
                    assertEquals(listOf(text, "Web 追问"), messages.map {
                        it.content.jsonObject.getValue("content").jsonObject.getValue("text").jsonPrimitive.content
                    })
                    check(messages.map { it.id }.distinct().size == 2 && messages[0].seq!! < messages[1].seq!!)
                    outbox.forget(id, entry.input.localId)
                    check(scopedSendStore(journal, 1, "device").load().isEmpty())
                }
                else -> error("unknown continuity phase")
            }
        }
    }

    @Test fun pairedReadsAndLostReceipt() {
        val args = InstrumentationRegistry.getArguments()
        assumeNotNull(args.getString("fixturePort"))
        fun arg(key: String) = requireNotNull(args.getString(key))
        val port = arg("fixturePort").toInt()
        require(port in 1..65535)
        val deathPhase = args.getString("deathPhase")
        val rounds = arg("rounds").toInt().also { require(it in 1..3600) }
        val intervalMs = arg("intervalMs").toLong().also { require(it in 0..60_000) }
        val cycleEvery = arg("cycleEvery").toInt()
        val dwell = arg("backgroundMs").toLong()
        val handoff = arg("handoff") == "1"
        check(!handoff || (android.os.Build.HARDWARE in setOf("ranchu", "goldfish") && cycleEvery > 0))
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val route = AtomicReference<Long?>()
        val report = AtomicReference<String?>()
        val drop = AtomicBoolean(false)
        val interruptRead = AtomicBoolean(false)
        val client = fixtureClient(arg("fixtureCert"))
            .addInterceptor { chain ->
                val request = chain.request()
                val builder = request.newBuilder().header("Authorization", "Bearer ${arg("fixtureToken")}")
                report.getAndSet(null)?.let { builder.header("X-Fixture-Sample", it) }
                val authenticated = builder.build()
                val response = chain.proceed(if (request.url.encodedPath == "/health") request else authenticated)
                if (deathPhase == "commit" && response.isSuccessful && request.url.encodedPath.endsWith("/commands")) {
                    // No reply reaches BerryApi. No finally blocks or lifecycle flushes run.
                    android.os.Process.killProcess(android.os.Process.myPid())
                    error("instrumented process survived kill")
                }
                if (request.method == "POST" && request.url.encodedPath.endsWith("/commands") &&
                    response.isSuccessful && drop.compareAndSet(true, false)) {
                    response.close()
                    throw IOException("fixture: lost command response after commit")
                }
                if (request.url.encodedPath.endsWith("/timeline/query") && response.isSuccessful &&
                    interruptRead.compareAndSet(true, false)) {
                    response.close()
                    throw IOException("fixture: disconnected during read")
                }
                response
            }.build()
        val network = MutableStateFlow<NetworkRoute?>(null)
        val foreground = MutableStateFlow(true)
        val monitor = AndroidNetworkMonitor(context) { route.set(it.networkId); network.value = it }
        var scenario: ActivityScenario<ComponentActivity>? = null
        try {
            if (cycleEvery > 0) scenario = ActivityScenario.launch(ComponentActivity::class.java)
            runBlocking {
                val api = BerryApi("https://127.0.0.1:$port", client)
                val id = arg("fixtureId")
                if (deathPhase != null) {
                    val journal = java.io.File(context.filesDir, "device-death-outbox.json")
                    val pid = java.io.File(context.filesDir, "device-death-pid")
                    val outbox = SendOutbox(scopedSendStore(journal, 1, "device"), this)
                    outbox.whenLoaded()
                    if (deathPhase == "commit") {
                        api.health()
                        check(api.supportsSessionCommands && outbox.size() == 0)
                        pid.writeText(android.os.Process.myPid().toString())
                        val input = OutboxSendInput(id, "restart 🍓", "death-once", System.currentTimeMillis(),
                            scheduledAt = System.currentTimeMillis() + 3600000L)
                        check(outbox.remember(input))
                        api.postOutboxedMessage(id, SendMessageRequest(input.text, localId = input.localId,
                            scheduledAt = input.scheduledAt)) { transition -> outbox.checkpoint(id, input.localId, transition) }
                        error("expected process termination after commit")
                    }
                    check(deathPhase == "recover" && pid.readText().toInt() != android.os.Process.myPid())
                    assertTrue(scopedSendStore(journal, 1, "other").load().isEmpty())
                    assertTrue(scopedSendStore(journal, 2, "device").load().isEmpty())
                    val entry = outbox.list(id).single()
                    check(entry.commandAttempt && entry.attemptedAt != null && !api.supportsSessionCommands)
                    if (args.getString("offlineRestart") == "1") {
                        // The first receipt request is rejected by the fixture while commands
                        // are withdrawn. Do not remove the row or submit the message again.
                        assertEquals(RecoveredCommand.Unresolved, api.resolveOutboxedCommand(entry))
                        check(scopedSendStore(journal, 1, "device").load().single() == entry)
                        val activity = checkNotNull(scenario)
                        activity.moveToState(Lifecycle.State.CREATED)
                        client.connectionPool.evictAll()
                        delay(500)
                        activity.moveToState(Lifecycle.State.RESUMED)
                    }
                    assertEquals(RecoveredCommand.Accepted, api.resolveOutboxedCommand(entry))
                    val message = api.getMessages(id, limit = 20).messages.single()
                    assertEquals(entry.input.localId, message.localId)
                    outbox.forget(id, entry.input.localId)
                    assertTrue(scopedSendStore(journal, 1, "device").load().isEmpty())
                    return@runBlocking
                }
                api.health()
                assertTrue(api.supportsAgentDirectory && api.supportsSessionCommands && api.supportsTimelineRead)
                assertEquals("dsh", api.getAgentProfile(id, "dsh")?.flavor)
                val models = api.getSessionDshModels(id)
                assertEquals("[\"provider\", \"模型-α\"]", models.availableModels?.first()?.modelId)
                val catalog = checkNotNull(ToolCatalog.decode(api.getFeatures().toolSemantics))
                val tool = ChatToolCall("call", "functions.read_file", "completed", null, 1L, description = null)
                assertEquals("Read", catalog.project(tool)?.canonicalName)
                assertEquals("functions.read_file", tool.name)
                val query = TimelineTailQuery(1, TimelineTailQuery.Intent("tail", 200), "messages.v1")
                var cycles = 0
                var switches = 0
                val recovered = MutableStateFlow(0)
                val recovery = if (cycleEvery > 0) launch {
                    collectCapabilityRecovery(foreground, MutableStateFlow(0L), network, {
                        api.refreshDiscovery()
                        check(api.supportsTimelineRead && api.supportsAgentDirectory)
                        recovered.value++
                    }, {})
                } else null
                val started = SystemClock.elapsedRealtime()
                if (handoff) switchNetwork(context, true, route)
                if (recovery != null) withTimeout(15000) { recovered.first { it > 0 } }
                repeat(rounds) { turn ->
                    val localId = "device-local-$turn"
                    val message = SendMessageRequest("真机 🍓 $turn", localId = localId, scheduledAt = System.currentTimeMillis() + 3600000L + turn)
                    drop.set(true)
                    api.sendMessage(id, message)
                    assertTrue(!drop.get())
                    // Concurrent replays must return a receipt, not another side effect.
                    coroutineScope { List(2) { async { api.sendMessage(id, message) } }.awaitAll() }
                    val conflict = runCatching { api.sendMessage(id, message.copy(text = "different")) }.exceptionOrNull()
                    assertEquals(409, (conflict as? ApiError)?.status)
                    assertEquals("command_conflict", (conflict as? ApiError)?.code)
                    val first = checkNotNull(api.queryTail(id, query))
                    // The oldest queued row is pinned outside the 200-row page;
                    // consumed messages slide out normally and never move its cursor.
                    val start = maxOf(0, turn - 199)
                    val expectedIds = (start..turn).map { "device-local-$it" }.toMutableList()
                    if (start > 0) expectedIds.add(0, "device-local-0")
                    assertEquals(expectedIds, first.messages.map { it.localId })
                    assertEquals(start > 0, first.page.hasMore)
                    assertEquals((start + 1).toLong(), first.page.nextBeforeSeq)
                    val repeated = query.copy(base = first.next)
                    interruptRead.set(true)
                    val lost = runCatching { api.queryTail(id, repeated) }.exceptionOrNull()
                    assertTrue(lost is IOException && !interruptRead.get())
                    if (cycleEvery > 0 && (turn + 1) % cycleEvery == 0) {
                        val activity = checkNotNull(scenario)
                        foreground.value = false
                        activity.moveToState(Lifecycle.State.CREATED)
                        assertEquals(Lifecycle.State.CREATED, activity.state)
                        if (handoff) {
                            switchNetwork(context, false, route)
                            client.connectionPool.evictAll()
                            val key = sessionCommandId(localId)
                            assertEquals("completed", api.getSessionCommandReceipt(id, key).state)
                            switchNetwork(context, true, route)
                            switches += 2
                        }
                        delay(dwell)
                        val beforeResume = recovered.value
                        api.invalidateDiscovery()
                        activity.moveToState(Lifecycle.State.RESUMED)
                        assertEquals(Lifecycle.State.RESUMED, activity.state)
                        foreground.value = true
                        withTimeout(15000) { recovered.first { it > beforeResume } }
                        assertTrue(api.supportsTimelineRead && api.supportsSessionCommands)
                        client.connectionPool.evictAll()
                        cycles++
                    }
                    val hit = checkNotNull(api.queryTail(id, repeated))
                    assertEquals("unchanged", hit.result)
                    assertTrue(hit.messages.isEmpty())
                    if (turn == 0 || (turn + 1) % 10 == 0 || turn + 1 == rounds) {
                        val runtime = Runtime.getRuntime()
                        report.set(listOf(turn + 1, SystemClock.elapsedRealtime() - started, Debug.getPss(),
                            (runtime.totalMemory() - runtime.freeMemory()) / 1024, Debug.getNativeHeapAllocatedSize() / 1024,
                            cycles, switches).joinToString(","))
                    }
                    if (turn + 1 < rounds) delay(intervalMs)
                }
                recovery?.cancelAndJoin()
                // The harness switches the local Hub off after the last stable read.
                assertEquals(null, api.queryTail(id, query))
                assertTrue(!api.supportsTimelineRead)
                api.health()
                assertTrue(!api.supportsSessionCommands && !api.agentDirectoryGrant.value)
                val key = sessionCommandId("device-local-${rounds - 1}")
                assertEquals("completed", api.getSessionCommandReceipt(id, key).state)
                api.health()
                assertTrue(api.supportsSessionCommands && api.supportsTimelineRead && api.supportsAgentDirectory)
                api.invalidateDiscovery()
                assertTrue(!api.supportsSessionCommands && !api.agentDirectoryGrant.value)
            }
        } finally {
            monitor.close()
            scenario?.close()
            client.dispatcher.executorService.shutdown()
            client.connectionPool.evictAll()
        }
    }
}
