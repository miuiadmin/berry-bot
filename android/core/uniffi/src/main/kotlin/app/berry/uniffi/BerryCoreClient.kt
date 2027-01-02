package app.berry.uniffi

import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.withContext
import uniffi.berry_client_uniffi.BerryClientConfigFfi
import uniffi.berry_client_uniffi.BerryClientFfi
import uniffi.berry_client_uniffi.ClientListener
import uniffi.berry_client_uniffi.TerminalClientFfi
import uniffi.berry_client_uniffi.TerminalConfigFfi
import uniffi.berry_client_uniffi.TerminalListener
import uniffi.berry_client_uniffi.TimelinePatchFfi
import uniffi.berry_client_uniffi.TimelinePatchOpFfi
import uniffi.berry_client_uniffi.TimelinePresenterFfi
import uniffi.berry_client_uniffi.presenterComposerJson
import uniffi.berry_client_uniffi.presenterContractVersion
import uniffi.berry_client_uniffi.presenterDraftsOutboxJson
import uniffi.berry_client_uniffi.presenterInteractionJson
import uniffi.berry_client_uniffi.presenterPushDecodeJson
import uniffi.berry_client_uniffi.presenterPushRouteJson
import uniffi.berry_client_uniffi.presenterSidebarJson
import uniffi.berry_client_uniffi.presenterTimelineModelJson
import uniffi.berry_client_uniffi.presenterTurnViewJson

/**
 * Config for one hub connection: REST + WebSocket URLs derived from the hub
 * base URL. `wsUrl` carries no token — the Rust core mints a 30 s single-use
 * stream ticket on every connect/reconnect (falling back to `?token=`).
 */
data class BerryCoreConfig(
    val httpUrl: String,
    val wsUrl: String,
    val clientToken: String,
    val clientVersion: String = DEFAULT_CLIENT_VERSION,
) {
    fun terminalConfig(sessionId: String): BerryCoreTerminalConfig = BerryCoreTerminalConfig(
        httpUrl = httpUrl,
        wsUrl = deriveWsUrl(httpUrl, "/ws/v1/terminal"),
        clientToken = clientToken,
        sessionId = sessionId,
    )

    companion object {
        const val DEFAULT_CLIENT_VERSION = "berry-android/0.2.87"

        /** Build config from a hub base URL (`https://berry.ucyy.cn`). */
        fun fromHub(
            hubUrl: String,
            token: String,
            clientVersion: String = DEFAULT_CLIENT_VERSION,
        ): BerryCoreConfig {
            val http = normalizeHttpUrl(hubUrl)
            return BerryCoreConfig(
                httpUrl = http,
                wsUrl = deriveWsUrl(http, "/ws/v1/client"),
                clientToken = token,
                clientVersion = clientVersion,
            )
        }

        fun normalizeHttpUrl(raw: String): String {
            var value = raw.trim()
            while (value.endsWith("/")) value = value.dropLast(1)
            if (!value.contains("://")) value = "https://$value"
            return value
        }

        fun deriveWsUrl(httpUrl: String, path: String = "/ws/v1/client"): String = when {
            httpUrl.startsWith("https://") -> "wss://" + httpUrl.removePrefix("https://") + path
            httpUrl.startsWith("http://") -> "ws://" + httpUrl.removePrefix("http://") + path
            else -> httpUrl + path
        }
    }
}

/** One `ClientListener.onNotification(kind, payloadJson)` callback. */
data class BerryCoreNotification(val kind: String, val payloadJson: String)

/**
 * Kotlin wrapper around the UniFFI [BerryClientFfi] (Rust `berry-client-core`).
 *
 * - All transport, state machine, reconnect, outbox and persistence logic lives
 *   in Rust; this class only threads calls onto [Dispatchers.IO] and forwards
 *   notifications to coroutine flows.
 * - `ClientListener.onNotification` fires on a Rust tokio worker thread:
 *   callbacks only write to [connectionStatus] and `tryEmit` into
 *   [notifications], both thread-safe.
 * - Create with [create] (in-memory) or [open] (bundled SQLite at `dbPath`:
 *   sessions, whole state and outbox survive process restarts; call
 *   [loadPersistedState] after opening to restore the previous process' state).
 */
class BerryCoreClient private constructor(private val ffi: BerryClientFfi) : AutoCloseable {
    private val _notifications = MutableSharedFlow<BerryCoreNotification>(extraBufferCapacity = 256)
    val notifications: SharedFlow<BerryCoreNotification> = _notifications.asSharedFlow()

