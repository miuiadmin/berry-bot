import Foundation
import Observation
import BerryProtocol

/// One writer per signed-in hub. Kept outside the disposable timeline cache.
/// Commit creation → bound first message in one atomic replacement.
@MainActor @Observable
public final class ContinuityJournal {
    public struct Creation: Codable, Equatable, Sendable {
        public let machineId: String
        public let request: SpawnRequest
        public let firstText: String
        public let requestId: UUID
        let localId: String
    }

    public struct Send: Codable, Equatable, Identifiable, Sendable {
        public let id: String
        public fileprivate(set) var sessionId: String
        public let message: SendMessageRequest
        public let createdAt: Int
        /// Only rows not yet claimed for transport can be sent after a restart.
        public fileprivate(set) var unsent: Bool
        public fileprivate(set) var rejectionStatus: Int? = nil
        public fileprivate(set) var firstRequestId: UUID? = nil
    }

    private struct State: Codable {
        var creation: Creation?
        var sends: [Send] = []
    }
    public enum Failure: Error { case unavailable, conflict }
    private let url: URL
    private var state = State()
    public private(set) var available = true
    public var creation: Creation? { state.creation }
    public var sends: [Send] { state.sends }
    private var checking: Set<String> = []

    public init(directory: URL) {
        url = directory.appendingPathComponent("continuity-v1.json")
        do {
            let restored = try JSONDecoder().decode(State.self, from: Data(contentsOf: url))
            var ids = Set<String>()
            if let intent = restored.creation {
                guard intent.requestId == intent.request.requestId, !intent.machineId.isEmpty,
                      !intent.localId.isEmpty else { throw Failure.conflict }
                ids.insert(intent.localId)
            }
            for row in restored.sends {
                guard !row.sessionId.isEmpty, !row.id.isEmpty, row.id == row.message.localId,
                      ids.insert(row.id).inserted, !row.unsent || row.rejectionStatus == nil
                else { throw Failure.conflict }
            }
            state = restored
        }
        catch CocoaError.fileReadNoSuchFile { }
        catch { available = false } // never replace an unreadable journal with an empty one
    }

    public func close() { available = false }

    private func commit(_ next: State) throws {
        guard available else { throw Failure.unavailable }
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        let data = try JSONEncoder().encode(next)
        try data.write(to: url, options: .atomic)
        state = next
    }

    public func begin(machineId: String, request: SpawnRequest, firstText: String) throws -> Creation {
        guard creation == nil, !machineId.isEmpty else { throw Failure.conflict }
        var keyed = request
        let id = request.requestId ?? UUID()
        keyed.requestId = id
        let intent = Creation(machineId: machineId, request: keyed, firstText: firstText,
                              requestId: id, localId: "local-\(UUID().uuidString)")
        var next = state
        next.creation = intent
        try commit(next)
        return intent
    }

    public func dismiss(_ intent: Creation) throws {
        guard creation == intent else { throw Failure.conflict }
        var next = state
        next.creation = nil
        try commit(next)
    }

