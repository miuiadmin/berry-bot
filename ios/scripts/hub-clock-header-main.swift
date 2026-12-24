// Runnable harness for the hub clock on the wire (`X-Berry-Server-Time`).
//
// `swift test` cannot run in this repo: Command Line Tools ships no
// `swift-testing` module, so the SPM test targets do not build here
// (`xcodebuild` is blocked on an unaccepted Xcode licence). This harness
// compiles the *real* `SessionListStore` above the real `BerryClient` module and
// drives it through `refresh()` — only the HTTP transport is scripted, so no
// hub, no network, no disk snapshot, and the `URLCache` is genuinely absent.
//
// What it pins (the same three rules `HubClockHeaderTests` and
// `SessionListStoreTests` state with `swift test`):
//   1. an answer that carries the header is sampled — including a `304`, which
//      has no body and therefore no `serverTime` (hub v29.265+);
//   2. a header from an older in-flight read does not move the clock backwards;
//   3. an answer with no readable header is not a sample at all;
//   4. a cold start has no sample at all — the snapshot keeps the rows, not the
//      clock — so the row's verdict is *no claim* (`jobClaim(now: nil)`) until an
//      answer carries one, and it is back on the first answer that does
//      (2026-12-12: `HubClock.hubNowMs()`, and the reason a claim needs it);
// and, because a sample taken out of `URLCache`'s own copy of an older answer
// would be just as frozen as one taken from an older body, that the list read
// asks past the cache (`reloadIgnoringLocalCacheData`).
//
// Run: bash ios/scripts/hub-clock-header.sh

import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import BerryClient
import BerryProtocol

// MARK: - Scripted transport

/// Answers every request from a FIFO of stubbed responses, recording what was
/// asked. `holdNextRequest()` parks exactly one exchange until
/// `releaseHeldRequest()`, which is how two overlapping reads are ordered by
/// *start* here without a real network.
actor ScriptedPerformer: HTTPPerforming {
    private var requests: [URLRequest] = []
    private var queue: [(status: Int, body: Data, headers: [String: String])] = []
    private var holdArmed = false
    private var held: CheckedContinuation<Void, Never>?

    func enqueue(json: String, status: Int = 200, headers: [String: String] = [:]) {
        queue.append((status, Data(json.utf8), headers))
    }

    func holdNextRequest() {
        holdArmed = true
    }

    /// Waits until the held exchange has arrived and is parked.
    func waitUntilHeld() async {
        while held == nil {
            try? await Task.sleep(nanoseconds: 1_000_000)
        }
    }

    func releaseHeldRequest() {
        held?.resume()
        held = nil
    }

    var recordedRequests: [URLRequest] { requests }

    func perform(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        requests.append(request)
        // Popped before any hold, so a parked exchange never takes the next
        // call's stub.
        let stub = queue.isEmpty ? (200, Data("{}".utf8), [String: String]()) : queue.removeFirst()
        if holdArmed {
            holdArmed = false
            await withCheckedContinuation { continuation in
                held = continuation
            }
        }
        guard let url = request.url,
              let response = HTTPURLResponse(
                  url: url,
                  statusCode: stub.0,
                  httpVersion: "HTTP/1.1",
                  headerFields: stub.2
              ) else {
            throw URLError(.badURL)
        }
        return (stub.1, response)
    }
}

// MARK: - Fixtures

private let hubURLString = "https://hub.test"
/// The instant a body would carry and the instant a header carries. They differ
/// by a minute so "which one was sampled" is answerable.
private let hubNow = 1_700_000_000_000
private let headerNow = hubNow + 60_000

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

@MainActor
private func makeStore(
    snapshotDirectory: URL? = nil
) -> (performer: ScriptedPerformer, store: SessionListStore) {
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
        now: { Date(timeIntervalSince1970: 1_700_000_000) }
    )
    let api = APIClient(baseURL: baseURL, authManager: auth, performer: performer)
    return (performer, SessionListStore(api: api, snapshotDirectory: snapshotDirectory))
}

