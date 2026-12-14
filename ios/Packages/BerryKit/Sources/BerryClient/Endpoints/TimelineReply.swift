import Foundation
import BerryProtocol

// The legacy GET decoder deliberately tolerates missing content and cursor keys.
// A timeline reply can become the source of omitted rows, so check the stricter
// shared/src/timeline.ts contract before handing anything to the window store.
private func requireTimeline(_ valid: Bool, _ decoder: Decoder) throws {
    guard valid else {
        throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "Invalid timeline v1 reply"))
    }
}

let timelineRevisionRange = 0...9_007_199_254_740_991

private struct TimelineRow: Decodable, Sendable {
    let message: DecryptedMessage
    let hash: String?

    enum Keys: CodingKey { case seq, localId, content, contentRevision, rowHash, deliveryState, deliveryPending, steered, truncatedContent }

    init(from decoder: Decoder) throws {
        let keys = try decoder.container(keyedBy: Keys.self)
        message = try DecryptedMessage(from: decoder)
        hash = keys.contains(.rowHash) ? try keys.decode(String.self, forKey: .rowHash) : nil
        try requireTimeline(!message.id.isEmpty && keys.contains(.seq) && keys.contains(.localId) && keys.contains(.content)
            && !keys.contains(.truncatedContent)
            && (!keys.contains(.deliveryState) || message.deliveryState == "indeterminate")
            && (!keys.contains(.contentRevision) || timelineRevisionRange.contains(message.contentRevision ?? -1)), decoder)
        if keys.contains(.deliveryPending) { try requireTimeline(keys.decode(Bool.self, forKey: .deliveryPending), decoder) }
        if keys.contains(.steered) { _ = try keys.decode(Bool.self, forKey: .steered) }
    }
}

private enum PageKeys: CodingKey {
    case nextBeforeAt, nextBeforeSeq, snapshotHeadAt, snapshotHeadSeq, nextAfterAt, nextAfterSeq, readThroughRevision, rowHashes
}

private func checkBoundaries(_ decoder: Decoder, after: Bool) throws {
    let fields = try decoder.container(keyedBy: PageKeys.self)
    let page = try MessageContextPage(from: decoder)
    try requireTimeline(timelineRevisionRange.contains(page.epoch)
        && (after ? page.nextBeforeSeq == nil : !page.hasMore || page.nextBeforeSeq != nil), decoder)
    for (at, seq) in [(PageKeys.nextBeforeAt, PageKeys.nextBeforeSeq), (.snapshotHeadAt, .snapshotHeadSeq)] {
        let a = try fields.decode(Int?.self, forKey: at)
        let s = try fields.decode(Int?.self, forKey: seq)
        try requireTimeline((a == nil) == (s == nil) && timelineRevisionRange.contains(a ?? 0)
            && timelineRevisionRange.contains(s ?? 0), decoder)
    }
}

private struct ManifestRow: Decodable, Sendable {
    let id: String
    let hash: String
}

private enum DataKeys: CodingKey { case messages, page, targetMessageId }

private struct TimelinePage: Decodable, Sendable {
    let rows: [TimelineRow]
    let page: MessagesPage
    let manifest: [ManifestRow]?

    init(from decoder: Decoder) throws {
        let data = try decoder.container(keyedBy: DataKeys.self)
        rows = try data.decode([TimelineRow].self, forKey: .messages)
        let source = try data.superDecoder(forKey: .page)
        page = try MessagesPage(from: source)
        let fields = try source.container(keyedBy: PageKeys.self)
        manifest = fields.contains(.rowHashes) ? try fields.decode([ManifestRow].self, forKey: .rowHashes) : nil
        let after = page.direction == .after
        try checkBoundaries(source, after: after)
        try requireTimeline(fields.contains(.nextAfterSeq) && fields.contains(.nextAfterAt)
            && (page.nextAfterAt != nil) == after && (page.nextAfterSeq != nil) == after
            && timelineRevisionRange.contains(page.nextAfterAt ?? 0) && timelineRevisionRange.contains(page.nextAfterSeq ?? 0)
            && (1...200).contains(page.limit), source)
        if fields.contains(.readThroughRevision) {
            try requireTimeline(timelineRevisionRange.contains(page.readThroughRevision ?? -1)
                && page.direction != .before && !(after && page.hasMore), source)
        }
        try requireTimeline(Set(rows.map(\.message.id)).count == rows.count
            && rows.allSatisfy { (1...128).contains($0.hash?.utf16.count ?? 0) }, decoder)
    }
}

