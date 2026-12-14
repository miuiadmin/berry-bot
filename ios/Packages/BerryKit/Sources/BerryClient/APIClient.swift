import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking  // URLSession types live here on Linux
#endif
import BerryProtocol

/// HTTP method of a hub request.
public enum HTTPMethod: String, Sendable {
    case get = "GET"
    case post = "POST"
    case put = "PUT"
    case patch = "PATCH"
    case delete = "DELETE"
}

/// A non-2xx hub response.
///
/// Error bodies are JSON `{error, code?, reasonCode?}`
/// (`docs/api/client-contract/errors.md`). `code` carries the stable machine
/// discriminator when present; per the web reference (`parseErrorCode`), a
/// string `error` is used as a pseudo-code fallback — acceptable for
/// logging, not for logic. `body` keeps the raw text for detail views.
public struct APIError: Error, Equatable, Sendable {
    public let status: Int
    public let code: String?
    public let body: String?
    /// `reasonCode` of the body: set when the hub refuses a model (`code`
    /// `model_unavailable`), naming why — a catalog row's reason code, or
    /// `session-started-before-catalog` / `session-started-locally` for a
    /// session whose agent process cannot be moved to another gateway.
    public let reasonCode: String?
    /// The body's `error` sentence, when it has one.
    public let message: String?

    public init(
        status: Int,
        code: String? = nil,
        body: String? = nil,
        reasonCode: String? = nil,
        message: String? = nil
    ) {
        // A JSON body supplied by hand reads like one from the wire.
        let parsed = body.map { Self.parse(Data($0.utf8)) }
        self.status = status
        // The wire parses `code` out of the body (falling back to the `error`
        // sentence, as legacy hubs answer); a hand-built 409 must not lose the
        // code, or the same refusal would be classified two different ways
        // depending on which initializer a test used.
        self.code = code ?? parsed?.code
        self.body = body
        self.reasonCode = reasonCode ?? parsed?.reasonCode
        self.message = message ?? parsed?.message
    }

    /// Parses a `{error, code?, reasonCode?}` body. Non-JSON bodies yield
    /// `code == nil`.
    public init(status: Int, responseBody: Data) {
        self.status = status
        self.body = responseBody.isEmpty ? nil : String(data: responseBody, encoding: .utf8)
        let parsed = Self.parse(responseBody)
        self.code = parsed.code
        self.reasonCode = parsed.reasonCode
        self.message = parsed.message
    }

    /// The body's `code` field — the hub's machine discriminator, and the only
    /// part of this error a caller may branch on.
    ///
    /// ``code`` cannot answer that question: when a hub names no `code`, it
    /// carries the body's `error` *sentence* instead (the `parseErrorCode`
    /// fallback above). That is the right thing to log and the wrong thing to
    /// switch on — a sentence is prose, and matching prose against a code is how
    /// a refusal gets the words of a different refusal. `nil` here means what it
    /// says: this hub named no code, and the caller's generic path is the honest
    /// one. (Old hubs answer a bare `{error}`; so does today's, in the delete
    /// race — `hub/src/web/routes/sessions.ts` maps a lifecycle conflict to
    /// `c.json({ error: message }, 409)` with no `code`.)
    ///
    /// An error built by hand (no `body`) has nothing but its ``code`` to name,
    /// so that is what it reports.
    public var machineCode: String? {
        guard let body else { return Self.named(code) }
        guard let value = try? BerryJSON.decoder.decode(JSONValue.self, from: Data(body.utf8)),
              let fields = value.objectValue else { return Self.named(code) }
        if case .string(let code)? = fields["code"] { return Self.named(code) }
        // The body has no `code` field, so ``code`` is either an explicit one
        // from a hand-built error or the body's own sentence. A sentence is not
        // a discriminator.
        return code == message ? nil : Self.named(code)
    }

    /// A named code, or nothing: an empty string names no code either.
    private static func named(_ code: String?) -> String? {
        guard let code, !code.isEmpty else { return nil }
        return code
    }

