import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import BerryClient
import BerryProtocol
import Testing

@Suite("Unified timeline v1")
struct UnifiedTimelineTests {
    private let scope = #""contract":1,"sessionId":"s","projection":"messages.v1""#
    private let boundaries = #""epoch":2,"hasMore":false,"nextBeforeAt":null,"nextBeforeSeq":null,"snapshotHeadAt":8,"snapshotHeadSeq":2"#
    private let a = #"{"id":"a","seq":1,"createdAt":7,"localId":null,"content":"first","rowHash":"A"}"#
    private let b = #"{"id":"b","seq":2,"createdAt":8,"localId":null,"content":"last","rowHash":"B"}"#
    private let ha = #"{"id":"a","hash":"A"}"#
    private let hb = #"{"id":"b","hash":"B"}"#

    private func tail(_ result: String, _ messages: [String], _ hashes: [String], base: String? = nil, next: String = "one") -> String {
        let echo = base.map { "\"base\":\"\($0)\"," } ?? ""
        return """
        {\(scope),\(echo)"next":"\(next)","result":"\(result)","messages":[\(messages.joined(separator: ","))],
        "page":{\(boundaries),"limit":200,"direction":"latest","reset":\(result == "reset"),
        "nextAfterAt":null,"nextAfterSeq":null,"rowHashes":[\(hashes.joined(separator: ","))]}}
        """
    }

    @Test func materializesCompleteTailAndRotatesOnlyFullSizeBase() async throws {
        let h = try makeHarness(jwt: freshJWT())
        await h.client.unified.replace([.timelineRead])
        let answers = [
            tail("replace", [a], [ha]),
            tail("patch", [b], [ha, hb], base: "one", next: "two"),
            tail("unchanged", [], [ha, hb], base: "two", next: "two"),
            tail("reset", [b], [hb], base: "two", next: "three")
        ]
        for (json, ids) in zip(answers, [["a"], ["a", "b"], ["a", "b"], ["b"]]) {
            await h.performer.enqueue(json: json)
            let response = try await h.client.unifiedMessages(sessionId: "s", query: .latest(limit: 200))
            #expect(response?.messages.map(\.id) == ids)
            #expect(response?.messages.last?.content == .string(ids.last == "a" ? "first" : "last"))
        }
        await h.performer.enqueue(json: answers[0].replacingOccurrences(of: "200", with: "50"))
        let small = try await h.client.unifiedMessages(sessionId: "s", query: .latest())
        #expect(small?.page.limit == 50)
        let base = await h.client.timelineCache.base(sessionId: "s")
        #expect(base == "three")
        let requests = await h.performer.requests
        #expect(requests.allSatisfy { $0.httpMethod == "POST" && $0.url?.path == "/api/sessions/s/timeline/query" })
        let bodies = requests.map { String(decoding: $0.httpBody ?? Data(), as: UTF8.self) }
        #expect(bodies[1].contains(#""base":"one""#))
        #expect(!bodies[4].contains("base"))
    }

    @Test func corruptRepliesInvalidateTheBase() async throws {
        let h = try makeHarness(jwt: freshJWT())
        await h.client.unified.replace([.timelineRead])
        let initial = tail("replace", [a, b], [ha, hb])
        let patch = tail("patch", [b], [ha, hb], base: "one")
        for invalid in [
            tail("replace", [a], [ha, hb], base: "one"),
            tail("reset", [], [ha], base: "one"),
            tail("unchanged", [], [hb, ha], base: "one"),
            tail("unchanged", [], [ha], base: "one"),
            tail("patch", [b, a], [ha, hb], base: "one"),
            tail("patch", [], [ha, ha], base: "one"),
            tail("patch", [a], [hb], base: "one"),
            tail("patch", [], [ha], base: "wrong"),
            patch.replacingOccurrences(of: "\"A\"", with: "\"other\""),
            patch.replacingOccurrences(of: "\"epoch\":2", with: "\"epoch\":3"),
            patch.replacingOccurrences(of: "content", with: "missing"),
            patch.replacingOccurrences(of: "messages.v1", with: "messages.preview.v1"),
            patch.replacingOccurrences(of: "nextBeforeAt", with: "missing"),
            patch.replacingOccurrences(of: "200", with: "50")
        ] {
            await h.performer.enqueue(json: initial)
            await h.performer.enqueue(json: invalid)
            let first = try await h.client.unifiedMessages(sessionId: "s", query: .latest(limit: 200))
            #expect(first != nil)
            let result = try await h.client.unifiedMessages(sessionId: "s", query: .latest(limit: 200))
            #expect(result == nil)
            let base = await h.client.timelineCache.base(sessionId: "s")
            #expect(base == nil)
        }
    }