struct TimelineReply: Decodable, Sendable {
    private enum Keys: CodingKey { case contract, sessionId, projection, result, base, next, stamp, kind, data }
    private enum Result: String, Decodable { case replace, reset, patch, unchanged }
    private enum Payload: Sendable {
        case tail(Result, String?, String, TimelinePage)
        case range(String, TimelinePage)
        case around(MessageContextResponse?)
    }
    private let sessionId: String
    private let payload: Payload

    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: Keys.self)
        sessionId = try fields.decode(String.self, forKey: .sessionId)
        let version = try fields.decode(Int.self, forKey: .contract)
        let projection = try fields.decode(String.self, forKey: .projection)
        try requireTimeline(!sessionId.isEmpty && version == 1 && projection == "messages.v1", decoder)
        if fields.contains(.kind) {
            let kind = try fields.decode(String.self, forKey: .kind)
            if kind == "around" {
                if try fields.decodeNil(forKey: .data) { payload = .around(nil); return }
                let source = try fields.superDecoder(forKey: .data).container(keyedBy: DataKeys.self)
                let target = try source.decode(String.self, forKey: .targetMessageId)
                let rows = try source.decode([TimelineRow].self, forKey: .messages).map(\.message)
                let page = try source.superDecoder(forKey: .page)
                try checkBoundaries(page, after: false)
                try requireTimeline(!target.isEmpty && Set(rows.map(\.id)).count == rows.count, decoder)
                payload = .around(try MessageContextResponse(messages: rows, targetMessageId: target, page: MessageContextPage(from: page)))
            } else {
                let data = try fields.decode(TimelinePage.self, forKey: .data)
                let page = data.page
                try requireTimeline(data.manifest == nil && (kind == "before" || kind == "after")
                    && (page.reset ? kind == "after" && page.direction == .latest : page.direction.rawValue == kind), decoder)
                payload = .range(kind, data)
            }
            return
        }
        let result = try fields.decode(Result.self, forKey: .result)
        let base = fields.contains(.base) ? try fields.decode(String.self, forKey: .base) : nil
        let next = try fields.decode(String.self, forKey: .next)
        try requireTimeline(next.wholeMatch(of: /[A-Za-z0-9_-]{1,128}/) != nil, decoder)
        if fields.contains(.stamp) {
            let stamp = try fields.decode(String.self, forKey: .stamp)
            try requireTimeline(stamp.wholeMatch(of: /[0-9a-f]{32}/) != nil, decoder)
        }
        let data = try TimelinePage(from: decoder)
        try requireTimeline(data.page.direction == .latest && data.page.reset == (result == .reset)
            && (result == .replace || base != nil) && data.manifest != nil, decoder)
        payload = .tail(result, base, next, data)
    }

    func context(sessionId: String, messageId: String) -> MessageContextResponse?? {
        // A tool-call search key resolves to the containing message's server id.
        guard self.sessionId == sessionId, case .around(let data) = payload,
              data == nil || data?.targetMessageId == messageId || messageId.hasPrefix("tool-call:") else { return nil }
        return .some(data)
    }

    func range(sessionId: String, kind: String, limit: Int) -> MessagesResponse? {
        guard self.sessionId == sessionId, case .range(let actual, let data) = payload,
              actual == kind, data.page.limit == limit else { return nil }
        return MessagesResponse(messages: data.rows.map(\.message), page: data.page)
    }

    fileprivate struct Baseline: Sendable {
        let next: String
        let epoch: Int
        let rows: [TimelineRow]
    }

    // Only the request-time snapshot may fill gaps. Upserts must occur in manifest
    // order, including pinned rows outside the position window. Never sort by seq.
    fileprivate func tail(sessionId: String, limit: Int, prior: Baseline?) -> (MessagesResponse, Baseline)? {
        guard self.sessionId == sessionId, case let .tail(result, base, next, data) = payload,
              base == prior?.next, data.page.limit == limit, data.page.epoch >= (prior?.epoch ?? 0),
              let manifest = data.manifest else { return nil }
        let full = result == .replace || result == .reset
        if full {
            guard data.rows.count == manifest.count else { return nil }
        } else {
            guard let prior, prior.epoch == data.page.epoch else { return nil }
            if result == .unchanged {
                guard data.rows.isEmpty, prior.rows.count == manifest.count,
                      zip(prior.rows, manifest).allSatisfy({ $0.message.id == $1.id && $0.hash == $1.hash }) else { return nil }
            }
        }
        let known = Dictionary(uniqueKeysWithValues: (full ? [] : prior?.rows ?? []).map { ($0.message.id, $0) })
        var ids = Set<String>()
        var complete: [TimelineRow] = []
        var index = 0
        for entry in manifest {
            guard ids.insert(entry.id).inserted else { return nil }
            if index < data.rows.count, data.rows[index].message.id == entry.id {
                guard data.rows[index].hash == entry.hash else { return nil }
                complete.append(data.rows[index])
                index += 1
            } else {
                guard let row = known[entry.id], row.hash == entry.hash else { return nil }
                complete.append(row)
            }
        }
        guard index == data.rows.count else { return nil }
        return (MessagesResponse(messages: complete.map(\.message), page: data.page),
                Baseline(next: next, epoch: data.page.epoch, rows: complete))
    }
}

