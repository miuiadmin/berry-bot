import Foundation
import BerryProtocol
import Testing

/// The list's job verdict (`?jobStates=true`, hub v29.258+): the hub's
/// `attachedJobState` / `attachedJobLiveUntil`, aged on the hub's clock by
/// `SessionSummary.jobState(nowMs:)`, and the rules that keep both keys alive
/// across every rebuild path (web `sessionJobState` / `upsertSessionSummary` /
/// `patchSessionSummary` / `reconcileAttachedJobsFromCache`, 2026-12-11 audit A).
///
/// The four assertions the runnable harness pins end to end
/// (`ios/scripts/session-list-job-states.sh`) are the ones this suite states
/// directly: a full event keeps both keys, a patch keeps both keys, the verdict
/// degrades only past `until`, and a row read exactly at `until` is still live.
@Suite("Session job verdict")
struct SessionJobVerdictTests {
    private let window = AttachedJob.staleAfterMs
    private let heartbeat = 1_700_000_000_000
    private var liveUntil: Int { heartbeat + window }

    private func job(
        status: AttachedJobStatus = .running,
        latestRunningHeartbeatAt: Int? = nil
    ) -> AttachedJob {
        AttachedJob(
            key: "build",
            label: "build the docs",
            status: status,
            runId: "run-1",
            heartbeatAt: heartbeat,
            latestRunningHeartbeatAt: latestRunningHeartbeatAt,
            startedAt: heartbeat - 60_000,
            updatedAt: heartbeat
        )
    }

    private func row(
        state: AttachedJobPrimaryState? = .live,
        until: Int? = nil,
        attachedJob: AttachedJob?? = nil,
        attachedJobUpdatedAt: Int? = 7
    ) -> SessionSummary {
        let resolved = attachedJob ?? .some(job())
        return SessionSummary(
            id: "s1",
            active: false,
            thinking: false,
            activeAt: 0,
            updatedAt: 0,
            metadataVersion: 0,
            agentStateVersion: 0,
            todosUpdatedAt: 0,
            pendingRequestsCount: 0,
            attachedJob: resolved,
            attachedJobUpdatedAt: attachedJobUpdatedAt,
            attachedJobState: state,
            attachedJobLiveUntil: until ?? (state == .live ? liveUntil : nil)
        )
    }

    // MARK: - The one predicate

    /// `AttachedJob.primaryState(nowMs:)` is `attachedJobPrimaryState`: only a
    /// `running` row can be `live` or `stale`, and `live` is the *session*
    /// reading (the newest running heartbeat the projection names).
    @Test func theWordIsDerivedFromTheSharedPredicate() {
        #expect(job().primaryState(nowMs: liveUntil) == .live, "at the window is still a report")
        #expect(job().primaryState(nowMs: liveUntil + 1) == .stale)
        #expect(job().primaryState(nowMs: heartbeat + 1) == .live, "this row is fresh")
        #expect(job(status: .completed).primaryState(nowMs: heartbeat) == .none)
        #expect(job(status: .failed).primaryState(nowMs: heartbeat) == .none)
        // A fresh sibling keeps the session busy even though the projected row
        // stopped reporting.
        #expect(job(latestRunningHeartbeatAt: liveUntil).primaryState(nowMs: liveUntil) == .live)
    }

    // MARK: - Ageing the hub's answer

    /// The hub's answer is aged, never re-derived: `live` holds until the
    /// deadline it sent and the deadline is **exclusive** (`now > until`), the
    /// same boundary `isAttachedJobStale` measures.
    @Test func theDeadlineIsExclusive() {
        #expect(row().jobState(nowMs: liveUntil - 1) == .live)
        #expect(row().jobState(nowMs: liveUntil) == .live, "exactly at the deadline is still a report")
        #expect(row().jobState(nowMs: liveUntil + 1) == .stale)
    }

