import Foundation
import HapiProtocol

/// `order` query of `GET /api/sessions`. The default (absent) order is the
/// hub's ranked one (globalPinned → pinned → user-input recency);
/// `updatedAt` explicitly requests pure activity recency.
public enum SessionsListOrder: String, Sendable {
    case updatedAt
}

/// One answer to `GET /api/sessions`: the envelope the rows come in, and the
/// hub clock of *this* answer read from its headers
/// (`HubClock.headerName`) — the only place the clock survives a `304`.
public struct SessionsListAnswer: Sendable {
    /// The envelope, or `nil` for a `304 Not Modified`: the answer has no body,
    /// and the rows the caller already holds are still the hub's truth.
    public let response: SessionsResponse?
    /// Hub epoch ms from `HubClock.headerName`, `nil` when the answer carried
    /// no readable one (a hub older than the header).
    public let headerClockMs: Int?

    public init(response: SessionsResponse?, headerClockMs: Int?) {
        self.response = response
        self.headerClockMs = headerClockMs
    }
}

/// Session list, detail, and lifecycle endpoints
/// (`docs/api/client-contract/rest.md`).
extension APIClient {
    public func updateSessionReadState(id: String, state: SessionReadStateRequest) async throws -> SessionReadStateResponse {
        try await request(.put, "/api/sessions/\(encodePathComponent(id))/read-state", body: state)
    }

    /// `GET /api/sessions`.
    ///
    /// `jobStates` opts into the hub's job verdict (`attachedJobState` /
    /// `attachedJobLiveUntil` on each row, plus the response's `serverTime` —
    /// the clock those deadlines are measured on, hub v29.258+). The switch
    /// exists so a request without it gets byte-for-byte what it got before; a
    /// hub that predates it ignores the unknown query and the rows fall back to
    /// the shared protocol predicate.
    public func listSessions(
        limit: Int? = nil,
        order: SessionsListOrder? = nil,
        jobStates: Bool = false
    ) async throws -> [SessionSummary] {
        try await listSessionsResponse(limit: limit, order: order, jobStates: jobStates).sessions
    }

    /// `GET /api/sessions` with the envelope — the `serverTime` sample the
    /// rows' deadlines are aged against is part of the answer, not of the rows.
    ///
    /// The rows, not the clock: a `304` has no bytes for this signature to
    /// return, so an unconditional read that met one ends as the status error it
    /// is (nothing in this client sends `If-None-Match`, so none does). Callers
    /// that age verdicts want the clock of every answer — including the bodyless
    /// one — and use ``listSessionsAnswer``.
    public func listSessionsResponse(
        limit: Int? = nil,
        order: SessionsListOrder? = nil,
        jobStates: Bool = false
    ) async throws -> SessionsResponse {
        guard let response = try await listSessionsAnswer(limit: limit, order: order, jobStates: jobStates).response else {
            throw APIError(status: 304)
        }
        return response
    }

    /// `GET /api/sessions` with the envelope **and** the clock its headers carry.
    ///
    /// The envelope's `serverTime` is outside the ETag source, so the hub's
    /// answers to this read are conditional and repeat as `304`s — which have no
    /// body. The clock therefore rides `HubClock.headerName` on every answer, and
    /// this is where it is read: ``SessionsListAnswer/headerClockMs`` is the
    /// sample, `serverTime` is the fallback a hub that predates the header still
    /// answers.
    ///
    /// `304` is a status here, not an error (`notModifiedIsAnAnswer`), and the
    /// answer then carries no envelope at all — the rows the caller holds are
    /// still the hub's truth, and only the clock has moved.
    ///
    /// **Why `.reloadIgnoringLocalCacheData`.** The hub serves this read
    /// `Cache-Control: no-cache` with an `ETag`, which is an invitation to
    /// `URLCache` to store the body and revalidate it behind the app's back. On
    /// a revalidation that comes back `304`, the framework rebuilds the stored
    /// `200` and hands it over — with the *stored* headers, so the clock this
    /// read would sample is the one from the last full body, and every verdict
    /// measured on it stays frozen at that instant. That is the bug this header
    /// exists to remove, arriving through the cache instead of the hub. This
    /// policy makes the answer this exchange's own: a `304` reaches the caller
    /// with its own headers instead of being merged into a cached `200`. The
    /// body is fetched on every poll, which is what happens today anyway — no
    /// client sends `If-None-Match` yet, so there is no body to save.
    public func listSessionsAnswer(
        limit: Int? = nil,
        order: SessionsListOrder? = nil,
        jobStates: Bool = false
    ) async throws -> SessionsListAnswer {
        var query: [URLQueryItem] = []
        if let limit {
            query.append(URLQueryItem(name: "limit", value: String(limit)))
        }
        if let order {
            query.append(URLQueryItem(name: "order", value: order.rawValue))
        }
        if jobStates {
            query.append(URLQueryItem(name: "jobStates", value: "true"))
        }
        let (data, response) = try await send(
            .get,
            path: "/api/sessions",
            query: query,
            cachePolicy: .reloadIgnoringLocalCacheData,
            notModifiedIsAnAnswer: true
        )
        let clock = HubClock.clockMs(headerValue: response.value(forHTTPHeaderField: HubClock.headerName))
        guard response.statusCode != 304 else {
            return SessionsListAnswer(response: nil, headerClockMs: clock)
        }
        return SessionsListAnswer(
            response: try HapiJSON.decoder.decode(SessionsResponse.self, from: data),
            headerClockMs: clock
        )
    }

