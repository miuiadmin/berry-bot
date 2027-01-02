import Foundation
import BerryProtocol

/// One hub's BerryCore runtime: the SQLite-backed UniFFI client, its
/// notification stream, the Rust core's REST/WS/SSE state machine and the
/// `2.2-W1-07` timeline presenter.
///
/// This is the Swift shell the app's `HubSession` / `ChatSession` move onto
/// (`2.2-W3-04`): connection lifecycle, persisted state, list/machine reads
/// and the per-session timeline all cross UniFFI into `berry-client-kernel` /
/// `berry-client-native`; Swift only owns the UI projection.
public final class BerryCoreHub: @unchecked Sendable {
    public let config: BerryCoreConfig
    /// SQLite database path when opened with persistence (`nil` = in-memory).
    public let dbPath: String?
    private let client: BerryCoreClient
    /// All core notifications (`state_changes`, `event`, `connected`,
    /// `disconnected`, `error`, `sessions_changed`, `machines_changed`, ...).
    public nonisolated let notifications: AsyncStream<BerryCoreNotification>

    private init(client: BerryCoreClient, config: BerryCoreConfig, dbPath: String?) {
        self.client = client
        self.config = config
        self.dbPath = dbPath
        self.notifications = client.notifications
    }

    /// Open a hub core. With `dbPath`, the client restores/persists its whole
    /// state, per-session rows and outbox in SQLite (`SqliteStorage`).
    public static func open(config: BerryCoreConfig, dbPath: String? = nil) throws -> BerryCoreHub {
        if let dbPath, !dbPath.isEmpty {
            let url = URL(fileURLWithPath: dbPath)
            try FileManager.default.createDirectory(
                at: url.deletingLastPathComponent(),
                withIntermediateDirectories: true
            )
            let client = try BerryCoreClient.open(config: config, dbPath: dbPath)
            return BerryCoreHub(client: client, config: config, dbPath: dbPath)
        }
        let client = try BerryCoreClient.open(config: config)
        return BerryCoreHub(client: client, config: config, dbPath: nil)
    }

    // MARK: - Lifecycle

    @discardableResult
    public func loadPersistedState() async throws -> Bool {
        try await client.loadPersistedState()
    }

    public func savePersistedState() async throws {
        try await client.savePersistedState()
    }

    public func connectPersistent() async throws {
        try await client.connectPersistent()
    }

    public func connectWithReconnect() async throws {
        try await client.connectWithReconnect()
    }

    public func disconnect() async {
        await client.disconnect()
    }

    public func shutdown() async {
        await client.shutdown()
    }

    public func subscribeNamespace(_ namespace: String? = nil) async throws {
        try await client.subscribeNamespace(namespace)
    }

    public func unsubscribeNamespace() async throws {
        try await client.unsubscribeNamespace()
    }

    public func setVisibility(_ visible: Bool) async throws {
        try await client.setVisibility(visible)
    }

    // MARK: - State reads

    public func snapshotJson() async -> String {
        await client.snapshotJson()
    }

    public func sessionViewJson(sessionId: String) async -> String? {
        await client.sessionViewJson(sessionId: sessionId)
    }

    public func applyEventJson(_ eventJson: String) async throws -> String {
        try await client.applyEventJson(eventJson)
    }

    public func handleSnapshotRequiredJson(sessionId: String, reason: String) async throws -> String {
        try await client.handleSnapshotRequiredJson(sessionId: sessionId, reason: reason)
    }

    // MARK: - Sessions / machines (core REST)

    /// `GET /api/v1/sessions` through the core, projected to list rows.
    public func refreshSessionSummaries(limit: UInt32? = 500) async throws -> [SessionSummary] {
        let query: String
        if let limit {
            query = #"{"limit":\#(limit),"archived":"all"}"#
        } else {
            query = #"{"archived":"all"}"#
        }
        let json = try await client.listSessionsFilteredJson(queryJson: query)
        return try BerryCoreProjection.sessionSummaries(fromListJSON: json)
    }

    /// `GET /api/v1/machines` through the core, projected to legacy rows.
    public func refreshMachines() async throws -> [Machine] {
        let json = try await client.listMachinesJson()
        return try BerryCoreProjection.machines(fromListJSON: json)
    }

    /// Decoded kernel machine rows (`MachineV1Dto`, W0-11 cards).
    public func listMachinesV1() async throws -> [MachineV1Dto] {
        try await client.listMachines()
    }

    /// Shared `W0-11` machine cards.
    public func machineCards() async throws -> [MachineCardViewModel] {
        try await client.machineCards()
    }

    // MARK: - Per-session stream + timeline presenter

    /// Refresh the session's state from the light snapshot and subscribe it
    /// over the core's WS (`client.subscribe`, remembered across reconnects).
    public func openSession(sessionId: String) async throws {
        _ = try await client.syncFromSnapshotLightJson(sessionId: sessionId)
        _ = try await client.openSession(sessionId: sessionId)
    }

    /// Close the session subscription (the hub stops streaming it).
    public func closeSession(sessionId: String) async {
        _ = try? await client.wsUnsubscribe(sessionId: sessionId)
    }

    /// Build the stateful Rust `TimelinePresenterFfi` for the session's
    /// current `SessionView`. Returns nil when the core has no view yet.
    public func makeTimeline(sessionId: String, maxRows: UInt32? = nil) async throws -> BerryCoreTimeline? {
        guard let viewJson = await client.sessionViewJson(sessionId: sessionId) else { return nil }
        return try BerryCoreTimeline(sessionViewJson: viewJson, maxRows: maxRows)
    }

    /// One-shot `TimelineRenderModel` JSON for the session's current view.
    public func timelineModelJson(sessionId: String, maxRows: UInt32? = nil) async throws -> String? {
        guard let viewJson = await client.sessionViewJson(sessionId: sessionId) else { return nil }
        return try BerryPresenters.timelineModelJson(sessionViewJson: viewJson, maxRows: maxRows)
    }
}

/// Stateful incremental timeline over UniFFI's `TimelinePresenterFfi`.
///
/// Constructed from a session's initial `SessionView` JSON; each core
/// notification (`event` / `state_changes`) feeds the updated view JSON and
/// its `StateChange[]` JSON to ``apply(sessionViewJson:changesJson:)`` and
/// receives a strongly typed ``TimelinePatchFfi`` (one streaming delta or one
/// changed card — never the whole tree).
public actor BerryCoreTimeline {
    private let presenter: TimelinePresenterFfi
    private var cachedRowsJson: String

    public init(sessionViewJson: String, maxRows: UInt32? = nil) throws {
        let presenter = try TimelinePresenterFfi(sessionViewJson: sessionViewJson, maxRows: maxRows)
        self.presenter = presenter
        self.cachedRowsJson = try presenter.rowsJson()
    }

    public func apply(sessionViewJson: String, changesJson: String) throws -> TimelinePatchFfi {
        let patch = try presenter.apply(sessionViewJson: sessionViewJson, changesJson: changesJson)
        cachedRowsJson = try presenter.rowsJson()
        return patch
    }

    public func rowsJson() -> String { cachedRowsJson }

    public func snapshotJson() throws -> String {
        try presenter.snapshotJson()
    }
}