    /// `stale`/`none` never move by themselves: a heartbeat that stopped does
    /// not start again, and a supervisor that comes back sends a patch that
    /// replaces the projection (and with it this answer).
    @Test func onlyLiveExpires() {
        #expect(row(state: .stale).jobState(nowMs: 0) == .stale)
        #expect(row(state: .stale).jobState(nowMs: liveUntil * 4) == .stale)
        #expect(row(state: AttachedJobPrimaryState.none, attachedJob: .some(nil)).jobState(nowMs: liveUntil) == AttachedJobPrimaryState.none)
        // A `live` with no deadline is an unconditional statement, not a
        // deadline of zero.
        #expect(row(state: .live, until: nil).jobState(nowMs: 0) == .live)
        var noDeadline = row()
        noDeadline.attachedJobLiveUntil = nil
        #expect(noDeadline.jobState(nowMs: 0) == .live)
    }

    /// A row that carries no verdict — an older hub, a snapshot from before the
    /// switch — answers from the same predicate the hub used: a second caller,
    /// never a second opinion.
    @Test func withoutAVerdictTheSharedPredicateAnswers() {
        let legacy = row(state: nil, until: nil)
        #expect(legacy.attachedJobState == nil)
        #expect(legacy.jobState(nowMs: liveUntil) == .live)
        #expect(legacy.jobState(nowMs: liveUntil + 1) == .stale)
        #expect(row(state: nil, until: nil, attachedJob: .some(nil)).jobState(nowMs: 0) == .none)
    }

    /// The two presence answers every surface reads.
    @Test func busyAndClearableAreTheSameVerdict() {
        let live = row()
        #expect(live.hasLiveAttachedJob(nowMs: liveUntil))
        #expect(!live.hasStaleAttachedJob(nowMs: liveUntil))
        #expect(!live.hasLiveAttachedJob(nowMs: liveUntil + 1))
        #expect(live.hasStaleAttachedJob(nowMs: liveUntil + 1))
        let none = row(state: AttachedJobPrimaryState.none, attachedJob: .some(nil))
        #expect(!none.hasLiveAttachedJob(nowMs: liveUntil))
        #expect(!none.hasStaleAttachedJob(nowMs: liveUntil))
    }

    // MARK: - Wire decoding