    private val _connectionStatus = MutableStateFlow("disconnected")
    val connectionStatus: StateFlow<String> = _connectionStatus.asStateFlow()

    private val listener = object : ClientListener {
        override fun onNotification(kind: String, payloadJson: String) {
            when (kind) {
                "connected" -> _connectionStatus.value = "connected"
                "disconnected" -> _connectionStatus.value = "disconnected"
            }
            _notifications.tryEmit(BerryCoreNotification(kind, payloadJson))
        }
    }

    init {
        ffi.setListener(listener)
    }

    // ----- connection ------------------------------------------------------

    suspend fun connect() = io { ffi.connectWs() }

    suspend fun connectWithReconnect() = io { ffi.connectWsWithReconnect() }

    /** Reconnects with backoff even when the first attempt fails (process starts before the network). */
    suspend fun connectPersistent() = io { ffi.connectWsPersistent() }

    suspend fun disconnect() = io { ffi.disconnectWs() }

    suspend fun shutdown() {
        io { ffi.shutdown() }
        _connectionStatus.value = "disconnected"
    }

    // ----- persistence -----------------------------------------------------

    /** Load the state persisted in the SQLite store (true when one existed). */
    suspend fun loadPersistedState(): Boolean = io { ffi.loadPersistedState() }

    suspend fun savePersistedState() = io { ffi.savePersistedState() }

    // ----- state reads -----------------------------------------------------

    suspend fun snapshotJson(): String = io { ffi.snapshotJson() }

    suspend fun sessionViewJson(sessionId: String): String? = io { ffi.sessionViewJson(sessionId) }

    suspend fun applyEventJson(eventJson: String): String = io { ffi.applyEventJson(eventJson) }

    suspend fun handleSnapshotRequiredJson(sessionId: String, reason: String): String =
        io { ffi.handleSnapshotRequiredJson(sessionId, reason) }

    suspend fun applySnapshotJson(snapshotJson: String): String = io { ffi.applySnapshotJson(snapshotJson) }

    suspend fun applySnapshotStateJson(sessionId: String, stateJson: String): String =
        io { ffi.applySnapshotStateJson(sessionId, stateJson) }

    // ----- sessions --------------------------------------------------------

    suspend fun healthJson(): String = io { ffi.healthJson() }

    suspend fun listSessionsJson(limit: UInt? = null): String = io { ffi.listSessionsJson(limit) }

    suspend fun listSessionsFilteredJson(queryJson: String): String =
        io { ffi.listSessionsFilteredJson(queryJson) }

    suspend fun listMachinesJson(): String = io { ffi.listMachinesJson() }

    suspend fun getSessionJson(id: String): String = io { ffi.getSessionJson(id) }

    suspend fun patchSessionJson(id: String, patchJson: String): String =
        io { ffi.patchSessionJson(id, patchJson) }

    suspend fun createSessionJson(
        machineId: String,
        agent: String,
        cwd: String? = null,
        tag: String? = null,
        model: String? = null,
    ): String = io { ffi.createSessionJson(machineId, agent, cwd, tag, model) }

    suspend fun createSessionRequestJson(requestJson: String): String =
        io { ffi.createSessionRequestJson(requestJson) }

    suspend fun forkSession(
        sessionId: String,
        uptoSeq: Long? = null,
        tag: String? = null,
        newId: String? = null,
    ): String = io { ffi.forkSession(sessionId, uptoSeq, tag, newId) }

    suspend fun rewindSession(sessionId: String, toSeq: Long): String =
        io { ffi.rewindSession(sessionId, toSeq) }

    /**
     * `GET /api/v1/sessions/{id}/messages` — [queryJson] is a
     * `MessageListQuery` JSON (`{limit?, before?, after?, order?, beforeAt?,
     * afterAt?, until?, untilAt?}`) → raw `{messages: [MessageDto]}` JSON.
     */
    suspend fun listMessagesJson(sessionId: String, queryJson: String): String =
        io { ffi.listMessagesJson(sessionId, queryJson) }

    /**
     * `GET /api/v1/sessions/{id}/messages/{messageId}/context` → raw
     * `{sessionId, targetMessageId, targetSeq, targetIndex, beforeSeq,
     * afterSeq, messages}` JSON.
     */
    suspend fun messageContextJson(sessionId: String, messageId: String, before: Int? = null, after: Int? = null): String =
        io { ffi.messageContextJson(sessionId, messageId, before?.toLong(), after?.toLong()) }

