package app.berry.next

import android.content.SharedPreferences
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import app.berry.next.ui.ChatScreen
import app.berry.next.ui.LoginScreen
import app.berry.next.ui.SessionListScreen
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.yield
import org.json.JSONObject
import uniffi.berry_client_uniffi.ClientFfiException
import java.util.UUID

sealed interface BerryScreen {
    data object Login : BerryScreen
    data object Sessions : BerryScreen
    data class Chat(val sessionId: String) : BerryScreen
}

data class BerryUiState(
    val screen: BerryScreen = BerryScreen.Login,
    val serverUrl: String = "https://berry.ucyy.cn",
    val token: String = "",
    val authBusy: Boolean = false,
    val authError: String? = null,
    val connectionStatus: String = "未连接",
    val connectionError: String? = null,
    val hubVersion: String? = null,
    val sessions: List<SessionSummary> = emptyList(),
    val sessionsLoading: Boolean = false,
    // Machines + new session (B10c)
    val machines: List<MachineInfo> = emptyList(),
    val machinesLoading: Boolean = false,
    val machinesError: String? = null,
    val newSessionVisible: Boolean = false,
    val newSessionBusy: Boolean = false,
    val newSessionError: String? = null,
    val currentSessionId: String? = null,
    val currentView: SessionView? = null,
    val actionError: String? = null,
    val sending: Boolean = false,
    // Mode / goal / plan action status (per section, mirrors web-next).
    val modeBusy: Boolean = false,
    val modeError: String? = null,
    val modeNote: String? = null,
    val goalBusy: Boolean = false,
    val goalError: String? = null,
    val goalNote: String? = null,
    val planBusy: Boolean = false,
    val planError: String? = null,
    val planNote: String? = null,
)

/** Root composable: switches between login / session list / chat. */
@Composable
fun BerryApp(model: BerryAppModel) {
    val state by model.state.collectAsState()
    when (val screen = state.screen) {
        BerryScreen.Login -> LoginScreen(
            state = state,
            onServerChange = model::setServerUrl,
            onTokenChange = model::setToken,
            onTokenLogin = model::signInWithToken,
            onPasswordLogin = model::signInWithPassword,
        )

        BerryScreen.Sessions -> SessionListScreen(
            state = state,
            onRefresh = model::refreshSessions,
            onOpenSession = model::openSession,
            onSignOut = model::signOut,
            onRefreshMachines = model::refreshMachines,
            onNewSession = model::openNewSession,
            onDismissNewSession = model::dismissNewSession,
            onCreateSession = model::createSession,
        )

        is BerryScreen.Chat -> ChatScreen(
            state = state,
            onBack = model::leaveSession,
            onSend = model::sendPrompt,
            onCancelTurn = model::cancelTurn,
            onRespondPermission = model::respondPermission,
            onAnswerQuestion = model::answerQuestion,
            onDeclineQuestion = model::declineQuestion,
            onApplyMode = model::applySessionMode,
            onGoalCommand = model::goalCommand,
            onRespondPlan = model::respondPlan,
        )
    }
}

/**
 * Navigation + app state holder (thin shell over [BerryCoreClient]).
 * All user actions launch coroutines on [scope]; state lives in [state].
 *
 * When [prefs] is supplied the server URL + bearer token are persisted across
 * restarts (plain SharedPreferences; not encrypted) and a saved token is
 * re-validated / reconnected on start.
 */
