import Foundation
import BerryClient
import BerryCore
import BerryProtocol
import Observation

/// Per-open-chat wiring (`2.2-W3-04`) over the Rust BerryCore session stream.
///
/// The legacy session-scope SSE client is gone: the hub's `BerryCoreHub` owns
/// one persistent WebSocket/state machine, and this class:
///
/// - opens the session through the core (`syncFromSnapshotLightJson` +
///   `openSession` = `client.subscribe`, remembered across reconnects);
/// - consumes the core's `event` / `state_changes` notifications in arrival
///   order and feeds the stateful Rust `TimelinePresenterFfi`
///   (`BerryCoreTimeline`), publishing the strongly-typed `TimelinePatchFfi`
///   and the updated `RenderItem[]` JSON;
/// - keeps the legacy `MessageWindowController` (composer/queue/history
///   paging still owned by `ChatInteractor` in this slice) caught up by
///   coalescing a tail sync after each core notification.
@MainActor @Observable
final class ChatSession {
    let sessionId: String

    /// Session-pipe notice, delayed and stable across transport retry phases.
    let reconnectNotice = SSEReconnectNotice()
    /// From this pipe's latest handshake; kept for the visibility seam.
    private(set) var subscriptionId: String?
    private(set) var isRemoved = false
    /// Set once `start()` opened the window; the chat model observes its
    /// state stream and calls its `fetchOlder`/`syncTail`.
    private(set) var windowController: MessageWindowController?
    /// Bumps after every incremental Rust timeline patch (`TimelinePatchFfi`).
    private(set) var coreTimelineRevision = 0
    /// Latest `RenderItem[]` JSON from the Rust `TimelinePresenterFfi`.
    private(set) var coreRowsJson: String?
    /// Latest typed patch from the Rust presenter (for diagnostics/tests).
    private(set) var lastCorePatch: TimelinePatchFfi?

    /// Fired (on the main actor) after SSE/core events that can update stores
    /// so the chat model can re-run its pipeline over the freshly patched data.
    @ObservationIgnored var onStoreActivity: (@MainActor () -> Void)?
    @ObservationIgnored var onSessionRemoved: (@MainActor () -> Void)?

    private let windows: MessageWindowControllers
    private let sessionStore: SessionListStore
    @ObservationIgnored private let registerActive: @MainActor (ChatSession) -> Void
    @ObservationIgnored private let unregisterActive: @MainActor (ChatSession) -> Void
    @ObservationIgnored private let saveCursor: @MainActor (String?) -> Void
    @ObservationIgnored private let onHandshake: @MainActor (String?) -> Void
    @ObservationIgnored private let coreProvider: @MainActor () -> BerryCoreHub?

    @ObservationIgnored private var activeCore: BerryCoreHub?
    @ObservationIgnored private var coreTimeline: BerryCoreTimeline?
    @ObservationIgnored private var coreOpenTask: Task<Void, Never>?
    @ObservationIgnored private var windowSyncTask: Task<Void, Never>?
    @ObservationIgnored private var windowSyncScheduled = false
    @ObservationIgnored private var started = false
    @ObservationIgnored private var stopped = false
    @ObservationIgnored private var timelineInvalidated = false

    init(
        sessionId: String,
        baseURL: URL,
        authManager: AuthManager,
        windows: MessageWindowControllers,
        sessionStore: SessionListStore,
        machineStore: MachineStore,
        initialCursor: String?,
        registerActive: @escaping @MainActor (ChatSession) -> Void,
        unregisterActive: @escaping @MainActor (ChatSession) -> Void = { _ in },
        saveCursor: @escaping @MainActor (String?) -> Void,
        onHandshake: @escaping @MainActor (String?) -> Void = { _ in },
        coreProvider: @escaping @MainActor () -> BerryCoreHub? = { nil }
    ) {
        self.sessionId = sessionId
        self.windows = windows
        self.sessionStore = sessionStore
        self.registerActive = registerActive
        self.unregisterActive = unregisterActive
        self.saveCursor = saveCursor
        self.onHandshake = onHandshake
        self.coreProvider = coreProvider
    }

    // MARK: - Lifecycle

    /// Open the window, then subscribe through BerryCore: every routed core
    /// event finds the controller already in place. Idempotent.
    func start(preservingHistory: Bool = false) async {
        guard !started, !stopped else { return }
        started = true
        registerActive(self)
        let controller = await windows.open(sessionId: sessionId)
        guard !stopped else { return }
        if preservingHistory {
            await controller.setViewMode(.history)
        } else {
            await controller.activate()
        }
        // A stop() can land while the opens above were suspended; do not
        // subscribe a dead chat.
        guard !stopped else { return }
        windowController = controller
        if let core = coreProvider() {
            activeCore = core
            await openCoreSession(core)
        }
        // Explicit catch-up on entry (the snapshot may be stale); core
        // notifications keep the window in sync afterwards.
        if !preservingHistory { Task { await controller.syncTail() } }
    }

