import Combine
import Foundation
import SwiftUI
import BerryCore

/// App-wide state for the thin iOS shell. Owns one `BerryCoreClient` once the
/// user is signed in, consumes its `notifications` stream, and re-reads the
/// Rust core's `SessionView` JSON after every `state_changes`.
@MainActor
public final class BerryAppModel: ObservableObject {
    public enum Screen: Equatable {
        case login
        case sessions
        case chat(String)
    }

    private static let serverUrlKey = "berry.serverUrl"
    private static let tokenKey = "berry.token"

    @Published public var screen: Screen = .login

    // Login form
    @Published public var serverUrl: String
    @Published public var token: String = ""
    @Published public var authBusy: Bool = false
    @Published public var authError: String?

    // Connection
    @Published public var connectionStatus: String = "未连接"
    @Published public var connectionError: String?
    @Published public var hubVersion: String?

    // Session list
    @Published public var sessions: [BerrySessionDto] = []
    @Published public var sessionsLoading: Bool = false

    // Machines + new session (B10c)
    @Published public var machines: [BerryMachineDto] = []
    @Published public var machinesLoading: Bool = false
    @Published public var machinesError: String?
    @Published public var showNewSession: Bool = false
    @Published public var newSessionBusy: Bool = false
    @Published public var newSessionError: String?

    // Current chat
    @Published public var currentSessionId: String?
    @Published public var currentView: BerrySessionView?
    @Published public var actionError: String?
    @Published public var sending: Bool = false

    // Mode / goal / plan action status (per section, mirrors web-next)
    @Published public var modeBusy: Bool = false
    @Published public var modeError: String?
    @Published public var modeNote: String?
    @Published public var goalBusy: Bool = false
    @Published public var goalError: String?
    @Published public var goalNote: String?
    @Published public var planBusy: Bool = false
    @Published public var planError: String?
    @Published public var planNote: String?

    private var client: BerryCoreClient?
    private var notificationsTask: Task<Void, Never>?
    private var didAttemptRestore = false

    /// Effective mode for the open session (`SessionView.mode` preferred,
    /// `SessionDto` fallback).
    public var currentSessionSummary: BerrySessionDto? {
        guard let currentSessionId else { return nil }
        return sessions.first { $0.id == currentSessionId }
    }

    public var currentPermissionMode: String? {
        let viewMode = currentView?.mode?.permissionMode
        if let viewMode, !viewMode.isEmpty { return viewMode }
        return currentSessionSummary?.permissionMode
    }

    public var currentInteractionMode: String? {
        let viewMode = currentView?.mode?.interactionMode
        if let viewMode, !viewMode.isEmpty { return viewMode }
        return currentSessionSummary?.interactionMode
    }

    public init() {
        serverUrl = UserDefaults.standard.string(forKey: Self.serverUrlKey) ?? "https://berry.ucyy.cn"
        token = UserDefaults.standard.string(forKey: Self.tokenKey) ?? ""
    }

    // MARK: - Auth

    /// Validate a pasted bearer token (`GET /api/v1/auth/me`) then connect.
    public func signInWithToken() async {
        let server = BerryConfig.normalizeHttpUrl(serverUrl)
        let rawToken = token.trimmed
        guard !server.isEmpty, !rawToken.isEmpty else {
            authError = "请填写服务器地址和 Token"
            return
        }
        authBusy = true
        defer { authBusy = false }
        authError = nil
        do {
            _ = try await BerryAuthClient(serverUrl: server).me(token: rawToken)
            persistServer(server)
            persistToken(rawToken)
            await connect(server: server, token: rawToken)
        } catch {
            authError = BerryCoreError.describe(error)
        }
    }

    /// `POST /api/v1/auth/login` → access token → connect.
    public func signInWithPassword(username: String, password: String) async {
        let server = BerryConfig.normalizeHttpUrl(serverUrl)
        let name = username.trimmed
        guard !server.isEmpty, !name.isEmpty, !password.isEmpty else {
            authError = "请填写服务器地址、用户名和密码"
            return
        }
        authBusy = true
        defer { authBusy = false }
        authError = nil
        do {
            let login = try await BerryAuthClient(serverUrl: server).login(username: name, password: password)
            token = login.accessToken
            persistServer(server)
            persistToken(login.accessToken)
            await connect(server: server, token: login.accessToken)
        } catch {
            authError = BerryCoreError.describe(error)
        }
    }

