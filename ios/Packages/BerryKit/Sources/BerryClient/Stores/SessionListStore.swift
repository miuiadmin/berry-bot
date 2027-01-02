import Foundation
import BerryProtocol
import Observation

/// The session-facing store surface the routing/UI layers depend on
/// (``SessionListStore`` is the production implementation; tests substitute
/// fakes — the same interface extraction as the Android reference port's
/// `SessionListStore`).
@MainActor
public protocol SessionListStoring: AnyObject {
    /// Sorted with `sortSessionSummaries` (manual pins, then user-input recency).
    var sessions: [SessionSummary] { get }

    /// `GET /api/sessions` — replaces the list wholesale. Throws on failure.
    func refresh() async throws

    /// Coalesced fire-and-forget ``refresh()`` (the web's 16 ms invalidation
    /// batch).
    func scheduleRefresh()

    /// Handshake-`gap` recovery: list + every cached detail. Throws when the
    /// list refetch itself fails (per-detail failures are swallowed).
    func fullResync() async throws

    /// Routes `session-added/updated/removed/ended` into the caches.
    func applySessionEvent(_ event: SyncEvent)

    /// `PUT /sessions/:id/pin`, optimistic.
    func setPinMode(sessionId: String, mode: SessionPinMode) async throws

    /// `POST /sessions/:id/archive`, optimistic removal.
    func archiveSession(sessionId: String) async throws

    /// `PATCH /sessions/:id` rename, optimistic `metadata.name`; rolls
    /// forward to server truth on failure.
    func renameSession(sessionId: String, name: String) async throws

    /// `DELETE /sessions/:id`, optimistic removal; 409 while active
    /// (restore + rethrow).
    func deleteSession(sessionId: String) async throws

    /// `POST /sessions/:id/reopen` — the returned id may differ (superseding
    /// spawn); 422 when required metadata is gone.
    func reopenSession(sessionId: String) async throws -> ReopenSessionResponse

    /// `GET /sessions/:id/jobs` — every attached job of the session, the row the
    /// list projects, and what that projection means (`live|stale|none`). The
    /// only place a client learns whether a session's meter is work or a record.
    func sessionJobs(sessionId: String) async throws -> SessionJobsResponse

    /// `POST /sessions/:id/jobs/:key/clear-stale` — removes one **record**,
    /// observed field by field (generation, start, heartbeat). The hub refuses
    /// a row that reports again (`409 job_changed`) or is still live.
    func clearStaleSessionJob(
        sessionId: String,
        jobKey: String,
        observation: SessionJobObservation
    ) async throws

    /// The hub's clock, sampled from the last answer that carried it — the
    /// `X-Berry-Server-Time` header of a `?jobStates=true` list read (which a
    /// `304` carries too), or `serverTime` in the body of a hub older than the
    /// header, or a `/jobs` read.
    ///
    /// Heartbeat instants belong to the hub: every job predicate a view or a
    /// model evaluates must be handed `hubClock.now()`, never `Date()`. Without
    /// a sample it answers with the device's wall clock — the pre-v29.256
    /// behaviour, kept only for hubs that never send a clock at all.
    ///
    /// Ages ask `now()`; a **claim** about the hub's work ("still busy",
    /// "clearable") asks `hubNowMs()` and takes `nil` as the answer when there is
    /// no sample — `SessionSummary.jobClaim(now:)` is how a surface reads it.
    var hubClock: HubClock { get }
}

extension SessionListStoring {
    /// Stores that never see a response (test doubles, offline fakes) answer
    /// with the device clock — the documented fallback.
    public var hubClock: HubClock { HubClock() }
}

