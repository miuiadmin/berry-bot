import Foundation
import BerryProtocol

private struct BatchItem: Codable, Sendable {
    let sessionId: String
    let base: String?
}
private struct BatchRequest: Encodable {
    let contract = 1
    let items: [BatchItem]
    let maxBytes: Int?
}
private struct BatchResponse: Decodable {
    struct Item: Decodable {
        let sessionId: String
        let status: String
        let next: String?
        let data: MessagesResponse?
    }
    let contract: Int
    let items: [Item]
}

/// Lightweight paint only. No cursor, read receipt, optimistic rows or actions.
public actor SessionPreviewCache {
    private struct Entry {
        let token: String
        let lines: [String]
        let expiry: ContinuousClock.Instant
    }
    private var entries: [String: Entry] = [:]
    private var generation = 0
    public func lines(for sessionId: String) -> [String] {
        guard let entry = entries[sessionId], entry.expiry > .now else { return [] }
        return entry.lines
    }
    public func remove(_ sessionId: String) { generation &+= 1; entries[sessionId] = nil }
    public func clear() { generation &+= 1; entries.removeAll() }
    fileprivate func start(_ ids: [String]) -> (Int, [BatchItem]) {
        generation &+= 1
        entries = entries.filter { ids.contains($0.key) && $0.value.expiry > .now }
        return (generation, ids.map { BatchItem(sessionId: $0, base: entries[$0]?.token) })
    }
    fileprivate func apply(_ answer: BatchResponse, requested: [BatchItem], revision: Int) {
        guard revision == generation, !Task.isCancelled else { return }
        var next = entries
        for (item, request) in zip(answer.items, requested) {
            switch item.status {
            case "changed":
                guard let page = item.data, page.page.direction == .latest, page.page.limit == 20,
                      page.page.readThroughRevision == nil, let token = item.next, !token.isEmpty,
                      token.utf8.count <= 256, Set(page.messages.map(\.id)).count == page.messages.count else { return }
                let lines = page.messages.compactMap(Self.previewLine)
                next[item.sessionId] = Entry(token: token, lines: Array(lines.suffix(4)), expiry: .now + .seconds(90))
            case "hit":
                guard let base = request.base, item.next == base, item.data == nil,
                      entries[item.sessionId]?.token == base else { return }
            case "unavailable", "deferred": next[item.sessionId] = nil
            default: return
            }
        }
        entries = next
    }
    private static func previewLine(_ row: DecryptedMessage) -> String? {
        guard case .object(let envelope) = row.content, case .object(let body)? = envelope["content"] else { return nil }
        let text: String
        switch (envelope["role"], body["type"]) {
        case (.string("user"), .string("text")):
            guard case .string(let value)? = body["text"] else { return nil }; text = value
        case (.string("agent"), .string("codex")):
            guard case .object(let data)? = body["data"], data["type"] == .string("message"),
                  case .string(let value)? = data["message"] else { return nil }; text = value
        default: return nil
        }
        let value = text.prefix(280).trimmingCharacters(in: .whitespacesAndNewlines)
        return value.isEmpty ? nil : value
    }
}

extension APIClient {
    private func batch(_ feature: UnifiedCapabilities.Feature, path: String, items: [BatchItem]) async throws -> BatchResponse? {
        guard !items.isEmpty, items.count <= 8, await unified.enabled(feature) else { return nil }
        let body = BatchRequest(items: items, maxBytes: feature == .previewBatch ? 65536 : nil)
        do {
            try Task.checkCancellation()
            let (data, _) = try await send(.post, path: path, bodyData: BerryJSON.encoder.encode(body))
            try Task.checkCancellation()
            guard data.count <= (body.maxBytes ?? 32768) else { return nil }
            let result = try BerryJSON.decoder.decode(BatchResponse.self, from: data)
            guard result.contract == 1, result.items.map(\.sessionId) == items.map(\.sessionId) else { return nil }
            return result
        } catch let error as APIError where error.status == 409 && error.machineCode == "timeline_unavailable" {
            await unified.withdraw(feature)
            return nil
        }
    }

    public func warmPreviews(sessionIds: [String]) async {
        var seen = Set<String>()
        let ids = Array(sessionIds.lazy.filter { !$0.isEmpty && seen.insert($0).inserted }.prefix(8))
        guard await unified.enabled(.previewBatch) else { await previews.clear(); return }
        let (revision, items) = await previews.start(ids)
        if let answer = try? await batch(.previewBatch, path: "/api/sessions/previews", items: items) {
            await previews.apply(answer, requested: items, revision: revision)
        }
    }

    /// A check is a scheduling hint only; only a full reconciliation advances the window.
    public func changedWindows(sessionIds: [String]) async -> [String] {
        guard await unified.enabled(.changeCheck), await unified.enabled(.timelineRead) else { return [] }
        var requests: [BatchItem] = []
        for id in sessionIds.prefix(8) where !requests.contains(where: { $0.sessionId == id }) {
            if let token = await timelineCache.base(sessionId: id) { requests.append(.init(sessionId: id, base: token)) }
        }
        guard let result = try? await batch(.changeCheck, path: "/api/sync/check", items: requests) else { return [] }
        return result.items.compactMap { ["changed", "reset"].contains($0.status) ? $0.sessionId : nil }
    }
}
