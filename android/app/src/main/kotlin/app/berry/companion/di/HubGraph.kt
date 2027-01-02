package app.berry.companion.di

import android.content.Context
import android.os.Build
import android.os.SystemClock
import android.util.Log
import app.berry.companion.CrashLogStore
import app.berry.companion.BuildConfig
import androidx.annotation.RequiresApi
import app.berry.companion.feature.agentupgrade.AgentUpgradeCoordinator
import app.berry.companion.feature.chat.ChatUiSnapshotCache
import app.berry.companion.feature.chat.composer.AttachmentDrafts
import app.berry.companion.ui.markdown.MarkdownRenderCache
import app.berry.companion.feature.chat.composer.ChatDrafts
import app.berry.companion.feature.chat.composer.RecentSkills
import app.berry.companion.feature.chat.composer.ComposerDraftSnapshots
import app.berry.companion.feature.home.ConnectionChrome
import app.berry.companion.feature.home.RunnerSkewChrome
import app.berry.companion.feature.sessions.ApiSessionExportFetcher
import app.berry.companion.feature.sessions.SessionExportFormatStore
import app.berry.companion.feature.sessions.SessionExportSupport
import app.berry.companion.feature.settings.isOwnerNamespace
import app.berry.companion.feature.telemetry.TelemetryService
import app.berry.companion.feature.toasts.HubNoticeSource
import app.berry.companion.feature.toasts.HubToasts
import app.berry.data.HubSession
import app.berry.data.api.ChatSessionApi
import app.berry.data.api.MessagesApi
import app.berry.data.api.MessagesQuery
import app.berry.data.compat.CoreCompatCallbacks
import app.berry.data.clock.HubClock
import app.berry.data.auth.AuthEvents
import app.berry.data.auth.CredentialStore
import app.berry.data.auth.HubUrls
import app.berry.data.auth.JwtPeek
import app.berry.data.net.HubEndpointRouter
import app.berry.data.net.Ipv4PreferredDns
import app.berry.data.sse.GlobalSsePipe
import app.berry.data.sse.AndroidNetworkMonitor
import app.berry.data.sse.NetworkRoute
import app.berry.data.sse.OkHttpSseTransport
import app.berry.data.telemetry.OkHttpTelemetryUplink
import app.berry.data.telemetry.TelemetryOutboxStore
import app.berry.data.network.NetworkProfileMonitor
import app.berry.data.sse.HubStreamEngine
import app.berry.data.sse.SseEngine
import app.berry.data.sse.SseSubscriptionKey
import app.berry.data.sse.SseTokenProvider
import app.berry.data.sse.SyncEventRouter
import app.berry.data.sse.SyncTargets
import app.berry.data.sse.VisibilityReporter
import app.berry.data.core.CoreBackedChatSessionApi
import app.berry.data.core.CoreHubStream
import app.berry.data.core.CoreMessagesApi
import app.berry.data.core.CoreSessionStore
import app.berry.data.core.CoreTimelineSession
import app.berry.data.store.AgyCatalogAnnouncements
import app.berry.data.store.BotStore
import app.berry.data.store.JsonSnapshotStore
import app.berry.data.store.LastSeenStore
import app.berry.data.store.MachineLabelStore
import app.berry.data.store.MachineStore
import app.berry.data.send.AbortedSendStore
import app.berry.data.send.AbortedSends
import app.berry.data.send.SendOutbox
import app.berry.data.send.SendOutboxStore
import app.berry.data.store.MessageWindowStores
import app.berry.data.store.HeartbeatTimelineRecovery
import app.berry.data.store.recoverForTimelineStamp
import app.berry.data.store.ScratchlistStore
import app.berry.data.store.SessionStore
import app.berry.data.store.SessionStoreSurface
import app.berry.data.store.SessionTaskStore
import app.berry.data.store.SessionPreviewBatcher
import app.berry.data.store.SessionWarmupCoordinator
import app.berry.data.store.StoreSyncTargets
import app.berry.data.store.UsageQuotaStore
import app.berry.data.store.WarmSessionCache
import app.berry.data.store.WindowSnapshots
import app.berry.data.store.sessionWarmVersion
import app.berry.protocol.window.INITIAL_PAGE_SIZE
import app.berry.protocol.wire.FeaturesResponse
import app.berry.protocol.wire.HubSettings
import app.berry.protocol.wire.SessionSummary
import app.berry.protocol.wire.TelemetryDeviceWire
import app.berry.protocol.wire.TelemetryLevel
import app.berry.protocol.wire.UpdateFeaturesRequest
import app.berry.protocol.wire.UpgradeRunnerRequest
import app.berry.uniffi.BerryCoreClient
import app.berry.uniffi.BerryCoreConfig
import app.berry.uniffi.BerryCoreMessagesSource
import app.berry.uniffi.BerryCorePresenters
import app.berry.uniffi.BerryCoreSessionSource
import app.berry.uniffi.BerryCoreStreamSource
import app.berry.uniffi.CoreMessagesSource
import app.berry.uniffi.CorePresenterSource
import app.berry.uniffi.CoreSessionSource
import coil.ImageLoader
import coil.decode.Decoder
import coil.decode.GifDecoder
import coil.decode.ImageDecoderDecoder
import coil.decode.SvgDecoder
import java.io.Closeable
import java.io.File
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineExceptionHandler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.flow.SharingStarted
import app.berry.data.api.collectCapabilityRecovery
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.longOrNull
import okhttp3.OkHttpClient

/**
 * Everything scoped to the **active** hub. [AppGraph] creates one per
 * active-hub change (observing `HubRegistry.state`) and [close]s the previous
 * one — nothing here survives a hub switch.
 *
 * Wiring: [HubSession] (REST + silent re-auth, from `:core:data`) → its
 * `ensureFreshToken` adapts to the [SseEngine]'s token provider (SSE
 * authenticates only at connect time) → [SyncEventRouter] fans engine events
 * out to [StoreSyncTargets], which feeds the per-hub stores below. Screens
 * own the actual SSE subscriptions (session list = global pipe, open chat =
 * its session pipe), all against this one engine.
 */
