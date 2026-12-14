import BerryClient
import BerryProtocol
import XCTest
@testable import Berry

@MainActor
final class SessionRowStatusTests: XCTestCase {
    func testAuthoritativeKindsDetermineAttentionWithoutGuessingFromTools() {
        let cases: [([PendingRequestKind], SessionRowStatus)] = [
            ([.input], .needsReply(7)),
            ([.permission], .needsApproval(7)),
            ([.input, .permission], .needsAttention(7)),
            ([.permission, .input], .needsAttention(7)),
            ([], .needsAttention(7)),
        ]
        for (kinds, expected) in cases {
            var summary = HomeFilterTestData.summary("a", machine: "mac")
            summary.pendingRequestsCount = 7
            summary.pendingRequestKinds = kinds
            // Deliberately misleading and capped: neither its length nor
            // its first tool can replace the authoritative total/kinds.
            summary.pendingRequests = [.init(id: "r", kind: .input, tool: "request_user_input", since: 0)]
            XCTAssertEqual(SessionRowStatus(summary: summary), expected)
            XCTAssertEqual(SessionRowStatus(summary: summary)?.count, 7)
        }
    }

    func testPendingSurvivesDisconnectionAndActivityStaysOnTheBadge() {
        let now = 10 * 60_000
        var summary = HomeFilterTestData.summary("a", machine: nil)
        summary.thinking = true
        XCTAssertNil(SessionRowStatus(summary: summary), "Work is the presence badge, not an attention symbol")
        XCTAssertEqual(SessionPresence(summary: summary, nowMs: now), .working)
        summary.pendingRequestsCount = 1
        summary.pendingRequestKinds = [.input]
        XCTAssertEqual(SessionRowStatus(summary: summary), .needsReply(1))
        XCTAssertEqual(SessionPresence(summary: summary, nowMs: now), .working,
                       "A request does not hide the working badge")
        summary.active = false
        XCTAssertEqual(SessionRowStatus(summary: summary), .needsReply(1))
        XCTAssertEqual(SessionPresence(summary: summary, nowMs: now), .stopped, "Stale thinking does not imply activity")
        summary.pendingRequestsCount = 0
        XCTAssertNil(SessionRowStatus(summary: summary), "Stale kinds do not imply a pending request")
    }

    /// Web #2296: every state has its own mark, none is an absent badge.
    func testPresenceGivesEveryStateItsOwnMark() {
        let now = 10 * 60_000
        var summary = HomeFilterTestData.summary("a", machine: nil)
        XCTAssertEqual(SessionPresence(summary: summary, nowMs: now), .waiting)
        summary.backgroundTaskCount = 2
        XCTAssertEqual(SessionPresence(summary: summary, nowMs: now), .background)
        summary.thinking = true
        XCTAssertEqual(SessionPresence(summary: summary, nowMs: now), .working, "A turn outranks background tasks")
        summary.active = false
        XCTAssertEqual(SessionPresence(summary: summary, nowMs: now), .stopped)
        summary.thinking = false
        XCTAssertEqual(SessionPresence(summary: summary, nowMs: now), .stopped,
                       "Background counts need a connected CLI")
        XCTAssertEqual([SessionPresence.working, .background, .waiting, .stopped, .stalled].map(\.pulses),
                       [true, true, false, false, false], "Only work pulses; a stalled meter is still")
    }

    /// Work that outlives the agent keeps the row live (web #1404 / #2296) — but
    /// only while its supervisor still reports.
    func testRunningAttachedJobIsWorkEvenWhenTheAgentIsGone() {
        let now = 10 * 60_000
        var summary = HomeFilterTestData.summary("a", machine: nil)
        summary.active = false
        summary.attachedJob = AttachedJob(key: "k", label: "Import", heartbeatAt: now, startedAt: 0, updatedAt: now)
        XCTAssertEqual(SessionPresence(summary: summary, nowMs: now), .working)
        summary.active = true
        XCTAssertEqual(SessionPresence(summary: summary, nowMs: now), .working)
        summary.backgroundTaskCount = 1
        XCTAssertEqual(SessionPresence(summary: summary, nowMs: now), .background, "Same precedence as web")
        summary.backgroundTaskCount = 0
        summary.active = false
        summary.attachedJob?.status = .completed
        XCTAssertEqual(SessionPresence(summary: summary, nowMs: now), .stopped, "A finished job is not work")
    }

    /// A zombie meter is a record, not work: still amber on the badge, never the
    /// working pulse — and its row stops claiming to be running.
    func testZombieMeterStopsReadingAsRunning() {
        let now = 400 * 60_000
        var summary = HomeFilterTestData.summary("a", machine: nil)
        summary.active = false
        // 20 minutes of silence: past the 15-minute window.
        summary.attachedJob = AttachedJob(key: "k", label: "Import", heartbeatAt: now - 20 * 60_000,
                                          startedAt: now - 3 * 3_600_000, updatedAt: now - 20 * 60_000)
        XCTAssertEqual(SessionPresence(summary: summary, nowMs: now), .stalled)
        XCTAssertFalse(SessionPresence(summary: summary, nowMs: now).pulses)
        XCTAssertEqual(SessionPresence(summary: summary, nowMs: now).titleKey, "Job not reporting")
        // The row still shows the meter (a record stays visible) …
        XCTAssertNotNil(summary.runningAttachedJob)
        // … but the session is not busy any more.
        XCTAssertFalse(summary.hasLiveAttachedJob(nowMs: now))
        // A connected agent keeps its own mark: the leftover does not outrank it.
        summary.active = true
        XCTAssertEqual(SessionPresence(summary: summary, nowMs: now), .waiting)
        summary.thinking = true
        XCTAssertEqual(SessionPresence(summary: summary, nowMs: now), .working, "Real work still reads as working")
        // A live sibling heartbeat keeps the session busy even when the projected
        // primary row is an old one (web `isAttachedJobLive`).
        summary.thinking = false
        summary.attachedJob?.latestRunningHeartbeatAt = now
        XCTAssertEqual(SessionPresence(summary: summary, nowMs: now), .working)
        summary.active = false
        XCTAssertEqual(SessionPresence(summary: summary, nowMs: now), .working,
                       "A live meter is work even with no agent")
    }