/// Session list + detail cache for one hub, fed by the global SSE pipe
/// through ``applySessionEvent(_:)`` (see `SyncEventRouter`) and by REST
/// (``refresh()``). Mirrors the web reference's cache handlers in
/// `web/src/hooks/useSSE.ts` via the Android port (`SessionStore`):
///
/// - **Summaries** (the list): full-`Session` payloads upsert via
///   `SummaryPatching.toSessionSummary` (preserving the hub-computed
///   scheduled-message fields the projection cannot derive); `SessionPatch`
///   payloads apply through `SummaryPatching.applySessionSummaryPatch` —
///   versioned fields gated `>=` against the summary's own watermarks — and
///   keep-alive churn is dropped by `SummaryPatching.isRenderIrrelevantPatch`
///   before re-sorting.
/// - **Details** (per-id `Session`): populated only by
///   ``loadSessionDetail(_:)`` (a screen opened the session) or a
///   full-session SSE payload; patches apply with the **strict-`>`**
///   versioned gates of `applySessionDetailPatch`. Where the web queues a
///   React-Query detail invalidation for an uncached session, this store
///   does nothing — an uncached detail has no observers, and opening the
///   session fetches fresh.
/// - Unparseable/absent `session-updated` data falls back to REST
///   (`sse.md#versioned-patch-algorithm` step 3): list refetch + refetch of
///   the cached detail, if any. An *empty* `{}` patch counts as unparseable
///   too — the wire union decodes it as an all-nil `SessionPatch`, but the
///   web's `getSessionPatch` rejects empty objects, so it must take the REST
///   fallback here as well (the Android port bakes the same rule into
///   `SessionPatches.parse`).
///
/// The summary list persists as a debounced JSON snapshot per hub
/// (`sessions.json` under `snapshotDirectory`) for instant cold start;
/// details are memory-only (message windows own their snapshots in M2d).
@MainActor @Observable
public final class SessionListStore: SessionListStoring {
    /// Sorted list rows. Assigned only through ``setSessions(_:)`` so every
    /// real change also bumps ``listRevision`` and schedules a snapshot.
    public private(set) var sessions: [SessionSummary]

    /// All cached details, keyed by session id.
    public private(set) var details: [String: Session] = [:]

    /// Bumps on every real list mutation. Keep-alive suppression means an
    /// applied event does not necessarily move it — tests (and diff-averse
    /// UI) can use it where the reference asserts object identity.
    public private(set) var listRevision = 0

    /// The hub's clock, sampled from every answer that carries one: the
    /// `X-Berry-Server-Time` header of the list read (`200` **and** `304` — a
    /// `304` has no body, so the header is all it has), or the envelope's
    /// `serverTime` from a hub that predates the header.
    /// Job predicates (`SessionSummary.jobState(nowMs:)`) are evaluated on it,
    /// never on `Date()`: a device a few minutes off must not age a live meter
    /// into a record. Observing here (rather than in each view) keeps one
    /// sample for the whole app.
    public private(set) var hubClock = HubClock()

    /// Fired with the session id when a `session-updated` patch carries
    /// `scratchlistUpdatedAt` — a bare refetch trigger for that session's
    /// scratchlist (A-M4b); the timestamp is the signal, never data. Wired by
    /// `HubSession` to `ScratchlistStore.handleInvalidation` (the iOS seam
    /// for the Android `SessionStore.scratchlistInvalidations` flow).
    @ObservationIgnored public var onScratchlistInvalidation: (@MainActor (String) -> Void)?

    /// Authoritative removal only: SSE from either pipe, or a successful
    /// archive/delete. Optimistic list removal/rollback, filters and failed refreshes
    /// must not dismiss a client's currently selected session.
    @ObservationIgnored public var onListRefreshed: (@MainActor () -> Void)?
    /// Optional BerryCore refresh (`2.2-W3-04`): when the hub's Rust core is
    /// running it returns the projected rows; `nil` keeps the legacy REST
    /// path (offline/tests).
    @ObservationIgnored public var coreRefresh: (@MainActor () async throws -> [SessionSummary]?)?
    @ObservationIgnored public var onSessionRemoved: (@MainActor (String) -> Void)?

    @ObservationIgnored private let api: APIClient
    @ObservationIgnored private let snapshot: DiskCache<[SessionSummary]>?
    @ObservationIgnored private let refreshBatch: Duration
    @ObservationIgnored private var refreshQueued = false
    /// Serializes overlapping refreshes "monotonic by start": a response is
    /// applied only when no later-started refresh already applied its own
    /// (the value-type equivalent of the reference's mutex ordering).
    @ObservationIgnored private var refreshGeneration = 0
    @ObservationIgnored private var lastAppliedRefresh = 0

