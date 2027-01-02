import Foundation

/// Machine (runner host) metadata written by the CLI.
///
/// Mirrors `MachineMetadataSchema` (`shared/src/schemas.ts`).
public struct MachineMetadata: Codable, Equatable, Sendable {
    public var host: String
    public var platform: String
    public var happyCliVersion: String
    public var displayName: String?
    public var homeDir: String?
    public var happyHomeDir: String?
    public var happyLibDir: String?
    public var workspaceRoots: [String]?
    /// Machine-scoped RPC capability ids this runner registers.
    public var capabilities: [String]?
    public var startedCliMtimeMs: Double?
    public var installedCliMtimeMs: Double?
    public var supervisedRestart: Bool?
    /// Runner build (short hash/version label) reported in metadata (`2.2-W0-10`).
    public var runnerBuild: String?
    /// A/B runtime slot (`a` | `b`, P12).
    public var slot: String?
    /// A/B generation of the runtime slot (P12).
    public var generation: Int?
    /// Runtime role (`active` | `candidate` | `draining`).
    public var role: String?

    public init(
        host: String,
        platform: String,
        happyCliVersion: String,
        displayName: String? = nil,
        homeDir: String? = nil,
        happyHomeDir: String? = nil,
        happyLibDir: String? = nil,
        workspaceRoots: [String]? = nil,
        capabilities: [String]? = nil,
        startedCliMtimeMs: Double? = nil,
        installedCliMtimeMs: Double? = nil,
        supervisedRestart: Bool? = nil,
        runnerBuild: String? = nil,
        slot: String? = nil,
        generation: Int? = nil,
        role: String? = nil
    ) {
        self.host = host
        self.platform = platform
        self.happyCliVersion = happyCliVersion
        self.displayName = displayName
        self.homeDir = homeDir
        self.happyHomeDir = happyHomeDir
        self.happyLibDir = happyLibDir
        self.workspaceRoots = workspaceRoots
        self.capabilities = capabilities
        self.startedCliMtimeMs = startedCliMtimeMs
        self.installedCliMtimeMs = installedCliMtimeMs
        self.supervisedRestart = supervisedRestart
        self.runnerBuild = runnerBuild
        self.slot = slot
        self.generation = generation
        self.role = role
    }
}

/// Runner capability flags inside `RunnerState`.
///
/// `agentConfigs` (unified agent configuration descriptors) is kept
/// wire-verbatim; nothing in v1 consumes its internals.
public struct RunnerCapabilities: Codable, Equatable, Sendable {
    public var piExistingSessionResume: Bool?
    public var agentConfigs: [JSONValue]?

    public init(piExistingSessionResume: Bool? = nil, agentConfigs: [JSONValue]? = nil) {
        self.piExistingSessionResume = piExistingSessionResume
        self.agentConfigs = agentConfigs
    }
}

/// Runner daemon state reported per machine.
///
/// Mirrors `RunnerStateSchema` (`shared/src/schemas.ts`). `status` and
/// `shutdownSource` are open string unions on the wire (`enum | string`), so
/// they stay `String` with known-value helpers; `lastSpawnError` is kept
/// wire-verbatim.
public struct RunnerState: Codable, Equatable, Sendable {
    public var status: String
    public var pid: Int?
    public var httpPort: Int?
    public var startedAt: Int?
    public var capabilities: RunnerCapabilities?
    public var shutdownRequestedAt: Int?
    public var shutdownSource: String?
    public var lastSpawnError: JSONValue?

    public var isRunning: Bool { status == "running" }
    public var isShuttingDown: Bool { status == "shutting-down" }

    public init(
        status: String,
        pid: Int? = nil,
        httpPort: Int? = nil,
        startedAt: Int? = nil,
        capabilities: RunnerCapabilities? = nil,
        shutdownRequestedAt: Int? = nil,
        shutdownSource: String? = nil,
        lastSpawnError: JSONValue? = nil
    ) {
        self.status = status
        self.pid = pid
        self.httpPort = httpPort
        self.startedAt = startedAt
        self.capabilities = capabilities
        self.shutdownRequestedAt = shutdownRequestedAt
        self.shutdownSource = shutdownSource
        self.lastSpawnError = lastSpawnError
    }
}

/// Point-in-time host health sample.
///
/// Mirrors `MachineHealthSchema` (`shared/src/schemas.ts`). zod marks it
/// `.strict()`, but this decoder stays lenient on purpose: health is
/// advisory, and a new hub-side field must not break machine decoding.
public struct MachineHealth: Codable, Equatable, Sendable {
    public var collectedAt: Int
    public var cpuCount: Int?
    public var load1m: Double?
    public var cpuPercent: Double?
    public var memoryPercent: Double?
    public var uptimeSeconds: Double?
    /// Filesystem holding the runner user's home (where uploads land).
    public var diskTotalBytes: Int?
    public var diskUsedBytes: Int?
    public var diskAvailableBytes: Int?

    public init(
        collectedAt: Int,
        cpuCount: Int? = nil,
        load1m: Double? = nil,
        cpuPercent: Double? = nil,
        memoryPercent: Double? = nil,
        uptimeSeconds: Double? = nil,
        diskTotalBytes: Int? = nil,
        diskUsedBytes: Int? = nil,
        diskAvailableBytes: Int? = nil
    ) {
        self.collectedAt = collectedAt
        self.cpuCount = cpuCount
        self.load1m = load1m
        self.cpuPercent = cpuPercent
        self.memoryPercent = memoryPercent
        self.uptimeSeconds = uptimeSeconds
        self.diskTotalBytes = diskTotalBytes
        self.diskUsedBytes = diskUsedBytes
        self.diskAvailableBytes = diskAvailableBytes
    }

