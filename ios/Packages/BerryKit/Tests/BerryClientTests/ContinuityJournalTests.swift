import Foundation
import Testing

private actor InterleavedQueueProvider: MessagesProviding {
    private weak var window: MessageWindowController?
    func attach(_ controller: MessageWindowController) { window = controller }
    func messages(sessionId: String, query: MessagesPageQuery) async throws -> MessagesResponse {
        throw URLError(.timedOut)
    }
    func messageContext(sessionId: String, messageId: String) async throws -> MessageContextResponse? { nil }
    func queuedState(sessionId: String, localIds: [String]) async throws -> QueuedStateResponse {
        await window?.markConsumed(localIds: localIds, invokedAt: 100)
        return QueuedStateResponse(queuedLocalIds: [], invokedLocalMessages: [], indeterminateLocalIds: localIds)
    }
}
import BerryProtocol
@testable import BerryClient

@MainActor
struct ContinuityJournalTests {
    private let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)

    @Test func creationRecoveryBindsOnlyOnceAndNeverReplaysLostSend() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let journal = ContinuityJournal(directory: directory)
        let intent = try journal.begin(machineId: "m1", request: .init(directory: "/project"), firstText: "first")
        #expect(intent.request.requestId == intent.requestId)
        let restored = ContinuityJournal(directory: directory)
        #expect(restored.creation == intent)
        #expect(throws: ContinuityJournal.Failure.self) {
            try restored.begin(machineId: "m2", request: .init(directory: "/other"), firstText: "second")
        }
        let h = try makeHarness(jwt: freshJWT())
        await h.performer.enqueue(json: #"{"type":"success","sessionId":"original"}"#)
        let result = try await h.client.spawnResult(machineId: intent.machineId, requestId: intent.requestId)
        guard case .success(let id) = result else { Issue.record("expected success"); return }
        let first = try #require(try restored.bind(intent, sessionId: id))
        #expect(first.message.text == "first")
        #expect(first.sessionId == "original")
        #expect(throws: ContinuityJournal.Failure.self) { try restored.bind(intent, sessionId: "other") }
        let bound = ContinuityJournal(directory: directory)
        #expect(bound.creation == nil && bound.sends == [first])
        await h.performer.setError(URLError(.timedOut))
        do { try await bound.submitFirst(first, api: h.client); Issue.record("expected timeout") } catch is URLError { }
        let restarted = ContinuityJournal(directory: directory)
        #expect(restarted.sends.first?.unsent == false)
        do { try await restarted.submitFirst(first, api: h.client); Issue.record("reclaimed send") }
        catch ContinuityJournal.Failure.conflict { }
        await restarted.reconcile(api: h.client, windows: MessageWindowControllers(provider: h.client))
        let requests = await h.performer.requests
        #expect(requests.first?.url?.path == "/api/machines/m1/spawn/\(intent.requestId.uuidString)")
        #expect(requests.filter { $0.httpMethod == "POST" }.map { $0.url?.path } == ["/api/sessions/original/messages"])
        #expect(requests.contains { $0.url?.path.hasSuffix("/commands/" + APIClient.sendCommandId(localId: first.id)) == true })
        #expect(restarted.sends.count == 1)
    }

    @Test func failedWritePreservesComposerAndDoesNotPost() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let journal = ContinuityJournal(directory: directory)
        try Data().write(to: directory) // block directory creation
        let h = try makeHarness(jwt: freshJWT())
        let chat = ChatInteractor(sessionId: "s", api: h.client, sessionStore: SessionListStore(api: h.client),
                                  windows: MessageWindowControllers(provider: h.client), journal: journal)
        chat.setComposerText("preserve me")
        chat.sendMessage()
        #expect(chat.composerText == "preserve me")
        #expect(!chat.isSending && journal.sends.isEmpty)
        #expect(await h.performer.requests.isEmpty)
    }

    @Test func normalSendTimeoutSurvivesRestartAndChecksOnlyOriginalSession() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let journal = ContinuityJournal(directory: directory)
        let h = try makeHarness(jwt: freshJWT())
        await h.performer.setError(URLError(.timedOut))
        let windows = MessageWindowControllers(provider: h.client)
        let chat = ChatInteractor(sessionId: "original", api: h.client, sessionStore: SessionListStore(api: h.client),
                                  windows: windows, journal: journal)
        chat.setComposerText("ordinary")
        chat.sendMessage()
        let saved = try #require(journal.sends.first)
        #expect(saved.unsent && chat.composerText.isEmpty)
        let deadline = ContinuousClock.now.advanced(by: .seconds(3))
        while chat.isSending && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(5)) }
        #expect(!chat.isSending)
        let restored = ContinuityJournal(directory: directory)
        let pending = try #require(restored.sends.first)
        #expect(!pending.unsent && pending.message == saved.message)
        await chat.checkPending(pending)
        let requests = await h.performer.requests
        #expect(requests.filter { $0.httpMethod == "POST" }.map { $0.url?.path } == ["/api/sessions/original/messages"])
        #expect(requests.allSatisfy { $0.url?.path.hasPrefix("/api/sessions/original/") == true })
        #expect(journal.sends == [pending])
    }

    @Test func explicitInactiveResponseMovesOnlyOriginalSendToResumeTarget() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let journal = ContinuityJournal(directory: directory)
        let h = try makeHarness(jwt: freshJWT())
        await h.performer.enqueue(status: 409, json: #"{"code":"session_inactive","error":"inactive"}"#)
        await h.performer.enqueue(json: #"{"sessionId":"replacement"}"#)
        await h.performer.setFallback(status: 200, json: #"{"ok":true}"#)
        let windows = MessageWindowControllers(provider: h.client)
        let chat = ChatInteractor(sessionId: "source", api: h.client, sessionStore: SessionListStore(api: h.client),
                                  windows: windows, journal: journal)
        chat.setComposerText("continue")
        chat.sendMessage()
        let saved = try #require(journal.sends.first)
        let deadline = ContinuousClock.now.advanced(by: .seconds(3))
        while chat.isSending && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(5)) }
        let posts = await h.performer.requests.filter { $0.httpMethod == "POST" }
        #expect(posts.map { $0.url?.path } == ["/api/sessions/source/messages", "/api/sessions/source/resume",
                                              "/api/sessions/replacement/messages"])
        let payloads = try posts.filter { $0.url?.path.hasSuffix("/messages") == true }.map {
            try BerryJSON.decoder.decode(SendMessageRequest.self, from: #require($0.httpBody))
        }
        #expect(payloads == [saved.message, saved.message])
        #expect(journal.sends.isEmpty)
    }

    @Test func inconsistentDiskIdentityDoesNotOverwriteSavedBytes() throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let journal = ContinuityJournal(directory: directory)
        try journal.record(sessionId: "s", message: .init(text: "body", localId: "original"), createdAt: 1)
        let url = directory.appendingPathComponent("continuity-v1.json")
        let data = try Data(contentsOf: url)
        let inconsistent = Data(String(decoding: data, as: UTF8.self)
            .replacingOccurrences(of: #""localId":"original""#, with: #""localId":"other""#).utf8)
        try inconsistent.write(to: url)
        let restored = ContinuityJournal(directory: directory)
        #expect(!restored.available)
        #expect(throws: ContinuityJournal.Failure.self) {
            try restored.begin(machineId: "m", request: .init(directory: "/project"), firstText: "new")
        }
        let preserved = try Data(contentsOf: url)
        #expect(preserved == inconsistent)
    }

    @Test func accountChangeDuringRefreshStopsBeforeSending() async throws {
        let h = try makeHarness(jwt: makeJWT(exp: 1))
        let auth = AuthManager(baseURL: h.baseURL, credentialStore: h.store, performer: h.performer,
                               expectedIdentity: JWTClaims(uid: 1, ns: "default"))
        let api = APIClient(baseURL: h.baseURL, authManager: auth, performer: h.performer)
        await h.performer.enqueue(json: authResponseJSON(token: freshJWT(ns: "other")))
        do { try await api.sendMessage(sessionId: "s", text: "private"); Issue.record("changed account") }
        catch AuthError.reauthenticationRequired { }
        let requests = await h.performer.requests
        #expect(requests.map { $0.url?.path } == ["/api/auth"])
        #expect(await auth.isAuthenticationFailed)
    }

    @Test func interruptedBeforeTransportCanBeClaimedExactlyOnce() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let journal = ContinuityJournal(directory: directory)
        let message = SendMessageRequest(text: "saved", localId: "key", deliveryMode: .queue)
        try journal.record(sessionId: "s", message: message, createdAt: 1)
        let restored = ContinuityJournal(directory: directory)
        let row = try #require(restored.sends.first)
        #expect(row.unsent)
        let h = try makeHarness(jwt: freshJWT())
        await h.performer.enqueue(status: 403, json: #"{"error":"denied"}"#)
        do { try await restored.submitFirst(row, api: h.client); Issue.record("expected rejection") }
        catch let error as APIError { #expect(error.status == 403) }
        let restarted = ContinuityJournal(directory: directory)
        #expect(restarted.sends.first?.message == message)
        #expect(restarted.sends.first?.rejectionStatus == 403)
        do { try await restarted.submitFirst(row, api: h.client); Issue.record("replayed") }
        catch ContinuityJournal.Failure.conflict { }
        #expect(await h.performer.requests.count == 1)
    }

    @Test func receiptMustMatchOriginalSessionAndPreserveBubbleUntilEcho() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let journal = ContinuityJournal(directory: directory)
        let message = SendMessageRequest(text: "hello", localId: "local-key")
        try journal.record(sessionId: "s", message: message, createdAt: 1)
        try journal.claim(sessionId: "s", message: message)
        let h = try makeHarness(jwt: freshJWT())
        let windows = MessageWindowControllers(provider: h.client)
        let window = await windows.open(sessionId: "s")
        await window.appendOptimistic(buildOptimisticMessage(localId: "local-key", text: "hello", createdAt: 1, status: .sending))
        let command = APIClient.sendCommandId(localId: "local-key")
        for session in ["other", "s"] {
            await h.performer.setFallback(status: 200, json: #"{"contract":1,"sessionId":"\#(session)","commandId":"\#(command)","kind":"send","state":"completed","result":{"ok":true}}"#)
            await journal.reconcile(api: h.client, windows: windows)
            #expect(journal.sends.isEmpty == (session == "s"))
        }
        #expect(await window.state.messages.first?.status == .queued)
        #expect(await h.performer.requests.allSatisfy { $0.httpMethod == "GET" })
    }

    @Test func lateQueueCheckDoesNotUndoConsumption() async throws {
        let provider = InterleavedQueueProvider()
        let window = MessageWindowController(sessionId: "s", provider: provider)
        await provider.attach(window)
        await window.appendOptimistic(buildOptimisticMessage(localId: "key", text: "hello", createdAt: 1, status: .queued))
        try await window.reconcileQueuedState()
        #expect(await window.state.messages.first?.status == .sent)
    }

    @Test func originalSendSurvivesRestartAndConflictingPayloadIsBlocked() throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let journal = ContinuityJournal(directory: directory)
        let message = SendMessageRequest(text: "one", localId: "key", scheduledAt: 100, deliveryMode: .queue)
        try journal.record(sessionId: "source", message: message, createdAt: 1)
        #expect(throws: ContinuityJournal.Failure.self) {
            try journal.record(sessionId: "other", message: .init(text: "two", localId: "key"), createdAt: 2)
        }
        try journal.transfer(id: "key", from: "source", to: "target")
        try journal.settle(sessionId: "source", id: "key")
        let restored = ContinuityJournal(directory: directory)
        #expect(restored.sends.first?.message == message)
        #expect(restored.sends.first?.sessionId == "target")
        #expect(ContinuityJournal(directory: directory.appendingPathComponent("other-account")).sends.isEmpty)
    }
}