class BerryAppModel(
    private val scope: CoroutineScope,
    private val prefs: SharedPreferences? = null,
) {
    private val _state = MutableStateFlow(BerryUiState())
    val state: StateFlow<BerryUiState> = _state.asStateFlow()

    private var client: BerryCoreClient? = null
    private var notificationsJob: Job? = null

    init {
        val savedServer = prefs?.getString(KEY_SERVER, null)?.trim().orEmpty()
        val savedToken = prefs?.getString(KEY_TOKEN, null)?.trim().orEmpty()
        if (savedServer.isNotEmpty() || savedToken.isNotEmpty()) {
            _state.update {
                it.copy(
                    serverUrl = savedServer.ifEmpty { it.serverUrl },
                    token = savedToken,
                )
            }
        }
        if (savedServer.isNotEmpty() && savedToken.isNotEmpty()) {
            scope.launch { doSignInWithToken() }
        }
    }

    private fun persistAuth(server: String, token: String) {
        prefs?.edit()?.putString(KEY_SERVER, server)?.putString(KEY_TOKEN, token)?.apply()
    }

    private fun clearPersistedToken() {
        prefs?.edit()?.remove(KEY_TOKEN)?.apply()
    }

    // ----- form bindings -----

    fun setServerUrl(value: String) {
        _state.update { it.copy(serverUrl = value) }
    }

    fun setToken(value: String) {
        _state.update { it.copy(token = value) }
    }

    // ----- actions (called from Compose) -----

    fun signInWithToken() {
        scope.launch { doSignInWithToken() }
    }

    fun signInWithPassword(username: String, password: String) {
        scope.launch { doSignInWithPassword(username, password) }
    }

    fun signOut() {
        scope.launch { doSignOut() }
    }

    fun refreshSessions() {
        scope.launch { doRefreshSessions() }
    }

    fun openSession(sessionId: String) {
        scope.launch { doOpenSession(sessionId) }
    }

    fun refreshMachines() {
        scope.launch { doRefreshMachines() }
    }

    /** Show the new-session dialog and refresh the machine list. */
    fun openNewSession() {
        _state.update { it.copy(newSessionVisible = true, newSessionError = null) }
        scope.launch { doRefreshMachines() }
    }

    fun dismissNewSession() {
        _state.update { it.copy(newSessionVisible = false, newSessionError = null) }
    }

    fun createSession(machineId: String, agent: String, cwd: String?, tag: String?, model: String?) {
        scope.launch { doCreateSession(machineId, agent, cwd, tag, model) }
    }

    fun leaveSession() {
        scope.launch { doLeaveSession() }
    }

    fun sendPrompt(text: String) {
        scope.launch { doSendPrompt(text) }
    }

    fun cancelTurn() {
        scope.launch { doCancelTurn() }
    }

    fun respondPermission(requestId: String, optionId: String) {
        scope.launch { doRespondPermission(requestId, optionId) }
    }

    fun answerQuestion(requestId: String, text: String) {
        scope.launch { doAnswerQuestion(requestId, text) }
    }

    fun declineQuestion(requestId: String) {
        scope.launch { doDeclineQuestion(requestId) }
    }

    fun applySessionMode(permissionMode: String?, interactionMode: String?) {
        scope.launch { doApplySessionMode(permissionMode, interactionMode) }
    }

    fun goalCommand(command: String, objective: String?, tokenBudget: Long?, onSuccess: () -> Unit) {
        scope.launch { doGoalCommand(command, objective, tokenBudget, onSuccess) }
    }

    fun respondPlan(planId: String, decision: String, feedback: String?, onSuccess: () -> Unit) {
        scope.launch { doRespondPlan(planId, decision, feedback, onSuccess) }
    }

    /** Called from `DisposableEffect` when the activity composition is disposed. */
    fun close() {
        notificationsJob?.cancel()
        notificationsJob = null
        runCatching { client?.close() }
        client = null
    }

    // ----- login / connection -----

    private suspend fun doSignInWithToken() {
        val server = BerryConfig.normalizeHttpUrl(_state.value.serverUrl)
        val token = _state.value.token.trim()
        if (server.isEmpty() || token.isEmpty()) {
            _state.update { it.copy(authError = "请填写服务器地址和 Token") }
            return
        }
        _state.update { it.copy(authBusy = true, authError = null) }
        val me = runCatching { withContext(Dispatchers.IO) { BerryAuthClient.me(server, token) } }
        if (me.isFailure) {
            _state.update { it.copy(authBusy = false, authError = describe(me.exceptionOrNull())) }
            return
        }
        connect(server, token)
    }

    private suspend fun doSignInWithPassword(username: String, password: String) {
        val server = BerryConfig.normalizeHttpUrl(_state.value.serverUrl)
        val name = username.trim()
        if (server.isEmpty() || name.isEmpty() || password.isEmpty()) {
            _state.update { it.copy(authError = "请填写服务器地址、用户名和密码") }
            return
        }
        _state.update { it.copy(authBusy = true, authError = null) }
        val loginResult = runCatching { withContext(Dispatchers.IO) { BerryAuthClient.login(server, name, password) } }
        val login = loginResult.getOrNull()
        if (login == null) {
            _state.update { it.copy(authBusy = false, authError = describe(loginResult.exceptionOrNull())) }
            return
        }
        _state.update { it.copy(token = login.accessToken) }
        connect(server, login.accessToken)
    }

    private suspend fun connect(server: String, token: String) {
        teardown()
        try {
            // JNA library load + symbol registration happen in the constructor: keep off the main thread.
            val newClient = withContext(Dispatchers.IO) { BerryCoreClient(BerryConfig.fromServer(server, token)) }
            client = newClient
            _state.update { it.copy(connectionStatus = "连接中…", connectionError = null) }
            notificationsJob = scope.launch {
                newClient.notifications.collect { notification -> handleNotification(notification) }
            }
            // Let the SharedFlow collector subscribe before `connected` can fire.
            yield()
            newClient.connect()
            _state.update {
                it.copy(
                    authBusy = false,
                    screen = BerryScreen.Sessions,
                    connectionStatus = "已连接",
                )
            }
            persistAuth(server, token)
            doRefreshSessions()
            doRefreshMachines()
        } catch (t: Throwable) {
            teardown()
            _state.update {
                it.copy(
                    authBusy = false,
                    authError = describe(t),
                    connectionStatus = "未连接",
                )
            }
        }
    }

    private fun teardown() {
        notificationsJob?.cancel()
        notificationsJob = null
        runCatching { client?.close() }
        client = null
    }

    private suspend fun doSignOut() {
        teardown()
        clearPersistedToken()
        _state.update {
            BerryUiState(serverUrl = it.serverUrl, token = "", screen = BerryScreen.Login)
        }
    }

    // ----- core notifications -----

    private suspend fun handleNotification(notification: BerryNotification) {
        when (notification.kind) {
            "connected" -> {
                val info = runCatching { JSONObject(notification.payloadJson) }.getOrNull()
                _state.update {
                    it.copy(
                        connectionStatus = "已连接",
                        connectionError = null,
                        hubVersion = info?.optString("hubVersion")?.ifEmpty { null },
                    )
                }
            }

            "disconnected" -> _state.update { it.copy(connectionStatus = "已断开") }

            "error" -> {
                val message = runCatching { JSONObject(notification.payloadJson).optString("message") }
                    .getOrNull()?.ifEmpty { null } ?: notification.payloadJson
                _state.update { it.copy(connectionError = message) }
            }

            "state_changes" -> refreshCurrentView()

            else -> Unit
        }
    }

    private suspend fun refreshCurrentView() {
        val active = client ?: return
        val sessionId = _state.value.currentSessionId ?: return
        val raw = active.sessionViewJson(sessionId) ?: return
        val view = runCatching { parseSessionView(raw) }.getOrNull() ?: return
        _state.update { it.copy(currentView = view) }
        if (view.needsResync) resync(sessionId)
    }

    private suspend fun resync(sessionId: String) {
        val active = client ?: return
        try {
            active.syncFromSnapshot(sessionId)
            refreshSessionView(sessionId)
            active.subscribe(sessionId)
        } catch (t: Throwable) {
            _state.update { it.copy(actionError = describe(t)) }
        }
    }

    // ----- sessions -----

    private suspend fun doRefreshSessions() {
        val active = client ?: return
        _state.update { it.copy(sessionsLoading = true) }
        try {
            val sessions = parseSessionList(active.listSessionsJson(50u))
            _state.update { it.copy(sessions = sessions, sessionsLoading = false, actionError = null) }
        } catch (t: Throwable) {
            _state.update { it.copy(sessionsLoading = false, actionError = describe(t)) }
        }
    }

    private suspend fun doRefreshMachines() {
        val active = client ?: return
        _state.update { it.copy(machinesLoading = true, machinesError = null) }
        try {
            val machines = parseMachineList(active.listMachinesJson())
            _state.update { it.copy(machines = machines, machinesLoading = false) }
        } catch (t: Throwable) {
            _state.update { it.copy(machinesLoading = false, machinesError = describe(t)) }
        }
    }

    /**
     * Create a session on the selected machine (`POST /api/v1/sessions`) and
     * open it in chat. Errors (e.g. 409 runner_unavailable / 400 invalid) stay
     * in the dialog's `newSessionError`.
     */
    private suspend fun doCreateSession(
        machineId: String,
        agent: String,
        cwd: String?,
        tag: String?,
        model: String?,
    ) {
        val active = client ?: return
        val machine = machineId.trim()
        val agentName = agent.trim()
        if (machine.isEmpty()) {
            _state.update { it.copy(newSessionError = "请选择一台机器") }
            return
        }
        if (agentName.isEmpty()) {
            _state.update { it.copy(newSessionError = "请填写 agent（如 claude / codex）") }
            return
        }
        _state.update { it.copy(newSessionBusy = true, newSessionError = null) }
        try {
            val raw = active.createSessionJson(
                machineId = machine,
                agent = agentName,
                cwd = cwd?.trim()?.takeIf { it.isNotEmpty() },
                tag = tag?.trim()?.takeIf { it.isNotEmpty() },
                model = model?.trim()?.takeIf { it.isNotEmpty() },
            )
            val created = parseCreatedSession(raw)
            if (created == null) {
                _state.update {
                    it.copy(newSessionBusy = false, newSessionError = "创建成功但响应缺少会话 id")
                }
                return
            }
            _state.update { st ->
                st.copy(
                    newSessionBusy = false,
                    newSessionVisible = false,
                    newSessionError = null,
                    sessions = listOf(created) + st.sessions.filter { it.id != created.id },
                )
            }
            doRefreshSessions()
            doOpenSession(created.id)
        } catch (t: Throwable) {
            _state.update { it.copy(newSessionBusy = false, newSessionError = describe(t)) }
        }
    }

    private suspend fun doOpenSession(sessionId: String) {
        val active = client ?: return
        _state.update {
            it.copy(
                currentSessionId = sessionId,
                currentView = null,
                actionError = null,
                screen = BerryScreen.Chat(sessionId),
                modeBusy = false,
                modeError = null,
                modeNote = null,
                goalBusy = false,
                goalError = null,
                goalNote = null,
                planBusy = false,
                planError = null,
                planNote = null,
            )
        }
        // 1) REST snapshot catch-up (resets derived state, seats cursor).
        try {
            active.syncFromSnapshot(sessionId)
        } catch (t: Throwable) {
            _state.update { it.copy(actionError = describe(t)) }
        }
        refreshSessionView(sessionId)
        // 2) Subscribe live: WS primary, SSE fallback (core reconnects + resumes cursor).
        try {
            active.subscribe(sessionId)
        } catch (t: Throwable) {
            try {
                active.subscribeSse(sessionId)
            } catch (t2: Throwable) {
                _state.update { it.copy(actionError = describe(t2)) }
            }
        }
    }

    private suspend fun doLeaveSession() {
        val active = client
        val sessionId = _state.value.currentSessionId
        if (active != null && sessionId != null) {
            runCatching { active.disconnectSse(sessionId) }
        }
        _state.update {
            it.copy(
                currentSessionId = null,
                currentView = null,
                actionError = null,
                screen = BerryScreen.Sessions,
                modeBusy = false,
                modeError = null,
                modeNote = null,
                goalBusy = false,
                goalError = null,
                goalNote = null,
                planBusy = false,
                planError = null,
                planNote = null,
            )
        }
        doRefreshSessions()
    }

    // ----- chat actions -----

    private suspend fun doSendPrompt(text: String) {
        val prompt = text.trim()
        val active = client ?: return
        val sessionId = _state.value.currentSessionId ?: return
        if (prompt.isEmpty()) return
        _state.update { it.copy(sending = true, actionError = null) }
        try {
            active.sendPrompt(sessionId, prompt, UUID.randomUUID().toString())
            refreshSessionView(sessionId)
        } catch (t: Throwable) {
            _state.update { it.copy(actionError = describe(t)) }
        } finally {
            _state.update { it.copy(sending = false) }
        }
    }

    private suspend fun doCancelTurn() {
        val active = client ?: return
        val sessionId = _state.value.currentSessionId ?: return
        try {
            active.cancel(sessionId)
        } catch (t: Throwable) {
            _state.update { it.copy(actionError = describe(t)) }
        }
    }

    private suspend fun doRespondPermission(requestId: String, optionId: String) {
        val active = client ?: return
        val sessionId = _state.value.currentSessionId ?: return
        try {
            active.respondPermission(sessionId, requestId, optionId)
            refreshSessionView(sessionId)
        } catch (t: Throwable) {
            _state.update { it.copy(actionError = describe(t)) }
        }
    }

    private suspend fun doAnswerQuestion(requestId: String, text: String) {
        val answer = text.trim()
        val active = client ?: return
        val sessionId = _state.value.currentSessionId ?: return
        if (answer.isEmpty()) return
        val answersJson = JSONObject().put("answer", answer).toString()
        submitQuestion(active, sessionId, requestId, answersJson)
    }

    private suspend fun doDeclineQuestion(requestId: String) {
        val active = client ?: return
        val sessionId = _state.value.currentSessionId ?: return
        // answersJson = null → core sends `answers: null` (decline).
        submitQuestion(active, sessionId, requestId, null)
    }

    private suspend fun submitQuestion(
        active: BerryCoreClient,
        sessionId: String,
        requestId: String,
        answersJson: String?,
    ) {
        try {
            active.respondQuestion(sessionId, requestId, answersJson)
            refreshSessionView(sessionId)
        } catch (t: Throwable) {
            _state.update { it.copy(actionError = describe(t)) }
        }
    }

    private suspend fun refreshSessionView(sessionId: String) {
        val active = client ?: return
        val raw = active.sessionViewJson(sessionId) ?: return
        val view = runCatching { parseSessionView(raw) }.getOrNull() ?: return
        if (_state.value.currentSessionId == sessionId) {
            _state.update { it.copy(currentView = view) }
        }
    }

    // ----- mode / goal / plan actions -----

    private fun currentMode(sessionId: String): CurrentMode {
        val viewMode = _state.value.currentView?.takeIf { it.sessionId == sessionId }?.mode
        val summary = _state.value.sessions.firstOrNull { it.id == sessionId }
        return CurrentMode(
            mode = viewMode?.mode,
            permissionMode = viewMode?.permissionMode ?: summary?.permissionMode,
            interactionMode = viewMode?.interactionMode ?: summary?.interactionMode,
        )
    }

    private suspend fun doApplySessionMode(permissionMode: String?, interactionMode: String?) {
        val active = client ?: return
        val sessionId = _state.value.currentSessionId ?: return
        val current = currentMode(sessionId)
        val nextPermission = permissionMode?.trim()?.takeIf { it.isNotEmpty() }
        val nextInteraction = interactionMode?.trim()?.takeIf { it.isNotEmpty() }
        // Only send the axes that actually changed.
        val sendPermission = nextPermission?.takeIf { it != current.permissionMode }
        val sendInteraction = nextInteraction?.takeIf { it != current.interactionMode }
        if (sendPermission == null && sendInteraction == null) {
            _state.update { it.copy(modeError = "模式未变化：请选择与当前不同的模式", modeNote = null) }
            return
        }
        _state.update { it.copy(modeBusy = true, modeError = null, modeNote = null) }
        try {
            val raw = active.setSessionMode(
                sessionId,
                permissionMode = sendPermission,
                interactionMode = sendInteraction,
            )
            val result = runCatching { parseSetSessionModeResponse(raw) }.getOrNull()
            if (_state.value.currentSessionId != sessionId) return
            val respMode = result?.mode
            val nextMode = SessionMode(
                mode = respMode?.mode ?: current.mode,
                permissionMode = sendPermission ?: respMode?.permissionMode ?: current.permissionMode,
                interactionMode = sendInteraction ?: respMode?.interactionMode ?: current.interactionMode,
            )
            _state.update { st ->
                st.copy(
                    modeBusy = false,
                    modeNote = "已更新模式（${if (result?.dispatched == true) "已下发 runner" else "仅记录到会话"}）",
                    sessions = result?.session?.let { updated ->
                        st.sessions.map { if (it.id == updated.id) updated else it }
                    } ?: st.sessions,
                    currentView = st.currentView?.let { view ->
                        if (view.sessionId == sessionId) view.copy(mode = nextMode) else view
                    },
                )
            }
        } catch (t: Throwable) {
            if (_state.value.currentSessionId == sessionId) {
                _state.update { it.copy(modeBusy = false, modeError = "设置模式失败: ${describe(t)}") }
            }
        }
    }

    private suspend fun doGoalCommand(
        command: String,
        objective: String?,
        tokenBudget: Long?,
        onSuccess: () -> Unit,
    ) {
        val active = client ?: return
        val sessionId = _state.value.currentSessionId ?: return
        var objectiveClean: String? = null
        var budget: Long? = null
        if (command == "set") {
            objectiveClean = objective?.trim().orEmpty()
            if (objectiveClean.isEmpty()) {
                _state.update { it.copy(goalError = "设置目标需要非空的 objective", goalNote = null) }
                return
            }
            if (objectiveClean.length > 4000) {
                _state.update { it.copy(goalError = "objective 不能超过 4000 字符", goalNote = null) }
                return
            }
            if (tokenBudget != null) {
                if (tokenBudget < 0) {
                    _state.update { it.copy(goalError = "tokenBudget 必须是非负整数", goalNote = null) }
                    return
                }
                budget = tokenBudget
            }
        }
        _state.update { it.copy(goalBusy = true, goalError = null, goalNote = null) }
        try {
            val raw = active.goalCommand(sessionId, command, objectiveClean, budget)
            val resp = runCatching { JSONObject(raw) }.getOrNull()
            val stateLabel = resp?.optString("state")?.ifEmpty { null } ?: "dispatched"
            val note = when (command) {
                "set" -> "已提交 goal set（$stateLabel），等待 goal.updated 事件…"
                "show" -> {
                    val objectiveText = resp?.optJSONObject("goal")?.optString("objective").orEmpty()
                    if (objectiveText.isNotBlank()) "goal show 已执行：$objectiveText" else "goal show 已执行：当前无 goal"
                }
                else -> "已提交 goal $command（$stateLabel），等待 goal.updated / goal.cleared 事件…"
            }
            if (_state.value.currentSessionId != sessionId) return
            _state.update { it.copy(goalBusy = false, goalNote = note) }
            if (command == "set") onSuccess()
            if (command == "show") {
                // `show` is local-only on the hub: refresh the snapshot projection.
                runCatching { active.syncFromSnapshot(sessionId) }
                    .onFailure { t ->
                        if (_state.value.currentSessionId == sessionId) {
                            _state.update { it.copy(goalError = "goal show 后刷新快照失败: ${describe(t)}") }
                        }
                    }
                refreshSessionView(sessionId)
            }
        } catch (t: Throwable) {
            if (_state.value.currentSessionId == sessionId) {
                _state.update { it.copy(goalBusy = false, goalError = "Goal $command 失败: ${describe(t)}") }
            }
        }
    }

    private suspend fun doRespondPlan(
        planId: String,
        decision: String,
        feedback: String?,
        onSuccess: () -> Unit,
    ) {
        val active = client ?: return
        val sessionId = _state.value.currentSessionId ?: return
        if (planId.isBlank()) {
            _state.update { it.copy(planError = "缺少 planId", planNote = null) }
            return
        }
        val verb = if (decision == "approve") "批准" else "拒绝"
        val fb = feedback?.trim()?.takeIf { it.isNotEmpty() }
        _state.update { it.copy(planBusy = true, planError = null, planNote = null) }
        try {
            val raw = active.respondPlan(sessionId, planId, decision, fb)
            val resp = runCatching { JSONObject(raw) }.getOrNull()
            val stateLabel = resp?.optString("state")?.ifEmpty { null } ?: "dispatched"
            val updatedPlan = resp?.optJSONObject("plan")?.let { parsePlanJson(it) }
            if (_state.value.currentSessionId != sessionId) return
            _state.update { st ->
                val view = st.currentView
                st.copy(
                    planBusy = false,
                    planNote = "已提交 plan $verb（$stateLabel），等待 plan.updated 事件…",
                    currentView = if (view != null && view.sessionId == sessionId && updatedPlan != null) {
                        view.copy(plan = updatedPlan)
                    } else {
                        view
                    },
                )
            }
            onSuccess()
        } catch (t: Throwable) {
            if (_state.value.currentSessionId == sessionId) {
                _state.update { it.copy(planBusy = false, planError = "Plan $verb 失败: ${describe(t)}") }
            }
        }
    }

    private fun describe(t: Throwable?): String = when (t) {
        null -> "未知错误"
        is ClientFfiException.Client -> t.message.ifEmpty { "Berry Core 错误" }
        is BerryAuthException -> t.message ?: "HTTP ${t.status}"
        else -> t.message ?: t.javaClass.simpleName
    }

    private companion object {
        const val KEY_SERVER = "berry.serverUrl"
        const val KEY_TOKEN = "berry.token"
    }
}

/** Effective mode for the current session (`SessionView.mode` preferred, `SessionDto` fallback). */
private data class CurrentMode(
    val mode: String?,
    val permissionMode: String?,
    val interactionMode: String?,
)