    public init(
        api: APIClient,
        snapshotDirectory: URL? = nil,
        refreshBatch: Duration = .milliseconds(16)
    ) {
        let cache = snapshotDirectory.map {
            DiskCache<[SessionSummary]>(directory: $0, filename: "sessions.json")
        }
        self.api = api
        self.snapshot = cache
        self.refreshBatch = refreshBatch
        self.sessions = cache?.load().map(sortSessionSummaries) ?? []
    }

    // MARK: - Details

    public func detail(for sessionId: String) -> Session? {
        details[sessionId]
    }

    /// `GET /api/sessions/:id` into the detail cache (chat open / resync).
    @discardableResult
    public func loadSessionDetail(_ sessionId: String) async throws -> Session {
        var session = try await api.session(id: sessionId)
        session.contentRevision = [details[sessionId]?.contentRevision, session.contentRevision].compactMap { $0 }.max()
        session.readState = SessionReadState.merge(details[sessionId]?.readState, session.readState)
        details[sessionId] = session
        return session
    }

    /// Local optimistic mutation of a cached detail (A-M3ab composer/config
    /// flows — the Android `updateDetailLocal` twin). A missing detail is a
    /// no-op: optimistic writes only ever layer on loaded server truth, and
    /// error paths roll forward by refetching (`loadSessionDetail`) rather
    /// than restoring a possibly stale snapshot.
    public func updateDetailLocal(_ sessionId: String, _ transform: (inout Session) -> Void) {
        guard var session = details[sessionId] else { return }
        transform(&session)
        details[sessionId] = session
    }

    /// Drops a detail nobody observes anymore (chat closed).
    public func releaseDetail(_ sessionId: String) {
        details.removeValue(forKey: sessionId)
    }

    /// Forces the debounced snapshot to disk (app background / tests).
    public func flushPersistence() async {
        await snapshot?.flush()
    }

    // MARK: - Refresh

    public func refresh() async throws {
        refreshGeneration += 1
        let generation = refreshGeneration
        if let coreRefresh, let rows = try await coreRefresh() {
            guard generation > lastAppliedRefresh else { return }
            lastAppliedRefresh = generation
            applyCoreSessions(rows)
            return
        }
        // Sample order = request start, so a response to an older in-flight
        // request cannot overwrite a newer clock observation.
        let clockOrder = hubClock.beginSample()
        // `jobStates=true`: the row's busy/clearable answer is the hub's, not
        // one this client re-derives from the raw projection with its own clock
        // (2026-12-11 audit, A). A hub that predates the switch ignores the
        // unknown query, and those rows fall back to the shared predicate.
        let answer = try await api.listSessionsAnswer(jobStates: true)
        // A later-started refresh already applied fresher server truth.
        guard generation > lastAppliedRefresh else { return }
        lastAppliedRefresh = generation
        // The header first: this read is conditional, so the hub answers `304`s,
        // and a `304` has no body — `serverTime` is missing from exactly the
        // answers that repeat most. Sampling the body alone would leave the
        // clock frozen at the last full body it came in, aging `live` verdicts
        // that had already expired. A hub older than the header still answers
        // `serverTime`, which is why the fallback stays.
        if let headerClock = answer.headerClockMs {
            hubClock.observe(hubMs: headerClock, order: clockOrder)
        } else if let serverTime = answer.response?.serverTime {
            hubClock.observe(hubMs: serverTime, order: clockOrder)
        }
        // A `304`: the rows held are still the hub's truth and the clock above was
        // this answer's own. Nothing to apply.
        guard let response = answer.response else { return }
        // A user-input SSE patch can overtake an in-flight REST snapshot.
        let cachedRows = Dictionary(uniqueKeysWithValues: sessions.map { ($0.id, $0) })
        let reconciled = response.sessions.map { row in
            var next = row
            next.contentRevision = [cachedRows[row.id]?.contentRevision, row.contentRevision].compactMap { $0 }.max()
            next.readState = SessionReadState.merge(cachedRows[row.id]?.readState, row.readState)
            if let cached = cachedRows[row.id]?.lastUserMessageAt, cached > (row.lastUserMessageAt ?? Int.min) {
                next.lastUserMessageAt = cached
            }
            // A newer SSE job projection survives the slower read, and the
            // verdict that came with the read is dropped with the projection it
            // no longer describes.
            return SummaryPatching.reconcileAttachedJob(next, cached: cachedRows[row.id])
        }
        setSessions(sortSessionSummaries(reconciled))
        onListRefreshed?()
    }

