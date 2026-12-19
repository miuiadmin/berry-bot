import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking  // URLSession types live here on Linux
#endif
import BerryClient
import BerryProtocol
import Testing

/// `GET /sessions/:id/jobs`, `DELETE /sessions/:id/jobs/:key` and
/// `POST /sessions/:id/jobs/:key/clear-stale` — plus the 409 dispatch a failed
/// `DELETE /sessions/:id` needs: the two refusals want opposite acts, so the
/// `code` decides which sentence is true.
@Suite("Attached job endpoints and delete conflicts")
struct SessionJobEndpointsTests {
    private let jobsJSON = #"""
    {
      "jobs": [
        {"heartbeatAt":1700000000000,"key":"build","label":"build the docs","runId":"run-1","startedAt":1699999000000,"status":"running","updatedAt":1700000000000},
        {"heartbeatAt":1699990000000,"key":"sync","label":"sync assets","startedAt":1699980000000,"status":"completed","updatedAt":1699990000000}
      ],
      "primary": {"heartbeatAt":1700000000000,"key":"build","label":"build the docs","runId":"run-1","startedAt":1699999000000,"status":"running","updatedAt":1700000000000},
      "primaryState": "live"
    }
    """#

    private func bodyString(_ request: URLRequest?) -> String? {
        request?.httpBody.flatMap { String(data: $0, encoding: .utf8) }
    }

    // MARK: - GET /sessions/:id/jobs

    @Test func jobsReadDecodesTheProjectionAndItsState() async throws {
        let harness = try makeHarness(jwt: freshJWT())
        await harness.performer.enqueue(json: jobsJSON)

        let response = try await harness.client.sessionJobs(id: "s 1")

        #expect(response.jobs.map(\.key) == ["build", "sync"])
        #expect(response.primary?.key == "build")
        #expect(response.primaryState == .live)
        #expect(response.jobs.first?.runId == "run-1")
        #expect(response.serverTime == nil, "a hub that predates the field sends none")
        let request = await harness.performer.requests.first
        #expect(request?.url?.absoluteString == "\(testHubURLString)/api/sessions/s%201/jobs")
        #expect(request?.httpMethod == "GET")
    }

    /// An unknown state must not fail the read (or the page that shows it):
    /// it falls back to `none`, the answer that promises nothing.
    @Test func unknownPrimaryStateFallsBackToNone() async throws {
        let harness = try makeHarness(jwt: freshJWT())
        await harness.performer.enqueue(
            json: #"{"jobs":[],"primary":null,"primaryState":"quiescing","serverTime":1700000000000}"#
        )

        let response = try await harness.client.sessionJobs(id: "s1")

        #expect(response.primaryState == .none)
        #expect(response.serverTime == 1_700_000_000_000)
        #expect(response.primary == nil)
        #expect(response.jobs.isEmpty)
    }

    /// A hub that answers the older `{jobs}`-only body still reads.
    @Test func missingPrimaryAndStateReadAsNoneAndServerTimeIsOptional() async throws {
        let harness = try makeHarness(jwt: freshJWT())
        await harness.performer.enqueue(json: #"{"jobs":[]}"#)

        let response = try await harness.client.sessionJobs(id: "s1")

        #expect(response.primaryState == .none)
        #expect(response.primary == nil)
        #expect(response.serverTime == nil)
    }

    // MARK: - DELETE /sessions/:id/jobs/:key

    @Test func deleteJobSendsTheKeyAndEncodesBothQueryFlags() async throws {
        let harness = try makeHarness(jwt: freshJWT())
        await harness.performer.enqueue(json: #"{"ok":true}"#)

        try await harness.client.deleteSessionJob(
            id: "s 1",
            key: "build/x",
            expectedRunId: "run-1",
            confirmLive: true
        )

        let request = await harness.performer.requests.first
        #expect(
            request?.url?.absoluteString
                == "\(testHubURLString)/api/sessions/s%201/jobs/build%2Fx?expectedRunId=run-1&confirm=live"
        )
        #expect(request?.httpMethod == "DELETE")
        #expect(bodyString(request) == nil, "a delete names its record in the path and query only")
    }

    @Test func deleteJobWithoutRunIdOrConfirmationKeepsTheUrlBare() async throws {
        let harness = try makeHarness(jwt: freshJWT())
        await harness.performer.enqueue(json: #"{"ok":true}"#)

        try await harness.client.deleteSessionJob(id: "s1", key: "build", expectedRunId: "")

        let request = await harness.performer.requests.first
        #expect(request?.url?.absoluteString == "\(testHubURLString)/api/sessions/s1/jobs/build")
    }

    // MARK: - POST /sessions/:id/jobs/:key/clear-stale

    @Test func clearStaleSendsTheExactObservation() async throws {
        let harness = try makeHarness(jwt: freshJWT())
        await harness.performer.enqueue(json: #"{"ok":true}"#)

        try await harness.client.clearStaleSessionJob(
            id: "s1",
            key: "build",
            observation: SessionJobObservation(runId: "run-1", startedAt: 1699999000000, heartbeatAt: 1700000000000)
        )

        let request = await harness.performer.requests.first
        #expect(request?.url?.absoluteString == "\(testHubURLString)/api/sessions/s1/jobs/build/clear-stale")
        #expect(request?.httpMethod == "POST")
        #expect(
            bodyString(request)
                == #"{"heartbeatAt":1700000000000,"runId":"run-1","startedAt":1699999000000}"#
        )
    }

    @Test func clearStaleObservationFromARowOmitsAMissingRunId() async throws {
        let harness = try makeHarness(jwt: freshJWT())
        await harness.performer.enqueue(json: #"{"ok":true}"#)
        let job = AttachedJob(
            key: "build", label: "build the docs",
            heartbeatAt: 1700000000000, startedAt: 1699999000000, updatedAt: 1700000000000
        )

        try await harness.client.clearStaleSessionJob(id: "s1", job: job)

        let request = await harness.performer.requests.first
        #expect(
            bodyString(request) == #"{"heartbeatAt":1700000000000,"startedAt":1699999000000}"#,
            "no generation to compare means no runId sent"
        )
    }

    @Test func clearStaleJobChangedIsAnAPIErrorWithItsCode() async throws {
        let harness = try makeHarness(jwt: freshJWT())
        await harness.performer.enqueue(
            status: 409,
            json: #"{"code":"job_changed","error":"Job changed; check its current status."}"#
        )

        let error = await capturedError {
            try await harness.client.clearStaleSessionJob(
                id: "s1",
                key: "build",
                observation: SessionJobObservation(startedAt: 1, heartbeatAt: 2)
            )
        }

        #expect((error as? APIError)?.status == 409)
        #expect((error as? APIError)?.code == "job_changed")
    }

    // MARK: - DELETE /sessions/:id refusals

    private let liveJobJSON = #"""
    {"heartbeatAt":1700000000000,"key":"build","label":"build the docs","runId":"run-1","startedAt":1699999000000,"status":"running","updatedAt":1700000000000}
    """#

    @Test func sessionActiveIsTheOnlyRefusalThatAsksToArchive() throws {
        let error = APIError(
            status: 409,
            body: #"{"code":"session_active","error":"Cannot delete active session. Archive it first."}"#
        )

        #expect(sessionDeleteConflict(error) == .sessionActive)
        #expect(isActiveSessionConflict(error))
        #expect(sessionDeleteConflictMessage(.sessionActive) == "Active sessions can't be deleted — archive first")
    }

    @Test func attachedJobRunningNamesTheJobAndNeverAsksToArchive() throws {
        let error = APIError(
            status: 409,
            body: #"{"canClearStale":false,"code":"attached_job_running","error":"Cannot delete an attached job that is still running.","job":\#(liveJobJSON)}"#
        )

        let conflict = try #require(sessionDeleteConflict(error))
        guard case .attachedJobLive(let job, let canClearStale) = conflict else {
            Issue.record("expected an attached-job refusal")
            return
        }
        #expect(job?.label == "build the docs")
        #expect(job?.key == "build")
        #expect(job?.runId == "run-1")
        #expect(canClearStale == false)
        #expect(!isActiveSessionConflict(error), "archiving answers nothing here")
        let message = try #require(sessionDeleteConflictMessage(conflict))
        #expect(message.contains("build the docs"))
        #expect(message != "Active sessions can't be deleted — archive first")
    }

    /// The race branch answers `attached_job_running` with no job row at all.
    @Test func attachedJobRunningWithoutAJobKeepsTheGenericSentence() throws {
        let error = APIError(status: 409, body: #"{"code":"attached_job_running","error":"attached job"}"#)

        let conflict = try #require(sessionDeleteConflict(error))
        #expect(conflict.jobKey == nil)
        #expect(conflict.jobLabel == nil)
        #expect(
            sessionDeleteConflictMessage(conflict)
                == "Not deleted: a background job of this session is still reporting. Wait for it to finish, then delete the session again."
        )
    }

    /// A 409 this build can read by code asks for the right act instead of
    /// falling through to the unlocalized generic line.
    @Test func codexResumePendingIsClassifiedWithItsOwnGuidance() throws {
        let error = APIError(
            status: 409,
            body: #"{"code":"codex_resume_pending","error":"Codex resume startup is unconfirmed; archive to confirm termination before deleting."}"#
        )

        let conflict = try #require(sessionDeleteConflict(error))
        #expect(conflict == .codexResumePending)
        #expect(!isActiveSessionConflict(error), "an unconfirmed resume fence is not an active session")
        let message = try #require(sessionDeleteConflictMessage(conflict))
        #expect(message.contains("Codex resume startup is unconfirmed"))
        #expect(message != "Active sessions can't be deleted — archive first")
    }

    /// An unknown code keeps the caller's generic line (which carries the hub's
    /// own sentence) rather than a confident wrong instruction.
    @Test func unknownConflictCodeHasNoSentence() throws {
        let error = APIError(status: 409, body: #"{"code":"something_new","error":"Hub said no"}"#)

        let conflict = try #require(sessionDeleteConflict(error))
        #expect(conflict == .other(code: "something_new"))
        #expect(sessionDeleteConflictMessage(conflict) == nil)
        #expect(!isActiveSessionConflict(error))
    }

    /// A 409 whose body carries no `code` is not classifiable either: legacy
    /// hubs are not guessed at. Old hubs answer `{"error": …}`; so does today's
    /// hub in the delete race (`hub/src/web/routes/sessions.ts` builds
    /// `{ error: message }` with no code), so this is a live shape, not a relic.
    @Test func codelessConflictIsNotClassifiedAsSessionActive() throws {
        let error = APIError(status: 409, body: #"{"error":"Cannot delete active session. Archive it first."}"#)

        #expect(sessionDeleteConflict(error) == .other(code: nil))
        #expect(!isActiveSessionConflict(error))
        // The bare sentence is still what the operator reads, through the
        // caller's generic line — "unclassified" is not "unexplained".
        #expect(error.message == "Cannot delete active session. Archive it first.")
        #expect(sessionDeleteConflictMessage(.other(code: nil)) == nil)
    }

    /// The classification reads the body's `code` field, never `code`'s
    /// pseudo-code fallback. A body whose *sentence* reads like one of our codes
    /// has named no code, and `code` carrying that sentence is exactly why the
    /// switch must not read it (web `parseErrorCode`: "fine for logging, never
    /// for logic"). Each line below is the other side of that fence.
    @Test func aSentenceThatReadsLikeACodeIsNotACode() throws {
        let sentence = APIError(status: 409, body: #"{"error":"session_active"}"#)
        #expect(sentence.code == "session_active", "the fallback still fills `code` — for logging")
        #expect(sentence.machineCode == nil, "…but no code was named")
        #expect(sessionDeleteConflict(sentence) == .other(code: nil))
        #expect(!isActiveSessionConflict(sentence), "prose must not pick the act")

        let attached = APIError(status: 409, body: #"{"error":"attached_job_running"}"#)
        #expect(sessionDeleteConflict(attached) == .other(code: nil), "no job row to name anyway")

        // Controls: a named code is still classified, from the wire and from a
        // hand-built error that never had a body.
        #expect(sessionDeleteConflict(APIError(status: 409, body: #"{"code":"session_active"}"#)) == .sessionActive)
        #expect(sessionDeleteConflict(APIError(status: 409, code: "session_active")) == .sessionActive)
        #expect(sessionDeleteConflict(APIError(status: 409, code: "something_new")) == .other(code: "something_new"))
    }

    @Test func nonConflictsAreNotConflicts() throws {
        #expect(sessionDeleteConflict(APIError(status: 500, body: "")) == nil)
        #expect(sessionDeleteConflict(URLError(.notConnectedToInternet)) == nil)
        #expect(!isActiveSessionConflict(URLError(.timedOut)))
    }
}
