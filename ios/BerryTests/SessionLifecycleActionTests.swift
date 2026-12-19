import BerryClient
import XCTest
@testable import Berry
@testable import BerryProtocol

/// Home-list rename/delete/reopen forwarding over in-memory stores: no
/// networking, Keychain or disk snapshots.
@MainActor
final class SessionLifecycleActionTests: XCTestCase {
    private final class Drafts: ChatDrafts {
        var storage: [String: String] = [:]
        func load(sessionId: String) -> String? { storage[sessionId] }
        func save(sessionId: String, text: String) { storage[sessionId] = text }
        func clear(sessionId: String) { storage[sessionId] = nil }
        func move(fromSessionId: String, toSessionId: String) {
            storage[toSessionId] = storage.removeValue(forKey: fromSessionId)
        }
    }

    private func makeModel(_ sessions: HomeFilterTestSessions, drafts: Drafts? = nil) -> SessionListModel {
        SessionListModel(
            sessionStore: sessions,
            machineStore: HomeFilterTestMachines(),
            lastSeenStore: LastSeenStore(),
            hubUrl: "test",
            drafts: drafts
        )
    }

    private func waitUntil(_ condition: @MainActor () -> Bool, file: StaticString = #filePath, line: UInt = #line) async {
        for _ in 0..<200 where !condition() {
            try? await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertTrue(condition(), file: file, line: line)
    }

    func testRenameTrimsAndIgnoresBlankNames() async {
        let sessions = HomeFilterTestSessions([HomeFilterTestData.summary("s1", machine: "m1")])
        let model = makeModel(sessions)

        model.renameSession(sessionId: "s1", name: "   ")
        model.renameSession(sessionId: "s1", name: "  Release prep ")

        await waitUntil { sessions.sessions.first?.metadata?.name == "Release prep" }
        XCTAssertTrue(SessionNameRules.isValid(" x "))
        XCTAssertFalse(SessionNameRules.isValid("  "))
        XCTAssertFalse(SessionNameRules.isValid(String(repeating: "a", count: 256)))
    }

    func testDeleteConflictAsksToArchiveFirstOnlyForSessionActive() async {
        let sessions = HomeFilterTestSessions([HomeFilterTestData.summary("s1", machine: "m1")])
        sessions.deleteError = APIError(
            status: 409,
            body: #"{"code":"session_active","error":"Cannot delete active session. Archive it first."}"#
        )
        let model = makeModel(sessions)

        model.deleteSession(sessionId: "s1")

        await waitUntil { model.actionError != nil }
        XCTAssertEqual(model.actionError, String(localized: "Active sessions can't be deleted — archive first"))
        XCTAssertEqual(sessions.sessions.map(\.id), ["s1"])
    }

    /// A live meter is the other 409: archiving changes nothing, so the copy has
    /// to name the job the hub refused on.
    func testDeleteConflictNamesTheJobThatIsStillReporting() async {
        let sessions = HomeFilterTestSessions([HomeFilterTestData.summary("s1", machine: "m1")])
        sessions.deleteError = APIError(status: 409, body: #"""
        {"code":"attached_job_running","canClearStale":false,"error":"Cannot delete a session while an attached job is running. Complete or clear it first.","job":{"heartbeatAt":1700000000000,"key":"build","label":"build the docs","startedAt":1699999000000,"status":"running","updatedAt":1700000000000}}
        """#)
        let model = makeModel(sessions)

        model.deleteSession(sessionId: "s1")

        await waitUntil { model.actionError != nil }
        XCTAssertEqual(
            model.actionError,
            String(
                format: String(localized: "“%@” is still reporting. Wait for it to finish before deleting the session; no further archive is needed."),
                "build the docs"
            )
        )
        XCTAssertNil(model.staleJobClearTarget, "a live row is never a record to clear")
        XCTAssertEqual(sessions.sessions.map(\.id), ["s1"])
    }

    /// `codex_resume_pending` asks to archive to confirm termination, and is not
    /// reported as an unlocalized generic failure.
    func testCodexResumePendingConflictAsksToArchive() async {
        let sessions = HomeFilterTestSessions([HomeFilterTestData.summary("s1", machine: "m1")])
        sessions.deleteError = APIError(
            status: 409,
            body: #"{"code":"codex_resume_pending","error":"Codex resume startup is unconfirmed; archive to confirm termination before deleting."}"#
        )
        let model = makeModel(sessions)

        model.deleteSession(sessionId: "s1")

        await waitUntil { model.actionError != nil }
        XCTAssertEqual(
            model.actionError,
            String(localized: "Not deleted: Codex resume startup is unconfirmed — archive the session first to confirm termination, then delete it.")
        )
        XCTAssertEqual(sessions.sessions.map(\.id), ["s1"])
    }

    /// A 409 this build cannot classify keeps the generic line — the hub's own
    /// sentence — instead of a confident wrong instruction.
    func testUnknownDeleteConflictKeepsTheGenericLine() async {
        let sessions = HomeFilterTestSessions([HomeFilterTestData.summary("s1", machine: "m1")])
        sessions.deleteError = APIError(status: 409, body: #"{"code":"something_else","error":"Hub said no"}"#)
        let model = makeModel(sessions)

        model.deleteSession(sessionId: "s1")

        await waitUntil { model.actionError != nil }
        XCTAssertEqual(model.actionError, String(format: String(localized: "Delete failed: %@"), "Hub said no"))
    }

    /// The stale-meter entry: the hub is asked first, and only a record the hub
    /// still shows as stale becomes something to confirm.
    func testStaleJobClearOffersTheRecordAndSendsItsObservation() async throws {
        let sessions = HomeFilterTestSessions([HomeFilterTestData.summary("s1", machine: "m1")])
        let now = SessionListModel.currentEpochMs()
        let stale = AttachedJob(
            key: "build", label: "build the docs", status: .running, runId: "run-1",
            heartbeatAt: now - 20 * 60 * 1000, startedAt: now - 60 * 60 * 1000, updatedAt: now - 20 * 60 * 1000
        )
        sessions.jobsResponse = SessionJobsResponse(
            jobs: [stale], primary: stale, primaryState: .stale, serverTime: now
        )
        let model = makeModel(sessions)

        model.requestStaleJobClear(sessionId: "s1", jobKey: "build")

        await waitUntil { model.staleJobClearTarget != nil }
        let target = try XCTUnwrap(model.staleJobClearTarget)
        XCTAssertEqual(target.job.key, "build")
        XCTAssertNil(model.actionError)

        model.confirmStaleJobClear(target)

        await waitUntil { sessions.clearCalls.count == 1 }
        XCTAssertEqual(sessions.clearCalls.first?.jobKey, "build")
        XCTAssertEqual(
            sessions.clearCalls.first?.observation,
            SessionJobObservation(runId: "run-1", startedAt: stale.startedAt, heartbeatAt: stale.heartbeatAt)
        )
        XCTAssertNil(model.staleJobClearTarget)
    }

    /// `serverTime` is the hub's clock: a row that only *looks* stale on a
    /// skewed device must not be offered for removal.
    func testStaleJobClearUsesTheHubClockWhenTheHubSendsOne() async {
        let sessions = HomeFilterTestSessions([HomeFilterTestData.summary("s1", machine: "m1")])
        let now = SessionListModel.currentEpochMs()
        // Fresh by the device clock, twenty minutes old by the hub's.
        let row = AttachedJob(
            key: "build", label: "build the docs", status: .running, runId: "run-1",
            heartbeatAt: now, startedAt: now - 60 * 60 * 1000, updatedAt: now
        )
        sessions.jobsResponse = SessionJobsResponse(
            jobs: [row], primary: row, primaryState: .stale, serverTime: now + 20 * 60 * 1000
        )
        let model = makeModel(sessions)

        model.requestStaleJobClear(sessionId: "s1", jobKey: "build")

        await waitUntil { model.staleJobClearTarget != nil }
        XCTAssertEqual(model.staleJobClearTarget?.job.key, "build")
    }

    func testStaleJobClearNamesAJobThatReportsAgain() async {
        let sessions = HomeFilterTestSessions([HomeFilterTestData.summary("s1", machine: "m1")])
        let now = SessionListModel.currentEpochMs()
        let live = AttachedJob(
            key: "build", label: "build the docs", status: .running, runId: "run-1",
            heartbeatAt: now, startedAt: now - 60 * 60 * 1000, updatedAt: now
        )
        sessions.jobsResponse = SessionJobsResponse(
            jobs: [live], primary: live, primaryState: .live, serverTime: now
        )
        let model = makeModel(sessions)

        model.requestStaleJobClear(sessionId: "s1", jobKey: "build")

        await waitUntil { model.actionError != nil }
        XCTAssertNil(model.staleJobClearTarget)
        XCTAssertEqual(
            model.actionError,
            String(
                format: String(localized: "“%@” is still reporting. Wait for it to finish before deleting the session; no further archive is needed."),
                "build the docs"
            )
        )
        XCTAssertTrue(sessions.clearCalls.isEmpty)
    }

    /// The hub's own verdict on the row it answers for beats a skewed clock:
    /// `primaryState == live` is work, even if this device computes silence.
    func testStaleJobClearNeverOffersARowTheHubCallsLive() async {
        let sessions = HomeFilterTestSessions([HomeFilterTestData.summary("s1", machine: "m1")])
        let now = SessionListModel.currentEpochMs()
        let row = AttachedJob(
            key: "build", label: "build the docs", status: .running, runId: "run-1",
            heartbeatAt: now - 20 * 60 * 1000, startedAt: now - 60 * 60 * 1000, updatedAt: now - 20 * 60 * 1000
        )
        sessions.jobsResponse = SessionJobsResponse(jobs: [row], primary: row, primaryState: .live)
        let model = makeModel(sessions)

        model.requestStaleJobClear(sessionId: "s1", jobKey: "build")

        await waitUntil { model.actionError != nil }
        XCTAssertNil(model.staleJobClearTarget)
        XCTAssertTrue(sessions.clearCalls.isEmpty)
    }

    /// A hub that sends no `serverTime` sends no clock to age the record on, and the
    /// silence question is a claim: nothing is offered rather than aged on the
    /// device's wall clock (`HubClock.hubNowMs()`).
    func testStaleJobClearRefusesToOfferARecordWithoutTheHubsClock() async {
        let sessions = HomeFilterTestSessions([HomeFilterTestData.summary("s1", machine: "m1")])
        let now = SessionListModel.currentEpochMs()
        let stale = AttachedJob(
            key: "build", label: "build the docs", status: .running, runId: "run-1",
            heartbeatAt: now - 20 * 60 * 1000, startedAt: now - 60 * 60 * 1000, updatedAt: now - 20 * 60 * 1000
        )
        sessions.jobsResponse = SessionJobsResponse(jobs: [stale], primary: stale, primaryState: .stale)
        let model = makeModel(sessions)

        model.requestStaleJobClear(sessionId: "s1", jobKey: "build")

        await waitUntil { model.actionError != nil }
        XCTAssertNil(model.staleJobClearTarget, "no clock, no claim, no erase")
        XCTAssertEqual(
            model.actionError,
            String(localized: "The hub didn't say what time it is, so this record was not checked. Nothing was removed.")
        )
        XCTAssertTrue(sessions.clearCalls.isEmpty)
    }

    func testStaleJobClearReportsAChangedRow() async throws {
        let sessions = HomeFilterTestSessions([HomeFilterTestData.summary("s1", machine: "m1")])
        let now = SessionListModel.currentEpochMs()
        let stale = AttachedJob(
            key: "build", label: "build the docs", status: .running, runId: "run-1",
            heartbeatAt: now - 20 * 60 * 1000, startedAt: now - 60 * 60 * 1000, updatedAt: now - 20 * 60 * 1000
        )
        sessions.jobsResponse = SessionJobsResponse(jobs: [stale], primary: stale, primaryState: .stale, serverTime: now)
        sessions.clearError = APIError(status: 409, body: #"{"code":"job_changed","error":"Job changed; check its current status."}"#)
        let model = makeModel(sessions)

        model.requestStaleJobClear(sessionId: "s1", jobKey: "build")
        await waitUntil { model.staleJobClearTarget != nil }
        model.confirmStaleJobClear(try XCTUnwrap(model.staleJobClearTarget))

        await waitUntil { model.actionError != nil }
        XCTAssertEqual(model.actionError, String(localized: "Job changed; check its current status."))
    }

    func testReopenFollowsASupersedingSessionWithItsDraft() async {
        let sessions = HomeFilterTestSessions([HomeFilterTestData.summary("old", machine: "m1")])
        sessions.reopenTarget = "new"
        let drafts = Drafts()
        drafts.storage["old"] = "unsent"
        let model = makeModel(sessions, drafts: drafts)
        var opened: [String] = []

        model.reopenSession(sessionId: "old") { opened.append($0) }

        await waitUntil { opened == ["new"] }
        XCTAssertEqual(drafts.storage, ["new": "unsent"])
    }

    func testReopenFailureShowsTheHubMessage() async {
        let sessions = HomeFilterTestSessions([HomeFilterTestData.summary("old", machine: "m1")])
        sessions.reopenError = APIError(
            status: 422,
            body: #"{"error":"Session metadata is incomplete","missing":["path"]}"#
        )
        let model = makeModel(sessions)
        var opened: [String] = []

        model.reopenSession(sessionId: "old") { opened.append($0) }

        await waitUntil { model.actionError != nil }
        XCTAssertEqual(model.actionError, "Session metadata is incomplete (missing: path)")
        XCTAssertTrue(opened.isEmpty)
    }
}