    /** `DELETE /api/v1/sessions/{id}/messages/{messageId}` → raw `MessageDeleteResponse` JSON. */
    suspend fun deleteMessageJson(sessionId: String, messageId: String): String =
        io { ffi.deleteMessageJson(sessionId, messageId) }

    /**
     * `POST /api/v1/sessions/{id}/messages/states` — [localIdsJson] is a JSON
     * array of local ids → raw `{states: [{localId, createdAt, invokedAt,
     * deliveryState}]}` JSON.
     */
    suspend fun messageStatesJson(sessionId: String, localIdsJson: String): String =
        io { ffi.messageStatesJson(sessionId, localIdsJson) }

    /** `DELETE /api/v1/sessions/{id}` (204): only archived sessions can be deleted. */
    suspend fun deleteSession(id: String) = io { ffi.deleteSession(id) }

    /** `POST /api/v1/sessions/{id}/title-suggestion` → the suggested title. */
    suspend fun suggestSessionTitle(id: String): String = io { ffi.suggestSessionTitle(id) }

    suspend fun setSessionMode(
        sessionId: String,
        permissionMode: String? = null,
        interactionMode: String? = null,
        commandId: String? = null,
    ): String = io { ffi.setSessionMode(sessionId, permissionMode, interactionMode, commandId) }

    // ----- events / subscriptions -----------------------------------------

    suspend fun listEventsJson(
        sessionId: String,
        afterEpoch: Long? = null,
        afterSeq: Long? = null,
        limit: UInt? = null,
    ): String = io { ffi.listEventsJson(sessionId, afterEpoch, afterSeq, limit) }

    suspend fun openSession(
        sessionId: String,
        afterEpoch: Long? = null,
        afterSeq: Long? = null,
    ): String = io { ffi.openSession(sessionId, afterEpoch, afterSeq) }

    suspend fun wsSubscribe(
        sessionId: String,
        afterEpoch: Long? = null,
        afterSeq: Long? = null,
    ): String = io { ffi.wsSubscribe(sessionId, afterEpoch, afterSeq) }

    suspend fun wsUnsubscribe(sessionId: String): String = io { ffi.wsUnsubscribe(sessionId) }

    suspend fun wsPing(): String = io { ffi.wsPing() }

    suspend fun wsSendNotification(method: String, paramsJson: String = "{}") =
        io { ffi.wsSendNotification(method, paramsJson) }

    suspend fun replaySessionJson(
        sessionId: String,
        afterEpoch: Long? = null,
        afterSeq: Long? = null,
        maxPages: UInt? = null,
    ): String = io { ffi.replaySessionJson(sessionId, afterEpoch, afterSeq, maxPages) }

    suspend fun connectSse(
        sessionId: String,
        afterEpoch: Long? = null,
        afterSeq: Long? = null,
    ) = io { ffi.connectSse(sessionId, afterEpoch, afterSeq) }

    suspend fun connectSseWithReconnect(
        sessionId: String,
        afterEpoch: Long? = null,
        afterSeq: Long? = null,
    ) = io { ffi.connectSseWithReconnect(sessionId, afterEpoch, afterSeq) }

    suspend fun disconnectSse(sessionId: String) = io { ffi.disconnectSse(sessionId) }

    suspend fun subscribeNamespace(namespace: String? = null) =
        io { ffi.subscribeNamespace(namespace) }

    suspend fun unsubscribeNamespace() = io { ffi.unsubscribeNamespace() }

    suspend fun setVisibility(visible: Boolean) = io { ffi.setVisibility(visible) }

    // ----- snapshots -------------------------------------------------------

    suspend fun syncFromSnapshot(sessionId: String): UInt = io { ffi.syncFromSnapshot(sessionId) }

    suspend fun syncFromSnapshotLightJson(sessionId: String): String =
        io { ffi.syncFromSnapshotLightJson(sessionId) }

    suspend fun syncFromSnapshotWithLimitJson(sessionId: String, limit: UInt? = null): String =
        io { ffi.syncFromSnapshotWithLimitJson(sessionId, limit) }

    suspend fun fetchSnapshotJson(sessionId: String, limit: UInt? = null): String =
        io { ffi.fetchSnapshotJson(sessionId, limit) }

    // ----- prompts / turns / approvals ------------------------------------

    suspend fun sendPrompt(
        sessionId: String,
        prompt: String,
        clientMessageId: String? = null,
    ): String = io { ffi.sendPrompt(sessionId, prompt, clientMessageId) }

