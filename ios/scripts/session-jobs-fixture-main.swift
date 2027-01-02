// Runnable harness for the session-job liveness conformance file
// (`ios/Fixtures/sessionJobs.fixtures.json`).
//
// `swift test` cannot run in this repo: Command Line Tools ships no
// `swift-testing` module, so the SPM test target (`BerryProtocolTests`) does not
// build here (`xcodebuild` is blocked on an unaccepted Xcode licence). This
// harness compiles the *same* verifier against the *real* `BerryProtocol`
// sources with `swiftc` and reports the same verdict, so the gate has evidence
// that both ports agree rather than a claim that they should.
//
// Run: bash ios/scripts/session-jobs-fixture.sh

import Foundation

@main
struct SessionJobLivenessFixtureHarness {
    static func main() {
        let url = SessionJobLivenessFixture.url()
        do {
            let document = try SessionJobLivenessFixture.load(from: url)
            let failures = SessionJobLivenessFixture.failures(in: document)
            guard failures.isEmpty else {
                print("FAIL  session-jobs-fixture  \(failures.count) disagreement(s) with \(url.path)")
                for failure in failures {
                    print("       | \(failure)")
                }
                exit(1)
            }
            print(
                "PASS  session-jobs-fixture  \(document.cases.count) case(s) agree between "
                    + "AttachedJob and the vendored sessionJobs fixtures, and \(document.noSample.cases.count) "
                    + "`noSample` case(s) agree between `jobClaim(now:)` and `attachedJobClaim`"
            )
            exit(0)
        } catch {
            print("FAIL  session-jobs-fixture  \(url.path): \(error)")
            exit(1)
        }
    }
}
