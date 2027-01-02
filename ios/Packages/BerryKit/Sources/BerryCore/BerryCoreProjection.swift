import Foundation
import BerryProtocol

/// Projection of the Rust core's `/api/v1` JSON shapes (`SessionListPage`,
/// `SessionDto`, `MachineListResponse` / kernel `MachineDto`) into the
/// existing BerryProtocol UI models (`SessionSummary`, `Machine`).
///
/// The Rust core owns the wire format; the old iOS UI models remain the
/// presentation contract. Keeping this projection in `BerryCore` means the
/// app shell never re-derives core semantics: it only maps strongly shaped
/// core JSON to the view structs its SwiftUI cards already render.
public enum BerryCoreProjection {
    private static let decoder = JSONDecoder()

    // MARK: - Sessions

    /// Decode a `SessionListPage` JSON (`{notModified, etag?, data?}`) or a
    /// bare `SessionListResponse` (`{sessions}`) into sorted summary rows.
    public static func sessionSummaries(fromListJSON json: String) throws -> [SessionSummary] {
        let data = Data(json.utf8)
        let root = try decoder.decode(JSONValue.self, from: data)
        let sessionsArray: [JSONValue]
        if let page = root["data"]?["sessions"]?.arrayValue {
            sessionsArray = page
        } else if let bare = root["sessions"]?.arrayValue {
            sessionsArray = bare
        } else if root["notModified"]?.boolValue == true {
            sessionsArray = []
        } else {
            throw BerryCoreError.invalidResponse("SessionListPage.sessions")
        }
        return sortSessionSummaries(sessionsArray.compactMap { sessionSummary(from: $0) })
    }

    /// Project one core `SessionDto` JSON object.
    public static func sessionSummary(from dto: JSONValue) -> SessionSummary? {
        guard let id = dto["id"]?.stringValue, !id.isEmpty else { return nil }
        let metadataRaw = dto["metadata"]
        let metaObject = metadataRaw?.objectValue
        let status = dto["status"]?.stringValue
        let statusSummary = dto["statusSummary"]
        let availabilityState = dto["availability"]?["state"]?.stringValue
        let thinking = dto["thinking"]?.boolValue
            ?? ((dto["activeTurn"]?.objectValue?.isEmpty == false) || (dto["activeTurnStatus"]?.stringValue == "running"))
        let permissions = Int(statusSummary?["permissionsPending"]?.doubleValue ?? 0)
        let questions = Int(statusSummary?["questionsPending"]?.doubleValue ?? 0)
        let pendingCount = permissions + questions
        var pendingKinds: [PendingRequestKind] = []
        if permissions > 0 { pendingKinds.append(.permission) }
        if questions > 0 { pendingKinds.append(.input) }
        let active: Bool
        if status == "archived" {
            active = false
        } else if let availabilityState {
            active = availabilityState == "ready"
        } else {
            let machineAttached = status == "active" && (dto["machineId"]?.stringValue?.isEmpty == false)
            active = thinking || pendingCount > 0 || machineAttached
        }
        let updatedAt = dto["lastEventAt"]?.intValue ?? dto["updatedAt"]?.intValue ?? 0
        let activeTurnStartedAt = dto["activeTurnStartedAt"]?.intValue
        let title = dto["title"]?.stringValue
        let cwd = dto["cwd"]?.stringValue
        let meta = summaryMetadata(
            metaObject: metaObject,
            title: title,
            cwd: cwd,
            machineId: dto["machineId"]?.stringValue,
            agent: dto["agent"]?.stringValue
        )
        let unread = dto["unreadCount"]?.intValue ?? 0
        let lastReadSeq = dto["lastReadSeq"]?.intValue ?? 0
        let readRevision = dto["transcriptSeq"]?.intValue
            ?? dto["lastSeq"]?.intValue
            ?? dto["contentRevision"]?.intValue
            ?? 0
        let readState = SessionReadState(
            readRevision: max(lastReadSeq, max(0, readRevision - unread)),
            manualUnread: dto["manualUnread"]?.boolValue ?? false,
            version: dto["readStateVersion"]?.intValue ?? 0
        )
        let futureScheduled = dto["activeTaskCount"]?.intValue ?? 0
        let background = Int(statusSummary?["backgroundRunning"]?.doubleValue ?? 0)
        let todoProgress: TodoProgress? = {
            let total = Int(statusSummary?["tasksTotal"]?.doubleValue ?? 0)
            let completed = Int(statusSummary?["tasksCompleted"]?.doubleValue ?? 0)
            return total > 0 ? TodoProgress(completed: completed, total: total) : nil
        }()
        return SessionSummary(
            contentRevision: dto["transcriptSeq"]?.intValue ?? dto["lastSeq"]?.intValue,
            readState: readState,
            hasConversationContent: (dto["lastSeq"]?.intValue ?? 0) > 0,
            id: id,
            active: active,
            thinking: thinking,
            activeAt: activeTurnStartedAt ?? updatedAt,
            updatedAt: updatedAt,
            createdAt: dto["createdAt"]?.intValue,
            lastUserMessageAt: dto["lastUserMessageAt"]?.intValue,
            pinned: dto["pinned"]?.boolValue,
            globalPinned: metaObject?["globalPinned"]?.boolValue,
            metadata: meta,
            metadataVersion: updatedAt,
            agentStateVersion: updatedAt,
            todosUpdatedAt: 0,
            todoProgress: todoProgress,
            pendingRequestsCount: pendingCount,
            pendingRequestKinds: pendingKinds,
            pendingRequests: [],
            backgroundTaskCount: background,
            futureScheduledMessageCount: futureScheduled,
            nextScheduledAt: dto["nextTaskRunAt"]?.intValue,
            attachedJob: nil,
            attachedJobUpdatedAt: 0,
            attachedJobState: nil,
            attachedJobLiveUntil: nil,
            model: dto["model"]?.stringValue,
            modelReasoningEffort: metaObject?["modelReasoningEffort"]?.stringValue ?? metaObject?["effort"]?.stringValue,
            effort: metaObject?["effort"]?.stringValue ?? metaObject?["modelReasoningEffort"]?.stringValue
        )
    }

