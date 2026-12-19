import Foundation
import BerryProtocol

/// Hub-provided reopen failure text (the Android `formatReopenError` port):
/// a `{error, missing?}` body becomes `"<error> (missing: a, b)"`. Nil when
/// the failure carries no hub message, so the caller shows its own
/// localized fallback.
public func formatReopenError(_ error: any Error) -> String? {
    guard let message = hubErrorMessage(error),
          let body = (error as? APIError)?.body,
          let value = try? BerryJSON.decoder.decode(JSONValue.self, from: Data(body.utf8)),
          case .object(let object) = value else {
        return nil
    }
    var missing: [String] = []
    if case .array(let items)? = object["missing"] {
        missing = items.compactMap { item in
            if case .string(let field) = item { return field }
            return nil
        }
    }
    return missing.isEmpty ? message : "\(message) (missing: \(missing.joined(separator: ", ")))"
}

/// The hub's `{error}` text, or nil when the failure carries none.
public func hubErrorMessage(_ error: any Error) -> String? {
    guard let body = (error as? APIError)?.body,
          let value = try? BerryJSON.decoder.decode(JSONValue.self, from: Data(body.utf8)),
          case .object(let object) = value,
          case .string(let message)? = object["error"],
          !message.isEmpty else {
        return nil
    }
    return message
}

/// Why the hub refused `DELETE /sessions/:id` with 409.
///
/// The two refusals need **opposite** acts, so one sentence for both sends the
/// operator in circles (this client used to answer every 409 with "archive
/// first" — archiving a session blocked by a reporting job changes nothing, and
/// the delete is refused again):
///
/// - ``sessionActive`` (`code: session_active`) — the session is connected
///   again; archive it first.
/// - ``attachedJobLive(job:canClearStale:)`` (`code: attached_job_running`) —
///   a background job is still heartbeating, and `job` names it (the hub omits
///   it only in the race branch that names none). `canClearStale` is the hub's
///   own statement that the row it refused on is already a record — always
///   false for a live row, so a client must not offer a "clear" that erases
///   work.
/// - ``codexResumePending`` (`code: codex_resume_pending`) — the Codex resume
///   fence is unconfirmed; archiving confirms termination before a delete.
/// - ``other(code:)`` — a 409 this build cannot classify; the caller keeps its
///   generic wording and the hub's own sentence. `code` is the hub's *machine*
///   code, or `nil` when it named none (a body with no `code` field, which is
///   what old hubs send) — never the body's `error` sentence.
public enum SessionDeleteConflict: Equatable, Sendable {
    case sessionActive
    case attachedJobLive(job: AttachedJob?, canClearStale: Bool)
    case codexResumePending
    case other(code: String?)

    /// The job key the hub named, when it named one.
    public var jobKey: String? {
        if case .attachedJobLive(let job, _) = self { return job?.key }
        return nil
    }

    /// The job's label — what the refusal is allowed to point at.
    public var jobLabel: String? {
        if case .attachedJobLive(let job, _) = self { return job?.label }
        return nil
    }
}

/// Classifies a failed session delete. Nil when the failure is not a 409 at
/// all (transport errors, 403/404/500 keep their own handling).
///
/// The switch reads ``APIError/machineCode``, never ``APIError/code``: `code`
/// falls back to the hub's `error` *sentence* when the body names no `code`
/// (web `parseErrorCode`), and switching on a sentence is how a refusal gets
/// the words of another. A 409 whose body has no `code` — an old hub, or this
/// one answering `{error}` with no code — is ``SessionDeleteConflict/other(code:)``
/// carrying `nil`: no code was named, so none is guessed. Its sentence still
/// reaches the operator through the caller's generic line.
public func sessionDeleteConflict(_ error: any Error) -> SessionDeleteConflict? {
    guard let apiError = error as? APIError, apiError.status == 409 else { return nil }
    let code = apiError.machineCode
    switch code {
    case "session_active":
        return .sessionActive
    case "attached_job_running":
        let body = hubErrorBody(apiError)
        return .attachedJobLive(
            job: body?.objectValue?["job"].flatMap(attachedJob(from:)),
            canClearStale: body?.objectValue?["canClearStale"]?.boolValue == true
        )
    case "codex_resume_pending":
        return .codexResumePending
    default:
        return .other(code: code)
    }
}

/// True only for the refusal archiving actually answers (`session_active`).
/// A 409 is not one thing: `attached_job_running` means a job is still
/// reporting, and archiving will not move it.
public func isActiveSessionConflict(_ error: any Error) -> Bool {
    sessionDeleteConflict(error) == .sessionActive
}

/// The sentence for a classified refusal. Nil for ``SessionDeleteConflict/other``:
/// the caller then keeps its own "… failed: <hub sentence>" line, which is
/// truthful about a code this build does not know.
///
/// The copy is resolved through the app's `Localizable.xcstrings` (the package
/// has no resources of its own; `String(localized:)` here reads the app's
/// catalog, as the package's other user-facing strings do).
public func sessionDeleteConflictMessage(_ conflict: SessionDeleteConflict) -> String? {
    switch conflict {
    case .sessionActive:
        return String(localized: "Active sessions can't be deleted — archive first")
    case .attachedJobLive(let job, _):
        guard let label = job?.label, !label.isEmpty else {
            return String(localized: "Not deleted: a background job of this session is still reporting. Wait for it to finish, then delete the session again.")
        }
        return String(
            format: String(localized: "“%@” is still reporting. Wait for it to finish before deleting the session; no further archive is needed."),
            label
        )
    case .codexResumePending:
        return String(localized: "Not deleted: Codex resume startup is unconfirmed — archive the session first to confirm termination, then delete it.")
    case .other:
        return nil
    }
}

/// The 409 body as far as it can be read; a malformed one is treated as empty.
private func hubErrorBody(_ error: APIError) -> JSONValue? {
    guard let body = error.body,
          let value = try? BerryJSON.decoder.decode(JSONValue.self, from: Data(body.utf8)),
          value.objectValue != nil else {
        return nil
    }
    return value
}

/// A job row carried in a refusal body, read through the production coders. A
/// row this build cannot parse is treated as unnamed rather than as an error.
private func attachedJob(from value: JSONValue) -> AttachedJob? {
    guard let data = try? BerryJSON.encoder.encode(value) else { return nil }
    return try? BerryJSON.decoder.decode(AttachedJob.self, from: data)
}