    /// Both keys are optional on the wire, and an unknown state word degrades to
    /// `.none` instead of failing the whole list.
    @Test func bothKeysDecodeLeniently() throws {
        func decode(_ json: String) throws -> SessionSummary {
            let body = """
                {"id":"s1","active":false,"thinking":false,"activeAt":0,"updatedAt":0,\
                "metadataVersion":0,"agentStateVersion":0,"todosUpdatedAt":0,\
                "pendingRequestsCount":0,"pendingRequestKinds":[],"pendingRequests":[],\
                "backgroundTaskCount":0,"futureScheduledMessageCount":0\(json)}
                """
            return try JSONDecoder().decode(SessionSummary.self, from: Data(body.utf8))
        }

        let opted = try decode(#","attachedJobState":"live","attachedJobLiveUntil":1700000900000"#)
        #expect(opted.attachedJobState == .live)
        #expect(opted.attachedJobLiveUntil == 1_700_000_900_000)

        let nulled = try decode(#","attachedJobState":"stale","attachedJobLiveUntil":null"#)
        #expect(nulled.attachedJobState == .stale)
        #expect(nulled.attachedJobLiveUntil == nil)

        // A request that did not opt in gets exactly the bytes it got before.
        let absent = try decode("")
        #expect(absent.attachedJobState == nil)
        #expect(absent.attachedJobLiveUntil == nil)

        // A newer hub's word must read as "promises nothing", not throw.
        let unknown = try decode(#","attachedJobState":"quiescing","attachedJobLiveUntil":null"#)
        #expect(unknown.attachedJobState == AttachedJobPrimaryState.none)
        #expect(unknown.attachedJobLiveUntil == nil)
    }

    // MARK: - Rebuild paths

    /// Assertion 1: a full `Session` event keeps both keys. A `Session` record
    /// derives no job projection, so the row keeps the one it had — and the
    /// verdict describes *that* projection.
    @Test func aFullSessionEventKeepsBothKeys() throws {
        let current = row()
        let full = try JSONDecoder().decode(Session.self, from: Data("""
            {"id":"s1","namespace":"default","seq":1,"createdAt":1,"active":false,\
            "thinking":false,"thinkingAt":0,"activeAt":10,"updatedAt":10,\
            "metadataVersion":1,"agentStateVersion":1,"todosUpdatedAt":0}
            """.utf8))

        let next = SummaryPatching.upsertSessionSummary(full, existing: current)
        #expect(next.attachedJobState == .live)
        #expect(next.attachedJobLiveUntil == liveUntil)
        #expect(next.attachedJob?.key == "build")
        #expect(next.attachedJobUpdatedAt == 7)
        #expect(next.activeAt == 10, "the event's own fields still apply")

        // A row that never carried a verdict keeps carrying none.
        let fresh = SummaryPatching.upsertSessionSummary(full, existing: nil)
        #expect(fresh.attachedJobState == nil)
        #expect(fresh.attachedJobLiveUntil == nil)
    }

    /// Assertion 2: a patch that leaves the projection alone keeps both keys.
    @Test func aPatchKeepsBothKeys() throws {
        let current = row()
        let patch = try JSONDecoder().decode(SessionPatch.self, from: Data(#"{"thinking":true}"#.utf8))
        let next = SummaryPatching.applySessionSummaryPatch(current, patch)
        #expect(next.thinking)
        #expect(next.attachedJobState == .live)
        #expect(next.attachedJobLiveUntil == liveUntil)
        #expect(!SummaryPatching.isRenderIrrelevantPatch(current: current, next: next))
    }

    /// A patch that *replaces* the projection drops the verdict with it — the
    /// row falls back to the shared predicate until a read answers again
    /// (keeping it would say "not busy" about a job that just started).
    @Test func aReplacedProjectionDropsTheVerdict() throws {
        let current = row()
        let cleared = try JSONDecoder().decode(
            SessionPatch.self,
            from: Data(#"{"attachedJob":{"version":8,"value":null}}"#.utf8)
        )
        let next = SummaryPatching.applySessionSummaryPatch(current, cleared)
        #expect(next.attachedJob == nil)
        #expect(next.attachedJobState == nil)
        #expect(next.attachedJobLiveUntil == nil)
        #expect(next.jobState(nowMs: liveUntil) == .none)

        // A lagged replay (equal version) replaces nothing, so the verdict
        // stays exactly as it was.
        let replay = SessionPatch(attachedJob: VersionedValue(version: 7, value: job()))
        let replayed = SummaryPatching.applySessionSummaryPatch(current, replay)
        #expect(replayed.attachedJobState == .live)
        #expect(replayed.attachedJobLiveUntil == liveUntil)
    }

    /// A refresh reconcile: a newer SSE projection survives the slower read, and
    /// the read's verdict — which describes the projection it replaced — is
    /// dropped with it.
    @Test func reconcileDropsTheVerdictWithTheProjectionItDescribes() {
        let fetched = row()
        var cached = row()
        cached.attachedJobUpdatedAt = 9
        cached.attachedJobState = .stale
        cached.attachedJobLiveUntil = nil

        let next = SummaryPatching.reconcileAttachedJob(fetched, cached: cached)
        #expect(next.attachedJobUpdatedAt == 9, "the fresher projection wins")
        #expect(next.attachedJobState == nil)
        #expect(next.attachedJobLiveUntil == nil)

        // Nothing newer in the cache: the read is the truth, verdict included.
        let same = SummaryPatching.reconcileAttachedJob(fetched, cached: row())
        #expect(same.attachedJobState == .live)
        #expect(same.attachedJobLiveUntil == liveUntil)
        #expect(SummaryPatching.reconcileAttachedJob(fetched, cached: nil).attachedJobState == .live)
    }

    /// A verdict change alone is a render-relevant change: the row's badge and
    /// its "clearable" menu item move with it, without any other field moving.
    @Test func aVerdictChangeIsRenderRelevant() {
        let current = row()
        var flipped = current
        flipped.attachedJobState = .stale
        flipped.attachedJobLiveUntil = nil
        #expect(!SummaryPatching.isRenderIrrelevantPatch(current: current, next: flipped))
        #expect(SummaryPatching.isRenderIrrelevantPatch(current: current, next: current))
    }

    // MARK: - Hub clock

    /// Heartbeat instants belong to the hub: a device three hours off ages the
    /// same row identically, because elapsed time is measured, not compared.
    @Test func theHubClockAgesOnMeasuredTime() {
        var clock = HubClock()
        #expect(clock.sample == nil)
        clock.observe(hubMs: 10_000, order: 1, deviceUptimeMs: 100)
        #expect(clock.now(deviceUptimeMs: 100) == 10_000)
        #expect(clock.now(deviceUptimeMs: 100 + 16 * 60_000) == 10_000 + 16 * 60_000)
    }

    /// A response to an older in-flight request must not overwrite a newer
    /// observation — including a hub whose clock was corrected backwards.
    @Test func anOlderRequestDoesNotOverwriteANewerSample() {
        var clock = HubClock()
        clock.observe(hubMs: 4_000_000, order: 1, deviceUptimeMs: 1)
        let olderRequest = clock.beginSample()
        clock.observe(hubMs: 1_000, order: olderRequest + 1, deviceUptimeMs: 1)
        #expect(clock.now(deviceUptimeMs: 1) == 1_000, "an equal-or-later order wins")
        clock.observe(hubMs: 4_000_100, order: olderRequest, deviceUptimeMs: 1)
        #expect(clock.now(deviceUptimeMs: 1) == 1_000, "the older request is dropped")
    }

    /// Without a sample the device's wall clock is the only answer available for an
    /// age (hubs older than v29.258 send no `serverTime`) — and it is not an answer for
    /// a verdict: `jobClaim` takes the hub's clock, and this device has none.
    @Test func theDeviceClockIsTheDocumentedFallbackForAgesOnly() {
        let clock = HubClock()
        let before = HubClock.wallClockMs
        let now = clock.now()
        #expect(abs(now - before) < 5_000)
        #expect(clock.hubNowMs() == nil, "no sample, no claim")

        var row = SessionSummary(
            id: "s", active: false, thinking: false, activeAt: 0, updatedAt: 0,
            metadataVersion: 0, agentStateVersion: 0, todosUpdatedAt: 0,
            pendingRequestsCount: 0
        )
        row.attachedJob = AttachedJob(key: "k", label: "Import", heartbeatAt: 0, startedAt: 0, updatedAt: 0)
        row.attachedJobState = .live
        row.attachedJobLiveUntil = 1
        #expect(row.jobClaim(now: clock.hubNowMs()) == nil, "the verdict takes no part in rendering")
        #expect(row.jobClaim(now: now) == .stale, "…while the wall clock would have made it a record")
    }

    /// The verdict is a claim about the hub's work, and `jobClaim` is the one entry
    /// point a claiming surface reads: unknown without a clock, and the hub's own
    /// answer aged on it — deadline exclusive — with one.
    @Test func theVerdictIsAClaimThatNeedsTheHubsClock() {
        var row = SessionSummary(
            id: "s", active: false, thinking: false, activeAt: 0, updatedAt: 0,
            metadataVersion: 0, agentStateVersion: 0, todosUpdatedAt: 0,
            pendingRequestsCount: 0
        )
        row.attachedJob = AttachedJob(key: "k", label: "Import", heartbeatAt: 1_000, startedAt: 1_000, updatedAt: 1_000)
        row.attachedJobState = .live
        row.attachedJobLiveUntil = 900_000

        #expect(row.jobClaim(now: nil) == nil, "no clock, no claim — not `none`, not `stale`")
        #expect(row.jobClaim(now: 0) == .live)
        #expect(row.jobClaim(now: 900_000) == .live, "the deadline is exclusive")
        #expect(row.jobClaim(now: 900_001) == .stale)
        // A row whose projection is replaced loses the verdict with it, and a row that
        // never carried one answers from the shared predicate — on a clock it was given.
        // 901_001 − 1_000 = 900_001 > `staleAfterMs`: the shared predicate's own window,
        // which is what a verdict-less row answers from (`jobState(nowMs:)`).
        #expect(row.withoutAttachedJobVerdict().jobClaim(now: 901_001) == .stale)
        #expect(row.withoutAttachedJobVerdict().attachedJobState == nil)
        #expect(row.withoutAttachedJobVerdict().attachedJobLiveUntil == nil)
        #expect(row.withoutAttachedJobVerdict().attachedJob?.key == "k")
    }

    /// The restart counterexample: `uptimeMs` counts from the last boot, so a
    /// sample taken before the device restarted names an uptime it can never
    /// reach again. Ageing it subtracts a large uptime from a small one and
    /// answers a `now()` *behind* the heartbeats already read — a `live` meter
    /// that never expires, and a heartbeat that reads as younger than it is.
    /// A sample from a boot the device has left is dropped; the wall clock
    /// answers until the next `serverTime`.
    @Test func aRestartedDeviceDropsTheOldSampleInsteadOfAgeingIt() {
        var clock = HubClock()
        // The hub and the device agree, one second ago: this is the only
        // arrangement in which an age can be asserted without a clock skew.
        let heartbeat = HubClock.wallClockMs - 1_000
        clock.observe(hubMs: heartbeat, order: 1, deviceUptimeMs: 5_000_000)
        #expect(clock.now(deviceUptimeMs: 5_000_000) == heartbeat)
        #expect(clock.now(deviceUptimeMs: 5_000_000 + 60_000) == heartbeat + 60_000,
                "one boot: the sample still ages on measured time")

        // The device restarts. Uptime is back at the bottom of a new boot.
        let now = clock.now(deviceUptimeMs: 1_000)
        #expect(now - heartbeat >= 0, "a restart must not put the hub clock behind the sample")
        #expect(now - heartbeat < 60_000, "the wall clock answers, not an eon of drift: \(now - heartbeat)ms")
        #expect(abs(now - HubClock.wallClockMs) < 5_000)
        // The wall clock is an *age* answer. A claim on the same clock is no claim
        // (`HubClock.hubNowMs()`), and the cold-start snapshot is exactly this state.
        #expect(clock.hubNowMs(deviceUptimeMs: 1_000) == nil)

        // Any uptime below the sample's is the same evidence — the timeline
        // moved backwards, and it only moves backwards when the boot changed.
        #expect(clock.now(deviceUptimeMs: 4_999_999) - heartbeat >= 0)
    }

    /// A restart is forgotten, not merely ignored: the sample is gone, so the
    /// next response is the standing observation instead of a newer-order
    /// sample sitting beside a dead one.
    @Test func aRestartedDeviceForgetsTheSample() {
        var clock = HubClock()
        clock.observe(hubMs: 1_700_000_000_000, order: 1, deviceUptimeMs: 5_000_000)
        #expect(clock.sample != nil)

        let order = clock.beginSample(deviceUptimeMs: 1_000)
        #expect(clock.sample == nil, "the sample belongs to a boot that is gone")
        #expect(order == 1, "the order counts requests, not observations")

        // A response from this boot is adopted and ages from its own arrival —
        // there is no dead sample left to compare its order against.
        clock.observe(hubMs: 1_700_000_005_000, order: order, deviceUptimeMs: 1_400)
        #expect(clock.now(deviceUptimeMs: 2_400) == 1_700_000_006_000)
    }
}