class HubGraph(
    hubUrl: String,
    credentialStore: CredentialStore,
    authEvents: AuthEvents,
    /** Application context: Coil loader + cache/files roots derive from it. */
    context: Context,
    fallbackUrls: List<String> = emptyList(),
    /**
     * Machine id → name cache (web `useMachineLabels`' localStorage twin); the
     * app-wide store, so a name survives hub switches. Null in tests that do
     * not read labels.
     */
    machineLabelStore: MachineLabelStore? = null,
    /** Export-dialog format choice; the app-wide [AppGraph] store, shared by every hub (web localStorage twin). */
    sessionExportFormatStore: SessionExportFormatStore? = null,
    /** Telemetry device identity (once-per-install UUID); defaults to a fixed non-persisted id (tests). */
    telemetryDevice: TelemetryDeviceWire = TelemetryDeviceWire(id = "test-device", kind = "berry", origin = "direct"),
    /** Client build label for telemetry batches; defaults to a placeholder (tests). */
    telemetryAppVersion: String = "unknown",
    /**
     * **The one monotonic reading this graph measures elapsed time on.** Everything
     * under this hub derives from it: [hubClock]'s samples (web `ApiClient.hubClock`),
     * [sseEngine]'s idle deadlines, [usageQuotaStore]'s two stale windows and the
     * background-eviction threshold below. One source, so a sample stamped with one
     * reading and aged with another cannot happen (see `MonotonicClock` property 2).
     *
     * It is a boot uptime in milliseconds that counts through deep sleep
     * ([app.berry.data.clock.MonotonicClock] — the framework's deep-sleep-aware uptime, not
     * `System.nanoTime()`, which stops while the CPU sleeps and would make a night in
     * Doze look like a few minutes of background time).
     *
     * **Required, with no default.** It used to default to
     * `System.nanoTime() / 1_000_000`: a *second* monotonic domain at the assembly
     * point, so [hubClock] (whose default read the framework uptime) aged samples in
     * one domain while this class measured background time in the other. And the
     * mockable `android.jar` answers `0` for an inherited Android reading in a JVM test
     * (which is what `unitTests.isReturnDefaultValues` used to allow — it is gone from
     * both modules now): monotonic and standing still, so a forgotten wiring site would
     * be green in tests and frozen on device. `AppGraph` names
     * `MonotonicClock::nowMs`; `ClockWiringTest` fails if the wiring drifts.
     */
    private val nowMs: () -> Long,
    /**
     * How long [SessionStore]'s summary snapshot may hold a state change before it writes it
     * (default: the 500 ms debounce). Only tests set it — held open, so the only write they can
     * observe is [flushPersistence], the flush the background transition is asserted to perform.
     */
    private val sessionSnapshotDebounceMs: Long = JsonSnapshotStore.DEFAULT_DEBOUNCE_MS,
) : Closeable {

    /** Monotonically increasing identity for this graph instance (distinguishes same-URL re-pairs). */
    val instanceId: Long = nextInstanceId.incrementAndGet()

    private val scopeExceptionHandler = CoroutineExceptionHandler { _, throwable ->
        runCatching { Log.w("HubGraph", "Uncaught coroutine failure", throwable) }
        CrashLogStore.recordNonFatal("HubGraph", throwable)
    }

    /** Child of nothing on purpose: cancelled explicitly in [close]. */
    val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Default + scopeExceptionHandler)

    private val normalizedPrimaryUrl: String = HubUrls.normalize(hubUrl) ?: hubUrl.trimEnd('/')

    /**
     * Multi-URL failover router (OPT-20): transparently rotates between
     * [normalizedPrimaryUrl] and [fallbackUrls] without recreating [HubGraph]
     * or changing the logical persistence key (`hubUrl`).
     */
    private val discoveryRoute = MutableStateFlow(0L)
    private val featureLock = Any()
    private var featureGeneration = 0L
    private val mutableFeatures = MutableStateFlow<FeaturesResponse?>(null)

    val endpointRouter: HubEndpointRouter = HubEndpointRouter(
        primaryUrl = normalizedPrimaryUrl,
        fallbackUrls = fallbackUrls,
        scope = scope,
        onEndpointChanged = { onEndpointSwitched() },
    )

    /**
     * The hub's clock (web `ApiClient.hubClock`): every REST list read's `serverTime` and every
     * SSE `heartbeat` timestamp is a sample, and the list's "minutes ago", its in-progress
     * buckets and its stale-job judgement all read [HubClock.now] rather than the phone's wall
     * clock, which a time zone or an NTP step can put hours away from the hub's.
     */
    val hubClock: HubClock = HubClock(
        wallMs = System::currentTimeMillis,
        monotonicMs = nowMs,
    )

    val session: HubSession = HubSession(
        hubUrl = normalizedPrimaryUrl,
        credentialStore = credentialStore,
        authEvents = authEvents,
        imageCacheDir = File(File(context.cacheDir, "hub-images"), dirNameFor(normalizedPrimaryUrl)),
        endpointRouter = endpointRouter,
        hubClock = hubClock,
    )

    // ------------------------------------------------------------ Berry Core --

    /**
     * Berry 2.2 (`2.2-W3-03`): the Rust core over UniFFI owns transport,
     * state machine, reconnect, outbox and SQLite persistence. The native
     * client is opened for a paired hub (an opaque bearer token is present);
     * unauthenticated JVM tests and previews without credentials keep the
     * legacy in-memory transport so no native library is loaded there.
     */
    private val coreToken: String? = runCatching {
        credentialStore.get(normalizedPrimaryUrl)?.let { it.accessToken ?: it.jwt }
    }.getOrNull()?.trim()?.takeIf { it.isNotEmpty() }

    private val coreClient: BerryCoreClient? = coreToken?.let { token ->
        val config = BerryCoreConfig.fromHub(
            hubUrl = session.hubUrl,
            token = token,
            clientVersion = "berry-android/${BuildConfig.VERSION_NAME}",
        )
        val dbPath = File(
            File(File(context.filesDir, "hubs"), dirNameFor(session.hubUrl)),
            "core/state.sqlite3",
        ).absolutePath
        runCatching { BerryCoreClient.open(config, dbPath) }.getOrElse { error ->
            runCatching { Log.w("HubGraph", "Berry Core native client unavailable; using legacy transport", error) }
            null
        }
    }

    private val coreSessionSource: CoreSessionSource? = coreClient?.let(::BerryCoreSessionSource)

    private val coreStreamSource = coreClient?.let(::BerryCoreStreamSource)

    /** The core-backed event stream (null only when no paired token / native lib exists). */
    private val coreHubStream: CoreHubStream? = coreStreamSource?.let { source ->
        CoreHubStream(
            core = source,
            scope = scope,
            now = { hubClock.now() },
            uptimeMs = nowMs,
        )
    }

    private val coreMessagesSource: CoreMessagesSource? = coreClient?.let(::BerryCoreMessagesSource)

    /** The W1-07 Rust presenters over UniFFI (`TimelinePresenter`/Sidebar/Composer/...). */
    val presenters: CorePresenterSource = BerryCorePresenters

    /**
     * Open one chat's stateful Rust `TimelinePresenter` feed when the native
     * core client is present (null for unpaired/test graphs).
     */
    fun openCoreTimeline(sessionId: String, scope: CoroutineScope): CoreTimelineSession? =
        coreStreamSource?.let { CoreTimelineSession(sessionId, it, presenters, scope) }

    /** Normalized primary origin (logical hub identity / persistence key). */
    val hubUrl: String get() = session.hubUrl

    /**
     * `POST /api/visibility` reporting, fed subscription ids by the handshake
     * hook and cleared immediately on SSE close/unsubscribe so historical
     * sessions never accumulate.
     */
    private val reportVisibility: suspend (String, String) -> Unit = { subscriptionId, visibility ->
        if (coreClient == null) session.api.setVisibility(subscriptionId, visibility)
    }

    val visibilityReporter: VisibilityReporter =
        VisibilityReporter(reportVisibility, scope)

    val networkProfileMonitor: NetworkProfileMonitor = NetworkProfileMonitor()

    private val sseTransport: OkHttpSseTransport = OkHttpSseTransport()
    private val noticeSource = HubNoticeSource()
    internal val foregroundNotices = noticeSource.events

    /**
     * Shared WebSocket client for `/terminal` & agent-terminal Socket.IO
     * connections, the dictation providers and the voice assistant: avoids
     * creating (and leaking) a fresh OkHttpClient + thread pool per terminal or
     * reconnect, and is evicted/shut down with this hub.
     */
    val terminalHttpClient: OkHttpClient = buildTerminalHttpClient()

    /**
     * `heartbeat.data.timeline` window recovery: the session pipe's heartbeats
     * may carry the hub's fingerprint of that session's message timeline. The
     * first or a changed stamp re-enters that window's authoritative recovery
     * (the manifest re-entry — a row-hash reconcile, so same-head edits are
     * caught, not just appends); a stamp is remembered only once its recovery
     * settled clean, and a failed one retries on the next heartbeat. Scoped to
     * this graph's pairing: a re-pair rebuilds the graph, so stamps never
     * cross identities.
     */
    private val heartbeatTimelineRecovery = HeartbeatTimelineRecovery(
        scope = scope,
        recover = ::recoverWindowForTimelineStamp,
    )

    val sseEngine: HubStreamEngine = coreHubStream ?: SseEngine(
        baseUrlProvider = { endpointRouter.currentBaseUrl },
        transport = sseTransport,
        tokenProvider = SessionTokenProvider(session, credentialStore),
        scope = scope,
        // The same reading as [hubClock]: a connection's idle age and a hub sample's
        // age are measured on one timeline, so "stale" means the same thing in both.
        nowMs = nowMs,
        onConnectionClosed = { _, subscriptionId -> visibilityReporter.onClose(subscriptionId) },
        onUnsubscribed = { key ->
            visibilityReporter.onUnsubscribe(key)
            // The session pipe went away: its stamp confirmation must not
            // outlive the window it certified (a rebuilt window gets a fresh
            // first-stamp recovery) and the per-session state must not grow.
            heartbeatTimelineRecovery.onUnsubscribed(key)
        },
        onTransportSuccess = { endpoint ->
            endpointRouter.recordSuccess(endpoint)
            networkProfileMonitor.setSlowTransport(false)
        },
        onTransportFailure = { endpoint, code ->
            if (code == null || code in 502..504) {
                endpointRouter.recordNetworkFailure(endpoint)
                networkProfileMonitor.setSlowTransport(true)
            } else {
                endpointRouter.recordHttpResponse(code, endpoint)
            }
        },
        // The pipe's heartbeats are the clock's samples while no REST read is in flight.
        onHeartbeatTimestamp = { key, timestamp ->
            hubClock.observe(timestamp)
            if (key == SseSubscriptionKey.Global) noticeSource.onHeartbeat(timestamp)
        },
        // The session pipe's optional timeline markers drive window recovery
        // (see [heartbeatTimelineRecovery]); old hubs send none.
        onHeartbeatTimeline = heartbeatTimelineRecovery::onTimelineMarker,
    )

    private val mutableLifecycleForeground = MutableStateFlow(true)
    val lifecycleForeground: StateFlow<Boolean> = mutableLifecycleForeground.asStateFlow()

    private val mutableNetworkRoute = MutableStateFlow<NetworkRoute?>(null)
    val networkRoute: StateFlow<NetworkRoute?> = mutableNetworkRoute.asStateFlow()

    private val connectionLock = Any()
    private var lastNetworkRoute: NetworkRoute? = null
    private var backgroundedAtMs: Long? = null

    internal fun onNetworkRouteChanged(route: NetworkRoute) {
        val shouldEvict = synchronized(connectionLock) {
            val previous = lastNetworkRoute
            lastNetworkRoute = route
            // Evict pooled zombie sockets on any real route switch or network
            // loss (skip the initial baseline publication at construction).
            previous != null && (previous != route || route.networkId == null)
        }
        mutableNetworkRoute.value = route
        if (shouldEvict) {
            endpointRouter.onNetworkRouteChanged()
            evictAllConnectionPools()
        }
        sseEngine.networkChanged(route)
    }

    private fun onEndpointSwitched() {
        // The router publishes activeBaseUrl *before* invoking this callback. Emit
        // our own generation only after clearing old grants (including A→B→A).
        session.api.invalidateDiscovery()
        synchronized(featureLock) {
            mutableFeatures.value = null
            featureGeneration++
            discoveryRoute.value++
        }
        evictAllConnectionPools()
        sseEngine.reconnectAll()
    }

    private fun evictAllConnectionPools() {
        session.evictConnections()
        sseTransport.evictConnections()
        terminalHttpClient.connectionPool.evictAll()
    }

    private val networkMonitor = AndroidNetworkMonitor(context, ::onNetworkRouteChanged)

    /** Per-hub snapshot root (filesDir — survives cache pressure). */
    private val snapshotDir: File = File(File(context.filesDir, "hubs"), dirNameFor(session.hubUrl))

    val sessionStore: SessionStoreSurface = if (coreSessionSource != null) {
        CoreSessionStore(
            source = coreSessionSource,
            scope = scope,
            now = { hubClock.now() },
        )
    } else {
        SessionStore(
            api = session.api,
            scope = scope,
            snapshotDir = snapshotDir,
            snapshotDebounceMs = sessionSnapshotDebounceMs,
        )
    }

    /**
     * The message-plane REST seam: core-backed when the native client is open,
     * otherwise the legacy BerryApi. `MessageWindowStores` and the chat
     * ViewModel both read through this.
     */
    val messagesApi: MessagesApi = if (coreMessagesSource != null && coreClient != null) {
        CoreMessagesApi(
            source = coreMessagesSource,
            epochOf = { sessionId -> coreSessionEpoch(coreClient, sessionId) },
            now = { hubClock.now() },
        )
    } else {
        session.api
    }

    /** The chat session seam with the message plane delegated to [messagesApi]. */
    val chatApi: ChatSessionApi =
        if (messagesApi !== session.api) CoreBackedChatSessionApi(session.api, messagesApi) else session.api

    /** Usage quota cache + hub setting (agentQuotaAutoRefresh), per Web stale times. */
    val usageQuotaStore: UsageQuotaStore = UsageQuotaStore(
        scope = scope,
        loadQuotas = session.api::getUsageQuotas,
        loadHubSettings = session.api::getHubSettings,
        updateHubSettings = session.api::updateHubSettings,
        nowMs = nowMs,
    )

    /**
     * Per-session scratchlist cache (B-M4d), refetched when a session patch
     * carries the `scratchlistUpdatedAt` trigger.
     */
    val scratchlistStore: ScratchlistStore = ScratchlistStore(
        api = session.api,
        scope = scope,
        invalidations = sessionStore.scratchlistInvalidations,
    )

    val machineStore: MachineStore = MachineStore(session.api, scope, snapshotDir, machineLabelStore)

    /** Web Machines badge source. Use the refreshed session token, not global settings or the pairing value. */
    suspend fun machineModelConfigStates(): Map<String, String> {
        session.ensureFreshToken()
        if (!session.authenticator.isOwnerNamespace()) return emptyMap()
        return session.api.getAgentModelConfig().machines.associate { it.machineId to it.state }
    }

    private val readIdentity = runCatching {
        credentialStore.get(session.hubUrl)?.jwt?.let(JwtPeek::peek)
    }.getOrNull()
    private val readNamespace = readIdentity?.ns
    val lastSeenStore: LastSeenStore = LastSeenStore(scope, snapshotDir, namespace = readNamespace)

    private fun configureReadState() {
        scope.launch {
            val namespace = readNamespace ?: runCatching { session.ensureFreshToken()?.let { JwtPeek.peek(it)?.ns } }.getOrNull()
                ?: return@launch
            lastSeenStore.configure(namespace) { id, state ->
                check(session.ensureFreshToken()?.let { JwtPeek.peek(it)?.ns } == namespace) { "Read state identity changed" }
                session.api.updateSessionReadState(id, state).readState
            }
        }
    }

    init { configureReadState() }

    init {
        // The hub-settings cadence follows the process lifecycle (web's
        // refetchInterval pauses in a hidden tab).
        scope.launch {
            lifecycleForeground.collect { foreground ->
                if (foreground) startHubSettingsLoop() else hubSettingsJob?.cancel()
            }
        }
    }

    /**
     * Coordinates speculative background session prewarming against foreground
     * timeline loads and session-row taps (port of Web `sessionPageWarmup.ts`).
     */
    val warmupCoordinator: SessionWarmupCoordinator = SessionWarmupCoordinator(clockMs = nowMs)

    /**
     * Isolated disk cache for speculative prewarmed first-paint pages
     * (`warm-windows/`), strictly separated from [WindowSnapshots] (`windows/`).
     */
    val warmSessionCache: WarmSessionCache = WarmSessionCache(File(snapshotDir, "warm-windows"))

    /**
     * Batched provisional preview prewarm (`POST /api/sessions/previews`,
     * `previewBatch` capability): one request for the head of a warm plan
     * (≤8 sessions) instead of one GET per session. The fixed 20-row preview
     * pages are only ever provisional cold-paint material in
     * [warmSessionCache] — never a full direct read; the authoritative tail
     * sync on open is unchanged. Budget and foreground preemption stay the
     * per-session warmup's; `deferred`/`unavailable` answers are recorded as
     * attempts rather than retried with per-session GETs.
     */
    val sessionPreviewBatcher: SessionPreviewBatcher = SessionPreviewBatcher(
        previewSessions = { items, maxBytes -> session.api.previewSessions(items, maxBytes) },
        warmCache = warmSessionCache,
        isForegroundBusy = { warmupCoordinator.isForegroundBusy },
    )

    /**
     * One batched preview prewarm pass over a warm plan: [candidates] is the
     * gated candidate map (priority order), [planVersions] the original plan
     * table for the prefix-budget check. Returns the sessionIds to record as
     * warm attempts. Un-negotiated hubs (no `previewBatch` in `/health`)
     * skip the pass before any cache index is touched.
     */
    suspend fun warmSessionPreviews(candidates: Map<String, String>, planVersions: Map<String, String>): Set<String> {
        if (!session.api.supportsPreviewBatch) return emptySet()
        return sessionPreviewBatcher.prewarm(candidates, planVersions)
    }

    val messageWindows: MessageWindowStores = MessageWindowStores(
        api = chatApi,
        scope = scope,
        snapshots = WindowSnapshots(File(snapshotDir, "windows"), scope = scope),
        historyRetentionLimit = app.berry.protocol.window.OLDER_LOAD_WINDOW_SIZE,
        previewMode = true,
        warmupCoordinator = warmupCoordinator,
        warmCache = warmSessionCache,
    )

    /**
     * Tap-time concurrent prefetch (port of Web `prefetchSessionOpenPage`):
     * records the tap in [warmupCoordinator] (pausing background warmup and
     * prioritizing recent taps) and triggers [BerryApi.prefetchMessages] to
     * promote any in-flight/settled warm request or enqueue a normal-priority
     * foreground first-page fetch — without touching [messageWindows] or
     * [WindowSnapshots] before navigation lands.
     */
    fun prefetchSessionTail(sessionId: String) {
        if (sessionId.isBlank()) return
        warmupCoordinator.noteTap(sessionId)
        session.api.prefetchMessages(sessionId, INITIAL_WARM_QUERY)
    }

    /**
     * One timeline-stamp recovery pass for [sessionId]: the manifest re-entry
     * and its confirmation live in the data layer
     * (`MessageWindowStores.recoverForTimelineStamp`) so the JVM suite covers
     * them — a pass is confirmed only on a window settled at the current
     * water level (no in-flight sync, no outstanding gap demand, no pending
     * reset, an authoritative epoch/cursor, no failure) while foregrounded,
     * against the same window instance it started with.
     */
    private suspend fun recoverWindowForTimelineStamp(sessionId: String): Boolean =
        messageWindows.recoverForTimelineStamp(sessionId) { lifecycleForeground.value }

    suspend fun prefetchSessionTailNow(sessionId: String) {
        prefetchSessionTail(sessionId)
    }

    /**
     * Speculative background warmup for [summary]: fetches the latest cold-open
     * page via [BerryApi.warmMessages] and persists it into the isolated
     * [warmSessionCache] without ever touching [messageWindows] or
     * [WindowSnapshots].
     */
    suspend fun warmSessionPage(summary: SessionSummary): Boolean {
        val version = sessionWarmVersion(summary)
        return warmSession(
            sessionId = summary.id,
            version = version,
            stillRelevant = {
                sessionStore.sessions.value.firstOrNull { it.id == summary.id }?.let { current ->
                    current.metadata?.lifecycleState != "archived" &&
                        sessionWarmVersion(current) == version
                } ?: false
            },
        )
    }

    /**
     * Speculative background warmup for [sessionId] at [version].
     * Returns `true` when a warm page was fetched and saved into [warmSessionCache].
     */
    suspend fun warmSession(
        sessionId: String,
        version: String,
        stillRelevant: () -> Boolean = { true },
    ): Boolean {
        if (sessionId.isBlank() || version.isBlank()) return false
        val response = session.api.warmMessages(
            sessionId = sessionId,
            query = INITIAL_WARM_QUERY,
            version = version,
            stillRelevant = stillRelevant,
        ) ?: return false
        if (!stillRelevant()) return false
        return warmSessionCache.save(sessionId, version, response)
    }

    /**
     * Sends the user stopped while their request was on the wire, and what
     * settles them (web `lib/abortedSends` + `AbortedSendReconciler`): one
     * for every chat of this hub, living as long as the app, and kept on
     * disk — a cancel followed by closing the app still takes effect.
     */
    val abortedSends: AbortedSends = AbortedSends(
        api = session.api,
        store = AbortedSendStore.OnDisk(File(snapshotDir, "aborted-sends.json")),
        scope = scope,
    ).also { it.start() }

    /**
     * Sends that left the composer and are not the hub's yet (web `lib/sendOutbox`): one for
     * every chat of this hub, written through to disk on every change, so a process death —
     * anywhere, without a goodbye — leaves no unsent message lost. What is carried comes back
     * as rows when the chat is opened again.
     */
    val sendOutbox: SendOutbox = SendOutbox(
        store = app.berry.data.send.scopedSendStore(
            File(snapshotDir, "send-outbox.json"), readIdentity?.uid, readNamespace,
        ),
        scope = scope,
    )

    internal fun noticeSessionSummary(sessionId: String) =
        sessionStore.sessions.value.firstOrNull { it.id == sessionId }

    internal fun resolveNoticeRequest(destination: HubToasts.Destination): String? = HubToasts.resolveRequest(
        destination,
        sessionStore.currentDetail(destination.sessionId),
        noticeSessionSummary(destination.sessionId),
    )

    /**
     * Global connection banner state (slice C-①): reconnecting/syncing notice
     * from the global pipe + the resync lifecycle. Lives before
     * [syncTargets] so its synchronous `onResyncEvent` hook can feed it.
     */
    val connectionChrome: ConnectionChrome =
        ConnectionChrome(
            globalOutageNotice = sseEngine.connectionOutageNotice(SseSubscriptionKey.Global),
            scope = scope,
            networkRoute = networkRoute,
            // The auth-refresh strip speaks only while the global stream is up
            // (web `showAuthRefreshBanner` needs `streamConnected`), and only
            // about a re-exchange that failed — its own signal, not the pipe's
            // outage.
            globalStreamConnected = sseEngine.streamConnected(SseSubscriptionKey.Global),
            authRefreshNotice = sseEngine.authRefreshOutageNotice(),
        )

    /**
     * The hub's one agent-OTA upgrade owner (web `useAgentUpgrade` hoisted):
     * every surface — the home version banner, the machines page — starts
     * upgrades through it, reads the live `runnerState.upgrade` record it
     * folds, and shares the elastic device-list re-read while an upgrade is
     * in flight. One guarded request per machine, never a resend.
     */
    val agentUpgrade: AgentUpgradeCoordinator = AgentUpgradeCoordinator(
        machines = machineStore.machines,
        // The mode rides the request body: null is the quiet-window takeover,
        // "forced" stops the device's busy conversations first.
        upgradeRunner = { machineId, mode -> session.api.upgradeMachineRunner(machineId, UpgradeRunnerRequest(mode = mode)) },
        scope = scope,
        refreshMachines = machineStore::scheduleRefresh,
    )

    /**
     * Runner version-skew banner state (slice C-②): machines missing required
     * capabilities + the manual restart exit.
     */
    val runnerSkewChrome: RunnerSkewChrome =
        RunnerSkewChrome(
            machines = machineStore.machines,
            restartRunner = { machineId -> session.api.restartMachineRunner(machineId) },
            scope = scope,
            upgrade = agentUpgrade,
        )

    /**
     * The sessions' repeat and queue tasks (web `useSessionTasks`), one state per
     * session for every chat of this hub: read again when the hub says they
     * changed and after a gap ([syncTargets]).
     */
    val sessionTasks: SessionTaskStore = SessionTaskStore(api = session.api, scope = scope)

    /** Hub-lifetime bot summary & ledger-tick store (`GET /api/bots`, SSE `bots-changed`). */
    val botStore: BotStore = BotStore(api = session.api, scope = scope)

    /**
     * Hub-lifetime parsed Markdown LRU shared across chat visits (8 MB cap).
     * Keeping parsed trees across chat exits eliminates the 1-frame raw-Markdown
     * flash when returning to a session.
     */
    internal val markdownCache: MarkdownRenderCache = MarkdownRenderCache()

    /**
     * Hub-lifetime bounded LRU of last rendered chat states for Frame-0 re-entry
     * without skeleton or header/status-bar flicker.
     */
    internal val chatUiSnapshots: ChatUiSnapshotCache = ChatUiSnapshotCache()

    /**
     * The sessions' export dialog support (web `api` + `localStorage`
     * format twin): the fetcher is this hub's own REST client — a session of
     * another hub is never asked of this one — while the format choice is
     * the one app-wide preference every hub shares, like the web's single
     * localStorage key. Null format store (tests / previews) keeps the
     * dialog entry hidden rather than half-working.
     */
    val sessionExportSupport: SessionExportSupport? = sessionExportFormatStore?.let { formatStore ->
        SessionExportSupport(
            fetcher = ApiSessionExportFetcher(session.api),
            formatStore = formatStore,
        )
    }

    /** Cached `GET /api/features` (`githubPrAwareness`, `prChipDisplay`, `inputTranslation`). */
    val features: StateFlow<FeaturesResponse?> = mutableFeatures.asStateFlow()

    /**
     * Shared `GET /api/hub-settings` state (web `HappyThread`'s
     * `useQuery(hubSettings, staleTime 30s, refetchInterval 30s, retry false)`):
     * one foreground-aware 30s poll per hub, shared by every chat — a refresh
     * failure keeps the last success (react-query retains data on error), and
     * `sessionSummaryInChat` flips hot across open chats like the web's.
     */
    private val mutableHubSettings = MutableStateFlow<HubSettings?>(null)
    val hubSettings: StateFlow<HubSettings?> = mutableHubSettings.asStateFlow()

    private var hubSettingsJob: Job? = null

    // Discover independently of the session-list title setting. Cancel obsolete
    // requests on background/failover; a transient outage gets two bounded retries.
    init {
        scope.launch {
            collectCapabilityRecovery(
                foreground = lifecycleForeground,
                generation = discoveryRoute,
                network = networkRoute,
                discover = { session.api.refreshDiscovery() },
                refreshFeatures = { refreshFeatures() },
            )
        }
    }

    private fun startHubSettingsLoop() {
        if (hubSettingsJob?.isActive == true) return
        hubSettingsJob = scope.launch {
            while (isActive) {
                runCatching { refreshHubSettings() }
                delay(HUB_SETTINGS_REFRESH_MS)
                // Background pauses the cadence; the next foreground edge
                // restarts the loop (already-active no-ops).
                lifecycleForeground.first { it }
            }
        }
    }

    /** One-shot refresh; a failure keeps the last success. Returns the current value. */
    suspend fun refreshHubSettings(): HubSettings? = try {
        session.api.getHubSettings().also { mutableHubSettings.value = it }
    } catch (cancellation: CancellationException) {
        throw cancellation
    } catch (_: Exception) {
        mutableHubSettings.value
    }

    /** Refreshes `/api/features` into [features] (used on list refresh and Settings open). */
    suspend fun refreshFeatures(): FeaturesResponse {
        val generation = synchronized(featureLock) { featureGeneration }
        return session.api.getFeatures().also { response ->
            synchronized(featureLock) {
                if (generation == featureGeneration) mutableFeatures.value = response
            }
        }
    }

    /** Patches `/api/features` and publishes the answer to [features] across list & chat. */
    suspend fun patchFeatures(request: UpdateFeaturesRequest): FeaturesResponse {
        val route = discoveryRoute.value
        return session.api.patchFeatures(request).also { response ->
            synchronized(featureLock) {
                if (route == discoveryRoute.value) {
                    featureGeneration++
                    mutableFeatures.value = response
                }
            }
        }
    }

    /** Triggers a background `/api/features` refresh if not yet loaded or stale. */
    fun refreshFeaturesAsync() {
        scope.launch { runCatching { refreshFeatures() } }
    }

    // ------------------------------------------------------------ telemetry --

    /**
     * Negotiated telemetry level from the hub's `/api/features` payload (the
     * `telemetry: true` capability bit + `telemetryLevel`): an old hub
     * without the bit reports OFF and the SDK self-disables, like the web.
     */
    val telemetryLevel: StateFlow<TelemetryLevel> = features
        .map { response ->
            if (response != null && response.telemetry == true) {
                TelemetryLevel.fromValue(response.telemetryLevel)
            } else {
                TelemetryLevel.OFF
            }
        }
        .stateIn(scope, SharingStarted.Eagerly, TelemetryLevel.OFF)

    /**
     * Stable account identity for the telemetry outbox: same hub URL with a
     * different account must never replay the previous account's session
     * events. Derived from the JWT's `uid`/`ns` (stable across token refresh);
     * `anonymous` only before the first sign-in, when there is nothing to
     * isolate yet.
     */
    private val telemetryAccountScope: String = runCatching {
        credentialStore.get(normalizedPrimaryUrl)?.jwt?.let { token ->
            JwtPeek.peek(token)?.let { claims -> "${claims.uid ?: 0}-${claims.ns ?: "default"}" }
        }
    }.getOrNull() ?: "anonymous"

    /**
     * The Android telemetry SDK (web `lib/telemetry` port): level-gated
     * capture, threshold/age flushes, disk outbox, exponential backoff, and
     * the self-header uplink. Fail-silent by contract; nothing here can
     * surface as an app bug.
     */
    val telemetry: TelemetryService = TelemetryService(
        scope = scope,
        uplink = OkHttpTelemetryUplink(
            baseUrl = session.hubUrl,
            tokenProvider = { session.ensureFreshToken() },
            client = terminalHttpClient,
        ),
        outbox = TelemetryOutboxStore(File(snapshotDir, "telemetry-outbox-$telemetryAccountScope.json")),
        device = telemetryDevice,
        appVersion = telemetryAppVersion,
        level = telemetryLevel,
        foreground = lifecycleForeground,
    )

    /**
     * `machine-agy-models-updated` fan-out to the pickers showing a catalog
     * (web: one React-Query entry per machine, invalidated for every consumer).
     * Hub-scoped like the stores: a hub switch drops the pickers with it.
     */
    val agyCatalogs: AgyCatalogAnnouncements = AgyCatalogAnnouncements(scope)

    val syncTargets: SyncTargets = StoreSyncTargets(
        sessions = sessionStore,
        machines = machineStore,
        scope = scope,
        messageWindows = messageWindows,
        onToastEvent = noticeSource::onToast,
        onGlobalMessageReceived = noticeSource::onMessage,
        onGlobalResume = noticeSource::onHandshake,
        onHandshakeEvent = visibilityReporter::onHandshake,
        onResyncEvent = connectionChrome::onResyncEvent,
        tasks = sessionTasks,
        bots = botStore,
        agyCatalogs = agyCatalogs,
    )

    val syncEventRouter: SyncEventRouter = SyncEventRouter(syncTargets)

    /**
     * Hub-lifetime owner of the global SSE subscription (dual-subscription
     * model): queued/consumed bookkeeping and list badges stay fresh no
     * matter which screen is open. Torn down with [scope] on [close].
     */
    val globalPipe: GlobalSsePipe = GlobalSsePipe(sseEngine, syncTargets, scope)

    init {
        // The Rust core restores its SQLite state before the first live
        // subscribe. Unpaired/test graphs have no core client and start the
        // legacy pipe immediately as before.
        val client = coreClient
        if (client != null) {
            // Legacy SSE carried `visibility=visible` on connect; the Rust
            // core only remembers a visibility once told, so seed the current
            // foreground state before the first subscribe (push suppression).
            coreHubStream?.setLifecycleForeground(lifecycleForeground.value)
            scope.launch {
                runCatching { client.loadPersistedState() }
                globalPipe.start()
            }
        } else {
            globalPipe.start()
        }
    }

    init {
        // Remaining legacy `/api/...` routes ride the compat bridge onto the
        // Rust hub's `/api/v1/...`; the bridge reads the core's live session
        // view and publishes synthetic queue acks into CoreHubStream.
        session.api.enableLegacyCompat(
            CoreCompatCallbacks(
                viewJson = { sessionId ->
                    runCatching { coreClient?.sessionViewJson(sessionId) }.getOrNull()
                },
                publish = { sessionId, event -> coreHubStream?.publish(sessionId, event) },
                setVisibility = { visible ->
                    scope.launch { runCatching { coreClient?.setVisibility(visible) } }
                },
                namespace = { readNamespace },
                appVersion = { "berry-android/${BuildConfig.VERSION_NAME}" },
            )
        )
    }

    /**
     * Process foreground/background: defer/release SSE retries and report
     * visibility to the hub (push suppression). Driven by `AppGraph` from
     * `ProcessLifecycleOwner`.
     */
    fun setLifecycleForeground(foreground: Boolean) {
        val shouldEvict = synchronized(connectionLock) {
            if (!foreground) {
                if (backgroundedAtMs == null) backgroundedAtMs = nowMs()
                false
            } else {
                val wentBackgroundAt = backgroundedAtMs
                backgroundedAtMs = null
                wentBackgroundAt != null && nowMs() - wentBackgroundAt > BACKGROUND_EVICT_THRESHOLD_MS
            }
        }
        noticeSource.setForeground(foreground, hubClock.hubNowMs)
        mutableLifecycleForeground.value = foreground
        if (shouldEvict) {
            // After >30s in background/Doze, mobile NATs may have silently
            // dropped idle TCP mappings; evict off the main thread before waking SSE/REST.
            scope.launch(Dispatchers.IO) {
                runCatching { evictAllConnectionPools() }
            }
        }
        sseEngine.setLifecycleForeground(foreground)
        visibilityReporter.setForeground(foreground)
        lastSeenStore.setForeground(foreground)
        if (!foreground) {
            // The summary list's snapshot is on a debounce, and this is the moment the process may be
            // swiped away inside that window (iOS has flushed from `enterBackground()` all along).
            scope.launch {
                try {
                    flushPersistence()
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (_: Exception) {
                    // A failed snapshot write only costs the next cold start.
                }
            }
        }
        if (foreground) {
            // Web `visibilitychange` parity for watched agent upgrades: coming
            // back re-reads the device list while one is in flight (the polls
            // slept in the background) and recomputes the rows' wording for
            // the time that passed there. Read-only — never a resend.
            agentUpgrade.onAppForeground()
            configureReadState()
        }
    }

    /**
     * Writes every per-hub snapshot a debounce still holds: the session list (the one that matters
     * here — a process killed inside the 500 ms window restores the list as it was *before* the last
     * change), machine names, and the open chat's message windows.
     *
     * Called from three production moments, all of them "the process may not get another turn":
     * [setLifecycleForeground]`(false)` (the app went behind something), [AppGraph.flushPersistence]
     * from `BerryApp.onTrimMemory`/`onLowMemory`, and [AppGraph.swapActiveHub] before this graph is
     * closed and its scope cancelled. Suspend, so a caller that can wait (a hub switch) waits.
     */
    suspend fun flushPersistence() {
        sessionStore.flushPersistence()
        runCatching { coreClient?.savePersistedState() }
        machineStore.flushPersistence()
        messageWindows.flush()
    }

    /**
     * Loads `/api/sessions/:id/generated-images/:imageId` (and any other hub
     * URL) through the authed image client: JWT interceptor + silent 401
     * re-auth + the per-hub 256 MB disk cache (images are immutable + ETagged).
     * `SvgDecoder` rides along so SVG documents (generated images, image-mime
     * scratchlist attachments) render like the web's `<img>` treatment, and
     * [AnimatedImages] adds the animated-image decoder (GIF, animated WebP,
     * P6w) so a `<img>`-matching animation animates here too.
     */
    val imageLoader: ImageLoader = ImageLoader.Builder(context)
        .components {
            add(SvgDecoder.Factory())
            add(AnimatedImages.decoderFactory())
        }
        .okHttpClient(session.imageClient)
        .build()

    /** Absolute URL of a generated image, for [imageLoader]. */
    fun generatedImageUrl(sessionId: String, imageId: String): String =
        if (imageId.startsWith("file_")) {
            "${session.hubUrl}/api/v1/files/$imageId/content?inline=1"
        } else {
            "${session.hubUrl}/api/sessions/$sessionId/generated-images/$imageId"
        }

    /** Absolute URL of a scratchlist attachment's raw bytes, for [imageLoader]. */
    fun scratchlistAttachmentUrl(sessionId: String, attachmentId: String): String =
        "${session.hubUrl}/api/sessions/$sessionId/scratchlist/attachments/$attachmentId"

    /** Absolute URL of a hub-relative media path (markdown `![](path)` src), for [imageLoader]. */
    fun hubMediaUrl(path: String): String = "${session.hubUrl}/${path.trimStart('/')}"

    // Never adopt another account's drafts, including unowned pre-upgrade keys.
    private val draftScope = if (readIdentity?.uid != null && !readNamespace.isNullOrBlank()) {
        val key = "${session.hubUrl.length}:${session.hubUrl}:${readIdentity.uid}:$readNamespace"
        java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(
            java.security.MessageDigest.getInstance("SHA-256").digest(key.toByteArray()),
        )
    } else "unverified:${java.util.UUID.randomUUID()}"
    val newSessionPrefs = app.berry.companion.feature.newsession.DataStoreNewSessionPrefs(context.chatDraftsDataStore, draftScope)
    val chatDrafts: ChatDrafts = newSessionPrefs.chatDrafts

    suspend fun checkCreationAccount() {
        val current = session.ensureFreshToken()?.let(JwtPeek::peek)
        check(readIdentity?.uid != null && !readNamespace.isNullOrBlank() &&
            current?.uid == readIdentity.uid && current?.ns == readNamespace) { "Creation account changed" }
    }

    /** `$`-menu recency ranking (process-wide DataStore, shared across hubs). */
    val recentSkills: RecentSkills = DataStoreRecentSkills(context.recentSkillsDataStore)
    /**
     * Per-session composer attachment drafts (references, not blobs), keyed
     * under this hub — same process-wide DataStore, own max-50 ring (drafts v2).
     */
    val attachmentDrafts: AttachmentDrafts =
        DataStoreAttachmentDrafts(context.chatDraftsDataStore, hubKey = draftScope)

    /**
     * In-memory live composer snapshots (text + attachment references),
     * max-50 ring, shared across screens within this process (drafts v2,
     * web `liveSnapshots` twin).
     */
    val composerDraftSnapshots: ComposerDraftSnapshots = ComposerDraftSnapshots()

    override fun close() {
        runCatching {
            coreClient?.let { client ->
                runBlocking {
                    withTimeoutOrNull(1_000) {
                        runCatching { client.savePersistedState() }
                        client.shutdown()
                    }
                }
            }
        }
        runCatching { coreClient?.close() }
        runCatching { networkMonitor.close() }
        runCatching { endpointRouter.close() }
        runCatching { lastSeenStore.shutdown() }
        runCatching { abortedSends.stop() }
        runCatching { scope.cancel() }
        runCatching { sseTransport.close() }
        runCatching { terminalHttpClient.dispatcher.cancelAll() }
        runCatching { terminalHttpClient.dispatcher.executorService.shutdown() }
        runCatching { terminalHttpClient.connectionPool.evictAll() }
        runCatching { imageLoader.shutdown() }
        runCatching { session.api.clearPrefetchedMessages() }
        runCatching { warmupCoordinator.reset() }
        runCatching { session.close() }
    }

    private suspend fun coreSessionEpoch(client: BerryCoreClient, sessionId: String): Long {
        fun parseEpoch(raw: String?): Long? {
            raw ?: return null
            val obj = runCatching { Json.parseToJsonElement(raw) as? JsonObject }.getOrNull() ?: return null
            val value = obj["epoch"] as? JsonPrimitive ?: return null
            return if (value.isString) null else value.longOrNull
        }
        parseEpoch(runCatching { client.sessionViewJson(sessionId) }.getOrNull())?.let { return it }
        return parseEpoch(runCatching { client.getSessionJson(sessionId) }.getOrNull()) ?: 0L
    }

    private companion object {
        val nextInstanceId = AtomicLong(0L)

        const val BACKGROUND_EVICT_THRESHOLD_MS: Long = 30_000L

        /** Web `HappyThread` hub-settings cadence (`refetchInterval: 30_000`). */
        const val HUB_SETTINGS_REFRESH_MS: Long = 30_000L

        /** Matches `MessageWindowStore` cold first-page query so tap promotion hits cleanly. */
        val INITIAL_WARM_QUERY = MessagesQuery.Latest(
            limit = INITIAL_PAGE_SIZE,
            minConversation = 1,
            previewMode = true,
        )

        /**
         * Filesystem-safe per-hub directory name. Distinct hubs must map to
         * distinct directories (OkHttp caches require exclusive dirs);
         * origins differing only in `[^A-Za-z0-9._-]` characters cannot
         * collide because those are exactly `://` and `:`.
         */
        fun dirNameFor(hubUrl: String): String =
            hubUrl.replace(Regex("[^A-Za-z0-9._-]"), "_")
    }
}

