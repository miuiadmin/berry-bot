import Foundation
import BerryClient
import BerryProtocol
import Testing

/// Transcribes the Android reference suite (`SessionStoreTest.kt`): REST
/// refresh, the full-session / strict-patch / REST-fallback event paths with
/// their divergent version gates, keep-alive identity preservation,
/// optimistic pin/archive, and the cold-start snapshot.
@MainActor
@Suite("SessionListStore")
struct SessionListStoreTests {

    private func makeStore(
        snapshotDirectory: URL? = nil
    ) throws -> (performer: RecordingPerformer, store: SessionListStore) {
        let performer = RecordingPerformer()
        let api = try makeStoreAPIClient(performer: performer)
        let store = SessionListStore(
            api: api,
            snapshotDirectory: snapshotDirectory,
            refreshBatch: .milliseconds(1)
        )
        return (performer, store)
    }

    // MARK: - refresh

    @Test func refreshReplacesTheListWithTheSortedServerResponse() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try sessionsResponseJSON(
            storeSummary("old-inactive", updatedAt: 1_000),
            storeSummary("pinned", updatedAt: 500, pinned: true),
            storeSummary("active", active: true, updatedAt: 100)
        ))
        try await store.refresh()
        #expect(store.sessions.map(\.id) == ["pinned", "active", "old-inactive"])
    }

    @Test func staleRefreshCannotUndoNewerUserInput() async throws {
        let (performer, store) = try makeStore()
        let snapshot = try sessionsResponseJSON(
            storeSummary("a", lastUserMessageAt: 100),
            storeSummary("b", lastUserMessageAt: 200)
        )
        await performer.enqueue(json: snapshot)
        try await store.refresh()
        store.applySessionEvent(try sessionUpdatedEvent("a", dataJSON: "{\"lastUserMessageAt\":300}"))
        await performer.enqueue(json: snapshot)
        try await store.refresh()
        #expect(store.sessions.map(\.id) == ["a", "b"])
        #expect(store.sessions.first?.lastUserMessageAt == 300)
    }

    @Test func refreshFailureThrowsAndKeepsPreviousState() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try sessionsResponseJSON(storeSummary("s1")))
        try await store.refresh()
        await performer.enqueue(status: 500, json: "{\"error\":\"boom\"}")
        var thrown = false
        do {
            try await store.refresh()
        } catch {
            thrown = true
        }
        #expect(thrown, "refresh over a 500 must throw")
        #expect(store.sessions.map(\.id) == ["s1"])
    }

    // MARK: - Job verdict (`?jobStates=true`)

    /// The list read opts into the hub's verdict and samples the hub's clock —
    /// the clock the rows' `attachedJobLiveUntil` deadlines are measured on.
    /// Without the sample every job predicate would fall back to the device's
    /// wall clock (2026-12-11 audit, A).
    @Test func refreshAsksForTheJobVerdictAndSamplesTheHubClock() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try jobVerdictResponseJSON(hubNow: 1_700_000_000_000))
        try await store.refresh()

        let query = await performer.requests.last?.url?.query ?? ""
        #expect(query.contains("jobStates=true"), "the list read must opt in: \(query)")
        #expect(store.hubClock.sample?.hubMs == 1_700_000_000_000)

        let row = try #require(store.sessions.first)
        #expect(row.attachedJobState == .live)
        #expect(row.attachedJobLiveUntil == 1_700_000_000_000)
        // The deadline is exclusive: at it the row is still work in progress.
        #expect(row.jobState(nowMs: 1_700_000_000_000) == .live)
        #expect(row.jobState(nowMs: 1_700_000_000_001) == .stale)
    }

    /// The clock rides the **header** now (hub v29.265+): the list read is
    /// conditional, so the hub answers `304`s — which have no body — and
    /// `serverTime` is missing from exactly the answers that repeat most.
    @Test func refreshSamplesTheClockFromTheHeaderAndAsksPastTheURLCache() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(
            json: try jobVerdictResponseJSON(hubNow: 1_700_000_000_000),
            headers: [HubClock.headerName: "1700000009000"]
        )
        try await store.refresh()

        // The header wins over the body's `serverTime`: it is the clock the `304` will also carry.
        #expect(store.hubClock.sample?.hubMs == 1_700_000_009_000)
        // `URLCache` would otherwise rebuild a stored `200` — the *stored* headers with it — out of a revalidation's
        // `304`, and the sample would be the clock of the last full body instead of this answer's.
        let policy = await performer.requests.last?.cachePolicy
        #expect(policy == .reloadIgnoringLocalCacheData, "the list read must not be answered out of URLCache: \(String(describing: policy))")
    }

    /// A `304` is the answer a conditional read asked for: no body, no error —
    /// the rows held are still the hub's truth, and its header is this answer's
    /// clock.
    @Test func a304KeepsTheRowsAndStillMovesTheClock() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try jobVerdictResponseJSON(hubNow: 1_700_000_000_000))
        try await store.refresh()
        let rows = store.sessions.map(\.id)
        let revision = store.listRevision

        await performer.enqueue(status: 304, json: "", headers: [HubClock.headerName: "1700000030000"])
        try await store.refresh()

        #expect(store.sessions.map(\.id) == rows, "a 304 carries no body: the rows held are still the hub's truth")
        #expect(store.listRevision == revision)
        #expect(store.hubClock.sample?.hubMs == 1_700_000_030_000, "the clock of the 304 itself, which only a header can carry")
    }

    /// An answer carrying no readable clock is not a sample: the device's wall
    /// clock keeps answering, as it does for a hub older than the header.
    @Test func anAnswerWithoutAReadableClockLeavesTheClockUnsampled() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(
            json: try sessionsResponseJSON(storeSummary("s1")),
            headers: [HubClock.headerName: "soon"]
        )
        try await store.refresh()

        #expect(store.hubClock.sample == nil, "an unreadable header must not become a sample")
        #expect(store.sessions.map(\.id) == ["s1"], "the rows still land")
    }

    /// Both keys survive every rebuild path the store owns: a full `Session`
    /// event, and a patch that leaves the projection alone. A patch that
    /// *replaces* the projection drops the verdict with it.
    @Test func theJobVerdictSurvivesTheRebuildPaths() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try jobVerdictResponseJSON(hubNow: 1_700_000_000_000))
        try await store.refresh()

        store.applySessionEvent(try sessionUpdatedEvent(
            "verdict",
            dataJSON: fullSessionJSON(storeSession("verdict", updatedAt: 5_000))
        ))
        let afterFull = try #require(store.sessions.first)
        #expect(afterFull.attachedJobState == .live, "a full session event must keep the verdict")
        #expect(afterFull.attachedJobLiveUntil == 1_700_000_000_000)

        store.applySessionEvent(try sessionUpdatedEvent("verdict", dataJSON: #"{"thinking":true}"#))
        let afterPatch = try #require(store.sessions.first)
        #expect(afterPatch.thinking)
        #expect(afterPatch.attachedJobState == .live, "a patch that keeps the projection keeps the verdict")

        store.applySessionEvent(try sessionUpdatedEvent(
            "verdict",
            dataJSON: #"{"attachedJob":{"version":8,"value":null}}"#
        ))
        let afterJobPatch = try #require(store.sessions.first)
        #expect(afterJobPatch.attachedJobState == nil, "a replaced projection drops the verdict with it")
        #expect(afterJobPatch.attachedJobLiveUntil == nil)
        #expect(afterJobPatch.jobState(nowMs: 1_700_000_000_000) == AttachedJobPrimaryState.none)
    }

    /// A row as `?jobStates=true` renders it, plus the envelope's `serverTime`.
    private func jobVerdictResponseJSON(hubNow: Int) throws -> String {
        let job = """
            {"key":"build","label":"build the docs","status":"running","runId":"run-1",\
            "heartbeatAt":\(hubNow - AttachedJob.staleAfterMs),\
            "latestRunningHeartbeatAt":\(hubNow - AttachedJob.staleAfterMs),\
            "startedAt":\(hubNow - 60_000),"updatedAt":\(hubNow - AttachedJob.staleAfterMs)}
            """
        let row = """
            {"id":"verdict","active":false,"thinking":false,"activeAt":0,"updatedAt":0,\
            "metadataVersion":0,"agentStateVersion":0,"todosUpdatedAt":0,\
            "pendingRequestsCount":0,"pendingRequestKinds":[],"pendingRequests":[],\
            "backgroundTaskCount":0,"futureScheduledMessageCount":0,\
            "attachedJob":\(job),"attachedJobUpdatedAt":7,\
            "attachedJobState":"live","attachedJobLiveUntil":\(hubNow)}
            """
        return "{\"sessions\":[\(row)],\"serverTime\":\(hubNow)}"
    }

    // MARK: - Event: full session

    @Test func fullSessionEventReplacesTheDetailAndUpsertsTheSummary() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try sessionsResponseJSON(
            storeSummary("s1", updatedAt: 100, futureScheduledMessageCount: 2, nextScheduledAt: 999)
        ))
        try await store.refresh()

        let full = storeSession("s1", updatedAt: 5_000, agentStateVersion: 9)
        store.applySessionEvent(try sessionUpdatedEvent("s1", dataJSON: fullSessionJSON(full)))

        #expect(store.detail(for: "s1") == full)
        let row = try #require(store.sessions.first)
        #expect(store.sessions.count == 1)
        #expect(row.updatedAt == 5_000)
        #expect(row.agentStateVersion == 9)
        // Hub-computed fields the projection cannot derive are preserved.
        #expect(row.futureScheduledMessageCount == 2)
        #expect(row.nextScheduledAt == 999)
    }

    @Test func fullSessionEventWithMismatchedIdFallsBackToListRefetch() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try sessionsResponseJSON(storeSummary("s1", updatedAt: 100)))
        try await store.refresh()
        // The refetch triggered by the mismatching payload:
        await performer.enqueue(json: try sessionsResponseJSON(
            storeSummary("s1", updatedAt: 100),
            storeSummary("s2", updatedAt: 50)
        ))

        store.applySessionEvent(
            try sessionUpdatedEvent("s2", dataJSON: fullSessionJSON(storeSession("other-id")))
        )
        #expect(store.detail(for: "s2") == nil)
        try await expectEventually { store.sessions.contains { $0.id == "s2" } }
    }

    // MARK: - Event: patch

    @Test func generatedTitlePatchUpdatesListAndDetailAndRejectsAnOlderTitle() async throws {
        let (_, store) = try makeStore()
        var initial = storeSession("remote", updatedAt: 100)
        initial.metadata = SessionMetadata(path: "/repo", host: "test", flavor: "codex")
        store.applySessionEvent(try sessionUpdatedEvent("remote", dataJSON: fullSessionJSON(initial)))
        let revision = store.listRevision
        let titlePatch = #"{"metadata":{"version":2,"value":{"path":"/repo","host":"test","flavor":"codex","summary":{"text":"Remote title","updatedAt":200}}}}"#
        store.applySessionEvent(try sessionUpdatedEvent("remote", dataJSON: titlePatch))
        #expect(store.sessions.first?.metadata?.summary?.text == "Remote title")
        #expect(store.detail(for: "remote")?.metadata?.summary?.text == "Remote title")
        #expect(store.listRevision > revision)
        store.applySessionEvent(try sessionUpdatedEvent("remote", dataJSON: titlePatch))
        store.applySessionEvent(try sessionUpdatedEvent("remote", dataJSON: #"{"metadata":{"version":1,"value":{"path":"/repo","host":"test"}}}"#))
        #expect(store.sessions.first?.metadata?.summary?.text == "Remote title")
        #expect(store.detail(for: "remote")?.metadata?.summary?.text == "Remote title")
    }

    @Test func staleVersionedPatchLeavesDetailAndSummaryUntouched() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try sessionsResponseJSON(
            storeSummary("s1", updatedAt: 100, agentStateVersion: 5)
        ))
        try await store.refresh()
        store.applySessionEvent(
            try sessionUpdatedEvent("s1", dataJSON: fullSessionJSON(storeSession("s1", agentStateVersion: 5)))
        )

        let revisionBefore = store.listRevision
        store.applySessionEvent(try sessionUpdatedEvent(
            "s1",
            dataJSON: "{\"agentState\":{\"version\":4,\"value\":{\"requests\":{\"r1\":{\"tool\":\"Bash\"}}}}}"
        ))
        #expect(store.detail(for: "s1")?.agentStateVersion == 5)
        #expect(store.detail(for: "s1")?.agentState == nil)
        #expect(store.sessions.count == 1)
        #expect(store.sessions.first?.pendingRequestsCount == 0)
        // Stale patch must keep the list identity (no revision bump).
        #expect(store.listRevision == revisionBefore)
    }

    @Test func equalVersionPatchAppliesToTheSummaryButNotTheDetail() async throws {
        // The replicated web divergence: summary path >= vs detail path >.
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try sessionsResponseJSON(
            storeSummary("s1", updatedAt: 100, agentStateVersion: 5)
        ))
        try await store.refresh()
        store.applySessionEvent(
            try sessionUpdatedEvent("s1", dataJSON: fullSessionJSON(storeSession("s1", agentStateVersion: 5)))
        )

        store.applySessionEvent(try sessionUpdatedEvent(
            "s1",
            dataJSON: "{\"agentState\":{\"version\":5,\"value\":{\"requests\":{\"r1\":{\"tool\":\"Bash\"}}}}}"
        ))
        #expect(store.detail(for: "s1")?.agentState == nil, "detail gates strictly greater")
        let row = try #require(store.sessions.first)
        #expect(row.pendingRequestsCount == 1)
        #expect(row.pendingRequestKinds == [.permission])
    }

    @Test func newerVersionedPatchAppliesWithoutReordering() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try sessionsResponseJSON(
            storeSummary("s1", active: true, updatedAt: 100, lastUserMessageAt: 100, agentStateVersion: 5),
            storeSummary("s2", active: true, updatedAt: 200, lastUserMessageAt: 200)
        ))
        try await store.refresh()
        #expect(store.sessions.map(\.id) == ["s2", "s1"])
        store.applySessionEvent(
            try sessionUpdatedEvent("s1", dataJSON: fullSessionJSON(storeSession("s1", agentStateVersion: 5)))
        )

        store.applySessionEvent(try sessionUpdatedEvent(
            "s1",
            dataJSON: "{\"updatedAt\":300,\"agentState\":{\"version\":6,\"value\":{\"requests\":{\"r1\":{\"tool\":\"Bash\"}}}}}"
        ))
        let detail = store.detail(for: "s1")
        #expect(detail?.agentStateVersion == 6)
        #expect(detail?.agentState?.requests?["r1"]?.tool == "Bash")
        // Permissions update badges, not the user-input ordering clock.
        #expect(store.sessions.map(\.id) == ["s2", "s1"])
        #expect(store.sessions.last?.pendingRequestsCount == 1)
    }

    @Test func attachedJobPatchesUpdateTheRowWithoutARefetch() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try sessionsResponseJSON(storeSummary("s1", updatedAt: 100)))
        try await store.refresh()
        store.applySessionEvent(try sessionUpdatedEvent("s1", dataJSON: """
            {"attachedJob":{"version":3,"value":{"key":"import","label":"Import","status":"running",\
            "heartbeatAt":10,"startedAt":5,"updatedAt":10}}}
            """))
        #expect(store.sessions.first?.attachedJob?.label == "Import")
        #expect(store.sessions.first?.attachedJobUpdatedAt == 3)

        // A full-session event cannot carry the job; the row keeps it.
        store.applySessionEvent(
            try sessionUpdatedEvent("s1", dataJSON: fullSessionJSON(storeSession("s1", updatedAt: 200)))
        )
        #expect(store.sessions.first?.attachedJob?.label == "Import")
        #expect(store.sessions.first?.updatedAt == 200)

        store.applySessionEvent(try sessionUpdatedEvent("s1", dataJSON: "{\"attachedJob\":{\"version\":4,\"value\":null}}"))
        #expect(store.sessions.first?.attachedJob == nil)
        try await Task.sleep(for: .milliseconds(20))
        #expect(await performer.requests.count == 1, "Job patches are applied, not refetched")
    }

    @Test func keepAliveActiveAtOnlyPatchKeepsTheListIdentity() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try sessionsResponseJSON(
            storeSummary("s1", active: true, updatedAt: 100, activeAt: 1_000)
        ))
        try await store.refresh()
        let revisionBefore = store.listRevision
        store.applySessionEvent(
            try sessionUpdatedEvent("s1", dataJSON: "{\"active\":true,\"activeAt\":11000}")
        )
        #expect(store.listRevision == revisionBefore)
    }

    @Test func patchForAnUnlistedSessionFallsBackToAListRefetch() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try sessionsResponseJSON(storeSummary("brand-new", updatedAt: 10)))
        store.applySessionEvent(try sessionUpdatedEvent("brand-new", dataJSON: "{\"updatedAt\":10}"))
        try await expectEventually { store.sessions.contains { $0.id == "brand-new" } }
    }

    @Test func unparseableDataRefetchesListAndCachedDetail() async throws {
        // Detail + list refetch run concurrently — route by path, not FIFO.
        let performer = RoutingPerformer()
        let api = try makeStoreAPIClient(performer: performer)
        let store = SessionListStore(api: api, refreshBatch: .milliseconds(1))

        await performer.setRoutes([
            (pathPrefix: "/api/sessions", json: try sessionsResponseJSON(storeSummary("s1", updatedAt: 100))),
        ])
        try await store.refresh()
        store.applySessionEvent(
            try sessionUpdatedEvent("s1", dataJSON: fullSessionJSON(storeSession("s1", updatedAt: 100)))
        )

        await performer.setRoutes([
            (pathPrefix: "/api/sessions/s1", json: try sessionResponseJSON(storeSession("s1", updatedAt: 900))),
            (pathPrefix: "/api/sessions", json: try sessionsResponseJSON(storeSummary("s1", updatedAt: 900))),
        ])
        // `data` present but neither a Session nor a strict patch.
        store.applySessionEvent(try sessionUpdatedEvent("s1", dataJSON: "{\"unknownKey\":1}"))
        try await expectEventually { store.sessions.contains { $0.updatedAt == 900 } }
        try await expectEventually { store.detail(for: "s1")?.updatedAt == 900 }
    }

    @Test func emptyObjectPatchTakesTheRestFallback() async throws {
        // `{}` decodes as an all-nil strict patch, but the web's
        // `getSessionPatch` rejects empty objects — the store must refetch
        // instead of treating it as an applied no-op.
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try sessionsResponseJSON(storeSummary("s1", updatedAt: 100)))
        try await store.refresh()
        await performer.enqueue(json: try sessionsResponseJSON(storeSummary("s1", updatedAt: 700)))

        store.applySessionEvent(try sessionUpdatedEvent("s1", dataJSON: "{}"))
        try await expectEventually { store.sessions.first?.updatedAt == 700 }
    }

    // MARK: - Event: removal / add

    @Test func sessionRemovedDropsTheRowAndTheDetail() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try sessionsResponseJSON(storeSummary("s1"), storeSummary("s2")))
        try await store.refresh()
        store.applySessionEvent(
            try sessionUpdatedEvent("s1", dataJSON: fullSessionJSON(storeSession("s1")))
        )

        store.applySessionEvent(try sessionRemovedEvent("s1"))
        #expect(store.sessions.map(\.id) == ["s2"])
        #expect(store.detail(for: "s1") == nil)
    }

    @Test func sessionAddedWithAFullSessionInsertsANewRow() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try sessionsResponseJSON(storeSummary("s1", updatedAt: 500)))
        try await store.refresh()
        store.applySessionEvent(
            try sessionAddedEvent("s2", dataJSON: fullSessionJSON(storeSession("s2", updatedAt: 900)))
        )
        #expect(store.sessions.map(\.id) == ["s2", "s1"])
    }

    // MARK: - Pin / archive

    @Test func setPinModeFlipsFlagsOptimisticallyAndResorts() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try sessionsResponseJSON(
            storeSummary("s1", updatedAt: 900),
            storeSummary("s2", updatedAt: 100)
        ))
        try await store.refresh()

        await performer.enqueue(json: "{\"ok\":true}") // PUT pin
        try await store.setPinMode(sessionId: "s2", mode: .project)
        #expect(store.sessions.map(\.id) == ["s2", "s1"])
        #expect(store.sessions.first?.pinned == true)
        #expect(store.sessions.first?.globalPinned == false)

        await performer.enqueue(json: "{\"ok\":true}")
        try await store.setPinMode(sessionId: "s2", mode: .global)
        #expect(store.sessions.first?.pinned == false)
        #expect(store.sessions.first?.globalPinned == true)

        await performer.enqueue(json: "{\"ok\":true}")
        try await store.setPinMode(sessionId: "s2", mode: .none)
        #expect(store.sessions.map(\.id) == ["s1", "s2"])
    }

    @Test func setPinModeFailureRollsForwardToServerTruth() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try sessionsResponseJSON(
            storeSummary("s1", updatedAt: 900),
            storeSummary("s2", updatedAt: 100)
        ))
        try await store.refresh()
        await performer.enqueue(status: 500, json: "{\"error\":\"boom\"}") // PUT pin fails
        await performer.enqueue(json: try sessionsResponseJSON(
            storeSummary("s1", updatedAt: 900),
            storeSummary("s2", updatedAt: 100)
        ))

        var thrown = false
        do {
            try await store.setPinMode(sessionId: "s2", mode: .project)
        } catch {
            thrown = true
        }
        #expect(thrown, "failed pin must rethrow")
        try await expectEventually {
            store.sessions.map(\.id) == ["s1", "s2"] && !store.sessions.contains { $0.pinned == true }
        }
    }

    @Test func archiveRemovesOptimisticallyAndRestoresOnFailure() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try sessionsResponseJSON(
            storeSummary("s1", updatedAt: 900),
            storeSummary("s2", updatedAt: 100)
        ))
        try await store.refresh()

        await performer.enqueue(json: "{\"ok\":true}")
        try await store.archiveSession(sessionId: "s2")
        #expect(store.sessions.map(\.id) == ["s1"])

        await performer.enqueue(status: 409, json: "{\"error\":\"session_inactive\"}")
        var thrown = false
        do {
            try await store.archiveSession(sessionId: "s1")
        } catch {
            thrown = true
        }
        #expect(thrown, "failed archive must rethrow")
        #expect(store.sessions.map(\.id) == ["s1"], "failed archive restores the row")
    }

    // MARK: - Rename / delete / reopen

    @Test func renameUpdatesTheNameOptimisticallyAndRollsForwardOnFailure() async throws {
        let (performer, store) = try makeStore()
        var named = storeSummary("s1", updatedAt: 900)
        named.metadata = SessionSummaryMetadata(name: "Old", path: "/repo")
        await performer.enqueue(json: try sessionsResponseJSON(named, storeSummary("bare", updatedAt: 100)))
        try await store.refresh()

        await performer.enqueue(json: #"{"ok":true}"#)
        try await store.renameSession(sessionId: "s1", name: "New")
        #expect(store.sessions.first { $0.id == "s1" }?.metadata?.name == "New")
        // A row without metadata has nothing renderable to rename.
        await performer.enqueue(json: #"{"ok":true}"#)
        try await store.renameSession(sessionId: "bare", name: "Ignored")
        #expect(store.sessions.first { $0.id == "bare" }?.metadata == nil)

        await performer.enqueue(status: 500, json: #"{"error":"boom"}"#)
        await performer.enqueue(json: try sessionsResponseJSON(named, storeSummary("bare", updatedAt: 100)))
        var thrown = false
        do {
            try await store.renameSession(sessionId: "s1", name: "Rejected")
        } catch {
            thrown = true
        }
        #expect(thrown, "failed rename must rethrow")
        try await expectEventually {
            store.sessions.first { $0.id == "s1" }?.metadata?.name == "Old"
        }
    }

    @Test func deleteRemovesOptimisticallyRestoresOnConflictAndNotifiesOnlyOnSuccess() async throws {
        let (performer, store) = try makeStore()
        var removals: [String] = []
        store.onSessionRemoved = { removals.append($0) }
        await performer.enqueue(json: try sessionsResponseJSON(
            storeSummary("s1", updatedAt: 900),
            storeSummary("s2", updatedAt: 100)
        ))
        try await store.refresh()

        await performer.enqueue(status: 409, json: #"{"code":"session_active","error":"Cannot delete active session. Archive it first."}"#)
        do {
            try await store.deleteSession(sessionId: "s1")
            Issue.record("The delete should fail")
        } catch {
            #expect(isActiveSessionConflict(error), "session_active is the refusal archiving answers")
            #expect(sessionDeleteConflict(error) == .sessionActive)
        }
        #expect(store.sessions.map(\.id) == ["s1", "s2"], "failed delete restores the row in order")
        #expect(removals.isEmpty)

        await performer.enqueue(json: #"{"ok":true}"#)
        try await store.deleteSession(sessionId: "s2")
        #expect(store.sessions.map(\.id) == ["s1"])
        #expect(removals == ["s2"])
    }

    @Test func reopenInPlaceMarksTheSessionActiveImmediately() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try sessionsResponseJSON(
            storeSummary("live", active: true, updatedAt: 100),
            storeSummary("old", updatedAt: 900)
        ))
        try await store.refresh()
        #expect(store.sessions.map(\.id) == ["live", "old"])

        await performer.enqueue(json: #"{"ok":true,"sessionId":"old","resumed":true}"#)
        let response = try await store.reopenSession(sessionId: "old")
        #expect(response.sessionId == "old")
        #expect(store.sessions.map(\.id) == ["live", "old"], "reconnecting alone does not promote a row")
        #expect(store.sessions.last?.active == true)
    }

    @Test func reopenWithASupersedingIdRefetchesTheList() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(json: try sessionsResponseJSON(storeSummary("old", updatedAt: 900)))
        try await store.refresh()

        await performer.enqueue(json: #"{"ok":true,"sessionId":"new","resumed":false}"#)
        await performer.enqueue(json: try sessionsResponseJSON(
            storeSummary("new", active: true, updatedAt: 1_000),
            storeSummary("old", updatedAt: 900)
        ))
        let response = try await store.reopenSession(sessionId: "old")
        #expect(response.sessionId == "new")
        try await expectEventually { store.sessions.first?.id == "new" }
    }

    @Test func reopenFailureFormatsTheMissingMetadata() async throws {
        let (performer, store) = try makeStore()
        await performer.enqueue(
            status: 422,
            json: #"{"error":"Session metadata is incomplete","missing":["path"]}"#
        )
        do {
            _ = try await store.reopenSession(sessionId: "s1")
            Issue.record("The reopen should fail")
        } catch {
            #expect(formatReopenError(error) == "Session metadata is incomplete (missing: path)")
        }
        #expect(formatReopenError(APIError(status: 503, body: #"{"error":"No machine online"}"#)) == "No machine online")
        #expect(formatReopenError(APIError(status: 500, body: "Bad Gateway")) == nil)
        #expect(formatReopenError(URLError(.timedOut)) == nil)
    }

    // MARK: - Snapshot

    @Test func removalNotificationsIgnoreFailedArchivesAndListReplacement() async throws {
        let (performer, store) = try makeStore()
        var removals: [String] = []
        store.onSessionRemoved = { removals.append($0) }
        await performer.enqueue(json: try sessionsResponseJSON(storeSummary("s1"), storeSummary("s2")))
        try await store.refresh()
        await performer.enqueue(status: 409, json: #"{"error":"cannot archive"}"#)
        do {
            try await store.archiveSession(sessionId: "s1")
            Issue.record("The archive should fail")
        } catch {}
        #expect(removals.isEmpty)
        #expect(store.sessions.contains { $0.id == "s1" })

        await performer.enqueue(json: #"{"ok":true}"#)
        try await store.archiveSession(sessionId: "s1")
        #expect(removals == ["s1"])
        await performer.enqueue(json: try sessionsResponseJSON())
        try await store.refresh()
        #expect(removals == ["s1"], "A refreshed list is not an explicit removal event")

        // Removal still arrives when the ID is absent (new session/notification
        // raced the list), including the same ID replayed on both SSE pipes.
        store.applySessionEvent(try sessionRemovedEvent("s2"))
        store.applySessionEvent(try sessionRemovedEvent("s2"))
        #expect(removals == ["s1", "s2", "s2"])
    }

    // MARK: - The verdict and the clock (cold start, 2026-12-12)

    /// A meter whose deadline is in the future of *this device's* clock — the row a
    /// phone twenty minutes slow would keep pulsing and one twenty minutes fast
    /// would declare a record.
    private func meterRow(liveUntil: Int, active: Bool = false) -> SessionSummary {
        storeSummary(
            "meter",
            active: active,
            attachedJob: AttachedJob(
                key: "import",
                label: "Import",
                heartbeatAt: 1_000,
                startedAt: 1_000,
                updatedAt: 1_000
            ),
            attachedJobState: .live,
            attachedJobLiveUntil: liveUntil
        )
    }

    /// **Assertion 1** — a restored row's verdict does not take part in rendering.
    ///
    /// The snapshot keeps the row and its meter, never the clock sample the verdict
    /// was aged on (`HubClock.hubNowMs()`), so the restore path has no clock to make
    /// the claim on and `jobClaim` answers `nil` — not `live`, not `stale`, not
    /// `none`.
    @Test func aRestoredRowMakesNoClaimUntilAnAnswerCarriesAClock() async throws {
        let directory = makeTempDirectory()
        let hubNow = 1_700_000_000_000
        let liveUntil = hubNow + 900_000

        let (performer, seeded) = try makeStore(snapshotDirectory: directory)
        await performer.enqueue(
            json: try sessionsResponseJSON(meterRow(liveUntil: liveUntil)),
            headers: [HubClock.headerName: "\(hubNow)"]
        )
        try await seeded.refresh()
        #expect(seeded.hubClock.hubNowMs() != nil, "the 200 carried the clock")
        #expect(seeded.sessions.first?.attachedJobState == .live, "the row keeps the hub's verdict")
        await seeded.flushPersistence()

        let (_, cold) = try makeStore(snapshotDirectory: directory)
        #expect(cold.sessions.map(\.id) == ["meter"], "the row itself is restored")
        #expect(cold.hubClock.hubNowMs() == nil, "no sample survives a cold start: it lives in memory")
        #expect(cold.sessions.first?.attachedJob != nil, "the meter chip is the projection — a fact, not a claim")
        #expect(cold.sessions.first?.attachedJobState == nil, "the snapshot carried no verdict to restore")
        #expect(
            cold.sessions.first?.jobClaim(now: cold.hubClock.hubNowMs()) == nil,
            "with no hub sample there is no claim to make"
        )
        // What a claim must not become: `none` says "Stopped", `stale` offers an
        // erase — and `jobClaim` answers neither, it answers "unknown".
        let coldRow = try #require(cold.sessions.first)
        #expect(coldRow.jobClaim(now: nil) == nil)
        #expect(coldRow.jobClaim(now: cold.hubClock.hubNowMs()) == nil)
    }

    /// The snapshot on disk is the write-side half of the same rule: no verdict, so
    /// even an older build's reader cannot age one on its own clock.
    @Test func theSnapshotKeepsTheRowButNotItsVerdict() async throws {
        let directory = makeTempDirectory()
        let hubNow = 1_700_000_000_000
        let (performer, store) = try makeStore(snapshotDirectory: directory)
        await performer.enqueue(
            json: try sessionsResponseJSON(meterRow(liveUntil: hubNow + 900_000)),
            headers: [HubClock.headerName: "\(hubNow)"]
        )
        try await store.refresh()
        await store.flushPersistence()

        let data = try Data(contentsOf: directory.appendingPathComponent("sessions.json"))
        let text = try #require(String(data: data, encoding: .utf8))
        #expect(!text.contains("attachedJobState"), "the snapshot keeps no verdict: \(text)")
        #expect(!text.contains("attachedJobLiveUntil"), "the snapshot keeps no deadline: \(text)")
        #expect(text.contains("attachedJob"), "the projection stays: the meter chip draws it offline")
        let restored = try BerryJSON.decoder.decode([SessionSummary].self, from: data)
        #expect(restored.first?.attachedJobState == nil)
        #expect(restored.first?.attachedJob?.key == "import")
    }

    /// **Assertions 2 and 3** — the first answer that carries a clock puts the verdict
    /// back, and a store that already holds a sample is left alone: the verdict is
    /// neither dropped nor re-derived, it is aged (`attachedJobStateHolds`), with the
    /// deadline exclusive.
    @Test func theFirstAnswerWithAClockPutsTheVerdictBackAndASampleLeavesItAlone() async throws {
        let hubNow = 1_700_000_000_000
        let liveUntil = hubNow + 900_000
        let (performer, store) = try makeStore()
        await performer.enqueue(
            json: try sessionsResponseJSON(meterRow(liveUntil: liveUntil)),
            headers: [HubClock.headerName: "\(hubNow)"]
        )
        try await store.refresh()

        let sample = try #require(store.hubClock.hubNowMs(), "the 200's header is a sample")
        #expect(abs(sample - hubNow) < 60_000)
        let row = try #require(store.sessions.first)
        #expect(row.attachedJobState == .live, "the verdict is not touched by the read")
        #expect(row.attachedJobLiveUntil == liveUntil)
        #expect(row.jobClaim(now: sample) == .live)
        #expect(row.jobClaim(now: liveUntil) == .live, "the deadline is exclusive (`now > until`)")
        #expect(row.jobClaim(now: liveUntil + 1) == .stale, "one millisecond past it the row is a record")
        #expect(row.jobClaim(now: nil) == nil, "no clock, no claim — whatever the row carries")
    }

    @Test func summariesRoundTripThroughTheSnapshotIntoAColdStore() async throws {
        let directory = makeTempDirectory()
        let (performer, store) = try makeStore(snapshotDirectory: directory)
        await performer.enqueue(json: try sessionsResponseJSON(
            storeSummary("pinned", updatedAt: 100, pinned: true),
            storeSummary("recent", updatedAt: 900)
        ))
        try await store.refresh()
        await store.flushPersistence()

        let (_, cold) = try makeStore(snapshotDirectory: directory)
        #expect(cold.sessions.map(\.id) == ["pinned", "recent"])
        #expect(cold.sessions.first?.pinned == true)
        let file = directory.appendingPathComponent("sessions.json")
        #expect(FileManager.default.fileExists(atPath: file.path))
    }
}
