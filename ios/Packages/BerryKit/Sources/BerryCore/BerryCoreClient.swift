import Foundation
import BerryProtocol

// Thin Swift shell over the generated UniFFI bindings (`BerryClientFfi`).
// All client business logic (event state machine, REST/WS/SSE, reconnect,
// cursors, outbox and SQLite persistence) lives in Rust `berry-client-kernel`
// / `berry-client-native`; this layer only threads calls, decodes JSON
// payloads and turns listener callbacks into an `AsyncStream`.

/// Hub connection configuration for one `BerryCoreClient`.
public struct BerryCoreConfig: Sendable, Equatable {
    /// REST base URL, e.g. `https://berry.ucyy.cn`.
    public var httpUrl: String
    /// WebSocket URL without token, e.g. `wss://berry.ucyy.cn/ws/v1/client`.
    public var wsUrl: String
    /// Client bearer token (empty = admin/no-token mode).
    public var clientToken: String
    /// Sent in `client.hello` (empty = Rust core default).
    public var clientVersion: String

    public static let defaultClientVersion = "berry-ios/0.2.87"

    public init(
        httpUrl: String,
        wsUrl: String,
        clientToken: String,
        clientVersion: String = BerryCoreConfig.defaultClientVersion
    ) {
        self.httpUrl = httpUrl
        self.wsUrl = wsUrl
        self.clientToken = clientToken
        self.clientVersion = clientVersion
    }

    /// Derive both URLs from one hub base URL.
    public init(
        hubUrl: String,
        token: String,
        clientVersion: String = BerryCoreConfig.defaultClientVersion
    ) {
        let http = BerryCoreConfig.normalizeHttpUrl(hubUrl)
        self.init(
            httpUrl: http,
            wsUrl: BerryCoreConfig.deriveWsUrl(httpUrl: http, path: "/ws/v1/client"),
            clientToken: token,
            clientVersion: clientVersion
        )
    }

    public static func normalizeHttpUrl(_ raw: String) -> String {
        var value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        while value.hasSuffix("/") { value.removeLast() }
        if !value.contains("://") { value = "https://" + value }
        return value
    }

    public static func deriveWsUrl(httpUrl: String, path: String = "/ws/v1/client") -> String {
        if httpUrl.hasPrefix("https://") {
            return "wss://" + String(httpUrl.dropFirst("https://".count)) + path
        }
        if httpUrl.hasPrefix("http://") {
            return "ws://" + String(httpUrl.dropFirst("http://".count)) + path
        }
        return httpUrl + path
    }

    public func terminalConfig(sessionId: String) -> BerryCoreTerminalConfig {
        BerryCoreTerminalConfig(
            httpUrl: httpUrl,
            wsUrl: BerryCoreConfig.deriveWsUrl(httpUrl: httpUrl, path: "/ws/v1/terminal"),
            clientToken: clientToken,
            sessionId: sessionId
        )
    }

    func ffiConfig() -> BerryClientConfigFfi {
        BerryClientConfigFfi(
            httpUrl: httpUrl,
            wsUrl: wsUrl,
            clientToken: clientToken,
            clientVersion: clientVersion
        )
    }
}

public enum BerryCoreError: Error, LocalizedError, Equatable {
    case client(String)
    case invalidResponse(String)

    public var errorDescription: String? {
        switch self {
        case .client(let message): message
        case .invalidResponse(let what): "Invalid response: \(what)"
        }
    }

    /// Flatten `ClientFfiError` / decode errors into one line for the UI.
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

/// One `ClientListener.onNotification(kind, payloadJson)` callback.
public struct BerryCoreNotification: Sendable, Equatable {
    public let kind: String
    public let payloadJson: String

    public init(kind: String, payloadJson: String) {
        self.kind = kind
        self.payloadJson = payloadJson
    }

    public var isConnected: Bool { kind == "connected" }
    public var isDisconnected: Bool { kind == "disconnected" }
    public var isError: Bool { kind == "error" }
    public var isStateChanges: Bool { kind == "state_changes" }
}

private final class BerryCoreNotificationPipe: @unchecked Sendable {
    let stream: AsyncStream<BerryCoreNotification>
    private let continuation: AsyncStream<BerryCoreNotification>.Continuation