/**
 * Keep-alive for the shared WebSocket client (P6d). A cellular NAT mapping is
 * dropped after ~30–60 s of silence, and a socket the radio has forgotten still
 * reads as open — the voice call then goes quiet instead of failing, and an
 * idle terminal never learns it died. SSE is unaffected: it does not use this
 * client at all ([OkHttpSseTransport] builds its own, with its own 20 s
 * keep-alive), so the event streams behave exactly as before.
 */
internal fun buildTerminalHttpClient(): OkHttpClient = OkHttpClient.Builder()
    .dns(Ipv4PreferredDns.INSTANCE)
    .connectTimeout(15, TimeUnit.SECONDS)
    .pingInterval(HUB_WEBSOCKET_PING_SECONDS, TimeUnit.SECONDS)
    .build()

/** 15 s: well under a carrier NAT's idle timeout, well over the ping's own round trip. */
internal const val HUB_WEBSOCKET_PING_SECONDS = 15L

/**
 * Adapts [HubSession.ensureFreshToken] to the engine's [SseTokenProvider].
 *
 * `forceRefresh` (the hub just 401'd the previous token) drops both JWT
 * caches — the persisted copy and the authenticator's in-memory one — so
 * `ensureFreshToken` has to do a genuine `POST /api/auth` exchange instead of
 * returning a token the hub already rejected (rotated jwt-secret, clock skew).
 */
