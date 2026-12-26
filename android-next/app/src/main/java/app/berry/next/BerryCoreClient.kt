package app.berry.next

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

/**
 * Thin config wrapper: one server address → REST + WS URLs.
 * `wsUrl` carries no token: the Rust core appends `?token=` itself.
 */
data class BerryConfig(
    val httpUrl: String,
    val wsUrl: String,
    val clientToken: String,
    val clientVersion: String = DEFAULT_CLIENT_VERSION,
) {
    companion object {
        const val DEFAULT_CLIENT_VERSION = "berry-android-next/0.1.0"

        fun fromServer(serverUrl: String, token: String): BerryConfig {
            val http = normalizeHttpUrl(serverUrl)
            return BerryConfig(
                httpUrl = http,
                wsUrl = deriveWsUrl(http),
                clientToken = token,
            )
        }

        fun normalizeHttpUrl(raw: String): String {
            var value = raw.trim()
            while (value.endsWith("/")) value = value.dropLast(1)
            if (!value.contains("://")) value = "https://$value"
            return value
        }

        fun deriveWsUrl(httpUrl: String): String = when {
            httpUrl.startsWith("https://") -> "wss://" + httpUrl.removePrefix("https://") + "/ws/v1/client"
            httpUrl.startsWith("http://") -> "ws://" + httpUrl.removePrefix("http://") + "/ws/v1/client"
            else -> httpUrl + "/ws/v1/client"
        }
    }
}

/**
 * One `ClientListener.onNotification(kind, payloadJson)` callback forwarded from
 * a Rust tokio worker thread. `kind` is one of `state_changes`, `hub_frame`,
 * `connected`, `disconnected`, `error`.
 */
data class BerryNotification(val kind: String, val payloadJson: String)

/**
 * Thin wrapper around the UniFFI-generated [BerryClientFfi].
 *
 * - All state machine / REST / WS / SSE / reconnect / outbox logic lives in Rust
 *   (`berry-client-core`); this class only arranges arguments and threads.
 * - `ClientListener.onNotification` fires on a Rust worker thread: callbacks only
 *   write to [connectionStatus] (`MutableStateFlow`) and `tryEmit` into
 *   [notifications] (`MutableSharedFlow`), both thread-safe.
 * - Every FFI call runs on [Dispatchers.IO]: the generated binding uses JNA direct
 *   mapping (`Native.register`), and both library loading and network I/O are
 *   blocking. Sync state reads (`snapshotJson`, `sessionViewJson`) are `suspend`
 *   for the same reason.
 */
class BerryCoreClient(config: BerryConfig) : AutoCloseable {
    private val _notifications = MutableSharedFlow<BerryNotification>(extraBufferCapacity = 128)
    val notifications: SharedFlow<BerryNotification> = _notifications.asSharedFlow()

    private val _connectionStatus = MutableStateFlow("disconnected")
    val connectionStatus: StateFlow<String> = _connectionStatus.asStateFlow()

    private val ffi: BerryClientFfi = BerryClientFfi(
        BerryClientConfigFfi(
            httpUrl = config.httpUrl,
            wsUrl = config.wsUrl,
            clientToken = config.clientToken,
            clientVersion = config.clientVersion,
        )
    )

    private val listener = object : ClientListener {
        override fun onNotification(kind: String, payloadJson: String) {
            when (kind) {
                "connected" -> _connectionStatus.value = "connected"
                "disconnected" -> _connectionStatus.value = "disconnected"
            }
            _notifications.tryEmit(BerryNotification(kind, payloadJson))
        }
    }

    init {
        ffi.setListener(listener)
    }

    // ----- connection -----

    /** Connect WS with automatic reconnect + heartbeat. */
    suspend fun connect() = io { ffi.connectWsWithReconnect() }

    /** Single-shot connect (no auto reconnect; production uses [connect]). */
    suspend fun connectOnce() = io { ffi.connectWs() }