    @Test func rangesAndContextNullAreSelfContained() async throws {
        let h = try makeHarness(jwt: freshJWT())
        await h.client.unified.replace([.timelineRange])
        let before = """
        {\(scope),"kind":"before","data":{"messages":[\(a)],"page":{\(boundaries),"direction":"before",
        "limit":20,"reset":false,"nextAfterAt":null,"nextAfterSeq":null}}}
        """
        let after = before.replacingOccurrences(of: "before", with: "after")
            .replacingOccurrences(of: "AfterAt\":null", with: "AfterAt\":8")
            .replacingOccurrences(of: "AfterSeq\":null", with: "AfterSeq\":2")
        let query = MessagesQuery.after(seq: 1, at: 7, epoch: 2, untilSeq: 2, untilAt: 8, limit: 20)
        await h.performer.enqueue(json: before)
        await h.performer.enqueue(json: after)
        await h.performer.enqueue(json: after.replacingOccurrences(of: "rowHash", with: "missing"))
        let older = try await h.client.unifiedMessages(sessionId: "s", query: .before(seq: 2, at: 8, limit: 20))
        let newer = try await h.client.unifiedMessages(sessionId: "s", query: query)
        let malformed = try await h.client.unifiedMessages(sessionId: "s", query: query)
        #expect(older?.page.direction == .before)
        #expect(newer?.page.nextAfterSeq == 2)
        #expect(malformed == nil)
        let around = "{\(scope),\"kind\":\"around\",\"data\":null}"
        await h.performer.enqueue(json: around)
        await h.performer.enqueue(json: around.replacingOccurrences(of: "data", with: "missing"))
        let miss = try await h.client.unifiedContext(sessionId: "s", messageId: "b")
        let fallback = try await h.client.unifiedContext(sessionId: "s", messageId: "b")
        #expect(miss == .some(nil))
        #expect(fallback == nil)
        let requests = await h.performer.requests
        let body = String(decoding: requests[1].httpBody ?? Data(), as: UTF8.self)
        #expect(body.contains(#""until":{"at":8,"seq":2}"#))
        #expect(body.contains(#""epoch":2"#))
        #expect(!body.contains("base"))
    }

    @Test func toolCallTargetCanResolveToAnotherId() async throws {
        let h = try makeHarness(jwt: freshJWT())
        await h.client.unified.replace([.timelineRange])
        let around = """
        {\(scope),"kind":"around","data":{"messages":[\(a)],"targetMessageId":"a","page":{\(boundaries)}}}
        """
        await h.performer.enqueue(json: around)
        let answer = try await h.client.unifiedContext(sessionId: "s", messageId: "tool-call:abc")
        #expect((answer ?? nil)?.targetMessageId == "a")
    }

    @Test func supersededTailCannotRemoveNewerBase() async throws {
        let cache = UnifiedTimelineCache()
        let older = await cache.begin(sessionId: "s", limit: 200)
        let newer = await cache.begin(sessionId: "s", limit: 200)
        let reply = try JSONDecoder().decode(TimelineReply.self, from: Data(tail("replace", [a], [ha]).utf8))
        _ = try await cache.finish(newer, reply: reply)
        let stale = await capturedError { try await cache.finish(older, reply: nil) }
        #expect(stale is CancellationError)
        let base = await cache.base(sessionId: "s")
        #expect(base == "one")
        await cache.clear()
        let cleared = await cache.base(sessionId: "s")
        #expect(cleared == nil)
    }

    @Test func onlyExplicitWithdrawalAllowsHTTPFallback() async throws {
        let h = try makeHarness(jwt: freshJWT())
        await h.client.unified.replace([.timelineRange, .timelineRead])
        await h.performer.enqueue(status: 409, json: #"{"error":"timeline_unavailable"}"#)
        let error = await capturedError { try await h.client.unifiedContext(sessionId: "s", messageId: "b") }
        #expect((error as? APIError)?.status == 409)
        await h.performer.enqueue(status: 409, json: #"{"code":"timeline_unavailable"}"#)
        let fallback = try await h.client.unifiedContext(sessionId: "s", messageId: "b")
        #expect(fallback == nil)
        let range = await h.client.unified.enabled(.timelineRange)
        let tail = await h.client.unified.enabled(.timelineRead)
        #expect(!range && tail)
    }
}