    public func bind(_ intent: Creation, sessionId: String) throws -> Send? {
        guard creation == intent, !sessionId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw Failure.conflict
        }
        var next = state
        next.creation = nil
        let text = intent.firstText.trimmingCharacters(in: .whitespacesAndNewlines)
        let row = text.isEmpty ? nil : Send(id: intent.localId, sessionId: sessionId,
            message: SendMessageRequest(text: text, localId: intent.localId, deliveryMode: .queue),
            createdAt: Int(Date().timeIntervalSince1970 * 1000), unsent: true, firstRequestId: intent.requestId)
        if let row { next.sends.append(row) }
        try commit(next)
        return row
    }

    func record(sessionId: String, message: SendMessageRequest, createdAt: Int) throws {
        guard let id = message.localId, !id.isEmpty, !sessionId.isEmpty else { throw Failure.conflict }
        if let prior = sends.first(where: { $0.id == id }) {
            guard prior.sessionId == sessionId, prior.rejectionStatus != nil,
                  prior.message.text == message.text, prior.message.attachments == message.attachments,
                  prior.message.scheduledAt == message.scheduledAt else { throw Failure.conflict }
        }
        var next = state
        next.sends.removeAll { $0.id == id }
        next.sends.append(Send(id: id, sessionId: sessionId, message: message, createdAt: createdAt, unsent: true))
        try commit(next)
    }

    // Only an explicit inactive rejection followed by a successful /resume
    // authorizes migration of this one operation to a replacement session.
    func transfer(id: String, from: String, to: String) throws {
        guard let index = sends.firstIndex(where: { $0.id == id && $0.sessionId == from }),
              !to.isEmpty else { throw Failure.conflict }
        var next = state
        next.sends[index].sessionId = to
        next.sends[index].unsent = true
        next.sends[index].rejectionStatus = nil
        try commit(next)
    }

    func settle(sessionId: String, id: String) throws {
        var next = state
        next.sends.removeAll { $0.sessionId == sessionId && $0.id == id }
        if next.sends.count != sends.count { try commit(next) }
    }

    func reject(sessionId: String, id: String, status: Int) throws {
        guard let index = sends.firstIndex(where: { $0.id == id && $0.sessionId == sessionId && !$0.unsent })
        else { throw Failure.conflict }
        var next = state
        next.sends[index].rejectionStatus = status
        try commit(next)
    }

    /// Persist the transport boundary before handing a request to the network.
    func claim(sessionId: String, message: SendMessageRequest) throws {
        guard let index = sends.firstIndex(where: {
            $0.unsent && $0.sessionId == sessionId && $0.message == message
        }) else { throw Failure.conflict }
        var next = state
        next.sends[index].unsent = false
        try commit(next)
    }

    public func submitFirst(_ row: Send, api: APIClient) async throws {
        guard row.unsent, sends.contains(row) else { throw Failure.conflict }
        try claim(sessionId: row.sessionId, message: row.message)
        do {
            try await api.sendMessage(sessionId: row.sessionId, row.message)
            try settle(sessionId: row.sessionId, id: row.id)
        } catch let error as APIError where [400, 403, 413, 422].contains(error.status) {
            try reject(sessionId: row.sessionId, id: row.id, status: error.status)
            throw error
        }
    }

    /// Read-only reconciliation. Absence from a page or queued-state is not a rejection.
    public func reconcile(api: APIClient, windows: MessageWindowControllers, sessionId: String? = nil) async {
        for row in sends where !row.unsent && row.rejectionStatus == nil && (sessionId == nil || sessionId == row.sessionId) {
            guard available, !Task.isCancelled else { return }
            guard sends.contains(row), checking.insert(row.id).inserted else { continue }
            defer { checking.remove(row.id) }
            let receipt = try? await api.commandReceipt(sessionId: row.sessionId,
                commandId: APIClient.sendCommandId(localId: row.id), kind: .send)
            guard available, sends.contains(row), !Task.isCancelled else { continue }
            let window = await windows.open(sessionId: row.sessionId)
            await window.syncTail(ensureAfterCurrent: true)
            let echoed = await window.state.messages.contains {
                $0.localId == row.id && $0.seq != nil && !$0.isOptimistic && $0.isUserMessage
            }
            guard available, sends.contains(row), !Task.isCancelled else { continue }
            if receipt?.state == .completed || echoed {
                if !echoed {
                    await window.resolveOptimistic(localId: row.id,
                        cancelled: receipt?.result?["cancelledBeforeArrival"] == .bool(true))
                }
                guard available, sends.contains(row) else { continue }
                try? settle(sessionId: row.sessionId, id: row.id)
            } else if receipt?.state == .failed, let status = receipt?.status {
                try? reject(sessionId: row.sessionId, id: row.id, status: status)
                await window.resolveOptimistic(localId: row.id, cancelled: false, status: .failed)
            }
        }
    }
}