    suspend fun sendPromptWith(
        sessionId: String,
        prompt: String,
        clientMessageId: String? = null,
        commandId: String? = null,
        attachmentsJson: String? = null,
    ): String = io {
        ffi.sendPromptWith(sessionId, prompt, clientMessageId, commandId, attachmentsJson)
    }

    suspend fun cancel(sessionId: String, reason: String? = null) =
        io { ffi.cancel(sessionId, reason) }

    suspend fun respondPermission(
        sessionId: String,
        requestId: String,
        optionId: String? = null,
        payloadJson: String? = null,
    ): String = io { ffi.respondPermission(sessionId, requestId, optionId, payloadJson) }

    suspend fun respondQuestion(
        sessionId: String,
        requestId: String,
        answersJson: String? = null,
        commandId: String? = null,
    ): String = io { ffi.respondQuestion(sessionId, requestId, answersJson, commandId) }

    suspend fun respondPlan(
        sessionId: String,
        planId: String,
        decision: String,
        feedback: String? = null,
        commandId: String? = null,
    ): String = io { ffi.respondPlan(sessionId, planId, decision, feedback, commandId) }

    suspend fun goalCommand(
        sessionId: String,
        command: String,
        objective: String? = null,
        tokenBudget: Long? = null,
        commandId: String? = null,
    ): String = io { ffi.goalCommand(sessionId, command, objective, tokenBudget, commandId) }

    // ----- queue -----------------------------------------------------------

    suspend fun getQueueJson(sessionId: String): String = io { ffi.getQueueJson(sessionId) }

    suspend fun cancelQueued(sessionId: String, clientMessageId: String): String =
        io { ffi.cancelQueued(sessionId, clientMessageId) }

    suspend fun steerQueued(sessionId: String, clientMessageId: String): String =
        io { ffi.steerQueued(sessionId, clientMessageId) }

    // ----- search / usage / models / devices ------------------------------

    suspend fun searchJson(q: String, limit: UInt? = null, sessionId: String? = null): String =
        io { ffi.searchJson(q, limit, sessionId) }

    suspend fun searchSessionMessagesJson(sessionId: String, q: String, limit: UInt? = null): String =
        io { ffi.searchSessionMessagesJson(sessionId, q, limit) }

    suspend fun usageSummaryJson(
        sessionId: String? = null,
        fromMs: Long? = null,
        toMs: Long? = null,
        namespace: String? = null,
    ): String = io { ffi.usageSummaryJson(sessionId, fromMs, toMs, namespace) }

    suspend fun listModelsJson(agent: String? = null): String = io { ffi.listModelsJson(agent) }

    suspend fun registerDevice(platform: String, pushToken: String, deviceId: String? = null): String =
        io { ffi.registerDevice(platform, pushToken, deviceId) }

    /**
     * Register (upsert) a native push device with its E2E key
     * (`pushKey` = Base64 of the 32-byte `berry-push-v1` key) so the hub
     * encrypts every notification for it. `platform` is `android` or `ios`;
     * `namespace` is admin-only (users are pinned to their own namespace).
     */
    suspend fun registerNativeDevice(
        platform: String,
        pushToken: String,
        pushKey: String,
        deviceId: String? = null,
        namespace: String? = null,
    ): String = io { ffi.registerNativeDevice(platform, pushToken, deviceId, pushKey, namespace) }

    suspend fun listDevicesJson(): String = io { ffi.listDevicesJson() }

    suspend fun deleteDevice(id: String) = io { ffi.deleteDevice(id) }

    // ----- outbox ----------------------------------------------------------

    suspend fun outboxJson(): String = io { ffi.outboxJson() }

    suspend fun retryPrompt(clientMessageId: String): String = io { ffi.retryPrompt(clientMessageId) }

    suspend fun retryOutboxJson(): String = io { ffi.retryOutboxJson() }

    suspend fun removeOutboxEntry(clientMessageId: String): Boolean =
        io { ffi.removeOutboxEntry(clientMessageId) }

    suspend fun clearOutbox(): UInt = io { ffi.clearOutbox() }

    override fun close() {
        ffi.clearListener()
    }