    /// Tears the session stream down. Idempotent — both the view's disappear
    /// and a hub shutdown call it.
    func stop() {
        guard !stopped else { return }
        stopped = true
        unregisterActive(self)
        onStoreActivity = nil
        onSessionRemoved = nil
        coreOpenTask?.cancel()
        coreOpenTask = nil
        windowSyncTask?.cancel()
        windowSyncTask = nil
        reconnectNotice.update(.idle)
        sessionStore.releaseDetail(sessionId)
        if let core = activeCore {
            activeCore = nil
            Task { await core.closeSession(sessionId: sessionId) }
        }
        activeCore = nil
        coreTimeline = nil
    }

    /// Scene-phase forwarding (see `HubSession.enterForeground`): the core
    /// owns the connection; a foreground return catches the timeline/window up.
    func enterForeground() {
        guard started, !stopped else { return }
        if let core = activeCore ?? coreProvider() {
            activeCore = core
            coreOpenTask = Task { [weak self] in
                await self?.openCoreSession(core)
            }
        }
    }

    func enterBackground() {
        windowSyncTask?.cancel()
        windowSyncTask = nil
        windowSyncScheduled = false
    }

    func invalidateTimelineRecovery() {
        timelineInvalidated = true
    }

    // MARK: - Core session stream

    private func openCoreSession(_ core: BerryCoreHub) async {
        do {
            try await core.openSession(sessionId: sessionId)
        } catch {
            // The WS may still be connecting; `handleCoreReconnected` retries.
            return
        }
        guard !stopped else { return }
        await rebuildCoreTimeline(core)
        subscriptionId = "core:\(sessionId)"
        onHandshake(subscriptionId)
    }

    private func rebuildCoreTimeline(_ core: BerryCoreHub) async {
        guard let timeline = try? await core.makeTimeline(sessionId: sessionId) else { return }
        coreTimeline = timeline
        coreRowsJson = await timeline.rowsJson()
        coreTimelineRevision += 1
    }

    /// A core `event` notification for this session: feed the updated view +
    /// `StateChange[]` to `TimelinePresenterFfi` and catch the window up.
    func handleCoreEvent(_ event: BerryCoreLiveEvent) {
        guard event.sessionId == sessionId else { return }
        applyCoreChanges(changesJson: event.changesJson)
    }

    /// A core `state_changes` notification (snapshot/replay paths). Applied
    /// only when the change list belongs to this session (or carries no
    /// session id at all).
    func handleCoreStateChanges(changesJson: String) {
        guard changesTouchSession(changesJson) else { return }
        applyCoreChanges(changesJson: changesJson)
    }

    private func applyCoreChanges(changesJson: String) {
        guard let core = activeCore ?? coreProvider() else { return }
        activeCore = core
        Task { [weak self] in
            guard let self else { return }
            let viewJson = await core.sessionViewJson(sessionId: self.sessionId)
            guard let viewJson, !self.stopped else { return }
            if self.coreTimeline == nil {
                self.coreTimeline = try? await core.makeTimeline(sessionId: self.sessionId)
            }
            guard let timeline = self.coreTimeline else { return }
            if let patch = try? await timeline.apply(sessionViewJson: viewJson, changesJson: changesJson) {
                self.lastCorePatch = patch
                self.coreRowsJson = await timeline.rowsJson()
                self.coreTimelineRevision += 1
            }
            self.scheduleWindowSync()
        }
    }

    private func changesTouchSession(_ changesJson: String) -> Bool {
        guard let value = decodeJSON(changesJson), case .array(let changes) = value else {
            return false
        }
        if changes.isEmpty { return false }
        for change in changes {
            if let sid = change["sessionId"]?.stringValue {
                if sid == sessionId { return true }
            } else {
                // A change without a session id cannot be attributed; apply
                // it and let the presenter ignore what it does not know.
                return true
            }
        }
        return false
    }

    func handleCoreReconnected() {
        guard !stopped, let core = activeCore ?? coreProvider() else { return }
        activeCore = core
        reconnectNotice.update(.connected)
        coreOpenTask?.cancel()
        coreOpenTask = Task { [weak self] in
            await self?.openCoreSession(core)
            self?.scheduleWindowSync()
        }
    }

    func handleCoreDisconnected() {
        guard !stopped else { return }
        reconnectNotice.update(.backoff(attempt: 1))
    }

    /// Coalesced tail sync for the legacy window after core notifications.
    private func scheduleWindowSync() {
        guard !stopped, !windowSyncScheduled else { return }
        windowSyncScheduled = true
        windowSyncTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(40))
            guard let self, !Task.isCancelled else { return }
            self.windowSyncScheduled = false
            if let controller = self.windowController {
                await controller.syncTail(ensureAfterCurrent: true)
            }
            self.onStoreActivity?()
        }
    }
}