class SessionTokenProvider(
    private val session: HubSession,
    private val credentialStore: CredentialStore,
) : SseTokenProvider {

    override suspend fun freshToken(forceRefresh: Boolean): String? {
        if (forceRefresh) {
            withContext(Dispatchers.IO) {
                runCatching {
                    credentialStore.get(session.hubUrl)?.let { credentials ->
                        credentialStore.set(credentials.copy(jwt = null, jwtObtainedAtMs = null))
                    }
                }
            }
            session.authenticator.clearCachedJwt()
        }
        return session.ensureFreshToken()
    }
}

/**
 * Animated images on the app's two Coil loaders (P6w): the hub's
 * [HubGraph.imageLoader] and the files viewer's local one
 * (`FileMarkdownPreview`), so a GIF or an animated WebP animates wherever the
 * web's `<img>` would animate it — a markdown image in a thread, a generated
 * image, a scratchlist attachment, a picture the files viewer opens.
 *
 * Which decoder: `ImageDecoderDecoder` (Coil 2's `AnimatedImageDecoder`) from
 * API 28, where `ImageDecoder` animates GIF, animated WebP and — from API 30 —
 * animated HEIF too; `GifDecoder` (the deprecated `Movie`) under it, which is
 * the only animation API a 26/27 phone has. Animated WebP cannot animate there:
 * it decodes as its first frame, which is what those phones did before.
 *
 * Nothing here decodes anything by itself, and no format is forced: Coil asks
 * the decoders it has and falls back to BitmapFactory for the rest, so a still
 * image loads exactly as it did.
 */