    companion object {
        /** Create an in-memory client (no persistence). */
        fun create(config: BerryCoreConfig): BerryCoreClient = BerryCoreClient(
            BerryClientFfi(
                BerryClientConfigFfi(
                    httpUrl = config.httpUrl,
                    wsUrl = config.wsUrl,
                    clientToken = config.clientToken,
                    clientVersion = config.clientVersion,
                )
            )
        )

        /**
         * Create a client backed by the bundled SQLite store at [dbPath]
         * (file created with its schema when missing). State, per-session rows
         * and the outbox (attachments included) survive a process restart.
         */
        fun open(config: BerryCoreConfig, dbPath: String): BerryCoreClient {
            File(dbPath).parentFile?.mkdirs()
            return BerryCoreClient(
                BerryClientFfi.open(
                    BerryClientConfigFfi(
                        httpUrl = config.httpUrl,
                        wsUrl = config.wsUrl,
                        clientToken = config.clientToken,
                        clientVersion = config.clientVersion,
                    ),
                    dbPath,
                )
            )
        }
    }
}

private suspend fun <T> io(block: suspend () -> T): T = withContext(Dispatchers.IO) { block() }

/** Config for a [BerryCoreTerminal] (`/ws/v1/terminal`). */
data class BerryCoreTerminalConfig(
    val httpUrl: String,
    val wsUrl: String,
    val clientToken: String,
    val sessionId: String,
)

/** One terminal event: `opening` / `ready` / `output` / `exit` / `error` / `disconnected`. */
data class BerryCoreTerminalEvent(val kind: String, val payloadJson: String)

/**
 * Kotlin wrapper around [TerminalClientFfi]: a PTY channel for one session.
 * `connect(cols, rows)` returns immediately; events arrive on [events]
 * (and a listener callback). `output` events carry decoded UTF-8 text
 * (`{"type":"output","terminalId":"...","data":"..."}`).
 */
class BerryCoreTerminal private constructor(private val ffi: TerminalClientFfi) : AutoCloseable {
    private val _events = MutableSharedFlow<BerryCoreTerminalEvent>(extraBufferCapacity = 512)
    val events: SharedFlow<BerryCoreTerminalEvent> = _events.asSharedFlow()

    private val listener = object : TerminalListener {
        override fun onEvent(kind: String, payloadJson: String) {
            _events.tryEmit(BerryCoreTerminalEvent(kind, payloadJson))
        }
    }

    init {
        ffi.setListener(listener)
    }

    suspend fun connect(cols: UInt, rows: UInt) = io { ffi.connect(cols.toUShort(), rows.toUShort()) }

    suspend fun write(data: String) = io { ffi.write(data) }

    suspend fun resize(cols: UInt, rows: UInt) =
        io { ffi.resize(cols.toUShort(), rows.toUShort()) }

    /** Close the PTY (hub kills the process) and stop the channel. */
    suspend fun closeTerminal() = io { ffi.closeTerminal() }

    fun terminalId(): String? = ffi.terminalId()

    fun isConnected(): Boolean = ffi.isConnected()

    override fun close() {
        ffi.clearListener()
    }

    companion object {
        fun create(config: BerryCoreTerminalConfig): BerryCoreTerminal = BerryCoreTerminal(
            TerminalClientFfi(
                TerminalConfigFfi(
                    httpUrl = config.httpUrl,
                    wsUrl = config.wsUrl,
                    clientToken = config.clientToken,
                    sessionId = config.sessionId,
                )
            )
        )
    }
}


/**
 * What the `:core:data` core-backed session store needs from the Rust core
 * ([BerryCoreClient]); the store's tests substitute a fake source.
 */
interface CoreSessionSource {
    val notifications: SharedFlow<BerryCoreNotification>
    suspend fun listSessionsFilteredJson(queryJson: String): String
    suspend fun getSessionJson(id: String): String
    suspend fun patchSessionJson(id: String, patchJson: String): String
    suspend fun deleteSession(id: String)
    suspend fun suggestSessionTitle(id: String): String
    suspend fun listMachinesJson(): String
    suspend fun snapshotJson(): String
    suspend fun sessionViewJson(sessionId: String): String?
    suspend fun syncFromSnapshotLightJson(sessionId: String): String
    /** Flush the core's whole state into its SQLite store (background / teardown). */
    suspend fun savePersistedState() {}
}

/** [CoreSessionSource] over a [BerryCoreClient]. */
class BerryCoreSessionSource(private val client: BerryCoreClient) : CoreSessionSource {
    override val notifications: SharedFlow<BerryCoreNotification> get() = client.notifications

    override suspend fun listSessionsFilteredJson(queryJson: String): String =
        client.listSessionsFilteredJson(queryJson)

    override suspend fun getSessionJson(id: String): String = client.getSessionJson(id)