    private enum CodingKeys: String, CodingKey {
        case collectedAt
        case cpuCount
        case load1m
        case cpuPercent
        case memoryPercent
        case uptimeSeconds
        case diskTotalBytes
        case diskUsedBytes
        case diskAvailableBytes
    }

    /// Lenient decode: canonical fields win, legacy runner field names
    /// (`capturedAt`, `cpuCores`, `load1`) are accepted, and null optionals
    /// from the kernel DTO never drop an otherwise usable snapshot.
    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let legacy = try decoder.container(keyedBy: LegacyCodingKeys.self)
        collectedAt = try container.decodeIfPresent(Int.self, forKey: .collectedAt)
            ?? legacy.decodeIfPresent(Int.self, forKey: .capturedAt)
            ?? 0
        cpuCount = try container.decodeIfPresent(Int.self, forKey: .cpuCount)
            ?? legacy.decodeIfPresent(Int.self, forKey: .cpuCores)
        load1m = try container.decodeIfPresent(Double.self, forKey: .load1m)
            ?? legacy.decodeIfPresent(Double.self, forKey: .load1)
        cpuPercent = try container.decodeIfPresent(Double.self, forKey: .cpuPercent)
        memoryPercent = try container.decodeIfPresent(Double.self, forKey: .memoryPercent)
        uptimeSeconds = try container.decodeIfPresent(Double.self, forKey: .uptimeSeconds)
        diskTotalBytes = try container.decodeIfPresent(Int.self, forKey: .diskTotalBytes)
        diskUsedBytes = try container.decodeIfPresent(Int.self, forKey: .diskUsedBytes)
        diskAvailableBytes = try container.decodeIfPresent(Int.self, forKey: .diskAvailableBytes)
    }

    private enum LegacyCodingKeys: String, CodingKey {
        case capturedAt
        case cpuCores
        case load1
    }
}

/// One machine row of `GET /api/machines` and full-payload `machine-updated`
/// events.
///
/// Mirrors `MachineSchema` (`shared/src/schemas.ts:492-507`).
public struct Machine: Codable, Equatable, Sendable {
    public var id: String
    public var namespace: String
    public var seq: Int
    public var createdAt: Int
    public var updatedAt: Int
    public var active: Bool
    public var activeAt: Int
    public var metadata: MachineMetadata?
    public var metadataVersion: Int
    public var runnerState: RunnerState?
    public var runnerStateVersion: Int
    public var health: MachineHealth?
    /// Drain lease: a `drain` upgrade currently holds new prompts.
    public var draining: Bool?
    /// Drain lease deadline (hub-clock ms) while `draining` is set.
    public var drainingUntil: Int?

    public init(
        id: String,
        namespace: String,
        seq: Int,
        createdAt: Int,
        updatedAt: Int,
        active: Bool,
        activeAt: Int,
        metadata: MachineMetadata? = nil,
        metadataVersion: Int,
        runnerState: RunnerState? = nil,
        runnerStateVersion: Int,
        health: MachineHealth? = nil,
        draining: Bool? = nil,
        drainingUntil: Int? = nil
    ) {
        self.id = id
        self.namespace = namespace
        self.seq = seq
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.active = active
        self.activeAt = activeAt
        self.metadata = metadata
        self.metadataVersion = metadataVersion
        self.runnerState = runnerState
        self.runnerStateVersion = runnerStateVersion
        self.health = health
        self.draining = draining
        self.drainingUntil = drainingUntil
    }
}

/// A flat `machine-updated` patch.
///
/// Mirrors `MachinePatchSchema` (`shared/src/schemas.ts:509-513`), zod
/// `.strict()` — strictness discriminates the
/// `Machine | MachinePatch | null` union (see `MachineUpdatedData`).
public struct MachinePatch: Equatable, Sendable {
    public var active: Bool?
    public var activeAt: Int?
    public var updatedAt: Int?

    public init(active: Bool? = nil, activeAt: Int? = nil, updatedAt: Int? = nil) {
        self.active = active
        self.activeAt = activeAt
        self.updatedAt = updatedAt
    }
}

extension MachinePatch: Codable {
    private enum CodingKeys: String, CodingKey, CaseIterable {
        case active
        case activeAt
        case updatedAt
    }

    public init(from decoder: Decoder) throws {
        try rejectUnknownKeys(
            in: decoder,
            known: Set(CodingKeys.allCases.map(\.stringValue)),
            payloadName: "MachinePatch"
        )
        let container = try decoder.container(keyedBy: CodingKeys.self)
        active = try container.decodeIfPresent(Bool.self, forKey: .active)
        activeAt = try container.decodeIfPresent(Int.self, forKey: .activeAt)
        updatedAt = try container.decodeIfPresent(Int.self, forKey: .updatedAt)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encodeIfPresent(active, forKey: .active)
        try container.encodeIfPresent(activeAt, forKey: .activeAt)
        try container.encodeIfPresent(updatedAt, forKey: .updatedAt)
    }
}