    /// Reconnect with the persisted server URL + token once after launch.
    /// Called from the root view's `.task`; a no-op when nothing is saved or
    /// the user already signed in.
    public func restoreSessionIfNeeded() async {
        guard !didAttemptRestore else { return }
        didAttemptRestore = true
        guard screen == .login, !token.trimmed.isEmpty, !serverUrl.trimmed.isEmpty else { return }
        await signInWithToken()
    }

    public func signOut() async {
        await teardownClient()
        token = ""
        persistToken("")
        sessions = []
        sessionsLoading = false
        machines = []
        machinesLoading = false
        machinesError = nil
        showNewSession = false
        newSessionBusy = false
        newSessionError = nil
        currentSessionId = nil
        currentView = nil
        actionError = nil
        resetSectionMessages()
        authError = nil
        connectionStatus = "未连接"
        connectionError = nil
        hubVersion = nil
        screen = .login
    }

    private func persistServer(_ server: String) {
        serverUrl = server
        UserDefaults.standard.set(server, forKey: Self.serverUrlKey)
    }

    /// Persist the bearer token across launches (UserDefaults; production
    /// should move this to the Keychain).
    private func persistToken(_ value: String) {
        if value.isEmpty {
            UserDefaults.standard.removeObject(forKey: Self.tokenKey)
        } else {
            UserDefaults.standard.set(value, forKey: Self.tokenKey)
        }
    }

    private func connect(server: String, token: String) async {
        await teardownClient()
        do {
            let client = try BerryCoreClient(config: BerryConfig(serverUrl: server, token: token))
            self.client = client
            connectionStatus = "连接中…"
            connectionError = nil
            startNotificationLoop(client: client)
            try await client.connect()
            connectionStatus = "已连接"
            screen = .sessions
            await refreshSessions()
            await refreshMachines()
        } catch {
            authError = BerryCoreError.describe(error)
            await teardownClient()
            connectionStatus = "未连接"
        }
    }

    private func teardownClient() async {
        notificationsTask?.cancel()
        notificationsTask = nil
        if let client {
            await client.shutdown()
        }
        client = nil
    }

    // MARK: - Core notifications

    private func startNotificationLoop(client: BerryCoreClient) {
        notificationsTask?.cancel()
        notificationsTask = Task { [weak self] in
            for await notification in client.notifications {
                if Task.isCancelled { break }
                await self?.handle(notification: notification)
            }
        }
    }

    private func handle(notification: BerryNotification) async {
        switch notification.knownKind {
        case .connected:
            connectionStatus = "已连接"
            connectionError = nil
            if let info = decode(BerryServerInfo.self, notification.payloadJson) {
                hubVersion = info.hubVersion
            }
        case .disconnected:
            connectionStatus = "已断开"
        case .error:
            let message = decode(BerryNotificationMessage.self, notification.payloadJson)?.message
                ?? notification.payloadJson
            connectionError = message
        case .stateChanges:
            await refreshCurrentView()
        case .hubFrame, .none:
            break
        }
    }

    private func refreshCurrentView() async {
        guard let client, let sessionId = currentSessionId else { return }
        guard let view = await client.sessionView(sessionId: sessionId) else { return }
        currentView = view
        if view.needsResync {
            await resync(sessionId: sessionId)
        }
    }

    private func resync(sessionId: String) async {
        guard let client else { return }
        do {
            _ = try await client.syncFromSnapshot(sessionId: sessionId)
            if currentSessionId == sessionId {
                currentView = await client.sessionView(sessionId: sessionId)
            }
            _ = try await client.subscribe(sessionId: sessionId)
        } catch {
            actionError = BerryCoreError.describe(error)
        }
    }

    // MARK: - Sessions

    public func refreshSessions() async {
        guard let client else { return }
        sessionsLoading = true
        defer { sessionsLoading = false }
        do {
            sessions = try await client.listSessions(limit: 50)
            actionError = nil
        } catch {
            actionError = BerryCoreError.describe(error)
        }
    }

    // MARK: - Machines + new session (B10c)

