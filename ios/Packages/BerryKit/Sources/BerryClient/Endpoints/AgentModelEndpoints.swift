import Foundation
import BerryProtocol

/// Model catalogs of the dynamically discovered agents (RPC-wrapped — check
/// `success`). Claude and Codex keep their own endpoints.
extension APIClient {
    /// `GET /api/machines/:id/<flavor>-models`. Directory-scoped flavors
    /// (copilot, grok, kimi, opencode) require `cwd`.
    public func machineAgentModels(
        machineId: String,
        flavor: AgentFlavor,
        cwd: String? = nil
    ) async throws -> AgentModelsResponse {
        try await catalog(id: machineId, machine: true, flavor: flavor.rawValue, cwd: cwd)
    }

    /// `GET /api/machines/:id/opencode-model-variants?cwd=`.
    public func machineOpencodeModelVariants(
        machineId: String,
        cwd: String
    ) async throws -> OpencodeModelVariantsResponse {
        try await catalog(id: machineId, machine: true, flavor: "opencode", section: "variants", cwd: cwd)
    }

    /// `GET /api/sessions/:id/<flavor>-models` (active sessions only).
    public func sessionAgentModels(
        sessionId: String,
        flavor: AgentFlavor
    ) async throws -> AgentModelsResponse {
        try await catalog(id: sessionId, machine: false, flavor: flavor.rawValue)
    }

    /// `GET /api/sessions/:id/{grok,opencode}-reasoning-effort-options`.
    public func sessionReasoningEffortOptions(
        sessionId: String,
        flavor: AgentFlavor
    ) async throws -> ReasoningEffortOptionsResponse {
        try await catalog(id: sessionId, machine: false, flavor: flavor.rawValue, section: "efforts")
    }
}