/// One list row, and the envelope's own clock (`serverTime`) — present on a
/// `200` from a hub that sends both, absent from every `304`.
private func listJSON(rowIds: [String], serverTime: Int?) -> String {
    let rows = rowIds.map { id in
        """
        {"id":"\(id)","active":false,"thinking":false,"activeAt":0,"updatedAt":0,\
        "metadataVersion":0,"agentStateVersion":0,"todosUpdatedAt":0,\
        "pendingRequestsCount":0,"pendingRequestKinds":[],"pendingRequests":[],\
        "backgroundTaskCount":0,"futureScheduledMessageCount":0}
        """
    }
    let envelope = rows.joined(separator: ",")
    if let serverTime {
        return "{\"sessions\":[\(envelope)],\"serverTime\":\(serverTime)}"
    }
    return "{\"sessions\":[\(envelope)]}"
}

/// A row carrying the hub's verdict beside its meter: what a `?jobStates=true` read
/// sends, and the only shape whose rendering depends on the hub's clock.
private func verdictRowJSON(id: String, liveUntil: Int, heartbeatAt: Int) -> String {
    """
    {"id":"\(id)","active":false,"thinking":false,"activeAt":0,"updatedAt":0,\
    "metadataVersion":0,"agentStateVersion":0,"todosUpdatedAt":0,\
    "pendingRequestsCount":0,"pendingRequestKinds":[],"pendingRequests":[],\
    "backgroundTaskCount":0,"futureScheduledMessageCount":0,\
    "attachedJob":{"key":"import","label":"Import","status":"running",\
    "heartbeatAt":\(heartbeatAt),"startedAt":\(heartbeatAt),"updatedAt":\(heartbeatAt)},\
    "attachedJobUpdatedAt":7,\
    "attachedJobState":"live","attachedJobLiveUntil":\(liveUntil)}
    """
}

// MARK: - Harness

@main
enum HubClockHeaderHarness {
    static func main() async {
        let failures = await run()
        guard failures.isEmpty else {
            print("FAIL  hub-clock-header  \(failures.count) disagreement(s)")
            for failure in failures {
                print("       | \(failure)")
            }
            exit(1)
        }
        print("PASS  hub-clock-header  the list read samples X-Berry-Server-Time (200 and 304), drops an older one, never samples an absent one, and the measured time counts a night of sleep")
        exit(0)
    }