    private static func parse(_ responseBody: Data) -> (code: String?, reasonCode: String?, message: String?) {
        guard let value = try? BerryJSON.decoder.decode(JSONValue.self, from: responseBody),
              case .object(let object) = value else {
            return (nil, nil, nil)
        }
        let error = object["error"].flatMap {
            if case .string(let value) = $0 { return value }
            return nil
        }
        var code: String?
        if case .string(let value)? = object["code"] {
            code = value
        } else if let error {
            code = error
        }
        var reasonCode: String?
        if case .string(let value)? = object["reasonCode"] {
            reasonCode = value
        }
        return (code, reasonCode, error)
    }
}

extension APIError: LocalizedError {
    /// What the user reads. The hub's refusal of a model (`code`
    /// `model_unavailable`) is said in words by its `reasonCode`
    /// (``ModelCatalogText/modelSwitchRefusal(reasonCode:)``) — the package's
    /// English, which the app localizes — rather than by the hub's sentence.
    /// Any other body with an `error` sentence uses that sentence (as the
    /// web and Android do); the rest keep the `HTTP <status> (<code>)` line.
    public var errorDescription: String? {
        if code == "model_unavailable" {
            return ModelCatalogText.modelSwitchRefusal(reasonCode: reasonCode)
        }
        if let message, !message.isEmpty {
            return message
        }
        var description = "HTTP \(status)"
        if let code {
            description += " (\(code))"
        }
        return description
    }
}

/// Typed REST client for one hub.
///
/// Stateless by design: the JWT lives in ``AuthManager`` (which single-flights
/// refreshes), so this class is a `Sendable` bundle of immutable wiring and
/// requests may run concurrently. Endpoint methods live in extensions under
/// `Endpoints/`; feature packages (git/files, scratchlist, voice, usage)
/// add theirs the same way.
///
/// Every authenticated request sends `Authorization: Bearer <JWT>`; on a 401
/// it asks the auth manager for a refreshed token and retries exactly once —
/// a second 401 marks authentication failed (re-pair needed) and surfaces an
/// ``APIError``.
public final class APIClient: Sendable {
    /// Origin of the active hub (from ``HubRegistry``).
    public let baseURL: URL
    public let authManager: AuthManager
    let unified = UnifiedCapabilities()
    let timelineCache = UnifiedTimelineCache()
    public let previews = SessionPreviewCache()
    private let performer: any HTTPPerforming

    public init(
        baseURL: URL,
        authManager: AuthManager,
        performer: any HTTPPerforming = URLSessionHTTPPerformer.shared
    ) {
        self.baseURL = baseURL
        self.authManager = authManager
        self.performer = performer
    }

    // MARK: - Typed request surface

    /// GET-style JSON request without a body.
    public func request<T: Decodable>(
        _ method: HTTPMethod,
        _ path: String,
        query: [URLQueryItem] = [],
        authenticated: Bool = true
    ) async throws -> T {
        let (data, _) = try await send(method, path: path, query: query, authenticated: authenticated)
        return try BerryJSON.decoder.decode(T.self, from: data)
    }

    /// JSON request with a JSON body.
    public func request<T: Decodable, Body: Encodable>(
        _ method: HTTPMethod,
        _ path: String,
        query: [URLQueryItem] = [],
        body: Body,
        authenticated: Bool = true
    ) async throws -> T {
        let bodyData = try BerryJSON.encoder.encode(body)
        let (data, _) = try await send(
            method,
            path: path,
            query: query,
            bodyData: bodyData,
            authenticated: authenticated
        )
        return try BerryJSON.decoder.decode(T.self, from: data)
    }

    /// JSON request with a pre-encoded body (multipart, etc.).
    public func request<T: Decodable>(
        _ method: HTTPMethod,
        _ path: String,
        query: [URLQueryItem] = [],
        rawBody: Data,
        contentType: String
    ) async throws -> T {
        let (data, _) = try await send(
            method,
            path: path,
            query: query,
            bodyData: rawBody,
            contentType: contentType
        )
        return try BerryJSON.decoder.decode(T.self, from: data)
    }