    suspend fun disconnect() = io { ffi.disconnectWs() }

    /** Stop WebSocket + reconnect loop + every SSE task. */
    suspend fun shutdown() = io { ffi.shutdown() }

    // ----- core state reads (in-memory state machine) -----

    suspend fun snapshotJson(): String = io { ffi.snapshotJson() }

    suspend fun sessionViewJson(sessionId: String): String? = io { ffi.sessionViewJson(sessionId) }

    // ----- sessions -----

    suspend fun listSessionsJson(limit: UInt? = 50u): String = io { ffi.listSessionsJson(limit) }

    /**
     * `GET /api/v1/machines` → `MachineListResponse` JSON
     * (`{machines: [{id, namespace, name, runnerVersion, capabilities,
     * onlineState, lastSeenAt, createdAt, updatedAt}]}`).
     */
    suspend fun listMachinesJson(): String = io { ffi.listMachinesJson() }

    /**
     * `POST /api/v1/sessions` with body `{machineId, agent, cwd?, tag?, model?}`
     * (blank optionals omitted) → created `SessionDto` JSON. Hub errors keep
     * their `code` in the thrown message (`invalid_request` /
     * `runner_unavailable` / `namespace_forbidden` ...).
     */
    suspend fun createSessionJson(
        machineId: String,
        agent: String,
        cwd: String? = null,
        tag: String? = null,
        model: String? = null,
    ): String = io { ffi.createSessionJson(machineId, agent, cwd, tag, model) }

    /** REST snapshot catch-up; returns the number of recent events applied. */
    suspend fun syncFromSnapshot(sessionId: String): UInt = io { ffi.syncFromSnapshot(sessionId) }

    /** Subscribe over the WebSocket (`client.subscribe`); returns `{"requestId":"..."}`. */
    suspend fun subscribe(sessionId: String, afterEpoch: Long? = null, afterSeq: Long? = null): String =
        io { ffi.openSession(sessionId, afterEpoch, afterSeq) }

    /** SSE fallback stream with auto reconnect + cursor resume. */
    suspend fun subscribeSse(sessionId: String, afterEpoch: Long? = null, afterSeq: Long? = null) =
        io { ffi.connectSseWithReconnect(sessionId, afterEpoch, afterSeq) }

    suspend fun disconnectSse(sessionId: String) = io { ffi.disconnectSse(sessionId) }

    // ----- prompt / turn / approvals -----

    /** `POST .../prompt` → `PromptAck` JSON (`state`: `dispatched` | `queued`). */
    suspend fun sendPrompt(sessionId: String, prompt: String, clientMessageId: String? = null): String =
        io { ffi.sendPrompt(sessionId, prompt, clientMessageId) }

    suspend fun cancel(sessionId: String, reason: String? = null) = io { ffi.cancel(sessionId, reason) }

    /** `POST .../permissions/{requestId}` → `CommandResponse` JSON. */
    suspend fun respondPermission(
        sessionId: String,
        requestId: String,
        optionId: String?,
        payloadJson: String? = null,
    ): String = io { ffi.respondPermission(sessionId, requestId, optionId, payloadJson) }

    /** `POST .../questions/{requestId}` → `CommandResponse` JSON. `answersJson == null` declines. */
    suspend fun respondQuestion(
        sessionId: String,
        requestId: String,
        answersJson: String? = null,
        commandId: String? = null,
    ): String = io { ffi.respondQuestion(sessionId, requestId, answersJson, commandId) }

    // ----- mode / goal / plan (D-03 / D-05 / D-06) + snapshot state -----

    /**
     * `POST .../mode` → `SetSessionModeResponse` JSON
     * (`{session, mode, dispatched, commandId}`). At least one of
     * [permissionMode] / [interactionMode] is required; hub errors keep their
     * `code` in the thrown message (`invalid_permission_mode` / 409 etc.).
     */
    suspend fun setSessionMode(
        sessionId: String,
        permissionMode: String? = null,
        interactionMode: String? = null,
        commandId: String? = null,
    ): String = io { ffi.setSessionMode(sessionId, permissionMode, interactionMode, commandId) }

