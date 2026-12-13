import Foundation

/// What a job projection says about the session's work, for clients that
/// would otherwise compute liveness a second time (shared
/// `AttachedJobPrimaryState`, hub v29.252+):
///
/// - `live`  — a running job is still reporting: the session is busy, and the
///             hub answers `409 attached_job_running` to a delete.
/// - `stale` — the projection is a `running` row whose supervisor stopped
///             reporting: a *record* that can be removed (`clear-stale`), not
///             work in progress.
/// - `none`  — there is no running row at all.
///
/// Decoding is lenient by design: a state this build does not know reads as
/// `.none`, the answer that promises nothing, so neither an older nor a newer
/// hub can make a page claim work it cannot name.
public enum AttachedJobPrimaryState: String, Codable, Hashable, Sendable {
    case live
    case stale
    case none

    /// Lenient wire mapping (unknown or missing ⇒ `.none`).
    public init(hubValue: String?) {
        self = hubValue.flatMap(Self.init(rawValue:)) ?? .none
    }

    public init(from decoder: any Decoder) throws {
        self = Self(hubValue: try? decoder.singleValueContainer().decode(String.self))
    }
}

/// `GET /api/sessions/:id/jobs` (hub v29.252+): `jobs` is every attached job,
/// `primary` the one the list projects — possibly a zombie `running` row —
/// and `primaryState` the answer a client should not have to derive
/// (`live|stale|none`). Additive over the older `{jobs}`-only body: a client
/// that reads only `jobs`/`primary` sees what it always saw.
public struct SessionJobsResponse: Decodable, Equatable, Sendable {
    public var jobs: [AttachedJob]
    public var primary: AttachedJob?
    public var primaryState: AttachedJobPrimaryState
    /// The hub's clock at the time of the read (epoch ms), when the hub reports
    /// one. Absent on hubs that predate it, so callers fall back to the device
    /// clock — which a skewed laptop can be minutes off.
    public var serverTime: Int?

    public init(
        jobs: [AttachedJob],
        primary: AttachedJob? = nil,
        primaryState: AttachedJobPrimaryState = .none,
        serverTime: Int? = nil
    ) {
        self.jobs = jobs
        self.primary = primary
        self.primaryState = primaryState
        self.serverTime = serverTime
    }

    private enum CodingKeys: String, CodingKey {
        case jobs
        case primary
        case primaryState
        case serverTime
    }

    /// Every field is read defensively: a list this build cannot parse must not
    /// fail the read (and with it the row the operator is looking at), and an
    /// unknown `primaryState` falls back to `.none` instead of throwing.
    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        jobs = (try? container.decodeIfPresent([AttachedJob].self, forKey: .jobs)) ?? []
        primary = (try? container.decodeIfPresent(AttachedJob.self, forKey: .primary)) ?? nil
        primaryState = AttachedJobPrimaryState(
            hubValue: (try? container.decodeIfPresent(String.self, forKey: .primaryState)) ?? nil
        )
        serverTime = (try? container.decodeIfPresent(Int.self, forKey: .serverTime)) ?? nil
    }
}

/// The exact record `POST /api/sessions/:id/jobs/:key/clear-stale` must still
/// find. The hub compares generation, start and heartbeat and answers
/// `409 job_changed` when any of them moved — so a stale row that started
/// reporting again between the read and the clear is never erased.
public struct SessionJobObservation: Encodable, Equatable, Sendable {
    /// The run generation; omitted when the hub sent none (nothing to compare).
    public var runId: String?
    public var startedAt: Int
    public var heartbeatAt: Int

    public init(runId: String? = nil, startedAt: Int, heartbeatAt: Int) {
        self.runId = runId
        self.startedAt = startedAt
        self.heartbeatAt = heartbeatAt
    }

    public init(job: AttachedJob) {
        self.init(runId: job.runId, startedAt: job.startedAt, heartbeatAt: job.heartbeatAt)
    }
}
