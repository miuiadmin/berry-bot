import Foundation
import BerryClient
import BerryProtocol
import Observation

/// Sessions whose metadata carries no machine id group under this filter id.
let unknownMachineFilterId = "__unknown__"

/// One rendered list row: the summary plus everything derived for display.
struct SessionRowUI: Identifiable, Equatable {
    let summary: SessionSummary
    /// `getSessionTitle` port: name → summary text → path tail → id prefix.
    let title: String
    /// Short project name only. Paths, machine/worktree details and the
    /// conversation summary stay out of the compact home row.
    let project: String?
    /// Raw flavor id (`claude`, `codex`, …); labels resolve via the catalog.
    let flavor: String?
    let unread: Bool

    var id: String { summary.id }
    var status: SessionRowStatus? { SessionRowStatus(summary: summary) }
    /// Presence is a *liveness* question (a meter whose supervisor went quiet is
    /// a record, not work), so it needs the clock — the hub's, when this device has
    /// a sample of it (`HubClock.hubNowMs()`), and no answer at all when it has
    /// none. The row re-reads it per minute, exactly like its age label.
    func presence(nowMs: Int?) -> SessionPresence { SessionPresence(summary: summary, nowMs: nowMs) }
    /// Only a running job is shown; finished ones leave no trace on the row.
    var runningJob: AttachedJob? { summary.runningAttachedJob }
}

extension SessionSummary {
    /// A running *row* for display (tiann/hapi#1404; web `hasRunningAttachedJob`):
    /// the meter chip and the list lenses keep it visible even after its
    /// supervisor stopped reporting. Not the "busy" answer — that is
    /// `jobState(nowMs:)` (`BerryProtocol.SessionSummary.hasLiveAttachedJob`),
    /// the one predicate the hub and the delete confirmations share.
    var runningAttachedJob: AttachedJob? {
        attachedJob?.isRunning == true ? attachedJob : nil
    }
}

/// The agent icon's presence badge (web `SessionRowSummary`, #2296). Every
/// state has its own mark, so none is shown by the absence of one: solid and
/// pulsing while working (blue when only background tasks run), a ring when
/// connected and waiting, a power mark when stopped or archived. A **live**
/// attached job counts as working even when the agent is idle or gone; a
/// `running` meter nobody has heard from in 15 minutes is a record, so a
/// disconnected row wears a still amber mark ([`stalled`]) instead of the
/// working pulse — not "running" forever (#1404 met #2296).
enum SessionPresence: Equatable {
    case working
    case background
    case waiting
    case stopped
    /// A `running` attached job whose supervisor stopped reporting (web
    /// `isAttachedJobStale`): amber and still, never "running". It promises
    /// nothing about its own removal — the row's line says how long its
    /// silence is, and clearing it is the hub's call.
    case stalled

    /// - `nowMs` is the hub's clock, or `nil` when this device holds no sample of
    ///   it (`HubClock.hubNowMs()`): then the row's verdict is unknown and takes no
    ///   part in the badge.
    init(summary: SessionSummary, nowMs: Int?) {
        // The hub's own verdict, aged on the hub's clock (`?jobStates=true`):
        // `live` work, a `stale` record, or no running row at all. A row that
        // carries no verdict falls back to the same predicate the hub used.
        let job = summary.jobClaim(now: nowMs)
        // Same precedence as web: background-only before an attached job.
        if summary.active && !summary.thinking && summary.backgroundTaskCount > 0 {
            self = .background
        } else if (summary.active && summary.thinking) || job == .live {
            self = .working
        } else if summary.active {
            // Connected: the agent owns the mark, and a leftover meter says its
            // own piece on the row's amber line instead of the badge.
            self = .waiting
        } else if job == .stale {
            // Gone, but its meter is still on the row: a record, not work.
            self = .stalled
        } else {
            // Unknown is not `stalled`: "Job not reporting" is a claim, and without
            // a hub sample there is no clock to make it on (a fast device would say
            // it of work still in progress). The chip stays — it is the projection,
            // a fact from the moment it was written, not a claim about now.
            self = .stopped
        }
    }