    /// `GET /api/v1/machines` → `machines` (errors stay in `machinesError`).
    public func refreshMachines() async {
        guard let client else { return }
        machinesLoading = true
        machinesError = nil
        defer { machinesLoading = false }
        do {
            machines = try await client.listMachines()
        } catch {
            machinesError = BerryCoreError.describe(error)
        }
    }

    /// Open the new-session sheet (refreshes machines in the background).
    public func openNewSession() {
        newSessionError = nil
        showNewSession = true
        Task { await refreshMachines() }
    }

    public func dismissNewSession() {
        showNewSession = false
        newSessionError = nil
    }

    /// Create a session on the selected machine (`POST /api/v1/sessions`) and
    /// open it in chat. Errors (409 `runner_unavailable` / 400 `invalid_request`
    /// ...) stay in `newSessionError` and the sheet stays open.
    public func createSession(
        machineId: String,
        agent: String,
        cwd: String? = nil,
        tag: String? = nil,
        model: String? = nil
    ) async {
        guard let client else { return }
        let machine = machineId.trimmed
        let agentName = agent.trimmed
        guard !machine.isEmpty else {
            newSessionError = "请选择一台机器"
            return
        }
        guard !agentName.isEmpty else {
            newSessionError = "请填写 agent（如 claude / codex）"
            return
        }
        func clean(_ value: String?) -> String? {
            let trimmed = value?.trimmed ?? ""
            return trimmed.isEmpty ? nil : trimmed
        }
        newSessionBusy = true
        newSessionError = nil
        defer { newSessionBusy = false }
        do {
            let created = try await client.createSession(
                machineId: machine,
                agent: agentName,
                cwd: clean(cwd),
                tag: clean(tag),
                model: clean(model)
            )
            showNewSession = false
            newSessionError = nil
            if let index = sessions.firstIndex(where: { $0.id == created.id }) {
                sessions[index] = created
            } else {
                sessions.insert(created, at: 0)
            }
            await refreshSessions()
            await openSession(created.id)
        } catch {
            newSessionError = BerryCoreError.describe(error)
        }
    }

    /// Open a session: REST snapshot catch-up → `client.subscribe` over WS
    /// (SSE fallback when the WS subscribe fails) → render from `SessionView`.
    public func openSession(_ sessionId: String) async {
        guard let client else { return }
        currentSessionId = sessionId
        currentView = nil
        actionError = nil
        resetSectionMessages()
        screen = .chat(sessionId)
        do {
            _ = try await client.syncFromSnapshot(sessionId: sessionId)
        } catch {
            actionError = BerryCoreError.describe(error)
        }
        currentView = await client.sessionView(sessionId: sessionId)
        do {
            _ = try await client.subscribe(sessionId: sessionId)
        } catch {
            do {
                try await client.subscribeSse(sessionId: sessionId)
            } catch {
                actionError = BerryCoreError.describe(error)
            }
        }
    }

    public func leaveSession() async {
        if let client, let sessionId = currentSessionId {
            await client.disconnectSse(sessionId: sessionId)
        }
        currentSessionId = nil
        currentView = nil
        actionError = nil
        resetSectionMessages()
        screen = .sessions
        await refreshSessions()
    }

    // MARK: - Chat actions

    public func sendPrompt(_ text: String) async {
        let prompt = text.trimmed
        guard !prompt.isEmpty, let client, let sessionId = currentSessionId else { return }
        sending = true
        defer { sending = false }
        actionError = nil
        do {
            _ = try await client.sendPrompt(
                sessionId: sessionId,
                prompt: prompt,
                clientMessageId: UUID().uuidString.lowercased()
            )
            currentView = await client.sessionView(sessionId: sessionId)
        } catch {
            actionError = BerryCoreError.describe(error)
        }
    }

    public func cancelTurn() async {
        guard let client, let sessionId = currentSessionId else { return }
        actionError = nil
        do {
            try await client.cancel(sessionId: sessionId)
        } catch {
            actionError = BerryCoreError.describe(error)
        }
    }

    public func respondPermission(requestId: String, optionId: String) async {
        guard let client, let sessionId = currentSessionId else { return }
        actionError = nil
        do {
            _ = try await client.respondPermission(
                sessionId: sessionId,
                requestId: requestId,
                optionId: optionId
            )
            currentView = await client.sessionView(sessionId: sessionId)
        } catch {
            actionError = BerryCoreError.describe(error)
        }
    }

