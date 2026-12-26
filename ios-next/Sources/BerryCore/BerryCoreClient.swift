import Foundation

// 薄包装：把 UniFFI 生成的 `BerryClientFfi`（Rust Berry Core 状态机 + 网络）
// 包成一个 Swift `actor`，并把 `ClientListener.onNotification(kind, payloadJson)`
// 转发成 `AsyncStream<BerryNotification>`。
//
// 所有业务逻辑（事件→SessionView、REST/WS/SSE、重连、outbox）都在 Rust core；
// 这里只做参数编排、JSON 解码和错误文案，不解释事件语义。

// MARK: - Config

public struct BerryConfig: Sendable, Equatable {
    /// REST base URL, e.g. `https://berry.ucyy.cn`.
    public var httpUrl: String
    /// WebSocket URL without token, e.g. `wss://berry.ucyy.cn/ws/v1/client`.
    public var wsUrl: String
    /// Client bearer token (empty = admin/no-token mode).
    public var clientToken: String
    /// Sent in `client.hello` (empty = core default).
    public var clientVersion: String

    public static let defaultClientVersion = "berry-ios-next/0.1.0"

    public init(
        httpUrl: String,
        wsUrl: String,
        clientToken: String,
        clientVersion: String = BerryConfig.defaultClientVersion
    ) {
        self.httpUrl = httpUrl
        self.wsUrl = wsUrl
        self.clientToken = clientToken
        self.clientVersion = clientVersion
    }

    /// Derive `httpUrl` + `wsUrl` from one server address (e.g. `https://berry.ucyy.cn`).
    public init(
        serverUrl: String,
        token: String,
        clientVersion: String = BerryConfig.defaultClientVersion
    ) {
        let http = BerryConfig.normalizeHttpUrl(serverUrl)
        self.init(
            httpUrl: http,
            wsUrl: BerryConfig.deriveWsUrl(httpUrl: http),
            clientToken: token,
            clientVersion: clientVersion
        )
    }

    public static func normalizeHttpUrl(_ raw: String) -> String {
        var value = raw.trimmed
        while value.hasSuffix("/") { value.removeLast() }
        if !value.contains("://") { value = "https://" + value }
        return value
    }

    public static func deriveWsUrl(httpUrl: String) -> String {
        if httpUrl.hasPrefix("https://") {
            return "wss://" + String(httpUrl.dropFirst("https://".count)) + "/ws/v1/client"
        }
        if httpUrl.hasPrefix("http://") {
            return "ws://" + String(httpUrl.dropFirst("http://".count)) + "/ws/v1/client"
        }
        return httpUrl + "/ws/v1/client"
    }
}

// MARK: - Errors

public enum BerryCoreError: Error, LocalizedError, Equatable {
    case client(String)
    case invalidResponse(String)

    public var errorDescription: String? {
        switch self {
        case .client(let message):
            return message
        case .invalidResponse(let what):
            return "非法响应: \(what)"
        }
    }

    /// Flatten `ClientFfiError` / auth / decoding errors into one line for the UI.
    public static func describe(_ error: Error) -> String {
        if let ffiError = error as? ClientFfiError, case let .Client(message) = ffiError {
            return message
        }
        if let coreError = error as? BerryCoreError {
            return coreError.errorDescription ?? String(describing: coreError)
        }
        if let localized = error as? LocalizedError, let description = localized.errorDescription {
            return description
        }
        return String(describing: error)
    }
}

// MARK: - Listener → AsyncStream bridge

private final class BerryNotificationPipe: @unchecked Sendable {
    let stream: AsyncStream<BerryNotification>
    private let continuation: AsyncStream<BerryNotification>.Continuation

    init() {
        var captured: AsyncStream<BerryNotification>.Continuation?
        let stream = AsyncStream<BerryNotification> { continuation in
            captured = continuation
        }
        self.stream = stream
        // AsyncStream invokes the build closure synchronously.
        self.continuation = captured!
    }

