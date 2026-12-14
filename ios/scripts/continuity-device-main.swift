import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import BerryClient
import BerryProtocol

@main
struct ContinuityDeviceMain {
    static func main() async throws {
        let env = ProcessInfo.processInfo.environment
        guard let core = URL(string: env["BERRY_CORE_URL"] ?? "") else { throw Failure("BERRY_CORE_URL missing") }
        let journalURL = URL(fileURLWithPath: env["BERRY_JOURNAL_DIR"] ?? NSTemporaryDirectory())
        let creds = InMemoryCredentialStore()
        guard let token = env["BERRY_CORE_TOKEN"], !token.isEmpty else { throw Failure("BERRY_CORE_TOKEN missing") }
        try creds.store(HubCredentials(hubUrl: core.absoluteString, accessToken: "fixture", jwt: token))
        let auth = AuthManager(baseURL: core, credentialStore: creds, performer: URLSessionHTTPPerformer.shared)
        let api = APIClient(baseURL: core, authManager: auth, performer: URLSessionHTTPPerformer.shared)
        let phase = env["BERRY_CONTINUITY_PHASE"] ?? "swift"
        if phase == "swift" {
            let journal = ContinuityJournal(directory: journalURL)
            _ = try journal.begin(machineId: "headless", request: SpawnRequest(directory: "/work", agent: .dsh, model: "[\"fixture\",\"model\"]"), firstText: "iOS 首发")
            let preflight = ContinuityJournal(directory: journalURL)
            guard let original = preflight.creation else { throw Failure("creation was not persisted") }
            do {
                _ = try await api.spawnSession(machineId: "headless", original.request)
                throw Failure("spawn unexpectedly acknowledged")
            } catch let error as APIError where error.status == 504 {
                // Core committed the spawn and deliberately dropped the first response.
            }
            let rebuilt = ContinuityJournal(directory: journalURL)
            guard let recovered = rebuilt.creation else { throw Failure("creation missing after client rebuild") }
            let result = try await api.spawnResult(machineId: "headless", requestId: recovered.requestId)
            guard case .success(let id) = result, !id.isEmpty else { throw Failure("spawn lookup did not match requestId") }
            guard let row = try rebuilt.bind(recovered, sessionId: id) else { throw Failure("first message missing") }
            do {
                try await rebuilt.submitFirst(row, api: api)
                throw Failure("first send unexpectedly acknowledged")
            } catch let error as APIError where error.status == 504 {
                // Core committed the first message and deliberately dropped its response.
            }
            let rebuiltAgain = ContinuityJournal(directory: journalURL)
            do { try await rebuiltAgain.submitFirst(row, api: api); throw Failure("claimed send replayed") }
            catch ContinuityJournal.Failure.conflict { }
            print("PASS swift phase requestId=\(recovered.requestId.uuidString) sessionId=\(id) rebuilds=2")
        } else {
            let sessionId = env["BERRY_SESSION_ID"] ?? ""
            let response = try await api.messages(sessionId: sessionId, query: .latest())
            let texts: [String] = response.messages.compactMap {
                guard case .object(let obj) = $0.content,
                      case .object(let content)? = obj["content"],
                      case .string(let text)? = content["text"] else { return nil }
                return text
            }
            guard texts == ["iOS 首发", "Web 追问"] else { throw Failure("Swift GET did not read both messages: \(texts)") }
            print("PASS verify phase messages=2 web-followup=1")
        }
    }
}
private struct Failure: Error, CustomStringConvertible {
    let description: String
    init(_ description: String) { self.description = description }
}