    /// Replace the list with rows already fetched/projected by the Rust
    /// BerryCore client (`2.2-W3-04`). Merges the same cached watermarks as
    /// ``refresh()`` so a core-driven update cannot regress read state or the
    /// user-input ordering clock.
    public func applyCoreSessions(_ rows: [SessionSummary]) {
        let cachedRows = Dictionary(uniqueKeysWithValues: sessions.map { ($0.id, $0) })
        let reconciled = rows.map { row -> SessionSummary in
            var next = row
            next.contentRevision = [cachedRows[row.id]?.contentRevision, row.contentRevision].compactMap { $0 }.max()
            next.readState = SessionReadState.merge(cachedRows[row.id]?.readState, row.readState)
            if let cached = cachedRows[row.id]?.lastUserMessageAt, cached > (row.lastUserMessageAt ?? Int.min) {
                next.lastUserMessageAt = cached
            }
            return next
        }
        setSessions(sortSessionSummaries(reconciled))
        onListRefreshed?()
    }

    public func scheduleRefresh() {
        guard !refreshQueued else { return }
        refreshQueued = true
        Task { [refreshBatch] in
            try? await Task.sleep(for: refreshBatch)
            self.refreshQueued = false
            // Offline burst — the next SSE event or manual refresh retries.
            try? await self.refresh()
        }
    }

    public func fullResync() async throws {
        try await refresh()
        for sessionId in Array(details.keys) {
            // Keep a stale cached detail on failure; the session pipe
            // re-syncs it. (`_ =`: the refreshed detail is read from
            // `details`, not from this return value.)
            _ = try? await loadSessionDetail(sessionId)
        }
    }

    // MARK: - SSE events

    public func applySessionEvent(_ event: SyncEvent) {
        switch event {
        case .sessionAdded(_, let sessionId, let data),
             .sessionUpdated(_, let sessionId, let data):
            upsertOrPatch(sessionId: sessionId, data: data)
        case .sessionRemoved(_, let sessionId):
            details.removeValue(forKey: sessionId)
            let next = sessions.filter { $0.id != sessionId }
            if next.count != sessions.count {
                setSessions(next)
            }
            onSessionRemoved?(sessionId)
        case .sessionEnded:
            // The reference has no session-ended cache branch: the state
            // change always arrives through the session-updated flow too.
            break
        default:
            break
        }
    }

    // MARK: - Pin / archive

    public func setPinMode(sessionId: String, mode: SessionPinMode) async throws {
        // Optimistic flip mirroring the hub flag mapping
        // (`hub/src/store/sessions.ts setSessionPinMode`): project → pinned,
        // global → globalPinned, none → neither.
        if let index = sessions.firstIndex(where: { $0.id == sessionId }) {
            var list = sessions
            list[index].pinned = mode == .project
            list[index].globalPinned = mode == .global
            setSessions(sortSessionSummaries(list))
        }
        do {
            try await api.setSessionPinMode(id: sessionId, mode: mode)
        } catch {
            // Roll forward to server truth instead of restoring a stale list
            // (SSE may have moved other rows since the optimistic write).
            scheduleRefresh()
            throw error
        }
    }