    override suspend fun patchSessionJson(id: String, patchJson: String): String =
        client.patchSessionJson(id, patchJson)

    override suspend fun deleteSession(id: String) = client.deleteSession(id)

    override suspend fun suggestSessionTitle(id: String): String = client.suggestSessionTitle(id)

    override suspend fun listMachinesJson(): String = client.listMachinesJson()

    override suspend fun snapshotJson(): String = client.snapshotJson()

    override suspend fun sessionViewJson(sessionId: String): String? = client.sessionViewJson(sessionId)

    override suspend fun syncFromSnapshotLightJson(sessionId: String): String =
        client.syncFromSnapshotLightJson(sessionId)

    override suspend fun savePersistedState() = client.savePersistedState()
}


/**
 * What the `:core:data` core-backed message window needs from the Rust core
 * ([BerryCoreClient]); the message-window tests substitute a fake source.
 */
interface CoreMessagesSource {
    suspend fun listMessagesJson(sessionId: String, queryJson: String): String
    suspend fun messageContextJson(sessionId: String, messageId: String, before: Int?, after: Int?): String
    suspend fun messageStatesJson(sessionId: String, localIdsJson: String): String
    suspend fun deleteMessageJson(sessionId: String, messageId: String): String
    suspend fun searchSessionMessagesJson(sessionId: String, q: String, limit: UInt?): String
}

/** [CoreMessagesSource] over a [BerryCoreClient]. */
class BerryCoreMessagesSource(private val client: BerryCoreClient) : CoreMessagesSource {
    override suspend fun listMessagesJson(sessionId: String, queryJson: String): String =
        client.listMessagesJson(sessionId, queryJson)

    override suspend fun messageContextJson(sessionId: String, messageId: String, before: Int?, after: Int?): String =
        client.messageContextJson(sessionId, messageId, before, after)

    override suspend fun messageStatesJson(sessionId: String, localIdsJson: String): String =
        client.messageStatesJson(sessionId, localIdsJson)

    override suspend fun deleteMessageJson(sessionId: String, messageId: String): String =
        client.deleteMessageJson(sessionId, messageId)

    override suspend fun searchSessionMessagesJson(sessionId: String, q: String, limit: UInt?): String =
        client.searchSessionMessagesJson(sessionId, q, limit)
}

/**
 * What the `:core:data` event bridge ([CoreHubStream][app.berry.data.core.CoreHubStream])
 * needs from the Rust core ([BerryCoreClient]): connection status, core
 * notifications (state changes / events / list changes) and the session
 * view + subscribe/reconnect commands. Tests substitute a fake source.
 */
interface CoreStreamSource {
    val notifications: SharedFlow<BerryCoreNotification>
    /** `"connected"` / `"disconnected"` (core connection status). */
    val connectionStatus: StateFlow<String>
    suspend fun sessionViewJson(sessionId: String): String?
    suspend fun syncFromSnapshotLightJson(sessionId: String): String
    suspend fun openSession(sessionId: String, afterEpoch: Long? = null, afterSeq: Long? = null): String
    suspend fun subscribeNamespace(namespace: String? = null)
    suspend fun unsubscribeNamespace()
    suspend fun reconnectNow()
    /** Keep the WebSocket alive across drops (re-subscribes remembered sessions). */
    suspend fun connectPersistent()
    /** Stop streaming a session (sends `client.unsubscribe` and forgets it). */
    suspend fun closeSession(sessionId: String)
    /** Tell the hub whether the app is on screen (`client.visibility`). */
    suspend fun setVisibility(visible: Boolean)
}

/** [CoreStreamSource] over a [BerryCoreClient]. */
class BerryCoreStreamSource(private val client: BerryCoreClient) : CoreStreamSource {
    override val notifications: SharedFlow<BerryCoreNotification> get() = client.notifications
    override val connectionStatus: StateFlow<String> get() = client.connectionStatus

    override suspend fun sessionViewJson(sessionId: String): String? = client.sessionViewJson(sessionId)

    override suspend fun syncFromSnapshotLightJson(sessionId: String): String =
        client.syncFromSnapshotLightJson(sessionId)

    override suspend fun openSession(sessionId: String, afterEpoch: Long?, afterSeq: Long?): String =
        client.openSession(sessionId, afterEpoch, afterSeq)

    override suspend fun subscribeNamespace(namespace: String?) = client.subscribeNamespace(namespace)

    override suspend fun unsubscribeNamespace() = client.unsubscribeNamespace()

