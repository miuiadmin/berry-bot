import Foundation
import BerryProtocol
import Testing

/// The Swift half of the session-job liveness conformance pair
/// (`ios/Fixtures/sessionJobs.fixtures.json`). The TypeScript half is
/// `shared/src/sessionJobs.fixtures.test.ts`; both read the same file, so a
/// change to one implementation and not the other turns one of them red instead
/// of letting iOS and the web describe the same row two ways (2026-12-11 audit,
/// B).
///
/// This suite cannot run on this machine (`swift test` stops because Command Line
/// Tools ships no `swift-testing` module — see `ios/scripts/session-jobs-fixture.sh`
/// for the runnable harness that compiles this same verifier against the real
/// `BerryProtocol` sources).
@Suite("Session-job liveness fixture")
struct SessionJobLivenessFixtureTests {
    @Test func bothPortsAgreeOnEveryCase() throws {
        let document = try SessionJobLivenessFixture.load(from: SessionJobLivenessFixture.url())
        let failures = SessionJobLivenessFixture.failures(in: document)
        #expect(failures.isEmpty, "\(failures.joined(separator: "\n"))")
    }

    @Test func fixturePinsTheWindowThePortHardcodes() throws {
        let document = try SessionJobLivenessFixture.load(from: SessionJobLivenessFixture.url())
        #expect(document.staleAfterMs == AttachedJob.staleAfterMs)
        #expect(document.staleAfterMs == 15 * 60 * 1000)
    }

    /// The `noSample` half — a verdict is a claim, and a claim needs a sample of
    /// the hub's clock — checked through the shipping entry point
    /// (`SessionSummary.jobClaim(now:)`), not through a copy of the rule.
    @Test func aVerdictWithoutAClockIsNotAVerdict() throws {
        let document = try SessionJobLivenessFixture.load(from: SessionJobLivenessFixture.url())
        let failures = SessionJobLivenessFixture.claimFailures(in: document)
        #expect(failures.isEmpty, "\(failures.joined(separator: "\n"))")
        #expect(!document.noSample.cases.isEmpty, "the file must carry the shape")
    }

    /// The projection's own reading of one row must line up with the two
    /// words the file stores for it: `live` ⇔ the row is running work,
    /// `none` ⇔ there is no running row to draw.
    @Test func theWordAndTheVerdictCannotDisagree() throws {
        let document = try SessionJobLivenessFixture.load(from: SessionJobLivenessFixture.url())
        for testCase in document.cases {
            let state = SessionJobLivenessFixture.primaryState(of: testCase.job, nowMs: document.now)
            let live = testCase.job?.isLiveForSection(nowMs: document.now) ?? false
            #expect(state == "live" ? live : true, "\(testCase.name): primaryState says live, the row does not")
            if testCase.job?.isRunning != true {
                #expect(state == "none", "\(testCase.name): only a running row can be live or stale")
            }
        }
    }
}
