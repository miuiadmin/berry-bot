// Runnable harness for the iOS session list's job verdict
// (`?jobStates=true` → `attachedJobState` / `attachedJobLiveUntil`).
//
// `swift test` cannot run in this repo: Command Line Tools ships no
// `swift-testing` module, so the SPM test target (`BerryProtocolTests`) does not
// build here (`xcodebuild` is blocked on an unaccepted Xcode licence). This
// harness therefore compiles the *real* `SessionListModel.swift` above the real
// `BerryClient` module and drives it through the store's real rebuild paths —
// only the HTTP transport is scripted (`ScriptedPerformer`), so no hub, no
// network, no disk snapshot.
//
// A hand-written fake `SessionListStoring` would be able to answer these
// assertions only by re-implementing the very carry rules they are meant to
// pin (that is exactly how the web list lost the verdict on every full event:
// its `upsertSessionSummary` simply did not list the two keys). So the store is
// the production one and the *transport* is the fake.
//
// The four assertions (2026-12-11 audit, A):
//   1. a full `Session` event keeps both keys,
//   2. a `SessionPatch` that does not replace the job projection keeps both,
//   3. the verdict degrades only once the hub's clock passes `attachedJobLiveUntil`,
//   4. a row read exactly at its deadline still reads `live` (the deadline is
//      exclusive — the same `now > until` boundary `isAttachedJobStale` uses);
//   5. with no hub clock sample there is no claim at all (the cold-start case):
//      `jobClaim(now: nil)` is nil, the badge falls back to what the session
//      itself says, and the meter chip — the projection, a fact — stays.
//
// Run: bash ios/scripts/session-list-job-states.sh

import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import BerryClient
import BerryProtocol

// MARK: - Scripted transport

/// Answers every request from a FIFO of stubbed responses, recording what was
/// asked (the same shape `BerryClientTests` uses, reduced to what this harness
/// needs).
actor ScriptedPerformer: HTTPPerforming {
    private var requests: [URLRequest] = []
    private var queue: [(status: Int, body: Data)] = []

    func enqueue(json: String, status: Int = 200) {
        queue.append((status, Data(json.utf8)))
    }

    var recordedRequests: [URLRequest] { requests }

    func perform(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        requests.append(request)
        guard let url = request.url else { throw URLError(.badURL) }
        let stub = queue.isEmpty ? (200, Data("{}".utf8)) : queue.removeFirst()
        guard let response = HTTPURLResponse(
            url: url,
            statusCode: stub.0,
            httpVersion: "HTTP/1.1",
            headerFields: [:]
        ) else {
            throw URLError(.badURL)
        }
        return (stub.1, response)
    }
}

// MARK: - Fixtures

private let hubURLString = "https://hub.test"
private let hubNow = 1_700_000_000_000
/// The deadline the hub sends: the newest running heartbeat plus the 15-minute
/// window. `hubNow` is exactly it, so "at the deadline" and "one millisecond
/// past it" are one integer apart.
private let liveUntil = hubNow
private let heartbeatAt = liveUntil - AttachedJob.staleAfterMs

private let jobJSON = """
    {"key":"build","label":"build the docs","status":"running","runId":"run-1",\
    "heartbeatAt":\(heartbeatAt),"latestRunningHeartbeatAt":\(heartbeatAt),\
    "startedAt":\(heartbeatAt - 60_000),"updatedAt":\(heartbeatAt)}
    """

/// A list row as `?jobStates=true` renders it (hub v29.258+).
private func rowJSON(
    state: String? = "live",
    until: Int? = liveUntil,
    attachedJobUpdatedAt: Int = 7
) -> String {
    var fields = [
        "\"id\":\"s1\"",
        "\"active\":false",
        "\"thinking\":false",
        "\"activeAt\":0",
        "\"updatedAt\":0",
        "\"metadataVersion\":0",
        "\"agentStateVersion\":0",
        "\"todosUpdatedAt\":0",
        "\"pendingRequestsCount\":0",
        "\"pendingRequestKinds\":[]",
        "\"pendingRequests\":[]",
        "\"backgroundTaskCount\":0",
        "\"futureScheduledMessageCount\":0",
        "\"attachedJob\":\(jobJSON)",
        "\"attachedJobUpdatedAt\":\(attachedJobUpdatedAt)",
    ]
    if let state { fields.append("\"attachedJobState\":\"\(state)\"") }
    if let until { fields.append("\"attachedJobLiveUntil\":\(until)") }
    return "{\(fields.joined(separator: ","))}"
}