    func yield(_ notification: BerryNotification) {
        continuation.yield(notification)
    }
}

/// `ClientListener` 的 Swift 实现：Rust tokio worker 线程调用 `onNotification`，
/// 这里只做线程安全的 `AsyncStream.yield`；UI 侧用 `for await` 消费并切回 MainActor。
public final class BerryNotificationListener: ClientListener, @unchecked Sendable {
    private let handler: @Sendable (BerryNotification) -> Void

    public init(handler: @escaping @Sendable (BerryNotification) -> Void) {
        self.handler = handler
    }

    public func onNotification(kind: String, payloadJson: String) {
        handler(BerryNotification(kind: kind, payloadJson: payloadJson))
    }
}

// MARK: - BerryCoreClient

public actor BerryCoreClient {
    private let ffi: BerryClientFfi
    private let listener: BerryNotificationListener

    /// All core notifications: `state_changes`, `hub_frame`, `connected`,
    /// `disconnected`, `error`. One consumer per client (single async sequence).
    public nonisolated let notifications: AsyncStream<BerryNotification>

    public init(config: BerryConfig) throws {
        uniffiEnsureBerryClientUniffiInitialized()
        let ffiConfig = BerryClientConfigFfi(
            httpUrl: config.httpUrl,
            wsUrl: config.wsUrl,
            clientToken: config.clientToken,
            clientVersion: config.clientVersion
        )
        let ffi = try BerryClientFfi(config: ffiConfig)
        let pipe = BerryNotificationPipe()
        let listener = BerryNotificationListener { notification in
            pipe.yield(notification)
        }
        ffi.setListener(listener: listener)
        self.ffi = ffi
        self.listener = listener
        self.notifications = pipe.stream
    }

    // MARK: Connection

    /// Connect the client WebSocket with automatic reconnect + heartbeat.
    public func connect() async throws {
        try await ffi.connectWsWithReconnect()
    }

    /// Single-shot connect (no automatic reconnect; call `connect()` for production).
    public func connectOnce() async throws {
        try await ffi.connectWs()
    }

    public func disconnect() async {
        await ffi.disconnectWs()
    }

    /// Stop WebSocket + reconnect loop + every SSE task.
    public func shutdown() async {
        await ffi.shutdown()
    }

    // MARK: Synchronous state reads (core in-memory state machine)

    public func snapshotJson() -> String {
        ffi.snapshotJson()
    }

    public func sessionViewJson(sessionId: String) -> String? {
        ffi.sessionViewJson(sessionId: sessionId)
    }

    public func snapshot() -> BerrySnapshot {
        decodeOrNil(BerrySnapshot.self, from: ffi.snapshotJson()) ?? BerrySnapshot(
            connection: BerryConnectionState(
                status: "disconnected",
                hubVersion: nil,
                protocolVersion: nil,
                apiVersion: nil,
                lastError: nil,
                reconnectAttempt: nil
            ),
            sessions: []
        )
    }

    public func sessionView(sessionId: String) -> BerrySessionView? {
        guard let json = ffi.sessionViewJson(sessionId: sessionId) else { return nil }
        return decodeOrNil(BerrySessionView.self, from: json)
    }

    // MARK: Sessions

    public func listSessionsJson(limit: UInt32? = nil) async throws -> String {
        try await ffi.listSessionsJson(limit: limit)
    }

    public func listSessions(limit: UInt32? = 50) async throws -> [BerrySessionDto] {
        let json = try await ffi.listSessionsJson(limit: limit)
        return try JSONDecoder().decode(BerrySessionListResponse.self, from: Data(json.utf8)).sessions
    }

    // MARK: Machines + create session (B10c)

    /// `GET /api/v1/machines` — raw `MachineListResponse` JSON
    /// (`{machines: [MachineDto]}`).
    public func listMachinesJson() async throws -> String {
        try await ffi.listMachinesJson()
    }

    /// `GET /api/v1/machines` — runner machines visible to the caller
    /// (users see their own namespace; admins see all).
    public func listMachines() async throws -> [BerryMachineDto] {
        let json = try await ffi.listMachinesJson()
        return try JSONDecoder().decode(BerryMachineListResponse.self, from: Data(json.utf8)).machines
    }

    /// `POST /api/v1/sessions` with body `{machineId, agent, cwd?, tag?, model?}`
    /// (blank optionals omitted) — returns the created `SessionDto` JSON.
    /// Hub errors keep their `code` in the thrown message (400
    /// `invalid_request` / 403 `namespace_forbidden` / 409
    /// `runner_unavailable` ...).
    public func createSessionJson(
        machineId: String,
        agent: String,
        cwd: String? = nil,
        tag: String? = nil,
        model: String? = nil
    ) async throws -> String {
        try await ffi.createSessionJson(
            machineId: machineId,
            agent: agent,
            cwd: cwd,
            tag: tag,
            model: model
        )
    }

    /// `POST /api/v1/sessions` — decoded created session. Accepts either a
    /// bare `SessionDto` or a `{session: {...}}` envelope.
    public func createSession(
        machineId: String,
        agent: String,
        cwd: String? = nil,
        tag: String? = nil,
        model: String? = nil
    ) async throws -> BerrySessionDto {
        let json = try await createSessionJson(
            machineId: machineId,
            agent: agent,
            cwd: cwd,
            tag: tag,
            model: model
        )
        let decoder = JSONDecoder()
        if let wrapped = try? decoder.decode(BerryCreateSessionResponse.self, from: Data(json.utf8)) {
            return wrapped.session
        }
        return try decoder.decode(BerrySessionDto.self, from: Data(json.utf8))
    }

    /// REST snapshot catch-up (`GET .../snapshot` → reset derived state → apply
    /// `recentEvents` → seat cursor). Returns number of events applied.
    public func syncFromSnapshot(sessionId: String) async throws -> UInt32 {
        try await ffi.syncFromSnapshot(sessionId: sessionId)
    }

    /// Subscribe over the WebSocket (`client.subscribe`); runs after `connect()`.
    /// Returns `{"requestId": "..."}` JSON.
    public func subscribe(sessionId: String, afterEpoch: Int64? = nil, afterSeq: Int64? = nil) async throws -> String {
        try await ffi.openSession(sessionId: sessionId, afterEpoch: afterEpoch, afterSeq: afterSeq)
    }

    /// SSE fallback (auto reconnect + resume from last applied cursor).
    public func subscribeSse(sessionId: String, afterEpoch: Int64? = nil, afterSeq: Int64? = nil) async throws {
        try await ffi.connectSseWithReconnect(sessionId: sessionId, afterEpoch: afterEpoch, afterSeq: afterSeq)
    }

    public func disconnectSse(sessionId: String) async {
        await ffi.disconnectSse(sessionId: sessionId)
    }

    // MARK: Prompt / turn / approvals

    /// `POST .../prompt` → `PromptAck` JSON (`state: "dispatched" | "queued"`).
    /// Failed prompts stay in the core outbox under `clientMessageId`.
    public func sendPrompt(sessionId: String, prompt: String, clientMessageId: String? = nil) async throws -> String {
        try await ffi.sendPrompt(sessionId: sessionId, prompt: prompt, clientMessageId: clientMessageId)
    }

    public func cancel(sessionId: String, reason: String? = nil) async throws {
        try await ffi.cancel(sessionId: sessionId, reason: reason)
    }

    /// `POST .../permissions/{requestId}` → `CommandResponse` JSON.
    public func respondPermission(
        sessionId: String,
        requestId: String,
        optionId: String?,
        payloadJson: String? = nil
    ) async throws -> String {
        try await ffi.respondPermission(
            sessionId: sessionId,
            requestId: requestId,
            optionId: optionId,
            payloadJson: payloadJson
        )
    }

    /// `POST .../questions/{requestId}` → `CommandResponse` JSON.
    /// `answersJson == nil` (or blank) declines the question.
    public func respondQuestion(
        sessionId: String,
        requestId: String,
        answersJson: String? = nil,
        commandId: String? = nil
    ) async throws -> String {
        try await ffi.respondQuestion(
            sessionId: sessionId,
            requestId: requestId,
            answersJson: answersJson,
            commandId: commandId
        )
    }

    // MARK: Mode / goal / plan (D-03 / D-05 / D-06) + snapshot state overlay

    /// `POST .../mode` → `SetSessionModeResponse` JSON
    /// (`{session, mode, dispatched, commandId}`). At least one of
    /// `permissionMode` / `interactionMode` is required; hub errors keep
    /// their `code` in the thrown message (`invalid_permission_mode` / 409 etc.).
    public func setSessionMode(
        sessionId: String,
        permissionMode: String? = nil,
        interactionMode: String? = nil,
        commandId: String? = nil
    ) async throws -> String {
        try await ffi.setSessionMode(
            sessionId: sessionId,
            permissionMode: permissionMode,
            interactionMode: interactionMode,
            commandId: commandId
        )
    }

    /// `POST .../goal` → `GoalCommandResponse` JSON
    /// (`{commandId, command, state, goal?, eventIds}`). `command` is
    /// `set` | `show` | `clear` | `pause` | `resume`.
    public func goalCommand(
        sessionId: String,
        command: String,
        objective: String? = nil,
        tokenBudget: Int64? = nil,
        commandId: String? = nil
    ) async throws -> String {
        try await ffi.goalCommand(
            sessionId: sessionId,
            command: command,
            objective: objective,
            tokenBudget: tokenBudget,
            commandId: commandId
        )
    }

    /// `POST .../plan/approve` → `PlanResponseResponse` JSON
    /// (`{commandId, planId, decision, state, plan?, eventIds}`). `decision`
    /// is `approve` | `reject`.
    public func respondPlan(
        sessionId: String,
        planId: String,
        decision: String,
        feedback: String? = nil,
        commandId: String? = nil
    ) async throws -> String {
        try await ffi.respondPlan(
            sessionId: sessionId,
            planId: planId,
            decision: decision,
            feedback: feedback,
            commandId: commandId
        )
    }

    /// Overlay a hub snapshot `state` projection JSON onto local session
    /// state; returns `StateChange[]` JSON. Invalid JSON throws without
    /// touching state.
    public func applySnapshotStateJson(sessionId: String, stateJson: String) throws -> String {
        try ffi.applySnapshotStateJson(sessionId: sessionId, stateJson: stateJson)
    }

    // MARK: B9 extras (thin pass-through; UI for these is TODO)

    public func search(q: String, limit: UInt32? = nil, sessionId: String? = nil) async throws -> String {
        try await ffi.searchJson(q: q, limit: limit, sessionId: sessionId)
    }

    public func listModels(agent: String? = nil) async throws -> String {
        try await ffi.listModelsJson(agent: agent)
    }

    public func getQueue(sessionId: String) async throws -> String {
        try await ffi.getQueueJson(sessionId: sessionId)
    }

    public func cancelQueued(sessionId: String, clientMessageId: String) async throws -> String {
        try await ffi.cancelQueued(sessionId: sessionId, clientMessageId: clientMessageId)
    }

    public func steerQueued(sessionId: String, clientMessageId: String) async throws -> String {
        try await ffi.steerQueued(sessionId: sessionId, clientMessageId: clientMessageId)
    }

    public func forkSession(
        sessionId: String,
        uptoSeq: Int64? = nil,
        tag: String? = nil,
        newId: String? = nil
    ) async throws -> String {
        try await ffi.forkSession(sessionId: sessionId, uptoSeq: uptoSeq, tag: tag, newId: newId)
    }

    public func rewindSession(sessionId: String, toSeq: Int64) async throws -> String {
        try await ffi.rewindSession(sessionId: sessionId, toSeq: toSeq)
    }

    public func replaySession(
        sessionId: String,
        afterEpoch: Int64? = nil,
        afterSeq: Int64? = nil,
        maxPages: UInt32? = nil
    ) async throws -> String {
        try await ffi.replaySessionJson(
            sessionId: sessionId,
            afterEpoch: afterEpoch,
            afterSeq: afterSeq,
            maxPages: maxPages
        )
    }

    public func outboxJson() -> String {
        ffi.outboxJson()
    }

    public func retryPrompt(clientMessageId: String) async throws -> String {
        try await ffi.retryPrompt(clientMessageId: clientMessageId)
    }

    public func retryOutbox() async throws -> String {
        try await ffi.retryOutboxJson()
    }

    public func registerDevice(platform: String, pushToken: String, deviceId: String? = nil) async throws -> String {
        try await ffi.registerDevice(platform: platform, pushToken: pushToken, deviceId: deviceId)
    }

    public func listDevices() async throws -> String {
        try await ffi.listDevicesJson()
    }

    public func deleteDevice(id: String) async throws {
        try await ffi.deleteDevice(id: id)
    }
}

