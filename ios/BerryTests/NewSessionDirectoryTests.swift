import Foundation
import BerryClient
import BerryProtocol
import XCTest
@testable import Berry

@MainActor
final class NewSessionDirectoryTests: XCTestCase {
    func testLookupChildNotStartedReleasesCreationAndRestoresOriginal() async throws {
        let h = try NewSessionDirectoryHarness()
        defer { h.model.stopDirectoryWork() }
        _ = try await h.restoreIntent()
        await h.http.setLookupResult(#"{"type":"error","message":"Not launched","childStarted":false}"#)
        h.model.checkCreation()
        try await newSessionEventually { !h.model.isSpawning }
        XCTAssertNil(h.model.pendingCreation)
        XCTAssertEqual(h.model.firstText, "original")
        XCTAssertEqual(h.prefs.firstText, "original")
        XCTAssertEqual(h.model.spawnError, "Not launched")
        XCTAssertTrue(h.session.journal.sends.isEmpty)
        let posts = await h.http.spawns
        XCTAssertTrue(posts.isEmpty)
    }

    func testLookupMissingOrPositiveLaunchEvidenceRemainsPending() async throws {
        let h = try NewSessionDirectoryHarness()
        defer { h.model.stopDirectoryWork() }
        let intent = try await h.restoreIntent()
        for json in [#"{"type":"error","message":"timeout"}"#,
                     #"{"type":"error","code":"agent_unavailable"}"#,
                     #"{"type":"error","code":"agent_unavailable","childStarted":true}"#] {
            await h.http.setLookupResult(json)
            h.model.checkCreation()
            try await newSessionEventually { !h.model.isSpawning }
            XCTAssertEqual(h.model.pendingCreation, intent)
            XCTAssertFalse(h.model.canCreate)
            XCTAssertTrue(h.session.journal.sends.isEmpty)
        }
    }

    func testLostFirstReplyRequiresExplicitOpenAndNeverRespawns() async throws {
        var opened: [String] = []
        let h = try NewSessionDirectoryHarness { opened.append($0) }
        defer { h.model.stopDirectoryWork() }
        let intent = try await h.restoreIntent()
        await h.http.loseMessageReply()
        h.model.checkCreation()
        try await newSessionEventually { !h.model.isSpawning }
        XCTAssertTrue(opened.isEmpty)
        XCTAssertNil(h.model.pendingCreation)
        XCTAssertFalse(h.model.canCreate)
        XCTAssertEqual(h.model.createdSessionId, "confirmed")
        let first = try XCTUnwrap(h.model.pendingFirst)
        XCTAssertEqual(first.firstRequestId, intent.requestId)
        XCTAssertEqual(first.message.text, intent.firstText)
        XCTAssertFalse(first.unsent)
        XCTAssertNil(first.rejectionStatus)
        h.model.create()
        h.model.checkCreation()
        h.model.openCreatedSession()
        h.model.openCreatedSession()
        XCTAssertEqual(opened, ["confirmed"])
        let messages = await h.http.messages
        XCTAssertEqual(messages, [first.message])
    }

    func testFirstMessageRejectionIsNotCreationFailure() async throws {
        let h = try NewSessionDirectoryHarness { _ in XCTFail("Unexpected navigation") }
        defer { h.model.stopDirectoryWork() }
        let intent = try await h.restoreIntent()
        await h.http.rejectMessage()
        h.model.checkCreation()
        try await newSessionEventually { !h.model.isSpawning }
        XCTAssertNil(h.model.pendingCreation)
        XCTAssertEqual(h.model.createdSessionId, "confirmed")
        XCTAssertEqual(h.model.pendingFirst?.rejectionStatus, 403)
        XCTAssertEqual(h.model.pendingFirst?.message.text, intent.firstText)
        XCTAssertFalse(h.model.canCreate)
    }

    func testClosedAccountIgnoresLateLookupAndLateFirstReply() async throws {
        for stage in ["lookup", "first"] {
            var opened: [String] = []
            let h = try NewSessionDirectoryHarness { opened.append($0) }
            defer { h.model.stopDirectoryWork() }
            let intent = try await h.restoreIntent()
            await h.http.holdPath(stage)
            h.model.checkCreation()
            try await newSessionEventually { await h.http.waitingPaths.contains(stage) }
            h.session.shutdown()
            await h.http.releasePaths()
            try await newSessionEventually { !h.model.isSpawning }
            h.model.openCreatedSession()
            XCTAssertTrue(opened.isEmpty)
            XCTAssertNil(h.model.createdSessionId)
            let messages = await h.http.messages
            if stage == "lookup" {
                XCTAssertEqual(h.session.journal.creation, intent)
                XCTAssertTrue(messages.isEmpty)
            } else {
                XCTAssertEqual(messages.count, 1)
                XCTAssertEqual(h.session.journal.sends.first?.firstRequestId, intent.requestId)
            }
        }
    }

    func testLostSpawnReplyQueriesOriginalKeyAndSendsOnlyToConfirmedSession() async throws {
        let harness = try NewSessionDirectoryHarness()
        defer { harness.model.stopDirectoryWork() }
        await harness.http.loseSpawnReply()
        await harness.model.start()
        harness.model.setDirectory("/repo")
        harness.model.firstText = "hello"
        try await newSessionEventually { harness.model.canCreate }
        harness.model.create()
        try await newSessionEventually { !harness.model.isSpawning }
        let spawns = await harness.http.spawns
        let lookups = await harness.http.lookups
        let messages = await harness.http.messages
        XCTAssertEqual(spawns.count, 1)
        let key = try XCTUnwrap(spawns.first?.requestId)
        XCTAssertEqual(lookups, ["/api/machines/m1/spawn/\(key.uuidString)"])
        XCTAssertEqual(messages.map(\.text), ["hello"])
        XCTAssertNotEqual(messages.first?.localId, key.uuidString)
        XCTAssertNil(harness.model.pendingCreation)
        XCTAssertTrue(harness.session.journal.sends.isEmpty)
    }

    func testUnavailableLookupKeepsIntentAndNeverRespawns() async throws {
        let harness = try NewSessionDirectoryHarness()
        defer { harness.model.stopDirectoryWork() }
        await harness.http.loseSpawnReply()
        await harness.http.setLookupOffline(true)
        await harness.model.start()
        harness.model.setDirectory("/project")
        harness.model.firstText = "recover"
        try await newSessionEventually { harness.model.canCreate }
        harness.model.create()
        try await newSessionEventually { !harness.model.isSpawning }
        let pending = try XCTUnwrap(harness.model.pendingCreation)
        XCTAssertEqual(pending.firstText, "recover")
        XCTAssertFalse(harness.model.canCreate)
        harness.model.create()
        await harness.http.setLookupOffline(false)
        harness.model.checkCreation()
        harness.model.checkCreation()
        try await newSessionEventually { !harness.model.isSpawning }
        let spawns = await harness.http.spawns
        let lookups = await harness.http.lookups
        let messages = await harness.http.messages
        XCTAssertEqual(spawns.count, 1)
        XCTAssertEqual(lookups, Array(repeating: "/api/machines/m1/spawn/\(pending.requestId.uuidString)", count: 2))
        XCTAssertEqual(messages.map(\.text), ["recover"])
        XCTAssertNil(harness.model.pendingCreation)
    }

    func testClearingDirectorySurvivesRosterRefreshWithoutResettingModel() async throws {
        let harness = try NewSessionDirectoryHarness()
        defer { harness.model.stopDirectoryWork() }
        await harness.model.start()
        harness.model.setModel("opus")
        harness.model.setDirectory("")
        try await harness.session.machineStore.refresh()
        harness.model.machinesChanged()
        XCTAssertEqual(harness.model.form.directory, "")
        XCTAssertEqual(harness.model.form.model, "opus")
        XCTAssertFalse(harness.model.canCreate)
    }

    func testRestoredEmptyDirectoryIsNotReseeded() async throws {
        let harness = try NewSessionDirectoryHarness()
        defer { harness.model.stopDirectoryWork() }
        harness.prefs.writeDraft(NewSessionForm(machineId: "m1", directory: "", model: "opus"))
        await harness.model.start()
        XCTAssertEqual(harness.model.form.directory, "")
        XCTAssertEqual(harness.model.form.model, "opus")
    }

    func testDshLaunchPermissionOffersTheFourBridgeModes() async throws {
        let harness = try NewSessionDirectoryHarness()
        defer { harness.model.stopDirectoryWork() }
        await harness.model.start()
        harness.model.setAgent(.dsh)
        guard case .nativeSelect(let options) = harness.model.permission else {
            return XCTFail("DSH should use the native permission select, got \(harness.model.permission)")
        }
        XCTAssertEqual(options.map(\.mode), [.default, .readOnly, .safeYolo, .yolo])
    }

    func testExplicitPickOfFallbackSurvivesLateRecentDirectoryResponse() async throws {
        let harness = try NewSessionDirectoryHarness()
        defer { harness.model.stopDirectoryWork() }
        harness.prefs.writePrefs(NewSessionPrefsData(lastMachineId: "m1", recentPaths: ["m1": ["/recent"]]))
        await harness.http.holdPath("/recent")
        await harness.model.start()
        try await newSessionEventually { await harness.http.waitingPaths.contains("/recent") }
        // Same text as the automatic fallback: string equality alone is insufficient.
        harness.model.pickRecentPath("/home/m1")
        await harness.http.releasePaths()
        try await newSessionEventually { await harness.http.completedPaths.contains("/recent") }
        XCTAssertEqual(harness.model.form.directory, "/home/m1")
        XCTAssertEqual(harness.prefs.readDraft()?.directory, "/home/m1")
    }

    func testOfflineSelectionRetainsItsPathAndExplicitSwitchUsesTheNewMachineDefault() async throws {
        let harness = try NewSessionDirectoryHarness()
        defer { harness.model.stopDirectoryWork() }
        await harness.model.start()
        harness.model.setDirectory("/project/on/m1")
        harness.session.machineStore.applyMachineEvent(machineId: "m1", data: .removed)
        harness.model.machinesChanged()
        XCTAssertEqual(harness.model.form.machineId, "m1")
        XCTAssertEqual(harness.model.form.directory, "/project/on/m1")
        XCTAssertTrue(harness.model.machineUnavailable)
        XCTAssertFalse(harness.model.canCreate)
        harness.model.create()
        let spawns = await harness.http.spawns
        XCTAssertTrue(spawns.isEmpty)
        harness.model.setMachine("m2")
        XCTAssertEqual(harness.model.form.machineId, "m2")
        XCTAssertEqual(harness.model.form.directory, "/home/m2")
        XCTAssertFalse(harness.model.machineUnavailable)
    }

    func testHomeExpansionIsUsedForChecksSpawnAndRecentPaths() async throws {
        let harness = try NewSessionDirectoryHarness()
        defer { harness.model.stopDirectoryWork() }
        await harness.model.start()
        harness.model.setDirectory("~/project")
        try await newSessionEventually { harness.model.canCreate }
        harness.model.create()
        try await newSessionEventually { !harness.model.isSpawning }
        let spawns = await harness.http.spawns
        XCTAssertEqual(spawns.map(\.directory), ["/home/m1/project"])
        let paths = await harness.http.checkedPaths
        XCTAssertTrue(paths.contains("/home/m1/project"))
        XCTAssertFalse(paths.contains("~/project"))
        XCTAssertEqual(harness.prefs.readPrefs().recentPaths["m1"], ["/home/m1/project"])
        XCTAssertNil(harness.prefs.readDraft())
    }

    func testMissingDirectoryRequiresSecondTapAndWorktreeRemainsBlocked() async throws {
        let harness = try NewSessionDirectoryHarness()
        defer { harness.model.stopDirectoryWork() }
        await harness.model.start()
        harness.model.setDirectory("/missing")
        try await newSessionEventually { harness.model.canCreate }
        harness.model.create()
        try await newSessionEventually { !harness.model.isSpawning }
        XCTAssertTrue(harness.model.confirmCreateDirectory)
        let firstSpawns = await harness.http.spawns
        XCTAssertTrue(firstSpawns.isEmpty)
        harness.model.create()
        try await newSessionEventually { !harness.model.isSpawning }
        let confirmedSpawns = await harness.http.spawns
        XCTAssertEqual(confirmedSpawns.count, 1)

        harness.model.setDirectory("/missing-worktree")
        harness.model.setSessionType(.worktree)
        try await newSessionEventually { !harness.model.directoryInput.isCheckingExistence }
        XCTAssertFalse(harness.model.canCreate)
        harness.model.create()
        let finalSpawns = await harness.http.spawns
        XCTAssertEqual(finalSpawns.count, 1)
    }

    func testMachineGoingOfflineDuringCreatePreflightDoesNotSpawnElsewhere() async throws {
        let harness = try NewSessionDirectoryHarness()
        defer { harness.model.stopDirectoryWork() }
        await harness.model.start()
        harness.model.setDirectory("/project")
        try await newSessionEventually { harness.model.canCreate && !harness.model.directoryInput.isCheckingExistence }
        await harness.http.holdPath("/project")
        harness.model.create()
        try await newSessionEventually { await harness.http.waitingPaths.contains("/project") }
        harness.session.machineStore.applyMachineEvent(machineId: "m1", data: .removed)
        harness.model.machinesChanged()
        await harness.http.releasePaths()
        try await newSessionEventually { !harness.model.isSpawning }
        let spawns = await harness.http.spawns
        XCTAssertTrue(spawns.isEmpty)
        XCTAssertEqual(harness.model.spawnError, NewSessionModel.msgMachineOffline)
        XCTAssertEqual(harness.model.form.machineId, "m1")
    }
}

@MainActor
private func newSessionEventually(_ condition: @MainActor () async -> Bool) async throws {
    let clock = ContinuousClock()
    let deadline = clock.now.advanced(by: .seconds(4))
    while clock.now < deadline {
        if await condition() { return }
        try await Task.sleep(for: .milliseconds(5))
    }
    XCTFail("New-session state did not settle")
    throw URLError(.timedOut)
}

@MainActor
private final class NewSessionDirectoryHarness {
    let http = NewSessionDirectoryHTTP()
    let session: HubSession
    let model: NewSessionModel
    let prefs: NewSessionPrefsStore