private func listJSON(rows: [String]) -> String {
    // `serverTime` rides on the envelope, only for `?jobStates=true` callers.
    "{\"sessions\":[\(rows.joined(separator: ","))],\"serverTime\":\(hubNow)}"
}

/// The full `Session` record an SSE `session-updated` carries. A `Session`
/// derives no job projection, so the row has to keep the one it had.
private let fullSessionJSON = """
    {"id":"s1","namespace":"default","seq":1,"createdAt":1,"active":false,\
    "thinking":false,"thinkingAt":0,"activeAt":10,"updatedAt":10,\
    "metadataVersion":1,"agentStateVersion":1,"todosUpdatedAt":0,\
    "metadata":{"path":"/workspace/berry","host":"test-host","flavor":"claude"}}
    """

// MARK: - Fakes for the non-session collaborators

/// Stand-in for the app target's `HubSession` — the only thing
/// `SessionListModel`'s convenience initializer needs from it. The harness
/// builds the model with the designated initializer, so this type is never
/// constructed; it exists so the *real* model file compiles outside the app
/// target (which would drag SwiftUI, the chat pipeline and the SSE router in).
@MainActor
final class HubSession {
    let sessionStore: any SessionListStoring
    let machineStore: any MachineListStoring
    let lastSeenStore: LastSeenStore
    let hubUrl: String
    var localScope: String { "\(hubUrl):fixture-account" }

    init(
        sessionStore: any SessionListStoring,
        machineStore: any MachineListStoring,
        lastSeenStore: LastSeenStore,
        hubUrl: String
    ) {
        self.sessionStore = sessionStore
        self.machineStore = machineStore
        self.lastSeenStore = lastSeenStore
        self.hubUrl = hubUrl
    }
}

@MainActor @Observable
final class FakeMachines: MachineListStoring {
    var machines: [Machine] = []
    func refresh() async throws {}
    func scheduleRefresh() {}
    func applyMachineEvent(machineId: String, data: MachineUpdatedData?) {}
}

// MARK: - Harness