private func decodeOrNil<T: Decodable>(_ type: T.Type, from json: String) -> T? {
    try? JSONDecoder().decode(type, from: Data(json.utf8))
}

// MARK: - Auth (REST via URLSession; the core's FFI surface has no auth methods)

public struct BerryAuthClient: Sendable {
    public var httpUrl: String

    public init(serverUrl: String) {
        self.httpUrl = BerryConfig.normalizeHttpUrl(serverUrl)
    }

    /// `POST /api/v1/auth/login` → `{accessToken, expiresAt?, user}`.
    public func login(username: String, password: String) async throws -> BerryLoginResponse {
        let data = try await send(
            method: "POST",
            path: "/api/v1/auth/login",
            token: nil,
            body: ["username": username, "password": password]
        )
        return try decode(BerryLoginResponse.self, from: data)
    }

    /// `GET /api/v1/auth/me` — validates a token (`user: null` = static admin token).
    public func me(token: String) async throws -> BerryMeResponse {
        let data = try await send(method: "GET", path: "/api/v1/auth/me", token: token, body: nil)
        return try decode(BerryMeResponse.self, from: data)
    }

    private func send(method: String, path: String, token: String?, body: [String: String]?) async throws -> Data {
        let full = httpUrl + path
        guard let url = URL(string: full) else {
            throw BerryCoreError.invalidResponse("URL \(full)")
        }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.timeoutInterval = 20
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let token, !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body, options: [])
        }
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await URLSession.shared.data(for: request)
        } catch {
            throw BerryCoreError.client("网络错误: \(error.localizedDescription)")
        }
        guard let http = response as? HTTPURLResponse else {
            throw BerryCoreError.invalidResponse("非 HTTP 响应")
        }
        guard (200..<300).contains(http.statusCode) else {
            let detail = BerryAuthClient.parseErrorMessage(data)
                ?? HTTPURLResponse.localizedString(forStatusCode: http.statusCode)
            throw BerryCoreError.client("HTTP \(http.statusCode): \(detail)")
        }
        return data
    }

    private func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        do {
            return try JSONDecoder().decode(type, from: data)
        } catch {
            throw BerryCoreError.invalidResponse(String(describing: error))
        }
    }

    private static func parseErrorMessage(_ data: Data) -> String? {
        struct ErrorBody: Decodable {
            struct Inner: Decodable {
                let code: String?
                let message: String?
            }
            let error: Inner?
        }
        if let body = try? JSONDecoder().decode(ErrorBody.self, from: data), let inner = body.error {
            let code = inner.code ?? ""
            let message = inner.message ?? ""
            if !code.isEmpty && !message.isEmpty { return "\(code): \(message)" }
            if !message.isEmpty { return message }
            return code.isEmpty ? nil : code
        }
        guard let text = String(data: data, encoding: .utf8)?.trimmed, !text.isEmpty else { return nil }
        return text
    }
}