    init() {
        var captured: AsyncStream<BerryCoreNotification>.Continuation?
        self.stream = AsyncStream<BerryCoreNotification> { captured = $0 }
        self.continuation = captured!
    }

    func yield(_ notification: BerryCoreNotification) {
        continuation.yield(notification)
    }
}

/// Registers the generated callback listener and forwards to an async stream.
public final class BerryCoreListener: ClientListener, @unchecked Sendable {
    private let handler: @Sendable (BerryCoreNotification) -> Void

    public init(handler: @escaping @Sendable (BerryCoreNotification) -> Void) {
        self.handler = handler
    }

    public func onNotification(kind: String, payloadJson: String) {
        handler(BerryCoreNotification(kind: kind, payloadJson: payloadJson))
    }
}

/// Swift `actor` wrapper around the Rust client core (`BerryClientFfi`).
public actor BerryCoreClient {
    private let ffi: BerryClientFfi
    private let listener: BerryCoreListener

    /// All core notifications (`state_changes`, `hub_frame`, `connected`,
    /// `disconnected`, `error`, ...). One consumer per client.
    public nonisolated let notifications: AsyncStream<BerryCoreNotification>

    private init(ffi: BerryClientFfi) {
        let pipe = BerryCoreNotificationPipe()
        let listener = BerryCoreListener { pipe.yield($0) }
        ffi.setListener(listener: listener)
        self.ffi = ffi
        self.listener = listener
        self.notifications = pipe.stream
    }

    /// In-memory handle (no persistence).
    public static func open(config: BerryCoreConfig) throws -> BerryCoreClient {
        uniffiEnsureBerryClientUniffiInitialized()
        let ffi = try BerryClientFfi(config: config.ffiConfig())
        return BerryCoreClient(ffi: ffi)
    }

    /// Handle backed by the bundled `SqliteStorage` at `dbPath`. Call
    /// `loadPersistedState()` after construction to restore the previous run.
    public static func open(config: BerryCoreConfig, dbPath: String) throws -> BerryCoreClient {
        uniffiEnsureBerryClientUniffiInitialized()
        let ffi = try BerryClientFfi.open(config: config.ffiConfig(), dbPath: dbPath)
        return BerryCoreClient(ffi: ffi)
    }

    // MARK: Connection / SSE

    public func connect() async throws { try await ffi.connectWs() }
    public func connectWithReconnect() async throws { try await ffi.connectWsWithReconnect() }
    public func connectPersistent() async throws { try await ffi.connectWsPersistent() }
    public func disconnect() async { await ffi.disconnectWs() }
    public func shutdown() async { await ffi.shutdown() }

    public func connectSse(sessionId: String, afterEpoch: Int64? = nil, afterSeq: Int64? = nil) async throws {
        try await ffi.connectSse(sessionId: sessionId, afterEpoch: afterEpoch, afterSeq: afterSeq)
    }

    public func connectSseWithReconnect(
        sessionId: String,
        afterEpoch: Int64? = nil,
        afterSeq: Int64? = nil
    ) async throws {
        try await ffi.connectSseWithReconnect(sessionId: sessionId, afterEpoch: afterEpoch, afterSeq: afterSeq)
    }

    public func disconnectSse(sessionId: String) async {
        await ffi.disconnectSse(sessionId: sessionId)
    }

    // MARK: Persistence

    @discardableResult
    public func loadPersistedState() async throws -> Bool {
        try await ffi.loadPersistedState()
    }

    public func savePersistedState() async throws {
        try await ffi.savePersistedState()
    }

    // MARK: State machine (synchronous, in-memory)

    public func snapshotJson() -> String { ffi.snapshotJson() }
    public func sessionViewJson(sessionId: String) -> String? { ffi.sessionViewJson(sessionId: sessionId) }
    public func applyEventJson(_ eventJson: String) throws -> String { try ffi.applyEventJson(eventJson: eventJson) }
    public func handleSnapshotRequiredJson(sessionId: String, reason: String) throws -> String {
        try ffi.handleSnapshotRequiredJson(sessionId: sessionId, reason: reason)
    }
    public func applySnapshotJson(_ snapshotJson: String) throws -> String {
        try ffi.applySnapshotJson(snapshotJson: snapshotJson)
    }
    public func applySnapshotStateJson(sessionId: String, stateJson: String) throws -> String {
        try ffi.applySnapshotStateJson(sessionId: sessionId, stateJson: stateJson)
    }
    public func outboxJson() -> String { ffi.outboxJson() }
    public func removeOutboxEntry(clientMessageId: String) -> Bool {
        ffi.removeOutboxEntry(clientMessageId: clientMessageId)
    }
    public func clearOutbox() -> UInt32 { ffi.clearOutbox() }

    // MARK: Sessions / machines

    public func listSessionsJson(limit: UInt32? = nil) async throws -> String {
        try await ffi.listSessionsJson(limit: limit)
    }
    public func listSessionsFilteredJson(queryJson: String) async throws -> String {
        try await ffi.listSessionsFilteredJson(queryJson: queryJson)
    }
    public func getSessionJson(id: String) async throws -> String { try await ffi.getSessionJson(id: id) }
    public func patchSessionJson(id: String, patchJson: String) async throws -> String {
        try await ffi.patchSessionJson(id: id, patchJson: patchJson)
    }
    public func deleteSession(id: String) async throws { try await ffi.deleteSession(id: id) }
    public func suggestSessionTitle(id: String) async throws -> String {
        try await ffi.suggestSessionTitle(id: id)
    }
    public func createSessionJson(
        machineId: String,
        agent: String,
        cwd: String? = nil,
        tag: String? = nil,
        model: String? = nil
    ) async throws -> String {
        try await ffi.createSessionJson(machineId: machineId, agent: agent, cwd: cwd, tag: tag, model: model)
    }
    public func createSessionRequestJson(requestJson: String) async throws -> String {
        try await ffi.createSessionRequestJson(requestJson: requestJson)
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

    /// Raw `GET /api/v1/machines` JSON (`MachineListResponse`).
    public func listMachinesJson() async throws -> String {
        try await ffi.listMachinesJson()
    }

    /// Decoded kernel machine rows (`health`, `runnerBuild`, A/B slot, drain lease).
    public func listMachines() async throws -> [MachineV1Dto] {
        let json = try await listMachinesJson()
        do {
            return try JSONDecoder().decode(MachineV1ListResponse.self, from: Data(json.utf8)).machines
        } catch {
            throw BerryCoreError.invalidResponse("MachineListResponse: \(error)")
        }
    }

    /// Shared `W0-11` machine-card view models (`MachineCardViewModel`).
    public func machineCards() async throws -> [MachineCardViewModel] {
        try await listMachines().map { $0.cardViewModel() }
    }

    // MARK: Prompts / queue / interactions

    public func sendPrompt(sessionId: String, prompt: String, clientMessageId: String? = nil) async throws -> String {
        try await ffi.sendPrompt(sessionId: sessionId, prompt: prompt, clientMessageId: clientMessageId)
    }
    public func sendPromptWith(
        sessionId: String,
        prompt: String,
        clientMessageId: String? = nil,
        commandId: String? = nil,
        attachmentsJson: String? = nil
    ) async throws -> String {
        try await ffi.sendPromptWith(
            sessionId: sessionId,
            prompt: prompt,
            clientMessageId: clientMessageId,
            commandId: commandId,
            attachmentsJson: attachmentsJson
        )
    }
    public func cancel(sessionId: String, reason: String? = nil) async throws {
        try await ffi.cancel(sessionId: sessionId, reason: reason)
    }
    public func getQueueJson(sessionId: String) async throws -> String {
        try await ffi.getQueueJson(sessionId: sessionId)
    }
    public func cancelQueued(sessionId: String, clientMessageId: String) async throws -> String {
        try await ffi.cancelQueued(sessionId: sessionId, clientMessageId: clientMessageId)
    }
    public func steerQueued(sessionId: String, clientMessageId: String) async throws -> String {
        try await ffi.steerQueued(sessionId: sessionId, clientMessageId: clientMessageId)
    }
    public func retryPrompt(clientMessageId: String) async throws -> String {
        try await ffi.retryPrompt(clientMessageId: clientMessageId)
    }
    public func retryOutboxJson() async throws -> String { try await ffi.retryOutboxJson() }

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
    public func respondPermission(
        sessionId: String,
        requestId: String,
        optionId: String? = nil,
        payloadJson: String? = nil
    ) async throws -> String {
        try await ffi.respondPermission(
            sessionId: sessionId,
            requestId: requestId,
            optionId: optionId,
            payloadJson: payloadJson
        )
    }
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

    // MARK: Events / sync / subscriptions

    public func openSession(sessionId: String, afterEpoch: Int64? = nil, afterSeq: Int64? = nil) async throws -> String {
        try await ffi.openSession(sessionId: sessionId, afterEpoch: afterEpoch, afterSeq: afterSeq)
    }
    public func wsSubscribe(sessionId: String, afterEpoch: Int64? = nil, afterSeq: Int64? = nil) async throws -> String {
        try await ffi.wsSubscribe(sessionId: sessionId, afterEpoch: afterEpoch, afterSeq: afterSeq)
    }
    public func wsUnsubscribe(sessionId: String) async throws -> String {
        try await ffi.wsUnsubscribe(sessionId: sessionId)
    }
    public func wsPing() async throws -> String { try await ffi.wsPing() }
    public func wsSendNotification(method: String, paramsJson: String = "{}") async throws {
        try await ffi.wsSendNotification(method: method, paramsJson: paramsJson)
    }
    public func subscribeNamespace(_ namespace: String? = nil) async throws {
        try await ffi.subscribeNamespace(namespace: namespace)
    }
    public func unsubscribeNamespace() async throws { try await ffi.unsubscribeNamespace() }
    public func setVisibility(_ visible: Bool) async throws { try await ffi.setVisibility(visible: visible) }
    public func replaySessionJson(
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
    public func syncFromSnapshot(sessionId: String) async throws -> UInt32 {
        try await ffi.syncFromSnapshot(sessionId: sessionId)
    }
    public func syncFromSnapshotLightJson(sessionId: String) async throws -> String {
        try await ffi.syncFromSnapshotLightJson(sessionId: sessionId)
    }
    public func syncFromSnapshotWithLimitJson(sessionId: String, limit: UInt32? = nil) async throws -> String {
        try await ffi.syncFromSnapshotWithLimitJson(sessionId: sessionId, limit: limit)
    }
    public func fetchSnapshotJson(sessionId: String, limit: UInt32? = nil) async throws -> String {
        try await ffi.fetchSnapshotJson(sessionId: sessionId, limit: limit)
    }
    public func listEventsJson(
        id: String,
        afterEpoch: Int64? = nil,
        afterSeq: Int64? = nil,
        limit: UInt32? = nil
    ) async throws -> String {
        try await ffi.listEventsJson(id: id, afterEpoch: afterEpoch, afterSeq: afterSeq, limit: limit)
    }
    public func listMessagesJson(sessionId: String, queryJson: String) async throws -> String {
        try await ffi.listMessagesJson(sessionId: sessionId, queryJson: queryJson)
    }
    public func messageContextJson(
        sessionId: String,
        messageId: String,
        before: Int64? = nil,
        after: Int64? = nil
    ) async throws -> String {
        try await ffi.messageContextJson(sessionId: sessionId, messageId: messageId, before: before, after: after)
    }
    public func messageStatesJson(sessionId: String, localIdsJson: String) async throws -> String {
        try await ffi.messageStatesJson(sessionId: sessionId, localIdsJson: localIdsJson)
    }
    public func deleteMessageJson(sessionId: String, messageId: String) async throws -> String {
        try await ffi.deleteMessageJson(sessionId: sessionId, messageId: messageId)
    }
    public func searchJson(q: String, limit: UInt32? = nil, sessionId: String? = nil) async throws -> String {
        try await ffi.searchJson(q: q, limit: limit, sessionId: sessionId)
    }
    public func searchSessionMessagesJson(sessionId: String, q: String, limit: UInt32? = nil) async throws -> String {
        try await ffi.searchSessionMessagesJson(sessionId: sessionId, q: q, limit: limit)
    }
    public func listModelsJson(agent: String? = nil) async throws -> String {
        try await ffi.listModelsJson(agent: agent)
    }
    public func usageSummaryJson(
        sessionId: String? = nil,
        fromMs: Int64? = nil,
        toMs: Int64? = nil,
        namespace: String? = nil
    ) async throws -> String {
        try await ffi.usageSummaryJson(sessionId: sessionId, fromMs: fromMs, toMs: toMs, namespace: namespace)
    }
    public func healthJson() async throws -> String { try await ffi.healthJson() }

    // MARK: Devices

    public func registerDevice(platform: String, pushToken: String, deviceId: String? = nil) async throws -> String {
        try await ffi.registerDevice(platform: platform, pushToken: pushToken, deviceId: deviceId)
    }
    public func registerNativeDevice(
        platform: String,
        pushToken: String,
        deviceId: String? = nil,
        pushKey: String,
        namespace: String? = nil
    ) async throws -> String {
        try await ffi.registerNativeDevice(
            platform: platform,
            pushToken: pushToken,
            deviceId: deviceId,
            pushKey: pushKey,
            namespace: namespace
        )
    }
    public func listDevicesJson() async throws -> String { try await ffi.listDevicesJson() }
    public func deleteDevice(id: String) async throws { try await ffi.deleteDevice(id: id) }

    // MARK: Native terminal (PTY)

    public func makeTerminal(sessionId: String, config: BerryCoreConfig) -> BerryCoreTerminal {
        BerryCoreTerminal(config: config.terminalConfig(sessionId: sessionId))
    }
}

// MARK: - Presenter contract

private func berryCoreSortSessionsJson(_ sessions: String, _ mode: String, _ activeFirst: Bool) throws -> String {
    try sortSessionsJson(sessionsJson: sessions, mode: mode, activeFirst: activeFirst)
}

private func berryCoreProtocolVersion() -> UInt16 { protocolVersion() }
private func berryCoreApiVersion() -> UInt16 { apiVersion() }
private func berryCoreVersion() -> String { coreVersion() }

/// `2.2-W1-07` presenter contract over UniFFI. Every presenter is pure Rust
/// over `SessionView` / protocol records, so Web, Android and iOS render the
/// same view-model JSON instead of re-deriving business state in Swift.
public enum BerryPresenters {
    public static var contractVersion: UInt32 { presenterContractVersion() }

    public static func timelineModelJson(sessionViewJson: String, maxRows: UInt32? = nil) throws -> String {
        try presenterTimelineModelJson(sessionViewJson: sessionViewJson, maxRows: maxRows)
    }
    public static func sidebarJson(rowsJson: String, paramsJson: String? = nil) throws -> String {
        try presenterSidebarJson(rowsJson: rowsJson, paramsJson: paramsJson)
    }
    public static func composerJson(
        sessionViewJson: String,
        modelsJson: String? = nil,
        capabilitiesJson: String? = nil
    ) throws -> String {
        try presenterComposerJson(
            sessionViewJson: sessionViewJson,
            modelsJson: modelsJson,
            capabilitiesJson: capabilitiesJson
        )
    }
    public static func interactionJson(sessionViewJson: String) throws -> String {
        try presenterInteractionJson(sessionViewJson: sessionViewJson)
    }
    public static func draftsOutboxJson(
        sessionViewJson: String,
        draftsJson: String? = nil,
        outboxJson: String? = nil,
        now: Int64? = nil
    ) throws -> String {
        try presenterDraftsOutboxJson(
            sessionViewJson: sessionViewJson,
            draftsJson: draftsJson,
            outboxJson: outboxJson,
            now: now
        )
    }
    public static func turnViewJson(sessionViewJson: String, now: Int64? = nil) throws -> String {
        try presenterTurnViewJson(sessionViewJson: sessionViewJson, now: now)
    }
    public static func pushDecodeJson(keyBase64: String, envelopeBase64: String) throws -> String {
        try presenterPushDecodeJson(keyBase64: keyBase64, envelopeBase64: envelopeBase64)
    }
    public static func pushRouteJson(url: String, sessionId: String? = nil, requestId: String? = nil) throws -> String {
        try presenterPushRouteJson(url: url, sessionId: sessionId, requestId: requestId)
    }

    // Version/domain helpers shared by all shells.
    public static var protocolVersion: UInt16 { berryCoreProtocolVersion() }
    public static var apiVersion: UInt16 { berryCoreApiVersion() }
    public static var coreVersion: String { berryCoreVersion() }

    public static func sortSessionsJson(sessionsJson: String, mode: String, activeFirst: Bool) throws -> String {
        try berryCoreSortSessionsJson(sessionsJson, mode, activeFirst)
    }
}

/// Stateful incremental timeline presenter (`TimelinePresenterFfi`).
public actor BerryTimelinePresenter {
    private let ffi: TimelinePresenterFfi

    public init(sessionViewJson: String, maxRows: UInt32? = nil) throws {
        self.ffi = try TimelinePresenterFfi(sessionViewJson: sessionViewJson, maxRows: maxRows)
    }

    public func apply(sessionViewJson: String, changesJson: String) throws -> TimelinePatchFfi {
        try ffi.apply(sessionViewJson: sessionViewJson, changesJson: changesJson)
    }
    public func snapshotJson() throws -> String { try ffi.snapshotJson() }
    public func rowsJson() throws -> String { try ffi.rowsJson() }
}

// MARK: - Terminal wrapper

public struct BerryCoreTerminalConfig: Sendable, Equatable {
    public var httpUrl: String
    public var wsUrl: String
    public var clientToken: String
    public var sessionId: String

    public init(httpUrl: String, wsUrl: String, clientToken: String, sessionId: String) {
        self.httpUrl = httpUrl
        self.wsUrl = wsUrl
        self.clientToken = clientToken
        self.sessionId = sessionId
    }

    func ffiConfig() -> TerminalConfigFfi {
        TerminalConfigFfi(
            httpUrl: httpUrl,
            wsUrl: wsUrl,
            clientToken: clientToken,
            sessionId: sessionId
        )
    }
}

public struct BerryCoreTerminalEvent: Sendable, Equatable {
    public let kind: String
    public let payloadJson: String

    public init(kind: String, payloadJson: String) {
        self.kind = kind
        self.payloadJson = payloadJson
    }
}

public final class BerryCoreTerminalListener: TerminalListener, @unchecked Sendable {
    private let handler: @Sendable (BerryCoreTerminalEvent) -> Void

    public init(handler: @escaping @Sendable (BerryCoreTerminalEvent) -> Void) {
        self.handler = handler
    }

    public func onEvent(kind: String, payloadJson: String) {
        handler(BerryCoreTerminalEvent(kind: kind, payloadJson: payloadJson))
    }
}

/// Actor wrapper around the Rust PTY channel (`TerminalClientFfi`).
public actor BerryCoreTerminal {
    private let ffi: TerminalClientFfi
    private let listener: BerryCoreTerminalListener
    public nonisolated let events: AsyncStream<BerryCoreTerminalEvent>

    init(config: BerryCoreTerminalConfig) {
        uniffiEnsureBerryClientUniffiInitialized()
        let client = TerminalClientFfi(config: config.ffiConfig())
        var captured: AsyncStream<BerryCoreTerminalEvent>.Continuation?
        let stream = AsyncStream<BerryCoreTerminalEvent> { captured = $0 }
        let continuation = captured!
        let listener = BerryCoreTerminalListener { continuation.yield($0) }
        client.setListener(listener: listener)
        self.ffi = client
        self.listener = listener
        self.events = stream
    }

    public func connect(cols: UInt16, rows: UInt16) async throws {
        try await ffi.connect(cols: cols, rows: rows)
    }
    public func write(_ data: String) async throws { try await ffi.write(data: data) }
    public func resize(cols: UInt16, rows: UInt16) async throws {
        try await ffi.resize(cols: cols, rows: rows)
    }
    public func close() async { await ffi.closeTerminal() }
    public func terminalId() -> String? { ffi.terminalId() }
    public func isConnected() -> Bool { ffi.isConnected() }
}
