import Foundation
import BerryProtocol
import Testing
@testable import BerryClient

@Suite("Visibility reporter")
@MainActor
struct VisibilityReporterTests {
    final class Recorder: @unchecked Sendable {
        private let lock = NSLock()
        private var entries: [(String, VisibilityState)] = []
        private var failStatus: Int?

        var statusToThrow: Int? {
            get { lock.withLock { failStatus } }
            set { lock.withLock { failStatus = newValue } }
        }

        func record(_ id: String, _ visibility: VisibilityState) throws {
            let status: Int? = lock.withLock {
                entries.append((id, visibility))
                return failStatus
            }
            if let status {
                throw APIError(status: status, body: "error")
            }
        }

        func snapshot() -> [(String, VisibilityState)] {
            lock.withLock { entries }
        }

        func clear() {
            lock.withLock { entries.removeAll() }
        }
    }

    private func pairs(_ entries: [(String, VisibilityState)]) -> Set<String> {
        Set(entries.map { "\($0.0)=\($0.1.rawValue)" })
    }

    @Test func reportsForegroundAndBackgroundFlips() async {
        let recorder = Recorder()
        let reporter = VisibilityReporter { id, vis in
            try recorder.record(id, vis)
        }
        reporter.onHandshake(key: "global", subscriptionId: "sub-g")
        reporter.onHandshake(key: "session:s-1", subscriptionId: "sub-s")

        reporter.setForeground(false)
        #expect(await waitUntil { recorder.snapshot().count == 2 })
        #expect(pairs(recorder.snapshot()) == ["sub-g=hidden", "sub-s=hidden"])

        recorder.clear()
        reporter.setForeground(true)
        #expect(await waitUntil { recorder.snapshot().count == 2 })
        #expect(recorder.snapshot().allSatisfy { $0.1 == .visible })
    }

    @Test func reportsHiddenImmediatelyWhenHandshakeLandsAfterBackgrounding() async {
        let recorder = Recorder()
        let reporter = VisibilityReporter { id, vis in
            try recorder.record(id, vis)
        }
        // App backgrounded before the connecting stream handshaked: onHandshake
        // must immediately report .hidden so the hub's hold timer starts.
        reporter.setForeground(false)
        #expect(recorder.snapshot().isEmpty)

        reporter.onHandshake(key: "global", subscriptionId: "sub-late")
        #expect(await waitUntil { recorder.snapshot().count == 1 })
        #expect(recorder.snapshot().first?.0 == "sub-late")
        #expect(recorder.snapshot().first?.1 == .hidden)
    }

    @Test func prunesDeadSubscriptionsOn404() async {
        let recorder = Recorder()
        recorder.statusToThrow = 404
        let reporter = VisibilityReporter { id, vis in
            try recorder.record(id, vis)
        }
        reporter.onHandshake(key: "global", subscriptionId: "sub-dead")

        reporter.setForeground(false)
        #expect(await waitUntil { recorder.snapshot().count == 1 })

        recorder.clear()
        reporter.setForeground(true)
        try? await Task.sleep(nanoseconds: 50_000_000)
        #expect(recorder.snapshot().isEmpty)
    }

    @Test func delayed404CannotForgetReplacementOrSendAnotherRequestForDeadPipe() async {
        let recorder = Recorder()
        let (gate, release) = AsyncStream<Void>.makeStream()
        let reporter = VisibilityReporter { id, visibility in
            try recorder.record(id, visibility)
            if id == "old" {
                for await _ in gate { break }
                throw APIError(status: 404, body: "gone")
            }
        }
        reporter.onHandshake(key: "global", subscriptionId: "old")
        reporter.setForeground(false)
        #expect(await waitUntil { recorder.snapshot().count == 1 })
        reporter.setForeground(true)
        reporter.onHandshake(key: "global", subscriptionId: "new")
        reporter.setForeground(false)
        #expect(await waitUntil { recorder.snapshot().contains { $0.0 == "new" } })
        release.finish()
        reporter.setForeground(true)
        #expect(await waitUntil { recorder.snapshot().contains { $0.0 == "new" && $0.1 == .visible } })
        #expect(recorder.snapshot().filter { $0.0 == "old" }.count == 1)
        #expect(pairs(recorder.snapshot()) == ["old=hidden", "new=hidden", "new=visible"])
    }
}