internal object AnimatedImages {

    /** `P`: the release `android.graphics.ImageDecoder` arrived in. */
    const val IMAGE_DECODER_API: Int = Build.VERSION_CODES.P

    /** Whether [sdkInt] can animate through `ImageDecoder` (28 and up). */
    fun usesImageDecoder(sdkInt: Int): Boolean = sdkInt >= IMAGE_DECODER_API

    /**
     * The decoder both loaders register for [sdkInt] (the running one by
     * default): one factory, the platform's animated decoder where it exists
     * and the `Movie`-based GIF decoder below it.
     */
    fun decoderFactory(sdkInt: Int = Build.VERSION.SDK_INT): Decoder.Factory {
        if (!usesImageDecoder(sdkInt)) return GifDecoder.Factory()
        // The predicate above takes `sdkInt` so tests can ask about another level; the checker can only read a test of
        // the platform constant, and the factory it guards is API 28. Both are true here: on a real device the
        // parameter *is* that constant, and the second test is what makes the call legal (2026-12-12, first android
        // gate run: `NewApi` on `Factory`).
        return if (Build.VERSION.SDK_INT >= IMAGE_DECODER_API) imageDecoderFactory() else GifDecoder.Factory()
    }

    @RequiresApi(Build.VERSION_CODES.P)
    private fun imageDecoderFactory(): Decoder.Factory = ImageDecoderDecoder.Factory()
}
