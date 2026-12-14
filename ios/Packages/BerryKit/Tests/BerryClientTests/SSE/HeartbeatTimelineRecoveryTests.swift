import Foundation
import BerryProtocol
import Testing
@testable import BerryClient

@Suite("Timeline heartbeat recovery")
struct HeartbeatTimelineRecoveryTests {
    private func beat(_ digit: String, version: String = "1") -> String {
        let stamp = String(repeating: digit, count: 32)
        return #"{"type":"heartbeat","data":{"timestamp":42,"timeline":{"contract":\#(version),"sessionId":"s","stamp":"\#(stamp)"}}}"#
    }

    private func page(_ seq: Int? = nil, direction: MessagesPage.Direction = .latest) -> MessagesResponse {
        let rows = seq.map { [DecryptedMessage(id: "r", seq: $0, content: [:], createdAt: $0, invokedAt: $0)] } ?? []
        return MessagesResponse(messages: rows, page: MessagesPage(
            direction: direction, limit: 200, epoch: 1, reset: false,
            nextBeforeSeq: seq, nextBeforeAt: seq, nextAfterSeq: nil, nextAfterAt: nil,
            snapshotHeadSeq: seq, snapshotHeadAt: seq, hasMore: false
        ))
    }

    @Test func malformedMarkerDoesNotLoseTheClock() throws {
        for text in [beat("A"), beat("x"), beat(""), beat("a", version: "2"), beat("a", version: "true")] {
            let data = Data(text.utf8)
            let event = try JSONDecoder().decode(SyncEvent.self, from: data)
            #expect(event == .heartbeat(namespace: nil, timestamp: 42))
            #expect(SyncEvent.timelineStamp(inHeartbeat: data, sessionId: "s") == nil)
        }
        #expect(SyncEvent.timelineStamp(inHeartbeat: Data(beat("a").utf8), sessionId: "other") == nil)
    }

    @Test func coalescesAndRetriesWithoutPublishingOrAdvancingCursor() async throws {
        let provider = GatedMessagesProvider()
        let windows = MessageWindowControllers(provider: provider)
        #expect(await windows.recoverForTimelineStamp(sessionId: "s") == false)
        _ = await windows.open(sessionId: "s")
        let transport = FakeTransport()
        var config = SSEClientConfiguration(baseUrl: URL(string: "https://hub.test")!, tokenProvider: { "jwt" },
                                            scope: .session("s"), jitterMs: { 0 })
        config.timelineWindows = windows
        let client = SSEClient(configuration: config, transport: transport, clock: ManualClock())
        await client.seedCursor("cursor")
        let (box, _) = collect(await client.start())
        let first = try #require(await transport.nextConnection())
        first.open()
        first.sendEvent(beat("1"))
        first.sendHandshake()
        #expect(await waitUntil { await client.handshakeSeen })
        #expect(await provider.requests.isEmpty)
        first.sendEvent(beat("a"), id: "ignored")
        try #require(await waitUntil { await provider.requests.count == 1 })
        first.sendEvent(beat("b"))
        first.sendEvent(beat("c"))
        first.sendEvent(#"{"type":"session-ended","sessionId":"s"}"#, id: "barrier")
        try #require(await waitUntil { await client.lastEventId == "barrier" })
        await provider.release(page())
        try #require(await waitUntil { await provider.requests.count == 2 })
        await provider.failPending(CancellationError())
        try #require(await waitUntil { await client.timelineTask == nil })
        first.sendEvent(beat("c"))
        try #require(await waitUntil { await provider.requests.count == 3 })
        await provider.release(page())
        try #require(await waitUntil { await client.timelineTask == nil })
        first.sendEvent(beat("c"), id: "ignored")
        first.sendEvent(#"{"type":"session-ended","sessionId":"s"}"#)
        try #require(await waitUntil { box.syncEvents.count == 2 })
        try #require(await waitUntil { await client.timelineTask == nil })
        #expect(await provider.requests.count == 3)
        #expect(await client.lastEventId == "barrier")
        first.finish()
        let second = try #require(await transport.nextConnection())
        second.open()
        second.sendHandshake()
        second.sendEvent(beat("c"))
        try #require(await waitUntil { await provider.requests.count == 4 })
        await client.stop()
        await provider.release(page())
    }

    @Test func oldSnapshotAndSearchLockNeverConfirm() async {
        let provider = GatedMessagesProvider()
        let window = MessageWindowController(sessionId: "s", provider: provider)
        await window.setTargetLocked(true)
        #expect(await window.recoverForTimelineStamp() == false)
        #expect(await provider.requests.isEmpty)
        await window.setTargetLocked(false)
        let prior = Task { await window.syncTail() }
        await provider.waitForRequests(1)
        let recovery = Task { await window.recoverForTimelineStamp() }
        await provider.release(page(5))
        await prior.value
        await provider.release(page(direction: .after))
        await provider.release(page(4))
        #expect(await recovery.value == false)
        #expect(await provider.requests.count == 3)
        let retry = Task { await window.recoverForTimelineStamp() }
        await provider.waitForRequests(4)
        await window.setTargetLocked(true)
        await window.setTargetLocked(false)
        await provider.release(page(direction: .after))
        await provider.release(page(5))
        #expect(await retry.value == false)
        await provider.release(page(direction: .after))
        await provider.release(page(5))
        #expect(await window.recoverForTimelineStamp())
    }
}