    /**
     * `POST .../goal` → `GoalCommandResponse` JSON
     * (`{commandId, command, state, goal?, eventIds}`). [command] is
     * `set` | `show` | `clear` | `pause` | `resume`.
     */
    suspend fun goalCommand(
        sessionId: String,
        command: String,
        objective: String? = null,
        tokenBudget: Long? = null,
        commandId: String? = null,
    ): String = io { ffi.goalCommand(sessionId, command, objective, tokenBudget, commandId) }

    /**
     * `POST .../plan/approve` → `PlanResponseResponse` JSON
     * (`{commandId, planId, decision, state, plan?, eventIds}`). [decision] is
     * `approve` | `reject`.
     */
    suspend fun respondPlan(
        sessionId: String,
        planId: String,
        decision: String,
        feedback: String? = null,
        commandId: String? = null,
    ): String = io { ffi.respondPlan(sessionId, planId, decision, feedback, commandId) }

    /**
     * Overlay a hub snapshot `state` projection JSON onto a session's local
     * state; returns `StateChange[]` JSON. Invalid JSON throws without
     * touching state.
     */
    suspend fun applySnapshotStateJson(sessionId: String, stateJson: String): String =
        io { ffi.applySnapshotStateJson(sessionId, stateJson) }

    // ----- B9 extras (thin pass-through; UI TODO) -----

    suspend fun searchJson(q: String, limit: UInt? = null, sessionId: String? = null): String =
        io { ffi.searchJson(q, limit, sessionId) }

    suspend fun listModelsJson(agent: String? = null): String = io { ffi.listModelsJson(agent) }

    suspend fun getQueueJson(sessionId: String): String = io { ffi.getQueueJson(sessionId) }

    suspend fun cancelQueued(sessionId: String, clientMessageId: String): String =
        io { ffi.cancelQueued(sessionId, clientMessageId) }

    suspend fun steerQueued(sessionId: String, clientMessageId: String): String =
        io { ffi.steerQueued(sessionId, clientMessageId) }

    suspend fun forkSession(
        sessionId: String,
        uptoSeq: Long? = null,
        tag: String? = null,
        newId: String? = null,
    ): String = io { ffi.forkSession(sessionId, uptoSeq, tag, newId) }

    suspend fun rewindSession(sessionId: String, toSeq: Long): String = io { ffi.rewindSession(sessionId, toSeq) }

    suspend fun replaySessionJson(
        sessionId: String,
        afterEpoch: Long? = null,
        afterSeq: Long? = null,
        maxPages: UInt? = null,
    ): String = io { ffi.replaySessionJson(sessionId, afterEpoch, afterSeq, maxPages) }

    suspend fun outboxJson(): String = io { ffi.outboxJson() }

    suspend fun retryPrompt(clientMessageId: String): String = io { ffi.retryPrompt(clientMessageId) }

    suspend fun retryOutboxJson(): String = io { ffi.retryOutboxJson() }

    suspend fun registerDevice(platform: String, pushToken: String, deviceId: String? = null): String =
        io { ffi.registerDevice(platform, pushToken, deviceId) }

    suspend fun listDevicesJson(): String = io { ffi.listDevicesJson() }

    suspend fun deleteDevice(id: String) = io { ffi.deleteDevice(id) }

    override fun close() {
        runCatching { ffi.clearListener() }
        runCatching { ffi.close() }
    }

    private suspend fun <T> io(block: suspend () -> T): T = withContext(Dispatchers.IO) { block() }

    companion object {
        init {
            // jniLibs/<abi>/libberry_client_uniffi.so is loaded by JNA's Native.register
            // as well; preloading here turns a missing ABI into a clear log line.
            runCatching { System.loadLibrary("berry_client_uniffi") }
        }
    }
}