    /// Single-text question answer: `answers = {"answer": "<text>"}`.
    /// (Structured `fields` — multi-select / schema objects — are a TODO.)
    public func answerQuestion(requestId: String, text: String) async {
        let answer = text.trimmed
        guard !answer.isEmpty, let client, let sessionId = currentSessionId else { return }
        guard let payload = try? JSONSerialization.data(withJSONObject: ["answer": answer]),
              let answersJson = String(data: payload, encoding: .utf8) else { return }
        await submitQuestion(sessionId: sessionId, requestId: requestId, answersJson: answersJson, client: client)
    }

    /// `answersJson = nil` declines the question (core sends `answers: null`).
    public func declineQuestion(requestId: String) async {
        guard let client, let sessionId = currentSessionId else { return }
        await submitQuestion(sessionId: sessionId, requestId: requestId, answersJson: nil, client: client)
    }

    private func submitQuestion(
        sessionId: String,
        requestId: String,
        answersJson: String?,
        client: BerryCoreClient
    ) async {
        actionError = nil
        do {
            _ = try await client.respondQuestion(
                sessionId: sessionId,
                requestId: requestId,
                answersJson: answersJson
            )
            currentView = await client.sessionView(sessionId: sessionId)
        } catch {
            actionError = BerryCoreError.describe(error)
        }
    }

    // MARK: - Mode / goal / plan actions (D-03 / D-05 / D-06)

    /// `POST .../mode`: sends only the axes whose selected value differs from
    /// the current mode. Updates the session row + view optimistically; the
    /// hub's `session.mode.changed` event (`state_changes`) refreshes again.
    @discardableResult
    public func applySessionMode(permissionMode: String?, interactionMode: String?) async -> Bool {
        guard let client, let sessionId = currentSessionId else { return false }
        let currentPermission = currentPermissionMode
        let currentInteraction = currentInteractionMode
        let permissionText = permissionMode?.trimmed
        let interactionText = interactionMode?.trimmed
        let cleanPermission = (permissionText?.isEmpty ?? true) ? nil : permissionText
        let cleanInteraction = (interactionText?.isEmpty ?? true) ? nil : interactionText
        let sendPermission: String? = (cleanPermission != nil && cleanPermission != currentPermission) ? cleanPermission : nil
        let sendInteraction: String? = (cleanInteraction != nil && cleanInteraction != currentInteraction) ? cleanInteraction : nil
        guard sendPermission != nil || sendInteraction != nil else {
            modeError = "模式未变化：请选择与当前不同的模式"
            modeNote = nil
            return false
        }
        modeBusy = true
        modeError = nil
        modeNote = nil
        defer { if currentSessionId == sessionId { modeBusy = false } }
        do {
            let raw = try await client.setSessionMode(
                sessionId: sessionId,
                permissionMode: sendPermission,
                interactionMode: sendInteraction
            )
            guard currentSessionId == sessionId else { return false }
            let response = decode(BerrySetSessionModeResponse.self, raw)
            if let updated = response?.session,
               let index = sessions.firstIndex(where: { $0.id == updated.id }) {
                sessions[index] = updated
            }
            let responseMode = response?.mode
            let nextMode = BerrySessionMode(
                mode: responseMode?.mode ?? currentView?.mode?.mode,
                permissionMode: sendPermission ?? responseMode?.permissionMode ?? currentPermission,
                interactionMode: sendInteraction ?? responseMode?.interactionMode ?? currentInteraction
            )
            currentView = currentView?.updating(mode: nextMode)
            let dispatched = response?.dispatched == true
            modeNote = "已更新模式（\(dispatched ? "已下发 runner" : "仅记录到会话")）"
            return true
        } catch {
            if currentSessionId == sessionId {
                modeError = "设置模式失败: \(BerryCoreError.describe(error))"
            }
            return false
        }
    }