    var pulses: Bool { self == .working || self == .background }

    /// Localize in the view so its locale also governs previews/specimens.
    var titleKey: String {
        switch self {
        case .working: return "Running"
        case .background: return "Background tasks running"
        case .waiting: return "Connected"
        case .stopped: return "Stopped"
        case .stalled: return "Job not reporting"
        }
    }
}

/// Presentation only: request totals/kinds come from the hub, independently
/// of the capped request slice and the local read watermark.
enum SessionRowStatus: Equatable {
    case needsReply(Int)
    case needsApproval(Int)
    case needsAttention(Int)

    init?(summary: SessionSummary) {
        let count = summary.pendingRequestsCount
        if count > 0 {
            let kinds = Set(summary.pendingRequestKinds)
            if kinds == [.input] {
                self = .needsReply(count)
            } else if kinds == [.permission] {
                self = .needsApproval(count)
            } else {
                self = .needsAttention(count)
            }
        } else {
            return nil
        }
    }

    /// Localize in the view so its locale also governs previews/specimens.
    var titleKey: String {
        switch self {
        case .needsReply: return "Needs reply"
        case .needsApproval: return "Needs approval"
        case .needsAttention: return "Needs attention"
        }
    }

    var count: Int {
        switch self {
        case .needsReply(let count), .needsApproval(let count), .needsAttention(let count): return count
        }
    }

    /// Unfilled attention symbols; activity is the agent icon's presence
    /// badge. Status wording/count remain available to VoiceOver.
    var symbolName: String {
        switch self {
        case .needsReply: return "bubble.left"
        case .needsApproval: return "hand.raised"
        case .needsAttention: return "exclamationmark.bubble"
        }
    }
}

struct MachineFilterUI: Identifiable, Equatable {
    /// Machine id or `unknownMachineFilterId`.
    let id: String
    let label: String
    let sessionCount: Int
}

/// Web "Show" filter. Archived means not connected: closed sessions and ones
/// whose CLI went away. A running attached job keeps an idle session under
/// Active and out of Archived (web #1404 exception) — a running *row*, even a
/// zombie one: hiding a record the operator may need to see is worse than
/// showing it under the wrong lens, and the row itself says it is stale.
enum SessionListStatus: Hashable {
    case all
    case active
    case archived

    func includes(_ summary: SessionSummary) -> Bool {
        let live = summary.active || summary.runningAttachedJob != nil
        switch self {
        case .all: return true
        case .active: return live
        case .archived: return !live
        }
    }
}

/// Transient, per-home filters. Add future dimensions here, not to navigation.
/// Ordering is a persisted preference instead (`SessionListOrderPrefs`).
struct SessionListFilters: Equatable, Hashable {
    var machineId: String?
    var status = SessionListStatus.all
    /// Web "unread only" lens: hide sessions already read in this namespace.
    var unreadOnly = false

    var isActive: Bool { machineId != nil || status != .all || unreadOnly }
}

/// Session-list presentation state over the `HubSession` stores — the iOS
/// counterpart of the Android reference's `SessionListViewModel`: row/filter
/// derivation, refresh + offline/loaded flags, last-seen stamping, and
/// pin/archive/rename/delete/reopen forwarding (optimism lives in the
/// store). The SSE
/// subscription itself is owned by `HubSession`, not this model.
@MainActor @Observable
final class SessionListModel {
    private let sessionStore: any SessionListStoring
    private let machineStore: any MachineListStoring
    private let lastSeenStore: LastSeenStore
    private let orderPrefs: SessionListOrderPrefs
    private let hubUrl: String
    /// Reopen follows a superseding id with the composer draft (web
    /// `transferComposerDraftThenNavigate`).
    private let drafts: (any ChatDrafts)?