    @MainActor
    private static func run() async -> [String] {
        var failures: [String] = []

        // ── The header itself: digits only, and never a sample of `0`.
        if HubClock.clockMs(headerValue: "\(hubNow)") != hubNow {
            failures.append("clockMs did not read \(hubNow): \(String(describing: HubClock.clockMs(headerValue: "\(hubNow)")))")
        }
        for unreadable in [nil, "", "  ", "soon", "0", "1.5", "-1", "+12", "1e3"] as [String?] {
            if let read = HubClock.clockMs(headerValue: unreadable) {
                failures.append("clockMs read \(read) out of \(unreadable ?? "nil")")
            }
        }

        // ── 1. The list read samples the header, and it wins over the body.
        var (performer, store) = makeStore()
        await performer.enqueue(
            json: listJSON(rowIds: ["s1"], serverTime: hubNow),
            headers: [HubClock.headerName: "\(headerNow)"]
        )
        do {
            try await store.refresh()
        } catch {
            return failures + ["refresh over a 200 with a header failed: \(error)"]
        }
        if store.hubClock.sample?.hubMs != headerNow {
            failures.append("the header was not sampled (sample = \(String(describing: store.hubClock.sample)), header said \(headerNow), body said \(hubNow))")
        }
        let asked = await performer.recordedRequests.first
        if let asked, !(asked.url?.absoluteString.contains("jobStates=true") ?? false) {
            failures.append("the list read did not opt into the verdict: \(asked.url?.absoluteString ?? "<none>")")
        }
        if asked?.cachePolicy != .reloadIgnoringLocalCacheData {
            failures.append("the list read still goes through URLCache (\(String(describing: asked?.cachePolicy))): a revalidated 304 would hand it a stored 200 with the stored clock")
        }

        // ── 2. A 304 is an answer: no body, no error, the rows stay, the clock moves.
        (performer, store) = makeStore()
        await performer.enqueue(json: listJSON(rowIds: ["s1"], serverTime: hubNow))
        do {
            try await store.refresh()
        } catch {
            return failures + ["the seeding refresh failed: \(error)"]
        }
        let rowsBefore = store.sessions.map(\.id)
        let revisionBefore = store.listRevision
        let later = headerNow + 30_000
        await performer.enqueue(json: "", status: 304, headers: [HubClock.headerName: "\(later)"])
        do {
            try await store.refresh()
        } catch {
            failures.append("a 304 was treated as an error: \(error)")
            return failures
        }
        if store.sessions.map(\.id) != rowsBefore {
            failures.append("a 304 replaced the rows with \(store.sessions.map(\.id))")
        }
        if store.listRevision != revisionBefore {
            failures.append("a 304 moved listRevision")
        }
        if store.hubClock.sample?.hubMs != later {
            failures.append("the clock of a 304 was not sampled (sample = \(String(describing: store.hubClock.sample)), the header said \(later))")
        }

        // ── 3. An answer with no readable header is not a sample.
        (performer, store) = makeStore()
        await performer.enqueue(
            json: listJSON(rowIds: ["s1"], serverTime: nil),
            headers: [HubClock.headerName: "soon"]
        )
        do {
            try await store.refresh()
        } catch {
            return failures + ["refresh over an unreadable header failed: \(error)"]
        }
        if store.hubClock.sample != nil {
            failures.append("an unreadable header became a sample: \(String(describing: store.hubClock.sample))")
        }
        if store.sessions.map(\.id) != ["s1"] {
            failures.append("the rows of that answer did not land: \(store.sessions.map(\.id))")
        }

        // ── 4. A slow read that started *first* cannot move the clock back.
        (performer, store) = makeStore()
        await performer.holdNextRequest()
        await performer.enqueue(json: listJSON(rowIds: ["slow"], serverTime: nil), headers: [HubClock.headerName: "\(hubNow)"])
        await performer.enqueue(json: listJSON(rowIds: ["fast"], serverTime: nil), headers: [HubClock.headerName: "\(headerNow)"])
        let slow = Task { try? await store.refresh() }
        await performer.waitUntilHeld()
        let fast = Task { try? await store.refresh() }
        await fast.value
        if store.hubClock.sample?.hubMs != headerNow {
            failures.append("the newer read was not sampled first: \(String(describing: store.hubClock.sample))")
        }
        await performer.releaseHeldRequest()
        await slow.value
        if store.hubClock.sample?.hubMs != headerNow {
            failures.append("an older in-flight read moved the hub clock back to \(String(describing: store.hubClock.sample?.hubMs)), the newer one said \(headerNow)")
        }
        if store.sessions.map(\.id) != ["fast"] {
            failures.append("an older in-flight read replaced the newer rows with \(store.sessions.map(\.id))")
        }

        // ── 5. A cold start: no sample, therefore no claim — and the first answer
        // that carries a clock puts the verdict back, aged on it (`HubClock.hubNowMs`).
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("berry-hub-clock-header-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let liveUntil = hubNow + 900_000
        let heartbeatAt = hubNow - 60_000
        var seeded: SessionListStore
        (performer, seeded) = makeStore(snapshotDirectory: directory)
        await performer.enqueue(
            json: "{\"sessions\":[\(verdictRowJSON(id: "meter", liveUntil: liveUntil, heartbeatAt: heartbeatAt))],\"serverTime\":\(hubNow)}",
            headers: [HubClock.headerName: "\(hubNow)"]
        )
        do {
            try await seeded.refresh()
        } catch {
            return failures + ["the seeding refresh of the cold-start case failed: \(error)"]
        }
        if seeded.sessions.first?.jobClaim(now: seeded.hubClock.hubNowMs()) != .live {
            failures.append("a row read with a sample is not live: \(String(describing: seeded.sessions.first?.attachedJobState))")
        }
        await seeded.flushPersistence()

        var cold: SessionListStore
        (performer, cold) = makeStore(snapshotDirectory: directory)
        if cold.hubClock.hubNowMs() != nil {
            failures.append("a cold start already has a clock sample: \(String(describing: cold.hubClock.hubNowMs()))")
        }
        if cold.sessions.map(\.id) != ["meter"] {
            failures.append("the snapshot did not restore the row: \(cold.sessions.map(\.id))")
        }
        if cold.sessions.first?.attachedJob?.isRunning != true {
            failures.append("the restored row lost its meter: the projection is a fact, not a claim")
        }
        if cold.sessions.first?.attachedJobState != nil {
            failures.append("the snapshot carried the verdict: \(String(describing: cold.sessions.first?.attachedJobState)) — the sample it is aged on never reached the disk")
        }
        if cold.sessions.first?.jobClaim(now: cold.hubClock.hubNowMs()) != nil {
            failures.append("a restored row made a claim with no hub sample")
        }

        // The first answer that carries a clock ends the unknown.
        await performer.enqueue(
            json: "{\"sessions\":[\(verdictRowJSON(id: "meter", liveUntil: liveUntil, heartbeatAt: heartbeatAt))],\"serverTime\":\(hubNow)}",
            headers: [HubClock.headerName: "\(hubNow)"]
        )
        do {
            try await cold.refresh()
        } catch {
            return failures + ["the cold store's first refresh failed: \(error)"]
        }
        guard let sample = cold.hubClock.hubNowMs() else {
            return failures + ["the first answer did not end the unknown: no sample"]
        }
        if cold.sessions.first?.jobClaim(now: sample) != .live {
            failures.append("the verdict did not come back with the first answer: \(String(describing: cold.sessions.first?.attachedJobState))")
        }
        if cold.sessions.first?.jobClaim(now: liveUntil + 1) != .stale {
            failures.append("past the deadline the restored row is \(String(describing: cold.sessions.first?.jobClaim(now: liveUntil + 1))), not stale")
        }
        if cold.sessions.first?.jobClaim(now: nil) != nil {
            failures.append("jobClaim(now: nil) still answers without a clock")
        }

        // ── 6. The measured time is a boot uptime that counts sleep
        // (`mach_continuous_time`), so a night on the lock screen moves `now()`
        // by the whole night and a reboot is the only thing that can move it back.
        failures += sleepAndBootChecks()

        return failures
    }

    /// The three properties `HubClock`'s monotonic source has to have, driven with
    /// an explicit `deviceUptimeMs:` — the reading is a parameter everywhere it is
    /// used, which is how a night of sleep is simulated without sleeping.
    private static func sleepAndBootChecks() -> [String] {
        var failures: [String] = []
        let threeDaysUp = 3 * 24 * 60 * 60 * 1_000
        let night = 8 * 60 * 60 * 1_000
        let hubNow = 1_700_000_000_000

        // (a) One boot only moves forward: every uptime after the sample's ages it,
        // and nothing inside a boot can make `now()` step back.
        var clock = HubClock()
        clock.observe(hubMs: hubNow, order: 1, deviceUptimeMs: threeDaysUp)
        var last = clock.now(deviceUptimeMs: threeDaysUp)
        if last != hubNow {
            failures.append("a sample does not age from its own arrival: \(last) != \(hubNow)")
        }
        for second in 1...60 {
            let uptime = threeDaysUp + second * 1_000
            let now = clock.now(deviceUptimeMs: uptime)
            if now != hubNow + second * 1_000 {
                failures.append("one boot: uptime +\(second)s does not age the sample by \(second)s (\(now))")
                break
            }
            if now < last {
                failures.append("one boot: the clock ran backwards at +\(second)s")
                break
            }
            last = now
        }

        // (b) Eight hours of deep sleep move the clock eight hours — the whole
        // night, not the awake part of it — and sleep is not a restart: the sample
        // survives and keeps answering.
        clock = HubClock()
        clock.observe(hubMs: hubNow, order: 1, deviceUptimeMs: threeDaysUp)
        let morning = clock.now(deviceUptimeMs: threeDaysUp + night)
        if morning != hubNow + night {
            failures.append("eight hours of sleep moved the clock \(morning - hubNow)ms, not \(night)ms")
        }
        if clock.sample == nil {
            failures.append("sleep dropped the sample as if it were a restart")
        }
        if clock.hubNowMs(deviceUptimeMs: threeDaysUp + night) != hubNow + night {
            failures.append("the claim clock does not age through sleep: \(String(describing: clock.hubNowMs(deviceUptimeMs: threeDaysUp + night)))")
        }
        if let claimedNow = clock.hubNowMs(deviceUptimeMs: threeDaysUp + night) {
            // The hub's own verdict, aged on that clock: a meter whose deadline
            // passed while the phone slept is a record by morning, and one whose
            // deadline is still ahead is untouched live work — the sleep moved the
            // clock by the night, nothing more.
            var row = SessionSummary(
                id: "meter", active: false, thinking: false, activeAt: 0, updatedAt: 0,
                metadataVersion: 0, agentStateVersion: 0, todosUpdatedAt: 0,
                pendingRequestsCount: 0
            )
            row.attachedJob = AttachedJob(key: "import", label: "Import", heartbeatAt: hubNow - 60_000, startedAt: hubNow - 60_000, updatedAt: hubNow - 60_000)
            row.attachedJobState = .live
            row.attachedJobLiveUntil = hubNow + 60_000
            if row.jobClaim(now: claimedNow) != .stale {
                failures.append("a meter that died before the phone slept is \(String(describing: row.jobClaim(now: claimedNow))) in the morning, not stale")
            }
            row.attachedJobLiveUntil = hubNow + night + 60_000
            if row.jobClaim(now: claimedNow) != .live {
                failures.append("a meter still ahead of the hub's instant went stale over the sleep: \(String(describing: row.jobClaim(now: claimedNow)))")
            }
        }

        // (c) A reading below the sample's is a boot change, not a night: the
        // sample is never aged, there is no claim, the wall clock answers for ages,
        // and the next request reservation forgets it.
        clock = HubClock()
        clock.observe(hubMs: hubNow, order: 1, deviceUptimeMs: threeDaysUp)
        let afterBoot = clock.now(deviceUptimeMs: 2_000)
        if clock.hubNowMs(deviceUptimeMs: 2_000) != nil {
            failures.append("a claim is still made on a boot that has no sample")
        }
        if abs(afterBoot - HubClock.wallClockMs) >= 5_000 {
            failures.append("after a reboot the wall clock is not the age fallback: \(afterBoot) vs \(HubClock.wallClockMs)")
        }
        let order = clock.beginSample(deviceUptimeMs: 2_000)
        if clock.sample != nil {
            failures.append("a sample from a boot the device left survived the next reservation")
        }
        if order != 1 {
            failures.append("the order counts requests, not observations: \(order)")
        }
        clock.observe(hubMs: hubNow + 1_000, order: order, deviceUptimeMs: 2_500)
        if clock.now(deviceUptimeMs: 3_500) != hubNow + 2_000 {
            failures.append("a sample from this boot does not age from its own arrival: \(clock.now(deviceUptimeMs: 3_500))")
        }

        // The production source itself is a boot uptime (not awake time, not an
        // arbitrary origin): positive, and never decreasing between reads.
        let first = HubClock.uptimeMs
        if first <= 0 {
            failures.append("HubClock.uptimeMs is not a boot uptime: \(first)")
        }
        if HubClock.uptimeMs < first {
            failures.append("HubClock.uptimeMs went backwards between two reads")
        }

        return failures
    }
}