    private static func summaryMetadata(
        metaObject: [String: JSONValue]?,
        title: String?,
        cwd: String?,
        machineId: String?,
        agent: String?
    ) -> SessionSummaryMetadata? {
        guard let metaObject else {
            guard cwd != nil || machineId != nil || agent != nil || title != nil else { return nil }
            return SessionSummaryMetadata(
                name: title,
                path: cwd ?? "",
                machineId: machineId,
                flavor: agent
            )
        }
        let summary: SessionSummaryMetadata.Summary? = {
            if let text = metaObject["summary"]?.stringValue, !text.isEmpty {
                return .init(text: text)
            }
            if let text = metaObject["summary"]?["text"]?.stringValue, !text.isEmpty {
                return .init(text: text)
            }
            return nil
        }()
        let worktree: WorktreeMetadata? = {
            guard let raw = metaObject["worktree"] else { return nil }
            return try? decoder.decode(WorktreeMetadata.self, from: Data(compactJSON(raw).utf8))
        }()
        let summaryText = metaObject["summary"]?.stringValue
            ?? metaObject["summary"]?["text"]?.stringValue
        let path = metaObject["path"]?.stringValue
            ?? cwd
            ?? ""
        let name = title ?? metaObject["name"]?.stringValue ?? summaryText
        return SessionSummaryMetadata(
            name: name,
            promptTitle: metaObject["promptTitle"]?.stringValue,
            path: path,
            machineId: machineId ?? metaObject["machineId"]?.stringValue,
            summary: summary,
            flavor: agent ?? metaObject["flavor"]?.stringValue,
            worktree: worktree,
            agentSessionId: metaObject["agentSessionId"]?.stringValue
                ?? metaObject["claudeSessionId"]?.stringValue
                ?? metaObject["codexSessionId"]?.stringValue,
            lifecycleState: (metaObject["lifecycleState"]?.stringValue)
                ?? (metaObject["archived"]?.boolValue == true ? "archived" : "active"),
            berryMcpUrl: metaObject["berryMcpUrl"]?.stringValue
        )
    }

    // MARK: - Machines

    /// Decode `BerryClientFfi.listMachinesJson()` (`MachineListResponse`
    /// `{machines: [MachineDto]}`) into legacy `Machine` rows + preserve the
    /// W0-11 `MachineV1Dto` fields for cards.
    public static func machines(fromListJSON json: String) throws -> [Machine] {
        let response = try decoder.decode(MachineV1ListResponse.self, from: Data(json.utf8))
        return response.machines.map(machine(from:))
    }

    /// Project one kernel `MachineDto` into the legacy `Machine` row. Health,
    /// A/B slot, drain lease and build survive through metadata/health.
    public static func machine(from dto: MachineV1Dto) -> Machine {
        let updated = dto.updatedAt ?? dto.lastSeenAt ?? 0
        let metadata = MachineMetadata(
            host: dto.metadata?.host ?? dto.name ?? dto.id,
            platform: dto.metadata?.platform ?? dto.runnerBuild?.platform ?? "",
            happyCliVersion: dto.metadata?.happyCliVersion ?? dto.runnerVersion ?? "",
            displayName: dto.metadata?.displayName ?? dto.name,
            homeDir: nil,
            happyHomeDir: nil,
            happyLibDir: nil,
            workspaceRoots: nil,
            capabilities: dto.capabilities?.arrayValue?.compactMap(\.stringValue)
                ?? dto.capabilities?.objectValue?["capabilities"]?.arrayValue?.compactMap(\.stringValue),
            startedCliMtimeMs: nil,
            installedCliMtimeMs: nil,
            supervisedRestart: nil,
            runnerBuild: dto.metadata?.runnerBuild ?? dto.runnerBuild?.version,
            slot: dto.slot ?? dto.metadata?.slot,
            generation: dto.generation ?? dto.metadata?.generation,
            role: dto.role ?? dto.metadata?.role
        )
        let runnerState = RunnerState(
            status: dto.isOnline ? "running" : "stopped",
            pid: nil,
            httpPort: nil,
            startedAt: nil,
            capabilities: nil,
            shutdownRequestedAt: nil,
            shutdownSource: nil,
            lastSpawnError: nil
        )
        return Machine(
            id: dto.id,
            namespace: dto.namespace ?? "default",
            seq: 0,
            createdAt: dto.createdAt ?? updated,
            updatedAt: updated,
            active: dto.isOnline,
            activeAt: dto.lastSeenAt ?? updated,
            metadata: metadata,
            metadataVersion: updated,
            runnerState: runnerState,
            runnerStateVersion: updated,
            health: dto.health,
            draining: dto.draining,
            drainingUntil: dto.drainingUntil
        )
    }
}