    /// Not persisted: a new home / hub starts with all sessions.
    private(set) var filters = SessionListFilters()
    /// Text search (`.searchable`); ranks by relevance while non-blank.
    var searchQuery = ""
    /// The split detail's session stays listed under the unread lens.
    var selectedSessionId: String?
    private(set) var isRefreshing = false
    /// Last refresh failed — show the offline state over snapshot data.
    private(set) var isOffline = false
    /// Last successful list fetch, for the offline notice's "updated …".
    private(set) var lastRefreshedAt: Date?
    private(set) var hasRefreshedOnce = false
    @ObservationIgnored private var hasAttemptedRefresh = false
    /// Transient row-action failure for an alert.
    var actionError: String?

    convenience init(session: HubSession) {
        self.init(
            sessionStore: session.sessionStore, machineStore: session.machineStore,
            lastSeenStore: session.lastSeenStore, orderPrefs: .shared, hubUrl: session.hubUrl,
            drafts: UserDefaultsChatDrafts(scope: session.localScope)
        )
    }

    /// Without `orderPrefs` the order is in memory only, so tests never read
    /// or write the host app's stored choice.
    init(
        sessionStore: any SessionListStoring,
        machineStore: any MachineListStoring,
        lastSeenStore: LastSeenStore,
        orderPrefs: SessionListOrderPrefs? = nil,
        hubUrl: String,
        drafts: (any ChatDrafts)? = nil
    ) {
        self.sessionStore = sessionStore
        self.machineStore = machineStore
        self.lastSeenStore = lastSeenStore
        self.orderPrefs = orderPrefs ?? SessionListOrderPrefs(defaults: nil)
        self.hubUrl = hubUrl
        self.drafts = drafts
    }

    // MARK: - Derived state

    /// The hub's clock, advanced by measured elapsed time since the last
    /// `serverTime` sample. Every job predicate (presence badge, stale-record
    /// menu gate, delete confirmations) is evaluated on it: heartbeat instants
    /// belong to the hub, and a device a few minutes off must not age a live
    /// meter into a record — or keep a dead one pulsing.
    ///
    /// Falls back to the device's wall clock until the first sample (hubs older
    /// than v29.258 send no `serverTime` at all).
    ///
    /// For **ages** only. Anything that *claims* — the badge, the stale-record
    /// menu item, the job line's amber suffix, both delete confirmations — reads
    /// ``hubClaimMs``, which is `nil` when there is no sample and ends the claim
    /// with the first answer that carries a clock.
    var hubNowMs: Int { hubClock.now() }

    /// The instant a claim about the hub's work may be measured on, or `nil` when
    /// this device holds no hub sample (`HubClock.hubNowMs()` — the reason, and
    /// why a claim is worse than no claim, is documented there).
    var hubClaimMs: Int? { hubClock.hubNowMs() }

    /// The sample the job predicates are evaluated on, for views that tick
    /// their own clock (`TimelineView`): reading it at each tick keeps elapsed
    /// time measured rather than compared against the device's wall clock.
    var hubClock: HubClock { sessionStore.hubClock }

    /// True once either the snapshot or a refresh produced a list.
    var hasLoaded: Bool {
        hasRefreshedOnce || !sessionStore.sessions.isEmpty
    }

    /// All session groups, including historical / unidentified machines.
    /// The online roster is only a source of labels, never filter membership.
    var machineFilterIds: Set<String> {
        Set(sessionStore.sessions.map { $0.metadata?.machineId ?? unknownMachineFilterId })
    }

