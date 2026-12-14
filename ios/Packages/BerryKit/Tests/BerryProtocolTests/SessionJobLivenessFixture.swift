import Foundation

#if !BERRY_SESSION_JOBS_HARNESS
import BerryProtocol
#endif

/// `shared/src/sessionJobs.fixtures.json` — the one conformance file for the
/// session-job liveness verdict.
///
/// The verdict has two hand-written implementations: TypeScript
/// `shared/src/sessionJobs.ts` (`isAttachedJobStale` / `isAttachedJobLive` /
/// `attachedJobPrimaryState`) and Swift `BerryProtocol.AttachedJob`
/// (`isStale` / `isLiveForSection`). Both suites read this file, so changing one
/// side alone turns one of them red instead of letting iOS and the web describe
/// the same row two ways (2026-12-11 audit, B).
///
/// Kept free of `import Testing` on purpose: the SPM test
/// (`SessionJobLivenessFixtureTests.swift`) and the runnable harness
/// (`ios/scripts/session-jobs-fixture.sh`, needed because Command Line Tools
/// ships no `swift-testing` module) share this one verifier.
///
/// It reads both halves of the file. `cases` is the predicate (`rowIsStale` /
/// `isLive` / `primaryState`); `noSample` is the rule the three clients each used
/// to assert in their own suite — a verdict is a *claim* about the hub's work, so
/// with no sample of the hub's clock there is no claim to make (`2026-12-12`
/// audit, B). That half is checked through `SessionSummary.jobClaim(now:)`, the
/// entry point the app's claiming surfaces read, so the verifier cannot pass by
/// agreeing with a copy of the rule.
enum SessionJobLivenessFixture {
    struct Expectation: Decodable {
        /// This row's own silence (`AttachedJob.isStale`); `null` when there is
        /// no row, because "no heartbeat to age" is not "a fresh heartbeat".
        let rowIsStale: Bool?
        /// The session-busy verdict (`AttachedJob.isLiveForSection`).
        let isLive: Bool
        /// The word `GET /sessions/:id/jobs` sends (`attachedJobPrimaryState`).
        let primaryState: String
    }

    struct FixtureCase: Decodable {
        let name: String
        let description: String
        let job: AttachedJob?
        let expected: Expectation
    }

    /// One case of the `noSample` shape: a verdict is a *claim* about the hub's
    /// work, and a claim needs a sample of the hub's clock.
    ///
    /// `now` is stored as a value in every case (`null` included) so "no clock"
    /// and "no key" cannot be confused — the rule is *withheld sample*, not a
    /// missing field. A case with a number is the control: the rule withholds a
    /// verdict, not all of them.
    struct ClaimCase: Decodable {
        let name: String
        let description: String
        let job: AttachedJob?
        let now: Int?
        /// `nil` is the no-sample answer — deliberately not `none`, which would
        /// say "Stopped".
        let claim: String?
    }

    struct ClaimSection: Decodable {
        let description: String
        let cases: [ClaimCase]
    }

    struct Document: Decodable {
        let fixtureVersion: Int
        let description: String
        let now: Int
        let staleAfterMs: Int
        let cases: [FixtureCase]
        /// Required, not optional: a file without the shape is the state this
        /// section exists to end (three clients each asserting it by hand).
        let noSample: ClaimSection
    }

    /// The cases the file must keep: the boundary that decides "busy" from
    /// "leftover", the sibling fallback, and the row-less case.
    static let requiredCases = [
        "exactly-fifteen-minutes-is-still-a-report",
        "one-millisecond-past-the-window",
        "fresh-sibling-behind-an-old-primary-row",
        "missing-latest-running-heartbeat-falls-back-to-the-row",
        "missing-latest-running-heartbeat-with-a-stopped-row",
        "completed-with-a-fresh-heartbeat",
        "no-running-row-at-all",
    ]

    /// The `noSample` cases the file must keep: the rule (a withheld clock, or a
    /// row with no clock sample at all) and the controls that stop "always
    /// `nil`" from passing.
    static let requiredClaimCases = [
        "no-sample-with-a-reporting-row-makes-no-claim",
        "no-sample-does-not-count-as-none",
        "no-sample-and-no-row-makes-no-claim",
        "a-sample-claims-what-the-predicate-claims",
        "a-sample-claims-stale-for-a-silent-row",
        "a-sample-with-no-row-claims-none",
    ]