    /// Request whose response body is ignored (`{ok: true}` endpoints).
    public func requestVoid(
        _ method: HTTPMethod,
        _ path: String,
        query: [URLQueryItem] = []
    ) async throws {
        _ = try await send(method, path: path, query: query)
    }

    /// Body-carrying request whose response body is ignored.
    public func requestVoid<Body: Encodable>(
        _ method: HTTPMethod,
        _ path: String,
        query: [URLQueryItem] = [],
        body: Body
    ) async throws {
        let bodyData = try BerryJSON.encoder.encode(body)
        _ = try await send(method, path: path, query: query, bodyData: bodyData)
    }

    /// Raw-bytes GET (generated images, scratchlist attachments). Responses
    /// flow through the session's `URLCache`, so the hub's
    /// `ETag`/`immutable` headers make repeats free.
    public func requestBytes(
        _ path: String,
        query: [URLQueryItem] = []
    ) async throws -> (data: Data, response: HTTPURLResponse) {
        try await send(.get, path: path, query: query)
    }

    // MARK: - Core

    /// One authenticated exchange with the 401 → refresh → retry-once rule
    /// (`docs/api/client-contract/auth.md`). Throws ``APIError`` for non-2xx
    /// statuses and propagates ``AuthError`` when re-auth is impossible.
    ///
    /// `cachePolicy` overrides the session's (see the session list read, which
    /// must not be answered out of `URLCache`'s store).
    ///
    /// `notModifiedIsAnAnswer` lets a `304` through as a status rather than
    /// throwing it: a `304` is the answer a conditional read asked for, not a
    /// failure (RFC 9110 §15.4.5), and it has no body — which is precisely why
    /// the clock it carries rides a header (`HubClock.headerName`). Only the
    /// session list read asks for it, because only that status carries
    /// something this client uses and no body it could decode.
    func send(
        _ method: HTTPMethod,
        path: String,
        query: [URLQueryItem] = [],
        bodyData: Data? = nil,
        contentType: String? = "application/json",
        authenticated: Bool = true,
        cachePolicy: URLRequest.CachePolicy? = nil,
        notModifiedIsAnAnswer: Bool = false,
        retryUnauthorized: Bool = true
    ) async throws -> (Data, HTTPURLResponse) {
        let url = try HubRequestURL.make(baseURL: baseURL, path: path, query: query)
        var request = URLRequest(url: url)
        request.httpMethod = method.rawValue
        if let cachePolicy {
            request.cachePolicy = cachePolicy
        }
        if let bodyData {
            request.httpBody = bodyData
            if let contentType {
                request.setValue(contentType, forHTTPHeaderField: "Content-Type")
            }
        }

        guard authenticated else {
            let (data, response) = try await performer.perform(request)
            try Self.validate(status: response.statusCode, data: data, notModifiedIsAnAnswer: notModifiedIsAnAnswer)
            return (data, response)
        }

        let token = try await authManager.validToken()
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        var (data, response) = try await performer.perform(request)

        if retryUnauthorized && response.statusCode == 401 {
            // Routine JWT expiry: silently re-exchange the stored access
            // token and retry exactly once.
            let refreshed = try await authManager.refreshAfterUnauthorized(failedToken: token)
            request.setValue("Bearer \(refreshed)", forHTTPHeaderField: "Authorization")
            (data, response) = try await performer.perform(request)
            if response.statusCode == 401 {
                // A fresh JWT was refused — the credentials are dead.
                await authManager.markAuthenticationFailed()
                throw APIError(status: 401, responseBody: data)
            }
        }

        try Self.validate(status: response.statusCode, data: data, notModifiedIsAnAnswer: notModifiedIsAnAnswer)
        return (data, response)
    }

    private static func validate(status: Int, data: Data, notModifiedIsAnAnswer: Bool = false) throws {
        if notModifiedIsAnAnswer && status == 304 { return }
        guard (200..<300).contains(status) else {
            throw APIError(status: status, responseBody: data)
        }
    }
}