private func makeJWT(exp: Int) -> String {
    func b64(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
    let payload = "{\"uid\":1,\"ns\":\"default\",\"exp\":\(exp)}"
    return "eyJhbGciOiJIUzI1NiJ9.\(b64(Data(payload.utf8))).c2ln"
}

@main
enum SessionListJobStatesHarness {
    static func main() async {
        let result = await run()
        guard result.isEmpty else {
            print("FAIL  session-list-job-states  \(result.count) disagreement(s)")
            for failure in result {
                print("       | \(failure)")
            }
            exit(1)
        }
        print("PASS  session-list-job-states  the iOS list ages the hub's verdict and its keys survive every rebuild path")
        exit(0)
    }

    @MainActor
    private static func run() async -> [String] {
        var failures: [String] = []
        let fixedNow = Date(timeIntervalSince1970: 1_700_000_000)
        let performer = ScriptedPerformer()
        let baseURL = URL(string: hubURLString)!
        let credentials = InMemoryCredentialStore()
        try? credentials.store(HubCredentials(
            hubUrl: hubURLString,
            accessToken: "access-token",
            jwt: makeJWT(exp: 1_700_000_000 + 4 * 3600)
        ))
        let auth = AuthManager(
            baseURL: baseURL,
            credentialStore: credentials,
            performer: performer,
            now: { fixedNow }
        )
        let api = APIClient(baseURL: baseURL, authManager: auth, performer: performer)
        let store = SessionListStore(api: api)
        let model = SessionListModel(
            sessionStore: store,
            machineStore: FakeMachines(),
            lastSeenStore: LastSeenStore(),
            orderPrefs: SessionListOrderPrefs(defaults: nil),
            hubUrl: hubURLString
        )

        // ── 0. The list read asks for the verdict and samples the hub's clock.
        await performer.enqueue(json: listJSON(rows: [rowJSON()]))
        do {
            try await store.refresh()
        } catch {
            return ["refresh failed: \(error)"]
        }
        let requests = await performer.recordedRequests
        let asked = requests.first?.url?.absoluteString ?? "<none>"
        if !asked.contains("jobStates=true") {
            failures.append("the list read did not opt in: \(asked)")
        }
        guard let row = store.sessions.first else {
            return failures + ["the list read produced no row"]
        }
        if row.attachedJobState != .live {
            failures.append("row.attachedJobState is \(String(describing: row.attachedJobState)), the hub said live")
        }
        if row.attachedJobLiveUntil != liveUntil {
            failures.append("row.attachedJobLiveUntil is \(String(describing: row.attachedJobLiveUntil)), the hub said \(liveUntil)")
        }
        if model.hubClock.sample?.hubMs != hubNow {
            failures.append("the hub clock was not sampled from serverTime: \(String(describing: model.hubClock.sample))")
        }

        // ── 3 + 4. The deadline is exclusive: `now > until` degrades, and a
        // row read *at* its deadline is still work in progress.
        if row.jobState(nowMs: liveUntil) != .live {
            failures.append("at the deadline the row is \(row.jobState(nowMs: liveUntil)), the hub said live")
        }
        if row.jobState(nowMs: liveUntil + 1) != .stale {
            failures.append("one millisecond past the deadline the row is \(row.jobState(nowMs: liveUntil + 1)), not stale")
        }
        // …and the consumption points read that same answer.
        if SessionPresence(summary: row, nowMs: liveUntil) != .working {
            failures.append("presence at the deadline is \(SessionPresence(summary: row, nowMs: liveUntil))")
        }
        if SessionPresence(summary: row, nowMs: liveUntil + 1) != .stalled {
            failures.append("presence past the deadline is \(SessionPresence(summary: row, nowMs: liveUntil + 1))")
        }
        if !row.hasLiveAttachedJob(nowMs: liveUntil) || row.hasLiveAttachedJob(nowMs: liveUntil + 1) {
            failures.append("hasLiveAttachedJob disagrees with the verdict at the boundary")
        }
        if !row.hasStaleAttachedJob(nowMs: liveUntil + 1) {
            failures.append("hasStaleAttachedJob is false past the deadline")
        }

        // ── 1. A full `Session` event rebuilds the row; both keys must survive.
        guard let full = try? BerryJSON.decoder.decode(Session.self, from: Data(fullSessionJSON.utf8)) else {
            return failures + ["the full-session fixture did not decode"]
        }
        store.applySessionEvent(.sessionUpdated(namespace: nil, sessionId: "s1", data: .session(full)))
        guard let afterFull = store.sessions.first else {
            return failures + ["the full event dropped the row"]
        }
        if afterFull.attachedJobState != .live {
            failures.append("a full-session event dropped attachedJobState (\(String(describing: afterFull.attachedJobState)))")
        }
        if afterFull.attachedJobLiveUntil != liveUntil {
            failures.append("a full-session event dropped attachedJobLiveUntil (\(String(describing: afterFull.attachedJobLiveUntil)))")
        }
        if afterFull.attachedJob?.key != "build" {
            failures.append("a full-session event dropped the job projection itself")
        }

        // ── 2. A patch that leaves the projection alone keeps both keys.
        // (`thinking` rather than `activeAt`: an `activeAt`-only patch is the
        // CLI keep-alive churn and the store deliberately keeps the previous
        // row, which would prove nothing about the patch path.)
        guard let patch = try? BerryJSON.decoder.decode(SessionPatch.self, from: Data(#"{"thinking":true}"#.utf8)) else {
            return failures + ["the patch fixture did not decode"]
        }
        store.applySessionEvent(.sessionUpdated(namespace: nil, sessionId: "s1", data: .patch(patch)))
        guard let afterPatch = store.sessions.first else {
            return failures + ["the patch dropped the row"]
        }
        if afterPatch.attachedJobState != .live || afterPatch.attachedJobLiveUntil != liveUntil {
            failures.append("a non-job patch dropped the verdict: \(String(describing: afterPatch.attachedJobState))/\(String(describing: afterPatch.attachedJobLiveUntil))")
        }
        if !afterPatch.thinking {
            failures.append("the patch did not apply (thinking is still false)")
        }

        // ── …and a patch that *replaces* the projection drops the verdict with
        // it: the row falls back to the shared predicate until a read answers
        // again (keeping it would say "not busy" about a job that just started).
        guard let jobPatch = try? BerryJSON.decoder.decode(
            SessionPatch.self,
            from: Data(#"{"attachedJob":{"version":8,"value":null}}"#.utf8)
        ) else {
            return failures + ["the job patch fixture did not decode"]
        }
        store.applySessionEvent(.sessionUpdated(namespace: nil, sessionId: "s1", data: .patch(jobPatch)))
        guard let afterJobPatch = store.sessions.first else {
            return failures + ["the job patch dropped the row"]
        }
        if afterJobPatch.attachedJobState != nil || afterJobPatch.attachedJobLiveUntil != nil {
            failures.append("a replaced job projection kept the verdict: \(String(describing: afterJobPatch.attachedJobState))/\(String(describing: afterJobPatch.attachedJobLiveUntil))")
        }
        if afterJobPatch.jobState(nowMs: liveUntil) != .none {
            failures.append("without a projection or a verdict the row is \(afterJobPatch.jobState(nowMs: liveUntil)), not none")
        }

        // ── 5. A row that carries no verdict (an older hub) answers from the
        // shared predicate — a second caller, never a second opinion.
        guard var legacy = try? BerryJSON.decoder.decode(
            SessionSummary.self,
            from: Data(rowJSON(state: nil, until: nil).utf8)
        ) else {
            return failures + ["the legacy fixture did not decode"]
        }
        if legacy.jobState(nowMs: liveUntil) != .live {
            failures.append("a row without a verdict is \(legacy.jobState(nowMs: liveUntil)) at the deadline, not live")
        }
        if legacy.jobState(nowMs: liveUntil + 1) != .stale {
            failures.append("a row without a verdict is \(legacy.jobState(nowMs: liveUntil + 1)) past the deadline, not stale")
        }
        // An unknown verdict word must degrade, not throw: the list cannot fail
        // to decode because a newer hub named a state this build cannot read.
        legacy.attachedJobState = AttachedJobPrimaryState.none
        legacy.attachedJobLiveUntil = nil
        if legacy.jobState(nowMs: liveUntil) != .none {
            failures.append("an unknown verdict did not degrade to none")
        }
        if let decoded = try? BerryJSON.decoder.decode(
            SessionSummary.self,
            from: Data(rowJSON(state: "quiescing", until: nil).utf8)
        ), decoded.attachedJobState != AttachedJobPrimaryState.none {
            failures.append("an unknown wire state decoded as \(String(describing: decoded.attachedJobState)), not none")
        }

        // ── 6. No hub sample, no claim (2026-12-12, cold start). The snapshot
        // restores rows without the sample that aged them, so the restore path has
        // no clock but the device's — and a claim made on that is worse than none
        // (`HubClock.hubNowMs()`).
        guard var restored = try? BerryJSON.decoder.decode(
            SessionSummary.self,
            from: Data(rowJSON().utf8)
        ) else {
            return failures + ["the restored-row fixture did not decode"]
        }
        if restored.jobClaim(now: nil) != nil {
            failures.append("jobClaim(now: nil) answered \(String(describing: restored.jobClaim(now: nil))) — a claim needs a hub clock")
        }
        // The row's meter is a record in every local reading: its deadline is now and
        // the agent is gone. Locally aged, the badge would say "Job not reporting".
        restored.active = false
        restored.thinking = false
        if SessionPresence(summary: restored, nowMs: nil) == .stalled {
            failures.append("with no hub sample the badge still claims \"Job not reporting\"")
        }
        if SessionPresence(summary: restored, nowMs: nil) == .working {
            failures.append("with no hub sample the badge treats the meter as work")
        }
        if SessionPresence(summary: restored, nowMs: nil) != .stopped {
            failures.append("without a clock the badge is \(SessionPresence(summary: restored, nowMs: nil)), not the session's own state")
        }
        if restored.runningAttachedJob == nil {
            failures.append("the meter chip went with the clock: it is the projection, not a claim")
        }
        // An agent that is connected keeps its own mark — unknown never outranks it.
        restored.active = true
        if SessionPresence(summary: restored, nowMs: nil) != .waiting {
            failures.append("a connected row with no hub sample is \(SessionPresence(summary: restored, nowMs: nil)), not waiting")
        }
        // And the same row *with* a sample is claimed on as before: the rule only
        // takes the claim away when there is no clock, it does not weaken it.
        if SessionPresence(summary: restored, nowMs: liveUntil) != .working {
            failures.append("with a hub sample the live meter is \(SessionPresence(summary: restored, nowMs: liveUntil)), not working")
        }

        return failures
    }
}