/// Owned by a single paired APIClient. Only a full-size text page may be used
/// for change checks; smaller cold opens never overwrite its handle.
actor UnifiedTimelineCache {
    private struct Entry {
        var generation: UUID
        var baseline: TimelineReply.Baseline?
        var expires: ContinuousClock.Instant
    }
    struct Read: Sendable {
        let sessionId: String
        let limit: Int
        let base: String?
        fileprivate let generation: UUID
    }
    private var sessions: [String: Entry] = [:]
    private var lifetime = UUID()

    func clear() {
        lifetime = UUID()
        sessions.removeAll()
    }

    func base(sessionId: String) -> String? {
        guard let entry = sessions[sessionId], entry.expires > .now else { return nil }
        return entry.baseline?.next
    }

    func begin(sessionId: String, limit: Int) -> Read {
        guard limit == 200 else { return Read(sessionId: sessionId, limit: limit, base: nil, generation: lifetime) }
        let now = ContinuousClock.now
        sessions = sessions.filter { $0.value.expires > now }
        if sessions[sessionId] == nil, sessions.count >= 8,
           let oldest = sessions.min(by: { $0.value.expires < $1.value.expires }) {
            sessions.removeValue(forKey: oldest.key)
        }
        let prior = sessions[sessionId]
        let generation = UUID()
        sessions[sessionId] = Entry(generation: generation, baseline: prior?.baseline,
                                    expires: prior?.expires ?? now.advanced(by: .seconds(300)))
        return Read(sessionId: sessionId, limit: limit, base: prior?.baseline?.next, generation: generation)
    }

    func finish(_ read: Read, reply: TimelineReply?) throws -> MessagesResponse? {
        try Task.checkCancellation()
        let sessionId = read.sessionId
        guard read.limit == 200 else {
            guard read.generation == lifetime else { throw CancellationError() }
            return reply?.tail(sessionId: sessionId, limit: read.limit, prior: nil)?.0
        }
        guard let entry = sessions[sessionId], entry.generation == read.generation else { throw CancellationError() }
        guard let (response, baseline) = reply?.tail(sessionId: sessionId, limit: read.limit, prior: entry.baseline) else {
            sessions.removeValue(forKey: sessionId)
            return nil
        }
        sessions[sessionId] = Entry(generation: UUID(), baseline: baseline, expires: .now.advanced(by: .seconds(300)))
        return response
    }
}