    /// `POST .../goal`: `set` | `show` | `clear` | `pause` | `resume`.
    /// `show` is local-only on the hub; we refresh the snapshot afterwards.
    @discardableResult
    public func issueGoalCommand(_ command: String, objective: String? = nil, tokenBudget: Int64? = nil) async -> Bool {
        guard let client, let sessionId = currentSessionId else { return false }
        var cleanObjective: String?
        var budget: Int64?
        if command == "set" {
            let obj = (objective ?? "").trimmed
            guard !obj.isEmpty else {
                goalError = "设置目标需要非空的 objective"
                goalNote = nil
                return false
            }
            guard obj.count <= 4000 else {
                goalError = "objective 不能超过 4000 字符"
                goalNote = nil
                return false
            }
            if let tokenBudget {
                guard tokenBudget >= 0 else {
                    goalError = "tokenBudget 必须是非负整数"
                    goalNote = nil
                    return false
                }
                budget = tokenBudget
            }
            cleanObjective = obj
        }
        goalBusy = true
        goalError = nil
        goalNote = nil
        defer { if currentSessionId == sessionId { goalBusy = false } }
        do {
            let raw = try await client.goalCommand(
                sessionId: sessionId,
                command: command,
                objective: cleanObjective,
                tokenBudget: budget
            )
            guard currentSessionId == sessionId else { return false }
            let response = decode(BerryGoalCommandResponse.self, raw)
            let stateLabel: String = {
                if let state = response?.state, !state.isEmpty { return state }
                return "dispatched"
            }()
            switch command {
            case "set":
                goalNote = "已提交 goal set（\(stateLabel)），等待 goal.updated 事件…"
            case "show":
                if let objectiveText = response?.goal?.objective, !objectiveText.isEmpty {
                    goalNote = "goal show 已执行：\(objectiveText)"
                } else {
                    goalNote = "goal show 已执行：当前无 goal"
                }
            default:
                goalNote = "已提交 goal \(command)（\(stateLabel)），等待 goal.updated / goal.cleared 事件…"
            }
            if command == "show" {
                // `show` is local-only on the hub: refresh the snapshot projection.
                do {
                    _ = try await client.syncFromSnapshot(sessionId: sessionId)
                    if currentSessionId == sessionId {
                        currentView = await client.sessionView(sessionId: sessionId)
                    }
                } catch {
                    if currentSessionId == sessionId {
                        goalError = "goal show 后刷新快照失败: \(BerryCoreError.describe(error))"
                    }
                }
            }
            return true
        } catch {
            if currentSessionId == sessionId {
                goalError = "Goal \(command) 失败: \(BerryCoreError.describe(error))"
            }
            return false
        }
    }

    /// `POST .../plan/approve`: `decision` is `approve` | `reject`, `feedback`
    /// only meaningful for reject. `plan.updated{status}` refreshes the view.
    @discardableResult
    public func respondPlan(planId: String, decision: String, feedback: String? = nil) async -> Bool {
        guard let client, let sessionId = currentSessionId else { return false }
        let trimmedPlanId = planId.trimmed
        guard !trimmedPlanId.isEmpty else {
            planError = "缺少 planId"
            planNote = nil
            return false
        }
        let verb = decision == "approve" ? "批准" : "拒绝"
        let fb = feedback?.trimmed
        let cleanFeedback = (fb?.isEmpty ?? true) ? nil : fb
        planBusy = true
        planError = nil
        planNote = nil
        defer { if currentSessionId == sessionId { planBusy = false } }
        do {
            let raw = try await client.respondPlan(
                sessionId: sessionId,
                planId: trimmedPlanId,
                decision: decision,
                feedback: cleanFeedback
            )
            guard currentSessionId == sessionId else { return false }
            let response = decode(BerryPlanResponse.self, raw)
            let stateLabel: String = {
                if let state = response?.state, !state.isEmpty { return state }
                return "dispatched"
            }()
            planNote = "已提交 plan \(verb)（\(stateLabel)），等待 plan.updated 事件…"
            if let updatedPlan = response?.plan {
                currentView = currentView?.updating(plan: updatedPlan)
            }
            return true
        } catch {
            if currentSessionId == sessionId {
                planError = "Plan \(verb) 失败: \(BerryCoreError.describe(error))"
            }
            return false
        }
    }

    private func resetSectionMessages() {
        modeBusy = false
        modeError = nil
        modeNote = nil
        goalBusy = false
        goalError = nil
        goalNote = nil
        planBusy = false
        planError = nil
        planNote = nil
    }

    private func decode<T: Decodable>(_ type: T.Type, _ json: String) -> T? {
        try? JSONDecoder().decode(type, from: Data(json.utf8))
    }
}