    func restoreIntent() async throws -> ContinuityJournal.Creation {
        let intent = try session.journal.begin(machineId: "m1", request: .init(directory: "/repo"), firstText: "original")
        await model.start()
        return intent
    }

    init(onCreated: @escaping @MainActor (String) -> Void = { _ in }) throws {
        let hubUrl = "https://directory-\(UUID().uuidString.lowercased()).test"
        let credentials = InMemoryCredentialStore()
        let payload = Data(#"{"uid":1,"exp":4102444800,"ns":"test"}"#.utf8).base64EncodedString()
        try credentials.store(HubCredentials(hubUrl: hubUrl, accessToken: "test", jwt: "e30.\(payload).test"))
        session = try XCTUnwrap(HubSession(hubUrl: hubUrl, credentialStore: credentials, performer: http))
        let defaults = try XCTUnwrap(UserDefaults(suiteName: UUID().uuidString))
        prefs = NewSessionPrefsStore(hubUrl: session.localScope, defaults: defaults)
        model = NewSessionModel(session: session, defaults: defaults, onCreated: onCreated)
    }
}

private actor NewSessionDirectoryHTTP: HTTPPerforming {
    private var lookupResult = #"{"type":"success","sessionId":"confirmed"}"#
    func setLookupResult(_ result: String) { lookupResult = result }
    private var rejectFirst = false
    func rejectMessage() { rejectFirst = true }
    private var dropMessage = false
    func loseMessageReply() { dropMessage = true }
    private func gate(_ stage: String) async {
        guard heldPaths.contains(stage) else { return }
        waitingPaths.insert(stage)
        await withCheckedContinuation { waiters.append($0) }
    }
    private var lookupOffline = false
    func setLookupOffline(_ offline: Bool) { lookupOffline = offline }
    private var dropSpawn = false
    func loseSpawnReply() { dropSpawn = true }
    private(set) var lookups: [String] = []
    private(set) var messages: [SendMessageRequest] = []
    private(set) var spawns: [SpawnRequest] = []
    private(set) var checkedPaths: [String] = []
    private(set) var completedPaths: [String] = []
    private(set) var waitingPaths: Set<String> = []
    private var heldPaths: Set<String> = []
    private var waiters: [CheckedContinuation<Void, Never>] = []

    func holdPath(_ path: String) { heldPaths.insert(path) }
    func releasePaths() {
        heldPaths = []
        waitingPaths = []
        let pending = waiters
        waiters = []
        for waiter in pending { waiter.resume() }
    }

    func perform(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let url = try XCTUnwrap(request.url)
        let data: Data
        if url.path == "/api/machines" {
            struct Roster: Encodable { let machines: [Machine] }
            let machines = ["m1", "m2"].map { id in
                Machine(
                    id: id, namespace: "test", seq: 1, createdAt: 0, updatedAt: 0, active: true, activeAt: 0,
                    metadata: MachineMetadata(host: id, platform: "linux", happyCliVersion: "test", homeDir: "/home/\(id)"),
                    metadataVersion: 1, runnerStateVersion: 0
                )
            }
            data = try BerryJSON.encoder.encode(Roster(machines: machines))
        } else if url.path.hasSuffix("/agent-availability") {
            data = Data(#"{"agents":[{"agent":"claude","available":true}]}"#.utf8)
        } else if request.httpMethod == "GET", ["/api/machines/m1/claude-models", "/api/machines/m2/claude-models"].contains(url.path) {
            // This directory fixture represents a runner with no additional
            // model presets. Keep the existing local presets and reject any
            // other unexpected route below.
            data = try BerryJSON.encoder.encode(ClaudeModelsResponse(success: true, availableModels: []))
        } else if url.path.hasSuffix("/list-directory") {
            data = Data(#"{"success":true,"entries":[]}"#.utf8)
        } else if url.path.hasSuffix("/paths/exists") {
            struct PathsRequest: Decodable { let paths: [String] }
            let paths = try BerryJSON.decoder.decode(PathsRequest.self, from: XCTUnwrap(request.httpBody)).paths
            checkedPaths += paths
            if paths.contains(where: heldPaths.contains) {
                waitingPaths.formUnion(paths)
                await withCheckedContinuation { waiters.append($0) }
            }
            completedPaths += paths
            data = try BerryJSON.encoder.encode(MachinePathsExistsResponse(
                exists: Dictionary(uniqueKeysWithValues: paths.map { ($0, !$0.hasPrefix("/missing")) })
            ))
        } else if url.path.hasSuffix("/spawn") {
            spawns.append(try BerryJSON.decoder.decode(SpawnRequest.self, from: XCTUnwrap(request.httpBody)))
            if dropSpawn { throw URLError(.timedOut) }
            data = Data(#"{"type":"success","sessionId":"created"}"#.utf8)
        } else if request.httpMethod == "GET", url.path.contains("/spawn/") {
            lookups.append(url.path)
            if lookupOffline { throw URLError(.notConnectedToInternet) }
            await gate("lookup")
            data = Data(lookupResult.utf8)
        } else if request.httpMethod == "POST", url.path == "/api/sessions/confirmed/messages" {
            messages.append(try BerryJSON.decoder.decode(SendMessageRequest.self, from: XCTUnwrap(request.httpBody)))
            await gate("first")
            if dropMessage { throw URLError(.timedOut) }
            if rejectFirst {
                return (Data(#"{"error":"denied"}"#.utf8),
                        try XCTUnwrap(HTTPURLResponse(url: url, statusCode: 403, httpVersion: nil, headerFields: nil)))
            }
            data = Data(#"{"ok":true}"#.utf8)
        } else if request.httpMethod == "GET", url.path == "/api/sessions" {
            data = Data(#"{"sessions":[]}"#.utf8)
        } else {
            XCTFail("Unexpected new-session request: \(url.path)")
            throw URLError(.badURL)
        }
        return (data, try XCTUnwrap(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)))
    }
}