    /// `GET /api/sessions/:id`.
    public func session(id: String) async throws -> Session {
        let response: SessionResponse = try await request(
            .get,
            "/api/sessions/\(encodePathComponent(id))"
        )
        return response.session
    }

    /// `POST /api/sessions/:id/resume`. The returned session id **may differ**
    /// from `id` (fresh spawn superseding the old row) — navigate to it and
    /// migrate composer drafts.
    public func resumeSession(id: String, permissionMode: PermissionMode? = nil) async throws -> String {
        struct ResumeSessionRequest: Encodable {
            let permissionMode: PermissionMode
        }
        let path = "/api/sessions/\(encodePathComponent(id))/resume"
        let response: ResumeSessionResponse
        if let permissionMode {
            response = try await request(.post, path, body: ResumeSessionRequest(permissionMode: permissionMode))
        } else {
            response = try await request(.post, path)
        }
        return response.sessionId
    }

    /// `POST /api/sessions/:id/reopen`. As with resume, follow the returned
    /// session id. Incomplete metadata answers `422 {error, missing[]}`.
    public func reopenSession(id: String) async throws -> ReopenSessionResponse {
        try await request(
            .post,
            "/api/sessions/\(encodePathComponent(id))/reopen",
            body: EmptyRequestBody()
        )
    }

    /// Create a new shared root; only the caller follows the returned ID.
    public func clearConversation(id: String) async throws -> ResumeSessionResponse {
        try await request(.post, "/api/sessions/\(encodePathComponent(id))/clear", body: EmptyRequestBody())
    }

    /// Shared Codex client action, NOT a tool approval. The CLI
    /// validates the proposal, switches to Default and queues implementation.
    /// Never emulate this with separate config/message requests or auto-retry
    /// an unconfirmed result.
    public func implementCodexPlan(sessionId: String, planId: String) async throws {
        struct ImplementPlanRequest: Encodable {
            let planId: String
        }
        try await requestVoid(
            .post,
            "/api/sessions/\(encodePathComponent(sessionId))/codex/plan/implement",
            body: ImplementPlanRequest(planId: planId)
        )
    }

    /// `POST /api/sessions/:id/abort` (active sessions only).
    public func abortSession(id: String) async throws {
        try await requestVoid(
            .post,
            "/api/sessions/\(encodePathComponent(id))/abort",
            body: EmptyRequestBody()
        )
    }

    /// `POST /api/sessions/:id/switch` — hands a terminal-controlled session
    /// over to remote control.
    public func switchSession(id: String) async throws {
        try await requestVoid(
            .post,
            "/api/sessions/\(encodePathComponent(id))/switch",
            body: EmptyRequestBody()
        )
    }

    /// `POST /api/sessions/:id/archive` (409 for a plain inactive session).
    public func archiveSession(id: String) async throws {
        try await requestVoid(
            .post,
            "/api/sessions/\(encodePathComponent(id))/archive",
            body: EmptyRequestBody()
        )
    }

    /// `DELETE /api/sessions/:id` (409 while active — archive first).
    public func deleteSession(id: String) async throws {
        try await requestVoid(.delete, "/api/sessions/\(encodePathComponent(id))")
    }

    /// `PATCH /api/sessions/:id` — rename (1–255 chars).
    public func renameSession(id: String, name: String) async throws {
        struct RenameSessionRequest: Encodable {
            let name: String
        }
        try await requestVoid(
            .patch,
            "/api/sessions/\(encodePathComponent(id))",
            body: RenameSessionRequest(name: name)
        )
    }

    /// `PATCH /api/sessions/:id {translateInput}` — the hub-owned
    /// per-session input-translation toggle (400 when enabling on a hub
    /// without a translation provider).
    public func setSessionTranslateInput(id: String, enabled: Bool) async throws {
        struct TranslateInputRequest: Encodable {
            let translateInput: Bool
        }
        try await requestVoid(
            .patch,
            "/api/sessions/\(encodePathComponent(id))",
            body: TranslateInputRequest(translateInput: enabled)
        )
    }

    /// `PATCH /api/sessions/:id/summary` (1–255 chars).
    public func updateSessionSummary(id: String, text: String) async throws {
        struct UpdateSummaryRequest: Encodable {
            let text: String
        }
        try await requestVoid(
            .patch,
            "/api/sessions/\(encodePathComponent(id))/summary",
            body: UpdateSummaryRequest(text: text)
        )
    }

    /// `PUT /api/sessions/:id/pin`.
    public func setSessionPinMode(id: String, mode: SessionPinMode) async throws {
        struct PinRequest: Encodable {
            let mode: SessionPinMode
        }
        try await requestVoid(
            .put,
            "/api/sessions/\(encodePathComponent(id))/pin",
            body: PinRequest(mode: mode)
        )
    }

    // MARK: - Session catalogs (RPC-wrapped — check `success`)

    /// `GET /api/sessions/:id/slash-commands`.
    public func slashCommands(sessionId: String) async throws -> SlashCommandsResponse {
        try await request(.get, "/api/sessions/\(encodePathComponent(sessionId))/slash-commands")
    }

    /// `GET /api/sessions/:id/skills`.
    public func skills(sessionId: String) async throws -> SkillsResponse {
        try await request(.get, "/api/sessions/\(encodePathComponent(sessionId))/skills")
    }

    /// `GET /api/sessions/:id/codex-models` — the per-session codex model
    /// catalog for the config sheet's model picker (A-M3ab).
    public func sessionCodexModels(sessionId: String) async throws -> CodexModelsResponse {
        try await request(.get, "/api/sessions/\(encodePathComponent(sessionId))/codex-models")
    }
}
