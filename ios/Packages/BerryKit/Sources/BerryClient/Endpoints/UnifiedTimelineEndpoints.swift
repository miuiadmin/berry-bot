import Foundation
import BerryProtocol

private struct TimelineQueryBody: Encodable {
    let contract = 1
    let projection = "messages.v1"
    let intent: Intent
    var base: String?

    struct Cursor: Encodable {
        let at: Int
        let seq: Int

        init?(at: Int?, seq: Int?) {
            guard let at, let seq, timelineRevisionRange.contains(at), seq > 0,
                  timelineRevisionRange.contains(seq) else { return nil }
            self.at = at
            self.seq = seq
        }
    }

    struct Intent: Encodable {
        let kind: String
        var limit: Int?
        var cursor: Cursor?
        var until: Cursor?
        var epoch: Int?
        var messageId: String?
    }

    // A partial pair or mixed intent belongs to the legacy route. Never
    // turn an unrepresentable query into a different read by dropping keys.
    static func range(_ query: MessagesQuery, limit: Int) -> Intent? {
        if let before = Cursor(at: query.beforeAt, seq: query.beforeSeq),
           query.afterAt == nil, query.afterSeq == nil, query.untilAt == nil,
           query.untilSeq == nil, query.epoch == nil {
            return Intent(kind: "before", limit: limit, cursor: before)
        }
        guard let after = Cursor(at: query.afterAt, seq: query.afterSeq),
              query.beforeSeq == nil, query.beforeAt == nil, timelineRevisionRange.contains(query.epoch ?? 0) else { return nil }
        let until = Cursor(at: query.untilAt, seq: query.untilSeq)
        guard until != nil || (query.untilAt == nil && query.untilSeq == nil) else { return nil }
        return Intent(kind: "after", limit: limit, cursor: after, until: until, epoch: query.epoch)
    }
}

extension APIClient {
    private func readTimeline(sessionId: String, body: TimelineQueryBody) async throws -> TimelineReply? {
        let answer: TimelineReply
        do {
            answer = try await request(.post, "/api/sessions/\(encodePathComponent(sessionId))/timeline/query", body: body)
        } catch is DecodingError {
            try Task.checkCancellation()
            return nil
        } catch let error as APIError where error.status == 409 && error.machineCode == "timeline_unavailable" {
            try Task.checkCancellation()
            if body.intent.kind == "tail" {
                await unified.withdraw(.timelineRead)
            } else {
                await unified.withdraw(.timelineRange)
            }
            return nil
        }
        try Task.checkCancellation()
        return answer
    }

    func unifiedMessages(sessionId: String, query: MessagesQuery) async throws -> MessagesResponse? {
        let limit = query.limit ?? 50 // GET /messages default
        guard (1...200).contains(limit) else { return nil }
        if query == .latest(limit: query.limit) {
            guard await unified.enabled(.timelineRead) else { return nil }
            let read = await timelineCache.begin(sessionId: sessionId, limit: limit)
            let body = TimelineQueryBody(intent: .init(kind: "tail", limit: limit), base: read.base)
            let answer = try await readTimeline(sessionId: sessionId, body: body)
            return try await timelineCache.finish(read, reply: answer)
        }
        guard let intent = TimelineQueryBody.range(query, limit: limit), await unified.enabled(.timelineRange) else { return nil }
        let answer = try await readTimeline(sessionId: sessionId, body: .init(intent: intent))
        return answer?.range(sessionId: sessionId, kind: intent.kind, limit: limit)
    }

    /// Outer nil asks for the legacy GET; `.some(nil)` is an authoritative miss.
    func unifiedContext(sessionId: String, messageId: String) async throws -> MessageContextResponse?? {
        guard (1...1024).contains(messageId.utf16.count), await unified.enabled(.timelineRange) else { return nil }
        let body = TimelineQueryBody(intent: .init(kind: "around", messageId: messageId))
        guard let answer = try await readTimeline(sessionId: sessionId, body: body) else { return nil }
        return answer.context(sessionId: sessionId, messageId: messageId)
    }
}
