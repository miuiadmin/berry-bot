import Foundation
import BerryProtocol

/// Attached-job (meter) endpoints — `docs/api/client-contract/session-jobs.md`.
///
/// A session's `attachedJob` projection is what the list *renders*; these
/// routes are where its liveness is answered and where a record whose
/// supervisor stopped reporting is removed. The hub owns both decisions: a
/// *live* meter is refused (`409 attached_job_running`) and only a genuinely
/// stale row can be cleared.
extension APIClient {
    /// `GET /api/sessions/:id/jobs` → `{jobs, primary, primaryState}`
    /// (hub v29.252+). `primaryState` is the answer to "is this session busy?";
    /// `primary` is only the row to draw (it may be a zombie).
    public func sessionJobs(id: String) async throws -> SessionJobsResponse {
        try await request(.get, "/api/sessions/\(encodePathComponent(id))/jobs")
    }

    /// `DELETE /api/sessions/:id/jobs/:key`.
    ///
    /// `expectedRunId` fences one generation of a key against another (the hub
    /// answers `409` with no code when the key was reused). It is *not* a
    /// confirmation: erasing a meter that is still reporting takes
    /// `confirmLive` (`?confirm=live`), and the hub writes an audit row for it.
    public func deleteSessionJob(
        id: String,
        key: String,
        expectedRunId: String? = nil,
        confirmLive: Bool = false
    ) async throws {
        var query: [URLQueryItem] = []
        if let expectedRunId, !expectedRunId.isEmpty {
            query.append(URLQueryItem(name: "expectedRunId", value: expectedRunId))
        }
        if confirmLive {
            query.append(URLQueryItem(name: "confirm", value: "live"))
        }
        try await requestVoid(.delete, sessionJobPath(id: id, key: key), query: query)
    }

    /// `POST /api/sessions/:id/jobs/:key/clear-stale` — removes **one record**,
    /// never work: the hub re-checks that the row is still `running`, still
    /// past the stale window, and still the one observed (generation, start,
    /// heartbeat), answering `409 job_changed` otherwise.
    public func clearStaleSessionJob(id: String, key: String, observation: SessionJobObservation) async throws {
        try await requestVoid(
            .post,
            sessionJobPath(id: id, key: key) + "/clear-stale",
            body: observation
        )
    }

    /// The observation of a row as this client last saw it.
    public func clearStaleSessionJob(id: String, job: AttachedJob) async throws {
        try await clearStaleSessionJob(id: id, key: job.key, observation: SessionJobObservation(job: job))
    }

    private func sessionJobPath(id: String, key: String) -> String {
        "/api/sessions/\(encodePathComponent(id))/jobs/\(encodePathComponent(key))"
    }
}