    public func archiveSession(sessionId: String) async throws {
        let removed = sessions.first { $0.id == sessionId }
        let filtered = sessions.filter { $0.id != sessionId }
        if filtered.count != sessions.count {
            setSessions(filtered)
        }
        do {
            try await api.archiveSession(id: sessionId)
            onSessionRemoved?(sessionId)
        } catch {
            if let removed, !sessions.contains(where: { $0.id == sessionId }) {
                setSessions(sortSessionSummaries(sessions + [removed]))
            }
            throw error
        }
    }

    // MARK: - Rename / delete / reopen

    public func renameSession(sessionId: String, name: String) async throws {
        // Optimistic `metadata.name` on both caches. A row without metadata
        // has nothing renderable to update; server truth arrives via the
        // session-updated patch.
        if let index = sessions.firstIndex(where: { $0.id == sessionId }),
           sessions[index].metadata != nil {
            var list = sessions
            list[index].metadata?.name = name
            setSessions(list)
        }
        updateDetailLocal(sessionId) { $0.metadata?.name = name }
        do {
            try await api.renameSession(id: sessionId, name: name)
        } catch {
            // Roll forward to server truth (an SSE patch may have moved other
            // fields since the optimistic write) — same policy as setPinMode.
            scheduleRefresh()
            if details[sessionId] != nil {
                Task { _ = try? await self.loadSessionDetail(sessionId) }
            }
            throw error
        }
    }

    /// `PATCH /sessions/:id {translateInput}` — optimistic
    /// `metadata.translateInput` on the cached detail (the list summary does
    /// not project it); a failure refetches the detail and rethrows.
    public func setTranslateInput(sessionId: String, enabled: Bool) async throws {
        updateDetailLocal(sessionId) { $0.metadata?.translateInput = enabled }
        do {
            try await api.setSessionTranslateInput(id: sessionId, enabled: enabled)
        } catch {
            if details[sessionId] != nil {
                Task { _ = try? await self.loadSessionDetail(sessionId) }
            }
            throw error
        }
    }

    public func deleteSession(sessionId: String) async throws {
        let removed = sessions.first { $0.id == sessionId }
        let removedDetail = details[sessionId]
        let filtered = sessions.filter { $0.id != sessionId }
        if filtered.count != sessions.count {
            setSessions(filtered)
        }
        details.removeValue(forKey: sessionId)
        do {
            try await api.deleteSession(id: sessionId)
            onSessionRemoved?(sessionId)
        } catch {
            // 409 while active (archive first) or plain failure: restore.
            if let removed, !sessions.contains(where: { $0.id == sessionId }) {
                setSessions(sortSessionSummaries(sessions + [removed]))
            }
            if let removedDetail, details[sessionId] == nil {
                details[sessionId] = removedDetail
            }
            throw error
        }
    }

    public func sessionJobs(sessionId: String) async throws -> SessionJobsResponse {
        let clockOrder = hubClock.beginSample()
        let response = try await api.sessionJobs(id: sessionId)
        // The answer carries the hub's clock: the same sample every other read
        // uses, so "how old is this heartbeat" is answered on one clock.
        if let serverTime = response.serverTime {
            hubClock.observe(hubMs: serverTime, order: clockOrder)
        }
        return response
    }

    public func clearStaleSessionJob(
        sessionId: String,
        jobKey: String,
        observation: SessionJobObservation
    ) async throws {
        try await api.clearStaleSessionJob(id: sessionId, key: jobKey, observation: observation)
        // The meter is gone from the hub's truth: reread so the row stops
        // drawing it (the hub also emits a `session-updated` patch, but the row
        // the operator just confirmed must not linger until it lands).
        scheduleRefresh()
    }

    public func reopenSession(sessionId: String) async throws -> ReopenSessionResponse {
        let response = try await api.reopenSession(id: sessionId)
        // The session-alive SSE may land before or after this answer: show
        // the RETURNED id active now (web `markSessionActiveInCache`).
        let now = Int(Date().timeIntervalSince1970 * 1000)
        if let index = sessions.firstIndex(where: { $0.id == response.sessionId }) {
            var list = sessions
            list[index].active = true
            list[index].activeAt = max(list[index].activeAt, now)
            setSessions(sortSessionSummaries(list))
        }
        updateDetailLocal(response.sessionId) { detail in
            detail.active = true
            detail.activeAt = max(detail.activeAt, now)
        }
        // A superseding spawn is not in the list yet.
        scheduleRefresh()
        return response
    }