    /// Counts are pre-filter. Names, not live counts, determine menu order.
    var machineFilters: [MachineFilterUI] {
        var counts: [String: Int] = [:]
        for summary in sessionStore.sessions {
            let id = summary.metadata?.machineId ?? unknownMachineFilterId
            counts[id, default: 0] += 1
        }
        var names: [String: String] = [:]
        for machine in machineStore.machines where counts[machine.id] != nil {
            guard let metadata = machine.metadata else { continue }
            let displayName = metadata.displayName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let host = metadata.host.trimmingCharacters(in: .whitespacesAndNewlines)
            let name = displayName.isEmpty ? host : displayName
            if !name.isEmpty { names[machine.id] = name }
        }
        let nameCounts = Dictionary(grouping: names.values, by: { $0.lowercased() }).mapValues(\.count)
        return counts
            .map { entry in
                let id = entry.key
                let label: String
                if id == unknownMachineFilterId {
                    label = String(localized: "Unknown machine")
                } else if let name = names[id] {
                    label = nameCounts[name.lowercased(), default: 0] > 1
                        ? "\(name) · \(id.prefix(8))" : name
                } else {
                    label = String(format: String(localized: "Machine · %@"), String(id.prefix(8)))
                }
                return MachineFilterUI(id: id, label: label, sessionCount: entry.value)
            }
            .sorted { lhs, rhs in
                func rank(_ id: String) -> Int {
                    id == unknownMachineFilterId ? 2 : (names[id] == nil ? 1 : 0)
                }
                if rank(lhs.id) != rank(rhs.id) { return rank(lhs.id) < rank(rhs.id) }
                let order = lhs.label.localizedStandardCompare(rhs.label)
                return order == .orderedSame ? lhs.id < rhs.id : order == .orderedAscending
            }
    }

    /// The menu also holds sorting, the status/unread filters and Mark All
    /// as Read; an applied filter keeps it reachable over an empty list.
    var showsFilterMenu: Bool {
        !sessionStore.sessions.isEmpty || filters.status != .all || filters.unreadOnly
    }

    var showsMachineFilter: Bool {
        machineFilterIds.count >= 2
    }

    var hasActiveFilters: Bool {
        activeMachineFilter != nil || filters.status != .all || filters.unreadOnly
    }

    var order: SessionListOrder { orderPrefs.order }

    /// Filters or a non-default order: the menu button is tinted.
    var isCustomized: Bool { hasActiveFilters || !order.isDefault }