    /// Same resolution as `CatalogTests`: this file lives in
    /// `ios/Packages/BerryKit/Tests/BerryProtocolTests/`, so three levels up is the
    /// package root and the repo-root fixture sits at
    /// `../../../shared/src/sessionJobs.fixtures.json`.
    ///
    /// `#filePath` is read in the body, not taken as a default argument: a
    /// default argument's `#filePath` is the *caller's* file, which would
    /// resolve the fixture relative to wherever the harness lives.
    static func url() -> URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // BerryProtocolTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // ios/Packages/BerryKit
            .appendingPathComponent("../../../shared/src/sessionJobs.fixtures.json")
            .standardizedFileURL
    }

    static func load(from url: URL) throws -> Document {
        try JSONDecoder().decode(Document.self, from: Data(contentsOf: url))
    }

    /// The word the hub sends for a row (`attachedJobPrimaryState`).
    ///
    /// This is a *caller* of `AttachedJob.primaryState(nowMs:)`, not a second
    /// implementation of it: the derivation lives in `BerryProtocol` so the app,
    /// the list verdict (`SessionSummary.jobState(nowMs:)`) and this verifier
    /// cannot drift apart (2026-12-11 audit, A).
    static func primaryState(of job: AttachedJob?, nowMs: Int) -> String {
        (job?.primaryState(nowMs: nowMs) ?? .none).rawValue
    }

    /// Every disagreement, in words. Empty means the two ports agree.
    static func failures(in document: Document) -> [String] {
        var failures: [String] = []

        if document.fixtureVersion != 1 {
            failures.append("fixtureVersion is \(document.fixtureVersion); this suite implements 1")
        }
        if document.staleAfterMs != AttachedJob.staleAfterMs {
            failures.append(
                "staleAfterMs is \(document.staleAfterMs), but the port hardcodes \(AttachedJob.staleAfterMs)"
            )
        }
        let names = Set(document.cases.map(\.name))
        if names.count != document.cases.count {
            failures.append("duplicate case names: the file must name every case once")
        }
        for required in requiredCases where !names.contains(required) {
            failures.append("\(required): required case is missing")
        }
        if !document.cases.contains(where: { $0.job == nil }) {
            failures.append("no-row-at-all: the file must carry a case with no job (null)")
        }

        let now = document.now
        for testCase in document.cases {
            let live = testCase.job?.isLiveForSection(nowMs: now) ?? false
            if live != testCase.expected.isLive {
                failures.append(
                    "\(testCase.name): isLiveForSection=\(live), the fixture says \(testCase.expected.isLive)"
                )
            }

            let state = primaryState(of: testCase.job, nowMs: now)
            if state != testCase.expected.primaryState {
                failures.append(
                    "\(testCase.name): primaryState=\(state), the fixture says \(testCase.expected.primaryState)"
                )
            }

            guard let job = testCase.job else {
                if let expected = testCase.expected.rowIsStale {
                    failures.append(
                        "\(testCase.name): no row, but the fixture expects rowIsStale=\(expected)"
                    )
                }
                continue
            }
            let rowIsStale = job.isStale(nowMs: now)
            if rowIsStale != testCase.expected.rowIsStale {
                let expected = testCase.expected.rowIsStale.map { "\($0)" } ?? "null"
                failures.append(
                    "\(testCase.name): isStale=\(rowIsStale), the fixture says \(expected)"
                )
            }
        }

        failures.append(contentsOf: claimFailures(in: document))

        return failures
    }

    /// The `noSample` half: what a row claims when the device holds no sample of
    /// the hub's clock, and what it claims once it does.
    ///
    /// The row is a real `SessionSummary` with no hub verdict on it, so the thing
    /// under test is the shipping entry point — `jobClaim(now:)`, the one every
    /// claiming surface reads — and not a verifier-local copy of the rule.
    static func claimFailures(in document: Document) -> [String] {
        var failures: [String] = []
        let section = document.noSample
        let names = section.cases.map(\.name)
        if Set(names).count != names.count {
            failures.append("duplicate `noSample` case names: the file must name every case once")
        }
        for required in requiredClaimCases where !names.contains(required) {
            failures.append("\(required): required `noSample` case is missing")
        }
        if !section.cases.contains(where: { $0.now == nil }) {
            failures.append("`noSample` lost its clockless case: the rule is untested without one")
        }
        if !section.cases.contains(where: { $0.now != nil }) {
            failures.append("`noSample` lost its clocked case: \"always nil\" would pass without one")
        }

        for testCase in section.cases {
            var row = SessionSummary(
                id: testCase.name,
                active: false,
                thinking: false,
                activeAt: 0,
                updatedAt: 0,
                metadataVersion: 0,
                agentStateVersion: 0,
                todosUpdatedAt: 0,
                pendingRequestsCount: 0
            )
            row.attachedJob = testCase.job
            let claim = row.jobClaim(now: testCase.now)?.rawValue
            if claim != testCase.claim {
                failures.append(
                    "\(testCase.name): jobClaim=\(claim ?? "nil"), the fixture says \(testCase.claim ?? "nil")"
                )
            }
        }

        return failures
    }
}