    // MARK: - Internal

    private func upsertOrPatch(sessionId: String, data: SessionUpdatedData?) {
        // Order matters and mirrors the reference: full-session check first
        // (`isSessionRecord && data.id === sessionId`), then the strict
        // (non-empty) patch, then the REST fallback. `SessionUpdatedData`
        // already encodes the session-vs-strict-patch discrimination.
        switch data {
        case .session(let full) where full.id == sessionId:
            var merged = full
            merged.contentRevision = [details[full.id]?.contentRevision, full.contentRevision].compactMap { $0 }.max()
            merged.readState = SessionReadState.merge(details[full.id]?.readState, full.readState)
            details[full.id] = merged
            upsertSummary(merged)
        case .patch(let patch) where patch != SessionPatch():
            patchDetail(sessionId: sessionId, patch: patch)
            if !patchSummary(sessionId: sessionId, patch: patch) {
                // Row not in the list yet (fresh spawn raced the refetch).
                scheduleRefresh()
            }
            // Bare refetch trigger for the scratchlist query (never applied
            // onto the session — it carries no such field).
            if patch.scratchlistUpdatedAt != nil {
                onScratchlistInvalidation?(sessionId)
            }
        case .session, .patch, .unrecognized, nil:
            // Mismatched-id full session, empty `{}` patch, unrecognized, or
            // absent payload → REST fallback.
            if details[sessionId] != nil {
                Task {
                    // Stale detail survives until the next successful sync.
                    try? await self.loadSessionDetail(sessionId)
                }
            }
            scheduleRefresh()
        }
    }

    private func upsertSummary(_ session: Session) {
        var list = sessions
        let index = list.firstIndex { $0.id == session.id }
        // The projection cannot derive the hub-computed scheduled-message
        // fields, the attached job, or the verdict beside it — carry them over
        // from the previous row (web `upsertSessionSummary`).
        let summary = SummaryPatching.upsertSessionSummary(session, existing: index.map { list[$0] })
        if let index {
            list[index] = summary
        } else {
            list.append(summary)
        }
        setSessions(sortSessionSummaries(list))
    }

    /// Detail patch with strict-`>` versioned gates; true when a row was
    /// cached. A `nil` apply result is render-irrelevant → keep the previous
    /// value.
    @discardableResult
    private func patchDetail(sessionId: String, patch: SessionPatch) -> Bool {
        guard let current = details[sessionId] else { return false }
        if let next = applySessionDetailPatch(session: current, patch: patch) {
            details[sessionId] = next
        }
        return true
    }

    /// Summary patch (`>=` gates + keep-alive suppression); true when the
    /// row exists.
    private func patchSummary(sessionId: String, patch: SessionPatch) -> Bool {
        guard let index = sessions.firstIndex(where: { $0.id == sessionId }) else { return false }
        let current = sessions[index]
        let next = SummaryPatching.applySessionSummaryPatch(current, patch)
        // Keep-alive noise: activeAt-only movement keeps the previous list
        // (no revision bump, no re-sort, no snapshot write).
        if SummaryPatching.isRenderIrrelevantPatch(current: current, next: next) {
            return true
        }
        var list = sessions
        list[index] = next
        setSessions(sortSessionSummaries(list))
        return true
    }

    private func setSessions(_ next: [SessionSummary]) {
        sessions = next
        listRevision += 1
        // The snapshot keeps the rows, not their verdict: `attachedJobLiveUntil` is
        // an instant on the hub's timeline and the sample that ages it
        // (`HubClock.Sample`) lives in memory only, so a restored row would carry an
        // answer nothing on this device can age — see `HubClock.hubNowMs()` for why
        // that answer is worse than none. The in-memory rows keep it (the next read
        // or patch replaces it, and a sample may already be standing).
        snapshot?.scheduleWrite(next.map { $0.withoutAttachedJobVerdict() })
    }
}