    override suspend fun reconnectNow() = client.connectWithReconnect()

    override suspend fun connectPersistent() = client.connectPersistent()

    override suspend fun closeSession(sessionId: String) {
        runCatching { client.wsUnsubscribe(sessionId) }
    }

    override suspend fun setVisibility(visible: Boolean) = client.setVisibility(visible)
}

// ---------------------------------------------------------------------------
// W1-07 Presenters + strongly-typed incremental TimelinePatch (W3-03)
// ---------------------------------------------------------------------------

/**
 * One strongly-typed incremental timeline operation crossing UniFFI from the
 * Rust kernel's `TimelinePresenter` (`2.2-W1-07`). The Android twin of the
 * Web Wasm `TimelinePatch`; a streaming delta carries only its text, never the
 * whole transcript.
 */
sealed interface BerryTimelineOp {
    data class AppendText(
        val rowKey: String,
        val delta: String,
        val offset: ULong,
        val revision: ULong,
        val rowHash: String,
    ) : BerryTimelineOp

    data class UpsertItem(
        val rowKey: String,
        val rowHash: String,
        val itemJson: String,
    ) : BerryTimelineOp

    data class RemoveItem(val rowKey: String) : BerryTimelineOp

    data class ToolInline(
        val rowKey: String,
        val callId: String,
        val rowHash: String,
        val itemJson: String,
    ) : BerryTimelineOp

    data class Streaming(
        val rowKey: String,
        val streamId: String?,
        val rowHash: String,
        val itemJson: String,
    ) : BerryTimelineOp

    data class Usage(
        val usageJson: String?,
        val rateLimitJson: String?,
        val roundSummaryJson: String?,
    ) : BerryTimelineOp

    data class Status(val statusJson: String) : BerryTimelineOp

    data class Reset(val epoch: Long, val reason: String?) : BerryTimelineOp
}

/** One incremental timeline patch from the Rust presenter (`TimelinePatchFfi`). */
data class BerryTimelinePatch(
    val sessionId: String,
    val epoch: Long,
    val headSeq: Long,
    val resync: Boolean,
    val ops: List<BerryTimelineOp>,
)

private fun TimelinePatchFfi.toKotlin(): BerryTimelinePatch = BerryTimelinePatch(
    sessionId = sessionId,
    epoch = epoch,
    headSeq = headSeq,
    resync = resync,
    ops = ops.map { op ->
        when (op) {
            is TimelinePatchOpFfi.AppendText -> BerryTimelineOp.AppendText(
                rowKey = op.rowKey,
                delta = op.delta,
                offset = op.offset,
                revision = op.revision,
                rowHash = op.rowHash,
            )
            is TimelinePatchOpFfi.UpsertItem -> BerryTimelineOp.UpsertItem(
                rowKey = op.rowKey,
                rowHash = op.rowHash,
                itemJson = op.itemJson,
            )
            is TimelinePatchOpFfi.RemoveItem -> BerryTimelineOp.RemoveItem(op.rowKey)
            is TimelinePatchOpFfi.ToolInline -> BerryTimelineOp.ToolInline(
                rowKey = op.rowKey,
                callId = op.callId,
                rowHash = op.rowHash,
                itemJson = op.itemJson,
            )
            is TimelinePatchOpFfi.Streaming -> BerryTimelineOp.Streaming(
                rowKey = op.rowKey,
                streamId = op.streamId,
                rowHash = op.rowHash,
                itemJson = op.itemJson,
            )
            is TimelinePatchOpFfi.Usage -> BerryTimelineOp.Usage(
                usageJson = op.usageJson,
                rateLimitJson = op.rateLimitJson,
                roundSummaryJson = op.roundSummaryJson,
            )
            is TimelinePatchOpFfi.Status -> BerryTimelineOp.Status(op.statusJson)
            is TimelinePatchOpFfi.Reset -> BerryTimelineOp.Reset(op.epoch, op.reason)
        }
    },
)

/**
 * Stateful incremental timeline presenter: constructed with the session's
 * initial `SessionView` JSON, then [apply] after each reducer step returns a
 * strongly-typed [BerryTimelinePatch]. Owns a Rust handle — close it with
 * `use {}` / [close].
 */