    func testAttachedJobLineSaysProgressAndElapsedAndAdmitsStaleness() {
        let minute = 60_000
        var job = AttachedJob(key: "k", label: "Import", done: 12, total: 30, unit: "files",
                              heartbeatAt: 0, startedAt: 0, updatedAt: 0)
        job.heartbeatAt = 184 * minute
        XCTAssertEqual(AttachedJobLine.text(job, nowMs: 185 * minute, claimNowMs: 185 * minute),
                       "Import · 40% · 12/30 files · 3h 5m")
        job.remaining = 18
        job.heartbeatAt = 5 * minute
        XCTAssertEqual(AttachedJobLine.text(job, nowMs: 5 * minute, claimNowMs: 5 * minute),
                       "Import · 18 files left · 5m",
                       "Remaining wins, as on web")
        job.remaining = nil
        job.total = nil
        job.heartbeatAt = 0
        XCTAssertEqual(AttachedJobLine.text(job, nowMs: 0, claimNowMs: 0), "Import · <1m")
        XCTAssertEqual(AttachedJobLine.text(job, nowMs: 20 * minute, claimNowMs: 20 * minute),
                       "Import · no heartbeat 20m",
                       "A frozen job is not passed off as live")
        XCTAssertEqual(AttachedJobLine.text(job, nowMs: 20 * minute, claimNowMs: nil), "Import · 20m",
                       "With no hub sample the line keeps the age it can measure and claims nothing about the heartbeat")
    }

    func testReadingDoesNotResolveAttentionAndResolutionKeepsTheProject() async throws {
        var summary = HomeFilterTestData.summary("a", machine: "mac")
        summary.metadata?.summary = .init(text: "Keep the session context visible")
        summary.contentRevision = 1
        summary.pendingRequestsCount = 2
        summary.pendingRequestKinds = [.permission]
        let sessions = HomeFilterTestSessions([summary])
        let model = HomeFilterTestData.model(sessions: sessions)
        XCTAssertTrue(model.rows[0].unread)
        XCTAssertEqual(model.rows[0].status, .needsApproval(2))

        model.markAllRead()
        try await Task.sleep(for: .milliseconds(30))
        XCTAssertFalse(model.rows[0].unread)
        XCTAssertEqual(model.rows[0].status, .needsApproval(2))
        XCTAssertEqual(model.rows[0].project, "berry")

        sessions.sessions[0].pendingRequestsCount = 0
        sessions.sessions[0].pendingRequestKinds = []
        XCTAssertNil(model.rows[0].status)
        XCTAssertEqual(model.rows[0].project, "berry")
        sessions.sessions[0].thinking = true
        XCTAssertNil(model.rows[0].status)
        XCTAssertEqual(model.rows[0].presence(nowMs: 10 * 60_000), .working)
        sessions.sessions[0].updatedAt += 1
        XCTAssertFalse(model.rows[0].unread, "Metadata changes do not create unread output")
    }

    func testMissingMetadataDoesNotCreatePlaceholderContent() {
        var summary = HomeFilterTestData.summary("a", machine: nil)
        summary.metadata = nil
        let model = HomeFilterTestData.model(sessions: HomeFilterTestSessions([summary]))
        XCTAssertNil(model.rows[0].status)
        XCTAssertNil(model.rows[0].project)
    }

    func testProjectIsOnlyTheRepositoryNameIncludingWorktreesAndWindowsPaths() {
        var summary = HomeFilterTestData.summary("a", machine: "mac")
        XCTAssertEqual(SessionListModel.projectLabel(summary), "berry")
        summary.metadata?.path = "C:\\workspace\\berry\\"
        XCTAssertEqual(SessionListModel.projectLabel(summary), "berry")
        summary.metadata?.path = "/tmp/checkouts/generated-branch"
        summary.metadata?.worktree = .init(basePath: "/workspace/berry", branch: "feature", name: "generated-branch")
        XCTAssertEqual(SessionListModel.projectLabel(summary), "berry")
        summary.metadata?.worktree = nil
        summary.metadata?.path = "/"
        XCTAssertNil(SessionListModel.projectLabel(summary))
    }

    func testStatusCopyIsHumanFacing() {
        XCTAssertEqual(SessionRowStatus.needsReply(1).titleKey, "Needs reply")
        XCTAssertEqual(SessionRowStatus.needsApproval(2).titleKey, "Needs approval")
        XCTAssertEqual(SessionRowStatus.needsAttention(7).titleKey, "Needs attention")
        XCTAssertEqual(SessionPresence.working.titleKey, "Running")
        XCTAssertEqual(SessionPresence.background.titleKey, "Background tasks running")
        XCTAssertEqual(SessionPresence.waiting.titleKey, "Connected")
        XCTAssertEqual(SessionPresence.stopped.titleKey, "Stopped")
        XCTAssertEqual(SessionPresence.stalled.titleKey, "Job not reporting")
    }
}