    var isSearching: Bool {
        !searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// Never render an invalid filter, even before the view reconciles it.
    var activeMachineFilter: String? {
        guard let machineId = filters.machineId else { return nil }
        let ids = machineFilterIds
        guard ids.count >= 2, ids.contains(machineId) else {
            return nil
        }
        return machineId
    }

    var filterSummary: String? {
        var parts: [String] = []
        switch filters.status {
        case .all: break
        case .active: parts.append(String(localized: "Active only"))
        case .archived: parts.append(String(localized: "Archived only"))
        }
        if filters.unreadOnly {
            parts.append(String(localized: "Unread only"))
        }
        if let id = activeMachineFilter,
           let machine = machineFilters.first(where: { $0.id == id }) {
            parts.append(String(format: String(localized: "Machine: %@"), machine.label))
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    func setUnreadOnly(_ enabled: Bool) {
        filters.unreadOnly = enabled
    }

    func setStatus(_ status: SessionListStatus) {
        filters.status = status
    }

    func setSort(_ sort: SessionListSort) {
        orderPrefs.setSort(sort)
    }

    func setActiveFirst(_ enabled: Bool) {
        orderPrefs.setActiveFirst(enabled)
    }

    /// Content not yet read by a client in this namespace.
    var unreadCount: Int {
        let readState = lastSeenStore.state
        let followedTails = lastSeenStore.followedTails
        return sessionStore.sessions.filter {
            LastSeenStore.isUnread($0, state: readState, followedTails: followedTails)
        }.count
    }

    /// Capture the observed heads; concurrent output must remain unread.
    func markAllRead() {
        let observed = sessionStore.sessions
        Task {
            for summary in observed {
                await lastSeenStore.markSeen(sessionId: summary.id,
                    revision: summary.contentRevision ?? 0, serverState: summary.readState)
            }
            if let error = lastSeenStore.persistenceError { actionError = error }
        }
    }

    /// Swipe action: mark the observed head of one session as read.
    func markRead(sessionId: String) {
        guard let summary = sessionStore.sessions.first(where: { $0.id == sessionId }) else { return }
        Task {
            await lastSeenStore.markSeen(sessionId: summary.id,
                revision: summary.contentRevision ?? 0, serverState: summary.readState)
            if let error = lastSeenStore.persistenceError { actionError = error }
        }
    }

    func selectMachine(_ id: String?) {
        filters.machineId = id
        reconcileFilters()
    }

    func clearFilters() {
        filters = SessionListFilters()
    }

    /// Clear the stored pick as well, so a vanished group cannot resurrect it.
    func reconcileFilters() {
        if filters.machineId != activeMachineFilter {
            filters.machineId = nil
        }
    }

    /// Machine filter → status → unread lens (both keep the selected
    /// session) → order. Text search ranks by relevance instead, with the base
    /// order as tie-break as on web, keeping pin sections so the Pinned header
    /// still applies.
    var rows: [SessionRowUI] {
        let readState = lastSeenStore.state
        let followedTails = lastSeenStore.followedTails
        let activeFilter = activeMachineFilter
        let status = filters.status
        var visible = sessionStore.sessions.filter { summary in
            if let activeFilter, (summary.metadata?.machineId ?? unknownMachineFilterId) != activeFilter {
                return false
            }
            return status.includes(summary) || summary.id == selectedSessionId
        }
        if filters.unreadOnly {
            visible = visible.filter { summary in
                summary.id == selectedSessionId
                    || LastSeenStore.isUnread(summary, state: readState, followedTails: followedTails)
            }
        }
        if isSearching {
            let labels = Dictionary(uniqueKeysWithValues: machineFilters.map { ($0.id, $0.label) })
            if let index = SessionListSearch.scoreIndex(sessions: visible, query: searchQuery, machineLabel: { id in
                labels[id ?? unknownMachineFilterId] ?? ""
            }) {
                visible = SessionListSearch.rank(visible, by: index)
            }
        } else if order != .base {
            // The store already keeps the base order.
            visible = sortSessionSummaries(visible, order: order)
        }
        return visible.map { summary in
            SessionRowUI(
                summary: summary,
                title: Self.sessionTitle(summary),
                project: Self.projectLabel(summary),
                flavor: summary.metadata?.flavor,
                unread: LastSeenStore.isUnread(summary, state: readState, followedTails: followedTails)
            )
        }
    }

    /// Every order puts globalPinned/pinned rows first; this boundary index
    /// is where the pinned section ends.
    static func pinnedCount(of rows: [SessionRowUI]) -> Int {
        rows.prefix { $0.summary.globalPinned == true || $0.summary.pinned == true }.count
    }

    /// Use the worktree's owning project, not its temporary checkout name.
    /// The home needs a scan key, not a repeated path or machine inventory.
    static func projectLabel(_ summary: SessionSummary) -> String? {
        guard let path = summary.metadata?.worktree?.basePath ?? summary.metadata?.path else { return nil }
        return path.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init)
    }

    // MARK: - Actions

    /// A split sidebar can disappear/reappear just because the window
    /// collapses. Fetch once per home, not once per layout transition;
    /// global SSE recovery and explicit pull-to-refresh still fetch normally.
    func refreshOnFirstAppearance() async {
        guard !hasAttemptedRefresh else { return }
        hasAttemptedRefresh = true
        // The sidebar's SwiftUI task is cancelled when it collapses. The
        // initial fetch belongs to the model, not that transient presentation.
        await Task { await self.refresh() }.value
    }

    /// Pull-to-refresh / initial load. Coalesces concurrent calls.
    func refresh() async {
        guard !isRefreshing else { return }
        hasAttemptedRefresh = true
        isRefreshing = true
        defer { isRefreshing = false }
        do {
            try await sessionStore.refresh()
            reconcileFilters()
            isOffline = false
            lastRefreshedAt = Date()
            hasRefreshedOnce = true
            do { try await machineStore.refresh() }
            catch { actionError = error.localizedDescription }
        } catch {
            isOffline = true
        }
    }

    /// `PUT /sessions/:id/pin` with store-side optimistic re-sort; failures
    /// surface on `actionError`.
    func setPinMode(sessionId: String, mode: SessionPinMode) {
        let store = sessionStore
        Task {
            do {
                try await store.setPinMode(sessionId: sessionId, mode: mode)
            } catch {
                self.actionError = String(
                    format: String(localized: "Pin failed: %@"),
                    error.localizedDescription
                )
            }
        }
    }

    /// `POST /sessions/:id/archive` with store-side optimistic removal;
    /// failures surface on `actionError`.
    func archiveSession(sessionId: String) {
        let store = sessionStore
        Task {
            do {
                try await store.archiveSession(sessionId: sessionId)
            } catch {
                self.actionError = String(
                    format: String(localized: "Archive failed: %@"),
                    error.localizedDescription
                )
            }
        }
    }

    /// `PATCH /sessions/:id` with a store-side optimistic name.
    func renameSession(sessionId: String, name: String) {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let store = sessionStore
        Task {
            do {
                try await store.renameSession(sessionId: sessionId, name: trimmed)
            } catch {
                self.actionError = String(
                    format: String(localized: "Rename failed: %@"),
                    error.localizedDescription
                )
            }
        }
    }

    /// `DELETE /sessions/:id` (inactive sessions only) with store-side
    /// optimistic removal.
    ///
    /// A 409 is classified by `code`, because the two refusals want opposite
    /// acts: `session_active` means the session is connected again (archive
    /// first), `attached_job_running` means a background job is still
    /// heartbeating — the copy names that job, and archiving changes nothing —
    /// and `codex_resume_pending` asks to archive to confirm termination.
    /// An unclassified 409 keeps the generic line, whose `%@` carries the hub's
    /// own sentence when it gave one.
    func deleteSession(sessionId: String) {
        let store = sessionStore
        Task {
            do {
                try await store.deleteSession(sessionId: sessionId)
            } catch {
                let conflict = sessionDeleteConflict(error)
                // The one 409 that does leave something to clear: a hub that
                // refused on a record it already considers stale. Live rows say
                // `canClearStale: false` and are only ever named.
                if case .attachedJobLive(let job, let canClearStale) = conflict,
                   canClearStale, let job {
                    self.staleJobClearTarget = StaleJobClearTarget(sessionId: sessionId, job: job)
                    return
                }
                if let message = conflict.flatMap(sessionDeleteConflictMessage) {
                    self.actionError = message
                } else {
                    self.actionError = String(
                        format: String(localized: "Delete failed: %@"),
                        hubErrorMessage(error) ?? error.localizedDescription
                    )
                }
            }
        }
    }

    /// The stale record the operator may remove, once the hub has confirmed it
    /// is still a record: `DELETE`/`POST clear-stale` compare the generation,
    /// the start and the heartbeat, so the request carries this exact row.
    struct StaleJobClearTarget: Identifiable, Equatable {
        let sessionId: String
        let job: AttachedJob
        var id: String { "\(sessionId)/\(job.key)" }
    }

    /// What the confirm sheet would remove; nil means nothing to confirm.
    var staleJobClearTarget: StaleJobClearTarget?

    /// `GET /sessions/:id/jobs` first, then offer the record: the hub's own
    /// `primaryState` and the row's own silence decide whether there is a
    /// leftover at all. A job that reports again is work — it is named, never
    /// offered for removal (the hub would answer `409 job_changed` anyway).
    func requestStaleJobClear(sessionId: String, jobKey: String) {
        let store = sessionStore
        Task {
            do {
                let jobs = try await store.sessionJobs(sessionId: sessionId)
                guard let job = jobs.jobs.first(where: { $0.key == jobKey }) ?? jobs.primary else {
                    self.actionError = String(localized: "Job changed; check its current status.")
                    return
                }
                // For the row the hub itself answers for, its verdict wins over
                // our arithmetic: `live` is work, whatever our clock says — and it
                // is the hub's word, so it needs no clock of this device's.
                let hubSaysLive = jobs.primaryState == .live && jobs.primary?.key == job.key
                let stillReporting = String(
                    format: String(localized: "“%@” is still reporting. Wait for it to finish before deleting the session; no further archive is needed."),
                    job.label
                )
                guard job.isRunning else {
                    self.actionError = String(localized: "Job changed; check its current status.")
                    return
                }
                guard !hubSaysLive else {
                    self.actionError = stillReporting
                    return
                }
                // Its *silence*, though, is a claim, and a claim needs the hub's
                // clock: an erase is irreversible, and a deadline aged on the
                // device's wall clock is a claim nobody made — a phone twenty minutes
                // fast names a meter that is still reporting (`HubClock.hubNowMs()`).
                // A hub that sends no `serverTime` sends no clock to age this record
                // on, so the row is not offered at all; the hub's own
                // `409 attached_job_running` still guards the ones it does refuse.
                guard let nowMs = jobs.serverTime else {
                    self.actionError = String(localized: "The hub didn't say what time it is, so this record was not checked. Nothing was removed.")
                    return
                }
                guard job.isStale(nowMs: nowMs) else {
                    self.actionError = stillReporting
                    return
                }
                self.staleJobClearTarget = StaleJobClearTarget(sessionId: sessionId, job: job)
            } catch {
                self.actionError = String(
                    format: String(localized: "Couldn't clear the stale job record: %@"),
                    error.localizedDescription
                )
            }
        }
    }

    /// `POST /sessions/:id/jobs/:key/clear-stale` for the confirmed record.
    /// Only the record is erased: the process (if any) runs on, and the session
    /// is untouched. `job_changed` means the row moved between the read and the
    /// clear — say so instead of pretending it was removed.
    func confirmStaleJobClear(_ target: StaleJobClearTarget) {
        let store = sessionStore
        staleJobClearTarget = nil
        Task {
            do {
                try await store.clearStaleSessionJob(
                    sessionId: target.sessionId,
                    jobKey: target.job.key,
                    observation: SessionJobObservation(job: target.job)
                )
            } catch {
                if (error as? APIError)?.code == "job_changed" {
                    self.actionError = String(localized: "Job changed; check its current status.")
                } else {
                    self.actionError = String(
                        format: String(localized: "Couldn't clear the stale job record: %@"),
                        error.localizedDescription
                    )
                }
            }
        }
    }

    static func currentEpochMs() -> Int {
        Int(Date().timeIntervalSince1970 * 1000)
    }

    /// `POST /sessions/:id/reopen`, then open the (possibly superseding)
    /// session, carrying its composer draft along.
    func reopenSession(sessionId: String, onReopened: @escaping @MainActor (String) -> Void) {
        let store = sessionStore
        Task {
            do {
                let response = try await store.reopenSession(sessionId: sessionId)
                if response.sessionId != sessionId {
                    self.drafts?.move(fromSessionId: sessionId, toSessionId: response.sessionId)
                }
                onReopened(response.sessionId)
            } catch {
                self.actionError = formatReopenError(error)
                    ?? String(localized: "Failed to reopen session")
            }
        }
    }

    // MARK: - Helpers

    /// `getSessionTitle` (`web/src/lib/sessionTitle.ts`): name → summary
    /// text → path tail → id prefix.
    static func sessionTitle(_ summary: SessionSummary) -> String {
        SessionListSearch.sessionTitle(summary)
    }
}

/// Compact relative-age label for list rows ("now", "5m", "3h", "2d").
/// Minute granularity is deliberate: it is why sub-minute `activeAt` churn
/// can be dropped as render-irrelevant (`sse.md#keep-alive-noise`). Mirrors
/// the Android reference (`formatRelativeAge`).
func formatRelativeAge(now: Date, thenEpochMs: Int) -> String {
    let delta = Int(now.timeIntervalSince1970 * 1000) - thenEpochMs
    if delta < 60_000 { return String(localized: "now") }
    let minutes = delta / 60_000
    if minutes < 60 { return "\(minutes)m" }
    let hours = minutes / 60
    if hours < 24 { return "\(hours)h" }
    let days = hours / 24
    if days < 7 { return "\(days)d" }
    let weeks = days / 7
    if weeks < 5 { return "\(weeks)w" }
    let months = days / 30
    if months < 12 { return "\(months)mo" }
    return "\(days / 365)y"
}