class BerryCoreTimelinePresenter(
    sessionViewJson: String,
    maxRows: UInt? = null,
) : AutoCloseable {
    private val ffi = TimelinePresenterFfi(sessionViewJson, maxRows)

    fun apply(sessionViewJson: String, changesJson: String): BerryTimelinePatch =
        ffi.apply(sessionViewJson, changesJson).toKotlin()

    fun rowsJson(): String = ffi.rowsJson()

    fun snapshotJson(): String = ffi.snapshotJson()

    override fun close() {
        ffi.close()
    }
}

/**
 * What `:core:data` (and its tests) need from the Rust kernel's six W1-07
 * Presenters over UniFFI (`berry-client-uniffi`): pure view-model JSON plus
 * the stateful incremental timeline presenter. Everything is computed by
 * `berry-client-kernel`; Kotlin only threads IP/Ui callers onto the Rust
 * side and decodes the strongly-typed patch.
 */
interface CorePresenterSource {
    /** Presenter contract version shared by Web/Android/iOS (`PRESENTER_CONTRACT_VERSION`). */
    fun contractVersion(): UInt

    /** `TimelineRenderModel` JSON for a `SessionView` JSON. */
    suspend fun timelineModelJson(sessionViewJson: String, maxRows: UInt? = null): String

    /** `SidebarViewModel` JSON from `SidebarSessionRow[]` + optional `SidebarParams`. */
    suspend fun sidebarJson(rowsJson: String, paramsJson: String? = null): String

    /** `ComposerCapabilityModel` JSON from a `SessionView` + optional models/capabilities. */
    suspend fun composerJson(
        sessionViewJson: String,
        modelsJson: String? = null,
        capabilitiesJson: String? = null,
    ): String

    /** `InteractionPresenter` JSON from a `SessionView`. */
    suspend fun interactionJson(sessionViewJson: String): String

    /** `DraftsOutboxPresenter` JSON from a `SessionView` + optional drafts/outbox. */
    suspend fun draftsOutboxJson(
        sessionViewJson: String,
        draftsJson: String? = null,
        outboxJson: String? = null,
        now: Long? = null,
    ): String

    /** `TurnView` / `PromptWaitView` JSON from a `SessionView`. */
    suspend fun turnViewJson(sessionViewJson: String, now: Long? = null): String

    /** Decode one `berry-push-v1` envelope (`native` layer): `{payload, route}` JSON. */
    suspend fun pushDecodeJson(keyBase64: String, envelopeBase64: String): String

    /** Route a DeepLink URL (`kernel` layer), with optional session/request fallbacks. */
    suspend fun pushRouteJson(url: String, sessionId: String? = null, requestId: String? = null): String

    /** Stateful incremental timeline presenter over the same kernel. */
    fun timelinePresenter(sessionViewJson: String, maxRows: UInt? = null): BerryCoreTimelinePresenter
}

/** [CorePresenterSource] over the generated UniFFI presenter functions. */
object BerryCorePresenters : CorePresenterSource {
    override fun contractVersion(): UInt = presenterContractVersion()

    override suspend fun timelineModelJson(sessionViewJson: String, maxRows: UInt?): String = io {
        presenterTimelineModelJson(sessionViewJson, maxRows)
    }

    override suspend fun sidebarJson(rowsJson: String, paramsJson: String?): String = io {
        presenterSidebarJson(rowsJson, paramsJson)
    }

    override suspend fun composerJson(
        sessionViewJson: String,
        modelsJson: String?,
        capabilitiesJson: String?,
    ): String = io { presenterComposerJson(sessionViewJson, modelsJson, capabilitiesJson) }

    override suspend fun interactionJson(sessionViewJson: String): String = io {
        presenterInteractionJson(sessionViewJson)
    }

    override suspend fun draftsOutboxJson(
        sessionViewJson: String,
        draftsJson: String?,
        outboxJson: String?,
        now: Long?,
    ): String = io { presenterDraftsOutboxJson(sessionViewJson, draftsJson, outboxJson, now) }

    override suspend fun turnViewJson(sessionViewJson: String, now: Long?): String = io {
        presenterTurnViewJson(sessionViewJson, now)
    }

    override suspend fun pushDecodeJson(keyBase64: String, envelopeBase64: String): String = io {
        presenterPushDecodeJson(keyBase64, envelopeBase64)
    }

    override suspend fun pushRouteJson(
        url: String,
        sessionId: String?,
        requestId: String?,
    ): String = io { presenterPushRouteJson(url, sessionId, requestId) }

    override fun timelinePresenter(sessionViewJson: String, maxRows: UInt?): BerryCoreTimelinePresenter =
        BerryCoreTimelinePresenter(sessionViewJson, maxRows)
}
